import base64
import hashlib
from pathlib import Path

from django.contrib.staticfiles import finders
from django.core.exceptions import ImproperlyConfigured
from django.core.mail import get_connection
from django.test import SimpleTestCase, TestCase, override_settings

from ichat_pro.settings import _build_email_settings


class HealthEndpointTests(TestCase):
    def test_liveness_returns_ok(self):
        response = self.client.get('/health/live/')
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {'status': 'ok'})

    def test_readiness_returns_ok_when_dependencies_reachable(self):
        response = self.client.get('/health/ready/')
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {'status': 'ok'})

    def test_health_endpoints_reject_post(self):
        self.assertEqual(self.client.post('/health/live/').status_code, 405)
        self.assertEqual(self.client.post('/health/ready/').status_code, 405)


class WebAssetTests(SimpleTestCase):
    @override_settings(DEBUG=False, TAILWIND_CDN=False)
    def test_login_loads_lucide_from_the_site_with_matching_integrity(self):
        asset = 'vendor/lucide/0.462.0/lucide.min.js'
        path = finders.find(asset)
        self.assertIsNotNone(path)
        digest = base64.b64encode(hashlib.sha384(Path(path).read_bytes()).digest()).decode('ascii')

        response = self.client.get('/login/')
        self.assertContains(response, f'/static/{asset}')
        self.assertContains(response, f'integrity="sha384-{digest}"')
        self.assertNotContains(response, 'https://unpkg.com/')
        self.assertNotIn('unpkg.com', response.headers['Content-Security-Policy'])


class EmailSettingsTests(SimpleTestCase):
    def test_debug_defaults_to_console_backend(self):
        cfg = _build_email_settings({}, debug=True)
        self.assertEqual(cfg['EMAIL_BACKEND'], 'django.core.mail.backends.console.EmailBackend')
        self.assertEqual(cfg['EMAIL_HOST'], '127.0.0.1')
        self.assertEqual(cfg['EMAIL_PORT'], 25)
        self.assertEqual(cfg['EMAIL_HOST_USER'], '')
        self.assertEqual(cfg['EMAIL_HOST_PASSWORD'], '')
        self.assertFalse(cfg['EMAIL_USE_TLS'])
        self.assertFalse(cfg['EMAIL_USE_SSL'])
        self.assertEqual(cfg['EMAIL_TIMEOUT'], 10)
        self.assertEqual(cfg['SERVER_EMAIL'], cfg['DEFAULT_FROM_EMAIL'])

    def test_local_direct_smtp_starttls_wires_into_django_connection(self):
        cfg = _build_email_settings(
            {
                'DJANGO_EMAIL_BACKEND': 'django.core.mail.backends.smtp.EmailBackend',
                'DJANGO_EMAIL_HOST': 'email-smtp.ap-northeast-1.amazonaws.com',
                'DJANGO_EMAIL_PORT': '587',
                'DJANGO_EMAIL_USE_TLS': 'True',
                'DJANGO_EMAIL_HOST_USER': ' AKIAEXAMPLE ',
                'DJANGO_EMAIL_HOST_PASSWORD': ' secret with spaces ',
                'DJANGO_EMAIL_TIMEOUT': '20',
                'DJANGO_EMAIL_FROM': 'iChat Pro <no-reply@notify.20060810.xyz>',
                'DJANGO_EMAIL_LINK_ORIGIN': 'http://127.0.0.1:8000/',
            },
            debug=True,
        )
        self.assertEqual(cfg['EMAIL_HOST'], 'email-smtp.ap-northeast-1.amazonaws.com')
        self.assertEqual(cfg['EMAIL_PORT'], 587)
        self.assertTrue(cfg['EMAIL_USE_TLS'])
        self.assertFalse(cfg['EMAIL_USE_SSL'])
        self.assertEqual(cfg['EMAIL_HOST_USER'], 'AKIAEXAMPLE')
        self.assertEqual(cfg['EMAIL_HOST_PASSWORD'], ' secret with spaces ')
        self.assertEqual(cfg['EMAIL_TIMEOUT'], 20)
        self.assertEqual(cfg['DEFAULT_FROM_EMAIL'], 'iChat Pro <no-reply@notify.20060810.xyz>')
        self.assertEqual(cfg['SERVER_EMAIL'], 'iChat Pro <no-reply@notify.20060810.xyz>')
        self.assertEqual(cfg['EMAIL_LINK_ORIGIN'], 'http://127.0.0.1:8000')

        with override_settings(**cfg):
            conn = get_connection()
            self.assertEqual(conn.host, 'email-smtp.ap-northeast-1.amazonaws.com')
            self.assertEqual(conn.port, 587)
            self.assertEqual(conn.username, 'AKIAEXAMPLE')
            self.assertEqual(conn.password, ' secret with spaces ')
            self.assertTrue(conn.use_tls)
            self.assertFalse(conn.use_ssl)
            self.assertEqual(conn.timeout, 20)

    def test_local_direct_smtp_ssl_configuration(self):
        cfg = _build_email_settings(
            {
                'DJANGO_EMAIL_BACKEND': 'django.core.mail.backends.smtp.EmailBackend',
                'DJANGO_EMAIL_HOST': 'smtp.example.com',
                'DJANGO_EMAIL_PORT': '465',
                'DJANGO_EMAIL_USE_SSL': '1',
                'DJANGO_EMAIL_HOST_USER': 'mailer',
                'DJANGO_EMAIL_HOST_PASSWORD': 'app-password',
            },
            debug=True,
        )
        self.assertEqual(cfg['EMAIL_PORT'], 465)
        self.assertFalse(cfg['EMAIL_USE_TLS'])
        self.assertTrue(cfg['EMAIL_USE_SSL'])

    def test_production_loopback_postfix_requires_no_auth_or_tls(self):
        cfg = _build_email_settings(
            {
                'DJANGO_EMAIL_FROM': 'iChat Pro <no-reply@notify.20060810.xyz>',
                'DJANGO_EMAIL_LINK_ORIGIN': 'https://chat.20060810.xyz:8443',
            },
            debug=False,
        )
        self.assertEqual(cfg['EMAIL_BACKEND'], 'django.core.mail.backends.smtp.EmailBackend')
        self.assertEqual(cfg['EMAIL_HOST'], '127.0.0.1')
        self.assertEqual(cfg['EMAIL_PORT'], 25)
        self.assertFalse(cfg['EMAIL_USE_TLS'])
        self.assertFalse(cfg['EMAIL_USE_SSL'])

    def test_tls_and_ssl_are_mutually_exclusive(self):
        with self.assertRaises(ImproperlyConfigured):
            _build_email_settings(
                {
                    'DJANGO_EMAIL_USE_TLS': 'true',
                    'DJANGO_EMAIL_USE_SSL': 'true',
                },
                debug=True,
            )

    def test_smtp_credentials_must_be_paired(self):
        for partial in (
            {'DJANGO_EMAIL_HOST_USER': 'only-user'},
            {'DJANGO_EMAIL_HOST_PASSWORD': 'only-password'},
        ):
            with self.subTest(partial=partial), self.assertRaises(ImproperlyConfigured):
                _build_email_settings(
                    {
                        'DJANGO_EMAIL_BACKEND': 'django.core.mail.backends.smtp.EmailBackend',
                        'DJANGO_EMAIL_USE_TLS': 'true',
                        **partial,
                    },
                    debug=True,
                )

    def test_remote_smtp_auth_requires_tls_or_ssl_but_loopback_allows_plain(self):
        with self.assertRaises(ImproperlyConfigured):
            _build_email_settings(
                {
                    'DJANGO_EMAIL_BACKEND': 'django.core.mail.backends.smtp.EmailBackend',
                    'DJANGO_EMAIL_HOST': 'email-smtp.ap-northeast-1.amazonaws.com',
                    'DJANGO_EMAIL_PORT': '587',
                    'DJANGO_EMAIL_HOST_USER': 'AKIAEXAMPLE',
                    'DJANGO_EMAIL_HOST_PASSWORD': 'secret',
                },
                debug=True,
            )

        for loopback in ('127.0.0.1', 'localhost', '[::1]'):
            with self.subTest(loopback=loopback):
                cfg = _build_email_settings(
                    {
                        'DJANGO_EMAIL_BACKEND': 'django.core.mail.backends.smtp.EmailBackend',
                        'DJANGO_EMAIL_HOST': loopback,
                        'DJANGO_EMAIL_PORT': '1025',
                        'DJANGO_EMAIL_HOST_USER': 'dev',
                        'DJANGO_EMAIL_HOST_PASSWORD': 'dev',
                    },
                    debug=True,
                )
                self.assertEqual(cfg['EMAIL_HOST'], loopback)

    def test_invalid_numeric_or_boolean_email_env_raises(self):
        bad_envs = [
            {'DJANGO_EMAIL_PORT': 'not-a-port'},
            {'DJANGO_EMAIL_PORT': '0'},
            {'DJANGO_EMAIL_PORT': '70000'},
            {'DJANGO_EMAIL_TIMEOUT': '0'},
            {'DJANGO_EMAIL_USE_TLS': 'maybe'},
        ]
        for env in bad_envs:
            with self.subTest(env=env), self.assertRaises(ImproperlyConfigured):
                _build_email_settings(env, debug=True)

    def test_existing_file_and_production_mail_guards_remain_active(self):
        with self.assertRaises(ImproperlyConfigured):
            _build_email_settings(
                {'DJANGO_EMAIL_BACKEND': 'django.core.mail.backends.filebased.EmailBackend'},
                debug=True,
            )
        with self.assertRaises(ImproperlyConfigured):
            _build_email_settings({}, debug=False)
        with self.assertRaises(ImproperlyConfigured):
            _build_email_settings(
                {
                    'DJANGO_EMAIL_FROM': 'iChat Pro <no-reply@notify.20060810.xyz>',
                    'DJANGO_EMAIL_LINK_ORIGIN': 'http://chat.20060810.xyz:8443',
                },
                debug=False,
            )
