from types import SimpleNamespace
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.test import TestCase

from accounts.models import Contact, UserPrivacySettings
from chat.consumers import ChatConsumer
from chat.models import Conversation, ConversationMember, GroupInvitation, GroupMessage, GroupMessageRecipient
from chat.views import _group_invitation_push_payload


class AvatarVisibilityTests(TestCase):
    def setUp(self):
        self.viewer, self.sender = [get_user_model().objects.create_user(username=name)
                                    for name in ('viewer', 'sender')]
        self.sender.profile.avatar = 'avatars/sender.png'
        self.sender.profile.save(update_fields=['avatar'])
        self.client.force_login(self.viewer)
        self.group = Conversation.objects.create(type=Conversation.Type.GROUP, name='Team')
        for user in (self.viewer, self.sender):
            ConversationMember.objects.create(conversation=self.group, user=user)
        self.copy = GroupMessageRecipient.objects.create(
            group_message=GroupMessage.objects.create(conversation=self.group, sender=self.sender),
            receiver=self.viewer, algorithm='legacy',
        )
        self.privacy = UserPrivacySettings.objects.filter(user=self.sender)

    def assert_visibility(self, visible):
        root = f'/api/groups/{self.group.pk}/'
        members = self.client.get(root + 'members/').json()['members']
        sender = next(m for m in members if m['user_id'] == self.sender.pk)
        history = self.client.get(root + 'messages/').json()['messages'][0]
        realtime = ChatConsumer.serialize_group_recipient(self.copy, viewer_id=self.viewer.pk)
        for url in (sender['avatar_url'], history['sender_avatar_url'], realtime['sender_avatar_url']):
            if visible:
                self.assertIn('avatars/sender.png', url)
            else:
                self.assertEqual(url, '')

    def test_live_and_historical_visibility(self):
        self.privacy.update(profile_photo_visibility='everyone')
        self.assert_visibility(True)
        self.privacy.update(profile_photo_visibility='nobody')
        self.assert_visibility(False)
        self.privacy.update(profile_photo_visibility='contacts')
        self.assert_visibility(False)
        first = Contact.objects.create(user=self.viewer, contact=self.sender)
        self.assert_visibility(True)
        second = Contact.objects.create(user=self.sender, contact=self.viewer)
        self.assert_visibility(True)
        first.delete()
        self.assert_visibility(True)
        second.delete()
        self.assert_visibility(False)

    def test_missing_settings_stay_closed_after_other_profile_reads(self):
        private = Conversation.objects.create(type=Conversation.Type.SINGLE)
        for user in (self.viewer, self.sender):
            ConversationMember.objects.create(conversation=private, user=user)
        Contact.objects.create(user=self.viewer, contact=self.sender)
        self.privacy.delete()
        for _ in range(2):
            rows = self.client.get('/api/conversations/').json()['conversations']
            self.assertEqual(next(r for r in rows if r['id'] == private.pk)['avatar_url'], '')
            results = self.client.get('/api/search/', {'q': 'sender'}).json()['results']
            for key in ('contacts', 'conversations'):
                self.assertEqual(results[key][0]['avatar_url'], '')
        self.assert_visibility(False)

    def test_leave_invalidates_both_viewers_after_commit(self):
        self.privacy.update(profile_photo_visibility='everyone')
        self.assert_visibility(True)
        with patch('accounts.avatar_events._send') as send:
            with self.captureOnCommitCallbacks(execute=True):
                response = self.client.post(f'/api/groups/{self.group.pk}/leave/')
                self.assertEqual(response.status_code, 200)
                send.assert_not_called()
            send.assert_any_call({self.viewer.pk, self.sender.pk}, {'invalidate_all_peer_avatars': True})
        self.assertEqual(ChatConsumer.avatar_url(self.sender, self.viewer.pk), '')

    def test_group_paths_and_pending_invitations(self):
        self.group.avatar = '/groups/image/1/../../media/avatars/sender.png/'
        self.group.save(update_fields=['avatar'])
        rows = self.client.get('/api/conversations/').json()['conversations']
        self.assertEqual(rows[0]['avatar_url'], '')
        ConversationMember.objects.filter(user=self.viewer).delete()
        invitation = GroupInvitation.objects.create(
            conversation=self.group, inviter=self.sender, invitee=self.viewer,
            status=GroupInvitation.Status.PENDING_INVITEE,
        )
        pending = self.client.get('/api/group-invitations/pending/').json()['invitations']
        self.assertEqual(pending[0]['group_avatar'], '')
        self.assertEqual(_group_invitation_push_payload(invitation)['group_avatar'], '')

    def test_admin_bulk_deactivation_notifies_even_when_list_filtered_by_active(self):
        from django.contrib import admin
        from chat.admin import CustomUserAdmin

        users = get_user_model()
        action = CustomUserAdmin(users, admin.site)
        selected = users.objects.filter(pk=self.sender.pk, is_active=True)
        with patch.object(action, 'message_user'), patch('accounts.avatar_events.notify_subject') as notify:
            with self.captureOnCommitCallbacks(execute=True):
                action.deactivate_users(SimpleNamespace(user=self.viewer), selected)
                notify.assert_not_called()
            notify.assert_called_once_with(self.sender.pk)
        self.sender.refresh_from_db()
        self.assertFalse(self.sender.is_active)
        self.assertEqual(ChatConsumer.avatar_url(self.sender, self.viewer.pk), '')
