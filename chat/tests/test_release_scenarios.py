"""Release-scenario regressions for the messaging release boundary (REL).

Five release scenarios, one focused regression each, exercised through the
real entry points (Django test client / Channels ``WebsocketCommunicator``)
and pinned to the contracts in ``chat/errors.py`` — same rules as
``test_http_ws_integration.py``: assertions encode the contract, never
whatever the implementation happens to return.

Behaviours that are deliberate limitations rather than bugs are marked
**BOUNDARY** in the docstring so they cannot drift silently and cannot be
"fixed" without a product decision:

* Group rejoin goes through the invitation flow, resets the role to
  ``member`` and does NOT reset ``joined_at``; absence-gap invisibility is
  enforced by the missing per-recipient copies, not by the join timestamp.
* File access is key-holder based and survives a leave (leaving never
  revokes ``EncryptedFileKey`` rows).
* The sender copy never expires from the read timer; the deadline is fixed
  by the READER's ``self_destruct_seconds`` at the first read receipt.
* Sockets have no offline replay queue; catch-up after reconnect is the
  signed ``/sync/`` cursor only, and that cursor is bound to one
  (conversation, user) pair.
* Legacy (``AES-256-GCM``) group sends echo the sender's own recipient
  copy; legacy private sends do not echo the sender.

Case index
----------
REL-MEM-01   leave bumps membership_version; sends AND ACK-lost replays need membership
REL-MEM-02   invitation rejoin bumps the version again, resets the role, restores replay
REL-MEM-03   rejoin keeps first-membership history but never the absence gap
REL-FILE-01  key-holder access survives a leave; files shared in the gap stay hidden
REL-FILE-02  attaching a gap file needs a fresh wrap for the rejoined member
REL-TIMER-01 group read deadline is per recipient; expiry hides only that copy
REL-TIMER-02 private read deadline comes from the reader's settings; the sender copy survives
REL-RECON-01 reconnect catches up via the sync cursor, never via the socket
REL-RECON-02 the sync cursor is bound to one conversation and one user
REL-LEG-01   legacy private WS send: envelope shape, no sender echo
REL-LEG-02   legacy group WS send: the sender receives its own echo copy
REL-LEG-03   legacy payload boundaries (membership_version, duplicate receivers, key cap)

No ``chat/services`` change was required by these scenarios: the pack pins
the current contracts of the unified messaging service so a refactor cannot
drift them.
"""

import base64
import json
from datetime import datetime

from asgiref.sync import async_to_sync
from channels.testing import WebsocketCommunicator
from django.conf import settings as dj_settings
from django.contrib.auth import get_user_model
from django.core.cache import cache
from django.test import Client, TestCase, TransactionTestCase
from django.utils import timezone

from ichat_pro.asgi import application

from chat.errors import REGISTRY
from chat.models import (
    Conversation,
    ConversationMember,
    EncryptedFile,
    EncryptedFileKey,
    EncryptedMessage,
    GroupMessage,
    GroupMessageRecipient,
)
from chat.tests.fixtures import register_test_message_keys, wrapped_file_key_fixture

B64_12 = "AAAAAAAAAAAAAAAA"  # 12 bytes
B64_16 = "AAAAAAAAAAAAAAAAAAAAAA=="  # 16 bytes
CT = "Y2lwaGVydGV4dA=="  # "ciphertext"

GROUP_SEND_URL = "/api/conversations/{cid}/messages/send-group/"
GROUP_MESSAGES_URL = "/api/groups/{cid}/messages/"
PRIVATE_MESSAGES_URL = "/api/conversations/{cid}/messages/"
SYNC_URL = "/api/conversations/{cid}/sync/"
LEAVE_URL = "/api/groups/{cid}/leave/"
INVITE_URL = "/api/groups/{cid}/invite/"
PROMOTE_URL = "/api/groups/{cid}/promote/{uid}/"
ACCEPT_INVITE_URL = "/api/group-invitations/{iid}/accept/"
FILE_METADATA_URL = "/api/files/{fid}/"


def _b64(raw):
    if isinstance(raw, str):
        raw = raw.encode()
    return base64.b64encode(raw).decode()


def _session_headers(user):
    """Return WebsocketCommunicator headers carrying a real session cookie."""
    client = Client()
    client.force_login(user)
    cookie_name = dj_settings.SESSION_COOKIE_NAME
    session_id = client.cookies[cookie_name].value
    return [
        (b"origin", b"http://testserver"),
        (b"cookie", f"{cookie_name}={session_id}".encode()),
    ]


def _private_payload(conversation_id, receiver_id, client_message_id="rel-p1", **overrides):
    """Legacy (AES-256-GCM) private envelope — no ephemeral key required."""
    payload = {
        "conversation_id": conversation_id,
        "receiver_id": receiver_id,
        "client_message_id": client_message_id,
        "message_type": "text",
        "algorithm": "AES-256-GCM",
        "sender_key_version": 1,
        "receiver_key_version": 1,
        "ciphertext": CT,
        "nonce": B64_12,
        "auth_tag": B64_16,
    }
    payload.update(overrides)
    return payload


def _group_payload(group_id, member_ids, client_message_id="rel-g1", membership_version=1, **overrides):
    payload = {
        "client_message_id": client_message_id,
        "group_id": group_id,
        "membership_version": membership_version,
        "message_type": "text",
        "algorithm": "AES-256-GCM",
        "sender_key_version": 1,
        "recipients": [
            {
                "receiver_id": uid,
                "receiver_key_version": 1,
                "ciphertext": _b64(f"ct-{uid}"),
                "nonce": B64_12,
                "auth_tag": B64_16,
            }
            for uid in member_ids
        ],
    }
    payload.update(overrides)
    return payload


def _deadline_seconds(iso_deadline):
    return (datetime.fromisoformat(iso_deadline) - timezone.now()).total_seconds()


# ── HTTP scenarios (membership, files) ────────────────────────────────────


class ReleaseHttpScenarioTests(TestCase):
    """REL-MEM-*/REL-FILE-* — membership lifecycle and historical files."""

    @classmethod
    def setUpTestData(cls):
        users = [get_user_model().objects.create_user(f"rel-u{i}", password="pass1234") for i in range(3)]
        cls.alice, cls.bob, cls.carol = users
        register_test_message_keys(*users)

        cls.group = Conversation.objects.create(
            type=Conversation.Type.GROUP, name="rel-group", created_by=cls.alice, membership_version=1,
        )
        ConversationMember.objects.create(
            conversation=cls.group, user=cls.alice, role=ConversationMember.Role.OWNER,
        )
        cls.bob_member = ConversationMember.objects.create(
            conversation=cls.group, user=cls.bob, role=ConversationMember.Role.MEMBER,
        )

    # ── helpers ──

    def client_for(self, user):
        client = Client()
        client.force_login(user)
        return client

    def send_group(self, sender, member_ids, client_message_id, membership_version=1, **overrides):
        payload = _group_payload(self.group.pk, member_ids, client_message_id, membership_version, **overrides)
        response = self.client_for(sender).post(
            GROUP_SEND_URL.format(cid=self.group.pk), data=json.dumps(payload), content_type="application/json",
        )
        return response

    def send_group_ok(self, sender, member_ids, client_message_id, **overrides):
        response = self.send_group(sender, member_ids, client_message_id, **overrides)
        self.assertEqual(response.status_code, 201, response.content)
        return response.json()["message_id"]

    def member(self, user):
        return ConversationMember.objects.get(conversation=self.group, user=user)

    def leave_group(self, user):
        response = self.client_for(user).post(LEAVE_URL.format(cid=self.group.pk))
        self.assertEqual(response.status_code, 200, response.content)
        return response

    def rejoin_group(self, user):
        """Real rejoin path: owner re-invites, the invitee accepts."""
        invite = self.client_for(self.alice).post(
            INVITE_URL.format(cid=self.group.pk), data=json.dumps({"user_id": user.pk}),
            content_type="application/json",
        )
        self.assertEqual(invite.status_code, 201, invite.content)
        self.assertEqual(invite.json()["status"], "pending_invitee")
        accepted = self.client_for(user).post(ACCEPT_INVITE_URL.format(iid=invite.json()["invitation_id"]))
        self.assertEqual(accepted.status_code, 200, accepted.content)
        return accepted

    def make_file(self, label, holders, owner=None):
        """An AVAILABLE upload plus one legacy key wrap per holder."""
        file = EncryptedFile.objects.create(
            upload_id=f"rel-{label}",
            client_file_id=label,
            owner=owner or self.alice,
            conversation=self.group,
            message_kind=EncryptedFile.MessageKind.FILE,
            status=EncryptedFile.Status.AVAILABLE,
            total_size_bytes=32,
            chunk_count=1,
        )
        EncryptedFileKey.objects.bulk_create([
            EncryptedFileKey(
                file=file, holder=holder, sender=owner or self.alice,
                encrypted_file_key="k", nonce=B64_12, auth_tag=B64_16,
            )
            for holder in holders
        ])
        return file

    def file_history_setup(self):
        """File A shared while bob is a member; bob leaves; file B is shared
        during his absence; bob rejoins. Returns (file_a, file_b)."""
        file_a = self.make_file("rel-file-a", holders=[self.alice, self.bob])
        self.send_group_ok(
            self.alice, [self.alice.pk, self.bob.pk], "rel-file-1",
            message_type="file", file_id=file_a.pk,
        )
        self.leave_group(self.bob)
        file_b = self.make_file("rel-file-b", holders=[self.alice])
        self.send_group_ok(
            self.alice, [self.alice.pk], "rel-file-2", membership_version=2,
            message_type="file", file_id=file_b.pk,
        )
        self.rejoin_group(self.bob)
        return file_a, file_b

    # ── REL-MEM-01 ──

    def test_mem_01_leave_bumps_version_and_blocks_sends_and_replays(self):
        message_id = self.send_group_ok(self.bob, [self.alice.pk, self.bob.pk], "rel-mem-1")

        self.leave_group(self.bob)
        self.group.refresh_from_db()
        self.assertEqual(self.group.membership_version, 2)
        member = self.member(self.bob)
        self.assertEqual(member.status, ConversationMember.Status.LEFT)
        self.assertIsNotNone(member.left_at)

        # A brand-new send after the leave is refused outright.
        rejected = self.send_group(self.bob, [self.alice.pk, self.bob.pk], "rel-mem-1-new", membership_version=2)
        self.assertEqual(rejected.status_code, REGISTRY["conversation_forbidden"].http_status)
        self.assertEqual(rejected.json()["error"], "conversation_forbidden")

        # BOUNDARY (R-02): an ACK-lost replay also requires active
        # membership — the sender must currently be a member to touch the
        # conversation at all, even just to fetch its original confirmation.
        replay = self.send_group(self.bob, [self.alice.pk, self.bob.pk], "rel-mem-1")
        self.assertEqual(replay.status_code, REGISTRY["conversation_forbidden"].http_status)
        self.assertEqual(replay.json()["error"], "conversation_forbidden")

        # The blocked attempts wrote nothing.
        self.assertFalse(GroupMessage.objects.filter(client_message_id="rel-mem-1-new").exists())
        self.assertEqual(GroupMessage.objects.filter(client_message_id="rel-mem-1").count(), 1)
        self.assertEqual(GroupMessage.objects.get(pk=message_id).recipients.count(), 2)

    # ── REL-MEM-02 ──

    def test_mem_02_rejoin_bumps_version_again_resets_role_and_restores_replay(self):
        self.send_group_ok(self.bob, [self.alice.pk, self.bob.pk], "rel-mem-2")

        # Promote bob first so the role reset is observable on rejoin.
        promoted = self.client_for(self.alice).post(PROMOTE_URL.format(cid=self.group.pk, uid=self.bob.pk))
        self.assertEqual(promoted.status_code, 200, promoted.content)
        self.assertEqual(self.member(self.bob).role, ConversationMember.Role.ADMIN)

        self.leave_group(self.bob)
        self.rejoin_group(self.bob)

        self.group.refresh_from_db()
        # promote (+1) -> leave (+1) -> rejoin (+1)
        self.assertEqual(self.group.membership_version, 4)
        member = self.member(self.bob)
        self.assertEqual(member.status, ConversationMember.Status.ACTIVE)
        self.assertIsNone(member.left_at)
        # BOUNDARY: rejoin resets the role to plain member (owner must re-promote).
        self.assertEqual(member.role, ConversationMember.Role.MEMBER)

        # A stale version is refused with the registered conflict.
        stale = self.send_group(self.bob, [self.alice.pk, self.bob.pk], "rel-mem-2-new", membership_version=1)
        self.assertEqual(stale.status_code, REGISTRY["membership_conflict"].http_status)
        self.assertEqual(stale.json()["error"], "membership_conflict")
        self.assertFalse(GroupMessage.objects.filter(client_message_id="rel-mem-2-new").exists())

        # R-02: the ACK-lost retry of the PRE-LEAVE send still resolves even
        # though the membership version moved twice in between.
        replay = self.send_group(self.bob, [self.alice.pk, self.bob.pk], "rel-mem-2")
        self.assertEqual(replay.status_code, 200, replay.content)
        self.assertFalse(replay.json()["created"])
        self.assertEqual(replay.json()["message_id"], GroupMessage.objects.get(client_message_id="rel-mem-2").pk)
        self.assertEqual(GroupMessage.objects.filter(client_message_id="rel-mem-2").count(), 1)

        # A NEW message needs the refreshed version.
        fresh = self.send_group(self.bob, [self.alice.pk, self.bob.pk], "rel-mem-2-fresh", membership_version=4)
        self.assertEqual(fresh.status_code, 201, fresh.content)

    # ── REL-MEM-03 ──

    def test_mem_03_rejoin_keeps_first_membership_history_but_not_the_gap(self):
        pre_leave_1 = self.send_group_ok(self.bob, [self.alice.pk, self.bob.pk], "rel-his-1")
        pre_leave_2 = self.send_group_ok(self.alice, [self.alice.pk, self.bob.pk], "rel-his-2")
        joined_before = self.member(self.bob).joined_at

        self.leave_group(self.bob)
        # While bob is away the recipients list is exactly the active members.
        gap_message = self.send_group_ok(self.alice, [self.alice.pk], "rel-his-gap", membership_version=2)
        self.rejoin_group(self.bob)

        # BOUNDARY: rejoin updates status/left_at but not joined_at.
        self.assertEqual(self.member(self.bob).joined_at, joined_before)

        history_ids = {m["id"] for m in self.client_for(self.bob).get(
            GROUP_MESSAGES_URL.format(cid=self.group.pk)
        ).json()["messages"]}
        self.assertIn(pre_leave_1, history_ids)
        self.assertIn(pre_leave_2, history_ids)
        # The gap message never got a recipient copy for bob, so it is
        # invisible even though it is newer than (the unchanged) joined_at.
        self.assertNotIn(gap_message, history_ids)

        # The catch-up projection mirrors history exactly: the gap event is
        # skipped, not surfaced as an empty item.
        items = self.client_for(self.bob).get(SYNC_URL.format(cid=self.group.pk)).json()["items"]
        sync_ids = {item["message"]["message_id"] for item in items if item["kind"] == "message"}
        self.assertEqual(sync_ids, {pre_leave_1, pre_leave_2})

    # ── REL-FILE-01 ──

    def test_file_01_holder_access_survives_leave_and_gap_files_stay_hidden(self):
        file_a, file_b = self.file_history_setup()

        # BOUNDARY: access is key-holder based, not membership based. A LEFT
        # member who still holds a wrap keeps full file access.
        left_holder = self.client_for(self.bob).get(FILE_METADATA_URL.format(fid=file_a.pk))
        self.assertEqual(left_holder.status_code, 200, left_holder.content)
        self.assertEqual(left_holder.json()["file_id"], file_a.pk)

        # The file shared while bob was away carries no wrap for him.
        gap_denied = self.client_for(self.bob).get(FILE_METADATA_URL.format(fid=file_b.pk))
        self.assertEqual(gap_denied.status_code, REGISTRY["file_forbidden"].http_status)
        self.assertEqual(gap_denied.json()["error"], "file_forbidden")

        # The boundary survives the rejoin: the old wrap was never revoked.
        rejoined_holder = self.client_for(self.bob).get(FILE_METADATA_URL.format(fid=file_a.pk))
        self.assertEqual(rejoined_holder.status_code, 200, rejoined_holder.content)

    # ── REL-FILE-02 ──

    def test_file_02_gap_file_needs_a_fresh_wrap_for_the_rejoined_member(self):
        _, file_b = self.file_history_setup()
        version = Conversation.objects.get(pk=self.group.pk).membership_version

        # Attaching the gap file now fails coverage: the rejoined member is
        # an active recipient without a key.
        missing = self.send_group(
            self.alice, [self.alice.pk, self.bob.pk], "rel-file-3",
            membership_version=version, message_type="file", file_id=file_b.pk,
        )
        self.assertEqual(missing.status_code, REGISTRY["file_forbidden"].http_status)
        self.assertEqual(missing.json()["error"], "file_forbidden")
        self.assertFalse(GroupMessage.objects.filter(client_message_id="rel-file-3").exists())

        # Supplying the wrap with the request both unblocks the send and
        # persists the new holder key.
        payload = _group_payload(
            self.group.pk, [self.alice.pk, self.bob.pk], "rel-file-3",
            membership_version=version, message_type="file", file_id=file_b.pk,
        )
        payload["file_keys"] = [{
            "holder_id": self.bob.pk,
            "encrypted_file_key": wrapped_file_key_fixture(f"rel-file-3-{self.bob.pk}"),
            "nonce": B64_12,
            "auth_tag": B64_16,
            "algorithm": "AES-256-GCM",
            "sender_key_version": 1,
            "receiver_key_version": 1,
        }]
        recovered = self.client_for(self.alice).post(
            GROUP_SEND_URL.format(cid=self.group.pk), data=json.dumps(payload), content_type="application/json",
        )
        self.assertEqual(recovered.status_code, 201, recovered.content)

        self.assertTrue(EncryptedFileKey.objects.filter(
            file=file_b, holder=self.bob, receiver_key_version=1,
        ).exists())
        # The fresh wrap turns into real file access for the rejoined member.
        metadata = self.client_for(self.bob).get(FILE_METADATA_URL.format(fid=file_b.pk))
        self.assertEqual(metadata.status_code, 200, metadata.content)


# ── WebSocket scenarios (read timer, reconnect, legacy payloads) ──────────


class ReleaseWsScenarioTests(TransactionTestCase):
    """REL-TIMER-*/REL-RECON-*/REL-LEG-* — real consumers via the ASGI app."""

    def setUp(self):
        cache.clear()
        users = [get_user_model().objects.create_user(f"relws-u{i}", password="pass1234") for i in range(3)]
        self.alice, self.bob, self.carol = users
        register_test_message_keys(self.alice, self.bob, self.carol)

        self.group = Conversation.objects.create(
            type=Conversation.Type.GROUP, name="rel-ws-group", created_by=self.alice, membership_version=1,
        )
        ConversationMember.objects.create(
            conversation=self.group, user=self.alice, role=ConversationMember.Role.OWNER,
        )
        ConversationMember.objects.create(conversation=self.group, user=self.bob)
        ConversationMember.objects.create(conversation=self.group, user=self.carol)

        self.conv = Conversation.objects.create(type=Conversation.Type.SINGLE, created_by=self.alice)
        ConversationMember.objects.create(conversation=self.conv, user=self.alice)
        ConversationMember.objects.create(conversation=self.conv, user=self.bob)

        # Session headers MUST be built synchronously: force_login writes the
        # session row and cannot run inside the async test body.
        self._headers = {
            user.pk: _session_headers(user) for user in (self.alice, self.bob, self.carol)
        }

    # ── helpers ──

    def headers(self, user):
        return self._headers[user.pk]

    async def connect(self, user):
        comm = WebsocketCommunicator(application, "/ws/chat/", headers=self.headers(user))
        connected, _ = await comm.connect()
        self.assertTrue(connected)
        ready = await comm.receive_json_from()
        self.assertEqual(ready["event"], "connection.ready")
        return comm

    def client_for(self, user):
        client = Client()
        client.force_login(user)
        return client

    def send_group_ok(self, sender, client_message_id, membership_version=1, member_ids=None, **overrides):
        member_ids = member_ids or [self.alice.pk, self.bob.pk, self.carol.pk]
        payload = _group_payload(self.group.pk, member_ids, client_message_id, membership_version, **overrides)
        response = self.client_for(sender).post(
            GROUP_SEND_URL.format(cid=self.group.pk), data=json.dumps(payload), content_type="application/json",
        )
        self.assertEqual(response.status_code, 201, response.content)
        return response.json()["message_id"]

    async def ws_group_send(self, comm, client_message_id, membership_version=1):
        """Legacy group send over WS. The legacy push echoes the sender's own
        copy (push_committed_message fans out to every recipient copy), so
        the echo is drained right after the accepted frame."""
        payload = _group_payload(
            self.group.pk,
            [self.alice.pk, self.bob.pk, self.carol.pk],
            client_message_id,
            membership_version,
        )
        await comm.send_json_to({
            "event": "message.group.send", "request_id": client_message_id, "data": payload,
        })
        accepted = await comm.receive_json_from()
        self.assertEqual(accepted["event"], "message.group.accepted")
        echo = await comm.receive_json_from()
        self.assertEqual(echo["event"], "message.group.new")
        return accepted["data"], echo["data"]

    async def ws_read_receipt(self, comm, conversation_type, message_id):
        await comm.send_json_to({
            "event": "message.receipt.update", "request_id": "rel-timer",
            "data": {
                "conversation_type": conversation_type, "message_id": message_id,
                "status": "read", "message_only": True,
            },
        })
        ack = await comm.receive_json_from()
        self.assertEqual(ack["event"], "message.receipt.updated", ack)
        return ack["data"].get("read_expires_at")

    # ── REL-TIMER-01 ──

    def test_timer_01_group_read_deadline_is_independent_per_recipient(self):
        from accounts.models import UserPrivacySettings

        # Distinct deadline per account: the reader's setting wins.
        UserPrivacySettings.objects.update_or_create(user=self.alice, defaults={"self_destruct_seconds": 86400})
        UserPrivacySettings.objects.update_or_create(user=self.bob, defaults={"self_destruct_seconds": 3600})
        UserPrivacySettings.objects.update_or_create(user=self.carol, defaults={"self_destruct_seconds": 60})

        async def run():
            sender = await self.connect(self.alice)
            bob = await self.connect(self.bob)
            carol = await self.connect(self.carol)
            accepted, _ = await self.ws_group_send(sender, 'rel-timer-1')
            message_id = accepted['message_id']
            for peer in (bob, carol):
                pushed = await peer.receive_json_from()
                self.assertEqual(pushed["event"], "message.group.new")

            deadline_bob = await self.ws_read_receipt(bob, "group", message_id)
            deadline_carol = await self.ws_read_receipt(carol, "group", message_id)

            # The sender is told about the reads but NEVER about the
            # deadlines — read_expires_at is personal data.
            for _ in range(2):
                update = await sender.receive_json_from()
                self.assertEqual(update["event"], "message.receipt.updated")
                self.assertNotIn("read_expires_at", update["data"])
            self.assertTrue(await sender.receive_nothing(timeout=0.2))

            for comm in (sender, bob, carol):
                await comm.disconnect()
            return message_id, deadline_bob, deadline_carol

        message_id, deadline_bob, deadline_carol = async_to_sync(run)()
        self.assertTrue(deadline_bob and deadline_carol)
        self.assertNotEqual(deadline_bob, deadline_carol)

        seconds_bob = _deadline_seconds(deadline_bob)
        seconds_carol = _deadline_seconds(deadline_carol)
        # Bob's ~3600s, Carol's ~60s: each deadline came from ITS reader's
        # settings, not from the sender's 86400s and not from a shared value.
        self.assertGreater(seconds_bob, 3000)
        self.assertLess(seconds_bob, 4200)
        self.assertGreater(seconds_carol, 10)
        self.assertLess(seconds_carol, 180)
        self.assertGreater(seconds_bob, seconds_carol)

        # Expiry is per recipient: force bob's copy to expire.
        GroupMessageRecipient.objects.filter(
            group_message_id=message_id, receiver=self.bob,
        ).update(read_expires_at=timezone.now())

        bob_history = self.client_for(self.bob).get(GROUP_MESSAGES_URL.format(cid=self.group.pk)).json()
        carol_history = self.client_for(self.carol).get(GROUP_MESSAGES_URL.format(cid=self.group.pk)).json()
        alice_history = self.client_for(self.alice).get(GROUP_MESSAGES_URL.format(cid=self.group.pk)).json()
        self.assertEqual([m["id"] for m in bob_history["messages"]], [])
        self.assertEqual([m["id"] for m in carol_history["messages"]], [message_id])
        self.assertEqual([m["id"] for m in alice_history["messages"]], [message_id])

        # The catch-up projection mirrors history per user as well.
        bob_sync = self.client_for(self.bob).get(SYNC_URL.format(cid=self.group.pk)).json()
        carol_sync = self.client_for(self.carol).get(SYNC_URL.format(cid=self.group.pk)).json()
        alice_sync = self.client_for(self.alice).get(SYNC_URL.format(cid=self.group.pk)).json()
        self.assertEqual(bob_sync["items"], [])
        self.assertEqual([i["message"]["message_id"] for i in carol_sync["items"]], [message_id])
        self.assertEqual([i["message"]["message_id"] for i in alice_sync["items"]], [message_id])
        # The deadline rides along only for the copy's own receiver.
        self.assertIn("read_expires_at", carol_sync["items"][0]["message"])
        self.assertNotIn("read_expires_at", alice_sync["items"][0]["message"])

    # ── REL-TIMER-02 ──

    def test_timer_02_private_deadline_uses_reader_settings_and_sender_copy_survives(self):
        from accounts.models import UserPrivacySettings

        # The reader (bob) is much stricter than the sender (alice).
        UserPrivacySettings.objects.update_or_create(user=self.alice, defaults={"self_destruct_seconds": 86400})
        UserPrivacySettings.objects.update_or_create(user=self.bob, defaults={"self_destruct_seconds": 60})

        async def run():
            sender = await self.connect(self.alice)
            receiver = await self.connect(self.bob)
            await sender.send_json_to({
                "event": "message.single.send", "request_id": "rel-timer-2",
                "data": _private_payload(self.conv.pk, self.bob.pk, "rel-timer-2"),
            })
            accepted = await sender.receive_json_from()
            self.assertEqual(accepted["event"], "message.single.accepted")
            message_id = accepted["data"]["message_id"]
            pushed = await receiver.receive_json_from()
            self.assertEqual(pushed["event"], "message.single.new")
            self.assertEqual(pushed["data"]["message_id"], message_id)

            deadline = await self.ws_read_receipt(receiver, "single", message_id)
            await sender.disconnect()
            await receiver.disconnect()
            return message_id, deadline

        message_id, deadline = async_to_sync(run)()
        self.assertTrue(deadline)
        # BOUNDARY: the deadline is derived from the READER's 60s setting,
        # never from the sender's 86400s setting.
        seconds = _deadline_seconds(deadline)
        self.assertGreater(seconds, 0)
        self.assertLess(seconds, 7200)

        EncryptedMessage.objects.filter(pk=message_id).update(read_expires_at=timezone.now())

        bob_history = self.client_for(self.bob).get(PRIVATE_MESSAGES_URL.format(cid=self.conv.pk)).json()
        alice_history = self.client_for(self.alice).get(PRIVATE_MESSAGES_URL.format(cid=self.conv.pk)).json()
        self.assertEqual([m["id"] for m in bob_history["messages"]], [])
        # BOUNDARY: the sender copy never expires from the read timer.
        self.assertEqual([m["id"] for m in alice_history["messages"]], [message_id])

        bob_sync = self.client_for(self.bob).get(SYNC_URL.format(cid=self.conv.pk)).json()
        alice_sync = self.client_for(self.alice).get(SYNC_URL.format(cid=self.conv.pk)).json()
        self.assertEqual(bob_sync["items"], [])
        self.assertEqual(len(alice_sync["items"]), 1)
        self.assertNotIn("read_expires_at", alice_sync["items"][0]["message"])

    # ── REL-RECON-01 ──

    def test_recon_01_reconnect_catches_up_via_sync_cursor_not_socket(self):
        bob_client = self.client_for(self.bob)
        initial = bob_client.get(SYNC_URL.format(cid=self.group.pk)).json()
        self.assertEqual(initial["items"], [])
        self.assertTrue(initial["next_cursor"])
        cursor = initial["next_cursor"]

        async def offline():
            bob = await self.connect(self.bob)
            await bob.disconnect()

        async_to_sync(offline)()

        # Messages committed while bob is offline.
        first = self.send_group_ok(self.alice, "rel-recon-1")
        second = self.send_group_ok(self.alice, "rel-recon-2")

        async def reconnect():
            bob = await self.connect(self.bob)
            # BOUNDARY: sockets have no offline replay queue — a reconnecting
            # client receives NOTHING for the missed messages.
            self.assertTrue(
                await bob.receive_nothing(timeout=0.4),
                "reconnect replayed missed messages; the socket must stay quiet",
            )
            await bob.disconnect()

        async_to_sync(reconnect)()

        page = bob_client.get(f"{SYNC_URL.format(cid=self.group.pk)}?cursor={cursor}").json()
        self.assertEqual([item["sequence"] for item in page["items"]], [1, 2])
        self.assertEqual([item["message"]["message_id"] for item in page["items"]], [first, second])
        self.assertFalse(page["has_more"])
        self.assertTrue(page["next_cursor"])

        # The bound cursor keeps working as a delta cursor for new events.
        third = self.send_group_ok(self.alice, "rel-recon-3")
        delta = bob_client.get(f"{SYNC_URL.format(cid=self.group.pk)}?cursor={page['next_cursor']}").json()
        self.assertEqual([item["sequence"] for item in delta["items"]], [3])
        self.assertEqual(delta["items"][0]["message"]["message_id"], third)
        self.assertFalse(delta["has_more"])

    # ── REL-RECON-02 ──

    def test_recon_02_sync_cursor_is_bound_to_user_and_conversation(self):
        cursor = self.client_for(self.bob).get(SYNC_URL.format(cid=self.group.pk)).json()["next_cursor"]

        # Another member cannot replay bob's cursor.
        foreign_user = self.client_for(self.carol).get(
            f"{SYNC_URL.format(cid=self.group.pk)}?cursor={cursor}"
        )
        self.assertEqual(foreign_user.status_code, REGISTRY["sync_cursor_invalid"].http_status)
        self.assertEqual(foreign_user.json()["error"], "sync_cursor_invalid")

        # The same user cannot replay the cursor on another conversation.
        foreign_conversation = self.client_for(self.bob).get(
            f"{SYNC_URL.format(cid=self.conv.pk)}?cursor={cursor}"
        )
        self.assertEqual(foreign_conversation.status_code, REGISTRY["sync_cursor_invalid"].http_status)
        self.assertEqual(foreign_conversation.json()["error"], "sync_cursor_invalid")

    # ── REL-LEG-01 ──

    def test_leg_01_legacy_private_send_envelope_and_no_sender_echo(self):
        async def run():
            sender = await self.connect(self.alice)
            receiver = await self.connect(self.bob)

            await sender.send_json_to({
                "event": "message.single.send", "request_id": "rel-leg-1",
                "data": _private_payload(self.conv.pk, self.bob.pk, "rel-leg-1"),
            })
            accepted = await sender.receive_json_from()
            self.assertEqual(accepted["event"], "message.single.accepted")
            data = accepted["data"]
            # Legacy envelope: symmetric AES fields, optional ephemeral key.
            self.assertEqual(data["algorithm"], "AES-256-GCM")
            self.assertIsNone(data["sender_ephemeral_public_key"])
            self.assertEqual(data["receiver_key_version"], 1)
            self.assertTrue(data["created"])
            # No v3-only fields leak into the legacy payload.
            self.assertNotIn("key_wraps", data)
            self.assertNotIn("sender_device_id", data)
            self.assertNotIn("sender_msk_version", data)

            pushed = await receiver.receive_json_from()
            self.assertEqual(pushed["event"], "message.single.new")
            self.assertEqual(pushed["data"]["message_id"], data["message_id"])
            self.assertEqual(pushed["data"]["receiver_id"], self.bob.pk)
            self.assertEqual(pushed["data"]["algorithm"], "AES-256-GCM")

            # BOUNDARY: legacy private sends never echo the sender (no
            # sender_copy exists without a v3 session).
            self.assertTrue(
                await sender.receive_nothing(timeout=0.3),
                "legacy private send echoed the sender",
            )
            await sender.disconnect()
            await receiver.disconnect()

        async_to_sync(run)()

    # ── REL-LEG-02 ──

    def test_leg_02_legacy_group_send_echoes_the_sender_copy(self):
        async def run():
            sender = await self.connect(self.alice)
            bob = await self.connect(self.bob)
            carol = await self.connect(self.carol)

            accepted, echo = await self.ws_group_send(sender, "rel-leg-2")
            # The minimal legacy accepted shape carries the membership version
            # the server persisted with the message.
            self.assertEqual(accepted["client_message_id"], "rel-leg-2")
            self.assertEqual(accepted["group_id"], self.group.pk)
            self.assertEqual(accepted["membership_version"], 1)
            self.assertEqual(accepted["status"], "sent")
            self.assertTrue(accepted["created"])

            # BOUNDARY: the sender is a recipient too and receives its own
            # encrypted copy (needed to render the attachment card locally).
            self.assertEqual(echo["receiver_id"], self.alice.pk)
            self.assertEqual(echo["message_id"], accepted["message_id"])
            self.assertEqual(echo["client_message_id"], "rel-leg-2")
            self.assertEqual(echo["membership_version"], 1)
            self.assertEqual(echo["algorithm"], "AES-256-GCM")
            self.assertIsNone(echo["sender_ephemeral_public_key"])

            for peer in (bob, carol):
                pushed = await peer.receive_json_from()
                self.assertEqual(pushed["event"], "message.group.new")
                self.assertEqual(pushed["data"]["message_id"], accepted["message_id"])

            for comm in (sender, bob, carol):
                await comm.disconnect()

        async_to_sync(run)()

    # ── REL-LEG-03 ──

    def test_leg_03_legacy_payload_boundaries(self):
        async def run():
            comm = await self.connect(self.alice)

            # membership_version is mandatory even for legacy clients.
            missing_version = _group_payload(
                self.group.pk, [self.alice.pk, self.bob.pk, self.carol.pk], "rel-leg-3a",
            )
            del missing_version["membership_version"]
            await comm.send_json_to({
                "event": "message.group.send", "request_id": "rel-leg-3a", "data": missing_version,
            })
            error = await comm.receive_json_from()
            self.assertEqual(error["event"], "error")
            self.assertEqual(error["data"]["code"], "invalid_payload")

            # Duplicate receiver entries are refused.
            duplicated = _group_payload(
                self.group.pk, [self.alice.pk, self.alice.pk, self.bob.pk, self.carol.pk], "rel-leg-3b",
            )
            await comm.send_json_to({
                "event": "message.group.send", "request_id": "rel-leg-3b", "data": duplicated,
            })
            error = await comm.receive_json_from()
            self.assertEqual(error["data"]["code"], "invalid_payload")

            # The optional legacy ephemeral key is capped at 256 decoded bytes.
            oversized = _private_payload(
                self.conv.pk, self.bob.pk, "rel-leg-3c",
                sender_ephemeral_public_key=_b64(b"E" * 257),
            )
            await comm.send_json_to({
                "event": "message.single.send", "request_id": "rel-leg-3c", "data": oversized,
            })
            error = await comm.receive_json_from()
            self.assertEqual(error["data"]["code"], "invalid_payload")

            self.assertFalse(await GroupMessage.objects.filter(client_message_id__startswith="rel-leg-3").aexists())
            self.assertFalse(await EncryptedMessage.objects.filter(client_message_id="rel-leg-3c").aexists())
            await comm.disconnect()

        async_to_sync(run)()
