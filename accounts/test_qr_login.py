from datetime import timedelta
from urllib.parse import parse_qs, urlsplit
from unittest.mock import patch

import qrcode
from django.conf import settings
from django.contrib.auth import SESSION_KEY
from django.contrib.auth.hashers import make_password
from django.contrib.auth.models import User
from django.test import Client, TestCase, override_settings
from django.urls import reverse
from django.utils import timezone

from .models import QRLoginChallenge


class QRLoginTests(TestCase):
    @classmethod
    def setUpTestData(cls):
        cls.account = User.objects.create_user('demo_alice', password='demo-password')

    def setUp(self):
        self.login_url = reverse('login')
        self.start_url = reverse('qr-login-start')
        self.status_url = reverse('qr-login-status')
        self.desktop = Client(enforce_csrf_checks=True)
        self.desktop.get(self.login_url)

    def post(self, browser, url, data=None, *, headers=None):
        return browser.post(url, data or {}, headers={
            'x-csrftoken': browser.cookies[settings.CSRF_COOKIE_NAME].value,
            **(headers or {}),
        })

    def start(self):
        response = self.post(self.desktop, self.start_url)
        self.assertEqual(response.status_code, 200)
        return response.json()

    def signed_in_phone(self, confirm_url):
        phone = Client(enforce_csrf_checks=True)
        phone.force_login(self.account)
        response = phone.get(confirm_url)
        self.assertEqual(response.status_code, 200)
        return phone, response

    def test_scanning_then_approving_signs_in_only_the_original_browser(self):
        challenge = self.start()
        token = challenge['token']
        self.assertTrue(challenge['image'].startswith('data:image/png;base64,'))
        self.assertEqual(len(challenge['code']), 6)
        original_session_key = self.desktop.session.session_key
        confirm_url = reverse('qr-login-confirm', args=[token])
        phone, confirmation = self.signed_in_phone(confirm_url)
        self.assertContains(confirmation, challenge['code'])
        self.assertContains(confirmation, self.account.username)
        self.assertIn('no-store', confirmation.headers['Cache-Control'])

        pending = self.post(self.desktop, self.status_url, {'token': token})
        self.assertEqual(pending.json(), {'status': 'pending'})
        self.assertNotIn(SESSION_KEY, self.desktop.session)
        self.assertContains(self.post(phone, confirm_url), '已确认登录')

        other_browser = Client(enforce_csrf_checks=True)
        other_browser.get(self.login_url)
        self.post(other_browser, self.start_url)
        self.assertEqual(self.post(other_browser, self.status_url, {'token': token}).status_code, 410)

        result = self.post(self.desktop, self.status_url, {
            'token': token,
            'remember_me': '0',
            'next': reverse('contacts'),
        })
        self.assertEqual(result.json(), {'status': 'authenticated', 'redirect': reverse('contacts')})
        self.assertEqual(self.desktop.session[SESSION_KEY], str(self.account.pk))
        self.assertNotEqual(self.desktop.session.session_key, original_session_key)
        self.assertNotIn('sync_login', self.desktop.session)
        self.assertTrue(self.desktop.session.get_expire_at_browser_close())
        self.assertNotIn(SESSION_KEY, other_browser.session)
        self.assertEqual(self.desktop.get(reverse('api-profile-me')).status_code, 200)
        self.assertEqual(phone.get(confirm_url).status_code, 410)

    def test_a_signed_out_phone_logs_in_before_it_can_confirm(self):
        token = self.start()['token']
        confirm_url = reverse('qr-login-confirm', args=[token])
        phone = Client(enforce_csrf_checks=True)
        response = phone.get(confirm_url)
        self.assertEqual(response.status_code, 302)
        self.assertEqual(parse_qs(urlsplit(response.url).query), {
            'next': [confirm_url],
            'mode': ['password'],
        })
        self.assertContains(phone.get(response.url), '请先登录，再确认另一台设备的扫码请求。')

        credentials = {'username': self.account.username, 'next': confirm_url, 'mode': 'password'}
        failed = self.post(phone, self.login_url, {**credentials, 'password': 'incorrect'})
        self.assertContains(failed, f'name="next" value="{confirm_url}"')
        self.assertNotIn(SESSION_KEY, phone.session)
        signed_in = self.post(phone, self.login_url, {**credentials, 'password': 'demo-password'})
        self.assertRedirects(signed_in, confirm_url)
        self.assertEqual(self.post(self.desktop, self.status_url, {'token': token}).json()['status'], 'pending')
        self.assertContains(self.post(phone, confirm_url), '已确认登录')
        result = self.post(self.desktop, self.status_url, {
            'token': token,
            'remember_me': '1',
            'next': 'https://example.invalid/',
        })
        self.assertEqual(result.json(), {'status': 'authenticated', 'redirect': reverse('index')})
        self.assertFalse(self.desktop.session.get_expire_at_browser_close())

    def test_refresh_replaces_an_approved_code_and_rejects_the_old_one(self):
        old = self.start()
        old_url = reverse('qr-login-confirm', args=[old['token']])
        phone, _ = self.signed_in_phone(old_url)
        self.assertContains(self.post(phone, old_url), '已确认登录')

        new = self.start()
        self.assertNotEqual(old['token'], new['token'])
        self.assertEqual(QRLoginChallenge.objects.count(), 1)
        self.assertEqual(self.post(self.desktop, self.status_url, {'token': old['token']}).status_code, 410)
        self.assertEqual(phone.get(old_url).status_code, 410)
        self.assertEqual(self.post(self.desktop, self.status_url, {'token': new['token']}).json(), {'status': 'pending'})
        self.assertNotIn(SESSION_KEY, self.desktop.session)

    def test_approval_cannot_be_redeemed_after_expiry(self):
        token = self.start()['token']
        confirm_url = reverse('qr-login-confirm', args=[token])
        phone, _ = self.signed_in_phone(confirm_url)
        self.assertContains(self.post(phone, confirm_url), '已确认登录')
        QRLoginChallenge.objects.update(expires_at=timezone.now() - timedelta(seconds=1))

        self.assertEqual(self.post(self.desktop, self.status_url, {'token': token}).status_code, 410)
        self.assertEqual(phone.get(confirm_url).status_code, 410)
        self.assertNotIn(SESSION_KEY, self.desktop.session)
        self.start()
        self.assertEqual(QRLoginChallenge.objects.count(), 1)

    def test_password_change_invalidates_an_existing_approval(self):
        token = self.start()['token']
        confirm_url = reverse('qr-login-confirm', args=[token])
        phone, _ = self.signed_in_phone(confirm_url)
        self.assertContains(self.post(phone, confirm_url), '已确认登录')
        User.objects.filter(pk=self.account.pk).update(password=make_password('new-demo-password'))

        self.assertEqual(self.post(self.desktop, self.status_url, {'token': token}).status_code, 410)
        self.assertNotIn(SESSION_KEY, self.desktop.session)

    def test_csrf_is_required_to_issue_approve_and_redeem_a_code(self):
        self.assertEqual(self.desktop.post(self.start_url).status_code, 403)
        token = self.start()['token']
        confirm_url = reverse('qr-login-confirm', args=[token])
        phone, _ = self.signed_in_phone(confirm_url)
        self.assertEqual(phone.post(confirm_url).status_code, 403)
        self.assertEqual(self.desktop.post(self.status_url, {'token': token}).status_code, 403)
        self.assertEqual(self.desktop.get(self.status_url, {'token': token}).status_code, 405)
        self.assertEqual(self.post(self.desktop, self.status_url, {'token': token}).json(), {'status': 'pending'})

    @override_settings(
        ALLOWED_HOSTS=['testserver', 'demo.example'],
        CSRF_TRUSTED_ORIGINS=['https://demo.example:8443'],
        SECURE_PROXY_SSL_HEADER=('HTTP_X_FORWARDED_PROTO', 'https'),
    )
    def test_qr_keeps_the_externally_visible_https_port(self):
        public_origin = 'https://demo.example:8443'
        for source_headers in (
            {'origin': public_origin},
            {'referer': f'{public_origin}{self.login_url}'},
        ):
            with self.subTest(headers=source_headers):
                with patch('accounts.qr_login.qrcode.make', wraps=qrcode.make) as make_qr:
                    response = self.post(self.desktop, self.start_url, headers={
                        'host': 'demo.example',
                        'x-forwarded-proto': 'https',
                        **source_headers,
                    })
                self.assertEqual(response.status_code, 200)
                self.assertEqual(
                    make_qr.call_args.args[0],
                    public_origin + reverse('qr-login-confirm', args=[response.json()['token']]),
                )

    @override_settings(
        ALLOWED_HOSTS=['testserver', 'demo.example'],
        CSRF_TRUSTED_ORIGINS=['https://demo.example:8443'],
        SECURE_PROXY_SSL_HEADER=('HTTP_X_FORWARDED_PROTO', 'https'),
    )
    def test_secondary_login_qr_opens_primary_but_signs_in_secondary_only(self):
        headers = {'host': 'demo.example', 'x-forwarded-proto': 'https',
                   'origin': 'https://demo.example', 'x-ichat-entry': 'secondary'}
        with patch('accounts.qr_login.qrcode.make', wraps=qrcode.make) as make_qr:
            challenge = self.post(self.desktop, self.start_url, headers=headers).json()
        path = reverse('qr-login-confirm', args=[challenge['token']])
        self.assertEqual(make_qr.call_args.args[0], 'https://demo.example:8443' + path)
        phone, confirmation = self.signed_in_phone(path)
        self.assertContains(confirmation, challenge['code'])
        self.assertEqual(self.post(phone, path).status_code, 200)
        result = self.post(self.desktop, self.status_url, {'token': challenge['token']}, headers=headers)
        self.assertEqual(result.json()['status'], 'authenticated')
        self.assertEqual(self.desktop.get(reverse('api-profile-me'), headers=headers).status_code, 200)
        self.assertEqual(self.desktop.get(reverse('api-profile-me')).status_code, 401)

    @override_settings(CSRF_TRUSTED_ORIGINS=[])
    def test_secondary_entry_does_not_assume_unconfigured_port(self):
        with patch('accounts.qr_login.qrcode.make', wraps=qrcode.make) as make_qr:
            result = self.post(self.desktop, self.start_url, headers={'x-ichat-entry': 'secondary'})
        self.assertEqual(result.status_code, 200)
        self.assertEqual(urlsplit(make_qr.call_args.args[0]).netloc, 'testserver')
