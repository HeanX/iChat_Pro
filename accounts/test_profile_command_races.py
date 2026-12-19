"""Real independent connections. PostgreSQL is needed for row-lock assertions."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Barrier, Event
from unittest import skipUnless
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.db import connection, connections
from django.test import Client, TransactionTestCase, override_settings

from . import profile_commands
from .models import ProfileCommand, UserProfile, UserProfileUpdateLog
from .test_profile_commands import AVATAR, CONTROL, PROFILE, picture


@skipUnless(connection.vendor == 'postgresql', 'requires PostgreSQL row locks')
class ProfileCommandConcurrency(TransactionTestCase):
    def setUp(self):
        self.root = Path(self.enterContext(TemporaryDirectory()))
        self.enterContext(override_settings(MEDIA_ROOT=self.root))
        self.user = get_user_model().objects.create_user(username='alice')
        self.client.force_login(self.user)
        self.document = self.client.get(PROFILE).json()['document']
        self.cookies = self.client.cookies.copy()
        self.client.defaults['HTTP_X_PROFILE_DOCUMENT'] = self.document

    def worker(self, fn):
        try:
            client = Client(HTTP_X_PROFILE_DOCUMENT=self.document)
            client.cookies = self.cookies.copy()
            return fn(client)
        finally:
            connections.close_all()

    def start(self, client):
        return client.post(CONTROL, {'action':'begin', 'operation':'avatar', 'document':self.document})

    def test_two_simultaneous_tabs_one_active_command(self):
        barrier = Barrier(2)

        def start(client):
            barrier.wait(timeout=10)
            return self.start(client).status_code

        with ThreadPoolExecutor(2) as pool:
            self.assertEqual(sorted(pool.map(self.worker, [start, start])), [201, 409])
        self.assertEqual(ProfileCommand.objects.filter(state='pending').count(), 1)

    def test_cancel_staged_upload_then_commit_replacement(self):
        staged, release = Event(), Event()
        ticket = self.start(self.client).json()['ticket']
        original = profile_commands.stage_image

        def hold(request, token, *args):
            original(request, token, *args)
            if token == ticket:
                staged.set()
                self.assertTrue(release.wait(15))

        def late(client):
            return client.post(AVATAR, {'cropped_data':picture()}, HTTP_X_PROFILE_COMMAND=ticket)

        with patch.object(profile_commands, 'stage_image', hold), ThreadPoolExecutor(1) as pool:
            old = pool.submit(self.worker, late)
            try:
                self.assertTrue(staged.wait(10))
                self.assertEqual(self.start(self.client).status_code, 409)
                cancelled = self.client.post(CONTROL, {'action':'cancel', 'ticket':ticket})
                self.assertEqual(cancelled.json()['state'], 'cancelled')
                newer = self.start(self.client).json()['ticket']
                success = self.client.post(AVATAR, {'cropped_data':picture('red')}, HTTP_X_PROFILE_COMMAND=newer)
                self.assertEqual(success.status_code, 200)
            finally:
                release.set()
            self.assertEqual(old.result().status_code, 409)
        profile = UserProfile.objects.get(user=self.user)
        self.assertEqual(profile.avatar_revision, 1)
        self.assertEqual(UserProfileUpdateLog.objects.count(), 1)
        self.assertEqual([f for f in self.root.rglob('*') if f.is_file()], [Path(profile.avatar.path)])

    def test_logout_after_staging_prevents_publication(self):
        staged, release = Event(), Event()
        ticket = self.start(self.client).json()['ticket']
        original = profile_commands.stage_image

        def hold(*args):
            original(*args)
            staged.set()
            self.assertTrue(release.wait(15))

        def submit(client):
            return client.post(AVATAR, {'cropped_data':picture()}, HTTP_X_PROFILE_COMMAND=ticket)

        with patch.object(profile_commands, 'stage_image', hold), ThreadPoolExecutor(1) as pool:
            old = pool.submit(self.worker, submit)
            try:
                self.assertTrue(staged.wait(10))
                self.assertEqual(self.client.post('/logout/', {'mode':'switch'}).status_code, 302)
            finally:
                release.set()
            self.assertIn(old.result().status_code, (401, 403))
        self.assertFalse(UserProfile.objects.get(user=self.user).avatar)
        self.assertFalse(UserProfileUpdateLog.objects.exists())
        self.assertFalse(any(f.is_file() for f in self.root.rglob('*')))

    def test_deletion_during_upload_keeps_unpublished_file_recoverable(self):
        from django.core.management import call_command

        staged, release = Event(), Event()
        ticket = self.start(self.client).json()['ticket']
        original = profile_commands.stage_image

        def hold(*args):
            original(*args)
            staged.set()
            self.assertTrue(release.wait(15))

        def submit(client):
            return client.post(AVATAR, {'cropped_data':picture()}, HTTP_X_PROFILE_COMMAND=ticket)

        with patch.object(profile_commands, 'stage_image', hold), ThreadPoolExecutor(1) as pool:
            old = pool.submit(self.worker, submit)
            try:
                self.assertTrue(staged.wait(10))
                self.user.delete()
                receipt = ProfileCommand.objects.get()
                self.assertIsNone(receipt.user_id)
                self.assertTrue((self.root / receipt.staged_name).is_file())
                call_command('cleanup_profile_commands')
                self.assertFalse(any(f.is_file() for f in self.root.rglob('*')))
            finally:
                release.set()
            self.assertIn(old.result().status_code, (401, 403))
        self.assertFalse(UserProfileUpdateLog.objects.exists())
        self.assertEqual(ProfileCommand.objects.get().state, 'cancelled')
