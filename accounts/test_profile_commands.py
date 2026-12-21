"""R1-D: verify durable state, actual storage and notifications, not just HTTP status."""
import base64
import io
import json
import tempfile
from datetime import timedelta
from pathlib import Path
from unittest.mock import patch

from PIL import Image
from django.contrib.auth import get_user_model
from django.core.files.storage import default_storage
from django.core.management import call_command
from django.test import Client, TestCase, override_settings
from django.utils import timezone

from .models import Contact, ProfileCommand, UserProfile, UserProfileUpdateLog
from . import profile_commands as writes

CONTROL = '/api/profile/commands/'
PROFILE = '/api/profile/me/'
AVATAR = '/api/profile/avatar/crop/'
STANDALONE = '/profile/edit/'


def picture(color='blue'):
    buffer = io.BytesIO()
    Image.new('RGB', (6, 6), color=color).save(buffer, 'PNG')
    return 'data:image/png;base64,' + base64.b64encode(buffer.getvalue()).decode()


class ProfileWriteTests(TestCase):
    @classmethod
    def setUpTestData(cls):
        cls.alice = get_user_model().objects.create_user(username='alice')
        cls.bob = get_user_model().objects.create_user(username='bobby')
        Contact.objects.create(user=cls.alice, contact=cls.bob)

    def setUp(self):
        self.media = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(override_settings(MEDIA_ROOT=self.media))
        self.client.force_login(self.alice)
        self.document = self.client.get(PROFILE).json()['document']

    def start(self, operation='profile', document=None):
        return self.client.post(CONTROL, {
            'action': 'begin', 'operation': operation, 'document': document or self.document,
        })

    def begin(self, operation='profile', document=None):
        result = self.start(operation, document)
        self.assertEqual(result.status_code, 201, result.content)
        self.client.defaults['HTTP_X_PROFILE_DOCUMENT'] = document or self.document
        return result.json()['ticket']

    def state(self, ticket, action='status'):
        response = self.client.post(CONTROL, {'action': action, 'ticket': ticket})
        self.assertEqual(response.status_code, 200, response.content)
        return response.json()['state']

    def send(self, ticket, payload, path=PROFILE):
        return self.client.post(path, payload, HTTP_X_PROFILE_COMMAND=ticket)

    def files(self):
        return {f for f in self.media.rglob('*') if f.is_file()}

    def test_crop_readback_requires_original_document_and_reads_current_version(self):
        ticket = self.begin('avatar')
        headers = {'HTTP_X_AVATAR_RECEIPT': ticket}
        self.assertEqual(self.client.get(PROFILE, **headers).status_code, 409)
        self.assertEqual(self.send(ticket, {'cropped_data': picture()}, AVATAR).status_code, 200)
        different = self.client.get(PROFILE).json()['document']
        self.assertEqual(self.client.get(PROFILE, HTTP_X_PROFILE_DOCUMENT=different, **headers).status_code, 403)
        second = self.begin('avatar', different)
        self.assertEqual(self.send(second, {'cropped_data': picture('red')}, AVATAR).status_code, 200)
        self.client.defaults['HTTP_X_PROFILE_DOCUMENT'] = self.document
        latest = self.client.get(PROFILE, **headers).json()
        self.assertEqual(latest['profile']['avatar_revision'], 2)
        self.assertEqual(self.start('birthday', latest['document']).status_code, 201)
        self.client.force_login(self.bob)
        self.assertEqual(self.client.get(PROFILE, **headers).status_code, 403)

    def test_restore_requires_live_session_current_base_and_no_pending_command(self):
        def restore():
            return self.client.post(CONTROL, {'action': 'restore', 'document': self.document})
        self.assertTrue(restore().json()['restored'])
        ticket = self.begin('avatar')
        self.assertEqual(restore().status_code, 409)
        self.state(ticket, 'cancel')
        self.assertTrue(restore().json()['restored'])
        second = self.begin('avatar')
        self.assertEqual(self.send(second, {'cropped_data': picture()}, AVATAR).status_code, 200)
        self.assertEqual(restore().status_code, 409)
        self.client.logout()
        self.client.force_login(self.alice)
        self.assertEqual(restore().status_code, 403)

    def test_legacy_refresh_requires_original_session_and_preserves_window(self):
        def refresh():
            return self.client.get(PROFILE, HTTP_X_AVATAR_REFRESH=self.document)
        result = refresh().json()
        self.assertEqual(result['profile']['user_id'], self.alice.pk)
        ticket = self.begin('avatar', result['document'])
        self.client.defaults['HTTP_X_PROFILE_DOCUMENT'] = self.document
        self.assertEqual(self.state(ticket, 'cancel'), 'cancelled')
        self.client.logout()
        self.client.force_login(self.alice)
        self.assertEqual(refresh().status_code, 403)
        self.client.force_login(self.bob)
        self.assertEqual(refresh().status_code, 403)

    def test_no_unbound_writes(self):
        for path, body in [(PROFILE, {'bio': 'bad'}), (STANDALONE, {'username': 'other'}),
                           (AVATAR, {'cropped_data': picture()})]:
            self.assertEqual(self.client.post(path, body).status_code, 403)
        self.assertEqual(self.client.put(PROFILE, '{}', content_type='application/json').status_code, 403)
        self.assertFalse(self.files())
        self.assertFalse(UserProfileUpdateLog.objects.exists())

    def test_account_switch_and_same_account_relogin(self):
        ticket = self.begin('avatar')
        with patch('accounts.views._notify_avatar') as notify, self.captureOnCommitCallbacks(execute=True):
            for user in (self.bob, self.alice):
                self.client.logout()
                self.client.force_login(user)
                self.assertEqual(self.start().status_code, 403)
                for path, values in [(AVATAR, {'cropped_data': picture()}), (PROFILE, {'bio': 'oops'}),
                                     (STANDALONE, {'username': 'oops1'})]:
                    self.assertEqual(self.send(ticket, values, path).status_code, 403)
                self.assertEqual(self.client.post(CONTROL, {'action':'status', 'ticket':ticket}).status_code, 403)
        notify.assert_not_called()
        self.assertFalse(self.files())
        self.assertFalse(UserProfile.objects.exclude(avatar_revision=0, profile_revision=0).exists())

    def test_second_tab_and_cancel(self):
        ticket = self.begin()
        second = self.client.get(PROFILE).json()['document']
        self.assertEqual(self.start(document=second).status_code, 409)
        self.assertTrue(self.client.post(CONTROL, {'action':'pending','document':second}).json()['pending'])
        self.assertEqual(self.state(ticket, 'cancel'), 'cancelled')
        self.assertEqual(self.send(ticket, {'bio':'stale'}).status_code, 409)
        self.begin(document=second)

    def test_idempotent_and_stale_revision(self):
        ticket = self.begin()
        data = {'bio':'new'}
        ok = self.send(ticket, data)
        self.assertEqual(ok.status_code, 200)
        self.assertEqual(self.state(ticket, 'cancel'), 'committed')
        replay = self.send(ticket, data)
        self.assertEqual(replay.json()['state'], 'committed')
        self.assertNotIn('profile', replay.json())
        self.assertEqual(self.send(ticket, {'bio':'stale'}).status_code, 409)
        self.assertEqual(self.start().status_code, 409)
        self.assertEqual(UserProfileUpdateLog.objects.filter(user=self.alice).count(), 1)

    def test_processing_blocks_new_writes_and_cancel_beats_late_worker(self):
        ticket = self.begin()
        self.assertIsNone(writes.claim(self.request(ticket), ticket, {'profile'}, {'bio':'old'}))
        self.assertEqual(self.state(ticket), 'processing')
        self.client.get(PROFILE)
        self.assertEqual(self.start().status_code, 409)
        self.assertEqual(self.state(ticket, 'cancel'), 'cancelled')
        self.assertEqual(self.send(self.begin(), {'bio': 'new'}).status_code, 200)
        with self.assertRaises(writes.Rejected):
            writes.finalize(self.request(ticket), ticket, lambda *args: self.fail('late write'))
        self.assertEqual(UserProfile.objects.get(user=self.alice).bio, 'new')

    def request(self, ticket):
        return self.client.post(CONTROL, {'action':'status', 'ticket':ticket}).wsgi_request

    def test_expiry_and_cleanup(self):
        ticket = self.begin()
        ProfileCommand.objects.update(expires_at=timezone.now()-timedelta(seconds=1))
        call_command('cleanup_profile_commands')
        self.assertEqual(self.state(ticket), 'expired')
        self.assertEqual(self.send(ticket, {'bio':'late'}).status_code, 409)
        ProfileCommand.objects.update(expires_at=timezone.now()-timedelta(days=3))
        call_command('cleanup_profile_commands')
        self.assertFalse(ProfileCommand.objects.exists())
        self.assertEqual(self.send(ticket, {'bio':'late'}).status_code, 404)

    def test_revision_and_notifications(self):
        first = self.begin('avatar')
        photo = {'cropped_data':picture()}
        with patch('accounts.views._notify_avatar') as notify, self.captureOnCommitCallbacks(execute=True):
            result = self.send(first, photo, AVATAR).json()
            self.assertEqual(result['profile']['avatar_revision'], 1)
            self.assertEqual(self.send(first, photo, AVATAR).json()['state'], 'committed')
            self.assertEqual(self.send(first, {'cropped_data':picture('red')}, AVATAR).status_code, 409)
            self.assertFalse(notify.called)
        notify.assert_called_once_with(self.alice.pk, 1)
        self.assertEqual(len(self.files()), 1)
        self.assertEqual(self.start('avatar').status_code, 409)
        birthday = self.begin('birthday', result['document'])
        saved = self.send(birthday, {'birthday':'2000-01-01'}).json()
        self.assertEqual(saved['profile']['avatar'], result['profile']['avatar'])
        self.assertEqual(saved['profile']['profile_revision'], 1)
        second = self.begin('avatar', saved['document'])
        changed = self.send(second, {'cropped_data':picture('green')}, AVATAR).json()
        self.assertEqual(changed['profile']['avatar_revision'], 2)
        self.assertNotEqual(changed['avatar'], result['avatar'])
        self.assertEqual(self.client.get(PROFILE).json()['profile'], changed['profile'])
        clear = self.begin('clear', changed['document'])
        empty = self.send(clear, {'clear':'1'}, AVATAR).json()
        self.assertEqual(empty['profile']['avatar_revision'], 3)
        self.assertEqual(empty['avatar'], '')

    def test_form_cannot_overwrite_avatar_or_missing_fields(self):
        UserProfile.objects.filter(user=self.alice).update(location='home', avatar='avatars/kept.png')
        ticket = self.begin()
        self.assertEqual(self.send(ticket, {'avatar-clear':'on'}).status_code, 400)
        self.assertEqual(self.state(ticket, 'cancel'), 'cancelled')
        self.assertEqual(self.send(self.begin(), {'bio':'changed'}).status_code, 200)
        p = UserProfile.objects.get(user=self.alice)
        self.assertEqual((p.location, p.avatar.name), ('home','avatars/kept.png'))

    def test_failed_validation_is_terminal(self):
        ticket = self.begin('birthday')
        self.assertEqual(self.send(ticket, {'birthday':'bad'}).status_code, 400)
        self.assertEqual(self.state(ticket), 'failed')
        self.assertEqual(self.send(ticket, {'birthday':'2000-01-01'}).status_code, 409)

    def test_storage_failure_and_final_failure(self):
        for target in ('storage','finalize'):
            ticket = self.begin('avatar')
            failure = patch.object(default_storage, 'save', side_effect=OSError()) if target == 'storage' else (
                patch('accounts.profile_commands.finalize', side_effect=writes.Rejected('test')))
            with failure, patch('accounts.views._notify_avatar') as notify, self.captureOnCommitCallbacks(execute=True):
                response = self.send(ticket, {'cropped_data':picture()}, AVATAR)
            self.assertEqual(response.status_code, 503 if target == 'storage' else 409)
            self.assertEqual(self.state(ticket), 'failed')
            notify.assert_not_called()
            self.assertFalse(self.files())
            self.assertFalse(self.alice.profile.avatar)

    def test_csrf_is_required(self):
        client = Client(enforce_csrf_checks=True)
        client.force_login(self.alice)
        proof = client.get(PROFILE).json()['document']
        self.assertEqual(client.post(CONTROL, {'action':'begin', 'operation':'avatar',
                                               'document':proof}).status_code, 403)

    def test_standalone_and_sidebar_bind_before_switch(self):
        for operation, path in [('standalone', STANDALONE), ('profile', PROFILE), ('birthday', PROFILE)]:
            self.client.force_login(self.alice)
            self.document = self.client.get(PROFILE).json()['document']
            ticket = self.begin(operation)
            self.client.logout()
            self.client.force_login(self.bob)
            values = {'birthday':'2001-01-01'} if operation == 'birthday' else {'bio':'wrong viewer'}
            self.assertEqual(self.send(ticket, values, path).status_code, 403)
            self.assertFalse(UserProfile.objects.exclude(profile_revision=0).exists())
            ProfileCommand.objects.update(expires_at=timezone.now()-timedelta(seconds=1))

    def test_cancel_between_storage_and_commit(self):
        ticket = self.begin('avatar')
        original = writes.stage_image

        def cancel(*args):
            original(*args)
            self.assertEqual(len(self.files()), 1)
            self.assertEqual(self.state(ticket, 'cancel'), 'cancelled')

        with patch.object(writes, 'stage_image', side_effect=cancel):
            result = self.send(ticket, {'cropped_data':picture()}, AVATAR)
        self.assertEqual(result.status_code, 409)
        self.assertEqual(self.state(ticket), 'cancelled')
        self.assertFalse(self.files())
        self.assertFalse(UserProfileUpdateLog.objects.exists())

    def test_interrupted_stage_is_reclaimed(self):
        ticket = self.begin('avatar')
        request = self.request(ticket)
        writes.claim(request, ticket, {'avatar'}, {'cropped_data':picture()})
        from .views import _decode_avatar
        writes.stage_image(request, ticket, *_decode_avatar(picture()))
        self.assertTrue(self.files())
        ProfileCommand.objects.update(expires_at=timezone.now()-timedelta(seconds=1))
        call_command('cleanup_profile_commands')
        self.assertFalse(self.files())
        self.assertEqual(self.state(ticket), 'expired')

    def test_wrong_document_and_extra_file_replay(self):
        ticket = self.begin('avatar')
        proof = self.document
        self.client.defaults['HTTP_X_PROFILE_DOCUMENT'] = self.client.get(PROFILE).json()['document']
        self.assertEqual(self.send(ticket, {'cropped_data':picture()}, AVATAR).status_code, 403)
        self.assertFalse(self.files())
        self.client.defaults['HTTP_X_PROFILE_DOCUMENT'] = proof
        self.assertEqual(self.send(ticket, {'cropped_data':picture()}, AVATAR).status_code, 200)
        result = self.send(ticket, {'cropped_data':picture(), 'extra':io.BytesIO(b'x')}, AVATAR)
        self.assertEqual(result.status_code, 400)
        self.assertEqual(len(self.files()), 1)

    def test_stale_base_is_terminal(self):
        ticket = self.begin()
        UserProfile.objects.filter(user=self.alice).update(profile_revision=5)
        self.assertEqual(self.send(ticket, {'bio':'late'}).status_code, 409)
        self.assertEqual(self.state(ticket), 'failed')
        self.begin(document=self.client.get(PROFILE).json()['document'])

    @override_settings(CHANNEL_LAYERS={'default':{'BACKEND':'channels.layers.InMemoryChannelLayer'}})
    def test_broadcast_contains_no_old_url_and_peer_rechecks_privacy(self):
        from asgiref.sync import async_to_sync
        from channels.layers import get_channel_layer
        from .models import UserPrivacySettings

        layer = get_channel_layer()
        channel = async_to_sync(layer.new_channel)()
        async_to_sync(layer.group_add)(f'user_{self.bob.pk}', channel)
        ticket = self.begin('avatar')
        with self.captureOnCommitCallbacks(execute=True):
            result = self.send(ticket, {'cropped_data':picture()}, AVATAR)
            self.assertEqual(result.status_code, 200)
        event = async_to_sync(layer.receive)(channel)
        self.assertEqual(event['data'], {'user_id':self.alice.pk, 'avatar_revision':1, 'invalidate_avatar':True})
        self.client.force_login(self.bob)
        path = f'/api/profile/peers/{self.alice.pk}/avatar/'
        self.assertTrue(self.client.get(path).json()['avatar_url'])
        UserPrivacySettings.objects.filter(user=self.alice).update(profile_photo_visibility='nobody')
        self.assertFalse(self.client.get(path).json()['avatar_url'])
        Contact.objects.all().delete()
        self.assertEqual(self.client.get(path).status_code, 404)

    def test_deleted_conversation_is_not_a_peer_relationship(self):
        from chat.models import Conversation, ConversationMember
        from .views import _notify_avatar

        Contact.objects.all().delete()
        conv = Conversation.objects.create(type=Conversation.Type.GROUP, created_by=self.alice)
        for user in (self.alice, self.bob):
            ConversationMember.objects.create(conversation=conv, user=user)
        self.client.force_login(self.bob)
        path = f'/api/profile/peers/{self.alice.pk}/avatar/'
        self.assertEqual(self.client.get(path).status_code, 200)
        conv.status = Conversation.Status.DELETED
        conv.save(update_fields=['status'])
        self.assertEqual(self.client.get(path).status_code, 404)
        with patch('accounts.avatar_events._send') as send:
            _notify_avatar(self.alice.pk, 0)
            send.assert_called_once_with({self.alice.pk, self.bob.pk}, {
                'user_id': self.alice.pk, 'avatar_revision': 0, 'invalidate_avatar': True,
            })

    def test_expiring_document_does_not_strand_issued_command(self):
        import time
        now = int(time.time())
        with patch('django.core.signing.time.time', return_value=now - 86390):
            self.document = writes.document(self.client.get(PROFILE).wsgi_request, self.alice.profile)
        ticket = self.begin()
        with patch('django.core.signing.time.time', return_value=now + 20):
            self.assertEqual(self.start().status_code, 403)
            self.assertEqual(self.state(ticket), 'pending')
            self.assertEqual(self.state(ticket, 'cancel'), 'cancelled')

    def test_initial_html_and_payload_share_current_values(self):
        UserProfile.objects.filter(user=self.alice).update(bio='do not erase', avatar_revision=7)
        page = self.client.get('/')
        self.assertContains(page, 'data-avatar-revision="7"')
        self.assertContains(page, '>do not erase</textarea>')
        self.assertEqual(self.client.get(PROFILE).json()['profile']['avatar_revision'], 7)

    def test_admin_rename_rejects_old_document_and_claim(self):
        from django.contrib import admin
        from types import SimpleNamespace

        ticket = self.begin()
        model_admin = admin.site._registry[get_user_model()]
        self.alice.first_name = 'Updated'
        model_admin.save_model(None, self.alice, SimpleNamespace(changed_data=['first_name']), True)
        self.assertEqual(self.send(ticket, {'first_name':'old', 'bio':'change'}).status_code, 409)
        self.assertEqual(self.start().status_code, 409)
        self.assertEqual(self.state(ticket), 'failed')
        current = self.client.get(PROFILE).json()['profile']
        self.assertEqual(current['first_name'], 'Updated')
        self.assertEqual(current['profile_revision'], 1)
        self.assertEqual(current['avatar_revision'], 0)

    def test_profile_recreated_at_same_revision_rejects_old_scope(self):
        ticket = self.begin()
        UserProfile.objects.filter(user=self.alice).delete()
        self.assertEqual(self.send(ticket, {'bio': 'old'}).status_code, 409)
        new = UserProfile.objects.create(user=self.alice)
        self.assertEqual(self.send(ticket, {'bio': 'old'}).status_code, 409)
        self.assertEqual(self.state(ticket, 'cancel'), 'cancelled')
        self.assertEqual(self.start().status_code, 409)
        new.refresh_from_db()
        self.assertEqual(new.bio, '')

    def test_admin_profile_cannot_be_deleted_independently(self):
        from django.urls import reverse

        self.alice.is_superuser = self.alice.is_staff = True
        self.alice.save(update_fields=['is_superuser', 'is_staff'])
        pk = self.alice.profile.pk
        path = reverse('admin:accounts_userprofile_delete', args=[pk])
        self.assertEqual(self.client.post(path, {'post':'yes'}).status_code, 403)
        listing = reverse('admin:accounts_userprofile_changelist')
        self.client.post(listing, {'action':'delete_selected', '_selected_action':pk, 'post':'yes'})
        self.assertTrue(UserProfile.objects.filter(pk=pk).exists())
        path = reverse('admin:auth_user_delete', args=[self.alice.pk])
        self.assertEqual(self.client.get(path).context['perms_lacking'], set())

    def test_password_reset_between_staging_and_publication(self):
        ticket = self.begin('avatar')
        stage = writes.stage_image

        def reset(*args):
            stage(*args)
            self.alice.set_unusable_password()
            self.alice.save(update_fields=['password'])

        with patch.object(writes, 'stage_image', reset):
            result = self.send(ticket, {'cropped_data':picture()}, AVATAR)
        self.assertEqual(result.status_code, 403)
        self.assertEqual(ProfileCommand.objects.get().state, 'failed')
        self.assertFalse(any(f.is_file() for f in self.media.rglob('*')))
        self.assertEqual(UserProfile.objects.get(user=self.alice).avatar_revision, 0)
        self.assertFalse(UserProfileUpdateLog.objects.exists())

    def test_birthday_does_not_revalidate_registration_username(self):
        for username in ('bob', 'a.bcd'):
            user = get_user_model().objects.create_user(username=username)
            self.client.force_login(user)
            doc = self.client.get(PROFILE).json()['document']
            ticket = self.begin('birthday', doc)
            response = self.send(ticket, {'birthday':'2000-01-01'})
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json()['profile']['birthday'], '2000-01-01')
            self.assertEqual(self.state(ticket), 'committed')

    def test_partial_save_and_unchanged_username_preserve_registered_spelling(self):
        user = get_user_model().objects.create_user(username='A.bcd')
        self.client.force_login(user)
        for operation, path, data in [
            ('profile', PROFILE, {'bio':'partial'}),
            ('profile', PROFILE, {'username':user.username, 'bio':'sidebar'}),
            ('standalone', STANDALONE, {'username':user.username, 'bio':'independent'}),
        ]:
            doc = self.client.get(PROFILE).json()['document']
            response = self.send(self.begin(operation, doc), data, path)
            self.assertEqual(response.status_code, 302 if operation == 'standalone' else 200)
            self.assertEqual(UserProfile.objects.get(user=user).bio, data['bio'])
            self.assertEqual(get_user_model().objects.get(pk=user.pk).username, 'A.bcd')

    def test_explicit_invalid_rename_still_rejected_atomically(self):
        ticket = self.begin()
        response = self.send(ticket, {'username':'xy', 'bio':'must roll back'})
        self.assertEqual(response.status_code, 400)
        self.assertEqual(self.state(ticket), 'failed')
        self.assertEqual(UserProfile.objects.get(user=self.alice).bio, '')

    @override_settings(PASSWORD_HASHERS=['django.contrib.auth.hashers.MD5PasswordHasher'])
    def test_password_forms_do_not_restore_stale_identity(self):
        from django.contrib import admin
        from django.urls import resolve

        reset = resolve('/reset/MQ/set-password/').func.view_initkwargs['form_class']
        managed = admin.site._registry[get_user_model()].change_password_form
        for i, factory in enumerate([reset, managed, admin.site.password_change_form]):
            user = get_user_model().objects.create_user(username=f'person{i}', password='initial')
            self.client.force_login(user)
            doc = self.client.get(PROFILE).json()['document']
            password = 'test-only-Strong-937!'
            data = {'new_password1': password, 'new_password2': password, 'old_password': 'initial'}
            if factory is managed:
                data = {'password1':password, 'password2':password, 'usable_password':'true'}
            form = factory(user, data)
            self.assertTrue(form.is_valid(), form.errors)
            result = self.send(self.begin('profile', doc), {'first_name':'New', 'username':f'updated{i}'})
            self.assertEqual(result.status_code, 200)
            form.save()
            user.refresh_from_db()
            self.assertEqual((user.first_name, user.username), ('New', f'updated{i}'))
            self.assertTrue(user.check_password(password))
            self.assertEqual(UserProfile.objects.get(user=user).profile_revision, 1)

    def test_stale_admin_change_cannot_restore_authentication(self):
        from django.contrib import admin
        from types import SimpleNamespace

        stale = get_user_model().objects.get(pk=self.alice.pk)
        self.alice.set_unusable_password()
        self.alice.is_active = False
        self.alice.save(update_fields=['password', 'is_active'])
        stale.first_name = 'New'
        admin.site._registry[get_user_model()].save_model(
            None, stale, SimpleNamespace(changed_data=['first_name']), True)
        stale.refresh_from_db()
        self.assertFalse(stale.is_active)
        self.assertEqual(stale.password, self.alice.password)
        self.assertEqual(stale.first_name, 'New')
