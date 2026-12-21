from datetime import timedelta

from django.core.management.base import BaseCommand
from django.db.models import Q
from django.utils import timezone

from accounts.models import ProfileCommand
from accounts.profile_commands import cleanup


class Command(BaseCommand):
    help = 'Expire profile writes, compensate unpublished images and prune terminal receipts.'

    def handle(self, **options):
        now = timezone.now()
        ids = ProfileCommand.objects.filter(
            Q(user_id__isnull=True, state__in=['pending', 'processing']) |
            Q(expires_at__lte=now, state__in=['pending', 'processing']) |
            Q(expires_at__lt=now - timedelta(days=2)) |
            (~Q(staged_name='') & ~Q(state__in=['pending', 'processing']))
        ).values_list('id', flat=True)
        for key in ids.iterator():
            cleanup(key)
