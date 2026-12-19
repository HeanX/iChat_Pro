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


class AdminAvatarInvalidationTests(TestCase):
    def setUp(self):
        from django.contrib import admin

        self.groups = admin.site.get_model_admin(Conversation)
        self.members = admin.site.get_model_admin(ConversationMember)
        self.users = [get_user_model().objects.create_user(username=f'person{i}') for i in range(4)]
        self.first, self.second = [Conversation.objects.create(type=Conversation.Type.GROUP) for _ in range(2)]
        self.member = ConversationMember.objects.create(conversation=self.first, user=self.users[0])
        ConversationMember.objects.create(conversation=self.first, user=self.users[1])
        self.other = ConversationMember.objects.create(conversation=self.second, user=self.users[2])

    def assert_notification(self, users, operation, *args):
        with patch('accounts.avatar_events._send') as send:
            with self.captureOnCommitCallbacks(execute=True):
                operation(None, *args)
                send.assert_not_called()
            send.assert_called_once_with({user.pk for user in users}, {'invalidate_all_peer_avatars': True})

    def test_change_conversation_and_user(self):
        self.member.conversation = self.second
        self.member.user = self.users[3]
        self.assert_notification(self.users, self.members.save_model, self.member, None, True)
        self.member.refresh_from_db()
        self.assertEqual((self.member.conversation, self.member.user), (self.second, self.users[3]))

    def test_member_status_and_group_changes(self):
        self.first.avatar = 'changed'
        self.assert_notification(self.users[:2], self.groups.save_model, self.first, None, True)
        self.first.status = Conversation.Status.DELETED
        self.assert_notification(self.users[:2], self.groups.save_model, self.first, None, True)
        self.member.status = ConversationMember.Status.REMOVED
        self.assert_notification(self.users[:2], self.members.save_model, self.member, None, True)

    def test_single_member_delete(self):
        self.assert_notification(self.users[:2], self.members.delete_model, self.member)
        self.assertEqual(self.first.members.count(), 1)

    def test_single_conversation_delete(self):
        self.assert_notification(self.users[:2], self.groups.delete_model, self.first)
        self.assertEqual(ConversationMember.objects.count(), 1)

    def test_bulk_member_delete(self):
        selected = ConversationMember.objects.filter(pk__in=[self.member.pk, self.other.pk])
        self.assert_notification(self.users[:3], self.members.delete_queryset, selected)
        self.assertEqual(ConversationMember.objects.get().user, self.users[1])

    def test_bulk_conversation_delete(self):
        self.assert_notification(self.users[:3], self.groups.delete_queryset, Conversation.objects.all())
        self.assertFalse(ConversationMember.objects.exists())

    def test_no_notification_on_rollback_or_unrelated_edit(self):
        from django.db import transaction

        with patch('accounts.avatar_events._send') as send:
            with self.captureOnCommitCallbacks(execute=True):
                self.first.name = 'Edited'
                self.groups.save_model(None, self.first, None, True)
                with transaction.atomic():
                    self.members.delete_model(None, self.member)
                    transaction.set_rollback(True)
            send.assert_not_called()
        self.assertEqual(self.first.members.count(), 2)
