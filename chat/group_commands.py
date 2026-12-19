"""Create-only group commands. No target-group update or profile command is accepted."""
import hashlib
import json
import uuid
from datetime import timedelta

from django.contrib.auth import get_user_model
from django.core import signing
from django.core.files.storage import default_storage
from django.db import transaction
from django.http import JsonResponse
from django.urls import reverse
from django.utils import timezone

from accounts.e2ee_access import request_session
from accounts.models import GroupCommand, ProfileCommand
from accounts.profile_commands import Rejected, lock_actor, scope, unpack
from .models import Conversation, ConversationMember
from .services.messaging import check_locked_actor

SALT = 'chat.group-creation.v1'
State = ProfileCommand.State
ACTIVE = (State.PENDING, State.PROCESSING)
TTL = timedelta(minutes=30)


def document(request, kind='sidebar'):
    return signing.dumps([request.user.pk, scope(request), uuid.uuid4().hex, kind], salt=SALT)


class Draft:
    def __init__(self, request, standalone=False):
        self.request = request
        self.standalone = standalone
        self.proof = (request.POST.get('_group_document') if standalone
                      else request.headers.get('X-Group-Document'))
        if not self.proof:
            raise Rejected('group_document_required', 403)
        uid, self.digest, window, kind = unpack(self.proof, SALT, max_age=2 * 86400)
        if uid != request.user.pk or scope(request) != self.digest or kind != (
                'standalone' if standalone else 'sidebar'):
            raise Rejected('group_session_changed', 403)
        self.window = uuid.UUID(window)
        try:
            self.key = self.window if standalone else uuid.UUID(request.headers.get('X-Group-Draft', ''))
        except ValueError:
            raise Rejected('invalid_group_draft', 400)
        if not standalone and self.key.version != 4:
            raise Rejected('invalid_group_draft', 400)

    def locked(self, members=(), *, begin=False):
        # All actors are locked in primary-key order before the live session.
        request = self.request
        check_locked_actor(request.user.pk, request_session(request), affected_user_ids=members)
        lock_actor(request)
        row = GroupCommand.objects.select_for_update().filter(pk=self.key).first()
        if row is None:
            if not begin:
                raise Rejected('unknown_group_command', 404)
            unpack(self.proof, SALT, max_age=1800 if self.standalone else 86400)
            row = GroupCommand.objects.create(
                id=self.key, owner_id=request.user.pk, document_id=self.window,
                session_digest=self.digest, expires_at=timezone.now() + TTL,
            )
        if (row.owner_id, row.document_id, row.session_digest) != (
                request.user.pk, self.window, self.digest):
            raise Rejected('group_draft_mismatch', 403)
        expire(row)
        return row

    @transaction.atomic
    def control(self, action):
        if action not in ('begin', 'status', 'cancel'):
            raise Rejected('invalid_group_action', 400)
        row = self.locked(begin=action == 'begin')
        if action == 'cancel' and row.state in ACTIVE:
            row.state = State.CANCELLED
            row.save(update_fields=['state'])
        if row.state not in ACTIVE and row.staged_name:
            transaction.on_commit(lambda: cleanup(row.pk), robust=True)
        return describe(row)

    @transaction.atomic
    def claim(self, fingerprint, members):
        row = self.locked(members, begin=self.standalone)
        if row.body_digest and row.body_digest != fingerprint:
            raise Rejected('group_command_reused')
        if row.state != State.PENDING:
            return describe(row, status=200 if row.state == State.COMMITTED else 409)
        row.body_digest = fingerprint
        row.state = State.PROCESSING
        row.save(update_fields=['body_digest', 'state'])

    def processing(self, members=()):
        row = self.locked(members)
        if row.state != State.PROCESSING:
            raise Rejected('group_command_inactive')
        return row

    def stage(self, image):
        from accounts.views import _decode_avatar

        content, extension = _decode_avatar(image)
        with transaction.atomic():
            row = self.processing()
            row.staged_name = f'group_avatars/group_{uuid.uuid4().hex}.{extension}'
            row.save(update_fields=['staged_name'])
        # Commit the cleanup journal before external I/O. No group points here yet.
        with transaction.atomic():
            row = self.processing()
            actual = default_storage.save(row.staged_name, content)
            if actual != row.staged_name:
                default_storage.delete(actual)
                raise Rejected('group_avatar_unavailable', 503)

    @transaction.atomic
    def publish(self, name, members, has_image):
        from .views import group_invitation_denial

        row = self.processing(members)
        if bool(row.staged_name) != has_image:
            raise Rejected('group_avatar_mismatch')
        if has_image and not default_storage.exists(row.staged_name):
            raise Rejected('group_avatar_unavailable', 503)
        owner = self.request.user
        group = Conversation.objects.create(type=Conversation.Type.GROUP, name=name,
                                            created_by=owner)
        if has_image:
            # The proxy deliberately denies direct reads of group_avatars.
            filename = row.staged_name.split('/')[-1]
            token = signing.Signer(salt='group-image').sign(f'{group.pk}:{filename}')
            group.avatar = reverse('group_image', args=[group.pk, token])
            group.save(update_fields=['avatar'])
        ConversationMember.objects.create(conversation=group, user=owner, role=ConversationMember.Role.OWNER)
        targets = get_user_model().objects.filter(pk__in=members, is_active=True)
        ConversationMember.objects.bulk_create([
            ConversationMember(conversation=group, user=user, role=ConversationMember.Role.MEMBER)
            for user in targets if not group_invitation_denial(owner, user)
        ])
        lock_actor(self.request)
        if row.expires_at <= timezone.now():
            raise Rejected('group_command_expired')
        row.state = State.COMMITTED
        row.group_id = group.pk
        row.staged_name = ''
        row.save(update_fields=['state', 'group_id', 'staged_name'])
        return describe(row, status=201)

    def submit(self, data):
        allowed = {'name', 'description'} if self.standalone else {'name', 'avatar', 'initial_member_ids', 'selection'}
        if not isinstance(data, dict) or data.keys() - allowed:
            raise Rejected('invalid_group_fields', 400)
        name = data.get('name')
        members = data.get('initial_member_ids', [])
        image = data.get('avatar', '')
        if not isinstance(name, str) or not name.strip() or len(name.strip()) > 100 or '\0' in name:
            raise Rejected('invalid_group_name', 400)
        if not isinstance(members, list) or any(type(i) is not int or not 0 < i < 2**63 for i in members):
            raise Rejected('invalid_group_members', 400)
        if not isinstance(image, str):
            raise Rejected('invalid_group_image', 400)
        if not self.standalone:
            if self.request.headers.get('X-Group-Submit') != str(self.key):
                raise Rejected('invalid_group_command', 409)
            if type(data.get('selection')) is not int or data['selection'] < 0:
                raise Rejected('invalid_group_selection', 400)
        fingerprint = hashlib.sha256(json.dumps(data, sort_keys=True).encode()).hexdigest()
        ids = set(members) - {self.request.user.pk}
        replay = self.claim(fingerprint, ids)
        if replay is not None:
            return replay
        try:
            if image:
                try:
                    self.stage(image)
                except (OSError, ValueError, signing.BadSignature):
                    raise Rejected('group_avatar_unavailable', 503)
            return self.publish(name.strip(), ids, bool(image))
        except Exception:
            GroupCommand.objects.filter(pk=self.key, state=State.PROCESSING).update(state=State.FAILED)
            cleanup(self.key)
            raise


def describe(row, status=200):
    result = {'command': str(row.pk), 'state': row.state}
    if row.state == State.COMMITTED:
        group = Conversation.objects.filter(pk=row.group_id, type=Conversation.Type.GROUP,
                                             status=Conversation.Status.ACTIVE).first()
        active = ConversationMember.objects.filter(conversation_id=row.group_id,
                                                    status=ConversationMember.Status.ACTIVE)
        if not group or not active.filter(user_id=row.owner_id).exists():
            raise Rejected('group_result_unavailable', 403)
        from .views import _avatar_color, _initials
        result.update(avatar_url=group.avatar if group.avatar.startswith('/groups/image/') else '',
                      initials=_initials(group.name), avatar_color=_avatar_color(group.name),
                      membership_version=group.membership_version, is_secure=True,
                      id=group.pk, name=group.name, type=group.type,
                      created_at=group.created_at.isoformat(), member_count=active.count())
    return JsonResponse(result, status=status)


def expire(row):
    if row.state in ACTIVE and (row.owner_id is None or row.expires_at <= timezone.now()):
        row.state = State.EXPIRED
        row.save(update_fields=['state'])


@transaction.atomic
def cleanup(key):
    row = GroupCommand.objects.select_for_update().filter(pk=key).first()
    if not row:
        return
    expire(row)
    if row.state in ACTIVE:
        return
    if row.staged_name and row.state != State.COMMITTED:
        default_storage.delete(row.staged_name)
        row.staged_name = ''
        row.save(update_fields=['staged_name'])
    if row.expires_at < timezone.now() - timedelta(days=2):
        # Burn the command ID. Dropping the primary key would allow a newer
        # document to register a previously committed command as a fresh draft.
        row.owner_id = row.group_id = None
        row.session_digest = row.body_digest = ''
        row.document_id = uuid.UUID(int=0)
        row.state = 'retired'
        row.save(update_fields=['owner', 'group_id', 'session_digest', 'body_digest', 'document_id', 'state'])
