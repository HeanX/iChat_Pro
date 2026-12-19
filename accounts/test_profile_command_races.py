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

    def test_admin_logout_cannot_delete_session_between_final_check_and_commit(self):
        import time

        self.user.is_staff = True
        self.user.save(update_fields=['is_staff'])
        ticket = self.start(self.client).json()['ticket']
        checked, deleting, release = Event(), Event(), Event()
        save = ProfileCommand.save
        pids = {}

        def hold(command, *args, **kwargs):
            if command.state == 'committed':
                with connection.cursor() as cursor:
                    cursor.execute('SELECT pg_backend_pid()')
                    pids['write'] = cursor.fetchone()[0]
                checked.set()
                self.assertTrue(release.wait(15))
            return save(command, *args, **kwargs)

        def observe(execute, sql, params, many, context):
            if sql.startswith('DELETE') and 'django_session' in sql:
                with connection.cursor() as cursor:
                    cursor.execute('SELECT pg_backend_pid()')
                    pids['logout'] = cursor.fetchone()[0]
                deleting.set()
            return execute(sql, params, many, context)

        def logout(client):
            with connection.execute_wrapper(observe):
                return client.post('/admin/logout/')

        def submit(client):
            return client.post(AVATAR, {'cropped_data':picture()}, HTTP_X_PROFILE_COMMAND=ticket)

        with patch.object(ProfileCommand, 'save', hold), ThreadPoolExecutor(2) as pool:
            writing = pool.submit(self.worker, submit)
            try:
                self.assertTrue(checked.wait(10))
                exiting = pool.submit(self.worker, logout)
                self.assertTrue(deleting.wait(10))
                with connection.cursor() as cursor:
                    for _ in range(100):
                        cursor.execute('SELECT pg_blocking_pids(%s)', [pids['logout']])
                        if pids['write'] in cursor.fetchone()[0]:
                            break
                        time.sleep(0.02)
                    else:
                        self.fail('Admin logout did not wait for the final write')
            finally:
                release.set()
            self.assertEqual(writing.result().status_code, 200)
            self.assertIn(exiting.result().status_code, (200, 302))
        self.assertEqual(ProfileCommand.objects.get().state, 'committed')
        self.assertEqual(UserProfile.objects.get(user=self.user).avatar_revision, 1)
        self.assertNotEqual(self.client.get(PROFILE).status_code, 200)

    def test_admin_logout_before_final_check_prevents_publication(self):
        self.user.is_staff = True
        self.user.save(update_fields=['is_staff'])
        ticket = self.start(self.client).json()['ticket']
        stage = profile_commands.stage_image

        def logout_after_stage(*args):
            stage(*args)
            with ThreadPoolExecutor(1) as pool:
                result = pool.submit(self.worker, lambda c: c.post('/admin/logout/')).result(timeout=10)
                self.assertIn(result.status_code, (200, 302))

        with patch.object(profile_commands, 'stage_image', logout_after_stage):
            result = self.client.post(AVATAR, {'cropped_data':picture()}, HTTP_X_PROFILE_COMMAND=ticket)
        self.assertEqual(result.status_code, 403)
        self.assertEqual(ProfileCommand.objects.get().state, 'failed')
        self.assertFalse(any(f.is_file() for f in self.root.rglob('*')))
        self.assertEqual(UserProfile.objects.get(user=self.user).avatar_revision, 0)
