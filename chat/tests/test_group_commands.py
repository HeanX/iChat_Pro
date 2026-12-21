import json
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event
from unittest import skipUnless
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.core.files.storage import default_storage
from django.core.management import call_command
from django.db import connection, connections, IntegrityError
from django.test import Client, TransactionTestCase, override_settings
from django.utils import timezone

from accounts.models import GroupCommand, Contact
from accounts.test_profile_commands import picture
from chat.group_commands import Draft
from chat.models import Conversation, ConversationMember
from .group_requests import begin_group, standalone_document

CREATE = '/api/groups/'
CONTROL = '/api/groups/commands/'


class GroupCommands(TransactionTestCase):
    def setUp(self):
        self.root = Path(self.enterContext(TemporaryDirectory()))
        self.enterContext(override_settings(MEDIA_ROOT=self.root))
        self.a, self.b = [get_user_model().objects.create_user(username=n) for n in ('alice', 'bobby')]
        Contact.objects.create(user=self.a, contact=self.b)
        self.client.force_login(self.a)
        self.headers = begin_group(self.client)
        self.payload = dict(name='Example', selection=1, initial_member_ids=[self.b.pk], avatar=picture())

    def send(self, client=None, headers=None, **changes):
        return (client or self.client).post(CREATE, json.dumps({**self.payload, **changes}),
                                            content_type='application/json', **(headers or self.headers))

    def state(self, action='status'):
        return self.client.post(CONTROL, {'action':action}, **self.headers).json()['state']

    def empty(self):
        self.assertFalse(Conversation.objects.exists())
        self.assertFalse(ConversationMember.objects.exists())
        self.assertFalse(any(f.is_file() for f in self.root.rglob('*')))

    def test_old_page_switch_and_relogin(self):
        token = standalone_document(self.client)
        for user in (self.b, self.a):
            self.client.logout()
            self.client.force_login(user)
            for avatar in ('', picture()):
                self.assertEqual(self.send(avatar=avatar).status_code, 403)
            for action in ('begin', 'status', 'cancel'):
                self.assertEqual(self.client.post(CONTROL, {'action':action}, **self.headers).status_code, 403)
            self.assertEqual(self.client.post('/groups/create/', {
                '_group_document':token, 'name':'old',
            }).status_code, 403)
            self.empty()
        self.assertEqual(GroupCommand.objects.get().state, 'pending')

    def test_no_bare_writes_or_foreign_window(self):
        self.assertEqual(self.client.post(CREATE, {'name':'x'}).status_code, 403)
        self.assertEqual(self.client.post('/groups/create/', {'name':'x'}).status_code, 403)
        other = self.client.get('/').context['group_document']
        self.assertEqual(self.send(headers={**self.headers, 'HTTP_X_GROUP_DOCUMENT':other}).status_code, 403)
        self.assertEqual(self.send(headers={**self.headers, 'HTTP_X_GROUP_SUBMIT':'wrong'}).status_code, 409)
        strict = Client(enforce_csrf_checks=True)
        strict.cookies = self.client.cookies.copy()
        self.assertEqual(self.send(client=strict).status_code, 403)
        self.assertEqual(strict.post(CONTROL, {'action':'cancel'}, **self.headers).status_code, 403)
        self.empty()

    def test_replay_and_permission_loss(self):
        group = self.send()
        self.assertEqual(group.status_code, 201)
        url = group.json()['avatar_url']
        self.assertTrue(url.startswith('/groups/image/'))
        image = self.client.get(url)
        self.assertEqual(image.status_code, 200)
        self.assertTrue(image['Content-Type'].startswith('image/'))
        self.assertIn('no-store', image['Cache-Control'])
        image.close()
        self.assertEqual(self.state('cancel'), 'committed')
        self.assertEqual(self.send().json(), group.json())
        for change in (dict(name='new'), dict(selection=2), dict(avatar=''), dict(initial_member_ids=[])):
            self.assertEqual(self.send(**change).status_code, 409)
        self.assertEqual(Conversation.objects.count(), 1)
        self.assertEqual(ConversationMember.objects.count(), 2)
        self.assertEqual(ConversationMember.objects.get(user=self.a).role, 'owner')
        self.assertEqual(sum(f.is_file() for f in self.root.rglob('*')), 1)
        ConversationMember.objects.filter(user=self.a).update(status='removed')
        self.assertEqual(self.client.get(url).status_code, 404)
        self.assertEqual(self.send().status_code, 403)
        self.assertEqual(self.client.post(CONTROL, {'action':'status'}, **self.headers).status_code, 403)

    def test_update_does_not_consume_creation_proof(self):
        group = self.send().json()
        response = self.client.put(f"/api/groups/{group['id']}/", json.dumps({'avatar':'other'}),
                                   content_type='application/json', **self.headers)
        self.assertEqual(response.status_code, 409)
        self.assertNotEqual(Conversation.objects.get().avatar, 'other')
        self.assertEqual(self.state(), 'committed')

    def test_standalone_cancellation_and_status_never_create(self):
        url = '/groups/create/'
        proof = {'_group_document': standalone_document(self.client)}
        self.assertEqual(self.client.post(url, {**proof, 'action':'status'}).status_code, 404)
        for action, expected in [('begin', 'pending'), ('cancel', 'cancelled'), ('status', 'cancelled')]:
            self.assertEqual(self.client.post(url, {**proof, 'action':action}).json()['state'], expected)
        self.assertEqual(self.client.post(url, {**proof, 'name':'late'}).status_code, 409)
        self.empty()

    def test_retired_id_cannot_be_reissued_by_fresh_page(self):
        self.assertEqual(self.send().status_code, 201)
        GroupCommand.objects.update(expires_at=timezone.now()-timedelta(days=3))
        call_command('cleanup_group_commands')
        receipt = GroupCommand.objects.get()
        self.assertEqual(receipt.state, 'retired')
        self.assertIsNone(receipt.owner_id)
        self.assertIsNone(receipt.group_id)
        self.assertFalse(receipt.session_digest or receipt.body_digest)
        for proof in (self.headers['HTTP_X_GROUP_DOCUMENT'], self.client.get('/').context['group_document']):
            headers = {**self.headers, 'HTTP_X_GROUP_DOCUMENT':proof}
            self.assertEqual(self.client.post(CONTROL, {'action':'begin'}, **headers).status_code, 403)
            self.assertEqual(self.send(headers=headers).status_code, 403)
        self.assertEqual(Conversation.objects.count(), 1)

    def test_standalone_replay(self):
        payload = {'name':'once', '_group_document':standalone_document(self.client)}
        for _ in range(2):
            self.assertEqual(self.client.post('/groups/create/', payload).status_code, 302)
        self.assertEqual(self.client.post('/groups/create/', {**payload,'name':'twice'}).status_code, 409)
        self.assertEqual(Conversation.objects.count(), 1)

    def test_cancel_expiry_and_interrupted_storage(self):
        self.assertEqual(self.state('cancel'), 'cancelled')
        self.assertEqual(self.send().status_code, 409)
        self.headers = begin_group(self.client)
        with patch.object(default_storage, 'save', side_effect=OSError()):
            self.assertEqual(self.send().status_code, 503)
        self.assertEqual(self.state(), 'failed')
        self.headers = begin_group(self.client)
        with patch.object(Draft, 'publish', side_effect=KeyboardInterrupt()), self.assertRaises(KeyboardInterrupt):
            self.send()
        self.assertEqual(self.state(), 'processing')
        self.assertTrue(any(f.is_file() for f in self.root.rglob('*')))
        GroupCommand.objects.update(expires_at=timezone.now()-timedelta(seconds=1))
        call_command('cleanup_group_commands')
        self.assertEqual(self.state(), 'expired')
        self.assertEqual(self.send().status_code, 409)
        self.empty()

    def test_member_failure_rolls_back_and_cleans(self):
        with patch.object(ConversationMember.objects, 'bulk_create', side_effect=IntegrityError()):
            with self.assertRaises(IntegrityError):
                self.send()
        self.assertEqual(self.state(), 'failed')
        self.empty()

    @skipUnless(connection.vendor == 'postgresql', 'requires independent PostgreSQL connections')
    def test_interleaved_stage_publish_and_replay(self):
        for action in ('cancel', 'logout', 'publish'):
            with self.subTest(action=action):
                self.client.force_login(self.a)
                self.headers = begin_group(self.client)
                staged, release = Event(), Event()
                original = Draft.stage
                client = Client()
                client.cookies = self.client.cookies.copy()

                def hold(draft, image):
                    original(draft, image)
                    staged.set()
                    self.assertTrue(release.wait(15))

                def submit():
                    try:
                        return self.send(client=client)
                    finally:
                        connections.close_all()

                with patch.object(Draft, 'stage', hold), ThreadPoolExecutor(1) as pool:
                    task = pool.submit(submit)
                    try:
                        self.assertTrue(staged.wait(10))
                        self.assertEqual(self.send().json()['state'], 'processing')
                        if action == 'cancel':
                            self.assertEqual(self.state('cancel'), 'cancelled')
                        if action == 'logout':
                            self.client.post('/logout/', {'mode':'switch'})
                    finally:
                        release.set()
                    result = task.result()
                if action == 'publish':
                    self.assertEqual(result.status_code, 201)
                    self.assertEqual(self.state('cancel'), 'committed')
                    self.assertEqual(Conversation.objects.count(), 1)
                else:
                    self.assertIn(result.status_code, [403, 409])
                    self.empty()
