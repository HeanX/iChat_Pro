from datetime import timedelta

from django.core.management.base import BaseCommand
from django.db.models import Q
from django.utils import timezone

from accounts.models import GroupCommand
from chat.group_commands import ACTIVE, cleanup


class Command(BaseCommand):
    help = 'Expire group drafts, compensate unpublished images and prune terminal receipts.'

    def handle(self, **options):
        now = timezone.now()
        ids = GroupCommand.objects.exclude(state='retired').filter(
            Q(owner_id__isnull=True, state__in=ACTIVE) |
            Q(expires_at__lte=now, state__in=ACTIVE) |
            Q(expires_at__lt=now - timedelta(days=2)) |
            (~Q(staged_name='') & ~Q(state__in=ACTIVE))
        ).values_list('id', flat=True)
        for key in ids.iterator():
            cleanup(key)
