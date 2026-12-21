"""URL-free avatar invalidations. Re-read permissions after each hint and reconnect."""
import asyncio
import logging
import secrets
import time
from concurrent.futures import ThreadPoolExecutor
from functools import partial
from threading import BoundedSemaphore

from asgiref.sync import async_to_sync
from channels.layers import get_channel_layer
from django.conf import settings
from django.core.cache import cache
from django.db import transaction
from django.db.models.signals import post_delete, post_save
from django.dispatch import receiver

from .models import Contact, UserPrivacySettings, shared_avatar_members

logger = logging.getLogger(__name__)


_EPOCH_TTL = 14 * 86400
_AUDIENCE_TTL = 14 * 86400
_AUDIENCE_LOCK_TTL = 2
_RETRIES = ThreadPoolExecutor(max_workers=2, thread_name_prefix='avatar-hint')
_RETRY_SLOTS = BoundedSemaphore(32)


def _key(viewer_id):
    return f'avatar:epoch:v1:{viewer_id}'


def _audience_key(subject_id):
    return f'avatar:audience:v1:{subject_id}'


def _audience_lock_key(subject_id):
    return f'avatar:audience-lock:v1:{subject_id}'


def remember_avatar_viewer(subject_id, viewer_id):
    """Retain a short-lived record of viewers who received an authorized image.

    The current relationship graph is insufficient for revocation. A viewer can
    lose a contact or group relationship after receiving an image, so privacy
    changes must also reach that former audience. This cache contains IDs only
    and expires independently of the image URL.
    """
    if not subject_id or not viewer_id:
        return False
    token = secrets.token_hex(16)
    lock_key = _audience_lock_key(subject_id)
    try:
        acquired = False
        for _ in range(20):
            if cache.add(lock_key, token, timeout=_AUDIENCE_LOCK_TTL):
                acquired = True
                break
            time.sleep(0.01)
        if not acquired:
            logger.warning('Avatar audience checkpoint lock unavailable')
            return False
        key = _audience_key(subject_id)
        audience = cache.get(key) or set()
        audience = set(audience)
        audience.add(int(viewer_id))
        stored = cache.set(key, audience, timeout=_AUDIENCE_TTL)
        if stored is False:
            logger.warning('Avatar audience checkpoint write rejected')
            return False
        return True
    except Exception:
        # Authorization remains fail-closed. A cache outage must not make an
        # image visible because the former audience could not be checkpointed.
        logger.exception('Avatar audience checkpoint failed')
        return False
    finally:
        try:
            if cache.get(lock_key) == token:
                cache.delete(lock_key)
        except Exception:
            logger.exception('Avatar audience checkpoint unlock failed')


def remembered_avatar_viewers(subject_id):
    try:
        return set(cache.get(_audience_key(subject_id)) or ())
    except Exception:
        logger.exception('Avatar audience checkpoint read failed')
        return set()


def avatar_epoch(viewer_id):
    """A missing key must never restore a previously acknowledged generation."""
    key = _key(viewer_id)
    try:
        value = cache.get(key)
        if value is None:
            # Racing tabs and an intervening invalidation must agree on the winner.
            cache.add(key, secrets.token_hex(16), timeout=_EPOCH_TTL)
            value = cache.get(key)
        return value if isinstance(value, str) and value else None
    except Exception:
        logger.exception('Avatar epoch read failed')
        return None


def avatar_checkpoints(viewer_id):
    return {
        'avatar_epoch': avatar_epoch(viewer_id),
        'group_image_epoch': avatar_epoch(f'group:{viewer_id}'),
    }


def _rotate(viewers, data):
    try:
        values = {_key(v): secrets.token_hex(16) for v in viewers}
        if data.get('invalidate_all_peer_avatars'):
            values.update({_key(f'group:{v}'): secrets.token_hex(16) for v in viewers})
        failed = cache.set_many(values, timeout=_EPOCH_TTL)
        return not failed
    except Exception:
        logger.exception('Avatar epoch write failed')
        return False


async def _deliver(viewers, data):
    layer = get_channel_layer()
    if not layer:
        return viewers
    pending = set(viewers)
    limit = asyncio.Semaphore(16)

    async def deliver(viewer):
        async with limit:
            await layer.group_send(f'user_{viewer}', {'type': 'profile.updated', 'data': data})
            pending.discard(viewer)

    # Bound the entire fan-out, including a stalled channel backend.
    try:
        await asyncio.wait_for(asyncio.gather(
            *(deliver(v) for v in viewers), return_exceptions=True,
        ), timeout=0.75)
    except asyncio.TimeoutError:
        pass
    return pending


def _attempt(viewers, data):
    try:
        return async_to_sync(_deliver)(viewers, data)
    except Exception:
        logger.exception('Avatar channel unavailable')
        return viewers


def _retry(viewers, data, pending, epoch_failed):
    try:
        for delay in (0.1, 0.4):
            time.sleep(delay)
            if epoch_failed:
                # Never replay an old epoch over a newer invalidation.
                epoch_failed = not _rotate(viewers, data)
            if pending:
                pending = _attempt(pending, data)
            if not pending and not epoch_failed:
                return
        logger.warning('Avatar invalidation incomplete: pending=%d epoch_failed=%s', len(pending), epoch_failed)
    finally:
        _RETRY_SLOTS.release()


def _send(viewers, data):
    viewers = set(viewers)
    if not viewers:
        return
    epoch_failed = not _rotate(viewers, data)
    pending = _attempt(viewers, data)
    if pending or epoch_failed:
        if not _RETRY_SLOTS.acquire(blocking=False):
            logger.warning('Avatar retry queue full')
            return
        try:
            _RETRIES.submit(_retry, viewers, data, pending, epoch_failed)
        except RuntimeError:
            _RETRY_SLOTS.release()
            logger.warning('Avatar retry worker unavailable')


def invalidate_viewers(user_ids):
    # Capture former members before deletion, including the departing viewer.
    transaction.on_commit(partial(_send, set(user_ids), {'invalidate_all_peer_avatars': True}), robust=True)


def invalidate_pair(user_id, peer_id):
    for viewer, subject in ((user_id, peer_id), (peer_id, user_id)):
        transaction.on_commit(partial(_send, [viewer], {
            'user_id': subject, 'invalidate_avatar': True,
        }), robust=True)


def notify_subject(user_id, revision=None):
    viewers = {user_id}
    viewers.update(Contact.objects.filter(user_id=user_id).values_list('contact_id', flat=True))
    viewers.update(Contact.objects.filter(contact_id=user_id).values_list('user_id', flat=True))
    contacts = viewers.copy()
    viewers.update(shared_avatar_members(user_id).values_list('user_id', flat=True))
    # Include viewers from the recent authorized audience even when the
    # relationship or privacy setting has already been removed.
    historical = remembered_avatar_viewers(user_id)
    viewers.update(historical)
    hint = {'user_id': user_id, 'invalidate_avatar': True}
    if revision is not None:
        visibility = UserPrivacySettings.objects.filter(user_id=user_id).values_list(
            'profile_photo_visibility', flat=True,
        ).first()
        allowed = viewers if visibility == 'everyone' else contacts | historical if visibility == 'contacts' else {user_id} | historical
        _send(allowed, {**hint, 'avatar_revision': revision})
        return
    _send(viewers, hint)


@receiver(post_delete, sender=Contact)
@receiver(post_save, sender=Contact)
def contact_changed(sender, instance, raw=False, **kwargs):
    if not raw:
        invalidate_pair(instance.user_id, instance.contact_id)


@receiver(post_delete, sender=UserPrivacySettings)
@receiver(post_save, sender=UserPrivacySettings)
def visibility_changed(sender, instance, raw=False, update_fields=None, **kwargs):
    if not raw and (update_fields is None or 'profile_photo_visibility' in update_fields):
        transaction.on_commit(partial(notify_subject, instance.user_id), robust=True)


@receiver(post_save, sender=settings.AUTH_USER_MODEL)
def user_disabled(sender, instance, raw=False, **kwargs):
    if not raw and not instance.is_active:
        transaction.on_commit(partial(notify_subject, instance.pk), robust=True)
