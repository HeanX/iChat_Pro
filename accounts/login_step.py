"""Optional email second step for password login.

Enrollment is explicit and verified: it is granted only through the
authenticated settings page after the current password plus a code emailed
to the account's verified address are both confirmed.  The second step
remains bound to the enrolled address across password changes. The legacy
``two_step_verification_enabled`` privacy flag is never treated as proof of
enrollment.  Between the password stage and the emailed-code stage the
login lives in an expiring, single-use pending state stored in the
(anonymous) session.  No secrets — passwords, codes, nonces, emails — are
ever logged by this module.
"""
import logging
from datetime import datetime, timedelta
from secrets import token_hex

from django.contrib import messages
from django.contrib.auth import login
from django.contrib.auth.decorators import login_required
from django.contrib.auth.models import User
from django.http import JsonResponse
from django.shortcuts import redirect, render
from django.utils import timezone
from django.utils.crypto import constant_time_compare, salted_hmac
from django.utils.http import url_has_allowed_host_and_scheme
from django.views.decorators.cache import never_cache
from django.views.decorators.http import require_http_methods, require_POST
from django.db import transaction

from .email_auth import CODE_RESPONSE, INVALID_CODE, _can_send, _send_code, consume_email_code
from .forms import EmailCodeForm, normalize_email
from .login_step_model import LoginStepEnrollment
from .models import UserProfile

LOGGER = logging.getLogger(__name__)

# Session keys for the two expiring, single-use pending states.
PENDING_KEY = 'login_step_pending'
SETTING_KEY = 'login_step_setting'
LOGIN_FLOW = 'login'
SETTING_FLOW = 'login-step-setting'
PENDING_LIFETIME = timedelta(minutes=10)

RATE_LIMITED = '发送过于频繁，请稍后重试。'
SEND_FAILED = '邮件暂时无法发送，请稍后重试。'
INVALID_STATE = '登录验证已失效，请重新登录。'
INVALID_SETTING_STATE = '验证已过期，请重新操作。'


def _binding_digest(value):
    """Salted digest so the session never stores the raw auth hash."""
    return salted_hmac('ichat-login-step-binding', value, algorithm='sha256').hexdigest()


def _challenge_purpose(flow, user_pk, nonce):
    """OTP purpose scoped to the user, the flow and the pending challenge."""
    return f'{flow}:{user_pk}:{nonce}'


def _safe_next_url(next_url, fallback='index'):
    if next_url and url_has_allowed_host_and_scheme(next_url, allowed_hosts=None):
        return next_url
    return fallback


def _mask_email(email):
    local, at, domain = email.partition('@')
    if not at or not local:
        return '已验证邮箱'
    return f'{local[:1]}***@{domain}'


def _verified_email(user):
    profile = getattr(user, 'profile', None)
    if profile is None:
        profile = UserProfile.objects.filter(user=user).first()
    if profile is None or not profile.verified_email:
        return ''
    return normalize_email(profile.verified_email) if normalize_email(user.email) == normalize_email(profile.verified_email) else ''


def _active_enrollment(user):
    """Return the enrollment row only when it is genuinely still in force."""
    enrollment = LoginStepEnrollment.objects.filter(user=user).first()
    if enrollment is None or not enrollment.enabled:
        return None
    return enrollment


def _store_pending(request, session_key, flow, user, next_url=''):
    nonce = token_hex(16)
    request.session[session_key] = {
        'flow': flow,
        'nonce': nonce,
        'user_pk': user.pk,
        'auth_digest': _binding_digest(user.password),
        'expires_at': (timezone.now() + PENDING_LIFETIME).isoformat(),
        'next': next_url or '',
    }
    return nonce


def _read_pending(request, session_key):
    """Return the pending state, or None once it is expired/invalid (popped)."""
    state = request.session.get(session_key)
    if not isinstance(state, dict) or not state.get('nonce'):
        return None
    try:
        expires_at = datetime.fromisoformat(str(state['expires_at']))
    except (KeyError, TypeError, ValueError):
        request.session.pop(session_key, None)
        return None
    if timezone.now() >= expires_at:
        request.session.pop(session_key, None)
        return None
    return state


def _pending_user(state):
    if state is None:
        return None
    return User.objects.filter(pk=state.get('user_pk'), is_active=True).first()


def _send_scoped_code(request, email, purpose):
    """Send an OTP through the shared, rate-limited email_auth helpers."""
    if not _can_send(request, email, purpose.partition(':')[0]):
        return 'rate-limited'
    if not _send_code(email, purpose):
        return 'failed'
    return 'sent'


def begin_login_step(request, user, safe_next_url=''):
    """Second-step hook called by the password login view.

    Returns None when the account has no active enrollment, so the caller
    can complete the normal password login.  Otherwise stores an expiring,
    single-use pending state in the session, emails an OTP scoped to the
    user/purpose/challenge to the enrolled verified address, and returns
    the response for the second-step page.
    """
    enrollment = _active_enrollment(user)
    if not user.is_active or enrollment is None:
        return None
    email = enrollment.verified_email
    nonce = _store_pending(request, PENDING_KEY, LOGIN_FLOW, user, safe_next_url)
    result = _send_scoped_code(request, email, _challenge_purpose(LOGIN_FLOW, user.pk, nonce))
    if result != 'sent':
        request.session['login_step_delivery_error'] = RATE_LIMITED if result == 'rate-limited' else SEND_FAILED
        LOGGER.warning('login step OTP delivery deferred for user %s (%s)', user.pk, result)
    return redirect('login-step')


@never_cache
@require_http_methods(['GET', 'POST'])
def login_step_view(request):
    if request.user.is_authenticated:
        return redirect('index')

    state = _read_pending(request, PENDING_KEY)
    user = _pending_user(state)
    enrollment = _active_enrollment(user) if user else None
    if (
        state is None
        or user is None
        or enrollment is None
        or state.get('flow') != LOGIN_FLOW
        or not constant_time_compare(state.get('auth_digest', ''), _binding_digest(user.password))
    ):
        request.session.pop(PENDING_KEY, None)
        messages.error(request, INVALID_STATE)
        return redirect('login')

    email = enrollment.verified_email
    form = EmailCodeForm(request.POST if request.method == 'POST' else None)
    if request.method == 'POST' and form.is_valid():
        with transaction.atomic():
            if not consume_email_code(
                email,
                _challenge_purpose(LOGIN_FLOW, user.pk, state['nonce']),
                form.cleaned_data['code'],
            ):
                form.add_error('code', INVALID_CODE)
            else:
                # The pending state is single-use: consume it before authenticating.
                request.session.pop(PENDING_KEY, None)
                login(request, user)
                request.session.pop("sync_login", None)
                messages.success(
                    request,
                    f'Welcome back, {user.get_short_name() or user.username}!',
                )
                return redirect(_safe_next_url(state.get('next', '')))

    return render(request, 'pages/login_step.html', {
        'mode': 'login',
        'delivery_error': request.session.pop('login_step_delivery_error', ''),
        'page_title': '登录第二步',
        'form': form,
        'email': _mask_email(email),
    })


@never_cache
@require_POST
def send_login_step_code(request):
    state = _read_pending(request, PENDING_KEY)
    user = _pending_user(state)
    enrollment = _active_enrollment(user) if user else None
    if state is None or user is None or enrollment is None or state.get('flow') != LOGIN_FLOW:
        return JsonResponse({'message': INVALID_STATE}, status=403)
    email = enrollment.verified_email
    result = _send_scoped_code(request, email, _challenge_purpose(LOGIN_FLOW, user.pk, state['nonce']))
    if result == 'rate-limited':
        return JsonResponse({'message': RATE_LIMITED}, status=429)
    if result == 'failed':
        return JsonResponse({'message': SEND_FAILED}, status=503)
    return JsonResponse({'message': CODE_RESPONSE})


@login_required
@never_cache
@require_http_methods(['GET', 'POST'])
def login_step_settings_view(request):
    profile, _ = UserProfile.objects.get_or_create(user=request.user)
    enrollment, _ = LoginStepEnrollment.objects.get_or_create(user=request.user)
    email = _verified_email(request.user)
    active = _active_enrollment(request.user) is not None
    state = _read_pending(request, SETTING_KEY)
    if state is not None and state.get('user_pk') != request.user.pk:
        state = None
    form = EmailCodeForm(request.POST if request.method == 'POST' else None)
    password_error = ''

    if request.method == 'POST':
        action = request.POST.get('action', '')
        if action == 'begin':
            desired = request.POST.get('desired', 'enable')
            password = request.POST.get('password', '')
            send_to = enrollment.verified_email if enrollment.enabled else email
            if desired not in ('enable', 'disable'):
                password_error = '无效的操作。'
            elif desired == 'enable' and active:
                password_error = '登录第二步已开启。'
            elif not request.user.check_password(password):
                password_error = '当前密码不正确。'
            elif desired == 'disable' and not enrollment.enabled:
                password_error = '登录第二步尚未开启。'
            elif desired == 'enable' and not email:
                password_error = '请先验证邮箱后再开启登录第二步。'
            elif not send_to:
                password_error = '当前账号缺少可用的已验证邮箱。'
            else:
                nonce = _store_pending(request, SETTING_KEY, desired, request.user)
                result = _send_scoped_code(
                    request, send_to, _challenge_purpose(SETTING_FLOW, request.user.pk, nonce),
                )
                if result == 'rate-limited':
                    request.session.pop(SETTING_KEY, None)
                    messages.error(request, RATE_LIMITED)
                elif result == 'failed':
                    request.session.pop(SETTING_KEY, None)
                    messages.error(request, SEND_FAILED)
                else:
                    return redirect('login-step-settings')
        elif action == 'confirm' and state is not None and form.is_valid():
            expected_state = (
                (state.get('flow') == 'enable' and not active)
                or (state.get('flow') == 'disable' and enrollment.enabled)
            )
            if (not expected_state
                    or not constant_time_compare(state.get('auth_digest', ''), _binding_digest(request.user.password))):
                request.session.pop(SETTING_KEY, None)
                messages.error(request, INVALID_SETTING_STATE)
                return redirect('login-step-settings')
            send_to = enrollment.verified_email if enrollment.enabled else email
            with transaction.atomic():
                if not consume_email_code(
                    send_to,
                    _challenge_purpose(SETTING_FLOW, request.user.pk, state['nonce']),
                    form.cleaned_data['code'],
                ):
                    form.add_error('code', INVALID_CODE)
                else:
                    if state.get('flow') == 'enable':
                        enrollment.enabled = True
                        enrollment.verified_email = email
                        enrollment.save(
                            update_fields=['enabled', 'verified_email', 'updated_at'],
                        )
                        messages.success(request, '登录第二步已开启。')
                    else:
                        enrollment.enabled = False
                        enrollment.save(update_fields=['enabled', 'updated_at'])
                        messages.success(request, '登录第二步已关闭。')
                    request.session.pop(SETTING_KEY, None)
                    return redirect('login-step-settings')
        elif action == 'confirm' and state is None:
            messages.error(request, INVALID_SETTING_STATE)
            return redirect('login-step-settings')
        elif action == 'cancel':
            request.session.pop(SETTING_KEY, None)
            return redirect('login-step-settings')

    state = _read_pending(request, SETTING_KEY)
    stage = 'pending' if state is not None else 'idle'
    desired = state.get('flow') if state else ''
    if desired not in ('enable', 'disable'):
        desired = 'disable' if active else 'enable'

    return render(request, 'pages/login_step.html', {
        'mode': 'settings',
        'page_title': '登录第二步设置',
        'stage': stage,
        'desired': desired,
        'form': form,
        'password_error': password_error,
        'email': enrollment.verified_email if active else email,
        'enrollment_enabled': enrollment.enabled,
        'enrollment_active': active,
    })


@login_required
@never_cache
@require_POST
def send_login_step_setting_code(request):
    state = _read_pending(request, SETTING_KEY)
    if state is None or state.get('user_pk') != request.user.pk:
        return JsonResponse({'message': INVALID_SETTING_STATE}, status=403)
    email = _verified_email(request.user)
    enrollment = LoginStepEnrollment.objects.filter(user=request.user).first()
    send_to = enrollment.verified_email if enrollment and enrollment.enabled else email
    if not send_to:
        return JsonResponse({'message': INVALID_SETTING_STATE}, status=403)
    result = _send_scoped_code(
        request, send_to, _challenge_purpose(SETTING_FLOW, request.user.pk, state['nonce']),
    )
    if result == 'rate-limited':
        return JsonResponse({'message': RATE_LIMITED}, status=429)
    if result == 'failed':
        return JsonResponse({'message': SEND_FAILED}, status=503)
    return JsonResponse({'message': CODE_RESPONSE})
