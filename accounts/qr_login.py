"""Cross-device sign-in using an approval and the originating browser session."""

import base64
import hashlib
import secrets
from datetime import timedelta
from io import BytesIO
from urllib.parse import urlencode, urlsplit

import qrcode
from django.conf import settings
from django.contrib.auth import login
from django.core.cache import cache
from django.http import JsonResponse
from django.shortcuts import redirect, render
from django.urls import reverse
from django.utils import timezone
from django.utils.crypto import constant_time_compare
from django.views.decorators.cache import never_cache
from django.views.decorators.http import require_http_methods, require_POST

from .e2ee_vault import mark_sync_login
from .e2ee_access import ACTIVE, session_access
from .models import QRLoginChallenge, UserDeviceSession
from .views import _safe_next_url


QR_LIFETIME_SECONDS = 120
TOKEN_LENGTH = 43  # Number of URL-safe characters produced from 32 random bytes.


def _digest(value):
    return hashlib.sha256(value.encode('utf-8')).hexdigest()


def _comparison_code(token):
    return f'{int(_digest(token)[:12], 16) % 1_000_000:06d}'


def _scan_url(request, token):
    path = reverse('qr-login-confirm', args=[token])
    url = request.build_absolute_uri(path)
    # Both HTTPS listeners share the challenge store. The installed Android
    # scanner validates the exact primary origin before opening confirmation.
    # Only the confirmation link changes, polling stays on the issuing entry.
    internal = urlsplit(url)
    if getattr(request, 'secondary_entry', False) and internal.scheme == 'https':
        primary = f'https://{internal.hostname}:8443'
        if primary in settings.CSRF_TRUSTED_ORIGINS:
            return f'{primary}{path}'
    # The deployed proxy can forward Host without its external port.
    # Django also accepts HTTPS POSTs with a trusted Referer and no Origin.
    visible_url = request.headers.get('Origin') or request.headers.get('Referer', '')
    try:
        external = urlsplit(visible_url)
    except ValueError:
        return url
    origin = f'{external.scheme}://{external.netloc}'
    if origin in settings.CSRF_TRUSTED_ORIGINS:
        if external.scheme == internal.scheme and external.hostname == internal.hostname:
            return f'{origin}{path}'
    return url


def _authenticated_response(request):
    target = _safe_next_url(request.POST.get('next'), fallback=reverse('index'))
    return JsonResponse({'status': 'authenticated', 'redirect': target})


def _expired_response():
    return JsonResponse({'status': 'expired'}, status=410)


@never_cache
@require_POST
def start(request):
    if request.user.is_authenticated:
        return _authenticated_response(request)

    if request.session.session_key is None:
        request.session.create()

    now = timezone.now()
    token = secrets.token_urlsafe(32)
    QRLoginChallenge.objects.filter(expires_at__lte=now).delete()
    # Refreshing a browser replaces its previous code in one database write.
    QRLoginChallenge.objects.bulk_create(
        [
            QRLoginChallenge(
                browser_digest=_digest(request.session.session_key),
                token_digest=_digest(token),
                expires_at=now + timedelta(seconds=QR_LIFETIME_SECONDS),
            ),
        ],
        update_conflicts=True,
        unique_fields=['browser_digest'],
        update_fields=['token_digest', 'expires_at', 'approved_user', 'approved_auth_hash'],
    )

    png = BytesIO()
    qrcode.make(_scan_url(request, token)).save(png, format='PNG')
    image = base64.b64encode(png.getvalue()).decode('ascii')
    return JsonResponse({
        'status': 'pending',
        'token': token,
        'image': f'data:image/png;base64,{image}',
        'code': _comparison_code(token),
        'expires_in': QR_LIFETIME_SECONDS,
    })


@never_cache
@require_http_methods(['GET', 'POST'])
def confirm(request, token):
    challenge = QRLoginChallenge.objects.filter(
        token_digest=_digest(token), expires_at__gt=timezone.now(),
    )
    if len(token) != TOKEN_LENGTH or not challenge.exists():
        return render(request, 'pages/qr_login_confirm.html', {'state': 'expired'}, status=410)

    if not request.user.is_authenticated:
        query = urlencode({'next': request.path, 'mode': 'password'})
        return redirect(f"{reverse('login')}?{query}")

    if request.method == 'GET':
        return render(request, 'pages/qr_login_confirm.html', {
            'state': 'confirm',
            'code': _comparison_code(token),
        })

    # A scan or preview only opens the page. Approval requires a CSRF-protected POST.
    approved = challenge.filter(approved_user__isnull=True).update(
        approved_user=request.user,
        approved_auth_hash=request.user.get_session_auth_hash(),
    )
    if approved:
        access = session_access(request.user.pk, request.session.session_key)
        if access.binding == ACTIVE:
            cache.set('qr-sync:' + _digest(token), access.device_session.pk, QR_LIFETIME_SECONDS)
    if approved or challenge.filter(approved_user=request.user).exists():
        return render(request, 'pages/qr_login_confirm.html', {'state': 'approved'})
    return render(request, 'pages/qr_login_confirm.html', {'state': 'expired'}, status=410)


@never_cache
@require_POST
def status(request):
    if request.user.is_authenticated:
        return _authenticated_response(request)

    browser_key = request.session.session_key
    token = request.POST.get('token', '')
    if not browser_key or len(token) != TOKEN_LENGTH:
        return _expired_response()

    challenges = QRLoginChallenge.objects.filter(
        browser_digest=_digest(browser_key), token_digest=_digest(token),
    )
    challenge = challenges.filter(expires_at__gt=timezone.now()).select_related('approved_user').first()
    if challenge is None:
        return _expired_response()
    account = challenge.approved_user
    if account is None:
        return JsonResponse({'status': 'pending'})
    if not account.is_active or not constant_time_compare(
        challenge.approved_auth_hash, account.get_session_auth_hash(),
    ):
        challenges.delete()
        return _expired_response()

    # Only the first poll from the original browser can redeem the approval.
    redeemed, _ = challenges.filter(
        approved_user=account, expires_at__gt=timezone.now(),
    ).delete()
    if not redeemed:
        return _expired_response()

    login(request, account)
    # A signed-in but locked scanner authorizes login only. A cache miss
    # falls back to explicit pairing, with no impact on the login itself.
    approval_key = 'qr-sync:' + challenge.token_digest
    binding = cache.get(approval_key)
    cache.delete(approval_key)
    if binding and UserDeviceSession.objects.filter(
        pk=binding, device__user=account, is_vmk_unlocked=True, device__is_revoked=False,
    ).exists():
        mark_sync_login(request, account)
    request.session.set_expiry(None if request.POST.get('remember_me') == '1' else 0)
    return _authenticated_response(request)
