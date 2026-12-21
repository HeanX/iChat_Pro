"""Genuine privacy preference enforcement (audit contract tests).

These tests pin down which UserPrivacySettings fields are *actually*
enforced by server code, which are legacy stored-only data, and that
unsupported toggles fail closed instead of pretending to work:

* implemented fields persist and are enforced (messaging, group invites,
  profile payloads, presence, read/auto-delete timers);
* unsupported toggles are refused with 400 ``unsupported_setting`` and the
  stored values stay untouched;
* the API clearly identifies ``implemented_fields`` vs
  ``unimplemented_fields`` so clients never present fake options;
* profile fields without a policy column (location) fail closed.
"""
import json
from pathlib import Path
from tempfile import NamedTemporaryFile

from django.contrib.auth import get_user_model
from django.core.files.uploadedfile import SimpleUploadedFile
from django.test import Client, TestCase, override_settings
from PIL import Image

from accounts.models import BlockedUser, Contact, UserPrivacySettings
from chat.models import Conversation, ConversationMember, UserPresence

User = get_user_model()

# In-memory media storage: avatar saves must not touch the filesystem.
_IN_MEMORY_STORAGES = {
    'default': {'BACKEND': 'django.core.files.storage.InMemoryStorage'},
}

IMPLEMENTED_VISIBILITY_FIELDS = [
    'last_seen_visibility',
    'profile_photo_visibility',
    'phone_number_visibility',
    'bio_visibility',
    'birthday_visibility',
]
IMPLEMENTED_PERMISSION_FIELDS = ['who_can_send_messages', 'who_can_add_me_to_groups']

# Unsupported toggles: no backing feature exists, writes must be refused.
UNSUPPORTED_TOGGLE_PAYLOADS = {
    'sensitive_content_filter': True,
    'passcode_lock_enabled': True,
    'two_step_verification_enabled': True,
    'forward_link_visibility': 'contacts',
    'who_can_voice_video_call': 'contacts',
    'passcode': '1234',
}


def _user(username, **profile_fields):
    user = User.objects.create_user(username=username, password='pass1234')
    profile = user.profile
    for field, value in profile_fields.items():
        setattr(profile, field, value)
    profile.save()
    return user


def _private_conversation(user_a, user_b):
    conversation = Conversation.objects.create(type=Conversation.Type.SINGLE)
    ConversationMember.objects.bulk_create([
        ConversationMember(conversation=conversation, user=user_a,
                           role=ConversationMember.Role.MEMBER),
        ConversationMember(conversation=conversation, user=user_b,
                           role=ConversationMember.Role.MEMBER),
    ])
    return conversation


def _client_for(user):
    client = Client()
    client.force_login(user)
    return client


class PrivacySettingsFieldContractTests(TestCase):
    """The privacy API only accepts and reports what it can enforce."""

    def setUp(self):
        self.alice = _user('policy_alice')
        self.client = _client_for(self.alice)

    def test_implemented_fields_round_trip(self):
        payload = {
            'last_seen_visibility': 'contacts',
            'profile_photo_visibility': 'nobody',
            'phone_number_visibility': 'everyone',
            'bio_visibility': 'contacts',
            'birthday_visibility': 'nobody',
            'who_can_send_messages': 'contacts',
            'who_can_add_me_to_groups': 'contacts',
            'self_destruct_seconds': 3600,
            'auto_delete_messages_days': 7,
        }
        response = self.client.post(
            '/api/privacy/settings/',
            data=json.dumps(payload),
            content_type='application/json',
        )
        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(
            set(payload.items()) <= set(response.json()['settings'].items()),
            True,
        )

        settings = self.client.get('/api/privacy/settings/').json()
        for field, value in payload.items():
            self.assertEqual(settings['settings'][field], value)
        self.assertEqual(settings['settings']['self_destruct_seconds'], 3600)

    def test_unsupported_toggles_fail_closed(self):
        """Unsupported toggles are refused and never change stored state."""
        for field, value in UNSUPPORTED_TOGGLE_PAYLOADS.items():
            with self.subTest(field=field):
                response = self.client.post(
                    '/api/privacy/settings/',
                    data=json.dumps({field: value}),
                    content_type='application/json',
                )
                self.assertEqual(response.status_code, 400, response.content)
                self.assertEqual(response.json()['error'], 'unsupported_setting')
                self.assertIn(field, response.json()['unsupported_fields'])

        stored = UserPrivacySettings.objects.get(user=self.alice)
        self.assertFalse(stored.sensitive_content_filter)
        self.assertFalse(stored.passcode_lock_enabled)
        self.assertFalse(stored.two_step_verification_enabled)
        self.assertEqual(stored.forward_link_visibility, 'everyone')
        self.assertEqual(stored.who_can_voice_video_call, 'contacts')
        self.assertEqual(stored.passcode, '')

    def test_partial_unsupported_write_changes_nothing(self):
        """A mixed write with one unsupported key must be fully rejected."""
        response = self.client.post(
            '/api/privacy/settings/',
            data=json.dumps({
                'bio_visibility': 'nobody',
                'sensitive_content_filter': True,
            }),
            content_type='application/json',
        )
        self.assertEqual(response.status_code, 400)
        stored = UserPrivacySettings.objects.get(user=self.alice)
        self.assertEqual(stored.bio_visibility, 'everyone')

    def test_response_identifies_implemented_and_unimplemented_fields(self):
        data = self.client.get('/api/privacy/settings/').json()
        implemented = set(data['implemented_fields'])
        unimplemented = set(data['unimplemented_fields'])

        for field in IMPLEMENTED_VISIBILITY_FIELDS + IMPLEMENTED_PERMISSION_FIELDS:
            self.assertIn(field, implemented)
            self.assertNotIn(field, unimplemented)
        self.assertIn('self_destruct_seconds', implemented)
        self.assertIn('auto_delete_messages_days', implemented)

        for field in (
            'forward_link_visibility', 'gifts_visibility', 'saved_music_visibility',
            'who_can_voice_video_call', 'sensitive_content_filter',
            'passcode_lock_enabled', 'two_step_verification_enabled',
            'passkey_enabled', 'login_email', 'passcode',
        ):
            self.assertIn(field, unimplemented)
            self.assertNotIn(field, implemented)

        self.assertFalse(implemented & unimplemented)

    def test_legacy_fields_still_persist_for_compat(self):
        """Legacy stored-only fields keep persisting for older clients.

        Nothing enforces them and the UI must not offer them — but existing
        compatibility tests/clients already persist these values, so the API
        keeps accepting them while reporting them as unimplemented.
        """
        payload = {
            'gifts_visibility': 'contacts',
            'saved_music_visibility': 'nobody',
            'passkey_enabled': True,
            'login_email': 'policy@example.com',
        }
        response = self.client.post(
            '/api/privacy/settings/',
            data=json.dumps(payload),
            content_type='application/json',
        )
        self.assertEqual(response.status_code, 200, response.content)

        data = self.client.get('/api/privacy/settings/').json()
        for field, value in payload.items():
            self.assertEqual(data['settings'][field], value)
        for field in payload:
            self.assertIn(field, data['unimplemented_fields'])

    def test_read_timer_validation_preserved(self):
        for invalid in (-1, True, 10, '60', 60.5):
            response = self.client.post(
                '/api/privacy/settings/',
                data=json.dumps({'self_destruct_seconds': invalid}),
                content_type='application/json',
            )
            self.assertEqual(response.status_code, 400)
        stored = UserPrivacySettings.objects.get(user=self.alice)
        self.assertEqual(stored.self_destruct_seconds, 0)


class WhoCanMessagePolicyTests(TestCase):
    """``who_can_send_messages`` gates new private conversation creation."""

    def setUp(self):
        self.alice = _user('msg_alice')
        self.bob = _user('msg_bob')
        self.bob_privacy = UserPrivacySettings.objects.get(user=self.bob)

    def _alice_creates_conversation_with_bob(self):
        return _client_for(self.alice).post(
            '/api/conversations/create/',
            data=json.dumps({'peer_id': self.bob.id}),
            content_type='application/json',
        )

    def test_contacts_only_blocks_non_contacts(self):
        self.bob_privacy.who_can_send_messages = 'contacts'
        self.bob_privacy.save(update_fields=['who_can_send_messages'])

        response = self._alice_creates_conversation_with_bob()
        self.assertEqual(response.status_code, 403)
        self.assertFalse(Conversation.objects.filter(
            type=Conversation.Type.SINGLE, members__user=self.alice,
        ).exists())

        # Becoming contacts unlocks the conversation.
        Contact.objects.create(user=self.bob, contact=self.alice)
        response = self._alice_creates_conversation_with_bob()
        self.assertEqual(response.status_code, 201, response.content)

    def test_everyone_allows_non_contacts(self):
        self.bob_privacy.who_can_send_messages = 'everyone'
        self.bob_privacy.save(update_fields=['who_can_send_messages'])

        response = self._alice_creates_conversation_with_bob()
        self.assertEqual(response.status_code, 201, response.content)

    def test_unknown_policy_value_fails_closed(self):
        """Any value other than 'everyone' refuses non-contact chats."""
        self.bob_privacy.who_can_send_messages = 'nobody'
        self.bob_privacy.save(update_fields=['who_can_send_messages'])

        response = self._alice_creates_conversation_with_bob()
        self.assertEqual(response.status_code, 403)

    def test_blocked_user_cannot_start_conversation(self):
        self.bob_privacy.who_can_send_messages = 'everyone'
        self.bob_privacy.save(update_fields=['who_can_send_messages'])
        BlockedUser.objects.create(blocker=self.bob, blocked=self.alice)

        response = self._alice_creates_conversation_with_bob()
        self.assertEqual(response.status_code, 403)

    def test_bots_stay_reachable_regardless_of_policy(self):
        bot = _user('msg_bot', user_type='bot')
        UserPrivacySettings.objects.filter(user=bot).update(
            who_can_send_messages='contacts',
        )

        response = _client_for(self.alice).post(
            '/api/conversations/create/',
            data=json.dumps({'peer_id': bot.id}),
            content_type='application/json',
        )
        self.assertEqual(response.status_code, 201, response.content)


class WhoCanAddMeToGroupsPolicyTests(TestCase):
    """``who_can_add_me_to_groups`` gates direct adds and invitations."""

    def setUp(self):
        self.alice = _user('grp_alice')
        self.bob = _user('grp_bob')

    def _create_group_with_initial_member(self):
        from .group_requests import begin_group
        client = _client_for(self.alice)
        return client.post(
            '/api/groups/', **begin_group(client),
            data=json.dumps({
                'selection': 1, 'name': 'Policy Group',
                'initial_member_ids': [self.bob.id],
            }),
            content_type='application/json',
        )

    def _bob_is_group_member(self):
        return ConversationMember.objects.filter(
            conversation__type=Conversation.Type.GROUP,
            conversation__name='Policy Group',
            user=self.bob,
            status=ConversationMember.Status.ACTIVE,
        ).exists()

    def test_nobody_is_never_direct_added(self):
        response = _client_for(self.bob).post(
            '/api/privacy/settings/', {'who_can_add_me_to_groups': 'nobody'},
            content_type='application/json',
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(UserPrivacySettings.objects.get(user=self.bob).who_can_add_me_to_groups, 'nobody')
        response = self._create_group_with_initial_member()
        self.assertEqual(response.status_code, 201)
        self.assertFalse(self._bob_is_group_member())

    def test_contacts_policy_requires_contact_edge(self):
        UserPrivacySettings.objects.filter(user=self.bob).update(
            who_can_add_me_to_groups='contacts',
        )
        response = self._create_group_with_initial_member()
        self.assertEqual(response.status_code, 201)
        self.assertFalse(self._bob_is_group_member())

        Contact.objects.create(user=self.bob, contact=self.alice)
        response = self._create_group_with_initial_member()
        self.assertEqual(response.status_code, 201)
        self.assertTrue(self._bob_is_group_member())

    def test_everyone_allows_direct_add(self):
        UserPrivacySettings.objects.filter(user=self.bob).update(
            who_can_add_me_to_groups='everyone',
        )
        response = self._create_group_with_initial_member()
        self.assertEqual(response.status_code, 201)
        self.assertTrue(self._bob_is_group_member())

    def test_invite_respects_nobody_policy(self):
        group = Conversation.objects.create(
            type=Conversation.Type.GROUP, name='Invite Group', created_by=self.alice,
        )
        ConversationMember.objects.create(
            conversation=group, user=self.alice, role=ConversationMember.Role.OWNER,
        )
        UserPrivacySettings.objects.filter(user=self.bob).update(
            who_can_add_me_to_groups='nobody',
        )

        response = _client_for(self.alice).post(
            f'/api/groups/{group.id}/invite/',
            data=json.dumps({'user_id': self.bob.id}),
            content_type='application/json',
        )
        self.assertEqual(response.status_code, 403)


class ProfilePrivacyResponseTests(TestCase):
    """Profile fields in chat payloads honour the stored policy."""

    def setUp(self):
        self.alice = _user('prof_alice')
        self.bob = _user(
            'prof_bob',
            bio='secret bio',
            phone_number='+10086',
            location='Secret City',
        )
        self.bob.profile.birthday = '2000-01-02'
        self.bob.profile.save()

    def _conversation_payload_for_alice(self):
        _private_conversation(self.alice, self.bob)
        response = _client_for(self.alice).get('/api/conversations/')
        self.assertEqual(response.status_code, 200, response.content)
        conversations = response.json()['conversations']
        return next(item for item in conversations if item.get('peer_id') == self.bob.id)

    def test_everyone_policy_exposes_fields(self):
        UserPrivacySettings.objects.filter(user=self.bob).update(
            bio_visibility='everyone',
        )
        payload = self._conversation_payload_for_alice()
        self.assertEqual(payload['peer_bio'], 'secret bio')
        # Default phone/birthday visibility is contacts → hidden for strangers.
        self.assertEqual(payload['peer_phone_number'], '')
        self.assertEqual(payload['peer_birthday'], '')

    def test_contacts_policy_hides_fields_from_non_contacts(self):
        UserPrivacySettings.objects.filter(user=self.bob).update(
            bio_visibility='contacts',
        )
        payload = self._conversation_payload_for_alice()
        self.assertEqual(payload['peer_bio'], '')
        self.assertEqual(payload['peer_phone_number'], '')
        self.assertEqual(payload['peer_birthday'], '')

        Contact.objects.create(user=self.bob, contact=self.alice)
        response = _client_for(self.alice).get('/api/conversations/')
        payload = next(
            item for item in response.json()['conversations']
            if item.get('peer_id') == self.bob.id
        )
        self.assertEqual(payload['peer_bio'], 'secret bio')
        self.assertEqual(payload['peer_phone_number'], '+10086')
        self.assertEqual(payload['peer_birthday'], '2000-01-02')

    def test_location_fails_closed_without_policy_field(self):
        """Location has no per-user policy column → contacts and self only."""
        payload = self._conversation_payload_for_alice()
        self.assertEqual(payload['peer_location'], '')

        Contact.objects.create(user=self.bob, contact=self.alice)
        response = _client_for(self.alice).get('/api/conversations/')
        payload = next(
            item for item in response.json()['conversations']
            if item.get('peer_id') == self.bob.id
        )
        self.assertEqual(payload['peer_location'], 'Secret City')

    def test_location_never_hidden_from_self(self):
        response = _client_for(self.bob).get('/api/profile/me/')
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()['profile']['location'], 'Secret City')

    def test_unknown_visibility_value_fails_closed(self):
        UserPrivacySettings.objects.filter(user=self.bob).update(
            bio_visibility='unknown-policy',
        )
        payload = self._conversation_payload_for_alice()
        self.assertEqual(payload['peer_bio'], '')


class LastSeenPrivacyTests(TestCase):
    """Presence endpoints honour ``last_seen_visibility``."""

    def setUp(self):
        self.alice = _user('seen_alice')
        self.bob = _user('seen_bob')
        UserPrivacySettings.objects.filter(user=self.bob).update(
            last_seen_visibility='contacts',
        )
        UserPresence.objects.update_or_create(
            user=self.bob,
            defaults={'is_online': True, 'last_seen': None, 'status': 'online'},
        )

    def test_non_contact_sees_offline(self):
        response = _client_for(self.alice).get(f'/api/users/{self.bob.id}/presence/')
        self.assertEqual(response.status_code, 200)
        self.assertFalse(response.json()['is_online'])
        self.assertIsNone(response.json()['last_seen'])

    def test_contact_sees_presence(self):
        Contact.objects.create(user=self.bob, contact=self.alice)
        response = _client_for(self.alice).get(f'/api/users/{self.bob.id}/presence/')
        self.assertEqual(response.status_code, 200)
        self.assertTrue(response.json()['is_online'])

    def test_nobody_hides_presence_even_from_contacts(self):
        UserPrivacySettings.objects.filter(user=self.bob).update(
            last_seen_visibility='nobody',
        )
        Contact.objects.create(user=self.bob, contact=self.alice)
        response = _client_for(self.alice).get(f'/api/users/{self.bob.id}/presence/')
        self.assertFalse(response.json()['is_online'])

    def test_self_always_sees_own_presence(self):
        response = _client_for(self.bob).get(f'/api/users/{self.bob.id}/presence/')
        self.assertTrue(response.json()['is_online'])


@override_settings(STORAGES=_IN_MEMORY_STORAGES)
class ProfilePhotoPrivacyTests(TestCase):
    """Avatar URLs in chat payloads honour ``profile_photo_visibility``."""

    def setUp(self):
        self.alice = _user('photo_alice')
        self.bob = _user('photo_bob')

        with NamedTemporaryFile(suffix='.png', delete=False) as buffer:
            Image.new('RGB', (2, 2), color='blue').save(buffer, format='PNG')
            buffer.seek(0)
            self.bob.profile.avatar.save(
                'privacy_avatar.png',
                SimpleUploadedFile('privacy_avatar.png', buffer.read()),
                save=True,
            )
            buffer.close()
        Path(buffer.name).unlink(missing_ok=True)

    def test_group_realtime_and_shared_card_avatar(self):
        from chat.consumers import ChatConsumer
        UserPrivacySettings.objects.filter(user=self.bob).update(profile_photo_visibility='contacts')
        self.assertEqual(ChatConsumer.avatar_url(self.bob, self.alice.id), '')
        self.assertEqual(_client_for(self.bob).get('/api/qr-card/').json()['avatar'], '')
        Contact.objects.create(user=self.alice, contact=self.bob)
        self.assertTrue(ChatConsumer.avatar_url(self.bob, self.alice.id))

    def test_contacts_only_hides_avatar_from_non_contacts(self):
        UserPrivacySettings.objects.filter(user=self.bob).update(
            profile_photo_visibility='contacts',
        )
        _private_conversation(self.alice, self.bob)

        response = _client_for(self.alice).get('/api/conversations/')
        payload = next(
            item for item in response.json()['conversations']
            if item.get('peer_id') == self.bob.id
        )
        self.assertEqual(payload['avatar_url'], '')

        Contact.objects.create(user=self.bob, contact=self.alice)
        response = _client_for(self.alice).get('/api/conversations/')
        payload = next(
            item for item in response.json()['conversations']
            if item.get('peer_id') == self.bob.id
        )
        self.assertTrue(payload['avatar_url'])
