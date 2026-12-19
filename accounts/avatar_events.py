"""URL-free avatar invalidations. Re-read permissions after each hint and reconnect."""
import logging
from functools import partial

from asgiref.sync import async_to_sync
from channels.layers import get_channel_layer
from django.conf import settings
from django.db import transaction
from django.db.models.signals import post_delete, post_save
from django.dispatch import receiver

from .models import Contact, UserPrivacySettings, shared_avatar_members

logger = logging.getLogger(__name__)


def _send(viewers, data):
    layer = get_channel_layer()
    if not layer:
        return
    send = async_to_sync(layer.group_send)
    for viewer in viewers:
        try:
            send(f'user_{viewer}', {'type': 'profile.updated', 'data': data})
        except Exception:
            logger.exception('Avatar invalidation delivery failed')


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
    hint = {'user_id': user_id, 'invalidate_avatar': True}
    if revision is not None:
        visibility = UserPrivacySettings.objects.filter(user_id=user_id).values_list(
            'profile_photo_visibility', flat=True,
        ).first()
        allowed = viewers if visibility == 'everyone' else contacts if visibility == 'contacts' else {user_id}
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
