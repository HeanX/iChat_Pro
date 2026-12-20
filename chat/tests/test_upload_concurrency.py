"""Exercise attachment request ordering with separate PostgreSQL connections."""

import hashlib
from io import StringIO
import json
import os
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from datetime import timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event
from time import monotonic, sleep
from unittest import skipUnless
from unittest.mock import patch

from asgiref.sync import async_to_sync, sync_to_async
from channels.layers import get_channel_layer
from channels.testing import WebsocketCommunicator
from django.conf import settings
from django.contrib.auth import get_user_model
from django.core.management import call_command
from django.core.files.uploadedfile import SimpleUploadedFile
from django.db import connection, connections, transaction
from django.test import Client, TransactionTestCase, override_settings
from django.test.client import BOUNDARY, MULTIPART_CONTENT, encode_multipart
from django.utils import timezone
from redis.exceptions import ConnectionError as RedisConnectionError

from chat.management.commands import cleanup_expired_uploads
from chat.models import Conversation, ConversationMember, EncryptedFile
from chat.tests.test_http_ws_integration import _session_headers
from ichat_pro.asgi import application


requires_redis = skipUnless(
    settings.CHANNEL_LAYERS['default']['BACKEND'] == 'channels_redis.core.RedisChannelLayer',
    'requires a Redis channel layer',
)


@skipUnless(connection.vendor == "postgresql", "requires PostgreSQL row locks")
class UploadConcurrencyTests(TransactionTestCase):
    def setUp(self):
        media = TemporaryDirectory(prefix="ichat-upload-concurrency-")
        self.addCleanup(media.cleanup)
        self.media = Path(media.name)
        self.enterContext(override_settings(MEDIA_ROOT=self.media))
        users = get_user_model()
        self.owner = users.objects.create_user("upload_owner")
        self.peer = users.objects.create_user("upload_peer")
        self.conversation = Conversation.objects.create(type="single", created_by=self.owner)
        for user in (self.owner, self.peer):
            ConversationMember.objects.create(conversation=self.conversation, user=user)
        self.data = b"synthetic ciphertext"
        self.hash = hashlib.sha256(self.data).hexdigest()
        self.pids = {}
        self.pool = self.enterContext(ThreadPoolExecutor(max_workers=4))

    def create(self, client, client_file_id):
        return client.post("/api/files/uploads/", data=json.dumps({
            "client_file_id": client_file_id,
            "conversation_id": self.conversation.pk,
            "conversation_type": "single",
            "message_kind": "file",
            "total_size_bytes": len(self.data),
            "chunk_count": 1,
        }), content_type="application/json")

    def make_client(self):
        client = Client()
        client.force_login(self.owner)
        return client

    def prepared_upload(self, client_file_id="concurrent"):
        client = self.make_client()
        created = self.create(client, client_file_id)
        self.assertEqual(created.status_code, 201, created.content)
        base = f"/api/files/uploads/{created.json()['upload_id']}/"
        payload = encode_multipart(BOUNDARY, {
            "chunk": SimpleUploadedFile("chunk.bin", self.data),
            "nonce": "AAAAAAAAAAAAAAAA",
            "auth_tag": "AAAAAAAAAAAAAAAAAAAAAA==",
            "ciphertext_sha256": self.hash,
        })
        self.assertEqual(client.put(base + "chunks/0/", payload, MULTIPART_CONTENT).status_code, 200)
        return base, EncryptedFile.objects.get(pk=created.json()["file_id"])

    def complete(self, client, base):
        return client.post(base + "complete/", data=json.dumps({"ciphertext_sha256": self.hash}),
                           content_type="application/json")

    def start(self, label, action, client=None):
        client = client or self.make_client()

        def worker():
            try:
                with connection.cursor() as cursor:
                    cursor.execute("SET lock_timeout = '8s'")
                    cursor.execute("SELECT pg_backend_pid()")
                    self.pids[label] = cursor.fetchone()[0]
                return action(client)
            finally:
                connections.close_all()

        return self.pool.submit(worker)

    def assert_waits_for_lock(self, label, request):
        deadline = monotonic() + 5
        with connection.cursor() as cursor:
            while monotonic() < deadline and not request.done():
                if label in self.pids:
                    cursor.execute("SELECT pg_blocking_pids(%s)", [self.pids[label]])
                    if cursor.fetchone()[0]:
                        return
                sleep(0.01)
        if request.done():
            response = request.result()
            outcome = (response.status_code, response.content) if hasattr(response, "status_code") else response
            self.fail(f"{label} returned before the conflicting commit: {outcome!r}")
        self.fail(f"{label} did not wait on a PostgreSQL lock")

    def test_parallel_creation_reuses_one_id_and_respects_the_last_slot(self):
        client = self.make_client()
        for index in range(4):
            self.assertEqual(self.create(client, f"occupied-{index}").status_code, 201)
        first_client, second_client = self.make_client(), self.make_client()
        with transaction.atomic():
            get_user_model().objects.select_for_update().get(pk=self.owner.pk)
            requests = [
                self.start(label, lambda other: self.create(other, "same-file"), worker_client)
                for label, worker_client in (("first", first_client), ("same", second_client))
            ]
            for label, request in zip(("first", "same"), requests):
                self.assert_waits_for_lock(label, request)
        responses = [request.result(timeout=8) for request in requests]
        self.assertEqual(sorted(response.status_code for response in responses), [200, 201])
        self.assertEqual(responses[0].json()["upload_id"], responses[1].json()["upload_id"])
        self.assertEqual(EncryptedFile.objects.filter(owner=self.owner).count(), 5)
        self.assertEqual(self.create(client, "beyond-capacity").status_code, 429)

    def test_parallel_distinct_creates_compete_for_one_remaining_slot(self):
        client = self.make_client()
        for index in range(4):
            self.assertEqual(self.create(client, f"occupied-{index}").status_code, 201)
        contenders = [(label, self.make_client()) for label in ("one", "two")]
        with transaction.atomic():
            get_user_model().objects.select_for_update().get(pk=self.owner.pk)
            requests = {
                label: self.start(label, lambda other, key=label: self.create(other, key), worker_client)
                for label, worker_client in contenders
            }
            for label, request in requests.items():
                self.assert_waits_for_lock(label, request)
        outcomes = sorted(request.result(timeout=8).status_code for request in requests.values())
        self.assertEqual(outcomes, [201, 429])
        self.assertEqual(EncryptedFile.objects.filter(owner=self.owner).count(), 5)

    def while_saving(self, status, action, followers):
        held, release = Event(), Event()
        save = EncryptedFile.save

        def hold(instance, *args, **kwargs):
            result = save(instance, *args, **kwargs)
            if instance.status == status and not held.is_set():
                held.set()
                if not release.wait(12):
                    raise TimeoutError("upload transaction was not released")
            return result

        with patch.object(EncryptedFile, "save", hold):
            first = self.start("writer", action)
            try:
                self.assertTrue(held.wait(5))
                waiting = {label: self.start(label, request) for label, request in followers.items()}
                for label, request in waiting.items():
                    self.assert_waits_for_lock(label, request)
            finally:
                release.set()
            return first.result(timeout=8), {label: request.result(timeout=8) for label, request in waiting.items()}

    def test_merge_wins_over_cancel_and_concurrent_merge_replays(self):
        base, file = self.prepared_upload()
        complete, others = self.while_saving(EncryptedFile.Status.AVAILABLE, lambda c: self.complete(c, base), {
            "merge": lambda c: self.complete(c, base),
            "cancel": lambda c: c.delete(base + "cancel/"),
            "create-replay": lambda c: self.create(c, "concurrent"),
        })
        self.assertEqual(complete.status_code, 200)
        self.assertEqual(others["merge"].json(), complete.json())
        self.assertEqual(others["cancel"].status_code, 403)
        self.assertEqual(others["create-replay"].json()["status"], "available")
        file.refresh_from_db()
        self.assertEqual((self.media / file.storage_path).read_bytes(), self.data)
        self.assertEqual(file.chunks.count(), 1)

    def test_cancel_wins_over_merge_resume_and_status(self):
        base, file = self.prepared_upload()
        cancelled, others = self.while_saving(EncryptedFile.Status.DELETED, lambda c: c.delete(base + "cancel/"), {
            "merge": lambda c: self.complete(c, base),
            "create-replay": lambda c: self.create(c, "concurrent"),
            "status": lambda c: c.get(base),
        })
        self.assertEqual(cancelled.status_code, 200)
        self.assertEqual(others["merge"].status_code, 403)
        self.assertEqual(others["create-replay"].status_code, 409)
        self.assertEqual(others["status"].json()["status"], "deleted")
        file.refresh_from_db()
        self.assertEqual(file.status, EncryptedFile.Status.DELETED)
        self.assertFalse(file.chunks.exists())
        self.assertFalse((self.media / "uploads" / "chunks" / file.upload_id).exists())

    def test_expiry_cleanup_rechecks_after_a_concurrent_merge_renews_expiry(self):
        base, file = self.prepared_upload()
        old_expiry = timezone.now() + timedelta(minutes=1)
        EncryptedFile.objects.filter(pk=file.pk).update(expires_at=old_expiry)
        output = StringIO()
        with patch.object(cleanup_expired_uploads, "timezone") as cleanup_clock:
            cleanup_clock.now.return_value = old_expiry + timedelta(seconds=1)
            complete, _ = self.while_saving(EncryptedFile.Status.AVAILABLE, lambda c: self.complete(c, base), {
                "cleanup": lambda _client: call_command("cleanup_expired_uploads", stdout=output),
            })
        self.assertEqual(complete.status_code, 200)
        file.refresh_from_db()
        self.assertEqual(file.status, EncryptedFile.Status.AVAILABLE)
        self.assertGreater(file.expires_at, old_expiry)
        self.assertEqual(file.chunks.count(), 1)
        self.assertEqual((self.media / file.storage_path).read_bytes(), self.data)

    def test_orphan_cleanup_skips_quiet_live_uploads(self):
        _, file = self.prepared_upload()
        chunks = self.media / "uploads" / "chunks"
        active = chunks / file.upload_id
        orphan = chunks / "unowned"
        orphan.mkdir()
        old = (timezone.now() - timedelta(hours=2)).timestamp()
        for path in (active, orphan):
            os.utime(path, (old, old))
        call_command("cleanup_expired_uploads", older_than_hours=1, stdout=StringIO())
        self.assertTrue((active / "0").is_file())
        self.assertFalse(orphan.exists())

    def test_cancel_and_expiry_remove_the_file_left_by_a_rolled_back_merge(self):
        from chat import views

        client = self.make_client()
        for action in ('cancel', 'expire'):
            with self.subTest(action=action):
                base, file = self.prepared_upload(action)
                with patch.object(views, '_completed_upload_response', side_effect=OSError('merge rolled back')):
                    with self.assertRaisesRegex(OSError, 'merge rolled back'):
                        self.complete(client, base)
                merged_file = self.media / 'uploads' / 'files' / f'{file.pk}.enc'
                self.assertEqual(merged_file.read_bytes(), self.data)
                file.refresh_from_db()
                self.assertEqual(file.status, 'uploading')
                if action == 'cancel':
                    self.assertEqual(client.delete(base + 'cancel/').status_code, 200)
                else:
                    EncryptedFile.objects.filter(pk=file.pk).update(expires_at=timezone.now() - timedelta(seconds=1))
                    call_command('cleanup_expired_uploads', stdout=StringIO())
                file.refresh_from_db()
                self.assertEqual(file.status, 'deleted')
                self.assertFalse(merged_file.exists())

    @asynccontextmanager
    async def notification_sockets(self):
        sockets = []
        try:
            for user in (self.owner, self.owner, self.peer):
                headers = await sync_to_async(_session_headers)(user)
                socket = WebsocketCommunicator(application, '/ws/chat/', headers=headers)
                sockets.append(socket)
                connected, _ = await socket.connect()
                self.assertTrue(connected)
                self.assertEqual((await socket.receive_json_from())['event'], 'connection.ready')
            yield sockets
        finally:
            for socket in reversed(sockets):
                await socket.disconnect()

    async def assert_completion_notification(self, sockets, file):
        for socket in sockets[:2]:
            self.assertFalse(await socket.receive_nothing(timeout=2), 'missing upload completion notification')
            notification = await socket.receive_json_from()
            self.assertEqual(notification['event'], 'file.upload.completed')
            self.assertEqual(notification['data'], {
                'file_id': file.pk,
                'conversation_id': file.conversation_id,
                'message_kind': file.message_kind,
                'status': 'available',
            })

    async def assert_no_notifications(self, sockets):
        for socket in sockets:
            self.assertTrue(await socket.receive_nothing(timeout=0.15))

    @requires_redis
    def test_merge_notifies_both_owner_sessions_once_after_commit(self):
        base, file = self.prepared_upload()
        client = self.make_client()

        async def run():
            async with self.notification_sockets() as sockets:
                complete, others = await sync_to_async(self.while_saving)(
                    EncryptedFile.Status.AVAILABLE, lambda c: self.complete(c, base), {
                        'merge': lambda c: self.complete(c, base),
                        'resume': lambda c: self.create(c, file.client_file_id),
                    },
                )
                self.assertEqual(complete.status_code, 200)
                self.assertEqual(others['merge'].json(), complete.json())
                self.assertEqual(others['resume'].json()['file_id'], file.pk)
                self.assertEqual(others['resume'].json()['status'], 'available')
                await self.assert_completion_notification(sockets, file)
                status = await sync_to_async(client.get)(base)
                self.assertEqual(status.json()['status'], 'available')
                self.assertEqual(status.json()['missing_chunks'], [])
                await self.assert_no_notifications(sockets)

        async_to_sync(run)()

    @requires_redis
    def test_rolled_back_merge_emits_no_notification(self):
        from chat import views

        base, file = self.prepared_upload()
        client = self.make_client()

        async def run():
            async with self.notification_sockets() as sockets:
                with patch.object(views, '_completed_upload_response', side_effect=OSError('merge rolled back')):
                    with self.assertRaisesRegex(OSError, 'merge rolled back'):
                        await sync_to_async(self.complete)(client, base)
                await self.assert_no_notifications(sockets)
                await file.arefresh_from_db()
                self.assertEqual(file.status, 'uploading')
                self.assertFalse(file.completion_notification_pending)
                response = await sync_to_async(self.complete)(client, base)
                self.assertEqual(response.status_code, 200)
                await self.assert_completion_notification(sockets, file)
                await self.assert_no_notifications(sockets)

        async_to_sync(run)()

    @requires_redis
    def test_resume_retries_a_completion_notification_after_redis_write_failure(self):
        base, file = self.prepared_upload()
        client = self.make_client()

        async def run():
            async with self.notification_sockets() as sockets:
                with patch.object(get_channel_layer(), 'group_send', side_effect=RedisConnectionError('write failed')):
                    complete = await sync_to_async(self.complete)(client, base)
                self.assertEqual(complete.status_code, 200)
                await file.arefresh_from_db()
                self.assertEqual(file.status, 'available')
                self.assertEqual(file.ciphertext_sha256, self.hash)
                self.assertTrue(file.completion_notification_pending)
                await self.assert_no_notifications(sockets)

                resumed = await sync_to_async(self.create)(client, file.client_file_id)
                self.assertEqual(resumed.status_code, 200)
                self.assertEqual(resumed.json()['status'], 'available')
                self.assertEqual(resumed.json()['file_id'], file.pk)
                await self.assert_completion_notification(sockets, file)
                await file.arefresh_from_db()
                self.assertFalse(file.completion_notification_pending)
                replay = await sync_to_async(self.complete)(client, base)
                self.assertEqual(replay.json(), complete.json())
                await self.assert_no_notifications(sockets)

        async_to_sync(run)()

    @requires_redis
    def test_complete_retries_a_pending_notification_only_for_the_valid_receipt(self):
        base, file = self.prepared_upload()
        client = self.make_client()
        peer_client = Client()
        peer_client.force_login(self.peer)

        async def run():
            async with self.notification_sockets() as sockets:
                with patch.object(get_channel_layer(), 'group_send', side_effect=RedisConnectionError('write failed')):
                    original = await sync_to_async(self.complete)(client, base)
                self.assertEqual(original.status_code, 200)
                forbidden = await sync_to_async(self.complete)(peer_client, base)
                self.assertEqual(forbidden.status_code, 403)
                mismatch = await sync_to_async(client.post)(
                    base + 'complete/', {'ciphertext_sha256': '0' * 64}, content_type='application/json',
                )
                self.assertEqual(mismatch.status_code, 400)
                await self.assert_no_notifications(sockets)

                retried = await sync_to_async(self.complete)(client, base)
                self.assertEqual(retried.json(), original.json())
                await self.assert_completion_notification(sockets, file)
                await self.assert_no_notifications(sockets)

        async_to_sync(run)()

    @requires_redis
    def test_concurrent_retries_after_redis_accepted_the_event_dont_duplicate_it(self):
        base, file = self.prepared_upload()
        client = self.make_client()
        layer = get_channel_layer()
        real_send = layer.group_send

        async def send_then_lose_reply(group, event):
            await real_send(group, event)
            raise RedisConnectionError('Redis reply lost after enqueue')

        def retry_both_requests():
            complete_client, resume_client = self.make_client(), self.make_client()
            with transaction.atomic():
                EncryptedFile.objects.select_for_update().get(pk=file.pk)
                completing = self.start('complete', lambda c: self.complete(c, base), complete_client)
                resuming = self.start('resume', lambda c: self.create(c, file.client_file_id), resume_client)
                self.assert_waits_for_lock('complete', completing)
                self.assert_waits_for_lock('resume', resuming)
            return completing.result(timeout=8), resuming.result(timeout=8)

        async def run():
            async with self.notification_sockets() as sockets:
                with patch.object(layer, 'group_send', side_effect=send_then_lose_reply):
                    original = await sync_to_async(self.complete)(client, base)
                self.assertEqual(original.status_code, 200)
                await self.assert_completion_notification(sockets, file)
                await file.arefresh_from_db()
                self.assertTrue(file.completion_notification_pending)

                with patch.object(layer, 'group_send', wraps=real_send) as sends:
                    completed, resumed = await sync_to_async(retry_both_requests)()
                    sends.assert_awaited_once()
                self.assertEqual(completed.json(), original.json())
                self.assertEqual(resumed.status_code, 200)
                self.assertEqual(resumed.json()['status'], 'available')
                self.assertEqual(resumed.json()['file_id'], file.pk)
                await file.arefresh_from_db()
                self.assertFalse(file.completion_notification_pending)
                await self.assert_no_notifications(sockets)

        async_to_sync(run)()

    @requires_redis
    def test_legacy_available_upload_replays_without_sending_a_notification(self):
        client = self.make_client()
        file = EncryptedFile.objects.create(
            owner=self.owner, conversation=self.conversation, upload_id='legacy-upload',
            client_file_id='legacy-file', message_kind='file', status='available',
            total_size_bytes=len(self.data), chunk_count=1, ciphertext_sha256=self.hash,
        )

        async def run():
            async with self.notification_sockets() as sockets:
                resumed = await sync_to_async(self.create)(client, file.client_file_id)
                completed = await sync_to_async(self.complete)(client, f'/api/files/uploads/{file.upload_id}/')
                for response in (resumed, completed):
                    self.assertEqual(response.status_code, 200)
                    self.assertEqual(response.json()['file_id'], file.pk)
                    self.assertEqual(response.json()['status'], 'available')
                await self.assert_no_notifications(sockets)

        async_to_sync(run)()
