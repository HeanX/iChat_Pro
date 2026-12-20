"""
Management command to clean up expired file uploads and orphaned chunk
directories.

Run periodically (e.g. via cron) to reclaim disk space::

    python manage.py cleanup_expired_uploads
"""
import shutil
import time

from django.conf import settings
from django.core.management.base import BaseCommand
from django.db import transaction
from django.utils import timezone

from chat.models import EncryptedFile, EncryptedFileChunk


class Command(BaseCommand):
    help = (
        "Remove expired EncryptedFile records and their on-disk files, "
        "and delete orphaned chunk directories older than 24 hours."
    )

    def add_arguments(self, parser):
        parser.add_argument(
            '--dry-run',
            action='store_true',
            help='Show what would be deleted without actually deleting.',
        )
        parser.add_argument(
            '--older-than-hours',
            type=int,
            default=24,
            help='Delete orphaned chunk directories older than N hours (default: 24).',
        )

    def remove_upload_files(self, storage_path, upload_id):
        if storage_path:
            (settings.MEDIA_ROOT / storage_path).unlink(missing_ok=True)
        chunk_dir = settings.MEDIA_ROOT / 'uploads' / 'chunks' / upload_id
        if chunk_dir.exists():
            shutil.rmtree(chunk_dir)

    def handle(self, **options):
        dry_run = options['dry_run']
        older_than = options['older_than_hours']
        now = timezone.now()

        # ── 1. Expired EncryptedFile records ──────────────────────────
        expired_files = EncryptedFile.objects.filter(
            status__in=[EncryptedFile.Status.AVAILABLE, EncryptedFile.Status.UPLOADING],
            expires_at__lt=now,
        )

        expired_ids = list(expired_files.values_list('pk', flat=True))
        self.stdout.write(f'Found {len(expired_ids)} expired file candidate(s).')

        for file_id in expired_ids:
            with transaction.atomic():
                # Match the upload API's row lock and recheck expiry after
                # waiting for an in-flight merge or cancellation.
                ef = expired_files.select_for_update().filter(pk=file_id).first()
                if ef is None:
                    continue
                self.stdout.write(f'  - EncryptedFile #{ef.id} ({ef.message_kind}) '
                                  f'status={ef.status} expires={ef.expires_at}')
                if dry_run:
                    continue
                EncryptedFileChunk.objects.filter(file=ef).delete()
                ef.status = EncryptedFile.Status.DELETED
                ef.deleted_at = now
                ef.completion_notification_pending = False
                ef.save(update_fields=['status', 'deleted_at', 'completion_notification_pending'])
                transaction.on_commit(
                    lambda upload=ef: self.remove_upload_files(
                        upload.storage_path or upload.merged_storage_path, upload.upload_id,
                    ),
                    robust=True,
                )

        # ── 2. Orphaned chunk directories ─────────────────────────────
        chunks_root = settings.MEDIA_ROOT / 'uploads' / 'chunks'
        if chunks_root.exists():
            for entry in chunks_root.iterdir():
                if not entry.is_dir():
                    continue
                try:
                    mtime = entry.stat().st_mtime
                    age_seconds = time.time() - mtime
                    if age_seconds > older_than * 3600:
                        # A quiet directory can still belong to a recoverable upload.
                        if EncryptedFile.objects.filter(upload_id=entry.name,
                                                        status=EncryptedFile.Status.UPLOADING).exists():
                            continue
                        self.stdout.write(f'  - Orphan chunk dir: {entry.name} '
                                          f'(age: {age_seconds / 3600:.1f}h)')
                        if not dry_run:
                            shutil.rmtree(entry)
                            self.stdout.write(f'    Removed.')
                except OSError as exc:
                    self.stderr.write(f'  Error reading {entry}: {exc}')

        if dry_run:
            self.stdout.write(self.style.WARNING('Dry run — no files deleted.'))
        else:
            self.stdout.write(self.style.SUCCESS('Cleanup complete.'))
