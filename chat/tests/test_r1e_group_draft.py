import json

from django.contrib.auth.models import User
from django.test import TestCase

from chat.models import Conversation


class GroupDraftWriteBoundaryTests(TestCase):
    def setUp(self):
        self.user = User.objects.create_user(username='draft-owner', password='test1234')
        self.client.force_login(self.user)

    def test_malformed_selected_avatar_does_not_create_empty_group(self):
        from .group_requests import begin_group
        response = self.client.post(
            '/api/groups/',
            data=json.dumps({
                'name': 'Draft group', 'selection': 1,
                'avatar': 'data:image/png;base64,not-valid-base64',
                'initial_member_ids': [],
            }),
            content_type='application/json',
            **begin_group(self.client),
        )
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()['error'], 'decode_error')
        self.assertFalse(Conversation.objects.filter(name='Draft group').exists())
