import base64
import binascii
import hashlib
import io
import json
import re

from PIL import Image, UnidentifiedImageError
from asgiref.sync import async_to_sync
from channels.layers import get_channel_layer
from cryptography.exceptions import UnsupportedAlgorithm
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.serialization import load_der_public_key
from django.contrib import messages
from django.contrib.auth import authenticate, get_user_model, login, logout
from django.contrib.auth.decorators import login_required
from django.contrib.auth.forms import AuthenticationForm
from django.contrib.auth.models import User
from django.contrib.auth.password_validation import validate_password
from django.core.exceptions import ValidationError
from django.db import IntegrityError, OperationalError, models, transaction
from django.core.files.base import ContentFile
from django.http import Http404, JsonResponse
from django.shortcuts import get_object_or_404, redirect, render
from django.urls import reverse
from django.utils import timezone
from django.utils.http import url_has_allowed_host_and_scheme
from django.views.decorators.cache import never_cache
from django.views.decorators.http import require_GET, require_POST, require_http_methods

from chat.errors import PayloadError
from chat.models import Conversation, ConversationMember as ChatMember
from chat.services.messaging import check_locked_actor

from .e2ee_access import REVOKED, error_response, logout_scope, request_session, session_access
from .e2ee_vault import end_device_session, revocation_scope
from .email_auth import INVALID_CODE, REGISTRATION, consume_email_code
from . import profile_commands as writes
from .forms import ProfileForm, RegistrationForm
from .login_step import begin_login_step
from .models import (
    Contact,
    FriendRequest,
    KeyVerificationRequest,
    KeyTrust,
    UserChatFolderSettings,
    UserGeneralSettings,
    UserPrivacySettings, authorized_avatar_url, is_avatar_peer, may_see_avatar,
    UserProfile,
    UserPublicKey,
    UserKeyVault,
)


MAX_PUBLIC_KEY_BYTES = 512
MAX_AVATAR_UPLOAD_BYTES = 5 * 1024 * 1024
MAX_AVATAR_PIXELS = 4096 * 4096


def _json_body(request):
    try:
        return json.loads(request.body or '{}')
    except json.JSONDecodeError:
        return None


def _serialize_key(public_key):
    return {
        'user_id': public_key.user_id,
        'identity_public_key': public_key.identity_public_key,
        'key_fingerprint': public_key.key_fingerprint,
        'algorithm': public_key.algorithm,
        'key_version': public_key.key_version,
        'is_active': public_key.is_active,
        'created_at': public_key.created_at.isoformat(),
    }


def _active_key(user_id):
    return UserPublicKey.objects.filter(
        user_id=user_id,
        is_active=True,
    ).first()


def _ensure_single_conversation(user, peer):
    """Create or reuse the active one-to-one conversation for two contacts."""
    my_conversation_ids = ChatMember.objects.filter(
        user=user,
        status=ChatMember.Status.ACTIVE,
        conversation__type=Conversation.Type.SINGLE,
        conversation__status=Conversation.Status.ACTIVE,
    ).values_list('conversation_id', flat=True)

    existing = (
        ChatMember.objects
        .filter(
            user=peer,
            status=ChatMember.Status.ACTIVE,
            conversation_id__in=my_conversation_ids,
        )
        .select_related('conversation')
        .first()
    )
    if existing:
        return existing.conversation, False

    conversation = Conversation.objects.create(
        type=Conversation.Type.SINGLE,
        created_by=user,
    )
    ChatMember.objects.bulk_create([
        ChatMember(
            conversation=conversation,
            user=user,
            role=ChatMember.Role.MEMBER,
        ),
        ChatMember(
            conversation=conversation,
            user=peer,
            role=ChatMember.Role.MEMBER,
        ),
    ])
    return conversation, True


_REGISTER_ERROR_MAP = {
    'This password is too common.': '该密码过于常见，请更换更复杂的密码。',
    'This password is entirely numeric.': '密码不能全为数字，需同时包含字母和数字。',
    'Password must be at least 8 characters long.': '密码至少需要 8 位字符。',
    'Password must contain at least one letter.': '密码必须包含至少一个字母。',
    'Password must contain at least one digit.': '密码必须包含至少一个数字。',
    'Password cannot be too similar to your username.': '密码不能与用户名过于相似。',
    'The two password fields didn’t match.': '两次输入的密码不一致。',
    "The two password fields didn't match.": '两次输入的密码不一致。',
    'Username must be at least 3 characters long.': '用户名至少需要 3 个字符。',
    'Username may only contain letters, digits, and @/./+/-/_ characters.': '用户名只能包含字母、数字以及 @/./+/-/_ 字符。',
    'A user with that username already exists.': '该用户名已被使用，请换一个。',
    'A user with that email address already exists.': '该邮箱已注册账号，请直接登录或更换邮箱。',
    'Email address is required.': '请输入邮箱地址。',
    'Please enter a valid email address.': '请输入有效的邮箱地址。',
    'This field is required.': '请填写必填项。',
}


def _localize_register_error(message):
    text = str(message).strip()
    if text in _REGISTER_ERROR_MAP:
        return _REGISTER_ERROR_MAP[text]
    if text.startswith('This password is too short.'):
        return '密码至少需要 8 位字符。'
    if text.startswith('The password is too similar to'):
        return '密码不能与用户名或邮箱过于相似。'
    return text


def _wants_json(request):
    return (
        request.headers.get('X-Requested-With') == 'XMLHttpRequest'
        or 'application/json' in request.headers.get('Accept', '')
    )


def _serialize_register_errors(form):
    field_errors = {}
    flat = []
    seen = set()
    preferred_order = ('username', 'email', 'code', 'password1', 'password2', '__all__')
    ordered_fields = [f for f in preferred_order if f in form.errors] + [
        f for f in form.errors if f not in preferred_order
    ]
    for field in ordered_fields:
        localized_list = []
        for raw in form.errors[field]:
            msg = _localize_register_error(raw)
            localized_list.append(msg)
            if msg not in seen:
                seen.add(msg)
                flat.append(msg)
        field_errors[field] = localized_list
    return field_errors, flat


@never_cache
@require_POST
def check_registration_password_view(request):
    """Validate candidate registration password against Django's password validators."""
    if request.content_type and 'application/json' in request.content_type:
        data = _json_body(request)
        if not isinstance(data, dict):
            return JsonResponse({'valid': False, 'errors': ['请求格式错误。']}, status=400)
        password = data.get('password', '')
        username = data.get('username', '')
        email = data.get('email', '')
    else:
        password = request.POST.get('password', '')
        username = request.POST.get('username', '')
        email = request.POST.get('email', '')

    if not isinstance(password, str) or not isinstance(username, str) or not isinstance(email, str):
        return JsonResponse({'valid': False, 'errors': ['请求参数类型错误。']}, status=400)
    if len(password) > 1024:
        return JsonResponse({'valid': False, 'errors': ['密码长度超出限制。']}, status=400)

    username = username.strip()[:150]
    email = email.strip()[:254]
    errors = []

    if len(password) < 8:
        errors.append('密码至少需要 8 位字符。')
    if not re.search(r'[A-Za-z]', password):
        errors.append('密码必须包含至少一个字母。')
    if not re.search(r'\d', password):
        errors.append('密码必须包含至少一个数字。')
    if username and username.lower() in password.lower():
        errors.append('密码不能与用户名过于相似。')

    if not errors:
        candidate_user = User(username=username, email=email)
        try:
            validate_password(password, user=candidate_user)
        except ValidationError as exc:
            for msg in exc.messages:
                localized = _localize_register_error(msg)
                if localized not in errors:
                    errors.append(localized)

    return JsonResponse({'valid': len(errors) == 0, 'errors': errors})


@never_cache
def register_view(request):
    if request.user.is_authenticated:
        if _wants_json(request):
            return JsonResponse({'ok': True, 'redirect_url': reverse('index')})
        return redirect('index')

    if request.method == 'POST':
        form = RegistrationForm(request.POST)
        if form.is_valid():
            email = form.cleaned_data['email']
            user = None
            try:
                with transaction.atomic():
                    if consume_email_code(email, REGISTRATION, form.cleaned_data['code']):
                        user = form.save()
                        UserProfile.objects.filter(user=user).update(verified_email=email)
                    else:
                        form.add_error('code', INVALID_CODE)
            except IntegrityError:
                user = None
                form.add_error(None, '账号信息已被占用，请检查后重试。')
            if user is not None:
                login(request, user)
                request.session.pop('sync_login', None)
                messages.success(
                    request,
                    'Registration successful! Welcome to iChat Pro.',
                )
                if _wants_json(request):
                    return JsonResponse({'ok': True, 'redirect_url': reverse('index')})
                return redirect('index')
        if _wants_json(request):
            field_errors, flat_errors = _serialize_register_errors(form)
            return JsonResponse(
                {'ok': False, 'errors': flat_errors, 'field_errors': field_errors},
                status=400,
            )
    else:
        form = RegistrationForm()

    return render(request, 'pages/register.html', {'form': form})


def _safe_next_url(next_url, fallback='index'):
    """Return next_url if it is a safe same-site path, otherwise fallback."""
    if next_url and url_has_allowed_host_and_scheme(next_url, allowed_hosts=None):
        return next_url
    return fallback


@never_cache
def login_view(request):
    next_url = request.POST.get('next') or request.GET.get('next') or ''
    password_only = (request.POST.get('mode') or request.GET.get('mode')) == 'password'
    if request.user.is_authenticated:
        return redirect(_safe_next_url(next_url) if password_only else 'index')

    if request.method == 'POST':
        post_data = request.POST.copy()
        username = post_data.get('username', '').strip()
        password = request.POST.get('password', '')
        target = (
            User.objects.filter(username=username).first()
            or User.objects.filter(email__iexact=username).first()
        )
        if target is not None:
            post_data['username'] = target.get_username()

        form = AuthenticationForm(request, data=post_data)

        if form.is_valid():
            user = authenticate(
                request, username=post_data.get('username', ''), password=password,
            )

            if user is not None:
                step_response = begin_login_step(request, user, _safe_next_url(next_url))
                if step_response is not None:
                    return step_response
                login(request, user)
                request.session.pop('sync_login', None)
                messages.success(
                    request,
                    f'Welcome back, {user.get_short_name() or username}!',
                )
                return redirect(_safe_next_url(next_url))

            # credentials were valid format but authenticate returned None
            if target is not None and not target.is_active:
                messages.error(
                    request,
                    '该账号已被禁用，请联系管理员。',
                )
            else:
                # Use a generic message to prevent account enumeration
                messages.error(
                    request,
                    '用户名或密码错误，请重试。',
                )
        else:
            # Distinguish between missing fields and bad credentials
            if username and password:
                if target is not None and not target.is_active:
                    messages.error(
                        request,
                        '该账号已被禁用，请联系管理员。',
                    )
                else:
                    # Use a generic message to prevent account enumeration
                    messages.error(
                        request,
                        '用户名或密码错误，请重试。',
                    )
            else:
                for field, errors in form.errors.items():
                    for error in errors:
                        messages.error(request, error)
    else:
        form = AuthenticationForm()

    return render(request, 'pages/login.html', {
        'form': form,
        'next_url': next_url,
        'password_only': password_only,
    })


@never_cache
def logout_view(request):
    scope = logout_scope(request)
    if scope is not None:
        expected_user, expected_digest = scope
        session_key = request.session.session_key
        if (not request.user.is_authenticated or expected_user != str(request.user.pk) or not session_key
                or expected_digest != revocation_scope(request.user.pk, session_key)['session_digest']):
            return JsonResponse({'error': 'session_mismatch'}, status=409)
    if request.user.is_authenticated:
        with transaction.atomic():
            user_id = request.user.pk
            get_user_model().objects.select_for_update().get(pk=user_id)
            session_key = request.session.session_key
            if scope is None and session_access(user_id, session_key).binding == REVOKED:
                request.session.flush()
                return error_response('device_revoked')
            mode = request.POST.get('mode') or request.GET.get('mode', 'normal')
            end_device_session(user_id, session_key, normal_logout=mode != 'switch')
            if scope is None:
                logout(request)
            else:
                request.session.delete(session_key)
    else:
        logout(request)
    next_url = _safe_next_url(request.GET.get('next') or '', fallback='login')
    if scope is not None:
        return JsonResponse({'redirect_url': redirect(next_url).url})
    return redirect(next_url)


# ── Contact & Friend-request views ──────────────────────────────────


def _sidebar_conversations_context(request):
    user = request.user
    status_filter = models.Q(
        user=user,
        status=ChatMember.Status.ACTIVE,
        conversation__status=Conversation.Status.ACTIVE,
        archived_at__isnull=True,
        hidden_at__isnull=True,
    )
    memberships = (
        ChatMember.objects
        .filter(status_filter)
        .select_related('conversation', 'conversation__created_by')
        .order_by('-is_pinned', '-conversation__last_message_at', '-conversation__updated_at')
    )
    
    conversations = []
    for membership in memberships:
        conversation = membership.conversation
        is_muted = (
            membership.muted_until is not None
            and membership.muted_until > timezone.now()
        )
        
        last_message_preview = ''
        last_msg_at = conversation.last_message_at
        if last_msg_at:
            last_message_preview = 'Encrypted message'
        
        if conversation.type == Conversation.Type.SINGLE:
            peer_member = (
                ChatMember.objects
                .filter(conversation=conversation, status=ChatMember.Status.ACTIVE)
                .exclude(user=user)
                .select_related('user__profile')
                .first()
            )
            if not peer_member:
                name = 'Unknown User'
                initials = '??'
                avatar_color = '#5c6bc0'
                avatar_url = ''
                peer_id = None
                is_secure = False
            else:
                peer = peer_member.user
                from chat.views import _display_name, _initials, _avatar_color, _avatar_url
                name = _display_name(peer)
                initials = _initials(name)
                avatar_color = _avatar_color(name)
                avatar_url = _avatar_url(request, peer)
                is_secure = peer.public_keys.filter(is_active=True).exists()
                peer_id = peer.id
            
            conversations.append({
                'id': conversation.id,
                'type': 'single',
                'name': name,
                'initials': initials,
                'avatar_color': avatar_color,
                'avatar_url': avatar_url,
                'peer_id': peer_id,
                'is_secure': is_secure,
                'unread': membership.unread_count,
                'is_pinned': membership.is_pinned,
                'is_muted': is_muted,
                'last_message_preview': last_message_preview,
                'last_message_at': last_msg_at,
            })
        else:
            name = conversation.name or f'Group #{conversation.id}'
            from chat.views import _initials, _avatar_color
            initials = _initials(name)
            avatar_color = _avatar_color(name)
            if not last_message_preview:
                last_message_preview = 'Open group chat'
            
            conversations.append({
                'id': conversation.id,
                'type': 'group',
                'name': name,
                'initials': initials,
                'avatar_color': avatar_color,
                'avatar_url': '',
                'is_secure': True,
                'unread': membership.unread_count,
                'is_pinned': membership.is_pinned,
                'is_muted': is_muted,
                'last_message_preview': last_message_preview,
                'last_message_at': last_msg_at,
            })
            
    return {
        'sidebar_conversations': conversations,
    }


@login_required(login_url='login')
@never_cache
def contact_list_view(request):
    """Show the user's contacts and pending incoming friend requests."""

    contacts = Contact.objects.filter(
        models.Q(user=request.user) | models.Q(contact=request.user),
    ).select_related('user__profile', 'contact__profile')

    incoming = FriendRequest.objects.filter(
        receiver=request.user,
        status=FriendRequest.Status.PENDING,
    ).select_related('sender__profile')

    outgoing = FriendRequest.objects.filter(
        sender=request.user,
        status=FriendRequest.Status.PENDING,
    ).select_related('receiver__profile')

    context = {
        'open_settings': False,
        'open_contacts': True,
        'contacts': contacts,
        'incoming_requests': incoming,
        'outgoing_requests': outgoing,
    }
    return render(request, 'pages/chat.html', context)


def _avatar_url(request, user):
    url = authorized_avatar_url(request.user.pk, user)
    return request.build_absolute_uri(url) if url else ''


@login_required(login_url='login')
@never_cache
def search_users(request):
    """Search for users by username, nickname, or user ID (JSON endpoint)."""
    query = request.GET.get('q', '').strip()
    results = []

    if query:
        current_user = request.user

        # Match by exact user ID
        id_matches = User.objects.none()
        if query.isdigit():
            id_matches = User.objects.filter(id=int(query))

        # Match by username or nickname
        name_matches = User.objects.filter(
            models.Q(username__icontains=query)
            | models.Q(profile__nickname__icontains=query),
        )

        # Combine, exclude self, deduplicate, limit
        users = (
            (id_matches | name_matches)
            .exclude(id=current_user.id)
            .distinct()
            .select_related('profile')
        )[:20]

        for user in users:
            # Resolve nickname (UserProfile may not exist yet)
            try:
                nickname = user.profile.nickname or ''
            except UserProfile.DoesNotExist:
                nickname = ''

            is_contact = Contact.objects.filter(
                (models.Q(user=current_user) & models.Q(contact=user))
                | (models.Q(user=user) & models.Q(contact=current_user)),
            ).exists()

            has_pending_out = FriendRequest.objects.filter(
                sender=current_user,
                receiver=user,
                status=FriendRequest.Status.PENDING,
            ).exists()

            has_pending_in = FriendRequest.objects.filter(
                sender=user,
                receiver=current_user,
                status=FriendRequest.Status.PENDING,
            ).exists()

            try:
                user_type = user.profile.user_type
            except UserProfile.DoesNotExist:
                user_type = 'user'

            results.append({
                'id': user.id,
                'username': user.username,
                'nickname': nickname,
                'user_type': user_type,
                'is_contact': is_contact,
                'has_pending_out': has_pending_out,
                'has_pending_in': has_pending_in,
                'avatar_url': _avatar_url(request, user),
            })

    return JsonResponse({'results': results})


@login_required(login_url='login')
@require_http_methods(['POST'])
def friend_request_send(request):
    """Send a friend request to another user (by username or user ID)."""
    username = request.POST.get('username', '').strip()
    user_id = request.POST.get('user_id', '').strip()

    if not username and not user_id:
        messages.error(request, 'Please provide a username or user ID.')
        return redirect('contacts')

    if user_id and user_id.isdigit():
        receiver = get_object_or_404(User, id=int(user_id))
    else:
        receiver = get_object_or_404(User, username=username)

    if receiver == request.user:
        messages.error(request, 'You cannot add yourself as a contact.')
        return redirect('contacts')

    already_contacts = Contact.objects.filter(
        (models.Q(user=request.user) & models.Q(contact=receiver))
        | (models.Q(user=receiver) & models.Q(contact=request.user)),
    ).exists()

    if already_contacts:
        messages.info(request, f'{username} is already in your contacts.')
        return redirect('contacts')

    existing = FriendRequest.objects.filter(
        (
            models.Q(sender=request.user, receiver=receiver)
            | models.Q(sender=receiver, receiver=request.user)
        ),
        status=FriendRequest.Status.PENDING,
    ).first()

    if existing:
        if existing.sender == request.user:
            messages.info(request, 'You already sent a request to this user.')
        else:
            messages.info(
                request,
                f'{username} has already sent you a request. '
                'Accept it instead.',
            )
        return redirect('contacts')

    FriendRequest.objects.create(sender=request.user, receiver=receiver)
    messages.success(request, f'Friend request sent to {username}.')
    return redirect('contacts')


@login_required(login_url='login')
@require_http_methods(['POST'])
def friend_request_accept(request, request_id):
    """Accept an incoming friend request and create a Contact."""
    friend_request = get_object_or_404(
        FriendRequest,
        id=request_id,
        receiver=request.user,
        status=FriendRequest.Status.PENDING,
    )

    with transaction.atomic():
        friend_request.status = FriendRequest.Status.ACCEPTED
        friend_request.save()

        Contact.objects.get_or_create(
            user=friend_request.sender,
            contact=friend_request.receiver,
        )
        _ensure_single_conversation(
            friend_request.sender,
            friend_request.receiver,
        )

    messages.success(
        request,
        f'You are now contacts with {friend_request.sender.username}. '
        'A private conversation is ready.',
    )
    return redirect('contacts')


@login_required(login_url='login')
@require_http_methods(['POST'])
def friend_request_reject(request, request_id):
    """Reject an incoming friend request."""
    friend_request = get_object_or_404(
        FriendRequest,
        id=request_id,
        receiver=request.user,
        status=FriendRequest.Status.PENDING,
    )

    friend_request.status = FriendRequest.Status.REJECTED
    friend_request.save()

    messages.info(
        request,
        f'Friend request from {friend_request.sender.username} rejected.',
    )
    return redirect('contacts')


@login_required(login_url='login')
@require_http_methods(['POST'])
def friend_request_cancel(request, user_id):
    """Cancel an outgoing friend request to the given user. JSON API for T17."""
    friend_request = get_object_or_404(
        FriendRequest,
        sender=request.user,
        receiver_id=user_id,
        status=FriendRequest.Status.PENDING,
    )
    friend_request.status = FriendRequest.Status.REJECTED
    friend_request.save()
    return JsonResponse({'status': 'ok'})


@login_required(login_url='login')
@require_http_methods(['POST'])
def friend_request_accept_by_user(request, user_id):
    """Accept an incoming friend request from the given user. JSON API for T17."""
    friend_request = get_object_or_404(
        FriendRequest,
        sender_id=user_id,
        receiver=request.user,
        status=FriendRequest.Status.PENDING,
    )

    with transaction.atomic():
        friend_request.status = FriendRequest.Status.ACCEPTED
        friend_request.save()
        Contact.objects.get_or_create(
            user=friend_request.sender,
            contact=friend_request.receiver,
        )
        _ensure_single_conversation(
            friend_request.sender,
            friend_request.receiver,
        )

    return JsonResponse({'status': 'ok', 'username': friend_request.sender.username})


@login_required(login_url='login')
@require_http_methods(['POST'])
def friend_request_reject_by_user(request, user_id):
    """Reject an incoming friend request from the given user. JSON API for T17."""
    friend_request = get_object_or_404(
        FriendRequest,
        sender_id=user_id,
        receiver=request.user,
        status=FriendRequest.Status.PENDING,
    )
    friend_request.status = FriendRequest.Status.REJECTED
    friend_request.save()
    return JsonResponse({'status': 'ok'})


@login_required(login_url='login')
@require_http_methods(['POST'])
def contact_delete(request, contact_id):
    """Remove a contact (friendship)."""
    contact = get_object_or_404(
        Contact,
        id=contact_id,
    )

    if request.user not in (contact.user, contact.contact):
        messages.error(request, 'You are not part of this contact.')
        return redirect('contacts')

    other = contact.contact if contact.user == request.user else contact.user
    contact.delete()
    messages.info(
        request,
        f'{other.username} has been removed from your contacts.',
    )
    return redirect('contacts')


@login_required(login_url='login')
def contact_chat_view(request, contact_id):
    """Open or create a private chat with an existing contact."""
    contact = get_object_or_404(Contact, id=contact_id)

    if request.user not in (contact.user, contact.contact):
        messages.error(request, 'You are not part of this contact.')
        return redirect('contacts')

    peer = contact.contact if contact.user == request.user else contact.user
    conversation, _ = _ensure_single_conversation(request.user, peer)
    return redirect(f'{reverse("index")}?conversation={conversation.id}')


# ── Profile views ──────────────────────────────────────────────────


@login_required(login_url='login')
def avatar_editor_view(request):
    # The old cross-document editor cannot prove which window chose the file.
    return redirect('profile_edit')


def _command_error(exc):
    if isinstance(exc, writes.Rejected):
        return exc.response()
    if isinstance(exc, IntegrityError):
        return JsonResponse({'error': 'profile_conflict'}, status=409)
    return JsonResponse({'error': 'profile_temporarily_unavailable'}, status=503)


@login_required(login_url='login')
@require_POST
@never_cache
def profile_command_view(request):
    try:
        return writes.control(request)
    except (writes.Rejected, IntegrityError, OperationalError) as exc:
        return _command_error(exc)


def _decode_avatar(cropped_data):
    if not cropped_data:
        raise writes.Rejected('no_data', 400)

    # Strip the data URL prefix (data:image/jpeg;base64,...)
    match = re.match(r'^data:image/(?P<fmt>\w+);base64,(?P<data>.+)$', cropped_data)
    if not match:
        raise writes.Rejected('invalid_data', 400)

    fmt = match.group('fmt').lower()
    if fmt not in ('jpeg', 'jpg', 'png', 'webp'):
        fmt = 'jpeg'
    ext = 'jpg' if fmt in ('jpeg', 'jpg') else fmt

    try:
        raw = base64.b64decode(match.group('data'), validate=True)
    except Exception:
        raise writes.Rejected('decode_error', 400)
    if len(raw) > MAX_AVATAR_UPLOAD_BYTES:
        raise writes.Rejected('image_too_large', 400)

    try:
        with Image.open(io.BytesIO(raw)) as image:
            image.verify()
        with Image.open(io.BytesIO(raw)) as image:
            if image.width * image.height > MAX_AVATAR_PIXELS:
                raise writes.Rejected('image_too_large', 400)
            image = image.convert('RGBA' if ext == 'png' else 'RGB')
            normalized = io.BytesIO()
            save_format = 'JPEG' if ext == 'jpg' else ext.upper()
            if save_format == 'WEBP':
                image.save(normalized, format=save_format, quality=90)
            elif save_format == 'PNG':
                image.save(normalized, format=save_format, optimize=True)
            else:
                image.save(normalized, format=save_format, quality=90, optimize=True)
            raw = normalized.getvalue()
    except (Image.DecompressionBombError, UnidentifiedImageError, OSError, ValueError):
        raise writes.Rejected('invalid_image', 400)
    return ContentFile(raw), ext


def _notify_avatar(user_id, version):
    from .avatar_events import notify_subject

    if UserProfile.objects.filter(user_id=user_id, avatar_revision=version).exists():
        notify_subject(user_id, version)


def _locked_refresh(request):
    uid, digest, instance, profile_id, _, _ = writes.unpack(
        request.headers['X-Avatar-Refresh'], writes.DOCUMENT_SALT)
    if uid != request.user.pk or digest != writes.scope(request):
        raise writes.Rejected('profile_session_changed', 403)
    profile = writes.lock_actor(request)
    if profile.pk != profile_id:
        raise writes.Rejected('stale_profile')
    return profile, instance


@login_required(login_url='login')
@require_GET
@never_cache
def peer_avatar_view(request, user_id):
    if 'X-Avatar-Refresh' in request.headers:
        try:
            with transaction.atomic():
                _locked_refresh(request)
                return _peer_avatar(request.user.pk, user_id)
        except (writes.Rejected, OperationalError) as exc:
            return _command_error(exc)
    return _peer_avatar(request.user.pk, user_id)


def _peer_avatar(viewer, user_id):
    if not is_avatar_peer(viewer, user_id):
        raise Http404
    profile = get_object_or_404(UserProfile.objects.select_related('user'), user_id=user_id, user__is_active=True)
    user = profile.user
    avatar_url = authorized_avatar_url(viewer, user)
    return JsonResponse({
        'viewer_id': viewer, 'user_id': user_id,
        'avatar_revision': profile.avatar_revision if avatar_url else 0,
        'avatar_url': avatar_url,
        'display_name': profile.nickname or user.get_full_name() or user.username,
    })


@login_required(login_url='login')
@require_POST
@never_cache
def avatar_crop_save_view(request):
    if request.FILES:
        return JsonResponse({'error':'invalid_avatar_fields'}, status=400)
    payload = request.POST.dict()
    payload.pop('_profile_command', None)
    payload.pop('csrfmiddlewaretoken', None)
    clear = payload.get('clear') == '1'

    def prepare(ticket):
        allowed = {'clear'} if clear else {'cropped_data', 'is_circle'}
        if payload.keys() - allowed:
            raise writes.Rejected('invalid_avatar_fields', 400)
        if not clear:
            writes.stage_image(request, ticket, *_decode_avatar(payload.get('cropped_data', '').strip()))

    def commit(user, profile, command):
        if not clear and not command.staged_name:
            raise writes.Rejected('missing_image')
        if not clear or profile.avatar:
            profile.avatar = command.staged_name
            profile.avatar_revision += 1
            profile.save(update_fields=['avatar', 'avatar_revision', 'updated_at'])
            transaction.on_commit(lambda: _notify_avatar(user.pk, profile.avatar_revision), robust=True)
        data = _profile_result(request, user, profile, command)
        return JsonResponse({**data, 'ok': True, 'avatar': data['profile']['avatar']})

    try:
        return writes.execute(request, {'clear' if clear else 'avatar'}, payload, commit, prepare)
    except (writes.Rejected, IntegrityError, OperationalError, OSError) as exc:
        return _command_error(exc)


class InvalidProfile(Exception):
    def __init__(self, form):
        self.form = form


def _profile_form_write(request, values, *, standalone=False):
    values = values.copy()
    for key in ('csrfmiddlewaretoken', '_sidebar', '_profile_command'):
        values.pop(key, None)
    if request.FILES or 'avatar' in values or 'avatar-clear' in values:
        raise writes.Rejected('avatar_command_required', 400)

    def commit(user, profile, command):
        user_fields = {'username', 'first_name', 'last_name'}
        profile_fields = {'nickname', 'bio', 'phone_number', 'location', 'birthday'}
        allowed = user_fields | profile_fields
        if standalone:
            allowed = user_fields | {'nickname', 'bio'}
        if command.operation == 'birthday':
            allowed = {'birthday'}
        if not values or values.keys() - allowed or any(not isinstance(v, str) for v in values.values()):
            raise writes.Rejected('invalid_profile_fields', 400)
        initial = {key: getattr(user, key) for key in user_fields}
        initial.update({key: getattr(profile, key) or '' for key in profile_fields})
        form = ProfileForm({**initial, **values}, instance=profile, user=user)
        # A partial save must not revalidate unrelated legacy values. The two
        # full forms also echo usernames valid at registration but not for rename.
        submitted = set(values)
        if values.get('username') == user.username:
            submitted.discard('username')
        all_fields = form.fields
        form.fields = {key: field for key, field in all_fields.items() if key in submitted}
        if not form.is_valid():
            form.fields = all_fields  # keep the complete standalone error form
            raise InvalidProfile(form)
        changed = user_fields & submitted
        for key in changed:
            value = form.cleaned_data[key].strip()
            setattr(user, key, value.lower() if key == 'username' else value)
        if changed:
            user.save(update_fields=changed)
        profile.profile_revision += 1
        profile.save(update_fields=(profile_fields & values.keys()) | {'profile_revision', 'updated_at'})
        if standalone:
            if request.headers.get('Accept') == 'application/json':
                return JsonResponse({'redirect': reverse('index'), 'state': 'committed'})
            transaction.on_commit(lambda: messages.success(request, 'Profile updated.'))
            return redirect('index')
        return JsonResponse(_profile_result(request, user, profile, command))

    ops = {'standalone'} if standalone else {'profile', 'birthday'}
    return writes.execute(request, ops, values, commit)


@login_required(login_url='login')
@require_http_methods(['GET', 'POST'])
@never_cache
def profile_edit_view(request):
    is_sidebar = request.method == 'POST' and request.POST.get('_sidebar')
    if request.method == 'POST':
        try:
            return _profile_form_write(request, request.POST.dict(), standalone=True)
        except InvalidProfile as exc:
            if request.headers.get('Accept') == 'application/json':
                return JsonResponse({'errors': exc.form.errors}, status=400)
            form = exc.form
            profile = form.instance
            for errors in form.errors.values():
                for error in errors:
                    messages.error(request, error)
        except (writes.Rejected, IntegrityError, OperationalError) as exc:
            return _command_error(exc)
    else:
        profile = writes.snapshot(request)
        if profile is None:
            return JsonResponse({'error':'missing_profile'}, status=409)
        form = ProfileForm(instance=profile, user=profile.user, initial={
            'first_name': profile.user.first_name, 'last_name': profile.user.last_name,
            'username': profile.user.username,
        })
    template = 'pages/profile_edit_sidebar.html' if is_sidebar else 'pages/profile_edit.html'
    return render(request, template, {'form': form, 'profile': profile})


def _profile_result(request, user, profile, command=None):
    return {
        'profile': _profile_payload(request, profile, user),
        'document': writes.document(request, profile, command.document_id.hex if command else None),
        **({**writes.describe(command), 'state': 'committed'} if command else {}),
    }


def _profile_payload(request, profile, user):
    avatar_url = ''
    if profile.avatar:
        try:
            timestamp = profile.avatar_revision
            avatar_url = request.build_absolute_uri(f"{profile.avatar.url}?t={timestamp}")
        except Exception:
            try:
                avatar_url = request.build_absolute_uri(profile.avatar.url)
            except ValueError:
                avatar_url = ''

    display_name = profile.nickname or user.get_full_name() or user.username
    from chat.views import _avatar_color
    return {
        'user_id': user.id,
        'profile_revision': profile.profile_revision,
        'avatar_revision': profile.avatar_revision,
        'username': user.username,
        'first_name': user.first_name,
        'last_name': user.last_name,
        'nickname': profile.nickname,
        'display_name': display_name,
        'initials': (display_name[:1] or user.username[:1] or '?').upper(),
        'bio': profile.bio,
        'avatar': avatar_url,
        'avatar_color': _avatar_color(display_name),
        'phone_number': profile.phone_number,
        'location': profile.location,
        'birthday': profile.birthday.isoformat() if profile.birthday else '',
    }


@login_required(login_url='login')
@require_http_methods(['GET', 'POST', 'PUT'])
@never_cache
def profile_me_api_view(request):
    if request.method == 'GET':
        if 'X-Avatar-Receipt' in request.headers:
            try:
                with transaction.atomic():
                    profile, command = writes.locked_command(request, request.headers['X-Avatar-Receipt'])
                    if command.operation != 'avatar' or command.state != writes.State.COMMITTED:
                        raise writes.Rejected('invalid_avatar_receipt')
                    return JsonResponse(_profile_result(request, profile.user, profile, command))
            except (writes.Rejected, OperationalError) as exc:
                return _command_error(exc)
        if 'X-Avatar-Refresh' in request.headers:
            # A legacy return is only a hint. Keep its read in the original
            # document and login, including logout followed by same-user login.
            try:
                with transaction.atomic():
                    profile, instance = _locked_refresh(request)
                    return JsonResponse({
                        'profile': _profile_payload(request, profile, profile.user),
                        'document': writes.document(request, profile, instance),
                    })
            except (writes.Rejected, OperationalError) as exc:
                return _command_error(exc)
        profile = writes.snapshot(request)
        if profile is None:
            return JsonResponse({'error':'missing_profile'}, status=409)
        return JsonResponse(_profile_result(request, profile.user, profile))
    try:
        values = _json_body(request) if request.method == 'PUT' else request.POST.dict()
        if not isinstance(values, dict):
            raise writes.Rejected('invalid_json', 400)
        return _profile_form_write(request, values)
    except InvalidProfile as exc:
        return JsonResponse({'errors': exc.form.errors}, status=400)
    except (writes.Rejected, IntegrityError, OperationalError) as exc:
        return _command_error(exc)


@login_required(login_url='login')
@never_cache
def group_list_view(request):
    """Show all groups the user is a member of."""
    memberships = ChatMember.objects.filter(
        user=request.user,
        conversation__type=Conversation.Type.GROUP,
        status=ChatMember.Status.ACTIVE,
    ).select_related('conversation')
    group_list = [m.conversation for m in memberships]
    return render(request, 'pages/chat.html', {
        'open_settings': False,
        'open_groups': True,
        'groups': group_list,
    })


@login_required(login_url='login')
@never_cache
def group_create_view(request):
    """Create a new group."""
    from chat.group_commands import document as group_document
    if request.method == 'POST':
        from chat.group_commands import Draft

        try:
            draft = Draft(request, standalone=True)
            if 'action' in request.POST:
                return draft.control(request.POST['action'])
            if request.FILES or request.POST.keys() - {'name', 'description', '_group_document', 'csrfmiddlewaretoken'}:
                raise writes.Rejected('invalid_group_fields', 400)
            result = draft.submit({'name': request.POST.get('name', ''),
                                   'description': request.POST.get('description', '')})
        except writes.Rejected as error:
            return error.response()
        except PayloadError as error:
            return error_response(error.code)
        if request.headers.get('Accept') == 'application/json' or result.status_code not in (200, 201):
            return result
        return redirect('group_detail', group_id=json.loads(result.content)['id'])

    memberships = ChatMember.objects.filter(
        user=request.user,
        conversation__type=Conversation.Type.GROUP,
        status=ChatMember.Status.ACTIVE,
    ).select_related('conversation')
    group_list = [m.conversation for m in memberships]
    return render(request, 'pages/chat.html', {
        'open_settings': False,
        'open_groups': True,
        'show_create': True,
        'standalone_draft': group_document(request, 'standalone'),
        'groups': group_list,
    })


@login_required(login_url='login')
@never_cache
def group_detail_view(request, group_id):
    """Show group details and member list."""
    conversation = get_object_or_404(
        Conversation, id=group_id, type=Conversation.Type.GROUP,
    )
    members = conversation.members.filter(status=ChatMember.Status.ACTIVE).select_related('user')
    current = members.filter(user=request.user).first()

    if not current or current.status != ChatMember.Status.ACTIVE:
        messages.error(request, 'You are not a member of this group.')
        return redirect('groups')

    return render(request, 'pages/chat.html', {
        'open_settings': False,
        'open_group_detail': True,
        'group': conversation,
        'members': members,
        'is_admin': current.role in (ChatMember.Role.OWNER, ChatMember.Role.ADMIN),
    })


@login_required(login_url='login')
@require_http_methods(['POST'])
@transaction.atomic
def group_add_member_view(request, group_id):
    """Add a contact to a group. Requires owner/admin role (T23)."""
    from chat.views import _are_contacts, activate_group_member, group_invitation_denial

    username = request.POST.get('username', '').strip()
    user_to_add = User.objects.filter(username=username).first()
    conversation = get_object_or_404(
        Conversation.objects.select_for_update(), id=group_id, type=Conversation.Type.GROUP,
    )
    try:
        check_locked_actor(
            request.user.pk, request_session(request), affected_user_ids=(user_to_add.pk,) if user_to_add else (),
        )
    except PayloadError as error:
        return error_response(error.code)

    current = ChatMember.objects.filter(
        conversation=conversation,
        user=request.user,
        status=ChatMember.Status.ACTIVE,
    ).first()
    if not current or current.role not in (ChatMember.Role.OWNER, ChatMember.Role.ADMIN):
        messages.error(request, 'Only group admins can add members.')
        return redirect('group_detail', group_id=conversation.id)

    if user_to_add is None:
        raise Http404('No User matches the given query.')

    if conversation.status != Conversation.Status.ACTIVE:
        raise Http404('Group is not active.')
    if denial := group_invitation_denial(request.user, user_to_add):
        messages.error(request, denial)
        return redirect('group_detail', group_id=conversation.id)
    if not _are_contacts(request.user, user_to_add):
        messages.error(request, f'{username} is not in your contacts.')
        return redirect('group_detail', group_id=conversation.id)

    if activate_group_member(conversation, user_to_add.pk, request.user.pk):
        messages.success(request, f'{username} added to {conversation.name}.')
    else:
        messages.info(request, f'{username} is already a member.')
    return redirect('group_detail', group_id=conversation.id)


@login_required(login_url='login')
@require_http_methods(['POST'])
@transaction.atomic
def group_leave_view(request, group_id):
    """Leave a group."""
    from chat.views import _commit_group_membership_change

    conversation = get_object_or_404(
        Conversation.objects.select_for_update(), id=group_id, type=Conversation.Type.GROUP,
    )
    try:
        check_locked_actor(request.user.pk, request_session(request))
    except PayloadError as error:
        return error_response(error.code)
    membership = get_object_or_404(
        ChatMember, conversation=conversation, user=request.user,
    )

    if membership.status != ChatMember.Status.ACTIVE:
        return redirect('groups')
    change = 'member_left'
    if membership.role == ChatMember.Role.OWNER:
        other_members = conversation.members.filter(
            status=ChatMember.Status.ACTIVE,
        ).exclude(user=request.user).exists()
        if not other_members:
            conversation.status = Conversation.Status.DELETED
            change = 'group_dissolved'
        else:
            messages.error(
                request,
                'You are the owner. Transfer ownership or delete the group before leaving.',
            )
            return redirect('group_detail', group_id=conversation.id)

    _commit_group_membership_change(conversation, request.user.pk, membership, change, status=ChatMember.Status.LEFT)
    messages.info(request, f'You left "{conversation.name}".')
    return redirect('groups')


# ── Public-key management API (multi-version E2EE) ─────────────────


@login_required
@require_POST
def upload_public_key_view(request):
    """Upload a new public key, rotating the active version atomically."""
    payload = _json_body(request)
    if not isinstance(payload, dict):
        return JsonResponse({'error': 'invalid_json'}, status=400)

    forbidden_fields = {'private_key', 'session_key', 'file_key'}
    if forbidden_fields.intersection(payload):
        return JsonResponse({'error': 'private_key_material_not_allowed'}, status=400)

    initial_only = payload.get('initial_only', False)
    if not isinstance(initial_only, bool):
        return JsonResponse({'error': 'invalid_initial_only'}, status=400)

    identity_public_key = payload.get('identity_public_key', '')
    algorithm = payload.get('algorithm', UserPublicKey.ALGORITHM_ECDH_P256)
    if algorithm != UserPublicKey.ALGORITHM_ECDH_P256:
        return JsonResponse({'error': 'unsupported_algorithm'}, status=400)

    max_base64_length = 4 * ((MAX_PUBLIC_KEY_BYTES + 2) // 3)
    if not isinstance(identity_public_key, str) or len(identity_public_key) > max_base64_length:
        return JsonResponse({'error': 'invalid_public_key'}, status=400)
    try:
        decoded_key = base64.b64decode(identity_public_key, validate=True)
        parsed_key = load_der_public_key(decoded_key)
    except (ValueError, binascii.Error, UnsupportedAlgorithm):
        return JsonResponse({'error': 'invalid_public_key'}, status=400)
    if (len(decoded_key) > MAX_PUBLIC_KEY_BYTES
            or not isinstance(parsed_key, ec.EllipticCurvePublicKey)
            or not isinstance(parsed_key.curve, ec.SECP256R1)):
        return JsonResponse({'error': 'invalid_public_key'}, status=400)

    fingerprint = hashlib.sha256(decoded_key).hexdigest().upper()
    supplied_fingerprint = payload.get('key_fingerprint', '')
    if not isinstance(supplied_fingerprint, str):
        return JsonResponse({'error': 'fingerprint_mismatch'}, status=400)
    supplied_fingerprint = supplied_fingerprint.replace(':', '').upper()
    if supplied_fingerprint and supplied_fingerprint != fingerprint:
        return JsonResponse({'error': 'fingerprint_mismatch'}, status=400)

    with transaction.atomic():
        # Message writes lock the same account rows before checking recipients.
        get_user_model().objects.select_for_update().get(pk=request.user.pk)
        if session_access(request.user.pk, request.session.session_key).binding == REVOKED:
            return error_response('device_revoked', caller_session_revoked=True)
        existing = _active_key(request.user.pk)
        if existing and existing.identity_public_key == identity_public_key:
            return JsonResponse({'key': _serialize_key(existing)})
        if UserKeyVault.objects.filter(user=request.user).exists():
            return error_response('vault_managed_key_rotation_required')
        if existing and initial_only:
            return JsonResponse({'error': 'key_already_registered'}, status=409)

        latest = UserPublicKey.objects.filter(user=request.user).first()
        next_version = latest.key_version + 1 if latest else 1
        UserPublicKey.objects.filter(user=request.user, is_active=True).update(is_active=False)
        public_key = UserPublicKey.objects.create(
            user=request.user,
            identity_public_key=identity_public_key,
            key_fingerprint=fingerprint,
            algorithm=algorithm,
            key_version=next_version,
        )

    return JsonResponse({'key': _serialize_key(public_key)}, status=201)


@login_required
@require_GET
def public_key_view(request, user_id):
    public_key = _active_key(user_id)
    if public_key is None:
        return JsonResponse({'error': 'public_key_not_found'}, status=404)
    return JsonResponse({'key': _serialize_key(public_key)})


@login_required
@require_GET
def public_key_version_view(request, user_id, key_version):
    public_key = UserPublicKey.objects.filter(
        user_id=user_id,
        key_version=key_version,
    ).first()
    if public_key is None:
        return JsonResponse({'error': 'public_key_not_found'}, status=404)
    return JsonResponse({'key': _serialize_key(public_key)})


@login_required
@require_POST
def batch_public_keys_view(request):
    payload = _json_body(request)
    if not isinstance(payload, dict) or not isinstance(payload.get('user_ids'), list):
        return JsonResponse({'error': 'user_ids_must_be_a_list'}, status=400)

    raw_ids = payload['user_ids']
    if len(raw_ids) > 100 or any(type(user_id) is not int or user_id <= 0 or user_id >= 2**63 for user_id in raw_ids):
        return JsonResponse({'error': 'invalid_user_ids'}, status=400)
    user_ids = list(dict.fromkeys(raw_ids))

    public_keys = UserPublicKey.objects.filter(user_id__in=user_ids, is_active=True)
    return JsonResponse({'keys': [_serialize_key(public_key) for public_key in public_keys]})


@login_required
@require_GET
def public_key_fingerprint_view(request, user_id):
    public_key = _active_key(user_id)
    if public_key is None:
        return JsonResponse({'error': 'public_key_not_found'}, status=404)
    return JsonResponse({
        'user_id': public_key.user_id,
        'key_fingerprint': public_key.key_fingerprint,
        'key_version': public_key.key_version,
    })


# ── P2 T38: Key trust and fingerprint management ──────────────────

#: Verdicts that mean "the user explicitly endorsed this exact fingerprint".
ENDORSED_TRUST_STATUSES = frozenset({
    KeyTrust.TrustStatus.TRUSTED,
    KeyTrust.TrustStatus.VERIFIED,
})


def _summarize_key_trust(trust_records, active_key, previous_key=None):
    """Describe the verdict that currently applies to ``active_key`` (T08).

    Trust is bound to a fingerprint, never to the account: a rotated key does
    not inherit the verdict given to its predecessor. ``key_changed`` stays
    True only while the current key carries no endorsement *and* an earlier
    fingerprint the user had endorsed exists -- so re-verifying the new key
    silences the reminder instead of leaving a permanent warning.

    ``trust_records`` must be an iterable ordered newest-first.
    ``previous_key`` is the contact's preceding ``UserPublicKey`` (a key, not a
    trust record -- an unendorsed version never gets a trust row).

    Returns a dict with:

    * ``trust_status`` / ``verified_at`` -- the verdict for the active key;
    * ``key_changed`` -- whether the user should be warned;
    * ``previous`` -- the preceding key version, if the contact has rotated and
      we still know about it (audit context);
    * ``endorsed`` -- the last trust record the user endorsed
      (``trusted``/``verified``) for a fingerprint *other than* the active one,
      i.e. what a rotation moved away from. Reported regardless of whether the
      active key already has a verdict, so a client can still show history
      after re-verification. ``None`` when no other fingerprint was endorsed.
    """
    records = list(trust_records)

    def _endorsed_elsewhere():
        return next(
            (
                record for record in records
                if record.trust_status in ENDORSED_TRUST_STATUSES
                and (active_key is None
                     or record.key_fingerprint != active_key.key_fingerprint)
            ),
            None,
        )

    if active_key is None:
        newest = records[0] if records else None
        return {
            'trust_status': newest.trust_status if newest else KeyTrust.TrustStatus.UNTRUSTED,
            'verified_at': newest.verified_at if newest else None,
            'key_changed': False,
            'previous': previous_key,
            'endorsed': None,
        }

    matching = next(
        (record for record in records if record.key_fingerprint == active_key.key_fingerprint),
        None,
    )
    if matching is not None:
        # The active key has its own verdict, so the warning is resolved; the
        # previous endorsement is still reported so the history stays visible.
        return {
            'trust_status': matching.trust_status,
            'verified_at': matching.verified_at,
            'key_changed': False,
            'previous': previous_key,
            'endorsed': _endorsed_elsewhere(),
        }

    endorsed = _endorsed_elsewhere()
    return {
        'trust_status': KeyTrust.TrustStatus.UNTRUSTED,
        'verified_at': None,
        'key_changed': endorsed is not None,
        'previous': previous_key,
        'endorsed': endorsed,
    }


@login_required
@require_GET
def my_fingerprints_view(request):
    """Return all public keys (active + historical) for the current user."""
    keys = UserPublicKey.objects.filter(user=request.user).order_by('-key_version')
    trust_counts = (
        KeyTrust.objects
        .filter(contact=request.user, trust_status=KeyTrust.TrustStatus.TRUSTED)
        .count()
    )
    return JsonResponse({
        'user_id': request.user.pk,
        'keys': [_serialize_key(k) for k in keys],
        'active_key_count': keys.filter(is_active=True).count(),
        'trusted_by_count': trust_counts,
    })


@login_required
@require_GET
def contact_fingerprints_view(request, user_id):
    """Return public key fingerprints for a given contact (T38)."""
    try:
        from django.contrib.auth import get_user_model
        User = get_user_model()
        target = User.objects.get(id=user_id, is_active=True)
    except Exception:
        return JsonResponse({'error': 'User not found.'}, status=404)

    keys = UserPublicKey.objects.filter(user=target).order_by('-key_version')
    active_key = keys.filter(is_active=True).first()

    # Check if current user has verified any of the contact's keys
    trust_records = (
        KeyTrust.objects
        .filter(user=request.user, contact=target)
        .order_by('-updated_at')
    )
    trust_map = {t.key_fingerprint: t.trust_status for t in trust_records}
    previous_key = keys.filter(key_version__lt=active_key.key_version).first() if active_key else None
    summary = _summarize_key_trust(trust_records, active_key, previous_key)

    key_data = []
    for k in keys:
        info = _serialize_key(k)
        info['trust_status'] = trust_map.get(k.key_fingerprint, 'untrusted')
        key_data.append(info)

    is_contact = Contact.objects.filter(
        (models.Q(user=request.user) & models.Q(contact=target))
        | (models.Q(user=target) & models.Q(contact=request.user)),
    ).exists()

    superseded = summary['endorsed']
    previous = summary['previous']
    return JsonResponse({
        'user_id': target.pk,
        'username': target.username,
        'is_contact': is_contact,
        'active_key': _serialize_key(active_key) if active_key else None,
        'keys': key_data,
        # T08: the active key never inherits the superseded verdict; these
        # fields let the client explain a rotation instead of guessing.
        'key_changed': summary['key_changed'],
        # The preceding key version (whatever its verdict was).
        'previous_key_fingerprint': previous.key_fingerprint if previous else None,
        'previous_key_version': previous.key_version if previous else None,
        'previous_trust_status': (
            trust_map.get(previous.key_fingerprint, 'untrusted') if previous else None
        ),
        # The last fingerprint the user endorsed other than the active one. It
        # stays reported even when key_changed is false (after re-verifying the
        # new key, or after explicitly marking it untrusted), because it is
        # history, not a warning flag.
        'last_endorsed_key_fingerprint': superseded.key_fingerprint if superseded else None,
        'last_endorsed_key_version': superseded.key_version if superseded else None,
        'last_endorsed_trust_status': superseded.trust_status if superseded else None,
    })


@login_required
@require_http_methods(['POST', 'DELETE'])
def key_trust_view(request, user_id):
    """Trust or untrust a contact's active key (T38)."""
    from django.contrib.auth import get_user_model
    User = get_user_model()

    try:
        target = User.objects.get(id=user_id, is_active=True)
    except User.DoesNotExist:
        return JsonResponse({'error': 'User not found.'}, status=404)

    if target == request.user:
        return JsonResponse({'error': 'Cannot trust your own key.'}, status=400)

    active_key = _active_key(user_id)
    if active_key is None:
        return JsonResponse({'error': 'Contact has no public key.'}, status=404)

    if request.method == 'POST':
        payload = _json_body(request)
        if not isinstance(payload, dict):
            # A malformed or non-object body used to raise AttributeError and
            # surface as a 500 HTML page instead of a JSON error.
            return JsonResponse({'error': 'invalid_json'}, status=400)
        trust_status = payload.get('trust_status', 'trusted')
        if trust_status not in KeyTrust.TrustStatus.values:
            return JsonResponse({'error': 'Invalid trust status.'}, status=400)

        key_trust, created = KeyTrust.objects.update_or_create(
            user=request.user,
            contact=target,
            key_fingerprint=active_key.key_fingerprint,
            defaults={
                'key_version': active_key.key_version,
                'trust_status': trust_status,
                'verified_at': timezone.now(),
            },
        )
        return JsonResponse({
            'status': 'ok',
            'created': created,
            'trust_status': key_trust.trust_status,
            'key_fingerprint': key_trust.key_fingerprint,
        })

    elif request.method == 'DELETE':
        # Removes the verdict for the *active* fingerprint only (unchanged from
        # T38); older KeyTrust rows are kept for audit. Deleting a whole
        # contact's history was considered for T08 and rejected for that
        # reason: a post-rotation reminder is cleared by verifying the new key,
        # not by destroying the audit trail.
        deleted, _ = KeyTrust.objects.filter(
            user=request.user,
            contact=target,
            key_fingerprint=active_key.key_fingerprint,
        ).delete()
        return JsonResponse({
            'status': 'ok',
            'deleted': deleted > 0,
        })

    return JsonResponse({'error': 'Method not allowed.'}, status=405)


@login_required
@require_GET
def key_trust_list_view(request):
    """List the current key trust status for all contacts (T38/T08).

    One row per contact, describing the **active** key. ``previous_*`` is the
    actual preceding version; ``last_endorsed_*`` is the last fingerprint the
    user endorsed, which is what a rotation warning is really about (the two
    differ after several consecutive rotations).
    """
    trust_records = (
        KeyTrust.objects
        .filter(user=request.user)
        .select_related('contact')
        .order_by('-updated_at')
    )

    grouped = {}
    for record in trust_records:
        grouped.setdefault(record.contact_id, []).append(record)

    results = []
    for contact_id, records in grouped.items():
        contact = records[0].contact
        active_key = _active_key(contact_id)
        previous_key = (
            UserPublicKey.objects
            .filter(user_id=contact_id, key_version__lt=active_key.key_version)
            .order_by('-key_version')
            .first()
            if active_key else None
        )
        summary = _summarize_key_trust(records, active_key, previous_key)
        previous = summary['previous']
        endorsed = summary['endorsed']
        records_by_fingerprint = {r.key_fingerprint: r for r in records}
        results.append({
            'contact_id': contact_id,
            'contact_username': contact.username,
            'key_fingerprint': (
                active_key.key_fingerprint if active_key else records[0].key_fingerprint
            ),
            'key_version': active_key.key_version if active_key else records[0].key_version,
            'trust_status': summary['trust_status'],
            'verified_at': (
                summary['verified_at'].isoformat() if summary['verified_at'] else None
            ),
            'key_changed': summary['key_changed'],
            'active_key_fingerprint': active_key.key_fingerprint if active_key else None,
            # The immediately preceding version, whatever its verdict was.
            'previous_key_fingerprint': previous.key_fingerprint if previous else None,
            'previous_key_version': previous.key_version if previous else None,
            'previous_trust_status': (
                records_by_fingerprint[previous.key_fingerprint].trust_status
                if previous and previous.key_fingerprint in records_by_fingerprint
                else (KeyTrust.TrustStatus.UNTRUSTED if previous else None)
            ),
            # The last fingerprint the user endorsed other than the active one;
            # reported as history even when key_changed is false.
            'last_endorsed_key_fingerprint': endorsed.key_fingerprint if endorsed else None,
            'last_endorsed_key_version': endorsed.key_version if endorsed else None,
            'last_endorsed_trust_status': endorsed.trust_status if endorsed else None,
        })

    return JsonResponse({'trusts': results})


def _key_verification_allowed(user, target):
    if user == target:
        return False
    if Contact.objects.filter(
        (models.Q(user=user) & models.Q(contact=target))
        | (models.Q(user=target) & models.Q(contact=user)),
    ).exists():
        return True
    return Conversation.objects.filter(
        type=Conversation.Type.SINGLE,
        status=Conversation.Status.ACTIVE,
        members__user=user,
        members__status=ChatMember.Status.ACTIVE,
    ).filter(
        members__user=target,
        members__status=ChatMember.Status.ACTIVE,
    ).exists()


def _serialize_key_verification_request(verification, viewer=None):
    return {
        'id': verification.pk,
        'requester_id': verification.requester_id,
        'requester_username': verification.requester.username,
        'responder_id': verification.responder_id,
        'responder_username': verification.responder.username,
        'requester_key_version': verification.requester_key_version,
        'requester_key_fingerprint': verification.requester_key_fingerprint,
        'responder_key_version': verification.responder_key_version,
        'responder_key_fingerprint': verification.responder_key_fingerprint,
        'status': verification.status,
        'direction': (
            'incoming'
            if viewer is not None and verification.responder_id == viewer.pk
            else 'outgoing'
        ),
        'created_at': verification.created_at.isoformat(),
        'responded_at': verification.responded_at.isoformat() if verification.responded_at else None,
    }


def _push_key_verification_event(verification, event):
    channel_layer = get_channel_layer()
    if channel_layer is None:
        return
    for user in (verification.requester, verification.responder):
        async_to_sync(channel_layer.group_send)(
            f'user_{user.pk}',
            {
                'type': 'key.verification.new',
                'data': {
                    'event': event,
                    'verification': _serialize_key_verification_request(verification, viewer=user),
                },
            },
        )


def _upsert_verified_key_trust(user, contact, key):
    return KeyTrust.objects.update_or_create(
        user=user,
        contact=contact,
        key_fingerprint=key.key_fingerprint,
        defaults={
            'key_version': key.key_version,
            'trust_status': KeyTrust.TrustStatus.VERIFIED,
            'verified_at': timezone.now(),
        },
    )


@login_required
@require_http_methods(['GET', 'POST'])
def key_verification_requests_view(request):
    from django.contrib.auth import get_user_model
    User = get_user_model()

    if request.method == 'GET':
        pending = KeyVerificationRequest.objects.filter(
            models.Q(requester=request.user) | models.Q(responder=request.user),
            status=KeyVerificationRequest.Status.PENDING,
        ).select_related('requester', 'responder').order_by('-created_at')
        return JsonResponse({
            'requests': [
                _serialize_key_verification_request(item, viewer=request.user)
                for item in pending
            ],
        })

    payload = _json_body(request)
    if not isinstance(payload, dict):
        return JsonResponse({'error': 'Invalid JSON payload.'}, status=400)
    user_id = payload.get('user_id')
    if isinstance(user_id, bool):
        return JsonResponse({'error': 'User not found.'}, status=404)
    try:
        user_id_int = int(user_id)
        if user_id_int <= 0 or user_id_int >= 2**63:
            raise ValueError
        target = User.objects.get(id=user_id_int, is_active=True)
    except (TypeError, ValueError, OverflowError, User.DoesNotExist):
        return JsonResponse({'error': 'User not found.'}, status=404)

    if not _key_verification_allowed(request.user, target):
        return JsonResponse({'error': 'Only contacts or active private-chat members can verify keys.'}, status=403)

    requester_key = _active_key(request.user.pk)
    responder_key = _active_key(target.pk)
    if requester_key is None or responder_key is None:
        return JsonResponse({'error': 'Both users must have active encryption keys.'}, status=404)

    existing = KeyVerificationRequest.objects.filter(
        requester=request.user,
        responder=target,
        status=KeyVerificationRequest.Status.PENDING,
    ).select_related('requester', 'responder').first()
    if existing:
        return JsonResponse({
            'status': 'ok',
            'request': _serialize_key_verification_request(existing, viewer=request.user),
        })

    verification = KeyVerificationRequest.objects.create(
        requester=request.user,
        responder=target,
        requester_key_fingerprint=requester_key.key_fingerprint,
        requester_key_version=requester_key.key_version,
        responder_key_fingerprint=responder_key.key_fingerprint,
        responder_key_version=responder_key.key_version,
    )
    _push_key_verification_event(verification, 'requested')
    return JsonResponse({
        'status': 'ok',
        'request': _serialize_key_verification_request(verification, viewer=request.user),
    }, status=201)


@login_required
@require_POST
def key_verification_request_respond_view(request, request_id):
    payload = _json_body(request)
    if not isinstance(payload, dict):
        return JsonResponse({'error': 'Invalid JSON payload.'}, status=400)
    action = payload.get('action')
    if action not in {'accept', 'decline', 'cancel'}:
        return JsonResponse({'error': 'Invalid action.'}, status=400)

    try:
        verification = KeyVerificationRequest.objects.select_related('requester', 'responder').get(
            pk=request_id,
            status=KeyVerificationRequest.Status.PENDING,
        )
    except KeyVerificationRequest.DoesNotExist:
        return JsonResponse({'error': 'Verification request not found.'}, status=404)

    if action == 'cancel':
        if verification.requester_id != request.user.pk:
            return JsonResponse({'error': 'Only the requester can cancel this request.'}, status=403)
        verification.status = KeyVerificationRequest.Status.CANCELLED
        verification.responded_at = timezone.now()
        verification.save(update_fields=['status', 'responded_at', 'updated_at'])
        _push_key_verification_event(verification, 'cancelled')
        return JsonResponse({'status': 'ok', 'request': _serialize_key_verification_request(verification, viewer=request.user)})

    if verification.responder_id != request.user.pk:
        return JsonResponse({'error': 'Only the invited contact can respond.'}, status=403)

    if action == 'decline':
        verification.status = KeyVerificationRequest.Status.DECLINED
        verification.responded_at = timezone.now()
        verification.save(update_fields=['status', 'responded_at', 'updated_at'])
        _push_key_verification_event(verification, 'declined')
        return JsonResponse({'status': 'ok', 'request': _serialize_key_verification_request(verification, viewer=request.user)})

    requester_key = _active_key(verification.requester_id)
    responder_key = _active_key(verification.responder_id)
    keys_match_request = (
        requester_key is not None
        and responder_key is not None
        and requester_key.key_fingerprint == verification.requester_key_fingerprint
        and requester_key.key_version == verification.requester_key_version
        and responder_key.key_fingerprint == verification.responder_key_fingerprint
        and responder_key.key_version == verification.responder_key_version
    )
    if not keys_match_request:
        verification.status = KeyVerificationRequest.Status.EXPIRED
        verification.responded_at = timezone.now()
        verification.save(update_fields=['status', 'responded_at', 'updated_at'])
        _push_key_verification_event(verification, 'expired')
        return JsonResponse({'error': 'Keys changed. Start a new verification request.'}, status=409)

    with transaction.atomic():
        _upsert_verified_key_trust(verification.requester, verification.responder, responder_key)
        _upsert_verified_key_trust(verification.responder, verification.requester, requester_key)
        verification.status = KeyVerificationRequest.Status.ACCEPTED
        verification.responded_at = timezone.now()
        verification.save(update_fields=['status', 'responded_at', 'updated_at'])

    _push_key_verification_event(verification, 'accepted')
    return JsonResponse({'status': 'ok', 'request': _serialize_key_verification_request(verification, viewer=request.user)})


# ── Notification settings API (P2 T23) ────────────────────────────


_GENERAL_DEFAULT_SETTINGS = {
    'theme': 'system',
    'accent_color': 'blue',
    'wallpaper': 'default',
    'message_font_size': '16',
    'time_format': '24h',
    'power_saving': False,
    'reduce_motion': False,
}

_GENERAL_CHOICES = {
    'theme': {'light', 'dark', 'system'},
    'accent_color': {'blue', 'green', 'purple', 'red', 'orange'},
    'wallpaper': {'default', 'blue', 'green', 'pink', 'purple', 'orange', 'cyan', 'yellow'},
    'time_format': {'12h', '24h'},
}

_FOLDER_DEFAULT_SETTINGS = {
    'folders': [],
    'folders_view': 'above',
}


def _merge_dict(defaults, values):
    merged = dict(defaults)
    if isinstance(values, dict):
        merged.update(values)
    return merged


def _sanitize_general_settings(raw_settings):
    current = _merge_dict(_GENERAL_DEFAULT_SETTINGS, raw_settings)
    sanitized = dict(_GENERAL_DEFAULT_SETTINGS)

    for field, choices in _GENERAL_CHOICES.items():
        value = current.get(field)
        if value in choices:
            sanitized[field] = value

    try:
        font_size = int(current.get('message_font_size', 16))
    except (TypeError, ValueError):
        font_size = 16
    sanitized['message_font_size'] = str(max(12, min(24, font_size)))

    for field in ('power_saving', 'reduce_motion'):
        raw = current.get(field)
        if isinstance(raw, bool):
            sanitized[field] = raw
        elif isinstance(raw, int):
            sanitized[field] = bool(raw)
        elif isinstance(raw, str):
            sanitized[field] = raw.lower() in ('true', '1', 'on', 'yes')

    return sanitized


def _sanitize_chat_folder_settings(raw_settings):
    current = _merge_dict(_FOLDER_DEFAULT_SETTINGS, raw_settings)
    folders = current.get('folders') if isinstance(current.get('folders'), list) else []
    sanitized_folders = []

    for index, folder in enumerate(folders[:50]):
        if not isinstance(folder, dict):
            continue
        name = str(folder.get('name', '')).strip()[:80]
        if not name:
            continue
        folder_id = str(folder.get('id') or f'folder-{index + 1}')[:80]
        try:
            chat_count = max(0, int(folder.get('chat_count', 0) or 0))
        except (TypeError, ValueError):
            chat_count = 0
        sanitized_folders.append({
            'id': folder_id,
            'name': name,
            'chat_count': chat_count,
            'created_at': str(folder.get('created_at', ''))[:40],
        })

    folders_view = current.get('folders_view')
    if folders_view is True:
        folders_view = 'above'
    elif folders_view is False:
        folders_view = 'sidebar'
    if folders_view not in ('above', 'sidebar'):
        folders_view = _FOLDER_DEFAULT_SETTINGS['folders_view']

    return {
        'folders': sanitized_folders,
        'folders_view': folders_view,
    }


@login_required
@require_http_methods(['GET', 'POST'])
def general_settings_view(request):
    settings_obj, _ = UserGeneralSettings.objects.get_or_create(user=request.user)

    if request.method == 'GET':
        return JsonResponse({
            'settings': _sanitize_general_settings(settings_obj.settings_json),
        })

    payload = _json_body(request)
    if payload is None:
        return JsonResponse({'error': 'invalid_json'}, status=400)

    current = _sanitize_general_settings(settings_obj.settings_json)
    settings_obj.settings_json = _sanitize_general_settings(_merge_dict(current, payload))
    settings_obj.save(update_fields=['settings_json', 'updated_at'])
    return JsonResponse({'status': 'ok', 'settings': settings_obj.settings_json})


@login_required
@require_http_methods(['GET', 'POST'])
def chat_folder_settings_view(request):
    settings_obj, _ = UserChatFolderSettings.objects.get_or_create(user=request.user)

    if request.method == 'GET':
        return JsonResponse({
            'settings': _sanitize_chat_folder_settings(settings_obj.settings_json),
        })

    payload = _json_body(request)
    if payload is None:
        return JsonResponse({'error': 'invalid_json'}, status=400)

    current = _sanitize_chat_folder_settings(settings_obj.settings_json)
    settings_obj.settings_json = _sanitize_chat_folder_settings(_merge_dict(current, payload))
    settings_obj.save(update_fields=['settings_json', 'updated_at'])
    return JsonResponse({'status': 'ok', 'settings': settings_obj.settings_json})


_NOTIFICATION_FIELDS = [
    'display_notifications',
    'offline_notifications',
    'all_accounts_notifications',
    'notification_sound',
    'volume',
    'message_sent_sound',
    'private_chat_notifications',
    'group_chat_notifications',
    'channel_notifications',
    'message_preview_private',
    'message_preview_group',
    'message_preview_channel',
    'contact_join_notifications',
]


@login_required
@require_GET
def notification_settings_view(request):
    """Return the current user's notification settings."""
    from .models import UserNotificationSettings  # avoid top-level circular
    settings_obj, _ = UserNotificationSettings.objects.get_or_create(
        user=request.user,
    )
    data = {
        'user_id': request.user.id,
        **{f: getattr(settings_obj, f) for f in _NOTIFICATION_FIELDS},
    }
    return JsonResponse(data)


@login_required
@require_http_methods(['PUT'])
def notification_settings_update_view(request):
    """Update the current user's notification settings."""
    from .models import UserNotificationSettings
    settings_obj, _ = UserNotificationSettings.objects.get_or_create(
        user=request.user,
    )
    payload = _json_body(request)
    if not isinstance(payload, dict):
        return JsonResponse({'error': 'invalid_json'}, status=400)

    updated = False
    if 'volume' in payload:
        if isinstance(payload['volume'], bool):
            return JsonResponse({'error': 'invalid_volume'}, status=400)
        try:
            payload['volume'] = max(0, min(100, int(payload['volume'])))
        except (TypeError, ValueError):
            return JsonResponse({'error': 'invalid_volume'}, status=400)

    for sound_field in ('notification_sound', 'message_sent_sound'):
        if sound_field in payload and payload[sound_field] not in ('default', 'off'):
            return JsonResponse({'error': f'invalid_{sound_field}'}, status=400)

    _NON_BOOL_NOTIFICATION_FIELDS = {'volume', 'notification_sound', 'message_sent_sound'}
    for field in _NOTIFICATION_FIELDS:
        if field in payload:
            if field not in _NON_BOOL_NOTIFICATION_FIELDS and not isinstance(payload[field], bool):
                return JsonResponse({'error': f'invalid_{field}'}, status=400)
            setattr(settings_obj, field, payload[field])
            updated = True
    if updated:
        settings_obj.save(update_fields=[f for f in _NOTIFICATION_FIELDS if f in payload] + ['updated_at'])

    return JsonResponse({
        'user_id': request.user.id,
        **{f: getattr(settings_obj, f) for f in _NOTIFICATION_FIELDS},
    })


# Storage, privacy, and blocked-user APIs have been consolidated into
# chat/views.py (ketter1024's P2 T05/T06/T19-T40 views — see PR #109).


# ── QR Code card API (P2 T30) ─────────────────────────────────────


@login_required
@require_GET
@never_cache
def qr_card_view(request):
    """Return the current user's public card data for QR code sharing.

    The QR card is meant to be shared outside established chats, so only
    fields whose visibility policy is 'everyone' are embedded (this matches
    the phone-number rule and is stricter than the in-app chat payloads,
    which honour 'contacts' too).  Unimplemented toggles are not consulted.
    """
    profile, _ = UserProfile.objects.get_or_create(user=request.user)
    privacy = UserPrivacySettings.objects.filter(user=request.user).first()
    avatar_url = _avatar_url(request, request.user) if privacy and privacy.profile_photo_visibility == 'everyone' else ''

    return JsonResponse({
        'user_id': request.user.id,
        'username': request.user.username,
        'nickname': profile.nickname or request.user.username,
        'avatar': avatar_url,
        'bio': profile.bio if privacy and privacy.bio_visibility == 'everyone' else '',
        'phone_number': profile.phone_number if privacy and privacy.phone_number_visibility == 'everyone' else '',
    })


# ── Multi-account context API (P2 T35) ────────────────────────────


@login_required
@require_GET
def multi_account_view(request):
    from .models import MultiAccountContext
    ctx, _ = MultiAccountContext.objects.get_or_create(user=request.user)
    return JsonResponse({'user_id': request.user.id, 'context_json': ctx.context_json})


@login_required
@require_http_methods(['PUT'])
def multi_account_update_view(request):
    from .models import MultiAccountContext
    payload = _json_body(request)
    if not isinstance(payload, dict):
        return JsonResponse({'error': 'invalid_json'}, status=400)
    ctx, _ = MultiAccountContext.objects.get_or_create(user=request.user)
    if 'context_json' in payload:
        raw_ctx = payload['context_json']
        if not isinstance(raw_ctx, (dict, list)) or len(json.dumps(raw_ctx)) > 65536:
            return JsonResponse({'error': 'invalid_context_json'}, status=400)
        ctx.context_json = raw_ctx
        ctx.save(update_fields=['context_json', 'updated_at'])
    return JsonResponse({'user_id': request.user.id, 'context_json': ctx.context_json})


# ── Session management API (P2 T36) ───────────────────────────────


@login_required
@require_GET
def session_list_view(request):
    """List active sessions for the current user.

    Returns opaque session IDs (index-based) rather than real session keys.
    """
    from django.contrib.auth import HASH_SESSION_KEY
    from django.contrib.sessions.models import Session
    from django.utils.crypto import constant_time_compare
    sessions = Session.objects.filter(expire_date__gte=timezone.now())
    expected_hash = request.user.get_session_auth_hash()
    results = []
    # Build a temporary index → session_key mapping, stored server-side in
    # the request session so terminate_view can resolve the real key later.
    index_map = {}
    idx = 0
    for s in sessions.order_by('-expire_date'):
        try:
            data = s.get_decoded()
        except Exception:
            continue
        if data.get('_auth_user_id') != str(request.user.id):
            continue
        session_hash = data.get(HASH_SESSION_KEY)
        if not isinstance(session_hash, str) or not constant_time_compare(session_hash, expected_hash):
            continue
        idx += 1
        opaque_id = f'sid_{idx}'
        index_map[opaque_id] = s.session_key
        results.append({
            'session_id': opaque_id,
            'created': s.expire_date.strftime('%Y-%m-%d %H:%M'),
            'is_current': s.session_key == request.session.session_key,
        })
    # Stash the mapping in the current session so terminate_view can resolve
    request.session['_session_index_map'] = index_map
    return JsonResponse({'sessions': results})


@login_required
@require_http_methods(['POST'])
def session_terminate_view(request):
    """Terminate a specific session. Verifies session ownership before deleting."""
    from django.contrib.sessions.models import Session
    payload = _json_body(request)
    if not isinstance(payload, dict):
        return JsonResponse({'error': 'Invalid JSON payload'}, status=400)
    session_id = payload.get('session_id', '')

    if not isinstance(session_id, str) or not session_id:
        return JsonResponse({'error': 'session_id required'}, status=400)

    # Resolve opaque session_id → real session_key via server-side index map
    index_map = request.session.get('_session_index_map', {})
    real_key = index_map.get(session_id)

    if not real_key:
        return JsonResponse({'error': 'Session not found or not yours.'}, status=404)

    # Don't allow terminating current session via this endpoint
    current_key = request.session.session_key or ''
    if real_key == current_key:
        return JsonResponse({'error': 'Use logout to end current session'}, status=400)

    with transaction.atomic():
        user_id = request.user.pk
        get_user_model().objects.select_for_update().get(pk=user_id)
        if session_access(user_id, current_key).binding == REVOKED:
            return error_response('device_revoked', caller_session_revoked=True)
        target = Session.objects.filter(session_key=real_key).first()
        if target is None or target.get_decoded().get('_auth_user_id') != str(user_id):
            return JsonResponse({'error': 'Session not found or not yours.'}, status=404)
        end_device_session(user_id, real_key)
        target.delete()
        index_map.pop(session_id, None)
        request.session['_session_index_map'] = index_map
    return JsonResponse({'terminated': True})


# ── Profile sync events API (P2 T39) ──────────────────────────────


@login_required
@require_GET
def profile_updates_view(request):
    """Return recent profile update events for contacts."""
    from .models import UserProfileUpdateLog
    since = request.GET.get('since')
    contact_ids = set(
        Contact.objects.filter(models.Q(user=request.user) | models.Q(contact=request.user))
        .values_list('user_id', 'contact_id')
    )
    visible_user_ids = {request.user.id}
    for user_id, contact_id in contact_ids:
        visible_user_ids.add(contact_id if user_id == request.user.id else user_id)

    qs = UserProfileUpdateLog.objects.select_related('user').filter(
        user_id__in=visible_user_ids,
    ).order_by('-created_at')
    if since:
        from django.utils.dateparse import parse_datetime
        parsed_since = parse_datetime(since)
        if parsed_since is None:
            return JsonResponse({'error': 'invalid_since'}, status=400)
        qs = qs.filter(created_at__gt=parsed_since)
    qs = qs[:50]
    results = [{'id': e.id, 'user_id': e.user_id, 'username': e.user.username,
                'created_at': e.created_at.isoformat()} for e in qs]
    return JsonResponse({'updates': results})
