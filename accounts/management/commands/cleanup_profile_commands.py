from django.core.management.base import BaseCommand
from django.utils import timezone

from accounts.models import ProfileCommand
from accounts.profile_commands import cleanup


class Command(BaseCommand):
    help = 'Expire profile writes, compensate unpublished images and prune terminal receipts.'

    def handle(self, **options):
        ids = ProfileCommand.objects.filter(expires_at__lte=timezone.now()).values_list('id', flat=True)
        for key in ids.iterator():
            cleanup(key)
