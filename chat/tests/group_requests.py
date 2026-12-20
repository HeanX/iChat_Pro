"""Obtain the same document-bound draft used by the sidebar."""
import uuid

from django.urls import reverse


def standalone_document(client):
    return client.get(reverse('group_create')).context['standalone_draft']


def begin_group(client):
    document = client.get('/').context['group_document']
    key = str(uuid.uuid4())
    headers = dict(HTTP_X_GROUP_DOCUMENT=document, HTTP_X_GROUP_DRAFT=key, HTTP_X_GROUP_SUBMIT=key)
    result = client.post('/api/groups/commands/', {'action':'begin'}, **headers)
    assert result.status_code == 200 and result.json()['state'] == 'pending', result.status_code
    return headers
