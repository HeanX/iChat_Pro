from collections import deque
from datetime import UTC, datetime, timedelta
from urllib.parse import parse_qs

from asgiref.sync import async_to_sync, sync_to_async
from channels.db import database_sync_to_async
from channels.generic.websocket import AsyncJsonWebsocketConsumer
from django.db import OperationalError, transaction
from django.db.models import F, Q
from django.utils import timezone

from accounts.e2ee_access import (
    ACTIVE, BOOTSTRAP_EVENTS, V3_HEADER, SessionContext, access_error, session_access, unlocked_device_id,
)

from accounts.e2ee_vault import revocation_scope
from accounts.models import UserDevice, UserDeviceSession, UserPrivacySettings

from .errors import (
    PROTOCOL_VERSION,
    SUPPORTED_PROTOCOL_VERSIONS,
    UNSUPPORTED_PROTOCOL_CLOSE_CODE,
    get_error,
)
from .services import messaging
from .models import (
    Conversation,
    ConversationMember,
    EncryptedFile,
    EncryptedMessage,
    GroupMessage,
    GroupMessageRecipient,
    UserPresence,
    V3_MESSAGE_ALGORITHM,
)


# Historical name for the payload/protocol error; now defined on the errors
# module next to the registry it indexes.
ClientPayloadError = messaging.PayloadError


def _notify_other_readers(channel_layer, receiver_id, update, origin):
    # The originating socket already receives the request acknowledgement.
    if channel_layer:
        transaction.on_commit(lambda: async_to_sync(channel_layer.group_send)(
            f'user_{receiver_id}', dict(type='message.receipt.updated', data=update, origin=origin),
        ), robust=True)


def _first_read_deadline(receiver_id):
    seconds = UserPrivacySettings.objects.filter(user_id=receiver_id).values_list(
        'self_destruct_seconds', flat=True,
    ).first()
    return timezone.now() + timedelta(seconds=seconds) if seconds else None


class ChatConsumer(AsyncJsonWebsocketConsumer):
    protocol_version = '1.0'
    heartbeat_interval_seconds = 30
    unauthenticated_close_code = 4401

    async def connect(self):
        user = self.scope['user']
        if user.is_anonymous:
            await self.close(code=self.unauthenticated_close_code)
            return

        query = parse_qs(self.scope.get('query_string', b'').decode('ascii', errors='replace'))
        header_v3 = any(name.lower() == V3_HEADER.lower().encode() and value == b'v3'
                        for name, value in self.scope.get('headers', []))
        self.session_context = SessionContext(
            self.scope['session'].session_key, header_v3 or query.get('e2ee_cap') == ['v3'],
        )
        # Test liveness at the handshake even on legacy sockets.
        if not await self._authorize(sensitive=False, outbound=False, handshake=True):
            return
        self.user_group_name = self.user_group(user.pk)
        self._recent_upload_completions = deque(maxlen=256)

        # R-05 fix: track per-user live connections in the shared cache
        # (Redis across Daphne workers in production, LocMem in single-process
        # dev/tests) instead of the channel layer's non-standard group_channels.
        # Presence flips and broadcasts only on the FIRST connect / LAST
        # disconnect, so extra tabs no longer fake each other offline.
        connection_count = await self._bump_connection_count(user.pk, +1)
        if connection_count in (1, None):
            # T22: mark online and broadcast BEFORE adding self to the group
            # so the connecting client doesn't receive its own event.
            await self._set_presence_online(user.pk)
            await self.channel_layer.group_send(
                self.user_group_name,
                {
                    'type': 'presence.updated',
                    'data': {
                        'user_id': user.pk,
                        'is_online': True,
                        'status': 'online',
                    },
                },
            )

        await self.channel_layer.group_add(self.user_group_name, self.channel_name)
        await self.accept()
        from accounts.avatar_events import avatar_checkpoints
        await self.send_event(
            'connection.ready',
            data={
                **self.revocation_scope,
                'heartbeat_interval_seconds': self.heartbeat_interval_seconds,
                **await sync_to_async(avatar_checkpoints, thread_sensitive=False)(user.pk),
            },
        )

    async def disconnect(self, close_code):
        user = self.scope.get('user')
        user_group_name = getattr(self, 'user_group_name', None)

        try:
            if user_group_name:
                await self.channel_layer.group_discard(user_group_name, self.channel_name)
        finally:
            if user_group_name and user and not user.is_anonymous:
                remaining = await self._bump_connection_count(user.pk, -1)
                if remaining in (0, None):
                    await self._set_presence_offline(user.pk)
                    await self.channel_layer.group_send(
                        user_group_name or self.user_group(user.pk),
                        {
                            'type': 'presence.updated',
                            'data': {
                                'user_id': user.pk,
                                'is_online': False,
                                'status': 'offline',
                                'last_seen': timezone.now().isoformat(),
                            },
                        },
                    )

    @staticmethod
    def _connection_count_key(user_id):
        return f"ws:connections:{user_id}"

    @classmethod
    async def _bump_connection_count(cls, user_id, delta):
        """Atomically adjust the per-user live-connection counter (R-05 fix).

        Returns the counter value after the bump, or None when the cache is
        unavailable (callers then fall back to the legacy always-on/alway-
        offline presence behaviour).

        @sync_to_async is used (not database_sync_to_async) because the cache
        is not the ORM; thread_sensitive=False keeps it off the test main
        thread where the TestCase connection lives.
        """

        @sync_to_async(thread_sensitive=False)
        def bump():
            from django.core.cache import cache

            key = cls._connection_count_key(user_id)
            try:
                if delta > 0:
                    cache.add(key, 0, timeout=None)
                    try:
                        return cache.incr(key)
                    except ValueError:
                        return 1
                value = cache.decr(key)
                if value <= 0:
                    cache.delete(key)
                    return 0
                return value
            except ValueError:
                return 0 if delta < 0 else 1
            except Exception:
                return None

        return await bump()

    MAX_WS_MESSAGE_BYTES = 2 * 1024 * 1024

    async def receive(self, text_data=None, bytes_data=None, **kwargs):
        if (text_data and (len(text_data) > self.MAX_WS_MESSAGE_BYTES or len(text_data.encode('utf-8')) > self.MAX_WS_MESSAGE_BYTES)) or (
            bytes_data and len(bytes_data) > self.MAX_WS_MESSAGE_BYTES
        ):
            await self.send_error(request_id=None, code='invalid_payload', message='消息体积超出限制')
            return
        try:
            await super().receive(text_data=text_data, bytes_data=bytes_data, **kwargs)
        except ValueError:
            await self.send_error(request_id=None, code='invalid_payload', message='消息格式错误')

    async def receive_json(self, content, **kwargs):
        raw_event = content.get('event') if isinstance(content, dict) else None
        event = raw_event if isinstance(raw_event, str) else None
        request_id = content.get('request_id') if isinstance(content, dict) else None
        if not await self._authorize(event=event, outbound=False, request_id=request_id):
            return
        if not isinstance(content, dict) or (raw_event is not None and event is None):
            await self.send_error(request_id=request_id, code='invalid_payload', message='消息格式错误')
            return

        # T31: protocol version gate (ADR-P4-02). Requests SHOULD carry
        # protocol_version at the envelope top level; omitting it is accepted
        # as "1.0" during the legacy compat window. Unsupported versions get
        # the registered error and a documented close code.
        version = content.get('protocol_version', PROTOCOL_VERSION)
        if not isinstance(version, str) or version not in SUPPORTED_PROTOCOL_VERSIONS:
            await self.send_error(
                request_id=request_id,
                code='unsupported_protocol_version',
                message=f'不支持的协议版本: {version}',
            )
            await self.close(code=UNSUPPORTED_PROTOCOL_CLOSE_CODE)
            return

        if event == 'device.session.bind':
            access = await database_sync_to_async(session_access)(
                self.scope['user'].pk, self.session_context.key,
            )
            await self.send_event('device.session.bind', request_id=request_id, data={
                **self.revocation_scope,
                'binding_state': access.binding,
                'requires_vmk_unlock': bool(access.device_session and not access.device_session.is_vmk_unlocked),
            })
            return
        if event == 'connection.ping':
            from accounts.avatar_events import avatar_checkpoints
            await self.send_event('connection.pong', request_id=request_id, data={
                **await sync_to_async(avatar_checkpoints, thread_sensitive=False)(self.scope['user'].pk),
            })
            return

        try:
            if event == 'message.single.send':
                result = await self.send_private_message(
                    self.scope['user'].pk, content.get('data'), session=self.session_context,
                    channel_layer=self.channel_layer,
                )
                is_v3 = result.message.algorithm == V3_MESSAGE_ALGORITHM
                device_id = None
                if is_v3:
                    device_id = await database_sync_to_async(unlocked_device_id)(
                        self.scope['user'].pk, self.session_context.key,
                    )
                sender_message = await self.serialize_private_message_for_viewer(
                    result.message.pk, self.scope['user'].pk,
                    device_id=device_id,
                )
                # T32: accepted carries the created/replayed distinction so
                # the client can merge an ACK-lost retry with its pending item.
                sender_message['created'] = result.created
                await self.send_event('message.single.accepted', request_id=request_id, data=sender_message)
                return

            if event == 'message.group.send':
                result, accepted = await self.send_group_message(
                    self.scope['user'].pk, content.get('data'), session=self.session_context,
                    channel_layer=self.channel_layer,
                )
                accepted['created'] = result.created
                await self.send_event('message.group.accepted', request_id=request_id, data=accepted)
                return

            if event == 'message.receipt.update':
                data = content.get('data', {})
                if not isinstance(data, dict):
                    raise ClientPayloadError('invalid_payload', 'Message payload must be an object.')
                conv_type = data.get('conversation_type', 'single')
                if conv_type == 'single':
                    update = await self.update_private_message_status(
                        self.scope['user'].pk, data, self.session_context, self.channel_layer, self.channel_name,
                    )
                elif conv_type == 'group':
                    update = await self.update_group_message_status(
                        self.scope['user'].pk, data, self.session_context, self.channel_layer, self.channel_name,
                    )
                else:
                    raise ClientPayloadError('invalid_payload', 'conversation_type must be single or group')
                if update is not None:
                    await self.send_event('message.receipt.updated', request_id=request_id, data=update)
                return

            if event == 'message.recall':
                data = content.get('data')
                if not isinstance(data, dict):
                    raise ClientPayloadError('invalid_payload', 'Message payload must be an object.')
                kind = data.get('conversation_type', 'single')
                if kind not in ('single', 'group'):
                    raise ClientPayloadError('invalid_payload', 'conversation_type must be single or group')
                result = await database_sync_to_async(messaging.recall_message)(
                    self.scope['user'].pk, messaging.require_positive_integer(data, 'message_id'),
                    self.session_context, conversation_type=kind, channel_layer=self.channel_layer, origin=self.channel_name,
                )
                await self.send_event('message.recalled', request_id=request_id, data=result)
                return

            # T22: Typing indicators
            if event in ('typing.start', 'typing.stop'):
                data = content.get('data')
                if not isinstance(data, dict):
                    raise ClientPayloadError('invalid_payload', 'conversation_id 缺失')
                conversation_id = messaging.require_positive_integer(data, 'conversation_id')
                await self._verify_conversation_membership(self.scope['user'].pk, conversation_id)
                member_ids = await self._get_active_member_ids(conversation_id)
                typing_data = {
                    'conversation_id': conversation_id,
                    'user_id': self.scope['user'].pk,
                    'action': 'typing' if event == 'typing.start' else 'stop',
                }
                for uid in member_ids:
                    if uid != self.scope['user'].pk:
                        await self.channel_layer.group_send(
                            self.user_group(uid),
                            {'type': 'typing.indicator', 'data': typing_data},
                        )
                await self.send_event(f'{event}.ack', request_id=request_id, data={'status': 'ok'})
                return
        except ClientPayloadError as error:
            if error.code == 'device_revoked':
                await self._close_revoked()
                return
            await self.send_error(request_id=request_id, code=error.code, message=error.message)
            return
        except OperationalError as error:
            if 'database is locked' in str(error).lower():
                await self.send_error(
                    request_id=request_id,
                    code='storage_unavailable',
                    message='Database is busy. Please retry shortly.',
                )
                return
            raise

        await self.send_error(
            request_id=request_id,
            code='not_implemented',
            message='该实时通信事件尚未实现',
        )

    # ──── Channel-layer event handlers ────────────────────────────────────────────────────────────────

    async def message_single_new(self, event):
        await self._send_channel_event('message.single.new', event)

    async def message_receipt_updated(self, event):
        await self._send_channel_event('message.receipt.updated', event)

    async def message_group_new(self, event):
        await self._send_channel_event('message.group.new', event)

    async def group_members_changed(self, event):
        await self._send_channel_event('group.members.changed', event)

    async def group_invitation_new(self, event):
        await self._send_channel_event('group.invitation.new', event)

    async def key_verification_new(self, event):
        await self._send_channel_event('key.verification.new', event)

    async def message_recalled(self, event):
        await self._send_channel_event('message.recalled', event)

    async def typing_indicator(self, event):
        await self._send_channel_event('typing', event)

    async def presence_updated(self, event):
        await self._send_channel_event('presence.updated', event)

    async def profile_updated(self, event):
        await self._send_channel_event('profile.updated', event)

    async def message_deleted(self, event):
        await self._send_channel_event('message.deleted', event)

    async def file_upload_completed(self, event):
        name = 'file.upload.completed'
        if not await self._authorize(event=name):
            return
        file_id = event['data']['file_id']
        # Redis can enqueue the event before its reply is lost. In that case
        # a later HTTP retry can publish the same file_id again.
        if file_id not in self._recent_upload_completions:
            await self._send_event(name, data=event['data'])
            self._recent_upload_completions.append(file_id)

    # ──── Helpers ──────────────────────────────────────────────────────────────────────────────────────────────────────────

    async def send_error(self, *, request_id, code, message):
        if not await self._authorize(event='error', sensitive=False):
            return
        error = get_error(code)
        await self._send_event(
            'error',
            request_id=request_id,
            data={'code': code, 'message': message, 'retryable': error.retryable},
        )

    async def _authorize(self, *, event=None, sensitive=True, outbound=True, request_id=None, handshake=False, revocation=None):
        if getattr(self, '_session_closed', False):
            return False
        access = await database_sync_to_async(session_access)(
            self.scope['user'].pk, self.session_context.key,
        )
        code = access_error(
            access, self.session_context.v3, bootstrap=event in BOOTSTRAP_EVENTS,
            sensitive=sensitive, write=not outbound and event not in BOOTSTRAP_EVENTS and event is not None,
            websocket=True,
        )
        if code == 'device_revoked':
            await self._close_revoked(revocation)
        elif code == 'unsupported_protocol_version':
            self._session_closed = True
            if handshake:
                await self.accept()
            await self.close(code=UNSUPPORTED_PROTOCOL_CLOSE_CODE)
        elif code and not outbound:
            error = get_error(code)
            await self._send_event('error', request_id=request_id, data={
                'code': code, 'message': error.message, 'retryable': error.retryable,
            })
        if code is None:
            self.revocation_scope = revocation_scope(
                self.scope['user'].pk, self.session_context.key,
                access.device_session.device.device_id if access.device_session else None,
            )
            return access
        return None

    async def _close_revoked(self, revocation=None):
        if not getattr(self, '_session_closed', False):
            self._session_closed = True
            if hasattr(self, 'user_group_name'):
                scope = self.revocation_scope
                if revocation and all(revocation.get(key) == value for key, value in scope.items()):
                    scope = revocation
                elif scope['device_id']:
                    # A sensitive event may discover a revoked session before its
                    # queued notification reaches this socket.
                    revoked = await database_sync_to_async(UserDevice.objects.filter(
                        user_id=scope['user_id'], device_id=scope['device_id'], is_revoked=True,
                    ).exists)()
                    scope = {**scope, 'device_invalidated': revoked}
                await self._send_event('device.revoked', data=scope)
            await self.close(code=self.unauthenticated_close_code)

    async def device_revoked(self, event):
        if 'session_keys' in event and self.session_context.key not in event['session_keys']:
            return
        await self._authorize(sensitive=False, revocation=event.get('data'))

    async def vault_updated(self, event):
        await self._send_channel_event('vault.updated', event)

    async def device_updated(self, event):
        await self._send_channel_event('device.updated', event)

    async def pairing_updated(self, event):
        await self._send_channel_event('pairing.updated', event)

    async def _send_channel_event(self, name, event):
        access = await self._authorize(event=name)
        if not access:
            return
        if name in ('message.receipt.updated', 'message.recalled') and event.get('origin') and event['origin'] == self.channel_name:
            return
        if name == 'pairing.updated' and self.session_context.key not in event['session_keys']:
            return
        if 'mirror_sessions' in event and (
            access.binding != ACTIVE or self.session_context.key not in event['mirror_sessions']
        ):
            return
        if 'v3_message_id' not in event:
            await self._send_event(name, data=event['data'])
            return
        if not self.session_context.v3 or access.binding != ACTIVE:
            return
        device_id = access.device_session.device.device_id
        data = await self._project_v3_push(name, event['v3_message_id'], self.scope['user'].pk, device_id)
        if data is not None:
            await self.send_event(name, data=data)

    @classmethod
    async def broadcast_v3_message(cls, layer, message, user_ids):
        name = 'message.group.new' if isinstance(message, GroupMessage) else 'message.single.new'
        for user_id in user_ids:
            await layer.group_send(cls.user_group(user_id), {'type': name, 'v3_message_id': message.pk})

    @classmethod
    @database_sync_to_async
    def _project_v3_push(cls, name, message_id, viewer_id, device_id):
        if name == 'message.single.new':
            message = EncryptedMessage.objects.filter(pk=message_id, algorithm=V3_MESSAGE_ALGORITHM).first()
            if not message or viewer_id not in (message.sender_id, message.receiver_id):
                return None
            if viewer_id == message.sender_id and device_id == message.sender_device_id:
                return None
            if cls._is_active_push_member(viewer_id, message.conversation_id):
                return cls.serialize_private_message(message, viewer_id, device_id=device_id)
        elif name == 'message.group.new':
            recipient = GroupMessageRecipient.objects.select_related('group_message__sender__profile').filter(
                group_message_id=message_id, receiver_id=viewer_id, group_message__algorithm=V3_MESSAGE_ALGORITHM,
            ).first()
            if recipient is None:
                return None
            message = recipient.group_message
            if viewer_id == message.sender_id and device_id == message.sender_device_id:
                return None
            if cls._is_active_push_member(viewer_id, message.conversation_id):
                return cls.serialize_group_recipient(recipient, viewer_id=viewer_id, device_id=device_id)

    @staticmethod
    def _is_active_push_member(user_id, conversation_id):
        return ConversationMember.objects.filter(
            user_id=user_id, conversation_id=conversation_id, status=ConversationMember.Status.ACTIVE,
        ).exists()

    async def send_event(self, event, *, data, request_id=None):
        if await self._authorize(event=event):
            await self._send_event(event, data=data, request_id=request_id)

    async def _send_event(self, event, *, data, request_id=None):
        await self.send_json({
            'protocol_version': self.protocol_version,
            'event': event,
            'request_id': request_id,
            'sent_at': datetime.now(UTC).isoformat().replace('+00:00', 'Z'),
            'data': data,
        })

    @staticmethod
    def user_group(user_id):
        return f'user_{user_id}'

    @staticmethod
    async def broadcast_group_members_changed(channel_layer, group_id, change, actor_id,
                                              affected_user_id, membership_version):
        """Push group.members.changed to all active group members via their user groups."""
        member_ids = await database_sync_to_async(list)(
            ConversationMember.objects.filter(
                conversation_id=group_id,
                status=ConversationMember.Status.ACTIVE,
            ).values_list('user_id', flat=True)
        )
        for user_id in member_ids:
            await channel_layer.group_send(
                f'user_{user_id}',
                {
                    'type': 'group.members.changed',
                    'data': {
                        'group_id': group_id,
                        'change': change,
                        'actor_id': actor_id,
                        'affected_user_id': affected_user_id,
                        'membership_version': membership_version,
                    },
                },
            )

    # ──── T22: Presence helpers ────────────────────────────────────────────────────────────────────────────────

    @staticmethod
    async def broadcast_group_invitation(channel_layer, invitation_data, invitee_id):
        """Push group.invitation.new to the invitee's user channel."""
        await channel_layer.group_send(
            f'user_{invitee_id}',
            {
                'type': 'group.invitation.new',
                'data': invitation_data,
            },
        )

    @staticmethod
    async def broadcast_group_invitation_to_admins(channel_layer, group_id):
        """Push group.invitation.new to all admins/owner of the group."""
        admin_ids = await database_sync_to_async(list)(
            ConversationMember.objects.filter(
                conversation_id=group_id,
                status=ConversationMember.Status.ACTIVE,
                role__in=[ConversationMember.Role.OWNER, ConversationMember.Role.ADMIN],
            ).values_list('user_id', flat=True)
        )
        for user_id in admin_ids:
            await channel_layer.group_send(
                f'user_{user_id}',
                {
                    'type': 'group.invitation.new',
                    'data': {
                        'group_id': group_id,
                        'status': 'pending_admin',
                    },
                },
            )

    @database_sync_to_async
    def _set_presence_online(self, user_id):
        presence, _ = UserPresence.objects.get_or_create(user_id=user_id)
        presence.is_online = True
        presence.status = UserPresence.Status.ONLINE
        presence.save(update_fields=['is_online', 'status', 'updated_at'])

    @database_sync_to_async
    def _set_presence_offline(self, user_id):
        now = timezone.now()
        UserPresence.objects.filter(user_id=user_id).update(
            is_online=False,
            status=UserPresence.Status.OFFLINE,
            last_seen=now,
            updated_at=now,
        )

    @database_sync_to_async
    def _get_active_member_ids(self, conversation_id):
        return list(
            ConversationMember.objects.filter(
                conversation_id=conversation_id,
                status=ConversationMember.Status.ACTIVE,
            ).values_list('user_id', flat=True)
        )

    @database_sync_to_async
    def _verify_conversation_membership(self, user_id, conversation_id):
        from accounts.models import BlockedUser

        member = (
            ConversationMember.objects.filter(
                conversation_id=conversation_id,
                user_id=user_id,
                status=ConversationMember.Status.ACTIVE,
                conversation__status=Conversation.Status.ACTIVE,
            )
            .select_related('conversation')
            .first()
        )
        if member is None:
            raise ClientPayloadError('conversation_forbidden', 'Not a member of this conversation.')
        if member.conversation.type == Conversation.Type.SINGLE:
            peer_ids = list(
                ConversationMember.objects.filter(
                    conversation_id=conversation_id,
                    status=ConversationMember.Status.ACTIVE,
                )
                .exclude(user_id=user_id)
                .values_list('user_id', flat=True)
            )
            if peer_ids and BlockedUser.objects.filter(
                Q(blocker_id=user_id, blocked_id__in=peer_ids)
                | Q(blocked_id=user_id, blocker_id__in=peer_ids)
            ).exists():
                raise ClientPayloadError('conversation_forbidden', 'This conversation is blocked.')

    # ──── Private message send (service delegation) ───────────────────────────────────────

    @classmethod
    def mirror_private_message(cls, layer, message, session):
        # V2 has a separate encrypted sender copy. Never send the recipient
        # envelope or echo a second message to the originating session.
        if not session or not session.v3 or not message.sender_copy_ciphertext:
            return
        targets = list(UserDeviceSession.objects.filter(
            device__user_id=message.sender_id, device__is_revoked=False, is_vmk_unlocked=True,
        ).exclude(session_key=session.key).values_list('session_key', flat=True))
        if targets:
            data = cls.serialize_private_message_by_id(message.pk, viewer_id=message.sender_id)
            async_to_sync(layer.group_send)(cls.user_group(message.sender_id), {
                'type': 'message.single.new', 'data': data, 'mirror_sessions': targets,
            })

    @classmethod
    def push_committed_message(cls, layer, message, *, session=None):
        single = isinstance(message, EncryptedMessage)
        if message.algorithm == V3_MESSAGE_ALGORITHM:
            user_ids = (message.sender_id, message.receiver_id) if single else list(
                message.recipients.values_list('receiver_id', flat=True),
            )
            async_to_sync(cls.broadcast_v3_message)(layer, message, user_ids)
        elif single:
            data = cls.serialize_private_message_by_id(message.pk, viewer_id=message.receiver_id)
            async_to_sync(layer.group_send)(cls.user_group(message.receiver_id), {
                'type': 'message.single.new', 'data': data,
            })
            cls.mirror_private_message(layer, message, session)
        else:
            for data in cls._build_recipients_payload(message, conversation=None):
                async_to_sync(layer.group_send)(cls.user_group(data['receiver_id']), {
                    'type': 'message.group.new', 'data': data,
                })

    @classmethod
    @database_sync_to_async
    def send_private_message(cls, sender_id, data, *, session, channel_layer):
        return messaging.send_private_message(
            sender_id, data, session=session,
            on_created=lambda message: cls.push_committed_message(channel_layer, message, session=session),
        )

    # ──── Private message receipt updates ──────────────────────────────────────────────────────────

    @classmethod
    @database_sync_to_async
    def update_private_message_status(cls, receiver_id, data, session, channel_layer, origin=None):
        if not isinstance(data, dict):
            raise ClientPayloadError('invalid_payload', 'Message payload must be an object.')
        conversation_type = data.get('conversation_type')
        if conversation_type != 'single':
            raise ClientPayloadError('invalid_payload', 'conversation_type 必须为 single')
        status = data.get('status')
        if status not in {EncryptedMessage.Status.DELIVERED, EncryptedMessage.Status.READ}:
            raise ClientPayloadError('invalid_payload', 'status 必须为 delivered 或 read')
        message_only = data.get('message_only', False)
        if not isinstance(message_only, bool):
            raise ClientPayloadError('invalid_payload', 'message_only 必须为布尔值')
        message_id = messaging.require_positive_integer(data, 'message_id')
        with transaction.atomic():
            conversation_id = EncryptedMessage.objects.filter(pk=message_id, receiver_id=receiver_id).values_list(
                'conversation_id', flat=True,
            ).first()
            if conversation_id is None:
                raise ClientPayloadError('message_not_found', 'Private message not found.')
            _, member = messaging.lock_message_mutation(conversation_id, receiver_id, session)
            try:
                message = EncryptedMessage.objects.select_for_update().get(
                    pk=message_id, conversation_id=conversation_id, receiver_id=receiver_id,
                )
            except EncryptedMessage.DoesNotExist as error:
                raise ClientPayloadError('message_not_found', '私聊消息不存在或无权更新') from error
            if message.status == EncryptedMessage.Status.RECALLED:
                return None

            status_order = {
                EncryptedMessage.Status.SENT: 0,
                EncryptedMessage.Status.DELIVERED: 1,
                EncryptedMessage.Status.READ: 2,
            }
            status_changed = status_order.get(message.status, -1) < status_order[status]
            if status_changed:
                message.status = status
                fields = ['status', 'updated_at']
                if status == 'read' and message.sender_id != receiver_id:
                    message.read_expires_at = _first_read_deadline(receiver_id)
                    fields.append('read_expires_at')
                message.save(update_fields=fields)
            if status == EncryptedMessage.Status.READ and not message_only:
                if (
                    member.unread_count != 0
                    or not member.last_read_message_id
                    or member.last_read_message_id < message.pk
                ):
                    member.unread_count = 0
                    member.last_read_message_id = message.pk
                    member.save(update_fields=['unread_count', 'last_read_message_id'])
            update = {
                'conversation_type': 'single',
                'message_id': message.pk,
                'conversation_id': message.conversation_id,
                'sender_id': message.sender_id,
                'receiver_id': message.receiver_id,
                'user_id': receiver_id,
                'status': message.status,
            }
            messaging.publish_message_event(
                'message.receipt.updated', update, (update['sender_id'],), channel_layer=channel_layer,
            )
            if message.read_expires_at:
                # Send the personal deadline only to this account's devices.
                update = dict(update, read_expires_at=message.read_expires_at.isoformat())
                _notify_other_readers(channel_layer, receiver_id, update, origin)
        return update

    # ──── T21: Group message receipt updates ──────────────────────────────────────────────────

    @classmethod
    @database_sync_to_async
    def update_group_message_status(cls, receiver_id, data, session, channel_layer, origin=None):
        if not isinstance(data, dict):
            raise ClientPayloadError('invalid_payload', '消息数据格式错误')
        status = data.get('status')
        if status not in {GroupMessageRecipient.Status.DELIVERED,
                          GroupMessageRecipient.Status.READ}:
            raise ClientPayloadError('invalid_payload', 'status 必须为 delivered 或 read')
        message_only = data.get('message_only', False)
        if not isinstance(message_only, bool):
            raise ClientPayloadError('invalid_payload', 'message_only 必须为布尔值')
        message_id = messaging.require_positive_integer(data, 'message_id')
        with transaction.atomic():
            conversation_id = GroupMessageRecipient.objects.filter(
                group_message_id=message_id, receiver_id=receiver_id,
            ).values_list('group_message__conversation_id', flat=True).first()
            if conversation_id is None:
                raise ClientPayloadError('message_not_found', 'Group message not found.')
            _, member = messaging.lock_message_mutation(conversation_id, receiver_id, session)
            try:
                recipient = GroupMessageRecipient.objects.select_for_update().get(
                    group_message_id=message_id,
                    group_message__conversation_id=conversation_id,
                    receiver_id=receiver_id,
                )
            except GroupMessageRecipient.DoesNotExist as error:
                raise ClientPayloadError('message_not_found', '群聊消息不存在或无权更新') from error
            if recipient.status == GroupMessageRecipient.Status.RECALLED:
                return None

            status_order = {
                GroupMessageRecipient.Status.SENT: 0,
                GroupMessageRecipient.Status.DELIVERED: 1,
                GroupMessageRecipient.Status.READ: 2,
            }
            status_changed = status_order.get(recipient.status, -1) < status_order[status]
            if status_changed:
                recipient.status = status
                fields = ['status']
                if status == 'read' and recipient.group_message.sender_id != receiver_id:
                    recipient.read_expires_at = _first_read_deadline(receiver_id)
                    fields.append('read_expires_at')
                recipient.save(update_fields=fields)

            if status == GroupMessageRecipient.Status.READ and not message_only:
                if (
                    member.unread_count != 0
                    or not member.last_read_message_id
                    or member.last_read_message_id < message_id
                ):
                    member.unread_count = 0
                    member.last_read_message_id = message_id
                    member.save(update_fields=['unread_count', 'last_read_message_id'])

            update = {
                'conversation_type': 'group',
                'message_id': recipient.group_message_id,
                'conversation_id': recipient.group_message.conversation_id,
                'sender_id': recipient.group_message.sender_id,
                'receiver_id': receiver_id,
                'user_id': receiver_id,
                'status': recipient.status,
            }
            messaging.publish_message_event(
                'message.receipt.updated', update, (update['sender_id'],), channel_layer=channel_layer,
            )
            if recipient.read_expires_at:
                # Send the personal deadline only to this account's devices.
                update = dict(update, read_expires_at=recipient.read_expires_at.isoformat())
                _notify_other_readers(channel_layer, receiver_id, update, origin)
        return update

    # ──── Validation helpers (delegating to the service) ──────────────────────────────────

    @classmethod
    def validate_private_message(cls, data):
        return messaging.validate_private_message(data)

    @classmethod
    def validate_group_message(cls, data):
        return messaging.validate_group_message(data)

    # ──── Serialization ────────────────────────────────────────────────────────────────────────────────────────────

    @staticmethod
    def serialize_private_message(message, viewer_id=None, *, device_id=None):
        use_sender_copy = (
            viewer_id is not None
            and int(viewer_id) == message.sender_id
            and message.sender_copy_ciphertext
            and message.sender_copy_nonce
            and message.sender_copy_auth_tag
        )
        result = {
            'client_message_id': message.client_message_id,
            'message_id': message.pk,
            'conversation_id': message.conversation_id,
            'sender_id': message.sender_id,
            'receiver_id': message.receiver_id,
            'message_type': message.message_type,
            'ciphertext': message.sender_copy_ciphertext if use_sender_copy else message.ciphertext,
            'nonce': message.sender_copy_nonce if use_sender_copy else message.nonce,
            'auth_tag': message.sender_copy_auth_tag if use_sender_copy else message.auth_tag,
            'algorithm': message.algorithm,
            'sender_key_version': message.sender_key_version,
            'receiver_key_version': message.receiver_key_version,
            'sender_ephemeral_public_key': (
                message.sender_copy_ephemeral_public_key
                if use_sender_copy
                else message.sender_ephemeral_public_key
            ),
            'reply_to_message_id': message.reply_to_message_id,
            'status': message.status,
            'recalled_at': message.recalled_at.isoformat() if message.recalled_at else None,
            'created_at': message.created_at.isoformat(),
            'file_id': message.file_id_id,
        }
        if message.algorithm == V3_MESSAGE_ALGORITHM:
            result.update(messaging.v3_message_envelope(message, viewer_id, device_id))
        # Attach file sub-object for file messages
        if message.file_id_id:
            file_holder_id = viewer_id if viewer_id is not None else message.receiver_id
            file_data = ChatConsumer._build_file_payload(message.file_id_id, file_holder_id, device_id=device_id)
            if file_data:
                result['file'] = file_data
        return result

    @staticmethod
    def serialize_private_message_by_id(message_id, viewer_id=None, *, device_id=None):
        message = EncryptedMessage.objects.get(pk=message_id)
        return ChatConsumer.serialize_private_message(message, viewer_id=viewer_id, device_id=device_id)

    @classmethod
    @database_sync_to_async
    def serialize_private_message_for_viewer(cls, message_id, viewer_id=None, *, device_id=None):
        return cls.serialize_private_message_by_id(message_id, viewer_id=viewer_id, device_id=device_id)

    # ──── Group message send (service delegation) ─────────────────────────────────────────

    @classmethod
    @database_sync_to_async
    def send_group_message(cls, sender_id, data, *, session, channel_layer):
        result = messaging.send_group_message(
            sender_id, data, session=session,
            on_created=lambda message: cls.push_committed_message(channel_layer, message),
        )
        accepted = cls._build_group_accepted(result.message)
        if result.message.algorithm == V3_MESSAGE_ALGORITHM:
            accepted.update(cls.serialize_group_recipient(
                result.message.recipients.get(receiver_id=sender_id), viewer_id=sender_id,
                device_id=unlocked_device_id(sender_id, session.key),
            ))
        return result, accepted

    @classmethod
    def _build_group_accepted(cls, group_message):
        membership_version = None
        first = group_message.recipients.order_by("receiver_id").first()
        if first is not None:
            membership_version = first.membership_version
        return {
            "client_message_id": group_message.client_message_id,
            "message_id": group_message.pk,
            "group_id": group_message.conversation_id,
            "membership_version": membership_version or 0,
            "status": "sent",
            "created_at": group_message.created_at.isoformat(),
        }

    @classmethod
    def _build_recipients_payload(cls, group_message, conversation):
        recipients = GroupMessageRecipient.objects.filter(
            group_message=group_message,
        ).select_related('group_message__sender__profile')
        return [
            cls.serialize_group_recipient(r, viewer_id=r.receiver_id)
            for r in recipients
        ]

    @staticmethod
    def serialize_group_recipient(recipient, membership_version=None, viewer_id=None, *, device_id=None):
        mv = membership_version if membership_version is not None else (recipient.membership_version or 0)
        sender_name = ChatConsumer.display_name(recipient.group_message.sender)
        group_msg = recipient.group_message

        result = {
            'message_id': group_msg.id,
            'group_id': group_msg.conversation_id,
            'membership_version': mv or 0,
            'sender_id': group_msg.sender_id,
            'sender_username': group_msg.sender.username,
            'sender_name': sender_name,
            'sender_initials': ChatConsumer.initials(sender_name),
            'sender_avatar_color': ChatConsumer.avatar_color(sender_name),
            'sender_avatar_url': ChatConsumer.avatar_url(group_msg.sender, viewer_id or recipient.receiver_id),
            'receiver_id': recipient.receiver_id,
            'message_type': group_msg.message_type,
            **messaging.group_recipient_envelope(recipient, viewer_id, device_id),
            'reply_to_message_id': group_msg.reply_to_message_id,
            'status': recipient.status,
            'recalled_at': group_msg.recalled_at.isoformat() if group_msg.recalled_at else None,
            'created_at': group_msg.created_at.isoformat(),
            'file_id': group_msg.body_file_id if group_msg.algorithm == V3_MESSAGE_ALGORITHM else group_msg.file_id_id,
        }
        if viewer_id is not None and int(viewer_id) == group_msg.sender_id:
            result["client_message_id"] = group_msg.client_message_id
        # Attach file sub-object for file messages
        if group_msg.file_id_id:
            file_data = ChatConsumer._build_file_payload(group_msg.file_id_id, recipient.receiver_id, device_id=device_id)
            if file_data:
                result['file'] = file_data
        return result

    @staticmethod
    def _build_file_payload(file_id, holder_id, *, device_id=None):
        """Build the ``file`` sub-object for a serialized message.

        Called inside ``database_sync_to_async`` so ORM access is safe.
        Returns None if the file or its key cannot be found.
        """
        try:
            ef = EncryptedFile.objects.get(pk=file_id)
        except EncryptedFile.DoesNotExist:
            return None
        file_obj = {
            'file_id': ef.id,
            'conversation_id': ef.conversation_id,
            'message_kind': ef.message_kind,
            'chunk_count': ef.chunk_count,
            'total_size_bytes': ef.total_size_bytes,
            'algorithm': ef.algorithm,
            'encrypted_metadata': ef.encrypted_metadata,
            'metadata_nonce': ef.metadata_nonce,
            'metadata_auth_tag': ef.metadata_auth_tag,
            'ciphertext_sha256': ef.ciphertext_sha256,
            'file_metadata_digest': messaging.file_metadata_digest(ef),
        }
        key = messaging.file_key_envelope(ef, holder_id, device_id)
        if key:
            file_obj['file_key'] = key
        return file_obj

    @staticmethod
    def avatar_url(user, viewer_id):
        from accounts.models import authorized_avatar_url

        return authorized_avatar_url(viewer_id, user)

    @staticmethod
    def display_name(user):
        try:
            nickname = user.profile.nickname
        except Exception:
            nickname = ''
        return nickname or user.get_full_name() or user.username

    @staticmethod
    def initials(name):
        parts = name.strip().split()
        if len(parts) >= 2:
            return (parts[0][0] + parts[-1][0]).upper()
        return (name.strip()[:2] or '?').upper()

    @staticmethod
    def avatar_color(name):
        colors = [
            '#5c6bc0', '#26a69a', '#42a5f5', '#ffa726', '#ef5350',
            '#ab47bc', '#66bb6a', '#ec407a', '#8d6e63', '#78909c',
        ]
        checksum = sum(ord(char) for char in name)
        return colors[checksum % len(colors)]
