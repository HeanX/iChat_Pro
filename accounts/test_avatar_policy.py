"""R1-C1: server-side scope, withdrawal, and authenticated refresh."""
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.db import transaction
from django.test import TestCase, override_settings

from .models import Contact, UserPrivacySettings, UserProfile, may_see_avatar


class AvatarPolicyTests(TestCase):
    @classmethod
    def setUpTestData(cls):
        cls.owner = get_user_model().objects.create_user(username='owner')
        cls.viewer = get_user_model().objects.create_user(username='viewer')
        cls.path = f'/api/profile/peers/{cls.owner.pk}/avatar/'
        UserProfile.objects.filter(user=cls.owner).update(avatar='avatars/secret.png', avatar_revision=5)

    def setUp(self):
        self.client.force_login(self.viewer)

    @override_settings(V011_ACCOUNT_AVATAR_ENABLED=False)
    def test_v011_menu_flag_defaults_to_legacy_markup(self):
        response = self.client.get('/')
        self.assertContains(response, 'data-avatar-component="legacy"', count=1)

    @override_settings(V011_ACCOUNT_AVATAR_ENABLED=True)
    def test_v011_menu_flag_is_explicitly_opt_in(self):
        response = self.client.get('/')
        self.assertContains(response, 'data-avatar-component="v011"', count=1)

    def test_both_contact_directions_and_last_removal(self):
        UserPrivacySettings.objects.filter(user=self.owner).update(profile_photo_visibility='contacts')
        self.assertFalse(may_see_avatar(self.viewer.pk, self.owner))
        forward = Contact.objects.create(user=self.viewer, contact=self.owner)
        self.assertIn('secret.png?t=5', self.client.get(self.path).json()['avatar_url'])
        reverse = Contact.objects.create(user=self.owner, contact=self.viewer)
        self.assertTrue(self.client.get(self.path).json()['avatar_url'])
        forward.delete()
        self.assertTrue(self.client.get(self.path).json()['avatar_url'])
        with patch('accounts.avatar_events._send') as send, self.captureOnCommitCallbacks(execute=True):
            reverse.delete()
            send.assert_not_called()
        self.assertEqual(send.call_count, 2)
        for viewer, subject in ((self.viewer, self.owner), (self.owner, self.viewer)):
            send.assert_any_call([viewer.pk], {'user_id': subject.pk, 'invalidate_avatar': True})
        self.assertEqual(self.client.get(self.path).status_code, 404)
        self.assertNotIn(b'secret.png', self.client.get('/contacts/search/?q=owner').content)

    def test_missing_settings_do_not_publish_through_qr(self):
        Contact.objects.create(user=self.viewer, contact=self.owner)
        UserPrivacySettings.objects.filter(user=self.owner).delete()
        self.assertFalse(self.client.get(self.path).json()['avatar_url'])
        self.client.force_login(self.owner)
        self.assertFalse(self.client.get('/api/qr-card/').json()['avatar'])
        self.assertTrue(self.client.get(self.path).json()['avatar_url'])
        self.assertFalse(UserPrivacySettings.objects.filter(user=self.owner).exists())

    def test_session_bound_refresh(self):
        Contact.objects.create(user=self.viewer, contact=self.owner)
        proof = self.client.get('/api/profile/me/').json()['document']
        headers = {'HTTP_X_AVATAR_REFRESH': proof}
        self.assertTrue(self.client.get(self.path, **headers).json()['avatar_url'])
        self.client.logout()
        for actor in (self.viewer, self.owner):
            self.client.force_login(actor)
            response = self.client.get(self.path, **headers)
            self.assertEqual(response.status_code, 403)
            self.assertNotIn(b'secret.png', response.content)

    def test_privacy_save_notifies_after_commit_only(self):
        Contact.objects.create(user=self.viewer, contact=self.owner)
        self.assertTrue(self.client.get(self.path).json()['avatar_url'])
        self.client.force_login(self.owner)
        with patch('accounts.avatar_events._send') as send, self.captureOnCommitCallbacks(execute=True):
            with transaction.atomic():
                Contact.objects.all().delete()
                transaction.set_rollback(True)
            response = self.client.post('/api/privacy/settings/', {'profile_photo_visibility': 'nobody'},
                                        content_type='application/json')
            self.assertEqual(response.status_code, 200)
            send.assert_not_called()
        send.assert_called_once_with({self.viewer.pk, self.owner.pk},
                                     {'user_id': self.owner.pk, 'invalidate_avatar': True})
        self.client.force_login(self.viewer)
        response = self.client.get(self.path)
        self.assertFalse(response.json()['avatar_url'])
        self.assertIn('no-store', response['Cache-Control'])
        self.assertNotIn(b'secret.png', self.client.get('/contacts/search/?q=owner').content)

    def test_privacy_change_notifies_recent_audience_after_relationship_is_gone(self):
        from . import avatar_events as events

        # This viewer was authorized earlier, then ceased to be a current
        # contact. The historical audience must still receive revocation.
        events.remember_avatar_viewer(self.owner.pk, self.viewer.pk)
        Contact.objects.filter(user=self.viewer, contact=self.owner).delete()
        UserPrivacySettings.objects.filter(user=self.owner).update(
            profile_photo_visibility='nobody',
        )
        with patch('accounts.avatar_events._send') as send:
            events.notify_subject(self.owner.pk, revision=6)
        self.assertTrue(send.called)
        viewers, payload = send.call_args.args
        self.assertIn(self.viewer.pk, viewers)
        self.assertEqual(payload['user_id'], self.owner.pk)
        self.assertTrue(payload['invalidate_avatar'])

    def test_avatar_read_fails_closed_when_audience_checkpoint_is_rejected(self):
        from . import avatar_events as events

        Contact.objects.create(user=self.viewer, contact=self.owner)
        with patch.object(events.cache, 'set', return_value=False):
            self.assertEqual(self.client.get(self.path).json()['avatar_url'], '')


class AvatarEpochTests(TestCase):
    def test_tabs_share_epoch_and_eviction_does_not_restore_it(self):
        from . import avatar_events as events

        epoch = events.avatar_epoch(801)
        self.assertRegex(epoch, r'^[0-9a-f]{32}$')
        self.assertEqual(events.avatar_epoch(801), epoch)
        self.assertNotEqual(events.avatar_epoch(802), epoch)
        events.cache.delete(events._key(801))
        self.assertNotEqual(events.avatar_epoch(801), epoch)
        with patch.object(events.cache, 'get', side_effect=ConnectionError), self.assertLogs(events.logger):
            self.assertIsNone(events.avatar_epoch(801))

    def test_epoch_precedes_delivery_even_on_silent_drop(self):
        from . import avatar_events as events

        before = [events.avatar_epoch(v) for v in (801, 802, 803)]
        with patch.object(events, '_attempt') as attempt:
            seen = []
            def drop(viewers, data):
                seen.extend(events.avatar_epoch(v) for v in (801, 802, 803))
                return set()
            attempt.side_effect = drop
            events._send([801, 802], {'invalidate_all_peer_avatars': True})
        self.assertNotEqual(seen[0], before[0])
        self.assertNotEqual(seen[1], before[1])
        self.assertNotEqual(seen[0], seen[1])
        self.assertEqual(seen[2], before[2])

    def test_retry_only_failed_viewer_and_stop_after_two_retries(self):
        from unittest.mock import AsyncMock
        from . import avatar_events as events

        sent = []
        async def drop_one(group, message):
            sent.append(group)
            if group == 'user_802':
                raise ConnectionError

        with (patch.object(events, 'get_channel_layer') as layer,
              patch.object(events._RETRIES, 'submit') as submit,
              patch.object(events.time, 'sleep') as sleep):
            layer.return_value.group_send = AsyncMock(side_effect=drop_one)
            events._send([801, 802], {'invalidate_all_peer_avatars': True})
            sleep.assert_not_called()
            retry, *args = submit.call_args.args
            epoch = events.avatar_epoch(802)
            with self.assertLogs(events.logger, level='WARNING'):
                retry(*args)
            self.assertEqual(sleep.call_count, 2)
            self.assertEqual(events.avatar_epoch(802), epoch)
        self.assertEqual(sent.count('user_801'), 1)
        self.assertEqual(sent.count('user_802'), 3)

    def test_cache_retry_generates_new_value_without_repeating_successful_send(self):
        from . import avatar_events as events

        with (patch.object(events, '_attempt', return_value=set()) as attempt,
              patch.object(events._RETRIES, 'submit') as submit,
              patch.object(events.time, 'sleep')):
            with patch.object(events.cache, 'set_many', side_effect=ConnectionError), self.assertLogs(events.logger):
                events._send([804], {'invalidate_all_peer_avatars': True})
            epoch = events.avatar_epoch(804)
            retry, *args = submit.call_args.args
            retry(*args)
            self.assertNotEqual(epoch, events.avatar_epoch(804))
            attempt.assert_called_once()
