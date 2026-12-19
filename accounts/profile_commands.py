"""Session-scoped profile writes. Actor, session, profile and command always lock in that order."""
import hashlib
import json
import logging
import uuid
from datetime import timedelta

from django.contrib.auth import HASH_SESSION_KEY, get_user_model
from django.utils.crypto import constant_time_compare
from django.contrib.sessions.models import Session
from django.core import signing
from django.db import transaction
from django.http import JsonResponse
from django.utils import timezone

from chat.errors import PayloadError
from chat.services.messaging import check_locked_actor

from .e2ee_access import request_session
from .e2ee_vault import revocation_scope
from .models import ProfileCommand as Command, UserProfile

logger = logging.getLogger(__name__)


def audit(command, phase):
    # Correlate attempts without recording tickets, account IDs, or request data.
    ref = hashlib.sha256(command.pk.bytes).hexdigest()[:16]
    state = command.state
    transaction.on_commit(lambda: logger.info('profile.command %s %s %s', ref, phase, state))


def snapshot(request):
    # Form values and their signed base must come from the same database statement.
    if not hasattr(request, '_write_profile_snapshot'):
        request._write_profile_snapshot = UserProfile.objects.select_related('user').filter(
            user_id=request.user.pk,
        ).first()
    return request._write_profile_snapshot


State = Command.State
ACTIVE = (State.PENDING, State.PROCESSING)
OPERATIONS = ('profile', 'birthday', 'standalone', 'avatar', 'clear')
LIFETIME = timedelta(minutes=10)
DOCUMENT_SALT = 'accounts.profile.document.v2'
COMMAND_SALT = 'accounts.profile.command.v1'


class Rejected(Exception):
    def __init__(self, reason, status=409):
        self.reason = reason
        self.status = status

    def response(self):
        return JsonResponse({'error': self.reason}, status=self.status)


def scope(request):
    if not request.session.session_key:
        raise Rejected('session_required', 403)
    return revocation_scope(request.user.pk, request.session.session_key)['session_digest']


def document(request, profile, instance=None):
    """Issued with the authenticated page. Never obtain a fresh scope on a stale page."""
    return signing.dumps([request.user.pk, scope(request), instance or uuid.uuid4().hex,
                          profile.pk, profile.profile_revision, profile.avatar_revision], salt=DOCUMENT_SALT)


def unpack(token, salt, *, max_age=86400):
    try:
        return signing.loads(token, salt=salt, max_age=max_age)
    except (signing.BadSignature, TypeError, ValueError):
        raise Rejected('invalid_profile_scope', 403)


def lock_actor(request):
    try:
        session = request_session(request)
        check_locked_actor(request.user.pk, session)
        # Admin logout deletes the session directly without taking the actor lock.
        # Hold its row until commit and re-read authorization after any lock wait.
        live = Session.objects.select_for_update().filter(session_key=session.key).first()
        if live is None:
            raise Rejected('inactive_profile_session', 403)
        session.check_write(request.user.pk)
    except PayloadError:
        raise Rejected('inactive_profile_session', 403)
    profile = UserProfile.objects.select_related('user').select_for_update().filter(
        user_id=request.user.pk,
    ).first()
    if profile is None:
        raise Rejected('missing_profile')
    # Password reset can invalidate authentication without deleting the session row.
    expected = profile.user.get_session_auth_hash()
    if (not constant_time_compare(request.session.get(HASH_SESSION_KEY, ''), expected)
            or not constant_time_compare(live.get_decoded().get(HASH_SESSION_KEY, ''), expected)):
        raise Rejected('inactive_profile_session', 403)
    return profile


def expire(command):
    if command.state in ACTIVE and command.expires_at <= timezone.now():
        command.state = State.EXPIRED
        command.save(update_fields=['state'])
        audit(command, 'expiry')


def describe(command):
    return {'id': str(command.pk), 'state': command.state, 'operation': command.operation}


def locked_command(request, ticket, *, inspect_only=False):
    user_id, digest, instance, key = unpack(ticket, COMMAND_SALT)
    if user_id != request.user.pk or digest != scope(request):
        raise Rejected('profile_session_changed', 403)
    proof = request.headers.get('X-Profile-Document', '')
    # The document must be fresh at begin. Once issued, the command has its own
    # expiry and status window, even if the page expires a second later.
    owner, session, window, profile_id, base_profile, base_avatar = unpack(proof, DOCUMENT_SALT, max_age=None)
    if (user_id, digest, instance) != (owner, session, window):
        raise Rejected('profile_document_mismatch', 403)
    profile = lock_actor(request)
    if not inspect_only and profile.pk != profile_id:
        raise Rejected('stale_profile')
    command = Command.objects.select_for_update().filter(
        pk=key, user_id=user_id, session_digest=digest, document_id=instance,
    ).first()
    if not command:
        raise Rejected('unknown_profile_command', 404)
    if (base_profile, base_avatar) != (command.base_profile, command.base_avatar):
        raise Rejected('profile_document_mismatch', 403)
    return profile, command


def control(request):
    action = request.POST.get('action')
    if action in ('cancel', 'status'):
        with transaction.atomic():
            _, command = locked_command(request, request.POST.get('ticket', ''), inspect_only=True)
            expire(command)
            if action == 'cancel' and command.state in ACTIVE:
                command.state = State.CANCELLED
                command.save(update_fields=['state'])
            if command.staged_name and command.state not in ACTIVE:
                transaction.on_commit(lambda: cleanup(command.pk), robust=True)
            audit(command, action)
            return JsonResponse(describe(command))
    if action not in ('begin', 'pending', 'restore'):
        raise Rejected('invalid_action', 400)
    uid, digest, instance, profile_id, profile_version, avatar_version = unpack(
        request.POST.get('document', ''), DOCUMENT_SALT)
    if uid != request.user.pk or digest != scope(request):
        raise Rejected('profile_session_changed', 403)
    with transaction.atomic():
        profile = lock_actor(request)
        if profile.pk != profile_id:
            raise Rejected('stale_profile')
        active = Command.objects.select_for_update().filter(user_id=uid, state__in=ACTIVE).first()
        if active:
            expire(active)
        if action == 'pending':
            # Discovery grants neither a ticket nor the ability to adopt another document's work.
            return JsonResponse({'pending': bool(active and active.state in ACTIVE)})
        if active and active.state in ACTIVE:
            raise Rejected('profile_command_pending')
        if action == 'restore':
            # Reopen a suspended page only if its exact session and snapshot
            # are still current. This check never creates or rebinds a ticket.
            if (profile_version, avatar_version) != (profile.profile_revision, profile.avatar_revision):
                raise Rejected('stale_profile')
            return JsonResponse({'restored': True})
        operation = request.POST.get('operation')
        if operation not in OPERATIONS:
            raise Rejected('invalid_operation', 400)
        if (profile_version, avatar_version) != (profile.profile_revision, profile.avatar_revision):
            raise Rejected('stale_profile')
        command = Command.objects.create(
            user_id=uid, session_digest=digest, document_id=instance, operation=operation,
            base_profile=profile_version, base_avatar=avatar_version, expires_at=timezone.now() + LIFETIME,
        )
        audit(command, 'begin')
        ticket = signing.dumps([uid, digest, instance, command.pk.hex], salt=COMMAND_SALT)
        return JsonResponse({**describe(command), 'ticket': ticket}, status=201)


def check_base(profile, command):
    if (profile.profile_revision, profile.avatar_revision) != (command.base_profile, command.base_avatar):
        raise Rejected('stale_profile')
    if command.expires_at <= timezone.now():
        raise Rejected('profile_command_expired')


def claim(request, ticket, operations, payload):
    body = json.dumps(payload, sort_keys=True, separators=(',', ':')).encode()
    fingerprint = hashlib.sha256(body).hexdigest()
    with transaction.atomic():
        profile, command = locked_command(request, ticket)
        if command.operation not in operations:
            raise Rejected('wrong_profile_operation')
        if command.state != State.PENDING:
            if command.body_digest and command.body_digest != fingerprint:
                raise Rejected('profile_command_reused')
            expire(command)
            audit(command, 'replay')
            return JsonResponse(describe(command), status=200 if command.state == State.COMMITTED else 409)
        if command.expires_at <= timezone.now():
            expire(command)
            return JsonResponse(describe(command), status=409)
        if (profile.profile_revision, profile.avatar_revision) != (command.base_profile, command.base_avatar):
            command.state = State.FAILED
            command.save(update_fields=['state'])
            audit(command, 'conflict')
            return JsonResponse({'error': 'stale_profile'}, status=409)
        command.body_digest = fingerprint
        command.state = State.PROCESSING
        command.save(update_fields=['body_digest', 'state'])
        audit(command, 'claim')


def finalize(request, ticket, write):
    with transaction.atomic():
        profile, command = locked_command(request, ticket)
        if command.state != State.PROCESSING:
            raise Rejected('profile_command_inactive')
        check_base(profile, command)
        user = get_user_model().objects.get(pk=profile.user_id)
        result = write(user, profile, command)
        # Recheck while holding the actor lock, before any change becomes visible.
        lock_actor(request)
        if command.expires_at <= timezone.now():
            raise Rejected('profile_command_expired')
        command.state = State.COMMITTED
        command.staged_name = ''
        command.save(update_fields=['state', 'staged_name'])
        audit(command, 'commit')
        return result


def fail(ticket):
    # Only the worker that successfully claimed the command may report failure.
    uid, digest, instance, key = signing.loads(ticket, salt=COMMAND_SALT)
    Command.objects.filter(pk=key, session_digest=digest, document_id=instance,
                           state=State.PROCESSING).update(state=State.FAILED)
    command = Command.objects.filter(pk=key).first()
    if command:
        audit(command, 'failure')
    return key


def execute(request, operations, payload, write, prepare=None):
    ticket = request.headers.get('X-Profile-Command') or request.POST.get('_profile_command', '')
    replay = claim(request, ticket, operations, payload)
    if replay is not None:
        return replay
    try:
        if prepare:
            prepare(ticket)
        return finalize(request, ticket, write)
    except Exception:
        cleanup(fail(ticket))
        raise


def stage_image(request, ticket, image, extension):
    """Journal the immutable storage name before doing any external I/O."""
    with transaction.atomic():
        profile, command = locked_command(request, ticket)
        if command.operation != 'avatar' or command.state != State.PROCESSING:
            raise Rejected('profile_command_inactive')
        check_base(profile, command)
        command.staged_name = f'avatars/{uuid.uuid4().hex}.{extension}'
        command.save(update_fields=['staged_name'])
    with transaction.atomic():
        profile, command = locked_command(request, ticket)
        check_base(profile, command)
        if command.state != State.PROCESSING:
            raise Rejected('profile_command_inactive')
        storage = profile.avatar.storage
        actual = storage.save(command.staged_name, image)
        if actual != command.staged_name:
            storage.delete(actual)
            raise Rejected('avatar_storage_conflict')


def cleanup(command_id):
    with transaction.atomic():
        command = Command.objects.select_for_update().filter(pk=command_id).first()
        if not command:
            return
        if command.user_id is None and command.state in ACTIVE:
            command.state = State.CANCELLED
            command.save(update_fields=['state'])
            audit(command, 'owner_removed')
        expire(command)
        if command.state in ACTIVE:
            return
        if command.staged_name:
            if not UserProfile.objects.filter(avatar=command.staged_name).exists():
                UserProfile._meta.get_field('avatar').storage.delete(command.staged_name)
            command.staged_name = ''
            command.save(update_fields=['staged_name'])
        if command.expires_at < timezone.now() - timedelta(days=2):
            audit(command, 'prune')
            command.delete()
