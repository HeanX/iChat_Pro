"""M2 integration tests for v3 message transactions and per-device projections."""

from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from io import StringIO
import asyncio
import json
from pathlib import Path
from threading import Event
from time import monotonic, sleep
from unittest.mock import AsyncMock, patch

from asgiref.sync import async_to_sync, sync_to_async
from channels.layers import get_channel_layer
from channels.testing import WebsocketCommunicator
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from django.conf import settings
from django.contrib.auth import get_user_model
from django.contrib.sessions.models import Session
from django.core.management import call_command, CommandError
from django.db import IntegrityError, connection, connections, transaction
from django.test import TestCase, TransactionTestCase, override_settings
from django.test.utils import CaptureQueriesContext
from django.utils import timezone

from accounts import e2ee_crypto as crypto, e2ee_vault as vault_ops
from accounts.e2ee_access import SessionContext
from accounts.models import BlockedUser, Contact, UserDeviceSession, UserKeyVault, UserPrivacySettings, UserPublicKey
from accounts.test_e2ee_vault import API, FAST_PASSWORDS, PASSWORD, VAULT, VaultFixture
from chat import views
from chat.consumers import ChatConsumer
from chat.errors import PayloadError
from chat.models import (
    AdminOperationLog, Conversation, ConversationEvent, ConversationMember, EncryptedFile,
    EncryptedFileKey, EncryptedMessage, GroupAnnouncement, GroupInvitation, GroupMessage, MessageKeyWrap,
    UserMessageDeletion, V3_MESSAGE_ALGORITHM,
)
from chat.services import messaging
from ichat_pro.asgi import application


class MessageFixture(VaultFixture):
    def setUp(self):
        super().setUp()
        self.alice_other, self.alice_other_device, self.alice_other_sign = self.add_device('alice-other')
        self.bob = get_user_model().objects.create_user('v3-peer', password=PASSWORD)
        alice, owner_wallet, owner_root = self.user, self.wallet, self.root
        self.user = self.bob
        try:
            self.peer = self.client_with_login()
            self.wallet, self.root = self.enrolment()
            self.peer_wallet, self.peer_root = self.wallet, self.root
            response = self.post(self.peer, VAULT + 'init/', self.peer_wallet)
            self.assertEqual(response.status_code, 201, response.content)
            self.peer_other, self.peer_other_device, _ = self.add_device('bob-other')
        finally:
            self.user, self.wallet, self.root = alice, owner_wallet, owner_root
        self.single = self.conversation('single')
        self.group = self.conversation('group', membership_version=7)
        UserKeyVault.objects.update(account_mode=UserKeyVault.Mode.ENFORCED)

    def conversation(self, kind, **fields):
        conv = Conversation.objects.create(type=kind, created_by=self.bob, **fields)
        ConversationMember.objects.create(conversation=conv, user=self.user, role=ConversationMember.Role.MEMBER)
        ConversationMember.objects.create(conversation=conv, user=self.bob, role=ConversationMember.Role.OWNER)
        return conv

    def v3(self, conv, name='m2', *, from_peer=False, file=None, reply=None):
        group = conv.type == Conversation.Type.GROUP
        signer, receiver = (self.bob, self.user) if from_peer else (self.user, self.bob)
        wallet, root = (self.peer_wallet, self.peer_root) if from_peer else (self.wallet, self.root)
        device = wallet['device']['device_id']
        target_entries = [
            (self.user.pk, 'device', self.wallet['device']['device_id']),
            (self.bob.pk, 'device', self.peer_wallet['device']['device_id']),
            (self.user.pk, 'device', self.alice_other_device['device_id']),
            (self.bob.pk, 'device', self.peer_other_device['device_id']),
            (self.user.pk, 'backup', 1), (self.bob.pk, 'backup', 1),
        ]
        wraps = [
            {
                'target_user_id': uid, 'target_kind': kind,
                ('target_device_id' if kind == 'device' else 'backup_epoch'): ref,
                'ciphertext': self.blob(32), 'nonce': self.blob(12), 'auth_tag': self.blob(16),
                'sender_ephemeral_public_key': self.key().point,
            } for uid, kind, ref in target_entries if (uid, kind, ref) != (signer.pk, 'device', device)
        ]
        body = {
            'algorithm': V3_MESSAGE_ALGORITHM, 'conversation_id': conv.pk,
            'membership_version': conv.membership_version if group else 0,
            'sender_device_id': device, 'sender_msk_version': 1, 'sender_ssk_version': 1,
            'client_message_id': name, 'message_type': 'file' if file else 'text',
            'file_id': file.pk if file else None, 'reply_to_message_id': reply,
            'body_ciphertext': self.blob(48), 'body_nonce': self.blob(12), 'body_auth_tag': self.blob(16),
            'key_wraps': wraps,
            **({'group_id': conv.pk} if group else {'receiver_id': receiver.pk}),
        }
        if file:
            body['file_keys'] = [
                {**{k: v for k, v in wrap.items() if k != 'ciphertext'}, 'encrypted_file_key': self.blob(32)}
                for wrap in wraps
            ]
        commitment = crypto.body_commitment({
            **body, 'conversation_type': conv.type, 'sender_id': signer.pk, 'file_id': body['file_id'] or 0,
        })
        body['body_signature'] = root['device_sign'].sign(crypto.body_signature_payload(commitment))
        return body

    def v2(self, conv, name='legacy'):
        body = {
            'conversation_id': conv.pk, 'receiver_id': self.bob.pk, 'group_id': conv.pk,
            'algorithm': messaging.authenticated_message_algorithm,
            'membership_version': conv.membership_version, 'sender_key_version': 1, 'receiver_key_version': 1,
            'client_message_id': name, 'ciphertext': self.blob(16), 'nonce': self.blob(12),
            'auth_tag': self.blob(16), 'sender_ephemeral_public_key': self.key().point,
        }
        body['sender_copy'] = {key: body[key] for key in ('ciphertext', 'nonce', 'auth_tag', 'sender_ephemeral_public_key')}
        body['recipients'] = [
            {'receiver_id': user.pk, 'receiver_key_version': 1, **body['sender_copy']}
            for user in (self.user, self.bob)
        ]
        return body

    def send(self, conv, payload, client=None):
        path = 'send-group' if conv.type == Conversation.Type.GROUP else 'send'
        return self.post(client or self.owner, f'/api/conversations/{conv.pk}/messages/{path}/', payload)

    def rotate_compat_key(self):
        spki = self.key().spki
        envelope = self.confirm_compat_sync(
            {'vault_version': 2, 'vmk_epoch': 1, 'ciphertext': self.blob()}, spki, 2,
        )
        return self.post(self.owner, VAULT + 'rotate-compat-key/', {
            'expected_vault_version': 1, 'compat_key': {'identity_public_key': spki}, 'vault': envelope,
        })

    def result(self, response, status, error=None):
        self.assertEqual(response.status_code, status, response.content)
        result = response.json()
        if error:
            self.assertEqual(result['error'], error, result)
        return result

    @staticmethod
    def lookup(client, user_id):
        return client.get(API + 'devices/lookup/', {'user_id': user_id})

    @staticmethod
    def eligible_targets(payload):
        return {wrap['target_device_id'] for wrap in payload['key_wraps'] if wrap['target_kind'] == 'device'}


@override_settings(PASSWORD_HASHERS=FAST_PASSWORDS, E2EE_V3_SEND_ENABLED=True)
class V3WriteTests(MessageFixture, TestCase):
    def test_structural_lock_permission_session_replay_then_new_checks(self):
        data = self.v3(self.single)
        context = SessionContext(self.owner.session.session_key, True)
        with patch('chat.services.messaging._lock_message_users') as lock:
            with self.assertRaisesMessage(PayloadError, 'body_signature'):
                messaging.send_private_message(self.user.pk, {**data, 'body_signature': ''}, session=context)
            lock.assert_not_called()

        with CaptureQueriesContext(connection) as queries:
            sent = messaging.send_private_message(self.user.pk, data, session=context)
        self.assertTrue(sent.created)
        selects = [q['sql'] for q in queries if q['sql'].startswith('SELECT')]
        lock_order = [next(i for i, sql in enumerate(selects) if f'"{table}"' in sql) for table in (
            'chat_conversation', 'auth_user', 'accounts_blockeduser', 'django_session', 'chat_encryptedmessage',
        )]
        self.assertEqual(lock_order, sorted(set(lock_order)))
        self.assertIn('ORDER BY "auth_user"."id" ASC', selects[lock_order[1]])
        self.assertEqual(MessageKeyWrap.objects.count(), len(data['key_wraps']))
        self.assertEqual(ConversationEvent.objects.count(), 1)
        self.assertEqual(ConversationMember.objects.get(conversation=self.single, user=self.bob).unread_count, 1)
        # Authorization is rechecked before a matching replay.
        block = BlockedUser.objects.create(blocker=self.bob, blocked=self.user)
        self.result(self.send(self.single, data), 403, 'conversation_forbidden')
        block.delete()
        UserDeviceSession.objects.filter(session_key=context.key).update(is_vmk_unlocked=False)
        with self.assertRaises(PayloadError) as locked:
            messaging.send_private_message(self.user.pk, data, session=context)
        self.assertEqual(locked.exception.code, 'device_vmk_locked')
        UserDeviceSession.objects.filter(session_key=context.key).update(is_vmk_unlocked=True)
        Session.objects.filter(session_key=context.key).update(expire_date=timezone.now() - timedelta(seconds=1))
        with self.assertRaises(PayloadError) as expired:
            messaging.send_private_message(self.user.pk, data, session=context)
        self.assertEqual(expired.exception.code, 'device_revoked')
        self.assertEqual(EncryptedMessage.objects.count(), 1)

    def test_paused_switch_targets_signature_and_protocol_are_new_message_checks(self):
        data = self.v3(self.single)
        incompatible = self.v2(self.single)
        with override_settings(E2EE_V3_SEND_ENABLED=False):
            self.result(self.send(self.single, data), 503, 'v3_send_paused')
            self.result(self.send(self.single, incompatible), 503, 'v3_send_paused')
        self.result(self.send(self.single, incompatible), 409, 'protocol_upgrade_required')
        self.result(self.send(self.single, {**data, 'key_wraps': data['key_wraps'][:-1]}), 409, 'device_list_changed')
        self.result(self.send(self.single, {**data, 'sender_device_id': 'alice-other'}), 409, 'device_list_changed')
        self.result(self.send(self.single, {**data, 'sender_ssk_version': 2}), 409, 'device_list_changed')
        self.result(self.send(self.single, {**data, 'reply_to_message_id': 12}), 400, 'invalid_payload')
        self.assertFalse(EncryptedMessage.objects.exists())
        first = self.result(self.send(self.single, data), 201)
        with override_settings(E2EE_V3_SEND_ENABLED=False):
            replay = self.result(self.send(self.single, {**data, 'file_id': 0}), 200)
        self.assertEqual(replay['message_id'], first['message_id'])
        self.assertFalse(replay['created'])
        changed = {**data, 'body_ciphertext': self.blob(48)}
        self.result(self.send(self.single, changed), 409, 'idempotency_conflict')
        UserKeyVault.objects.filter(user=self.user).update(account_mode=UserKeyVault.Mode.COMPAT)
        self.result(self.send(self.single, data, self.client_with_login(v3=False)), 403, 'device_not_bound')
        UserKeyVault.objects.filter(user=self.bob).update(account_mode=UserKeyVault.Mode.COMPAT)
        self.result(self.send(self.single, self.v3(self.single, 'mixed')), 409, 'recipient_protocol_unsupported')
        self.result(self.send(self.single, incompatible), 201)

    def test_group_v2_r02_muted_and_stale_sender_key(self):
        UserKeyVault.objects.update(account_mode=UserKeyVault.Mode.COMPAT)
        data = self.v2(self.group)
        self.result(self.send(self.group, data), 201)
        committed = GroupMessage.objects.get(client_message_id=data['client_message_id'])
        self.result(self.rotate_compat_key(), 200)
        self.group.muted_until = timezone.now() + timedelta(minutes=5)
        self.group.save(update_fields=['muted_until'])
        replay = self.result(self.send(self.group, data), 200)
        self.assertEqual(replay['message_id'], committed.pk)
        self.assertFalse(replay['created'])
        self.result(self.send(self.group, {**data, 'client_message_id': 'new'}), 403, 'group_muted')
        self.group.muted_until = None
        self.group.save(update_fields=['muted_until'])
        self.result(self.send(self.group, {**data, 'client_message_id': 'new'}), 409, 'sender_key_changed')
        self.result(self.send(self.single, self.v2(self.single)), 409, 'sender_key_changed')
        UserKeyVault.objects.update(account_mode=UserKeyVault.Mode.ENFORCED)
        with override_settings(E2EE_V3_SEND_ENABLED=False):
            self.assertEqual(self.result(self.send(self.group, data), 200), replay)
        self.assertEqual(GroupMessage.objects.count(), 1)
        self.assertEqual(ConversationEvent.objects.count(), 1)

    def test_compat_forward_rejects_out_of_range_or_non_integer_references(self):
        url = f'/api/conversations/{self.single.pk}/messages/forward/'
        payload = self.v2(self.single)
        base = {'original_conversation_id': self.group.pk, 'original_message_id': 1}
        for field in base:
            for value in (2**63, str(2**63), 0, -1, False, 1.5, '', 'nan', None):
                with self.subTest(field=field, value=value), patch.object(views, '_forward_message') as write:
                    self.result(self.post(self.owner, url, {**payload, **base, field: value}), 400, 'invalid_payload')
                    write.assert_not_called()
        self.assertFalse(EncryptedMessage.objects.exists())

    def test_v3_forward_pair_and_signed_reference(self):
        first = self.result(self.send(self.single, self.v3(self.single, 'original')), 201)
        original = {'original_message_id': first['message_id'], 'original_conversation_id': self.single.pk}
        url = f'/api/conversations/{self.group.pk}/messages/forward/'
        valid = self.v3(self.group, 'forward', reply=first['message_id'])
        for patch_data in (
            {'original_conversation_id': None}, {'original_message_id': '1'}, {'original_message_id': True},
            {'reply_to_message_id': None}, {'reply_to_message_id': str(first['message_id'])},
            {'original_conversation_id': self.group.pk, 'reply_to_message_id': None},
        ):
            self.result(self.post(self.owner, url, {**valid, **original, **patch_data}), 400, 'invalid_reply_reference')
        missing = {k: v for k, v in valid.items() if k != 'reply_to_message_id'}
        self.result(self.post(self.owner, url, {**missing, **original}), 400, 'invalid_reply_reference')
        signed_wrong = self.v3(self.group, 'forged', reply=None)
        self.result(self.post(self.owner, url, {**signed_wrong, **original, 'reply_to_message_id': first['message_id']}),
                    400, 'invalid_payload')
        sent = self.result(self.post(self.owner, url, {**valid, **original}), 201)
        persisted = GroupMessage.objects.get(pk=sent['message_id'])
        self.assertEqual(persisted.reply_to_message_id, first['message_id'])
        self.assertEqual(persisted.body_signature, valid['body_signature'])
        self.assertFalse(persisted.recipients.exclude(ciphertext__isnull=True).exists())
        cross = self.peer.get(f'/api/groups/{self.group.pk}/messages/').json()['messages'][0]
        self.assertTrue(crypto.verify_signature(
            self.root['device_sign'].spki, crypto.body_signature_payload(crypto.body_commitment(cross)),
            cross['body_signature'],
        ))

        same_url = f'/api/conversations/{self.single.pk}/messages/forward/'
        same = {**self.v3(self.single, 'same'), **original, 'peer_id': self.bob.pk}
        sent = self.result(self.post(self.owner, same_url, same), 201)
        self.assertIsNone(EncryptedMessage.objects.get(pk=sent['message_id']).reply_to_message_id)
        history = self.peer.get(f'/api/conversations/{self.single.pk}/messages/').json()['messages']
        for item in history:
            self.assertTrue(crypto.verify_signature(
                self.root['device_sign'].spki, crypto.body_signature_payload(crypto.body_commitment(item)),
                item['body_signature'],
            ))
        ai = {**self.v3(self.single, 'ai'), 'peer_id': self.bob.pk}
        self.result(self.post(self.owner, same_url, ai), 201)

    def test_unbound_chat_preview_excludes_envelopes_and_preserves_read_state(self):
        client = self.client_with_login()
        for conv in (self.single, self.group):
            self.result(self.send(conv, self.v3(conv)), 201)
            member = ConversationMember.objects.get(user=self.user, conversation=conv)
            before = (member.unread_count, member.last_read_message_id)
            self.assertEqual(client.get('/api/conversations/').status_code, 403)
            listing = client.get('/api/chat-preview/').json()['conversations']
            item = next(c for c in listing if c['id'] == conv.pk)
            self.assertNotIn('last_message_data', item)
            url = f'/api/chat-preview/{conv.pk}/'
            body = client.get(url).json()
            self.assertEqual(set(body), {'timestamps'})
            self.assertEqual(len(body['timestamps']), 1)
            self.assertEqual(client.post(url).status_code, 405)
            member.refresh_from_db()
            self.assertEqual((member.unread_count, member.last_read_message_id), before)
            member.hidden_at = timezone.now()
            member.save(update_fields=['hidden_at'])
            self.assertEqual(client.get(url).status_code, 404)
            self.assertNotIn(conv.pk, [c['id'] for c in client.get('/api/chat-preview/').json()['conversations']])

    def test_read_history_sync_and_sidebar_are_projected_per_device(self):
        for conv in (self.single, self.group):
            data = self.v3(conv)
            self.result(self.send(conv, data), 201)
            history = (f'/api/groups/{conv.pk}/messages/' if conv == self.group
                       else f'/api/conversations/{conv.pk}/messages/')
            for client, expected_device in (
                (self.owner, None), (self.alice_other, self.alice_other_device['device_id']),
                (self.peer, self.peer_wallet['device']['device_id']),
                (self.peer_other, self.peer_other_device['device_id']),
            ):
                sidebar = next(c for c in client.get('/api/conversations/').json()['conversations'] if c['id'] == conv.pk)
                outputs = (
                    client.get(history).json()['messages'][0],
                    client.get(f'/api/conversations/{conv.pk}/sync/').json()['items'][0]['message'],
                    sidebar['last_message_data'],
                )
                for item in outputs:
                    self.assertEqual(item['body_signature'], data['body_signature'])
                    self.assertEqual(item['body_commitment_hex'], crypto.body_commitment(item))
                    self.assertEqual(item['client_message_id'], data['client_message_id'])
                    self.assertEqual(self.eligible_targets(item), {expected_device} if expected_device else set())
                    self.assertEqual(len(item['key_wraps']), 2 if expected_device else 1)

    def test_attachment_preserves_each_issuers_file_key_context(self):
        vector = json.loads(Path('docs/phase4/e2ee-key-vault-vectors.json').read_text(encoding='utf-8'))['file_metadata']
        client_file_id, digest, encrypted_meta, nonce, tag = vector['input']
        file = EncryptedFile.objects.create(
            owner=self.user, conversation=self.single, client_file_id=client_file_id,
            total_size_bytes=100, chunk_count=1, message_kind='file', status=EncryptedFile.Status.AVAILABLE,
            ciphertext_sha256=digest, encrypted_metadata=encrypted_meta, metadata_nonce=nonce, metadata_auth_tag=tag,
        )
        original_payload = {
            **self.v3(self.single, 'original-file', file=file), 'conversation_type': 'single',
        }
        original = self.result(self.post(self.owner, f'/api/files/{file.pk}/messages/', original_payload), 201)
        url = f'/api/files/{file.pk}/'
        first = self.result(self.peer_other.get(url), 200)
        envelope = first['encrypted_file_key']
        self.assertEqual(first['ciphertext_sha256'], digest)
        self.assertEqual(first['file_metadata_digest'], vector['digest_hex'])
        self.assertEqual(envelope['sender_id'], self.user.pk)
        self.assertEqual(envelope['target_device_id'], self.peer_other_device['device_id'])
        self.assertEqual(envelope['membership_version'], 0)
        single_url = f'/api/conversations/{self.single.pk}/messages/forward/'
        same = {**self.v3(self.single, 'same-file', file=file), 'peer_id': self.bob.pk,
                'original_conversation_id': self.single.pk, 'original_message_id': original['message_id']}
        self.result(self.post(self.owner, single_url, {**same, 'reply_to_message_id': original['message_id']}),
                    400, 'invalid_reply_reference')
        self.result(self.post(self.owner, single_url, same), 201)
        for item in self.peer.get(f'/api/conversations/{self.single.pk}/messages/').json()['messages']:
            self.assertTrue(crypto.verify_signature(
                self.root['device_sign'].spki, crypto.body_signature_payload(crypto.body_commitment(item)),
                item['body_signature'],
            ))

        forwarded = {
            **self.v3(self.group, 'file-forward', from_peer=True, file=file, reply=original['message_id']),
            'original_conversation_id': self.single.pk, 'original_message_id': original['message_id'],
        }
        forward_url = f'/api/conversations/{self.group.pk}/messages/forward/'
        self.result(self.post(self.peer, forward_url, {**forwarded, 'reply_to_message_id': None}),
                    400, 'invalid_reply_reference')
        self.result(self.post(self.peer, forward_url, forwarded), 201)
        after = self.result(self.peer_other.get(url), 200)['encrypted_file_key']
        self.assertEqual(after['sender_id'], self.bob.pk)
        self.assertEqual(after['sender_device_id'], self.peer_wallet['device']['device_id'])
        self.assertEqual(after['membership_version'], 7)
        self.assertEqual(after['ciphertext_sha256'], digest)
        self.assertEqual(after['file_metadata_digest'], vector['digest_hex'])
        self.assertEqual(after['target_user_id'], self.bob.pk)
        self.assertEqual(after['target_device_id'], self.peer_other_device['device_id'])
        self.assertIn(
            {key: value for key, value in envelope.items() if key != 'recipient_copies'}, after['recipient_copies'],
        )
        self.assertEqual(self.result(self.post(self.peer, forward_url, forwarded), 200)['created'], False)
        self.assertEqual(EncryptedFileKey.objects.filter(file=file).count(), 2 * len(forwarded['file_keys']))
        metadata = self.peer_other.get(f'/api/groups/{self.group.pk}/messages/').json()['messages'][0]['file']
        self.assertEqual(metadata['file_key'], after)
        file_key = EncryptedFileKey.objects.get(file=file, holder=self.bob, issuer_user_id=self.user.pk, backup_epoch=1)
        attributes = {
            field.attname: getattr(file_key, field.attname)
            for field in EncryptedFileKey._meta.concrete_fields if not field.primary_key
        }
        for change in ({}, {'target_device_id': 'device'}, {'backup_epoch': None}):
            with self.subTest(change=change), self.assertRaises(IntegrityError), transaction.atomic():
                EncryptedFileKey.objects.create(**{**attributes, **change})

        file_id = file.pk
        file.delete()
        archived = self.peer_other.get(f'/api/groups/{self.group.pk}/messages/').json()['messages'][0]
        self.assertEqual(archived['file_id'], file_id)
        commitment = crypto.body_commitment(archived)
        self.assertTrue(crypto.verify_signature(
            self.peer_root['device_sign'].spki, crypto.body_signature_payload(commitment), archived['body_signature'],
        ))

    def test_lookup_keeps_multiple_ssk_certificates_for_a_surviving_device(self):
        message = self.result(self.send(self.single, self.v3(self.single)), 201)
        next_signer = self.key()
        with transaction.atomic():
            get_user_model().objects.select_for_update().get(pk=self.user.pk)
            master = vault_ops.active_key(self.user.pk, vault_ops.MSK)
            vault_ops.supersede_keys(self.user.pk, [vault_ops.SSK], vault_ops.boundaries(self.user.pk))
            ssk = vault_ops.create_cross_key(
                self.user.pk, vault_ops.SSK, 1, self.cross('SSK', 2, next_signer, self.root['msk']), master,
            )
            device = UserDeviceSession.objects.get(session_key=self.owner.session.session_key).device
            vault_ops.build_certificate(device, ssk, self.cert(next_signer, 2, self.wallet['device']))
        directory = self.result(self.lookup(self.peer, self.user.pk), 200)['users'][0]
        source = next(device for device in directory['devices'] if device['device_id'] == self.wallet['device']['device_id'])
        self.assertEqual(
            [(cert['sender_msk_version'], cert['sender_ssk_version']) for cert in source['certificates']],
            [(1, 1), (1, 2)],
        )
        self.assertIsNone(source['last_valid_single_message_id'])
        self.assertEqual(directory['self_signing_keys'][0]['last_valid_single_message_id'], message['message_id'])
        self.result(self.send(self.single, self.v3(self.single, 'old-ssk')), 409, 'device_list_changed')

    def test_tier_three_publishes_independent_history_boundaries_and_certificates(self):
        single = self.result(self.send(self.single, self.v3(self.single)), 201)
        group = self.result(self.send(self.group, self.v3(self.group)), 201)
        old_id = self.wallet['device']['device_id']
        pinned_master = self.root['msk'].spki
        old_signature = self.v3(self.single, 'old-root-after-reset')
        replacement, _ = self.enrolment(2)
        self.result(self.post(self.owner, VAULT + 'reset/', {**replacement, 'tier': 'compromised_root',
                                                           'password': PASSWORD}), 201)
        directory = self.result(self.lookup(self.peer, self.user.pk), 200)['users'][0]
        master, new_master = directory['master_keys']
        ssk, new_ssk = directory['self_signing_keys']
        old_device = next(device for device in directory['devices'] if device['device_id'] == old_id)
        self.assertTrue(old_device['is_revoked'])
        self.assertFalse(master['is_active'])
        self.assertFalse(ssk['is_active'])
        for record in (master, ssk, old_device):
            self.assertEqual(record['last_valid_single_message_id'], single['message_id'])
            self.assertEqual(record['last_valid_group_message_id'], group['message_id'])
        self.assertEqual((new_master['key_version'], new_ssk['key_version']), (2, 2))
        self.assertTrue(new_master['is_active'] and new_ssk['is_active'])
        self.assertEqual(old_device['certificates'][0]['sender_msk_version'], 1)
        self.assertEqual(old_device['certificates'][0]['sender_ssk_version'], 1)
        self.assertGreaterEqual(len(directory['backup_keys']), 2)
        with override_settings(E2EE_V3_SEND_ENABLED=False):
            read = self.peer.get(f'/api/conversations/{self.single.pk}/messages/').json()['messages'][0]
        self.assertEqual((read['sender_msk_version'], read['sender_ssk_version']), (1, 1))
        self.assertEqual(read['sender_device_id'], old_id)
        device_spki = self.wallet['device']['device_sign_public_spki']
        self.assertEqual(master['public_spki'], pinned_master)
        self.assertTrue(crypto.verify_signature(
            device_spki, crypto.body_signature_payload(crypto.body_commitment(read)), read['body_signature'],
        ))
        self.result(self.send(self.single, old_signature), 409, 'device_list_changed')

    def test_db_constraints_reject_dual_targets_and_duplicate_slots(self):
        self.result(self.send(self.single, self.v3(self.single)), 201)
        message = EncryptedMessage.objects.get()
        existing = message.key_wraps.get(target_user=self.bob, backup_epoch=1)
        values = {
            'private_message': message, 'target_user': self.bob, 'backup_epoch': 1, 'ciphertext': existing.ciphertext,
            'nonce': existing.nonce, 'auth_tag': existing.auth_tag,
        }
        for invalid in ({}, {'target_device_id': 'device'}, {'private_message': None}, {'backup_epoch': 0}):
            with self.subTest(invalid=invalid), self.assertRaises(IntegrityError), transaction.atomic():
                MessageKeyWrap.objects.create(**{**values, **invalid})

    def test_unversioned_legacy_file_metadata_projects_original_message_sender_generation(self):
        for conv in (self.single, self.group):
            with self.subTest(conversation=conv.type):
                file = EncryptedFile.objects.create(
                    owner=self.user, conversation=conv, client_file_id=f'old-{conv.type}', upload_id=f'old-{conv.type}',
                    total_size_bytes=64, chunk_count=1, message_kind='file', status=EncryptedFile.Status.AVAILABLE,
                    ciphertext_sha256='a' * 64, encrypted_metadata=self.blob(), metadata_nonce=self.blob(12),
                    metadata_auth_tag=self.blob(16),
                )
                wrap = EncryptedFileKey.objects.create(
                    file=file, holder=self.bob, encrypted_file_key=self.blob(32), nonce=self.blob(12),
                    auth_tag=self.blob(16),
                )
                for version in (2, 7):
                    if conv.type == 'group':
                        message = GroupMessage.objects.create(
                            conversation=conv, sender=self.user, message_type='file', file_id=file,
                        )
                        message.recipients.create(receiver=self.bob, algorithm='AES-256-GCM', sender_key_version=version)
                    else:
                        EncryptedMessage.objects.create(
                            conversation=conv, sender=self.user, receiver=self.bob, message_type='file', file_id=file,
                            algorithm='AES-256-GCM', sender_key_version=version, ciphertext=self.blob(),
                        )
                path = f'/api/files/{file.pk}/'
                projection = self.result(self.peer.get(path), 200)
                self.assertEqual(projection['owner_id'], self.user.pk)
                self.assertIsNone(projection['encrypted_file_key']['sender_key_version'])
                self.assertEqual(projection['original_sender_key_version'], 2)
                wrap.sender_key_version = 7
                wrap.save(update_fields=['sender_key_version'])
                self.assertIsNone(self.result(self.peer.get(path), 200)['original_sender_key_version'])

    def test_path_b_import_enables_rollback_and_unconfirmed_ciphertext_replacement_disables_it(self):
        self.user = get_user_model().objects.create_user('path-b-import')
        self.owner = self.client_with_login()
        payload, self.root = self.enrolment()
        compat = self.root['compat']
        vmk = AESGCM(bytes(range(32)))

        def envelope(version, records):
            nonce = version.to_bytes(12, 'big')
            packed = nonce + vmk.encrypt(nonce, crypto.canonical_json({'legacy_identity_keys': records}),
                                         crypto.vault_aad(self.user.pk, 1, version))
            return {'vault_version': version, 'vmk_epoch': 1, 'ciphertext': crypto.b64(packed)}

        def rollback():
            call_command('rollback_v3_accounts_to_compat', self.user.pk, reason='test rollback', stdout=StringIO())

        self.result(self.post(self.owner, API + 'upload/', payload['compat_key']), 201)
        self.result(self.post(self.owner, VAULT + 'init/', {**payload, 'vault': envelope(1, {})}), 201)
        vaults = UserKeyVault.objects.filter(user=self.user)
        vaults.update(account_mode=UserKeyVault.Mode.ENFORCED)
        first = vaults.get()
        self.assertIsNone(first.synced_compat_key_version)
        self.assertIsNone(first.synced_compat_vault_version)
        # The pre-0021 marker has no Vault-version confirmation.
        vaults.update(synced_compat_key_version=1)
        with self.assertRaisesMessage(CommandError, 'must sync the active compatibility key'):
            rollback()

        private = compat.private.private_numbers()
        def coordinate(value):
            return crypto.b64(value.to_bytes(32, 'big')).replace('+', '-').replace('/', '_').rstrip('=')

        record = {'identity_public_key': compat.spki, 'key_version': 1, 'private_key': {
            'kty': 'EC', 'crv': 'P-256', 'd': coordinate(private.private_value),
            'x': coordinate(private.public_numbers.x), 'y': coordinate(private.public_numbers.y),
        }}
        imported = self.confirm_compat_sync(envelope(2, {'1': record}), compat.spki, 1)
        self.result(self.post(self.owner, VAULT, {'expected_vault_version': 1, 'vault': imported}), 200)
        stored = vaults.get()
        self.assertEqual((stored.synced_compat_key_version, stored.synced_compat_vault_version), (1, 2))
        packed = crypto.decode64(self.result(self.owner.get(VAULT), 200)['vault']['ciphertext'])
        clear = json.loads(vmk.decrypt(packed[:12], packed[12:], crypto.vault_aad(self.user.pk, 1, 2)))
        self.assertEqual(clear['legacy_identity_keys']['1'], record)
        rollback()
        self.assertEqual(vaults.get().account_mode, UserKeyVault.Mode.COMPAT)

        vaults.update(account_mode=UserKeyVault.Mode.ENFORCED)
        overwrite = envelope(3, {})
        self.result(self.post(self.owner, VAULT, {'expected_vault_version': 2, 'vault': {
            **overwrite, 'compat_key_sync': imported['compat_key_sync'],
        }}), 403, 'invalid_vault_proof')
        self.assertEqual(vaults.get().ciphertext, imported['ciphertext'])
        self.result(self.owner.put(VAULT, {'expected_vault_version': 2, 'vault': overwrite},
                                   content_type='application/json'), 200)
        stored = vaults.get()
        self.assertEqual((stored.synced_compat_key_version, stored.synced_compat_vault_version), (None, None))
        self.assertEqual(stored.ciphertext, overwrite['ciphertext'])
        with self.assertRaisesMessage(CommandError, 'must sync the active compatibility key'):
            rollback()
        self.assertEqual(AdminOperationLog.objects.filter(action=AdminOperationLog.Action.ROLLBACK_V3).count(), 1)

    def test_rollback_command_validates_and_audits_atomically(self):
        peer_key = UserPublicKey.objects.get(user=self.bob, is_active=True)
        peer_key.is_active = False
        peer_key.save(update_fields=['is_active'])
        with self.assertRaises(CommandError):
            call_command('rollback_v3_accounts_to_compat', self.user.pk, self.bob.pk, reason='gray rollout',
                         stdout=StringIO())
        self.assertFalse(AdminOperationLog.objects.filter(action=AdminOperationLog.Action.ROLLBACK_V3).exists())
        self.assertEqual(UserKeyVault.objects.get(user=self.user).account_mode, UserKeyVault.Mode.ENFORCED)

        call_command('rollback_v3_accounts_to_compat', self.user.pk, reason='gray rollout', stdout=StringIO())
        result = self.result(self.lookup(self.peer, self.user.pk), 200)['users'][0]
        self.assertEqual(result['account_mode'], UserKeyVault.Mode.COMPAT)
        self.assertTrue(result['compat_rollback'])
        record = AdminOperationLog.objects.get(action=AdminOperationLog.Action.ROLLBACK_V3, target_id=self.user.pk)
        self.assertEqual(json.loads(record.details)['compat_key_version'], 1)
        self.assertEqual(json.loads(record.details)['reason'], 'gray rollout')
        peer_key.is_active = True
        peer_key.save(update_fields=['is_active'])
        with override_settings(E2EE_V3_SEND_ENABLED=False):
            self.result(self.send(self.single, self.v2(self.single)), 201)


@override_settings(PASSWORD_HASHERS=FAST_PASSWORDS, E2EE_V3_SEND_ENABLED=True)
class V3WebSocketTests(MessageFixture, TransactionTestCase):
    @staticmethod
    def socket(client, *, capable=True):
        cookie = f'{settings.SESSION_COOKIE_NAME}={client.cookies[settings.SESSION_COOKIE_NAME].value}'
        return WebsocketCommunicator(
            application, '/ws/chat/?e2ee_cap=v3' if capable else '/ws/chat/',
            headers=[(b'origin', b'http://testserver'), (b'cookie', cookie.encode())],
        )

    async def connect(self, socket):
        self.assertTrue((await socket.connect())[0])
        self.assertEqual((await socket.receive_json_from())['event'], 'connection.ready')

    def test_legacy_group_add_respects_the_same_privacy_and_blocks_as_invites(self):
        conv = self.group
        Contact.objects.create(user=self.user, contact=self.bob)
        member = ConversationMember.objects.get(conversation=conv, user=self.user)
        member.status = ConversationMember.Status.LEFT
        member.save(update_fields=['status'])
        privacy, _ = UserPrivacySettings.objects.get_or_create(user=self.user)
        for denied in ('nobody', 'invitee-blocked', 'inviter-blocked'):
            with self.subTest(denied=denied):
                privacy.who_can_add_me_to_groups = 'nobody' if denied == 'nobody' else 'contacts'
                privacy.save(update_fields=['who_can_add_me_to_groups'])
                if denied != 'nobody':
                    blocker, blocked = (self.user, self.bob) if denied == 'invitee-blocked' else (self.bob, self.user)
                    BlockedUser.objects.create(blocker=blocker, blocked=blocked)
                response = self.peer.post(f'/groups/{conv.pk}/add-member/', {'username': self.user.username})
                self.assertEqual((response.status_code, response.url), (302, f'/groups/{conv.pk}/'))
                self.result(self.post(self.peer, f'/api/groups/{conv.pk}/invite/', {'user_id': self.user.pk}), 403)
                member.refresh_from_db()
                conv.refresh_from_db()
                self.assertEqual(member.status, ConversationMember.Status.LEFT)
                self.assertEqual(conv.membership_version, 7)
                self.assertFalse(GroupInvitation.objects.filter(conversation=conv).exists())
                BlockedUser.objects.all().delete()

    def test_legacy_group_add_and_leave_publish_versions_only_on_commit(self):
        conv = self.group
        Contact.objects.create(user=self.user, contact=self.bob)
        membership = ConversationMember.objects.get(conversation=conv, user=self.user)
        membership.delete()
        add_url = f'/groups/{conv.pk}/add-member/'
        add_body = {'username': self.user.username}
        leave_url = f'/groups/{conv.pk}/leave/'

        def write(client, url, body, status, version, *, rollback=False):
            with transaction.atomic():
                response = client.post(url, body)
                self.assertEqual(response.status_code, 302, response.content)
                conv.refresh_from_db()
                member = ConversationMember.objects.get(conversation=conv, user=self.user)
                self.assertEqual((member.status, conv.membership_version), (status, version))
                transaction.set_rollback(rollback)

        async def exercise():
            observer = self.socket(self.peer)
            await self.connect(observer)
            try:
                await sync_to_async(write)(self.peer, add_url, add_body, 'active', 8, rollback=True)
                self.assertTrue(await observer.receive_nothing(timeout=0.1))
                for client, url, body, status, version, change in (
                    (self.peer, add_url, add_body, 'active', 8, 'member_added'),
                    (self.owner, leave_url, {}, 'left', 9, 'member_left'),
                    (self.peer, add_url, add_body, 'active', 10, 'member_added'),
                ):
                    await sync_to_async(write)(client, url, body, status, version)
                    event = await observer.receive_json_from()
                    while event['event'] == 'profile.updated':
                        event = await observer.receive_json_from()
                    self.assertEqual(event['event'], 'group.members.changed')
                    self.assertEqual(event['data'], {
                        'group_id': conv.pk, 'change': change, 'membership_version': version,
                        'actor_id': self.user.pk if change == 'member_left' else self.bob.pk,
                        'affected_user_id': self.user.pk,
                    })
                await sync_to_async(write)(self.peer, add_url, add_body, 'active', 10)
                self.assertTrue(await observer.receive_nothing(timeout=0.1))
            finally:
                await observer.disconnect()

        async_to_sync(exercise)()
        self.assertIsNone(ConversationMember.objects.get(conversation=conv, user=self.user).left_at)

    def test_group_writes_recheck_remote_logout_after_admission(self):
        invitee = get_user_model().objects.create_user('group-write-invitee')
        Contact.objects.create(user=self.user, contact=invitee)
        for action in (
            'invite', 'remove', 'disband', 'leave', 'promote', 'demote', 'transfer',
            'update', 'announce', 'clear-announcement', 'mute', 'unmute', 'block',
            'legacy-add', 'legacy-leave', 'create', 'legacy-create',
        ):
            with self.subTest(action=action):
                conv = self.conversation('group', membership_version=7, muted_until=timezone.now())
                members = ConversationMember.objects.filter(conversation=conv).order_by('pk')
                if action not in ('leave', 'legacy-leave'):
                    members.filter(user=self.user).update(role=ConversationMember.Role.OWNER)
                    target_role = ConversationMember.Role.ADMIN if action == 'demote' else ConversationMember.Role.MEMBER
                    members.filter(user=self.bob).update(role=target_role)
                announcements = GroupAnnouncement.objects.filter(conversation=conv)
                announcements.create(conversation=conv, author=self.bob, content='Original announcement')
                groups = Conversation.objects.filter(type=Conversation.Type.GROUP).order_by('pk')
                before = (list(groups.values()), list(members.values()), list(announcements.values()))
                actor = self.client_with_login()
                self.result(self.attach(actor, self.wallet['device'], self.root['device_sign']), 200)
                actor_key = actor.session.session_key
                self.owner.get('/api/sessions/')
                opaque_id = next(opaque for opaque, key in self.owner.session['_session_index_map'].items()
                                 if key == actor_key)

                base = f'/api/groups/{conv.pk}/'
                routes = {
                    'invite': ('POST', base + 'invite/', {'user_id': invitee.pk}),
                    'remove': ('POST', base + 'remove/', {'user_id': self.bob.pk}),
                    'disband': ('POST', base + 'disband/', {}),
                    'leave': ('POST', base + 'leave/', {}),
                    'promote': ('POST', base + f'promote/{self.bob.pk}/', {}),
                    'demote': ('POST', base + f'demote/{self.bob.pk}/', {}),
                    'transfer': ('POST', base + 'transfer/', {'user_id': self.bob.pk}),
                    'update': ('PUT', base, {'name': 'New name'}),
                    'announce': ('POST', base + 'announcement/', {'content': 'Replacement'}),
                    'clear-announcement': ('DELETE', base + 'announcement/', {}),
                    'mute': ('POST', base + 'mute-group/', {'duration_minutes': 44}),
                    'unmute': ('DELETE', base + 'mute-group/', {}),
                    'block': ('POST', '/api/privacy/block/', {'user_id': self.bob.pk}),
                    'legacy-add': ('POST', f'/groups/{conv.pk}/add-member/', {'username': invitee.username}),
                    'legacy-leave': ('POST', f'/groups/{conv.pk}/leave/', {}),
                    'create': ('POST', '/api/groups/', {'name': 'New group'}),
                    'legacy-create': ('POST', '/groups/create/', {'name': 'New group'}),
                }
                method, url, payload = routes[action]

                def revoke():
                    try:
                        return self.post(self.owner, '/api/sessions/terminate/', {'session_id': opaque_id})
                    finally:
                        connections.close_all()

                with ThreadPoolExecutor(max_workers=1) as pool:
                    revoked = False
                    creating = action in ('create', 'legacy-create')
                    headers = {}
                    if creating:
                        from .group_requests import begin_group, standalone_document
                        if action == 'create':
                            headers = begin_group(actor)
                            payload['selection'] = 1
                        else:
                            payload['_group_document'] = standalone_document(actor)

                    def before_lock(execute, sql, params, many, context):
                        nonlocal revoked
                        matched = (
                            sql.startswith('SELECT "auth_user"."id", "auth_user"."is_active" FROM "auth_user"')
                            if creating else sql.startswith('SELECT') and 'FROM "chat_conversation"' in sql
                        )
                        if not revoked and matched:
                            self.assertTrue(connection.in_atomic_block)
                            if connection.features.has_select_for_update:
                                self.assertIn('FOR UPDATE', sql)
                            self.result(pool.submit(revoke).result(timeout=12), 200)
                            revoked = True
                        return execute(sql, params, many, context)

                    with connection.execute_wrapper(before_lock):
                        response = actor.post(url, payload) if action.startswith('legacy-') else actor.generic(
                            method, url, json.dumps(payload), content_type='application/json', **headers,
                        )
                    self.assertTrue(revoked)
                    self.result(response, 403, 'device_revoked')
                self.assertFalse(Session.objects.filter(pk=actor_key).exists())
                self.assertEqual((list(groups.values()), list(members.values()), list(announcements.values())), before)
                self.assertFalse(GroupInvitation.objects.filter(conversation=conv).exists())
                self.assertFalse(BlockedUser.objects.filter(blocker=self.user).exists())

    def test_invitation_actions_recheck_remote_logout_and_tier_three_after_admission(self):
        version = 1
        for mechanism in ('terminate', 'tier-three'):
            for action in ('accept', 'approve', 'reject'):
                with self.subTest(mechanism=mechanism, action=action):
                    conv = self.conversation('group', membership_version=7)
                    members = ConversationMember.objects.filter(conversation=conv).order_by('pk')
                    if action == 'accept':
                        members.filter(user=self.user).update(status=ConversationMember.Status.REMOVED)
                        inviter, invitee = self.bob, self.user
                        status = GroupInvitation.Status.PENDING_INVITEE
                    else:
                        members.filter(user=self.user).update(role=ConversationMember.Role.ADMIN)
                        inviter, invitee = self.user, self.bob
                        status = GroupInvitation.Status.PENDING_ADMIN
                    invitation = GroupInvitation.objects.create(
                        conversation=conv, inviter=inviter, invitee=invitee, status=status,
                    )
                    before = list(members.values())
                    actor = self.client_with_login()
                    self.result(self.attach(actor, self.wallet['device'], self.root['device_sign']), 200)
                    actor_key = actor.session.session_key
                    if mechanism == 'terminate':
                        self.owner.get('/api/sessions/')
                        selected_id = next(opaque for opaque, key in self.owner.session['_session_index_map'].items()
                                           if key == actor_key)
                    else:
                        version += 1
                        replacement, root = self.enrolment(version)

                    def revoke():
                        try:
                            if mechanism == 'terminate':
                                return self.post(self.owner, '/api/sessions/terminate/', {'session_id': selected_id})
                            return self.post(self.owner, VAULT + 'reset/', {
                                **replacement, 'tier': 'compromised_root', 'password': PASSWORD,
                                'expected_vault_version': version - 1,
                            })
                        finally:
                            connections.close_all()

                    lock_invitation = views._lock_group_invitation
                    with ThreadPoolExecutor(max_workers=1) as pool:
                        def after_admission(request, invitation_id):
                            self.assertEqual(request.session.session_key, actor_key)
                            self.result(pool.submit(revoke).result(timeout=15), 200 if mechanism == 'terminate' else 201)
                            return lock_invitation(request, invitation_id)

                        with patch.object(views, '_lock_group_invitation', side_effect=after_admission) as lock:
                            self.result(self.post(actor, f'/api/group-invitations/{invitation.pk}/{action}/', {}),
                                        403, 'device_revoked')
                        lock.assert_called_once()
                    self.assertFalse(Session.objects.filter(pk=actor_key).exists())
                    invitation.refresh_from_db()
                    conv.refresh_from_db()
                    self.assertEqual(invitation.status, status)
                    self.assertIsNone(invitation.responded_at)
                    self.assertIsNone(invitation.reviewed_at)
                    self.assertEqual(list(members.values()), before)
                    self.assertEqual(conv.membership_version, 7)
                    if mechanism == 'tier-three':
                        self.wallet, self.root = replacement, root

    def test_removed_group_member_cannot_recall_or_update_historical_receipts(self):
        for action in ('remove', 'leave'):
            with self.subTest(action=action):
                conv = self.conversation('group', membership_version=1)
                outgoing = self.result(self.send(conv, self.v3(conv, 'out-' + action)), 201)['message_id']
                incoming = self.result(self.send(conv, self.v3(conv, 'in-' + action, from_peer=True), self.peer),
                                       201)['message_id']
                actor, observer = self.socket(self.owner), self.socket(self.peer)

                async def exercise():
                    await self.connect(actor)
                    await self.connect(observer)
                    try:
                        with patch.object(views, '_broadcast_member_change'):
                            response = await sync_to_async(self.post)(
                                self.peer if action == 'remove' else self.owner,
                                f'/api/groups/{conv.pk}/{action}/', {'user_id': self.user.pk},
                            )
                        self.result(response, 200)
                        for event, message_id in (('message.recall', outgoing), ('message.receipt.update', incoming)):
                            await actor.send_json_to({'event': event, 'data': {
                                'conversation_type': 'group', 'message_id': message_id, 'status': 'read',
                            }})
                            error = await actor.receive_json_from()
                            while error['event'] == 'profile.updated':
                                error = await actor.receive_json_from()
                            self.assertEqual((error['event'], error['data']['code']), ('error', 'conversation_forbidden'))
                        while not await observer.receive_nothing(timeout=0.1):
                            msg = await observer.receive_json_from()
                            self.assertEqual(msg['event'], 'profile.updated')
                    finally:
                        await actor.disconnect()
                        await observer.disconnect()

                before = ConversationMember.objects.get(conversation=conv, user=self.user)
                async_to_sync(exercise)()
                message = GroupMessage.objects.get(pk=outgoing)
                self.assertEqual(message.status, GroupMessage.Status.ACTIVE)
                self.assertIsNone(message.recalled_at)
                self.assertEqual(GroupMessage.objects.get(pk=incoming).recipients.get(receiver=self.user).status, 'sent')
                member = ConversationMember.objects.get(pk=before.pk)
                self.assertEqual((member.unread_count, member.last_read_message_id),
                                 (before.unread_count, before.last_read_message_id))
                expected = ConversationMember.Status.LEFT if action == 'leave' else ConversationMember.Status.REMOVED
                self.assertEqual(member.status, expected)

    def test_delayed_receipts_ignore_recalled_private_and_group_messages(self):
        for conv, model in ((self.single, EncryptedMessage), (self.group, GroupMessage)):
            with self.subTest(conversation=conv.type):
                msg_id = self.result(self.send(conv, self.v3(conv)), 201)['message_id']
                self.result(self.post(self.owner, f'/api/conversations/{conv.pk}/messages/{msg_id}/recall/', {}), 200)
                receiver, sender = self.socket(self.peer), self.socket(self.owner)

                async def exercise():
                    await self.connect(receiver)
                    await self.connect(sender)
                    try:
                        for status in ('delivered', 'read'):
                            await receiver.send_json_to({'event': 'message.receipt.update', 'data': {
                                'message_id': msg_id, 'status': status, 'conversation_type': conv.type,
                            }})
                        await receiver.send_json_to({'event': 'connection.ping'})
                        self.assertEqual((await receiver.receive_json_from())['event'], 'connection.pong')
                        self.assertTrue(await sender.receive_nothing(timeout=0.1))
                    finally:
                        await receiver.disconnect()
                        await sender.disconnect()

                member = ConversationMember.objects.get(conversation=conv, user=self.bob)
                before = (member.unread_count, member.last_read_message_id)
                async_to_sync(exercise)()
                message = model.objects.get(pk=msg_id)
                self.assertEqual(message.status, model.Status.RECALLED)
                if model is GroupMessage:
                    self.assertEqual(message.recipients.get(receiver=self.bob).status, 'recalled')
                member.refresh_from_db()
                self.assertEqual((member.unread_count, member.last_read_message_id), before)

    def test_forward_locks_both_conversations_before_rechecking_source(self):
        routes = ((self.group, self.single), (self.single, self.group))
        for source, target in routes:
            with self.subTest(source=source.type, target=target.type):
                original = self.result(self.send(source, self.v3(source, 'source')), 201)['message_id']
                payload = {
                    **self.v3(target, 'forward-' + source.type, reply=original),
                    'original_conversation_id': source.pk, 'original_message_id': original, 'peer_id': self.bob.pk,
                }
                conv_ids = tuple(sorted((source.pk, target.pk)))

                def change_source():
                    try:
                        if source.type == 'group':
                            return self.post(self.peer, f'/api/groups/{source.pk}/remove/', {'user_id': self.user.pk})
                        return self.alice_other.delete(f'/api/conversations/{source.pk}/messages/{original}/')
                    finally:
                        connections.close_all()

                with ThreadPoolExecutor(max_workers=1) as pool:
                    def before_lock(execute, sql, params, many, context):
                        if sql.startswith('SELECT') and 'FROM "chat_conversation"' in sql and ' IN (' in sql:
                            self.assertTrue(connection.in_atomic_block)
                            self.assertEqual(tuple(params), conv_ids)
                            self.assertIn('ORDER BY "chat_conversation"."id" ASC', sql)
                            if connection.features.has_select_for_update:
                                self.assertIn('FOR UPDATE', sql)
                            self.result(pool.submit(change_source).result(timeout=10), 200)
                        return execute(sql, params, many, context)

                    with connection.execute_wrapper(before_lock):
                        self.result(self.post(self.owner, f'/api/conversations/{target.pk}/messages/forward/', payload),
                                    400, 'invalid_reply_reference')
                model = EncryptedMessage if target.type == 'single' else GroupMessage
                self.assertFalse(model.objects.filter(client_message_id=payload['client_message_id']).exists())

    def test_http_push_waits_for_commit_and_is_discarded_on_rollback_or_replay(self):
        def capture_push(message):
            self.assertFalse(connection.in_atomic_block)
            committed.append(message.pk)

        for conv, model in ((self.single, EncryptedMessage), (self.group, GroupMessage)):
            with self.subTest(conversation=conv.type), patch.object(views, '_push_http_message', capture_push):
                committed = []
                payload = self.v3(conv)
                with transaction.atomic():
                    self.result(self.send(conv, payload), 201)
                    self.assertEqual(committed, [])
                    transaction.set_rollback(True)
                self.assertFalse(model.objects.filter(conversation=conv).exists())
                self.assertEqual(committed, [])
                with transaction.atomic():
                    result = self.result(self.send(conv, payload), 201)
                    self.assertEqual(committed, [])
                self.assertEqual(committed, [result['message_id']])
                self.result(self.send(conv, payload), 200)
                self.assertEqual(committed, [result['message_id']])

    def test_concurrent_invitation_accept_cannot_reactivate_member_after_kick(self):
        if not connection.features.has_select_for_update:
            self.skipTest('requires PostgreSQL row-lock semantics')
        conv = self.group
        member = ConversationMember.objects.get(conversation=conv, user=self.user)
        member.status = ConversationMember.Status.REMOVED
        member.save(update_fields=['status'])
        invitation = GroupInvitation.objects.create(
            conversation=conv, inviter=self.bob, invitee=self.user, status=GroupInvitation.Status.PENDING_ADMIN,
        )
        base = f'/api/group-invitations/{invitation.pk}/'
        self.result(self.post(self.peer, base + 'approve/', {}), 200)
        file = EncryptedFile.objects.create(
            owner=self.bob, conversation=conv, client_file_id='invite-race', upload_id='invite-race',
            total_size_bytes=64, chunk_count=1, message_kind='file', status=EncryptedFile.Status.AVAILABLE,
            ciphertext_sha256='a' * 64, encrypted_metadata=self.blob(), metadata_nonce=self.blob(12),
            metadata_auth_tag=self.blob(16),
        )
        activated, removed, finish_accept, finish_kick = Event(), Event(), Event(), Event()
        pids = {}
        activate = views._activate_group_invitation
        change = views._commit_group_membership_change

        def hold_accept(*args):
            activate(*args)
            activated.set()
            if not finish_accept.wait(20):
                raise TimeoutError('accept transaction was not released')

        def hold_kick(*args):
            change(*args)
            removed.set()
            if not finish_kick.wait(20):
                raise TimeoutError('kick transaction was not released')

        def request_in_worker(label, client, path, payload):
            try:
                with connection.cursor() as cursor:
                    cursor.execute('SELECT pg_backend_pid()')
                    pids[label] = cursor.fetchone()[0]
                return self.post(client, path, payload)
            finally:
                connections.close_all()

        def wait_for_block(label):
            deadline = monotonic() + 8
            with connection.cursor() as cursor:
                while monotonic() < deadline:
                    if label in pids:
                        cursor.execute('SELECT pg_blocking_pids(%s)', [pids[label]])
                        if blockers := cursor.fetchone()[0]:
                            return blockers
                    sleep(0.025)
            self.fail(f'{label} did not wait for the conversation lock')

        with (
            ThreadPoolExecutor(max_workers=3) as pool,
            patch.object(views, '_activate_group_invitation', side_effect=hold_accept) as activation,
            patch.object(views, '_commit_group_membership_change', side_effect=hold_kick),
            patch.object(views, '_broadcast_member_change') as broadcast,
        ):
            first = pool.submit(request_in_worker, 'first', self.owner, base + 'accept/', {})
            try:
                self.assertTrue(activated.wait(8))
                broadcast.assert_not_called()
                kick = pool.submit(request_in_worker, 'kick', self.peer, f'/api/groups/{conv.pk}/remove/',
                                   {'user_id': self.user.pk})
                self.assertIn(pids['first'], wait_for_block('kick'))
                duplicate = pool.submit(request_in_worker, 'second', self.alice_other, base + 'accept/', {})
                wait_for_block('second')
                finish_accept.set()
                self.assertTrue(removed.wait(8))
                self.result(first.result(timeout=8), 200)
                self.assertIn(pids['kick'], wait_for_block('second'))
                conv.refresh_from_db()
                self.assertEqual(conv.membership_version, 8)
                stale = self.v3(conv, 'pre-kick-grants', from_peer=True, file=file)
                broadcast.assert_called_once_with(conv.pk, 'member_added', self.user.pk, self.user.pk, 8)
            finally:
                finish_accept.set()
                finish_kick.set()
            self.result(kick.result(timeout=8), 200)
            self.result(duplicate.result(timeout=8), 409)
            activation.assert_called_once()
            self.assertEqual([call.args[1] for call in broadcast.call_args_list], ['member_added', 'member_removed'])

        invitation.refresh_from_db()
        member.refresh_from_db()
        conv.refresh_from_db()
        self.assertEqual(invitation.status, GroupInvitation.Status.ACCEPTED)
        self.assertEqual(member.status, ConversationMember.Status.REMOVED)
        self.assertEqual(conv.membership_version, 9)
        self.result(self.send(conv, stale, self.peer), 409, 'membership_conflict')
        fresh = self.v3(conv, 'post-kick-grants', from_peer=True, file=file)
        self.result(self.send(conv, fresh, self.peer), 409, 'device_list_changed')
        for kind in ('key_wraps', 'file_keys'):
            fresh[kind] = [wrap for wrap in fresh[kind] if wrap['target_user_id'] == self.bob.pk]
        self.result(self.send(conv, fresh, self.peer), 201)
        self.assertTrue(EncryptedFileKey.objects.filter(file=file, holder=self.bob).exists())
        self.assertFalse(EncryptedFileKey.objects.filter(file=file, holder=self.user).exists())
        self.result(self.alice_other.get(f'/api/files/{file.pk}/'), 403, 'file_forbidden')

    def test_group_removal_serializes_with_new_attachment_grants(self):
        if not connection.features.has_select_for_update:
            self.skipTest('requires PostgreSQL row-lock semantics')
        from chat import views

        removal_actions = {
            'remove': lambda conv: self.post(self.peer, f'/api/groups/{conv.pk}/remove/', {'user_id': self.user.pk}),
            'leave': lambda conv: self.post(self.owner, f'/api/groups/{conv.pk}/leave/', {}),
            'block': lambda conv: self.post(self.peer, '/api/privacy/block/', {'user_id': self.user.pk}),
        }
        for name, remove in removal_actions.items():
            with self.subTest(path=name):
                conv = self.conversation('group', membership_version=1)
                file = EncryptedFile.objects.create(
                    owner=self.bob, conversation=conv, client_file_id='concurrent-' + name, upload_id='upload-' + name,
                    total_size_bytes=64, chunk_count=1, message_kind='file', status=EncryptedFile.Status.AVAILABLE,
                    ciphertext_sha256='a' * 64, encrypted_metadata=self.blob(), metadata_nonce=self.blob(12),
                    metadata_auth_tag=self.blob(16),
                )
                stale = self.v3(conv, 'racing-' + name, from_peer=True, file=file)
                changed, release = Event(), Event()
                sender_pid = []
                original = views._commit_group_membership_change

                def hold_after_update(*args, **kwargs):
                    original(*args, **kwargs)
                    changed.set()
                    if not release.wait(15):
                        raise TimeoutError('membership transaction was not released')

                def remove_in_worker():
                    try:
                        return remove(conv)
                    finally:
                        connections.close_all()

                def send_in_worker():
                    try:
                        with connection.cursor() as cursor:
                            cursor.execute('SELECT pg_backend_pid()')
                            sender_pid.append(cursor.fetchone()[0])
                        return self.send(conv, stale, self.peer_other)
                    finally:
                        connections.close_all()

                # Block removal may touch other shared groups, so hold only this group's update.
                def observe_change(group, actor, member, change, **kwargs):
                    if group.pk == conv.pk:
                        hold_after_update(group, actor, member, change, **kwargs)
                    else:
                        original(group, actor, member, change, **kwargs)

                with (
                    ThreadPoolExecutor(max_workers=2) as pool,
                    patch.object(views, '_commit_group_membership_change', side_effect=observe_change),
                    patch.object(views, '_broadcast_member_change') as notify,
                ):
                    removal = pool.submit(remove_in_worker)
                    try:
                        self.assertTrue(changed.wait(10))
                        notify.assert_not_called()
                        conv.refresh_from_db()
                        self.assertEqual(conv.membership_version, 1)
                        self.assertTrue(ConversationMember.objects.filter(
                            conversation=conv, user=self.user, status=ConversationMember.Status.ACTIVE,
                        ).exists())
                        send = pool.submit(send_in_worker)
                        until = monotonic() + 10
                        with connection.cursor() as cursor:
                            while monotonic() < until:
                                if sender_pid:
                                    cursor.execute('SELECT pg_blocking_pids(%s)', sender_pid)
                                    if cursor.fetchone()[0]:
                                        break
                                sleep(0.025)
                            else:
                                self.fail('group send did not wait for the membership lock')
                    finally:
                        release.set()
                    self.result(removal.result(timeout=10), 200)
                    self.result(send.result(timeout=10), 409, 'membership_conflict')
                    self.assertIn(conv.pk, [call.args[0] for call in notify.call_args_list])
                conv.refresh_from_db()
                self.assertEqual(conv.membership_version, 2)
                self.assertEqual(ConversationMember.objects.get(conversation=conv, user=self.user).status,
                                 ConversationMember.Status.LEFT if name == 'leave' else ConversationMember.Status.REMOVED)
                self.assertFalse(EncryptedFileKey.objects.filter(file=file).exists())
                self.result(self.owner.get(f'/api/files/{file.pk}/'), 403, 'file_forbidden')

                fresh = self.v3(conv, 'fresh-' + name, from_peer=True, file=file)
                self.result(self.send(conv, fresh, self.peer), 409, 'device_list_changed')
                for name_of_wraps in ('key_wraps', 'file_keys'):
                    fresh[name_of_wraps] = [entry for entry in fresh[name_of_wraps]
                                            if entry['target_user_id'] == self.bob.pk]
                self.result(self.send(conv, fresh, self.peer), 201)
                self.assertTrue(EncryptedFileKey.objects.filter(file=file, holder=self.bob).exists())
                self.assertFalse(EncryptedFileKey.objects.filter(file=file, holder=self.user).exists())
                self.result(self.owner.get(f'/api/files/{file.pk}/'), 403, 'file_forbidden')

    def test_recall_and_receipts_recheck_remote_logout_after_admission(self):
        for conv in (self.single, self.group):
            for mutation in ('http-recall', 'ws-recall', 'ws-receipt'):
                with self.subTest(conversation=conv.type, mutation=mutation):
                    actor = self.client_with_login()
                    self.result(self.attach(actor, self.alice_other_device, self.alice_other_sign), 200)
                    is_receipt = mutation == 'ws-receipt'
                    payload = self.v3(conv, f'{conv.type}-{mutation}', from_peer=is_receipt)
                    message_id = self.result(self.send(conv, payload, self.peer if is_receipt else self.owner), 201)['message_id']
                    model = EncryptedMessage if conv.type == 'single' else GroupMessage
                    read_target = model.objects.get(pk=message_id)
                    if is_receipt and conv.type == 'group':
                        read_target = read_target.recipients.get(receiver=self.user)
                    original_status = read_target.status
                    actor_key = actor.session.session_key
                    original = messaging.lock_message_mutation

                    def logout_then_lock(*args):
                        self.assertEqual(args[2].key, actor_key)
                        self.result(self.post(self.owner, '/api/sessions/terminate/', {'session_id': selected_id}), 200)
                        self.assertFalse(Session.objects.filter(pk=actor_key).exists())
                        return original(*args)

                    self.owner.get('/api/sessions/')
                    selected_id = next(opaque for opaque, key in self.owner.session['_session_index_map'].items()
                                       if key == actor_key)
                    with (
                        patch.object(vault_ops, 'broadcast'),
                        patch.object(messaging, 'lock_message_mutation', side_effect=logout_then_lock) as check,
                        patch.object(messaging, 'publish_message_event') as publish,
                    ):
                        if mutation == 'http-recall':
                            self.result(self.post(actor, f'/api/conversations/{conv.pk}/messages/{message_id}/recall/', {}),
                                        403, 'device_revoked')
                        else:
                            async def exercise():
                                ws = self.socket(actor)
                                await self.connect(ws)
                                try:
                                    await ws.send_json_to({
                                        'event': 'message.receipt.update' if is_receipt else 'message.recall',
                                        'data': {'conversation_type': conv.type, 'message_id': message_id, 'status': 'read'},
                                    })
                                    revoked = await ws.receive_json_from()
                                    self.assertEqual(revoked['event'], 'device.revoked')
                                    self.assertEqual(revoked['data'], {
                                        **vault_ops.revocation_scope(self.user.pk, actor_key, self.alice_other_device['device_id']),
                                        'device_invalidated': False,
                                    })
                                    self.assertEqual((await ws.receive_output())['code'], 4401)
                                finally:
                                    await ws.disconnect()

                            async_to_sync(exercise)()
                        check.assert_called_once()
                        publish.assert_not_called()
                    read_target.refresh_from_db()
                    self.assertEqual(read_target.status, original_status)

    def test_tier_three_commit_rejects_a_recall_already_admitted_by_http(self):
        payload = self.v3(self.single, 'recall-after-tier-three')
        message_id = self.result(self.send(self.single, payload), 201)['message_id']
        stale_key = self.owner.session.session_key
        replacement, _ = self.enrolment(2)
        original = messaging.lock_message_mutation

        def reset_then_lock(*args):
            self.result(self.post(self.alice_other, VAULT + 'reset/', {
                **replacement, 'tier': 'compromised_root', 'password': PASSWORD,
            }), 201)
            self.assertFalse(Session.objects.filter(pk=stale_key).exists())
            return original(*args)

        with (
            patch.object(messaging, 'lock_message_mutation', side_effect=reset_then_lock) as check,
            patch.object(messaging, 'publish_message_event') as publish,
        ):
            self.result(self.post(self.owner,
                                  f'/api/conversations/{self.single.pk}/messages/{message_id}/recall/', {}),
                        403, 'device_revoked')
            check.assert_called_once()
            publish.assert_not_called()
        self.assertIsNone(EncryptedMessage.objects.get(pk=message_id).recalled_at)

    def test_http_clear_read_and_personal_delete_recheck_session_after_admission(self):
        message_id = self.result(self.send(self.single, self.v3(self.single, from_peer=True), self.peer), 201)['message_id']
        member = ConversationMember.objects.get(conversation=self.single, user=self.user)
        self.assertGreater(member.unread_count, 0)
        before = (member.cleared_at, member.unread_count, member.last_read_message_id)
        base = f'/api/conversations/{self.single.pk}/'
        version = 1
        for mechanism in ('terminate', 'tier-three'):
            for action in ('clear', 'read', 'delete'):
                with self.subTest(mechanism=mechanism, action=action):
                    actor = self.client_with_login()
                    self.result(self.attach(actor, self.wallet['device'], self.root['device_sign']), 200)
                    actor_key = actor.session.session_key
                    if mechanism == 'terminate':
                        self.owner.get('/api/sessions/')
                        selected_id = next(opaque for opaque, key in self.owner.session['_session_index_map'].items()
                                           if key == actor_key)
                    else:
                        version += 1
                        replacement, root = self.enrolment(version)

                    def revoke():
                        try:
                            if mechanism == 'terminate':
                                return self.post(self.owner, '/api/sessions/terminate/', {'session_id': selected_id})
                            return self.post(self.owner, VAULT + 'reset/', {
                                **replacement, 'tier': 'compromised_root', 'password': PASSWORD,
                                'expected_vault_version': version - 1,
                            })
                        finally:
                            connections.close_all()

                    original = messaging.lock_message_mutation
                    with ThreadPoolExecutor(max_workers=1) as pool:
                        def after_admission(conversation_id, user_id, session):
                            self.assertEqual((conversation_id, user_id, session.key),
                                             (self.single.pk, self.user.pk, actor_key))
                            self.result(pool.submit(revoke).result(timeout=15), 200 if mechanism == 'terminate' else 201)
                            self.assertFalse(Session.objects.filter(pk=actor_key).exists())
                            return original(conversation_id, user_id, session)

                        with (
                            patch.object(messaging, 'lock_message_mutation', side_effect=after_admission) as check,
                            patch.object(messaging, 'publish_message_event', wraps=messaging.publish_message_event) as push,
                        ):
                            if action == 'delete':
                                response = actor.delete(base + f'messages/{message_id}/')
                            else:
                                payload = {'through_message_id': message_id} if action == 'read' else {}
                                response = self.post(actor, base + action + '/', payload)
                            self.result(response, 403, 'device_revoked')
                            check.assert_called_once()
                            push.assert_not_called()
                    member.refresh_from_db()
                    self.assertEqual((member.cleared_at, member.unread_count, member.last_read_message_id), before)
                    self.assertFalse(UserMessageDeletion.objects.filter(user=self.user, message_id=message_id).exists())
                    if mechanism == 'tier-three':
                        self.wallet, self.root = replacement, root

    def test_locked_compat_legacy_clients_can_send_receive_and_mutate_real_messages(self):
        UserKeyVault.objects.update(account_mode=UserKeyVault.Mode.COMPAT)
        self.result(self.attach(self.owner, self.wallet['device'], self.root['device_sign'], require_vmk_unlock=True), 200)
        self.user, self.bob = self.bob, self.user
        try:
            self.result(self.attach(self.peer, self.peer_wallet['device'], self.peer_root['device_sign'],
                                    require_vmk_unlock=True), 200)
        finally:
            self.user, self.bob = self.bob, self.user
        self.owner.defaults.clear()
        self.peer.defaults.clear()
        for client in (self.owner, self.peer):
            self.result(client.get(VAULT), 403, 'device_vmk_locked')
            self.result(self.post(client, VAULT + 'ack-vmk-epoch/', {}), 403, 'device_vmk_locked')

        async def exercise(conv):
            sender = self.socket(self.owner, capable=False)
            receiver = self.socket(self.peer, capable=False)
            await self.connect(sender)
            await self.connect(receiver)
            try:
                await sender.send_json_to({'event': f'message.{conv.type}.send', 'data': self.v2(conv, 'locked-ws')})
                accepted = await sender.receive_json_from()
                self.assertEqual(accepted['event'], f'message.{conv.type}.accepted')
                message_id = accepted['data']['message_id']
                received = await receiver.receive_json_from()
                self.assertEqual((received['event'], received['data']['message_id']),
                                 (f'message.{conv.type}.new', message_id))
                if conv.type == 'group':
                    self.assertEqual((await sender.receive_json_from())['event'], 'message.group.new')
                await receiver.send_json_to({'event': 'message.receipt.update', 'data': {
                    'conversation_type': conv.type, 'message_id': message_id, 'status': 'read',
                }})
                for socket in (receiver, sender):
                    receipt = await socket.receive_json_from()
                    self.assertEqual((receipt['event'], receipt['data']['message_id'], receipt['data']['status']),
                                     ('message.receipt.updated', message_id, 'read'))
                await sender.send_json_to({'event': 'message.recall', 'data': {
                    'conversation_type': conv.type, 'message_id': message_id,
                }})
                for socket in (sender, receiver):
                    recalled = await socket.receive_json_from()
                    self.assertEqual((recalled['event'], recalled['data']['message_id']),
                                     ('message.recalled', message_id))
            finally:
                await sender.disconnect()
                await receiver.disconnect()

        for conv in (self.single, self.group):
            with self.subTest(conversation=conv.type):
                async_to_sync(exercise)(conv)
                message_id = self.result(self.send(conv, self.v2(conv, 'locked-http')), 201)['message_id']
                base = f'/api/conversations/{conv.pk}/'
                self.result(self.post(self.peer, base + 'read/', {'through_message_id': message_id}), 200)
                self.result(self.post(self.owner, base + f'messages/{message_id}/recall/', {}), 200)
                self.result(self.peer.delete(base + f'messages/{message_id}/'), 200)
                self.assertTrue(UserMessageDeletion.objects.filter(user=self.bob, conversation=conv,
                                                                   message_id=message_id).exists())
                self.result(self.post(self.peer, base + 'clear/', {}), 200)
                member = ConversationMember.objects.get(conversation=conv, user=self.bob)
                self.assertEqual((member.unread_count, member.last_read_message_id), (0, message_id))
                self.assertIsNotNone(member.cleared_at)

    def test_idle_socket_survives_channel_layer_blocking_read(self):
        socket = self.socket(self.owner)

        async def exercise():
            await self.connect(socket)
            try:
                # Outlast a complete Redis BZPOPMIN call without any traffic.
                blocking_timeout = getattr(get_channel_layer(), 'brpop_timeout', 0)
                if blocking_timeout:
                    await asyncio.sleep(blocking_timeout + 1)
                await socket.send_json_to({'event': 'connection.ping'})
                self.assertEqual((await socket.receive_json_from())['event'], 'connection.pong')
            finally:
                await socket.disconnect()

        async_to_sync(exercise)()

    def test_committed_group_send_replays_when_original_socket_loses_ack(self):
        UserKeyVault.objects.update(account_mode=UserKeyVault.Mode.COMPAT)
        payload = self.v2(self.group, 'commit-before-ack-loss')
        sender = self.socket(self.owner)
        peer = self.socket(self.peer)

        send_event = ChatConsumer.send_event

        async def fail_ack(socket, event, **kwargs):
            if event == 'message.group.accepted':
                raise OSError('sender disconnected during ACK')
            await send_event(socket, event, **kwargs)

        async def lose_ack():
            await self.connect(sender)
            await self.connect(peer)
            try:
                await sender.send_json_to({'event': 'message.group.send', 'data': payload})
                received = await peer.receive_json_from()
                self.assertEqual(received['event'], 'message.group.new')
                with self.assertRaisesRegex(OSError, 'sender disconnected during ACK'):
                    await sender.wait()
                return received['data']['message_id']
            finally:
                await peer.disconnect()

        with patch.object(ChatConsumer, 'send_event', fail_ack):
            committed_id = async_to_sync(lose_ack)()
        self.assertEqual(GroupMessage.objects.get(client_message_id=payload['client_message_id']).pk, committed_id)
        self.result(self.rotate_compat_key(), 200)
        new_message = {**payload, 'client_message_id': 'uses-stale-compat-key'}
        self.result(self.send(self.group, new_message), 409, 'sender_key_changed')
        UserKeyVault.objects.update(account_mode=UserKeyVault.Mode.ENFORCED)
        self.group.muted_until = timezone.now() + timedelta(minutes=5)
        self.group.save(update_fields=['muted_until'])
        with override_settings(E2EE_V3_SEND_ENABLED=False):
            replay = self.result(self.send(self.group, payload), 200)
        self.assertEqual(replay['message_id'], committed_id)
        self.assertFalse(replay['created'])
        self.assertEqual(GroupMessage.objects.count(), 1)
        self.assertEqual(ConversationEvent.objects.count(), 1)

    def test_realtime_projects_private_and_group_to_sender_other_and_recipient_devices(self):
        sockets = [self.socket(client) for client in (self.owner, self.alice_other, self.peer, self.peer_other)]
        inputs = [(conv, self.v3(conv)) for conv in (self.single, self.group)]
        async def exercise():
            for socket in sockets:
                await self.connect(socket)
            for conv, payload in inputs:
                sender, *others = sockets
                await sender.send_json_to({'event': f'message.{conv.type}.send', 'data': payload})
                accepted = await sender.receive_json_from()
                self.assertEqual(accepted['event'], f'message.{conv.type}.accepted')
                self.assertEqual(self.eligible_targets(accepted['data']), set())
                for socket, device in zip(others, (self.alice_other_device, self.peer_wallet['device'], self.peer_other_device)):
                    message = await socket.receive_json_from()
                    self.assertEqual(message['event'], f'message.{conv.type}.new')
                    self.assertEqual(self.eligible_targets(message['data']), {device['device_id']})
                    self.assertEqual(message['data']['body_signature'], payload['body_signature'])
                self.assertTrue(await sender.receive_nothing(timeout=0.05))
            for socket in sockets:
                await socket.disconnect()

        async_to_sync(exercise)()

    def test_legacy_session_expiry_blocks_sensitive_channel_event_without_notice(self):
        UserKeyVault.objects.filter(user=self.user).update(account_mode=UserKeyVault.Mode.COMPAT)
        client = self.client_with_login(v3=False)
        session_key = client.session.session_key
        socket = self.socket(client, capable=False)

        async def exercise():
            await self.connect(socket)
            await sync_to_async(Session.objects.filter(session_key=session_key).delete)()
            await get_channel_layer().group_send(ChatConsumer.user_group(self.user.pk), {
                'type': 'message.single.new', 'data': {'ciphertext': 'must-not-appear'},
            })
            self.assertEqual((await socket.receive_json_from())['event'], 'device.revoked')
            self.assertEqual((await socket.receive_output())['code'], 4401)
            await socket.disconnect()

        async_to_sync(exercise)()

    def test_http_forward_pushes_the_signed_message_to_other_sender_devices(self):
        original = self.result(self.send(self.group, self.v3(self.group, 'original')), 201)
        forwarded = {
            **self.v3(self.single, 'forward-ws', reply=original['message_id']),
            'original_message_id': original['message_id'], 'original_conversation_id': self.group.pk,
            'peer_id': self.bob.pk,
        }
        other, peer = self.socket(self.alice_other), self.socket(self.peer)
        url = f'/api/conversations/{self.single.pk}/messages/forward/'

        async def exercise():
            for socket in (other, peer):
                await self.connect(socket)
            response = await sync_to_async(self.post)(self.owner, url, forwarded)
            self.result(response, 201)
            for socket, device in ((other, self.alice_other_device), (peer, self.peer_wallet['device'])):
                pushed = await socket.receive_json_from()
                self.assertEqual(pushed['event'], 'message.single.new')
                self.assertEqual(pushed['data']['reply_to_message_id'], original['message_id'])
                self.assertEqual(self.eligible_targets(pushed['data']), {device['device_id']})
            self.result(await sync_to_async(self.post)(self.owner, url, forwarded), 200)
            self.assertTrue(await other.receive_nothing(timeout=0.05))
            for socket in (other, peer):
                await socket.disconnect()

        async_to_sync(exercise)()

    def test_p4_suppresses_sensitive_outbound_then_unlocked_session_receives(self):
        socket = self.socket(self.peer)
        session_key = self.peer.session.session_key

        async def exercise():
            await self.connect(socket)
            binding = UserDeviceSession.objects.filter(session_key=session_key)
            await sync_to_async(binding.update)(is_vmk_unlocked=False)
            layer = get_channel_layer()
            await layer.group_send(ChatConsumer.user_group(self.bob.pk), {
                'type': 'file.upload.completed', 'data': {'file_id': 123},
            })
            self.assertTrue(await socket.receive_nothing(timeout=0.08))
            await socket.send_json_to({'event': 'connection.ping'})
            self.assertEqual((await socket.receive_json_from())['event'], 'connection.pong')
            await sync_to_async(binding.update)(is_vmk_unlocked=True)
            await layer.group_send(ChatConsumer.user_group(self.bob.pk), {
                'type': 'file.upload.completed', 'data': {'file_id': 123},
            })
            self.assertEqual((await socket.receive_json_from())['event'], 'file.upload.completed')
            await socket.disconnect()

        async_to_sync(exercise)()

    def test_every_sensitive_handler_guards_before_accessing_event_data(self):
        async def exercise():
            connection = ChatConsumer()
            connection._authorize = AsyncMock(return_value=None)
            connection._send_event = AsyncMock()
            for handler in (
                'message_single_new', 'message_group_new', 'message_receipt_updated', 'group_members_changed',
                'group_invitation_new', 'key_verification_new', 'message_recalled', 'typing_indicator',
                'presence_updated', 'profile_updated', 'message_deleted', 'file_upload_completed',
                'vault_updated', 'device_updated', 'pairing_updated',
            ):
                with self.subTest(handler=handler):
                    connection._authorize.reset_mock()
                    await getattr(connection, handler)({})
                    connection._authorize.assert_awaited_once()
            connection._send_event.assert_not_called()

        async_to_sync(exercise)()
