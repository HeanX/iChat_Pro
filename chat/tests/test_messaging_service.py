"""P4 T32/T36 tests: idempotency semantics of the unified messaging service.

Covers the critical scenarios from technical-design section 11:
same-ID replays (HTTP+WS cross-channel), content conflicts (409
idempotency_conflict), group replay after membership change (R-02),
no double unread, no duplicate broadcast (R-04), and concurrent same-ID
inserts (PostgreSQL-only, exercised by the CI integration job).
"""

import base64
import json
from unittest import skipUnless
from unittest.mock import AsyncMock, patch

from asgiref.sync import async_to_sync
from channels.db import database_sync_to_async
from channels.testing import WebsocketCommunicator
from django.contrib.auth import get_user_model
from django.core.cache import cache
from django.db import connection
from django.test import Client, TestCase, TransactionTestCase

from accounts.models import UserPublicKey
from accounts.e2ee_access import SessionContext
from chat.tests.fixtures import register_test_message_keys
from chat.consumers import ChatConsumer
from chat.models import (
    Conversation, ConversationMember, EncryptedFile, EncryptedFileKey, EncryptedMessage, GroupMessageRecipient,
)
from chat.tests.fixtures import wrapped_file_key_fixture
from ichat_pro.asgi import application

B64_12 = "AAAAAAAAAAAAAAAA"  # 12 bytes
B64_16 = "AAAAAAAAAAAAAAAAAAAAAA=="  # 16 bytes
NONCANONICAL_TAG = B64_16[:-3] + "B=="  # Same bytes, with nonzero unused padding bits.
CT = "Y2lwaGVydGV4dA=="
HPKE = "HPKE-Auth-P256-HKDF-SHA256-AES256GCM"
P256_ENCAPSULATION = base64.b64encode(bytes.fromhex(
    "04a7aeac79fda402674ef247c12d6f5fdfd21498d896b67ff04ec181382d4516b7"
    "662be32b4a2ae817c2d57104ecb6fcaa527438939810612d1b3d0af36ffc66ce"
)).decode()


def _b64(text):
    return base64.b64encode(text.encode()).decode()


def _with_authenticated_envelopes(payload):
    payload["algorithm"] = HPKE
    payload["sender_copy"] = {
        "ciphertext": CT, "nonce": B64_12, "auth_tag": B64_16,
        "sender_ephemeral_public_key": P256_ENCAPSULATION,
    }
    for envelope in payload.get("recipients", [payload]):
        envelope["sender_ephemeral_public_key"] = P256_ENCAPSULATION
    return payload


def _authenticated_file_key(holder, label, *, receiver_version=1, membership_version=None):
    return {
        "holder_id": holder.pk, "encrypted_file_key": wrapped_file_key_fixture(label),
        "nonce": B64_12, "auth_tag": B64_16, "algorithm": HPKE,
        "sender_key_version": 1, "receiver_key_version": receiver_version,
        "membership_version": membership_version, "sender_ephemeral_public_key": P256_ENCAPSULATION,
    }


class IdempotencyTestBase(TestCase):
    @classmethod
    def setUpTestData(cls):
        users = [get_user_model().objects.create_user(f"proto{i}", password="pass1234") for i in range(3)]
        cls.alice, cls.bob, cls.carol = users
        register_test_message_keys(cls.alice)
        cls.conv_ab = Conversation.objects.create(type=Conversation.Type.SINGLE, created_by=cls.alice)
        ConversationMember.objects.create(conversation=cls.conv_ab, user=cls.alice)
        ConversationMember.objects.create(conversation=cls.conv_ab, user=cls.bob)
        cls.conv_ac = Conversation.objects.create(type=Conversation.Type.SINGLE, created_by=cls.alice)
        ConversationMember.objects.create(conversation=cls.conv_ac, user=cls.alice)
        ConversationMember.objects.create(conversation=cls.conv_ac, user=cls.carol)

    def _private_payload(self, conversation_id=None, receiver_id=None, client_message_id="c-1", ciphertext=CT):
        return {
            "conversation_id": conversation_id or self.conv_ab.pk,
            "receiver_id": receiver_id or self.bob.pk,
            "client_message_id": client_message_id,
            "message_type": "text",
            "algorithm": "AES-256-GCM",
            "sender_key_version": 1,
            "receiver_key_version": 1,
            "ciphertext": ciphertext,
            "nonce": B64_12,
            "auth_tag": B64_16,
        }

    def _post_private(self, conversation_id, payload):
        client = Client()
        client.force_login(self.alice)
        return client.post(
            f"/api/conversations/{conversation_id}/messages/send/",
            data=json.dumps(payload),
            content_type="application/json",
        )

    def _unread(self, conversation, user):
        return ConversationMember.objects.get(conversation=conversation, user=user).unread_count

    def _message_count(self):
        return EncryptedMessage.objects.count()


class PrivateHttpIdempotencyTests(IdempotencyTestBase):
    def test_authenticated_attachment_accepts_file_keys_on_private_http_send(self):
        for user in (self.alice, self.bob):
            UserPublicKey.objects.get_or_create(user=user, key_version=1)
        file = EncryptedFile.objects.create(
            owner=self.alice, conversation=self.conv_ab, message_kind="file", status=EncryptedFile.Status.AVAILABLE,
            client_file_id="standard-private-file", total_size_bytes=32, chunk_count=1,
        )
        payload = _with_authenticated_envelopes(self._private_payload(client_message_id="standard-private-file"))
        payload.update(message_type="file", file_id=file.pk)
        client = Client()
        client.force_login(self.alice)
        invalid = client.post(
            f"/api/files/{file.pk}/messages/",
            {**payload, "conversation_type": "single", "sender_key_version": None},
            content_type="application/json",
        )
        self.assertEqual(invalid.status_code, 400, invalid.content)
        self.assertEqual(invalid.json()["error"], "invalid_payload")

        missing = self._post_private(self.conv_ab.pk, payload)
        self.assertEqual(missing.status_code, 400, missing.content)
        self.assertEqual(missing.json()["error"], "invalid_file_metadata")

        payload["file_keys"] = [_authenticated_file_key(user, user.username) for user in (self.alice, self.bob)]
        created = self._post_private(self.conv_ab.pk, payload)
        self.assertEqual(created.status_code, 201, created.content)
        self.assertEqual(EncryptedFileKey.objects.filter(file=file, algorithm=HPKE).count(), 2)

        payload.pop("file_keys")
        replay = self._post_private(self.conv_ab.pk, payload)
        self.assertEqual(replay.status_code, 200, replay.content)
        self.assertEqual(replay.json()["message_id"], created.json()["message_id"])

    def test_authenticated_message_rejects_invalid_p256_points(self):
        payload = _with_authenticated_envelopes(self._private_payload(client_message_id="bad-point-prefix"))
        point = base64.b64decode(P256_ENCAPSULATION)
        for malformed, detail in (
            (b"\x00" + point[1:], "uncompressed P-256 point"),
            (b"\x04" + bytes(64), "valid P-256 point"),
        ):
            with self.subTest(detail=detail):
                payload["sender_ephemeral_public_key"] = base64.b64encode(malformed).decode()
                response = self._post_private(self.conv_ab.pk, payload)
                self.assertEqual(response.status_code, 400)
                self.assertEqual(response.json()["error"], "invalid_payload")
                self.assertIn(detail, response.json()["detail"])
        self.assertEqual(self._message_count(), 0)

    def test_new_authenticated_encodings_are_canonical_and_history_can_replay(self):
        for user in (self.alice, self.bob):
            UserPublicKey.objects.get_or_create(user=user, key_version=1)
        valid = _with_authenticated_envelopes(self._private_payload(client_message_id="hpke-encoding"))
        historical = {**valid, "auth_tag": NONCANONICAL_TAG}
        rejected = self._post_private(self.conv_ab.pk, historical)
        self.assertEqual(rejected.status_code, 400, rejected.content)
        self.assertIn("canonical Base64", rejected.json()["detail"])
        self.assertEqual(self._message_count(), 0)

        created = self._post_private(self.conv_ab.pk, valid)
        self.assertEqual(created.status_code, 201, created.content)
        message_id = created.json()["message_id"]
        EncryptedMessage.objects.filter(pk=message_id).update(auth_tag=NONCANONICAL_TAG)
        replay = self._post_private(self.conv_ab.pk, historical)
        self.assertEqual(replay.status_code, 200, replay.content)
        self.assertEqual(replay.json()["message_id"], message_id)
        self.assertEqual(self._message_count(), 1)

    def test_replay_returns_same_message_without_double_unread(self):
        first = self._post_private(self.conv_ab.pk, self._private_payload())
        self.assertEqual(first.status_code, 201)
        body = first.json()
        self.assertTrue(body["created"])
        self.assertEqual(self._unread(self.conv_ab, self.bob), 1)

        second = self._post_private(self.conv_ab.pk, self._private_payload())
        self.assertEqual(second.status_code, 200)
        data = second.json()
        self.assertFalse(data["created"])
        self.assertEqual(data["message_id"], body["message_id"])
        self.assertEqual(self._message_count(), 1)
        self.assertEqual(self._unread(self.conv_ab, self.bob), 1)

    def test_client_cannot_create_a_private_system_message(self):
        payload = self._private_payload()
        payload["message_type"] = "system"
        response = self._post_private(self.conv_ab.pk, payload)
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()["error"], "invalid_payload")
        self.assertEqual(self._message_count(), 0)

    def test_rotation_rejects_fresh_stale_send_but_allows_existing_retry(self):
        UserPublicKey.objects.create(user=self.bob, key_version=1)
        original = self._private_payload()
        response = self._post_private(self.conv_ab.pk, original)
        self.assertEqual(response.status_code, 201, response.content)

        UserPublicKey.objects.filter(user=self.bob).update(is_active=False)
        UserPublicKey.objects.create(user=self.bob, key_version=2)
        stale = self._private_payload(client_message_id="stale")
        response = self._post_private(self.conv_ab.pk, stale)
        self.assertEqual(response.status_code, 409, response.content)
        self.assertEqual(response.json()["error"], "recipient_key_changed")
        self.assertEqual(self._message_count(), 1)
        self.assertEqual(self._unread(self.conv_ab, self.bob), 1)

        response = self._post_private(self.conv_ab.pk, original)
        self.assertEqual(response.status_code, 200, response.content)
        self.assertFalse(response.json()["created"])

    def test_same_id_in_other_conversation_conflicts(self):
        first = self._post_private(self.conv_ab.pk, self._private_payload())
        self.assertEqual(first.status_code, 201)

        # R-01 regression: the same client_message_id used against a DIFFERENT
        # conversation must conflict, never replay or create a second message.
        response = self._post_private(
            self.conv_ac.pk, self._private_payload(conversation_id=self.conv_ac.pk, receiver_id=self.carol.pk)
        )
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.json()["error"], "idempotency_conflict")
        self.assertEqual(self._message_count(), 1)
        self.assertEqual(self._unread(self.conv_ac, self.carol), 0)

    def test_same_id_with_different_ciphertext_conflicts(self):
        first = self._post_private(self.conv_ab.pk, self._private_payload())
        self.assertEqual(first.status_code, 201)

        tampered = self._private_payload(ciphertext=_b64("tampered-ciphertext"))
        response = self._post_private(self.conv_ab.pk, tampered)
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.json()["error"], "idempotency_conflict")
        self.assertEqual(self._message_count(), 1)

    def test_ws_send_then_http_retry_is_a_replay(self):
        """T36: the two entry points share one idempotency scope."""
        headers = self._ws_headers_client()

        async def run():
            comm = WebsocketCommunicator(application, "/ws/chat/", headers=headers)
            connected, _ = await comm.connect()
            self.assertTrue(connected)
            await comm.receive_json_from()  # connection.ready
            await comm.send_json_to({
                "event": "message.single.send",
                "request_id": "r-ws-1",
                "data": self._private_payload(),
            })
            accepted = await comm.receive_json_from()
            self.assertEqual(accepted["event"], "message.single.accepted")
            self.assertTrue(accepted["data"]["created"])
            await comm.disconnect()
            return accepted["data"]["message_id"]

        message_id = async_to_sync(run)()

        retry = self._post_private(self.conv_ab.pk, self._private_payload())
        self.assertEqual(retry.status_code, 200)
        self.assertEqual(retry.json()["message_id"], message_id)
        self.assertFalse(retry.json()["created"])
        self.assertEqual(self._message_count(), 1)
        self.assertEqual(self._unread(self.conv_ab, self.bob), 1)

    def _ws_headers_client(self):
        client = Client()
        client.force_login(self.alice)
        from django.conf import settings as dj_settings

        session_id = client.cookies[dj_settings.SESSION_COOKIE_NAME].value
        return [
            (b"origin", b"http://testserver"),
            (b"cookie", f"{dj_settings.SESSION_COOKIE_NAME}={session_id}".encode()),
        ]


class PrivateWsReplayTests(TransactionTestCase):
    def setUp(self):
        cache.clear()
        users = [get_user_model().objects.create_user(f"wsreplay{i}", password="pass1234") for i in range(2)]
        self.alice, self.bob = users
        register_test_message_keys(self.alice)
        self.conv = Conversation.objects.create(type=Conversation.Type.SINGLE, created_by=self.alice)
        ConversationMember.objects.create(conversation=self.conv, user=self.alice)
        ConversationMember.objects.create(conversation=self.conv, user=self.bob)

    def _headers(self, user):
        client = Client()
        client.force_login(user)
        from django.conf import settings as dj_settings

        session_id = client.cookies[dj_settings.SESSION_COOKIE_NAME].value
        return [
            (b"origin", b"http://testserver"),
            (b"cookie", f"{dj_settings.SESSION_COOKIE_NAME}={session_id}".encode()),
        ]

    def _payload(self, client_message_id):
        return {
            "conversation_id": self.conv.pk,
            "receiver_id": self.bob.pk,
            "client_message_id": client_message_id,
            "message_type": "text",
            "algorithm": "AES-256-GCM",
            "sender_key_version": 1,
            "receiver_key_version": 1,
            "ciphertext": CT,
            "nonce": B64_12,
            "auth_tag": B64_16,
        }

    def test_standard_ws_private_send_accepts_authenticated_file_keys(self):
        for user in (self.alice, self.bob):
            UserPublicKey.objects.get_or_create(user=user, key_version=1)
        file = EncryptedFile.objects.create(
            owner=self.alice, conversation=self.conv, message_kind="file", status=EncryptedFile.Status.AVAILABLE,
            client_file_id="standard-websocket-file", total_size_bytes=32, chunk_count=1,
        )
        payload = _with_authenticated_envelopes(self._payload("standard-websocket-file"))
        payload.update(message_type="file", file_id=file.pk)
        headers = self._headers(self.alice)

        async def run():
            socket = WebsocketCommunicator(application, "/ws/chat/", headers=headers)
            connected, _ = await socket.connect()
            self.assertTrue(connected)
            await socket.receive_json_from()
            try:
                await socket.send_json_to({
                    "event": "message.single.send", "request_id": "missing-file-keys", "data": payload,
                })
                failure = await socket.receive_json_from()
                self.assertEqual(failure["event"], "error")
                self.assertEqual(failure["data"]["code"], "invalid_file_metadata")
                payload["file_keys"] = [
                    _authenticated_file_key(user, user.username) for user in (self.alice, self.bob)
                ]
                await socket.send_json_to({
                    "event": "message.single.send", "request_id": "with-file-keys", "data": payload,
                })
                accepted = await socket.receive_json_from()
                self.assertEqual(accepted["event"], "message.single.accepted")
                self.assertTrue(accepted["data"]["created"])
            finally:
                await socket.disconnect()

        async_to_sync(run)()
        self.assertEqual(EncryptedFileKey.objects.filter(file=file, algorithm=HPKE).count(), 2)

    def test_ws_replay_does_not_re_broadcast(self):
        """R-04: the receiver is pushed a new message exactly once."""
        sender_headers = self._headers(self.alice)
        receiver_headers = self._headers(self.bob)

        async def run():
            sender = WebsocketCommunicator(application, "/ws/chat/", headers=sender_headers)
            receiver = WebsocketCommunicator(application, "/ws/chat/", headers=receiver_headers)
            for comm in (sender, receiver):
                connected, _ = await comm.connect()
                self.assertTrue(connected)
                await comm.receive_json_from()

            await sender.send_json_to({
                "event": "message.single.send", "request_id": "w1",
                "data": self._payload("ws-id-1"),
            })
            accepted = await sender.receive_json_from()
            self.assertTrue(accepted["data"]["created"])
            pushed = await receiver.receive_json_from()
            self.assertEqual(pushed["event"], "message.single.new")

            # ACK-lost retry with the SAME payload: accepted again, but no
            # second push reaches the receiver.
            await sender.send_json_to({
                "event": "message.single.send", "request_id": "w2",
                "data": self._payload("ws-id-1"),
            })
            replay = await sender.receive_json_from()
            self.assertEqual(replay["event"], "message.single.accepted")
            self.assertFalse(replay["data"]["created"])
            # Deterministic negative check: the receiver pings; the FIRST
            # frame back must be the pong - a replayed push would have
            # queued ahead of it.
            await receiver.send_json_to({"event": "connection.ping", "request_id": "probe"})
            probe = await receiver.receive_json_from()
            self.assertEqual(probe["event"], "connection.pong")

            await sender.disconnect()
            await receiver.disconnect()

        async_to_sync(run)()

    def test_ws_same_id_different_content_gets_conflict(self):
        headers = self._headers(self.alice)

        async def run():
            sender = WebsocketCommunicator(application, "/ws/chat/", headers=headers)
            connected, _ = await sender.connect()
            self.assertTrue(connected)
            await sender.receive_json_from()

            await sender.send_json_to({
                "event": "message.single.send", "request_id": "w1",
                "data": self._payload("ws-id-2"),
            })
            await sender.receive_json_from()

            tampered = self._payload("ws-id-2")
            tampered["ciphertext"] = _b64("different-content")
            await sender.send_json_to({
                "event": "message.single.send", "request_id": "w2",
                "data": tampered,
            })
            error = await sender.receive_json_from()
            self.assertEqual(error["event"], "error")
            self.assertEqual(error["data"]["code"], "idempotency_conflict")
            self.assertFalse(error["data"]["retryable"])
            await sender.disconnect()

        async_to_sync(run)()


class GroupIdempotencyTests(IdempotencyTestBase):
    def setUp(self):
        self.group = Conversation.objects.create(
            type=Conversation.Type.GROUP, name="idem-group", created_by=self.alice, membership_version=1,
        )
        for user in (self.alice, self.bob, self.carol):
            ConversationMember.objects.create(conversation=self.group, user=user)

    def _group_payload(self, client_message_id="g-1", membership_version=1):
        return {
            "client_message_id": client_message_id,
            "group_id": self.group.pk,
            "membership_version": membership_version,
            "message_type": "text",
            "algorithm": "AES-256-GCM",
            "sender_key_version": 1,
            "recipients": [
                {"receiver_id": self.alice.pk, "receiver_key_version": 1,
                 "ciphertext": _b64("ct-alice"), "nonce": B64_12, "auth_tag": B64_16},
                {"receiver_id": self.bob.pk, "receiver_key_version": 1,
                 "ciphertext": _b64("ct-bob"), "nonce": B64_12, "auth_tag": B64_16},
                {"receiver_id": self.carol.pk, "receiver_key_version": 1,
                 "ciphertext": _b64("ct-carol"), "nonce": B64_12, "auth_tag": B64_16},
            ],
        }

    def _post_group(self, payload):
        client = Client()
        client.force_login(self.alice)
        return client.post(
            f"/api/conversations/{self.group.pk}/messages/send-group/",
            data=json.dumps(payload),
            content_type="application/json",
        )

    def _recipients(self, message_id):
        return GroupMessageRecipient.objects.filter(group_message_id=message_id)

    def test_group_http_sender_echo_requires_authenticated_protocol(self):
        for user in (self.alice, self.bob, self.carol):
            UserPublicKey.objects.get_or_create(user=user, key_version=1)
        source = self._post_group(self._group_payload("broadcast-source"))
        self.assertEqual(source.status_code, 201, source.content)
        endpoints = {
            "send-group": {},
            "forward": {
                "original_conversation_id": self.group.pk,
                "original_message_id": source.json()["message_id"],
            },
        }
        client = Client()
        client.force_login(self.alice)

        for endpoint, source_fields in endpoints.items():
            for authenticated in (False, True):
                with self.subTest(endpoint=endpoint, authenticated=authenticated):
                    payload = self._group_payload(f"{endpoint}-broadcast-{authenticated}")
                    payload.update(source_fields)
                    expected_groups = [f"user_{self.bob.pk}", f"user_{self.carol.pk}"]
                    if authenticated:
                        _with_authenticated_envelopes(payload)
                        expected_groups.append(f"user_{self.alice.pk}")
                    with patch("chat.views.get_channel_layer") as get_channel_layer, self.captureOnCommitCallbacks(execute=True):
                        broadcast = get_channel_layer.return_value.group_send = AsyncMock()
                        response = client.post(
                            f"/api/conversations/{self.group.pk}/messages/{endpoint}/",
                            payload, content_type="application/json",
                        )
                    self.assertEqual(response.status_code, 201, response.content)
                    self.assertCountEqual(
                        [call.args[0] for call in broadcast.await_args_list], expected_groups,
                    )

    def test_client_cannot_create_a_group_system_message(self):
        payload = self._group_payload()
        payload["message_type"] = "system"
        response = self._post_group(payload)
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()["error"], "invalid_payload")
        self.assertFalse(GroupMessageRecipient.objects.exists())

    def test_rotated_sender_gets_two_correctly_labelled_copies(self):
        payload = self._group_payload()
        payload["sender_copy"] = {
            "ciphertext": _b64("sender-copy"), "nonce": B64_12, "auth_tag": B64_16,
            "sender_ephemeral_public_key": _b64("public-key"),
        }
        response = self._post_group(payload)
        self.assertEqual(response.status_code, 201, response.content)

        # Existing rows can contain two different versions for the sender.
        payload["recipients"][0]["receiver_key_version"] = 2
        self._recipients(response.json()["message_id"]).filter(receiver=self.alice).update(receiver_key_version=2)
        UserPublicKey.objects.filter(user=self.alice, key_version=1).update(is_active=False)
        UserPublicKey.objects.create(user=self.alice, key_version=2)

        for viewer in (self.alice, self.bob):
            client = Client()
            client.force_login(viewer)
            paths = (
                client.get(f"/api/groups/{self.group.pk}/messages/").json()["messages"][0],
                client.get(f"/api/conversations/{self.group.pk}/sync/").json()["items"][0]["message"],
            )
            for data in paths:
                if viewer == self.alice:
                    self.assertEqual(data["ciphertext"], payload["sender_copy"]["ciphertext"])
                    self.assertEqual(data["receiver_key_version"], 1)
                    self.assertEqual(data["recipient_copy"]["receiver_key_version"], 2)
                    self.assertEqual(data["recipient_copy"]["ciphertext"], payload["recipients"][0]["ciphertext"])
                else:
                    self.assertEqual(data["ciphertext"], payload["recipients"][1]["ciphertext"])
                    self.assertNotIn("recipient_copy", data)

    def test_legacy_group_attachment_requires_a_matching_version_and_algorithm(self):
        UserPublicKey.objects.create(user=self.bob, key_version=2)
        file = EncryptedFile.objects.create(
            owner=self.alice, conversation=self.group,
            message_kind=EncryptedFile.MessageKind.FILE, status=EncryptedFile.Status.AVAILABLE,
            client_file_id="key-version-check", total_size_bytes=32, chunk_count=1,
        )
        payload = self._group_payload()
        payload.update(message_type="file", file_id=file.pk)
        payload["recipients"][1]["receiver_key_version"] = 2
        payload["file_keys"] = [
            {
                "holder_id": user.pk, "encrypted_file_key": _b64("X" * 32),
                "nonce": B64_12, "auth_tag": B64_16, "receiver_key_version": 1,
            }
            for user in (self.alice, self.bob, self.carol)
        ]
        client = Client()
        client.force_login(self.alice)
        url = f"/api/files/{file.pk}/messages/"
        payload.update(conversation_id=self.group.pk, conversation_type="group")
        response = client.post(url, payload, content_type="application/json")
        self.assertEqual(response.status_code, 409, response.content)
        self.assertEqual(response.json()["error"], "recipient_key_changed")
        self.assertFalse(EncryptedFileKey.objects.filter(file=file).exists())

        legacy_key = payload["file_keys"][1]
        legacy_key["receiver_key_version"] = 2
        authenticated_key = dict(
            legacy_key, algorithm="HPKE-Auth-P256-HKDF-SHA256-AES256GCM",
            sender_key_version=1, sender_ephemeral_public_key=P256_ENCAPSULATION,
        )
        payload["file_keys"][1] = authenticated_key
        response = client.post(url, payload, content_type="application/json")
        self.assertEqual(response.status_code, 409, response.content)
        self.assertEqual(response.json()["error"], "recipient_key_changed")
        self.assertFalse(EncryptedFileKey.objects.filter(file=file).exists())

        payload["file_keys"].pop(1)
        stored = EncryptedFileKey.objects.create(file=file, sender=self.alice, **authenticated_key)
        response = client.post(url, payload, content_type="application/json")
        self.assertEqual(response.status_code, 409, response.content)
        self.assertEqual(response.json()["error"], "recipient_key_changed")

        payload["file_keys"].insert(1, legacy_key)
        with patch("chat.views.get_channel_layer") as get_channel_layer, self.captureOnCommitCallbacks(execute=True):
            broadcast = get_channel_layer.return_value.group_send = AsyncMock()
            response = client.post(url, payload, content_type="application/json")
        self.assertEqual(response.status_code, 201, response.content)
        echoes = {call.args[1]["data"]["receiver_id"]: call.args[1]["data"] for call in broadcast.await_args_list}
        self.assertEqual(set(echoes), {self.alice.pk, self.bob.pk, self.carol.pk})
        self.assertEqual(echoes[self.alice.pk]["client_message_id"], payload["client_message_id"])
        self.assertNotIn("client_message_id", echoes[self.bob.pk])
        stored.receiver_key_version = 3
        stored.save(update_fields=["receiver_key_version"])
        client.force_login(self.bob)
        metadata = client.get(f"/api/files/{file.pk}/").json()["encrypted_file_key"]
        self.assertEqual(metadata["algorithm"], "AES-256-GCM")
        self.assertEqual(metadata["receiver_key_version"], 2)
        self.assertEqual(len(metadata["recipient_copies"]), 1)
        copy = metadata["recipient_copies"][0]
        self.assertEqual(copy["algorithm"], authenticated_key["algorithm"])
        self.assertEqual(copy["receiver_key_version"], 3)

    def test_authenticated_attachment_stores_both_sender_versions(self):
        register_test_message_keys(self.bob, self.carol)
        file = EncryptedFile.objects.create(
            owner=self.alice, conversation=self.group,
            message_kind=EncryptedFile.MessageKind.FILE, status=EncryptedFile.Status.AVAILABLE,
            client_file_id="multiple-file-keys", total_size_bytes=32, chunk_count=1,
        )
        payload = _with_authenticated_envelopes(self._group_payload())
        payload.update(
            message_type="file", conversation_id=self.group.pk, conversation_type="group",
        )
        payload["file_keys"] = [
            _authenticated_file_key(user, user.username, membership_version=1)
            for user in (self.alice, self.bob, self.carol)
        ]
        client = Client()
        client.force_login(self.alice)
        url = f"/api/files/{file.pk}/messages/"
        original = client.post(url, payload, content_type="application/json")
        self.assertEqual(original.status_code, 201, original.content)
        UserPublicKey.objects.filter(user=self.alice, key_version=1).update(is_active=False)
        UserPublicKey.objects.create(user=self.alice, key_version=2)

        payload.update(sender_key_version=2, client_message_id="file-after-rotation")
        payload["recipients"][0]["receiver_key_version"] = 2
        for key in payload["file_keys"]:
            key["sender_key_version"] = 2
        response = client.post(url, payload, content_type="application/json")
        self.assertEqual(response.status_code, 409, response.content)
        self.assertEqual(response.json()["error"], "recipient_key_changed")
        payload["file_keys"][0] = _authenticated_file_key(
            self.alice, "alice-device", receiver_version=2, membership_version=1,
        )
        payload["file_keys"][0]["sender_key_version"] = 2
        keys = payload["file_keys"]
        for invalid_keys, code in (
            ([*keys, keys[0]], "invalid_file_metadata"),
            ([{**keys[0], "auth_tag": NONCANONICAL_TAG}, *keys[1:]], "invalid_payload"),
        ):
            with self.subTest(code=code):
                rejected = client.post(url, {**payload, "file_keys": invalid_keys}, content_type="application/json")
                self.assertEqual(rejected.status_code, 400, rejected.content)
                self.assertEqual(rejected.json()["error"], code)
        self.assertEqual(EncryptedFileKey.objects.filter(file=file).count(), 3)

        response = client.post(url, payload, content_type="application/json")
        self.assertEqual(response.status_code, 201, response.content)
        sender_copy = self._recipients(response.json()["message_id"]).get(receiver=self.alice)
        projected = ChatConsumer.serialize_group_recipient(sender_copy, viewer_id=str(self.alice.pk))
        self.assertEqual(projected["client_message_id"], payload["client_message_id"])
        metadata = client.get(f"/api/files/{file.pk}/").json()["encrypted_file_key"]
        self.assertEqual(metadata["receiver_key_version"], 2)
        self.assertEqual(metadata["recipient_copies"][0]["receiver_key_version"], 1)

        payload.update(
            client_message_id="authenticated-file-forward", file_id=file.pk,
            original_conversation_id=self.group.pk, original_message_id=response.json()["message_id"],
        )
        with patch("chat.views.get_channel_layer") as get_channel_layer, self.captureOnCommitCallbacks(execute=True):
            broadcast = get_channel_layer.return_value.group_send = AsyncMock()
            forwarded = client.post(
                f"/api/conversations/{self.group.pk}/messages/forward/",
                payload, content_type="application/json",
            )
        self.assertEqual(forwarded.status_code, 201, forwarded.content)
        echoes = {call.args[1]["data"]["receiver_id"]: call.args[1]["data"] for call in broadcast.await_args_list}
        self.assertEqual(set(echoes), {self.alice.pk, self.bob.pk, self.carol.pk})
        self.assertEqual(echoes[self.alice.pk]["client_message_id"], "authenticated-file-forward")
        self.assertNotIn("client_message_id", echoes[self.bob.pk])

        client.force_login(self.bob)
        metadata = client.get(f"/api/files/{file.pk}/").json()["encrypted_file_key"]
        self.assertEqual(metadata["receiver_key_version"], 1)
        self.assertNotIn("recipient_copies", metadata)

    def test_forward_keeps_the_original_authenticated_wrap_and_adds_new_versions(self):
        for user in (self.alice, self.bob, self.carol):
            UserPublicKey.objects.get_or_create(user=user, key_version=1)
        file = EncryptedFile.objects.create(
            owner=self.alice, conversation=self.group, message_kind="file", status=EncryptedFile.Status.AVAILABLE,
            client_file_id="shared-file", total_size_bytes=32, chunk_count=1,
        )
        # Seed a historical slot from a deleted issuer with a lower row id
        # than the usable grant. Reclaiming it must order it as a new grant.
        orphan = EncryptedFileKey.objects.create(
            file=file, **_authenticated_file_key(self.bob, "deleted-issuer", receiver_version=2),
        )
        original = _with_authenticated_envelopes(self._group_payload("shared-group-file"))
        original.update(message_type="file", file_id=file.pk)
        original["file_keys"] = [
            _authenticated_file_key(user, f"group:{user.username}", membership_version=1)
            for user in (self.alice, self.bob, self.carol)
        ]
        sent = self._post_group(original)
        self.assertEqual(sent.status_code, 201, sent.content)
        target = Conversation.objects.create(type=Conversation.Type.SINGLE, created_by=self.carol)
        for user in (self.carol, self.bob):
            ConversationMember.objects.create(conversation=target, user=user)
        forwarder = Client()
        reader = Client()
        reader.force_login(self.bob)
        url = f"/api/files/{file.pk}/"
        first = reader.get(url).json()["encrypted_file_key"]

        def forward_to_bob(author, destination, version):
            forwarder.force_login(author)
            payload = _with_authenticated_envelopes(self._private_payload(
                conversation_id=destination.pk, receiver_id=self.bob.pk,
                client_message_id=f"forward-{author.pk}-version-{version}",
            ))
            payload.update(
                message_type="file", file_id=file.pk, peer_id=self.bob.pk, receiver_key_version=version,
                original_conversation_id=self.group.pk, original_message_id=sent.json()["message_id"],
                file_keys=[
                    _authenticated_file_key(author, "forwarder"),
                    _authenticated_file_key(self.bob, f"private:{author.pk}:{version}", receiver_version=version),
                ],
            )
            return forwarder.post(
                f"/api/conversations/{destination.pk}/messages/forward/", payload, content_type="application/json",
            )

        forwarded = forward_to_bob(self.carol, target, 1)
        self.assertEqual(forwarded.status_code, 201, forwarded.content)
        self.assertEqual(reader.get(url).json()["encrypted_file_key"], first)
        UserPublicKey.objects.filter(user=self.bob).update(is_active=False)
        UserPublicKey.objects.create(user=self.bob, key_version=2)

        forwarded = forward_to_bob(self.carol, target, 2)
        self.assertEqual(forwarded.status_code, 201, forwarded.content)
        envelope = reader.get(url).json()["encrypted_file_key"]
        copies = envelope.pop("recipient_copies")
        self.assertEqual(envelope, first)
        self.assertEqual((copies[0]["sender_id"], copies[0]["receiver_key_version"]), (self.carol.pk, 2))
        self.assertEqual(copies[0]["encrypted_file_key"], wrapped_file_key_fixture(f"private:{self.carol.pk}:2"))
        self.assertEqual(EncryptedFileKey.objects.filter(file=file, holder=self.bob, algorithm=HPKE).count(), 2)
        reclaimed = EncryptedFileKey.objects.get(pk=orphan.pk)
        self.assertGreater(reclaimed.created_at, orphan.created_at)

        self.carol.delete()
        self.assertEqual(reader.get(url).json()["encrypted_file_key"], first)

        repaired = forward_to_bob(self.alice, self.conv_ab, 2)
        self.assertEqual(repaired.status_code, 201, repaired.content)
        envelope = reader.get(url).json()["encrypted_file_key"]
        self.assertEqual((envelope["sender_id"], envelope["receiver_key_version"]), (self.alice.pk, 2))
        self.assertEqual(envelope["encrypted_file_key"], wrapped_file_key_fixture(f"private:{self.alice.pk}:2"))
        self.assertEqual(envelope["recipient_copies"], [first])

    def test_group_replay_after_membership_change(self):
        """R-02: an ACK-lost retry replays even after the membership changed."""
        first = self._post_group(self._group_payload())
        self.assertEqual(first.status_code, 201)
        message_id = first.json()["message_id"]

        # Membership evolves: carol invites dave, version bumps.
        dave = get_user_model().objects.create_user("protodave", password="pass1234")
        ConversationMember.objects.create(conversation=self.group, user=dave)
        self.group.membership_version = 2
        self.group.save(update_fields=["membership_version", "updated_at"])

        retry = self._post_group(self._group_payload())
        self.assertEqual(retry.status_code, 200)
        self.assertFalse(retry.json()["created"])
        self.assertEqual(retry.json()["message_id"], message_id)
        # The original distribution is untouched: still the 3 old copies.
        self.assertEqual(self._recipients(message_id).count(), 3)

    def test_group_new_message_with_stale_version_conflicts(self):
        first = self._post_group(self._group_payload())
        self.assertEqual(first.status_code, 201)

        dave = get_user_model().objects.create_user("protodave2", password="pass1234")
        ConversationMember.objects.create(conversation=self.group, user=dave)
        self.group.membership_version = 2
        self.group.save(update_fields=["membership_version", "updated_at"])

        stale = self._post_group(self._group_payload(client_message_id="g-2"))
        self.assertEqual(stale.status_code, 409)
        self.assertEqual(stale.json()["error"], "membership_conflict")

    def test_group_replay_with_different_recipients_conflicts(self):
        first = self._post_group(self._group_payload())
        self.assertEqual(first.status_code, 201)

        payload = self._group_payload()
        payload["recipients"][2]["ciphertext"] = _b64("tampered")
        retry = self._post_group(payload)
        self.assertEqual(retry.status_code, 409)
        self.assertEqual(retry.json()["error"], "idempotency_conflict")

    def test_group_unread_counted_once(self):
        self._post_group(self._group_payload())
        self._post_group(self._group_payload())
        self.assertEqual(self._unread(self.group, self.bob), 1)
        self.assertEqual(self._unread(self.group, self.carol), 1)
        self.assertEqual(self._unread(self.group, self.alice), 0)


class ConcurrentSameIdTests(TransactionTestCase):
    """Concurrent duplicate inserts (R-01 hardening).

    Only meaningful under PostgreSQL's real concurrency; SQLite serializes
    writers, so this runs in the CI integration job. TransactionTestCase is
    required: the worker threads use their own connections and must see the
    seeded rows, which a TestCase-wrapped (uncommitted) transaction hides.
    """

    @skipUnless(connection.vendor == "postgresql", "requires PostgreSQL concurrency")
    def test_concurrent_same_id_creates_one_message(self):
        import threading

        users = [get_user_model().objects.create_user(f"conc{i}", password="pass1234") for i in range(2)]
        alice, bob = users
        register_test_message_keys(alice, bob)
        conv = Conversation.objects.create(type=Conversation.Type.SINGLE, created_by=alice)
        ConversationMember.objects.create(conversation=conv, user=alice)
        ConversationMember.objects.create(conversation=conv, user=bob)
        payload = {
            "conversation_id": conv.pk,
            "receiver_id": bob.pk,
            "client_message_id": "conc-1",
            "message_type": "text",
            "algorithm": "AES-256-GCM",
            "sender_key_version": 1,
            "receiver_key_version": 1,
            "ciphertext": CT,
            "nonce": B64_12,
            "auth_tag": B64_16,
        }

        from chat.services import messaging

        results = []
        client = Client()
        client.force_login(alice)
        session = SessionContext(client.session.session_key, False)
        barrier = threading.Barrier(2)
        errors = []

        def worker():
            try:
                barrier.wait()
                results.append(messaging.send_private_message(alice.pk, payload, session=session))
            except Exception as error:  # pragma: no cover - surfaced below
                errors.append(error)
            finally:
                connection.close()

        threads = [threading.Thread(target=worker) for _ in range(2)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()

        self.assertEqual(errors, [])
        self.assertEqual(len(results), 2)
        created = [r.created for r in results]
        self.assertEqual(sorted(created), [False, True])
        self.assertEqual(results[0].message.pk, results[1].message.pk)

        from chat.models import EncryptedMessage

        self.assertEqual(EncryptedMessage.objects.count(), 1)
        self.assertEqual(
            ConversationMember.objects.get(conversation=conv, user=bob).unread_count, 1,
        )
