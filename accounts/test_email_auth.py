from datetime import timedelta
from smtplib import SMTPRecipientsRefused
from unittest.mock import patch
from urllib.parse import urlsplit

from django.contrib.auth.models import User
from django.core import mail
from django.core.cache import cache
from django.test import Client, TestCase, override_settings
from django.urls import reverse
from django.utils import timezone

from .models import EmailVerificationCode, UserProfile


@override_settings(EMAIL_LINK_ORIGIN='https://chat.example.test:8443')
class EmailAuthenticationTests(TestCase):
    address = 'account@example.test'
    code = '000042'
    signup = {
        'username': 'newmember',
        'password1': 'signup-example-8274',
        'password2': 'signup-example-8274',
    }

    def setUp(self):
        cache.clear()
        self.addCleanup(cache.clear)

    def _send_signup_code(self, email=None):
        with patch('accounts.email_auth.randbelow', return_value=42):
            return self.client.post(reverse('register-email-code'), {'email': email or self.address})

    def _register(self, **overrides):
        return self.client.post(reverse('register'), {
            **self.signup, 'email': self.address, 'code': self.code, **overrides,
        })

    def test_signup_verifies_address_and_consumes_code(self):
        response = self._send_signup_code('  ACCOUNT@Example.Test  ')
        self.assertEqual(response.status_code, 200)
        self.assertEqual(mail.outbox[0].to, [self.address])
        self.assertIn(self.code, mail.outbox[0].body)
        self.assertNotEqual(EmailVerificationCode.objects.get().digest, self.code)
        self.assertRedirects(self._register(email='ACCOUNT@Example.Test'), reverse('index'))
        user = User.objects.get(username=self.signup['username'])
        self.assertEqual(user.email, self.address)
        self.assertEqual(user.profile.verified_email, self.address)
        self.assertFalse(EmailVerificationCode.objects.exists())

    def test_code_is_required_and_bound_to_its_address(self):
        self._send_signup_code()
        self.assertContains(self._register(code=''), '请输入邮箱验证码')
        self.assertContains(self._register(email='different@example.test'), '验证码无效或已过期')
        self.assertFalse(User.objects.filter(username=self.signup['username']).exists())
        self.assertRedirects(self._register(), reverse('index'))

    def test_attempt_limit_and_expiry(self):
        self._send_signup_code()
        for _ in range(5):
            self.assertContains(self._register(code='000043'), '验证码无效或已过期')
        self.assertEqual(EmailVerificationCode.objects.get().attempts_remaining, 0)
        self.assertContains(self._register(), '验证码无效或已过期')

        EmailVerificationCode.objects.update(
            attempts_remaining=5, expires_at=timezone.now() - timedelta(seconds=1),
        )
        self.assertContains(self._register(), '验证码无效或已过期')
        self.assertFalse(User.objects.filter(username=self.signup['username']).exists())

    def test_per_recipient_cooldown(self):
        self.assertEqual(self._send_signup_code().status_code, 200)
        self.assertEqual(self._send_signup_code(self.address.upper()).status_code, 429)
        self.assertEqual(len(mail.outbox), 1)

    def test_email_request_requires_csrf(self):
        response = Client(enforce_csrf_checks=True).post(
            reverse('register-email-code'), {'email': self.address},
        )
        self.assertEqual(response.status_code, 403)

    def test_forwarded_header_cannot_reset_proxy_rate_limit(self):
        for number in range(13):
            response = self.client.post(
                reverse('register-email-code'),
                {'email': f'rate-{number}@example.test'},
                HTTP_X_FORWARDED_FOR=f'192.0.2.{number}, 198.51.100.21',
            )
            self.assertEqual(response.status_code, 200 if number < 12 else 429)
        self.assertEqual(len(mail.outbox), 12)

    def test_submission_failure_revokes_unsent_challenge(self):
        with patch('accounts.email_auth.send_mail', side_effect=SMTPRecipientsRefused({})):
            self.assertEqual(self._send_signup_code().status_code, 503)
        self.assertFalse(EmailVerificationCode.objects.exists())

    def test_password_reset_responds_identically_for_unverified_or_unknown_address(self):
        User.objects.create_user('legacy', self.address, 'legacy-test-secret-27')
        done = reverse('password_reset_done')
        for email in (self.address, 'unknown@example.test'):
            response = self.client.post(reverse('password_reset'), {'email': email})
            self.assertRedirects(response, done)
        self.assertEqual(len(mail.outbox), 0)

    def test_legacy_user_can_verify_their_current_email(self):
        user = User.objects.create_user('legacy', self.address, 'legacy-test-secret-27')
        self.client.force_login(user)
        with patch('accounts.email_auth.randbelow', return_value=42):
            response = self.client.post(reverse('account-email-code'), {'email': 'other@example.test'})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(mail.outbox[0].to, [self.address])
        page = reverse('verify-account-email')
        self.assertRedirects(self.client.post(page, {'code': self.code}), page)
        self.assertEqual(UserProfile.objects.get(user=user).verified_email, self.address)

    def test_password_reset_link_uses_public_origin_and_is_single_use(self):
        self.assertEqual(self._send_signup_code().status_code, 200)
        self.assertRedirects(self._register(), reverse('index'))
        user = User.objects.get(username=self.signup['username'])
        self.client.logout()
        mail.outbox.clear()

        response = self.client.post(reverse('password_reset'), {'email': self.address})
        self.assertRedirects(response, reverse('password_reset_done'))
        self.assertEqual(len(mail.outbox), 1)
        link = urlsplit(next(line for line in mail.outbox[0].body.splitlines() if line.startswith('https://')))
        self.assertEqual(link.netloc, 'chat.example.test:8443')
        form = self.client.get(link.path)
        self.assertEqual(form.status_code, 302)
        self.assertContains(self.client.get(form.url), '设置新密码')
        changed = self.client.post(form.url, {
            'new_password1': 'new-test-secret-951',
            'new_password2': 'new-test-secret-951',
        })
        self.assertRedirects(changed, reverse('password_reset_complete'))
        user.refresh_from_db()
        self.assertTrue(user.check_password('new-test-secret-951'))
        self.assertContains(self.client.get(link.path), '重置链接已失效')
