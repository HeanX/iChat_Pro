"""Durable command journal. No raw tickets, session keys, or image payloads."""
import uuid

from django.conf import settings
from django.db import models


class ProfileCommand(models.Model):
    class State(models.TextChoices):
        PENDING = 'pending'
        PROCESSING = 'processing'
        COMMITTED = 'committed'
        FAILED = 'failed'
        CANCELLED = 'cancelled'
        EXPIRED = 'expired'

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    # A disappearing account must not erase the only reference to a staged object.
    user = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, on_delete=models.SET_NULL)
    session_digest = models.CharField(max_length=64)
    document_id = models.UUIDField()
    operation = models.CharField(max_length=16)
    base_profile = models.PositiveBigIntegerField()
    base_avatar = models.PositiveBigIntegerField()
    state = models.CharField(max_length=16, choices=State.choices, default=State.PENDING)
    body_digest = models.CharField(max_length=64, blank=True)
    expires_at = models.DateTimeField(db_index=True)
    staged_name = models.CharField(max_length=255, blank=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['user'], condition=models.Q(state__in=['pending', 'processing']),
                                    name='one_active_profile_command'),
        ]
