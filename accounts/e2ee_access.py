"""Live session authorization shared by HTTP, Channels and message writes."""

from dataclasses import dataclass

from django.conf import settings
from django.contrib.auth import HASH_SESSION_KEY, SESSION_KEY, get_user_model
from django.contrib.sessions.middleware import SessionMiddleware
from django.contrib.sessions.models import Session
from django.http import JsonResponse
from django.urls import Resolver404, resolve, reverse
from django.utils import timezone
from django.utils.cache import patch_vary_headers
from django.utils.crypto import constant_time_compare

from chat.errors import PayloadError, get_error

from .models import UserDeviceSession, UserKeyVault


BOUND_DEVICE = 'e2ee_bound_device_id'
UNBOUND = 'unbound_or_locked'
ACTIVE = 'bound_active'
REVOKED = 'bound_revoked'
LEGACY = 'legacy_v2'
V3_HEADER = 'X-iChat-E2EE-Cap'
BOOTSTRAP_NAMES = {
    'vault-status', 'vault-init', 'vault-unlock', 'vault-reset', 'vault-challenge',
    'device-register', 'device-attach', 'device-confirm-unlock', 'logout',
    'pairing-start', 'pairing-action', 'chat-preview', 'chat-preview-history',
}
BOOTSTRAP_EVENTS = {'connection.ready', 'connection.ping', 'connection.pong',
                    'device.session.bind', 'pairing.updated'}
PUBLIC_AUTH_NAMES = {
    'login', 'login-step', 'login-step-code',
    'qr-login-start', 'qr-login-status', 'qr-login-confirm',
    'register', 'register-email-code', 'register-check-password',
    'password_reset', 'password_reset_done', 'password_reset_confirm', 'password_reset_complete',
    'health_live', 'health_ready',
}
VAULT_READ_POST_NAMES = {'device-lookup', 'batch-public-keys'}


@dataclass(frozen=True)
class SessionAccess:
    mode: str
    binding: str
    device_session: UserDeviceSession | None = None


def session_access(user_id, session_key):
    session = Session.objects.filter(session_key=session_key, expire_date__gt=timezone.now()).first()
    if session is None:
        return SessionAccess(LEGACY, REVOKED)
    try:
        data = session.get_decoded()
    except Exception:
        return SessionAccess(LEGACY, REVOKED)
    if data.get(SESSION_KEY) != str(user_id):
        return SessionAccess(LEGACY, REVOKED)
    user = get_user_model().objects.filter(pk=user_id, is_active=True).only('pk', 'password', 'is_active').first()
    if user is None:
        return SessionAccess(LEGACY, REVOKED)
    session_hash = data.get(HASH_SESSION_KEY)
    if not isinstance(session_hash, str) or not constant_time_compare(session_hash, user.get_session_auth_hash()):
        return SessionAccess(LEGACY, REVOKED)
    marker = data.get(BOUND_DEVICE)
    binding = UserDeviceSession.objects.filter(session_key=session_key).select_related('device').first()
    if binding is None and marker:
        return SessionAccess(LEGACY, REVOKED)
    if binding and (binding.device.is_revoked or binding.device.user_id != user_id
                    or marker != binding.device.device_id):
        return SessionAccess(LEGACY, REVOKED)
    mode = UserKeyVault.objects.filter(user_id=user_id).values_list('account_mode', flat=True).first() or LEGACY
    return SessionAccess(mode, ACTIVE if binding and binding.is_vmk_unlocked else UNBOUND, binding)


def access_error(access, v3, *, bootstrap=False, sensitive=True, write=False, websocket=False, vault=False):
    if access.binding == REVOKED:
        return 'device_revoked'
    if bootstrap and access.binding == UNBOUND:
        return None
    if access.mode == UserKeyVault.Mode.ENFORCED and not v3 and (write or websocket):
        return 'unsupported_protocol_version'
    if sensitive and access.device_session and access.binding == UNBOUND and (
        vault or v3 or access.mode != UserKeyVault.Mode.COMPAT
    ):
        return 'device_vmk_locked'
    if sensitive and access.mode != LEGACY and v3 and access.binding == UNBOUND:
        return 'device_vmk_locked' if access.device_session else 'device_not_bound'
    if write and access.mode == LEGACY and v3 and access.binding == UNBOUND and settings.E2EE_V3_MANDATORY_SETUP:
        return 'vault_setup_required'
    return None


def unlocked_device_id(user_id, session_key):
    access = session_access(user_id, session_key)
    if access.binding == ACTIVE:
        return access.device_session.device.device_id


@dataclass(frozen=True)
class SessionContext:
    key: str | None
    v3: bool

    def write_error(self, user_id):
        return access_error(session_access(user_id, self.key), self.v3, write=True)

    def check_write(self, user_id):
        access = session_access(user_id, self.key)
        if code := access_error(access, self.v3, write=True):
            raise PayloadError(code, get_error(code).message)
        return access


def request_session(request):
    return SessionContext(request.session.session_key, request.headers.get(V3_HEADER) == 'v3')


def error_response(code, *, caller_session_revoked=False):
    error = get_error(code)
    response = JsonResponse({'error': error.code, 'detail': error.message}, status=error.http_status)
    if caller_session_revoked:
        response._caller_session_revoked = True
    return response


def logout_scope(request):
    fields = ('expected_user_id', 'expected_session_digest')
    if any(field in request.POST or field in request.GET for field in fields):
        return tuple(request.POST.get(field, request.GET.get(field)) for field in fields)
    return None


def select_entry_session(cookies):
    # The proxy overwrites X-IChat-Entry on HTTP and WebSocket handshakes.
    # Never fall back to the other origin's login when this one is signed out.
    name = settings.SESSION_COOKIE_NAME
    cookies.pop(name, None)
    if secondary := cookies.pop(name + '_secondary', None):
        cookies[name] = secondary


class EntryCookieMiddleware:
    """Run after Channels CookieMiddleware and before session resolution."""

    def __init__(self, inner):
        self.inner = inner

    async def __call__(self, scope, receive, send):
        if dict(scope['headers']).get(b'x-ichat-entry') == b'secondary':
            select_entry_session(scope['cookies'])
        return await self.inner(scope, receive, send)


class ScopedLogoutSessionMiddleware(SessionMiddleware):
    def process_request(self, request):
        request.secondary_entry = request.headers.get('X-IChat-Entry') == 'secondary'
        if request.secondary_entry:
            select_entry_session(request.COOKIES)
        super().process_request(request)

    def process_response(self, request, response):
        revoked_api = (
            request.path_info.startswith('/api/')
            and getattr(response, '_caller_session_revoked', False)
        )
        if revoked_api:
            # Use the cookie on the rejected request, even if Django cleared its in-memory session key.
            if old_key := request.COOKIES.get(settings.SESSION_COOKIE_NAME):
                request.session.delete(old_key)
        if revoked_api or getattr(request, '_scoped_logout', False) or (
            getattr(request, '_expired_session_login', False) and request.session.is_empty()
        ):
            # A delayed response must neither delete nor reissue the session cookie.
            patch_vary_headers(response, ('Cookie',))
            return response
        response = super().process_response(request, response)
        name = settings.SESSION_COOKIE_NAME
        if request.secondary_entry and name in response.cookies:
            # Preserve Django's cookie attributes, including expiry on logout.
            cookie = response.cookies.pop(name)
            cookie.set(name + '_secondary', cookie.value, cookie.coded_value)
            response.cookies[cookie.key] = cookie
        return response


class VaultAccessMiddleware:
    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        if request.path_info == reverse('logout') and logout_scope(request) is not None:
            request._scoped_logout = True
            return self.get_response(request)
        cookie = request.COOKIES.get(settings.SESSION_COOKIE_NAME)
        entry_key = request.session.session_key
        user = request.user
        if user.is_authenticated:
            context = request_session(request)
            access = session_access(user.pk, context.key)
            try:
                match = resolve(request.path_info)
            except Resolver404:
                match = None
            name = match.url_name if match else None
            vault_api = request.path_info.startswith('/api/keys/')
            chat_api = bool(match and match.func.__module__ == 'chat.views' and request.path_info.startswith('/api/'))
            # Upload has the vault-managed idempotency check under the owner lock.
            upload = name == 'upload-public-key'
            vault_write = vault_api and name not in BOOTSTRAP_NAMES and name not in VAULT_READ_POST_NAMES and not upload
            account_sensitive_write = name == 'session-terminate'
            code = access_error(
                access, context.v3, bootstrap=name in BOOTSTRAP_NAMES,
                sensitive=(vault_api or chat_api or account_sensitive_write) and not upload,
                vault=vault_api,
                write=(chat_api or upload or vault_write or account_sensitive_write)
                and request.method not in ('GET', 'HEAD', 'OPTIONS')
                and not (upload and access.mode != LEGACY),
            )
            if code == 'device_revoked' and not request.path_info.startswith('/api/'):
                request.session.flush()
            if code:
                return error_response(code, caller_session_revoked=code == 'device_revoked')
        elif cookie and entry_key:
            if not Session.objects.filter(session_key=entry_key, expire_date__gt=timezone.now()).exists():
                try:
                    match = resolve(request.path_info)
                except Resolver404:
                    match = None
                if (match and match.url_name in PUBLIC_AUTH_NAMES) or request.path_info == '/favicon.ico':
                    request._expired_session_login = True
                    return self.get_response(request)
                if not request.path_info.startswith('/api/'):
                    request.session.flush()
                return error_response('device_revoked', caller_session_revoked=True)
        return self.get_response(request)
