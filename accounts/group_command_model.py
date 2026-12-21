"""Receipts survive deletion of the owner until unpublished objects are reclaimed."""
from django.conf import settings
from django.db import models


class GroupCommand(models.Model):
    # One draft has exactly one command. A confirmed failure permits a fresh draft.
    id = models.UUIDField(primary_key=True, editable=False)
    owner = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, on_delete=models.SET_NULL)
    document_id = models.UUIDField()
    session_digest = models.CharField(max_length=64)
    state = models.CharField(max_length=16, default='pending')
    expires_at = models.DateTimeField(db_index=True)
    body_digest = models.CharField(max_length=64, blank=True)
    staged_name = models.CharField(max_length=255, blank=True)
    group_id = models.PositiveBigIntegerField(null=True)
