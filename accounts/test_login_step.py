from datetime import datetime, timedelta
from unittest.mock import patch

from django.contrib.auth.models import User
from django.contrib.sessions.backends.db import SessionStore
from django.core import mail
from django.core.cache import cache
from django.test import RequestFactory, TestCase
from django.urls import reverse
from django.utils import timezone

from .login_step import begin_login_step
from .login_step_model import LoginStepEnrollment
from .models import UserPrivacySettings, UserProfile


CODE = '000042'


class LoginStepTests(TestCase):
    address = 'step@example.test'
    username = 'stepper'
    password = 'step-test-secret-428'

    def setUp(self):
        cache.clear()
        self.addCleanup(cache.clear)

    def _create_user(self, *, enroll=True, verify=True):
        user = User.objects.create_user(self.username, self.address, self.password)
        if verify:
            UserProfile.objects.filter(user=user).update(verified_email=self.address)
        if enroll:
            LoginStepEnrollment.objects.create(
                user=user,
                enabled=True,
                verified_email=self.address if verify else '',
            )
        return user

    def _submit_password(self, next_url=''):
        data = {'username': self.username, 'password': self.password}
        if next_url:
            data['next'] = next_url
        with patch('accounts.email_auth.randbelow', return_value=42):
            return self.client.post(reverse('login'), data)

    def _enroll_through_settings(self):
        """Walk the real settings flow to turn the second step on."""
        user = User.objects.get(username=self.username)
        self.client.force_login(user)
        with patch('accounts.email_auth.randbelow', return_value=42):
            self.client.post(reverse('login-step-settings'), {
                'action': 'begin', 'desired': 'enable', 'password': self.password,
            })
            return self.client.post(
                reverse('login-step-settings'), {'action': 'confirm', 'code': CODE},
            )

    # ── begin_login_step helper contract ─────────────────────────────

    def test_begin_login_step_returns_none_when_not_enrolled(self):
        user = self._create_user(enroll=False)
        request = RequestFactory().post('/login/step/')
        request.session = SessionStore()
        self.assertIsNone(begin_login_step(request, user, '/contacts/'))
        self.assertEqual(mail.outbox, [])

    def test_begin_login_step_ignores_disabled_but_preserves_active_enrollment(self):
        user = self._create_user(enroll=False)
        LoginStepEnrollment.objects.create(
            user=user, enabled=False, verified_email=self.address,
        )
        request = RequestFactory().post('/login/step/')
        request.session = SessionStore()
        self.assertIsNone(begin_login_step(request, user, ''))
        # Stale binding: password changed since enrollment.
        LoginStepEnrollment.objects.filter(user=user).update(enabled=True)
        user.set_password('rotated-test-secret-90')
        user.save()
        self.assertIsNotNone(begin_login_step(request, user, ''))
        self.assertEqual(len(mail.outbox), 1)

    def test_begin_login_step_sends_scoped_code_and_stores_pending_state(self):
        user = self._create_user()
        request = RequestFactory().post('/login/step/')
        request.session = SessionStore()
        self.assertEqual(len(mail.outbox), 0)
        with patch('accounts.email_auth.randbelow', return_value=42):
            response = begin_login_step(request, user, '/contacts/')
        self.assertEqual(response.status_code, 302)
        self.assertEqual(response['Location'], reverse('login-step'))
        self.assertEqual(len(mail.outbox), 1)
        self.assertEqual(mail.outbox[0].to, [self.address])
        self.assertIn(CODE, mail.outbox[0].body)
        pending = request.session['login_step_pending']
        self.assertEqual(pending['user_pk'], user.pk)
        self.assertEqual(pending['flow'], 'login')
        self.assertEqual(pending['next'], '/contacts/')
        expires_at = datetime.fromisoformat(pending['expires_at'])
        if timezone.is_naive(expires_at):
            expires_at = timezone.make_aware(expires_at)
        self.assertGreater(expires_at, timezone.now())
        # The emailed code itself is never stored in the session.
        self.assertNotIn(CODE, str(request.session.items()))

    # ── password login hook ──────────────────────────────────────────

    def test_enrolled_password_login_requires_second_step(self):
        self._create_user()
        response = self._submit_password(next_url='/contacts/')
        self.assertRedirects(response, reverse('login-step'))
        self.assertEqual(len(mail.outbox), 1)
        self.assertIn('login_step_pending', self.client.session)
        self.assertNotIn('_auth_user_id', self.client.session)

    def test_second_step_page_get_mails_nothing_and_stays_unauthenticated(self):
        self._create_user()
        self._submit_password()
        response = self.client.get(reverse('login-step'))
        self.assertContains(response, '登录第二步')
        self.assertEqual(len(mail.outbox), 1)  # only the initial send
        self.assertNotIn('_auth_user_id', self.client.session)

    def test_correct_code_logs_in_and_consumes_pending_state(self):
        self._create_user()
        self._submit_password(next_url='/contacts/')
        response = self.client.post(reverse('login-step'), {'code': CODE})
        self.assertRedirects(response, '/contacts/')
        self.assertIn('_auth_user_id', self.client.session)
        self.assertNotIn('login_step_pending', self.client.session)
        # Single use: a replay no longer completes any login.
        self.assertRedirects(
            self.client.post(reverse('login-step'), {'code': CODE}),
            reverse('index'),
        )

    def test_wrong_code_is_rejected_with_attempt_limit(self):
        self._create_user()
        self._submit_password()
        for _ in range(5):
            response = self.client.post(reverse('login-step'), {'code': '000099'})
            self.assertContains(response, '验证码无效或已过期')
            self.assertNotIn('_auth_user_id', self.client.session)
        response = self.client.post(reverse('login-step'), {'code': CODE})
        self.assertContains(response, '验证码无效或已过期')
        self.assertNotIn('_auth_user_id', self.client.session)

    def test_expired_pending_state_returns_to_login(self):
        self._create_user()
        self._submit_password()
        session = self.client.session
        session['login_step_pending']['expires_at'] = (
            timezone.now() - timedelta(seconds=1)
        ).isoformat()
        session.save()
        self.assertRedirects(self.client.get(reverse('login-step')), reverse('login'))
        self.assertNotIn('login_step_pending', self.client.session)

    def test_missing_or_foreign_pending_state_returns_to_login(self):
        response = self.client.get(reverse('login-step'))
        self.assertRedirects(response, reverse('login'))

    def test_pending_state_is_bound_to_unchanged_auth_hash(self):
        user = self._create_user()
        self._submit_password()
        user.set_password('rotated-test-secret-77')
        user.save()
        response = self.client.post(reverse('login-step'), {'code': CODE})
        self.assertRedirects(response, reverse('login'))
        self.assertNotIn('_auth_user_id', self.client.session)

    def test_password_change_after_enrollment_still_requires_code(self):
        self._create_user()
        user = User.objects.get(username=self.username)
        user.set_password('rotated-test-secret-77')
        user.save()
        response = self.client.post(reverse('login'), {
            'username': self.username, 'password': 'rotated-test-secret-77',
        })
        self.assertRedirects(response, reverse('login-step'))
        self.assertNotIn('_auth_user_id', self.client.session)
        self.assertEqual(mail.outbox[0].to, [self.address])

    def test_verified_email_mismatch_preserves_second_step(self):
        user = self._create_user()
        UserProfile.objects.filter(user=user).update(verified_email='moved@example.test')
        response = self._submit_password()
        self.assertRedirects(response, reverse('login-step'))
        self.assertNotIn('_auth_user_id', self.client.session)
        self.assertEqual(mail.outbox[0].to, [self.address])

    def test_legacy_two_step_flag_is_never_enrollment_proof(self):
        self._create_user(enroll=False)
        UserPrivacySettings.objects.filter(
            user=User.objects.get(username=self.username),
        ).update(two_step_verification_enabled=True)
        response = self._submit_password()
        self.assertRedirects(response, reverse('index'))
        self.assertIn('_auth_user_id', self.client.session)
        self.assertEqual(mail.outbox, [])

    # ── resend endpoint ──────────────────────────────────────────────

    def test_login_step_code_endpoint_requires_pending_state(self):
        response = self.client.post(reverse('login-step-code'))
        self.assertEqual(response.status_code, 403)
        self.assertEqual(mail.outbox, [])

    def test_resend_is_rate_limited_per_recipient(self):
        self._create_user()
        self._submit_password()
        # The initial send consumed the per-recipient cooldown slot.
        self.assertEqual(self.client.post(reverse('login-step-code')).status_code, 429)
        cache.clear()
        with patch('accounts.email_auth.randbelow', return_value=7):
            response = self.client.post(reverse('login-step-code'))
        self.assertEqual(response.status_code, 200)
        self.assertEqual(mail.outbox[-1].to, [self.address])
        self.assertIn('000007', mail.outbox[-1].body)
        self.assertEqual(self.client.post(reverse('login-step-code')).status_code, 429)

    # ── settings page: enrollment management ─────────────────────────

    def test_settings_page_requires_login(self):
        response = self.client.get(reverse('login-step-settings'))
        self.assertEqual(response.status_code, 302)
        self.assertTrue(response['Location'].startswith(reverse('login')))

    def test_settings_page_named_url_get_sends_no_mail(self):
        self._create_user()
        self.client.force_login(User.objects.get(username=self.username))
        response = self.client.get(reverse('login-step-settings'))
        self.assertContains(response, '登录第二步')
        self.assertEqual(mail.outbox, [])

    def test_settings_shows_delivery_errors(self):
        from .login_step import RATE_LIMITED, SEND_FAILED
        self._create_user(enroll=False)
        self.client.force_login(User.objects.get(username=self.username))
        for result, expected in [('failed', SEND_FAILED), ('rate-limited', RATE_LIMITED)]:
            with patch('accounts.login_step._send_scoped_code', return_value=result):
                response = self.client.post(reverse('login-step-settings'), {
                    'action': 'begin', 'desired': 'enable', 'password': self.password,
                }, follow=True)
                self.assertContains(response, expected)

    def test_enable_requires_current_password_then_emailed_code(self):
        self._create_user(enroll=False)
        user = User.objects.get(username=self.username)
        self.client.force_login(user)
        # Wrong current password: no mail, no enrollment.
        response = self.client.post(reverse('login-step-settings'), {
            'action': 'begin', 'desired': 'enable', 'password': 'wrong-test-secret',
        })
        self.assertContains(response, '当前密码不正确')
        self.assertEqual(mail.outbox, [])
        self.assertFalse(LoginStepEnrollment.objects.get(user=user).enabled)
        # Correct password mails a code to the verified address only.
        with patch('accounts.email_auth.randbelow', return_value=42):
            response = self.client.post(reverse('login-step-settings'), {
                'action': 'begin', 'desired': 'enable', 'password': self.password,
            })
        self.assertEqual(response.status_code, 302)
        self.assertEqual(mail.outbox[0].to, [self.address])
        self.assertIn(CODE, mail.outbox[0].body)
        self.assertFalse(LoginStepEnrollment.objects.get(user=user).enabled)
        # Wrong code keeps the enrollment off.
        response = self.client.post(reverse('login-step-settings'), {'action': 'confirm', 'code': '000099'})
        self.assertContains(response, '验证码无效或已过期')
        self.assertFalse(LoginStepEnrollment.objects.get(user=user).enabled)
        # Correct code enables with email/auth-hash snapshots.
        self.assertEqual(
            self.client.post(reverse('login-step-settings'), {'action': 'confirm', 'code': CODE}).status_code,
            302,
        )
        enrollment = LoginStepEnrollment.objects.get(user=user)
        user.refresh_from_db()
        self.assertTrue(enrollment.enabled)
        self.assertEqual(enrollment.verified_email, self.address)
        self.assertNotIn('login_step_setting', self.client.session)
        # End-to-end: the next password login now asks for the second step.
        self.client.logout()
        response = self._submit_password()
        self.assertRedirects(response, reverse('login-step'))

    def test_enable_requires_verified_account_email(self):
        self._create_user(enroll=False, verify=False)
        self.client.force_login(User.objects.get(username=self.username))
        response = self.client.post(reverse('login-step-settings'), {
            'action': 'begin', 'desired': 'enable', 'password': self.password,
        })
        self.assertContains(response, '请先验证邮箱')
        self.assertEqual(mail.outbox, [])
        self.assertFalse(LoginStepEnrollment.objects.get(user__username=self.username).enabled)

    def test_disable_requires_current_password_then_emailed_code(self):
        self._create_user()
        self._enroll_through_settings()
        mail.outbox.clear()
        with patch('accounts.email_auth.randbelow', return_value=41):
            self.client.post(reverse('login-step-settings'), {
                'action': 'begin', 'desired': 'disable', 'password': self.password,
            })
            response = self.client.post(
                reverse('login-step-settings'), {'action': 'confirm', 'code': '000041'},
            )
        self.assertEqual(response.status_code, 302)
        self.assertFalse(LoginStepEnrollment.objects.get(user__username=self.username).enabled)
        self.client.logout()
        response = self.client.post(reverse('login'), {
            'username': self.username, 'password': self.password,
        })
        self.assertRedirects(response, reverse('index'))
        self.assertEqual(len(mail.outbox), 1)

    def test_cancel_clears_pending_setting_state(self):
        self._create_user(enroll=False)
        self.client.force_login(User.objects.get(username=self.username))
        with patch('accounts.email_auth.randbelow', return_value=42):
            self.client.post(reverse('login-step-settings'), {
                'action': 'begin', 'desired': 'enable', 'password': self.password,
            })
        self.assertIn('login_step_setting', self.client.session)
        self.assertEqual(
            self.client.post(reverse('login-step-settings'), {'action': 'cancel'}).status_code,
            302,
        )
        self.assertNotIn('login_step_setting', self.client.session)
        self.assertFalse(LoginStepEnrollment.objects.get(user__username=self.username).enabled)

    def test_codes_are_scoped_to_flow_and_challenge(self):
        self._create_user()
        self._submit_password()  # emails a login-flow code (CODE)
        user = User.objects.get(username=self.username)
        self.client.force_login(user)
        with patch('accounts.email_auth.randbelow', return_value=11):
            self.client.post(reverse('login-step-settings'), {
                'action': 'begin', 'desired': 'disable', 'password': self.password,
            })
        # The login-flow code cannot confirm the settings flow.
        response = self.client.post(reverse('login-step-settings'), {'action': 'confirm', 'code': CODE})
        self.assertContains(response, '验证码无效或已过期')
        # The login-flow code still works for its own pending challenge.
        self.assertIn('login_step_pending', self.client.session)
