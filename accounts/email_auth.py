import logging
from datetime import timedelta
from ipaddress import ip_address
from secrets import randbelow, token_hex

from django.contrib.auth.decorators import login_required
from django.contrib.auth.models import User
from django.contrib.auth.views import PasswordResetView
from django.core.cache import cache
from django.core.mail import send_mail
from django.db import IntegrityError, transaction
from django.http import JsonResponse
from django.shortcuts import redirect, render
from django.urls import reverse_lazy
from django.utils import timezone
from django.utils.crypto import constant_time_compare, salted_hmac
from django.views.decorators.http import require_POST, require_http_methods

from .forms import EmailAddressForm, EmailCodeForm, VerifiedPasswordResetForm, normalize_email
from .models import EmailVerificationCode, UserProfile

LOGGER = logging.getLogger(__name__)
REGISTRATION = 'registration'
CODE_LIFETIME = timedelta(minutes=10)
CODE_ATTEMPTS = 5
INVALID_CODE = '验证码无效或已过期，请检查后重试。'
CODE_RESPONSE = '如果该地址可以验证，验证码将发送到你的邮箱，有效期 10 分钟。'


def _auth_digest(salt, value):
    return salted_hmac(salt, value, algorithm='sha256').hexdigest()


def _challenge_key(purpose, email):
    return _auth_digest('ichat-email-challenge', f'{purpose}\n{email}')


def _code_digest(key, nonce, code):
    return _auth_digest('ichat-email-code', f'{key}\n{nonce}\n{code}')


def _client_ip(request):
    try:
        peer = ip_address(request.META.get('REMOTE_ADDR', ''))
    except ValueError:
        return 'unknown'
    forwarded = request.META.get('HTTP_X_FORWARDED_FOR', '')
    if peer.is_loopback and forwarded:
        # Nginx appends its actual peer as the rightmost address.
        try:
            return str(ip_address(forwarded.rsplit(',', 1)[-1].strip()))
        except ValueError:
            pass
    return str(peer)


def _can_send(request, email, flow):
    client_key = 'auth-mail:ip:' + _auth_digest('ichat-mail-ip', _client_ip(request))
    if not cache.add(client_key, 1, timeout=10 * 60):
        try:
            if cache.incr(client_key) > 12:
                return False
        except ValueError:
            cache.add(client_key, 1, timeout=10 * 60)
    recipient_key = 'auth-mail:recipient:' + _auth_digest('ichat-mail-recipient', f'{flow}\n{email}')
    return cache.add(recipient_key, 1, timeout=60)


def _send_code(email, purpose):
    now = timezone.now()
    if cache.add('auth-mail:expire-codes', True, timeout=10 * 60):
        EmailVerificationCode.objects.filter(expires_at__lte=now).delete()

    key = _challenge_key(purpose, email)
    nonce = token_hex(16)
    code = f'{randbelow(1_000_000):06d}'
    EmailVerificationCode.objects.update_or_create(
        key=key,
        defaults={
            'nonce': nonce,
            'digest': _code_digest(key, nonce, code),
            'expires_at': now + CODE_LIFETIME,
            'attempts_remaining': CODE_ATTEMPTS,
        },
    )
    try:
        accepted = send_mail(
            'iChat Pro 邮箱验证码',
            f'你的 iChat Pro 邮箱验证码为 {code}。\n\n验证码在 10 分钟内有效。'
            '如果你没有发起此请求，可以忽略此邮件。',
            None,
            [email],
        ) == 1
    except OSError as error:
        LOGGER.warning('Verification email submission failed (%s)', type(error).__name__)
        accepted = False
    if not accepted:
        EmailVerificationCode.objects.filter(key=key, nonce=nonce).delete()
    return accepted


def consume_email_code(email, purpose, code):
    """Verify and consume within the caller's account-update transaction."""
    key = _challenge_key(purpose, email)
    challenge = (
        EmailVerificationCode.objects.select_for_update()
        .filter(key=key, expires_at__gt=timezone.now(), attempts_remaining__gt=0)
        .first()
    )
    if challenge is None:
        return False
    if not constant_time_compare(challenge.digest, _code_digest(key, challenge.nonce, code)):
        challenge.attempts_remaining -= 1
        challenge.save(update_fields=['attempts_remaining'])
        return False
    challenge.delete()
    return True


def _code_response(request, email, purpose, *, eligible=True):
    if not _can_send(request, email, purpose.partition(':')[0]):
        return JsonResponse({'message': '发送过于频繁，请稍后重试。'}, status=429)
    if eligible and not _send_code(email, purpose):
        return JsonResponse({'message': '邮件暂时无法发送，请稍后重试。'}, status=503)
    return JsonResponse({'message': CODE_RESPONSE})


@require_POST
def send_registration_code(request):
    if request.user.is_authenticated:
        return JsonResponse({'message': '你已经登录。'}, status=403)
    form = EmailAddressForm(request.POST)
    if not form.is_valid():
        return JsonResponse({'message': '请输入有效的邮箱地址。'}, status=400)
    email = form.cleaned_data['email']
    occupied = (
        User.objects.filter(email__iexact=email).exists()
        or UserProfile.objects.filter(verified_email=email).exists()
    )
    return _code_response(request, email, REGISTRATION, eligible=not occupied)


@login_required
@require_POST
def send_account_email_code(request):
    form = EmailAddressForm({'email': request.user.email})
    if not form.is_valid():
        return JsonResponse({'message': '此账号缺少有效的邮箱地址。'}, status=400)
    email = form.cleaned_data['email']
    if UserProfile.objects.filter(user=request.user, verified_email=email).exists():
        return JsonResponse({'message': '此邮箱已验证。'})
    return _code_response(request, email, f'account:{request.user.pk}')


@login_required
@require_http_methods(['GET', 'POST'])
def verify_account_email(request):
    address_form = EmailAddressForm({'email': request.user.email})
    email = address_form.cleaned_data['email'] if address_form.is_valid() else ''
    form = EmailCodeForm(request.POST if request.method == 'POST' else None)
    profile, _ = UserProfile.objects.get_or_create(user=request.user)
    verified = bool(email and profile.verified_email == email)

    if request.method == 'POST' and email and not verified and form.is_valid():
        try:
            with transaction.atomic():
                if not consume_email_code(email, f'account:{request.user.pk}', form.cleaned_data['code']):
                    form.add_error('code', INVALID_CODE)
                else:
                    profile.verified_email = email
                    profile.save(update_fields=['verified_email'])
                    return redirect('verify-account-email')
        except IntegrityError:
            form.add_error('code', '此邮箱已由另一个账号验证。')

    return render(request, 'pages/verify_account_email.html', {
        'email': email,
        'form': form,
        'verified': verified,
    })


class VerifiedPasswordResetView(PasswordResetView):
    form_class = VerifiedPasswordResetForm
    template_name = 'pages/password_reset.html'
    email_template_name = 'emails/password_reset.txt'
    subject_template_name = 'emails/password_reset_subject.txt'
    success_url = reverse_lazy('password_reset_done')
    extra_context = {'stage': 'request'}

    def form_valid(self, form):
        if not _can_send(self.request, normalize_email(form.cleaned_data['email']), 'password-reset'):
            return redirect(self.get_success_url())
        return super().form_valid(form)
