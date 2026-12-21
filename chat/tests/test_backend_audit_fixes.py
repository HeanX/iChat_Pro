"""Regression tests for backend security, integrity, and reliability audit fixes."""

import hashlib
import io
import json
from datetime import timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from asgiref.sync import async_to_sync
from channels.testing import WebsocketCommunicator
from django.conf import settings
from django.contrib.admin.sites import AdminSite
from django.contrib.auth import get_user_model
from django.contrib.sessions.models import Session
from django.core.files.uploadedfile import SimpleUploadedFile
from django.test import Client, RequestFactory, TestCase, TransactionTestCase, override_settings
from django.test.client import BOUNDARY, MULTIPART_CONTENT, encode_multipart
from django.utils import timezone

from accounts.e2ee_access import REVOKED, session_access
from accounts.forms import ResetPasswordOnlyForm
from accounts.models import BlockedUser, Contact, UserKeyVault, UserProfile
from chat.admin import CustomUserAdmin, GroupMessageAdmin
from chat.llm import MAX_COMPLETION_RESPONSE_BYTES, OpenAICompatibleProvider, _read_bounded_response
from chat.models import (
    AdminOperationLog,
    Conversation,
    ConversationEvent,
    ConversationMember,
    EncryptedFile,
    GroupMessage,
    UserLLMConfig,
    UserPresence,
)
from ichat_pro.asgi import application

User = get_user_model()


class SessionAndAccessAuditTests(TestCase):
    def setUp(self):
        self.alice = User.objects.create_user(username="audit_alice", password="old-password-123")
        self.bob = User.objects.create_user(username="audit_bob", password="password-123")
        self.stranger = User.objects.create_user(username="audit_stranger", password="password-123")

    def test_session_access_revokes_after_password_change_and_deactivation(self):
        client = Client()
        self.assertTrue(client.login(username="audit_alice", password="old-password-123"))
        session_key = client.session.session_key
        self.assertNotEqual(session_access(self.alice.pk, session_key).binding, REVOKED)

        self.alice.set_password("new-password-456")
        self.alice.save(update_fields=["password"])
        self.assertEqual(session_access(self.alice.pk, session_key).binding, REVOKED)

        # Fresh login after password change works, then deactivation revokes it.
        client2 = Client()
        self.assertTrue(client2.login(username="audit_alice", password="new-password-456"))
        session_key2 = client2.session.session_key
        self.assertNotEqual(session_access(self.alice.pk, session_key2).binding, REVOKED)

        User.objects.filter(pk=self.alice.pk).update(is_active=False)
        self.assertEqual(session_access(self.alice.pk, session_key2).binding, REVOKED)

    def test_password_reset_form_deletes_existing_sessions(self):
        client = Client()
        self.assertTrue(client.login(username="audit_alice", password="old-password-123"))
        session_key = client.session.session_key
        self.assertTrue(Session.objects.filter(session_key=session_key).exists())

        form = ResetPasswordOnlyForm(
            self.alice,
            data={"new_password1": "VeryStrongPass!99", "new_password2": "VeryStrongPass!99"},
        )
        self.assertTrue(form.is_valid(), form.errors)
        form.save()
        self.assertFalse(Session.objects.filter(session_key=session_key).exists())

    def test_lookup_devices_restricts_to_self_contacts_and_shared_conversations(self):
        Contact.objects.create(user=self.alice, contact=self.bob)
        client = Client()
        client.force_login(self.alice)

        resp = client.post(
            "/api/keys/devices/lookup/",
            data=json.dumps({"user_ids": [self.alice.pk, self.bob.pk, self.stranger.pk]}),
            content_type="application/json",
        )
        self.assertEqual(resp.status_code, 200)
        returned_ids = [u["user_id"] for u in resp.json()["users"]]
        self.assertEqual(returned_ids, [self.alice.pk, self.bob.pk])

        BlockedUser.objects.create(blocker=self.bob, blocked=self.alice)
        resp2 = client.post(
            "/api/keys/devices/lookup/",
            data=json.dumps({"user_ids": [self.bob.pk]}),
            content_type="application/json",
        )
        self.assertEqual(resp2.status_code, 200)
        self.assertEqual(resp2.json()["users"], [])

    def test_v3_enforced_blocks_header_stripped_session_terminate(self):
        UserKeyVault.objects.create(
            user=self.alice,
            account_mode=UserKeyVault.Mode.ENFORCED,
            ciphertext="AA==",
        )
        client = Client()
        client.force_login(self.alice)
        resp = client.post(
            "/api/sessions/terminate/",
            data=json.dumps({"session_id": "sid_1"}),
            content_type="application/json",
        )
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(resp.json()["error"], "unsupported_protocol_version")


class UploadAndLlmAuditTests(TestCase):
    def setUp(self):
        self.alice = User.objects.create_user(username="up_alice", password="pw")
        self.bob = User.objects.create_user(username="up_bob", password="pw")
        self.conv = Conversation.objects.create(type=Conversation.Type.SINGLE, created_by=self.alice)
        ConversationMember.objects.create(conversation=self.conv, user=self.alice)
        ConversationMember.objects.create(conversation=self.conv, user=self.bob)
        self.client.force_login(self.alice)

    def test_upload_rejects_mismatched_and_unbounded_chunk_count(self):
        base = {
            "client_file_id": "bad-chunks",
            "conversation_id": self.conv.pk,
            "conversation_type": "single",
            "message_kind": "sticker",
            "total_size_bytes": 100,
            "chunk_size_bytes": 1024,
            "chunk_count": 100000,
        }
        resp = self.client.post("/api/files/uploads/", data=json.dumps(base), content_type="application/json")
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(resp.json()["error"], "invalid_file_metadata")

    def test_complete_upload_verifies_declared_total_size(self):
        with TemporaryDirectory() as tmp:
            with override_settings(MEDIA_ROOT=Path(tmp)):
                created = self.client.post(
                    "/api/files/uploads/",
                    data=json.dumps({
                        "client_file_id": "size-mismatch",
                        "conversation_id": self.conv.pk,
                        "conversation_type": "single",
                        "message_kind": "file",
                        "total_size_bytes": 32,
                        "chunk_size_bytes": 1024,
                        "chunk_count": 1,
                    }),
                    content_type="application/json",
                )
                self.assertEqual(created.status_code, 201)
                upload_id = created.json()["upload_id"]
                wrong_bytes = b"A" * 64
                payload = encode_multipart(BOUNDARY, {
                    "chunk": SimpleUploadedFile("chunk.bin", wrong_bytes),
                    "nonce": "AAAAAAAAAAAAAAAA",
                    "auth_tag": "AAAAAAAAAAAAAAAAAAAAAA==",
                    "ciphertext_sha256": hashlib.sha256(wrong_bytes).hexdigest(),
                })
                put_resp = self.client.put(
                    f"/api/files/uploads/{upload_id}/chunks/0/",
                    data=payload,
                    content_type=MULTIPART_CONTENT,
                )
                self.assertEqual(put_resp.status_code, 200)
                comp = self.client.post(
                    f"/api/files/uploads/{upload_id}/complete/",
                    data=json.dumps({"ciphertext_sha256": hashlib.sha256(wrong_bytes).hexdigest()}),
                    content_type="application/json",
                )
                self.assertEqual(comp.status_code, 400)
                self.assertEqual(comp.json()["error"], "file_too_large")

    def test_long_openai_project_api_key_round_trips_and_ai_chat_validates_history(self):
        long_key = "sk-proj-" + ("a" * 160)
        cfg = UserLLMConfig.objects.create(
            user=self.alice,
            assistant_id="ai-assistant",
            api_url="https://api.openai.com/v1/chat/completions",
        )
        cfg.set_api_key(long_key)
        cfg.save()
        cfg.refresh_from_db()
        self.assertGreater(len(cfg.api_key), 255)
        self.assertEqual(cfg.get_api_key(), long_key)

        resp_non_dict = self.client.post("/api/ai/chat/", data="[]", content_type="application/json")
        self.assertEqual(resp_non_dict.status_code, 400)

        resp_huge_hist = self.client.post(
            "/api/ai/chat/",
            data=json.dumps({
                "message": "hello",
                "history": [{"role": "user", "content": "x" * 5000}],
            }),
            content_type="application/json",
        )
        self.assertEqual(resp_huge_hist.status_code, 400)

        with self.assertRaises(ValueError):
            _read_bounded_response(io.BytesIO(b"a" * (MAX_COMPLETION_RESPONSE_BYTES + 10)))

        # OpenAICompatibleProvider sets max_tokens
        provider = OpenAICompatibleProvider.__new__(OpenAICompatibleProvider)
        provider.model = "gpt-test"
        provider.api_key = "k"
        provider.endpoint = "https://api.openai.com/v1/chat/completions"
        captured = {}
        provider._request = lambda payload: captured.update(payload) or "ok"
        self.assertEqual(provider.complete(messages=[{"role": "user", "content": "hi"}]), "ok")
        self.assertIn("max_tokens", captured)


class ChatIntegrityAndAdminAuditTests(TestCase):
    def setUp(self):
        self.alice = User.objects.create_user(username="int_alice", password="pw")
        self.bob = User.objects.create_user(username="int_bob", password="pw")
        self.carol = User.objects.create_user(username="int_carol", password="pw")
        self.admin = User.objects.create_superuser(username="int_admin", email="a@example.com", password="pw")

    def test_sync_cursor_does_not_loop_when_tail_events_missing(self):
        conv = Conversation.objects.create(type=Conversation.Type.SINGLE, created_by=self.alice, sync_sequence=5)
        ConversationMember.objects.create(conversation=conv, user=self.alice)
        ConversationMember.objects.create(conversation=conv, user=self.bob)
        ConversationEvent.objects.create(
            conversation=conv, sequence=2, kind=ConversationEvent.Kind.DELETED,
            message_type="text", message_id=999, target_user=self.alice,
        )
        self.client.force_login(self.alice)
        resp = self.client.get(f"/api/conversations/{conv.pk}/sync/?limit=50")
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertFalse(data["has_more"])
        self.assertEqual(data["high_water"], 5)

    def test_auto_delete_clamps_huge_seconds_and_preserves_zero_disable(self):
        conv = Conversation.objects.create(type=Conversation.Type.SINGLE, created_by=self.alice)
        ConversationMember.objects.create(conversation=conv, user=self.alice)
        ConversationMember.objects.create(conversation=conv, user=self.bob)
        self.client.force_login(self.alice)

        resp = self.client.put(
            "/api/settings/auto-delete/",
            data=json.dumps({"seconds": 10**12}),
            content_type="application/json",
        )
        self.assertEqual(resp.status_code, 200)
        self.assertLessEqual(resp.json()["global_auto_delete_seconds"], 365 * 86400)

        resp2 = self.client.put(
            f"/api/conversations/{conv.pk}/auto-delete/",
            data=json.dumps({"disabled": True}),
            content_type="application/json",
        )
        self.assertEqual(resp2.status_code, 200)
        self.assertEqual(resp2.json()["auto_delete_seconds"], 0)
        member = ConversationMember.objects.get(conversation=conv, user=self.alice)
        self.assertEqual(member.auto_delete_seconds, 0)

    def test_presence_hidden_for_blocked_users_and_prejoin_group_status_denied(self):
        UserPresence.objects.create(user=self.bob, is_online=True, status=UserPresence.Status.ONLINE)
        BlockedUser.objects.create(blocker=self.bob, blocked=self.alice)
        self.client.force_login(self.alice)
        resp = self.client.get(f"/api/users/{self.bob.pk}/presence/")
        self.assertEqual(resp.status_code, 200)
        self.assertFalse(resp.json()["is_online"])
        self.assertIsNone(resp.json()["last_seen"])

        group = Conversation.objects.create(type=Conversation.Type.GROUP, name="G", created_by=self.bob)
        ConversationMember.objects.create(conversation=group, user=self.bob, role=ConversationMember.Role.OWNER)
        gm = GroupMessage.objects.create(conversation=group, sender=self.bob, message_type="text")
        ConversationMember.objects.create(
            conversation=group, user=self.carol, role=ConversationMember.Role.MEMBER,
            joined_at=timezone.now() + timedelta(seconds=10),
        )
        self.client.force_login(self.carol)
        status_resp = self.client.get(f"/api/conversations/{group.pk}/messages/{gm.pk}/status/")
        self.assertEqual(status_resp.status_code, 404)

    def test_group_message_admin_hides_ciphertext_and_user_admin_logs_and_revokes(self):
        model_admin = GroupMessageAdmin(GroupMessage, AdminSite())
        self.assertTrue(model_admin.fields)
        for secret_field in (
            "body_ciphertext", "body_nonce", "body_auth_tag", "body_signature",
            "sender_copy_ciphertext", "sender_copy_nonce", "sender_copy_auth_tag",
        ):
            self.assertNotIn(secret_field, model_admin.fields)

        bob_client = Client()
        self.assertTrue(bob_client.login(username="int_bob", password="pw"))
        bob_session = bob_client.session.session_key

        rf = RequestFactory()
        req = rf.post("/admin/auth/user/")
        req.user = self.admin
        user_admin = CustomUserAdmin(User, AdminSite())
        with patch.object(user_admin, "message_user"):
            user_admin.deactivate_users(req, User.objects.filter(pk=self.bob.pk, is_active=True))
        self.assertFalse(Session.objects.filter(session_key=bob_session).exists())

        with patch.object(user_admin, "message_user"):
            user_admin.activate_users(req, User.objects.filter(pk=self.bob.pk, is_active=False))
        self.assertTrue(
            AdminOperationLog.objects.filter(
                action=AdminOperationLog.Action.ACTIVATE_USER, target_id=self.bob.pk,
            ).exists()
        )

    def test_delete_account_revokes_other_sessions_wipes_pii_and_transfers_group(self):
        UserProfile.objects.update_or_create(
            user=self.alice, defaults={"nickname": "Alice Secret", "phone_number": "13800000000"},
        )
        UserLLMConfig.objects.create(user=self.alice, api_url="https://api.openai.com/v1")
        group = Conversation.objects.create(type=Conversation.Type.GROUP, name="Team", created_by=self.alice)
        ConversationMember.objects.create(conversation=group, user=self.alice, role=ConversationMember.Role.OWNER)
        ConversationMember.objects.create(conversation=group, user=self.bob, role=ConversationMember.Role.MEMBER)

        c1, c2 = Client(), Client()
        self.assertTrue(c1.login(username="int_alice", password="pw"))
        self.assertTrue(c2.login(username="int_alice", password="pw"))
        other_key = c2.session.session_key

        resp = c1.post("/api/privacy/delete-account/")
        self.assertEqual(resp.status_code, 200)
        self.alice.refresh_from_db()
        self.assertFalse(self.alice.is_active)
        self.assertTrue(self.alice.username.startswith(f"deleted_{self.alice.pk}_"))
        self.assertFalse(Session.objects.filter(session_key=other_key).exists())
        self.assertFalse(UserLLMConfig.objects.filter(user=self.alice).exists())
        self.assertEqual(UserProfile.objects.get(user=self.alice).phone_number, "")
        self.assertEqual(
            ConversationMember.objects.get(conversation=group, user=self.bob).role,
            ConversationMember.Role.OWNER,
        )

    def test_accounts_views_reject_malformed_inputs_without_500(self):
        self.client.force_login(self.alice)
        self.assertEqual(
            self.client.post(
                "/api/keys/batch/", data=json.dumps({"user_ids": [{}]}), content_type="application/json",
            ).status_code,
            400,
        )
        self.assertEqual(
            self.client.get("/api/profile/updates/?since=not-a-timestamp").status_code,
            400,
        )
        self.assertEqual(
            self.client.put(
                "/api/account/context/update/",
                data=json.dumps({"context_json": {"blob": "x" * 70000}}),
                content_type="application/json",
            ).status_code,
            400,
        )


class WebSocketInputSafetyAuditTests(TransactionTestCase):
    def setUp(self):
        self.alice = User.objects.create_user(username="ws_alice", password="pw")
        self.bob = User.objects.create_user(username="ws_bob", password="pw")
        self.conv = Conversation.objects.create(type=Conversation.Type.SINGLE, created_by=self.alice)
        ConversationMember.objects.create(conversation=self.conv, user=self.alice)
        ConversationMember.objects.create(conversation=self.conv, user=self.bob)

    def test_ws_handles_unhashable_fields_and_blocks_typing_when_blocked(self):
        BlockedUser.objects.create(blocker=self.bob, blocked=self.alice)
        client = Client()
        client.force_login(self.alice)
        cookie = f"{settings.SESSION_COOKIE_NAME}={client.cookies[settings.SESSION_COOKIE_NAME].value}".encode()

        async def exercise():
            comm = WebsocketCommunicator(
                application,
                "/ws/chat/",
                headers=[(b"origin", b"http://testserver"), (b"cookie", cookie)],
            )
            self.assertEqual(await comm.connect(), (True, None))
            try:
                ready = await comm.receive_json_from()
                self.assertEqual(ready["event"], "connection.ready")

                await comm.send_json_to({"event": [], "data": {}})
                err1 = await comm.receive_json_from()
                self.assertEqual(err1["event"], "error")
                self.assertEqual(err1["data"]["code"], "invalid_payload")

                await comm.send_json_to({"event": "typing.start", "data": {"conversation_id": self.conv.pk}})
                err2 = await comm.receive_json_from()
                self.assertEqual(err2["event"], "error")
                self.assertEqual(err2["data"]["code"], "conversation_forbidden")
            finally:
                await comm.disconnect()

        async_to_sync(exercise)()
