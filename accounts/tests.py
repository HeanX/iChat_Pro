"""Tests for accounts: registration, login, contacts, profile, groups, E2EE keys."""

import base64
import hashlib
import io
import json
import shutil
import tempfile
from pathlib import Path

from PIL import Image
from cryptography.hazmat.primitives.asymmetric import ec
from django.conf import settings
from django.contrib.auth import get_user_model
from django.contrib.auth.models import User
from django.contrib.sessions.models import Session
from django.test import Client, TestCase, override_settings
from django.urls import reverse

from chat.models import Conversation, ConversationMember
from chat.tests.fixtures import public_key_der_fixture

from .models import (
    Contact,
    FriendRequest,
    UserProfile,
    UserProfileUpdateLog,
    UserPrivacySettings,
    UserPublicKey,
)
# Group & GroupMember consolidated into chat.Conversation (T22)


# ─── E2EE multi-version public-key API ─────────────────────────────────


class UserPublicKeyApiTests(TestCase):
    def setUp(self):
        self.user = get_user_model().objects.create_user(
            username='alice',
            password='test-password',
        )
        self.other_user = get_user_model().objects.create_user(
            username='bob',
            password='test-password',
        )
        self.client.force_login(self.user)

    def _payload(self, key_bytes=None):
        if key_bytes is None:
            key_bytes = public_key_der_fixture()
        return {
            'identity_public_key': base64.b64encode(key_bytes).decode(),
            'key_fingerprint': hashlib.sha256(key_bytes).hexdigest().upper(),
            'algorithm': UserPublicKey.ALGORITHM_ECDH_P256,
        }

    def test_upload_creates_public_key_without_private_material(self):
        response = self.client.post(
            reverse('upload-public-key'),
            self._payload(),
            content_type='application/json',
        )

        self.assertEqual(response.status_code, 201)
        public_key = UserPublicKey.objects.get(user=self.user)
        self.assertEqual(public_key.key_version, 1)
        self.assertNotIn('private', response.json()['key'])
        self.assertFalse(hasattr(public_key, 'private_key'))

    def test_upload_same_key_is_idempotent(self):
        payload = self._payload()
        first = self.client.post(reverse('upload-public-key'), payload, content_type='application/json')
        second = self.client.post(reverse('upload-public-key'), payload, content_type='application/json')

        self.assertEqual(first.status_code, 201)
        self.assertEqual(second.status_code, 200)
        self.assertEqual(UserPublicKey.objects.filter(user=self.user).count(), 1)

    def test_upload_new_key_rotates_active_version(self):
        self.client.post(reverse('upload-public-key'), self._payload(), content_type='application/json')
        response = self.client.post(
            reverse('upload-public-key'),
            self._payload(),
            content_type='application/json',
        )

        self.assertEqual(response.status_code, 201)
        self.assertEqual(response.json()['key']['key_version'], 2)
        self.assertEqual(UserPublicKey.objects.filter(user=self.user, is_active=True).count(), 1)
        self.assertFalse(UserPublicKey.objects.get(user=self.user, key_version=1).is_active)

    def test_initial_only_upload_preserves_another_active_key(self):
        original = self._payload()
        url = reverse('upload-public-key')
        self.assertEqual(self.client.post(url, original, content_type='application/json').status_code, 201)
        response = self.client.post(url, {
            **self._payload(), 'initial_only': True,
        }, content_type='application/json')
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.json()['error'], 'key_already_registered')
        self.assertEqual(UserPublicKey.objects.get(user=self.user).identity_public_key, original['identity_public_key'])

    def test_initial_only_rejects_non_boolean_values_before_rotation(self):
        url = reverse('upload-public-key')
        original = self._payload()
        self.assertEqual(self.client.post(url, original, content_type='application/json').status_code, 201)
        replacement = self._payload()
        for value in ('true', 1, None):
            with self.subTest(value=value):
                response = self.client.post(
                    url, {**replacement, 'initial_only': value}, content_type='application/json',
                )
                self.assertEqual(response.status_code, 400)
                self.assertEqual(response.json()['error'], 'invalid_initial_only')
        self.assertEqual(UserPublicKey.objects.get(user=self.user).identity_public_key, original['identity_public_key'])

    def test_upload_rejects_private_key_material(self):
        payload = self._payload()
        payload['private_key'] = 'must-never-reach-server'

        response = self.client.post(
            reverse('upload-public-key'),
            payload,
            content_type='application/json',
        )

        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()['error'], 'private_key_material_not_allowed')
        self.assertFalse(UserPublicKey.objects.exists())

    def test_upload_rejects_malformed_public_key_and_wrong_curve(self):
        for key in (b"public key fixture with invalid format", public_key_der_fixture(ec.SECP384R1())):
            with self.subTest(encoded_length=len(key)):
                response = self.client.post(
                    reverse('upload-public-key'), self._payload(key), content_type='application/json'
                )
                self.assertEqual(response.status_code, 400)
                self.assertEqual(response.json()['error'], 'invalid_public_key')
                self.assertFalse(UserPublicKey.objects.filter(user=self.user).exists())

    def test_upload_rejects_incorrect_fingerprint(self):
        payload = self._payload()
        payload['key_fingerprint'] = '0' * 64

        response = self.client.post(
            reverse('upload-public-key'),
            payload,
            content_type='application/json',
        )

        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()['error'], 'fingerprint_mismatch')

    def test_key_query_batch_and_fingerprint_endpoints_return_active_key(self):
        upload = self.client.post(
            reverse('upload-public-key'),
            self._payload(),
            content_type='application/json',
        )
        expected = upload.json()['key']

        detail = self.client.get(reverse('public-key', args=[self.user.pk]))
        batch = self.client.post(
            reverse('batch-public-keys'),
            {'user_ids': [self.user.pk, self.other_user.pk]},
            content_type='application/json',
        )
        fingerprint = self.client.get(reverse('public-key-fingerprint', args=[self.user.pk]))

        self.assertEqual(detail.json()['key'], expected)
        self.assertEqual(batch.json()['keys'], [expected])
        self.assertEqual(fingerprint.json()['key_fingerprint'], expected['key_fingerprint'])
        self.assertEqual(fingerprint.json()['key_version'], 1)

    def test_key_version_endpoint_returns_inactive_historical_key(self):
        first = self.client.post(
            reverse('upload-public-key'),
            self._payload(),
            content_type='application/json',
        ).json()['key']
        self.client.post(
            reverse('upload-public-key'),
            self._payload(),
            content_type='application/json',
        )

        response = self.client.get(reverse('public-key-version', args=[self.user.pk, 1]))

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()['key']['identity_public_key'], first['identity_public_key'])
        self.assertFalse(response.json()['key']['is_active'])

    def test_anonymous_user_cannot_access_key_api(self):
        self.client.logout()

        response = self.client.get(reverse('public-key', args=[self.user.pk]))

        self.assertEqual(response.status_code, 401)
        self.assertEqual(response.json()["error"], "authentication_required")


class UserPublicKeyModelTests(TestCase):
    """Test UserPublicKey multi-version model constraints."""

    @classmethod
    def setUpTestData(cls):
        cls.alice = User.objects.create_user(username='alice', password='p')

    def _make(self, user, version, key_bytes=b'k'):
        return UserPublicKey.objects.create(
            user=user,
            identity_public_key=base64.b64encode(key_bytes).decode(),
            key_fingerprint=hashlib.sha256(key_bytes).hexdigest().upper(),
            key_version=version,
        )

    def test_create_public_key(self):
        pk = self._make(self.alice, 1)
        self.assertEqual(UserPublicKey.objects.count(), 1)
        self.assertEqual(pk.algorithm, 'ECDH-P256')
        self.assertTrue(pk.is_active)

    def test_unique_user_version(self):
        self._make(self.alice, 1, b'k1')
        with self.assertRaises(Exception):
            self._make(self.alice, 1, b'k2')

    def test_multiple_versions_per_user_allowed(self):
        self._make(self.alice, 1, b'k1')
        self._make(self.alice, 2, b'k2')
        self.assertEqual(UserPublicKey.objects.filter(user=self.alice).count(), 2)

    def test_str_contains_username_and_version(self):
        pk = self._make(self.alice, 3)
        self.assertIn('alice', str(pk))
        self.assertIn('v3', str(pk))


# ─── Registration ─────────────────────────────────────────────────────


class RegistrationViewTests(TestCase):
    """Test registration validation and flow."""

    REGISTER_URL = reverse('register')
    INDEX_URL = reverse('index')

    VALID_DATA = {
        'username': 'newuser',
        'email': 'new@example.com',
        'password1': 'secure1234',
        'password2': 'secure1234',
    }

    def _register_with_code(self, data):
        from unittest.mock import patch

        from django.core.cache import cache

        cache.clear()
        with patch('accounts.email_auth.randbelow', return_value=321):
            response = self.client.post(reverse('register-email-code'), {'email': data['email']})
        self.assertEqual(response.status_code, 200)
        return self.client.post(self.REGISTER_URL, {**data, 'code': '000321'})

    def test_register_page_loads(self):
        response = self.client.get(self.REGISTER_URL)
        self.assertEqual(response.status_code, 200)
        self.assertTemplateUsed(response, 'pages/register.html')

    def test_register_with_valid_data(self):
        response = self._register_with_code(self.VALID_DATA)
        self.assertRedirects(response, self.INDEX_URL)
        self.assertTrue(User.objects.filter(username='newuser').exists())
        user = User.objects.get(username='newuser')
        self.assertEqual(user.profile.user_type, 'user')

    def test_register_as_agent(self):
        data = {**self.VALID_DATA, 'username': 'agentuser', 'user_type': 'agent'}
        response = self._register_with_code(data)
        self.assertRedirects(response, self.INDEX_URL)
        user = User.objects.get(username='agentuser')
        self.assertEqual(user.profile.user_type, 'agent')

    def test_register_as_bot(self):
        data = {**self.VALID_DATA, 'username': 'botuser', 'user_type': 'bot'}
        response = self._register_with_code(data)
        self.assertRedirects(response, self.INDEX_URL)
        user = User.objects.get(username='botuser')
        self.assertEqual(user.profile.user_type, 'bot')

    def test_register_creates_user(self):
        self._register_with_code(self.VALID_DATA)
        user = User.objects.get(username='newuser')
        self.assertEqual(user.email, 'new@example.com')
        self.assertTrue(user.is_active)

    def test_register_logs_user_in(self):
        response = self._register_with_code(self.VALID_DATA)
        self.assertRedirects(response, self.INDEX_URL)
        response = self.client.get(self.INDEX_URL)
        self.assertEqual(response.status_code, 200)

    def test_registered_user_can_login_again_with_username_or_email(self):
        response = self._register_with_code(self.VALID_DATA)
        self.assertRedirects(response, self.INDEX_URL)

        self.client.get(reverse('logout'))
        username_login = self.client.post(reverse('login'), {
            'username': self.VALID_DATA['username'],
            'password': self.VALID_DATA['password1'],
        })
        self.assertRedirects(username_login, self.INDEX_URL)

        self.client.get(reverse('logout'))
        email_login = self.client.post(reverse('login'), {
            'username': self.VALID_DATA['email'],
            'password': self.VALID_DATA['password1'],
        })
        self.assertRedirects(email_login, self.INDEX_URL)

    def test_register_username_too_short(self):
        data = {**self.VALID_DATA, 'username': 'ab'}
        response = self.client.post(self.REGISTER_URL, data)
        self.assertEqual(response.status_code, 200)
        self.assertFalse(User.objects.filter(username='ab').exists())

    def test_register_password_too_short(self):
        data = {**self.VALID_DATA, 'password1': 'Ab1', 'password2': 'Ab1'}
        response = self.client.post(self.REGISTER_URL, data)
        self.assertEqual(response.status_code, 200)
        self.assertFalse(User.objects.filter(username='newuser').exists())

    def test_register_password_no_letter(self):
        data = {**self.VALID_DATA, 'password1': '12345678', 'password2': '12345678'}
        response = self.client.post(self.REGISTER_URL, data)
        self.assertEqual(response.status_code, 200)
        self.assertContains(response, 'Password must contain at least one letter.')
        self.assertFalse(User.objects.filter(username='newuser').exists())

    def test_register_password_no_digit(self):
        data = {**self.VALID_DATA, 'password1': 'abcdefgh', 'password2': 'abcdefgh'}
        response = self.client.post(self.REGISTER_URL, data)
        self.assertEqual(response.status_code, 200)
        self.assertContains(response, 'Password must contain at least one digit.')
        self.assertFalse(User.objects.filter(username='newuser').exists())

    def test_register_passwords_do_not_match(self):
        data = {**self.VALID_DATA, 'password2': 'different1'}
        response = self.client.post(self.REGISTER_URL, data)
        self.assertEqual(response.status_code, 200)
        self.assertFalse(User.objects.filter(username='newuser').exists())

    def test_register_duplicate_username(self):
        User.objects.create_user(username='newuser', password='testpass')
        response = self.client.post(self.REGISTER_URL, self.VALID_DATA)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(User.objects.filter(username='newuser').count(), 1)

    def test_register_duplicate_username_case_insensitive(self):
        User.objects.create_user(username='NewUser', password='testpass')
        data = {**self.VALID_DATA, 'username': 'newuser'}
        response = self.client.post(self.REGISTER_URL, data)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(User.objects.filter(username__iexact='newuser').count(), 1)

    def test_register_duplicate_email(self):
        User.objects.create_user(
            username='existing', email='new@example.com', password='testpass',
        )
        response = self.client.post(self.REGISTER_URL, self.VALID_DATA)
        self.assertEqual(response.status_code, 200)
        self.assertFalse(User.objects.filter(username='newuser').exists())

    def test_register_missing_email(self):
        data = {**self.VALID_DATA, 'email': ''}
        response = self.client.post(self.REGISTER_URL, data)
        self.assertEqual(response.status_code, 200)
        self.assertFalse(User.objects.filter(username='newuser').exists())

    def test_register_invalid_email(self):
        data = {**self.VALID_DATA, 'email': 'not-an-email'}
        response = self.client.post(self.REGISTER_URL, data)
        self.assertEqual(response.status_code, 200)
        self.assertFalse(User.objects.filter(username='newuser').exists())

    def test_register_redirects_when_authenticated(self):
        User.objects.create_user(username='loggedin', password='testpass')
        self.client.login(username='loggedin', password='testpass')
        response = self.client.get(self.REGISTER_URL)
        self.assertRedirects(response, self.INDEX_URL)

    def test_register_password_similar_to_username(self):
        data = {
            **self.VALID_DATA,
            'username': 'secure1234',
            'password1': 'secure1234',
            'password2': 'secure1234',
        }
        response = self.client.post(self.REGISTER_URL, data)
        self.assertEqual(response.status_code, 200)

    def test_check_registration_password_rejects_common_and_accepts_strong(self):
        url = reverse('register-check-password')
        common_resp = self.client.post(url, {
            'username': 'heanx',
            'email': 'heanx@example.com',
            'password': 'password1',
        })
        self.assertEqual(common_resp.status_code, 200)
        common_body = common_resp.json()
        self.assertFalse(common_body['valid'])
        self.assertIn('该密码过于常见，请更换更复杂的密码。', common_body['errors'])

        similar_resp = self.client.post(url, {
            'username': 'HeanX',
            'email': 'heanx@example.com',
            'password': 'HeanX2026!',
        })
        self.assertEqual(similar_resp.status_code, 200)
        self.assertFalse(similar_resp.json()['valid'])

        oversized_resp = self.client.post(url, {
            'username': 'HeanX',
            'email': 'heanx@example.com',
            'password': 'a1' * 600,
        })
        self.assertEqual(oversized_resp.status_code, 400)

        strong_resp = self.client.post(url, {
            'username': 'HeanX',
            'email': 'heanx@example.com',
            'password': 'K9m#Qp7!vL2x',
        })
        self.assertEqual(strong_resp.status_code, 200)
        self.assertEqual(strong_resp.json(), {'valid': True, 'errors': []})

    def test_register_html_preserves_email_code_on_common_password_error(self):
        data = {
            **self.VALID_DATA,
            'code': '009588',
            'password1': 'password1',
            'password2': 'password1',
        }
        response = self.client.post(self.REGISTER_URL, data)
        self.assertEqual(response.status_code, 200)
        self.assertContains(response, 'value="009588"')
        self.assertContains(response, 'id="terms" checked')

    def test_register_json_common_password_preserves_code_for_retry(self):
        from unittest.mock import patch

        from django.core.cache import cache

        cache.clear()
        with patch('accounts.email_auth.randbelow', return_value=321):
            code_resp = self.client.post(
                reverse('register-email-code'),
                {'email': self.VALID_DATA['email']},
            )
        self.assertEqual(code_resp.status_code, 200)

        bad_resp = self.client.post(
            self.REGISTER_URL,
            {
                **self.VALID_DATA,
                'code': '000321',
                'password1': 'password1',
                'password2': 'password1',
            },
            HTTP_X_REQUESTED_WITH='XMLHttpRequest',
        )
        self.assertEqual(bad_resp.status_code, 400)
        bad_body = bad_resp.json()
        self.assertFalse(bad_body['ok'])
        self.assertIn('该密码过于常见，请更换更复杂的密码。', bad_body['errors'])
        self.assertFalse(User.objects.filter(username=self.VALID_DATA['username']).exists())

        # Verification code must still be unconsumed so retrying with a stronger password works immediately.
        ok_resp = self.client.post(
            self.REGISTER_URL,
            {
                **self.VALID_DATA,
                'code': '000321',
                'password1': 'K9m#Qp7!vL2x',
                'password2': 'K9m#Qp7!vL2x',
            },
            HTTP_X_REQUESTED_WITH='XMLHttpRequest',
        )
        self.assertEqual(ok_resp.status_code, 200)
        self.assertEqual(ok_resp.json(), {'ok': True, 'redirect_url': self.INDEX_URL})
        self.assertTrue(User.objects.filter(username=self.VALID_DATA['username']).exists())

    def test_register_json_rejects_invalid_code_with_field_error(self):
        resp = self.client.post(
            self.REGISTER_URL,
            {
                **self.VALID_DATA,
                'code': '999999',
                'password1': 'K9m#Qp7!vL2x',
                'password2': 'K9m#Qp7!vL2x',
            },
            HTTP_ACCEPT='application/json',
        )
        self.assertEqual(resp.status_code, 400)
        body = resp.json()
        self.assertFalse(body['ok'])
        self.assertIn('code', body['field_errors'])

    # ── T27: profile auto-creation ─────────────────────────────────

    def test_register_creates_profile(self):
        """Registration must create a UserProfile immediately (T27)."""
        from .models import UserProfile
        response = self._register_with_code(self.VALID_DATA)
        self.assertEqual(response.status_code, 302)
        user = User.objects.get(username=self.VALID_DATA['username'])
        self.assertTrue(
            UserProfile.objects.filter(user=user).exists(),
            'UserProfile should be created automatically on registration.',
        )

    def test_profile_signal_is_idempotent(self):
        """Saving a user again should not create duplicate profiles."""
        from .models import UserProfile
        user = User.objects.create_user(username='dupcheck', password='xxx')
        self.assertEqual(UserProfile.objects.filter(user=user).count(), 1)
        user.save()
        self.assertEqual(UserProfile.objects.filter(user=user).count(), 1)


# ─── Login / Logout ───────────────────────────────────────────────────


class LoginViewTests(TestCase):
    """Test login error handling, disabled accounts, and success flow."""

    LOGIN_URL = reverse('login')
    INDEX_URL = reverse('index')

    @classmethod
    def setUpTestData(cls):
        cls.active_user = User.objects.create_user(
            username='alice',
            email='alice@example.com',
            password='correctpass1',
        )
        cls.disabled_user = User.objects.create_user(
            username='bob',
            email='bob@example.com',
            password='correctpass1',
        )
        cls.disabled_user.is_active = False
        cls.disabled_user.save()

    def test_login_page_loads(self):
        response = self.client.get(self.LOGIN_URL)
        self.assertEqual(response.status_code, 200)
        self.assertTemplateUsed(response, 'pages/login.html')
        self.assertContains(response, 'action="/login/"')
        self.assertContains(response, '输入用户名')
        self.assertContains(response, 'placeholder="请输入密码"')
        self.assertContains(response, 'href="/register/"')

    def test_login_with_valid_credentials(self):
        response = self.client.post(self.LOGIN_URL, {
            'username': 'alice',
            'password': 'correctpass1',
        })
        self.assertRedirects(response, self.INDEX_URL)

    def test_login_with_email(self):
        response = self.client.post(self.LOGIN_URL, {
            'username': 'alice@example.com',
            'password': 'correctpass1',
        })
        self.assertRedirects(response, self.INDEX_URL)

    def test_login_sets_session(self):
        response = self.client.post(self.LOGIN_URL, {
            'username': 'alice',
            'password': 'correctpass1',
        })
        self.assertRedirects(response, self.INDEX_URL)
        response = self.client.get(self.INDEX_URL)
        self.assertEqual(response.status_code, 200)

    def test_login_wrong_password(self):
        response = self.client.post(self.LOGIN_URL, {
            'username': 'alice',
            'password': 'wrongpassword1',
        })
        self.assertEqual(response.status_code, 200)
        self.assertContains(response, '用户名或密码错误，请重试。')

    def test_login_nonexistent_user(self):
        response = self.client.post(self.LOGIN_URL, {
            'username': 'ghost',
            'password': 'whatever1',
        })
        self.assertEqual(response.status_code, 200)
        self.assertContains(response, '用户名或密码错误，请重试。')

    def test_login_disabled_account(self):
        response = self.client.post(self.LOGIN_URL, {
            'username': 'bob',
            'password': 'correctpass1',
        })
        self.assertEqual(response.status_code, 200)
        self.assertContains(response, '该账号已被禁用，请联系管理员。')

    def test_login_redirects_when_authenticated(self):
        self.client.login(username='alice', password='correctpass1')
        response = self.client.get(self.LOGIN_URL)
        self.assertRedirects(response, self.INDEX_URL)

    def test_login_blank_username(self):
        response = self.client.post(self.LOGIN_URL, {
            'username': '',
            'password': 'somepass1',
        })
        self.assertEqual(response.status_code, 200)

    def test_login_blank_password(self):
        response = self.client.post(self.LOGIN_URL, {
            'username': 'alice',
            'password': '',
        })
        self.assertEqual(response.status_code, 200)


class LogoutViewTests(TestCase):
    """Test logout behavior."""

    LOGIN_URL = reverse('login')
    LOGOUT_URL = reverse('logout')

    def setUp(self):
        User.objects.create_user(
            username='alice', password='correctpass1',
        )
        self.client.login(username='alice', password='correctpass1')

    def test_logout_redirects_to_login(self):
        response = self.client.post(self.LOGOUT_URL)
        self.assertRedirects(response, self.LOGIN_URL)
        follow = self.client.get(self.LOGIN_URL)
        self.assertNotContains(follow, 'You have been logged out.')

    def test_logout_link_get_redirects_to_login(self):
        response = self.client.get(self.LOGOUT_URL)
        self.assertRedirects(response, self.LOGIN_URL)

    def test_chat_shell_exposes_contacts_and_logout_links(self):
        response = self.client.get(reverse('index'))
        self.assertEqual(response.status_code, 200)
        self.assertContains(response, 'href="/contacts/"')
        self.assertContains(response, 'href="/logout/"')

    def test_logout_clears_session(self):
        self.client.post(self.LOGOUT_URL)
        response = self.client.get(reverse('index'))
        self.assertRedirects(response, f'{self.LOGIN_URL}?next={reverse("index")}')

    def test_scoped_logout_preserves_a_replacement_cookie_session(self):
        alice = User.objects.get(username='alice')
        old_key = self.client.session.session_key
        old_digest = hashlib.sha256(old_key.encode('ascii')).hexdigest()
        self.assertContains(self.client.get(reverse('index')), f'data-session-digest="{old_digest}"')
        bob = User.objects.create_user(username='bob')
        for account in (alice, bob):
            with self.subTest(account=account.username):
                self.client.logout()
                self.client.force_login(account)
                current_key = self.client.session.session_key
                response = self.client.post(self.LOGOUT_URL, {
                    'expected_user_id': alice.pk, 'expected_session_digest': old_digest,
                })
                self.assertEqual((response.status_code, response.json()['error']), (409, 'session_mismatch'))
                self.assertNotIn(settings.SESSION_COOKIE_NAME, response.cookies)
                self.assertEqual(self.client.session.session_key, current_key)
                self.assertEqual(self.client.session['_auth_user_id'], str(account.pk))
                self.assertTrue(Session.objects.filter(pk=current_key).exists())

        response = self.client.post(self.LOGOUT_URL + '?next=/login/?next=/', {
            'expected_user_id': bob.pk,
            'expected_session_digest': hashlib.sha256(current_key.encode('ascii')).hexdigest(),
        })
        self.assertEqual((response.status_code, response.json()), (200, {'redirect_url': '/login/?next=/'}))
        self.assertFalse(Session.objects.filter(pk=current_key).exists())

    @override_settings(SESSION_SAVE_EVERY_REQUEST=True)
    def test_delayed_scoped_logout_response_cannot_clear_or_reissue_session_cookie(self):
        alice = User.objects.get(username='alice')
        cookie_name = settings.SESSION_COOKIE_NAME
        old_key = self.client.cookies[cookie_name].value
        scope = {
            'expected_user_id': alice.pk,
            'expected_session_digest': hashlib.sha256(old_key.encode('ascii')).hexdigest(),
        }
        response = self.client.post(self.LOGOUT_URL, scope)
        self.assertEqual((response.status_code, response.json()), (200, {'redirect_url': self.LOGIN_URL}))
        self.assertNotIn(cookie_name, response.cookies)
        self.assertFalse(Session.objects.filter(pk=old_key).exists())

        stale_tab = Client()
        stale_tab.cookies[cookie_name] = old_key
        stale_response = stale_tab.post(self.LOGOUT_URL, scope)
        self.assertEqual((stale_response.status_code, stale_response.json()['error']), (409, 'session_mismatch'))
        self.assertNotIn(cookie_name, stale_response.cookies)
        login_page = self.client.get(self.LOGIN_URL)
        self.assertEqual(login_page.status_code, 200)
        self.assertNotIn(cookie_name, login_page.cookies)

        bob = User.objects.create_user(username='bob', password='correctpass2')
        login = self.client.post(self.LOGIN_URL, {'username': bob.username, 'password': 'correctpass2'})
        self.assertEqual(login.status_code, 302, login.content)
        new_key = login.cookies[cookie_name].value
        self.assertNotEqual(new_key, old_key)
        self.client.cookies.update(response.cookies)
        self.assertEqual(self.client.cookies[cookie_name].value, new_key)
        self.assertEqual(self.client.get(reverse('index')).wsgi_request.user.pk, bob.pk)
        self.assertTrue(Session.objects.filter(pk=new_key).exists())


# ─── Contacts ─────────────────────────────────────────────────────────


class ContactModelTests(TestCase):
    """Test Contact and FriendRequest model constraints."""

    @classmethod
    def setUpTestData(cls):
        cls.alice = User.objects.create_user(username='alice', password='p')
        cls.bob = User.objects.create_user(username='bob', password='p')

    def test_create_contact(self):
        contact = Contact.objects.create(user=self.alice, contact=self.bob)
        self.assertEqual(Contact.objects.count(), 1)
        self.assertIn(contact, Contact.objects.filter(user=self.alice))

    def test_unique_contact_pair(self):
        Contact.objects.create(user=self.alice, contact=self.bob)
        with self.assertRaises(Exception):
            Contact.objects.create(user=self.alice, contact=self.bob)

    def test_friend_request_str(self):
        req = FriendRequest.objects.create(
            sender=self.alice, receiver=self.bob,
        )
        self.assertIn('alice', str(req))
        self.assertIn('bob', str(req))

    def test_unique_pending_request(self):
        FriendRequest.objects.create(
            sender=self.alice, receiver=self.bob, status='pending',
        )
        with self.assertRaises(Exception):
            FriendRequest.objects.create(
                sender=self.alice, receiver=self.bob, status='pending',
            )


class ContactViewTests(TestCase):
    """Test contact list, search, and CRUD flows."""

    CONTACTS_URL = reverse('contacts')
    LOGIN_URL = reverse('login')

    @classmethod
    def setUpTestData(cls):
        cls.alice = User.objects.create_user(
            username='alice', password='alicepass',
        )
        cls.bob = User.objects.create_user(
            username='bob', password='bobpass',
        )
        cls.charlie = User.objects.create_user(
            username='charlie', password='charliepass',
        )
        cls.dave = User.objects.create_user(username='dave', password='davepass')

    def setUp(self):
        self.client.login(username='alice', password='alicepass')

    def test_contacts_page_requires_login(self):
        self.client.post(reverse('logout'))
        response = self.client.get(self.CONTACTS_URL)
        self.assertRedirects(
            response,
            f'{self.LOGIN_URL}?next={self.CONTACTS_URL}',
        )

    def test_contacts_page_loads(self):
        response = self.client.get(self.CONTACTS_URL)
        self.assertEqual(response.status_code, 200)
        self.assertTemplateUsed(response, 'pages/chat.html')
        self.assertContains(response, 'chat-layout chat-window-active')
        self.assertContains(response, 'action="/contacts/request/send/"')
        self.assertContains(response, 'id="contact-search-user-id-sp"')
        self.assertContains(response, 'My Contacts')

    def test_contacts_page_shows_no_contacts_initially(self):
        response = self.client.get(self.CONTACTS_URL)
        self.assertContains(response, 'No contacts yet')

    def test_contacts_page_shows_outgoing_request_without_broken_markup(self):
        FriendRequest.objects.create(sender=self.alice, receiver=self.bob)
        response = self.client.get(self.CONTACTS_URL)
        self.assertContains(response, 'Request pending...')

    def test_send_friend_request(self):
        response = self.client.post(
            reverse('friend_request_send'),
            {'username': 'bob'},
        )
        self.assertRedirects(response, self.CONTACTS_URL)
        self.assertTrue(
            FriendRequest.objects.filter(
                sender=self.alice, receiver=self.bob, status='pending',
            ).exists(),
        )

    def test_send_duplicate_request(self):
        self.client.post(
            reverse('friend_request_send'), {'username': 'bob'},
        )
        response = self.client.post(
            reverse('friend_request_send'), {'username': 'bob'},
        )
        self.assertRedirects(response, self.CONTACTS_URL)
        self.assertEqual(
            FriendRequest.objects.filter(
                sender=self.alice, receiver=self.bob, status='pending',
            ).count(),
            1,
        )

    def test_send_request_to_self(self):
        response = self.client.post(
            reverse('friend_request_send'), {'username': 'alice'},
        )
        self.assertRedirects(response, self.CONTACTS_URL)
        self.assertFalse(
            FriendRequest.objects.filter(
                sender=self.alice, receiver=self.alice,
            ).exists(),
        )

    def test_send_request_to_existing_contact(self):
        Contact.objects.create(user=self.alice, contact=self.bob)
        response = self.client.post(
            reverse('friend_request_send'), {'username': 'bob'},
        )
        self.assertRedirects(response, self.CONTACTS_URL)
        self.assertEqual(
            FriendRequest.objects.filter(
                sender=self.alice, receiver=self.bob,
            ).count(),
            0,
        )

    def test_send_request_blank_username(self):
        response = self.client.post(
            reverse('friend_request_send'), {'username': ''},
        )
        self.assertRedirects(response, self.CONTACTS_URL)

    def test_accept_friend_request_creates_contact(self):
        req = FriendRequest.objects.create(
            sender=self.bob, receiver=self.alice,
        )
        response = self.client.post(
            reverse('friend_request_accept', args=[req.id]),
        )
        self.assertRedirects(response, self.CONTACTS_URL)
        req.refresh_from_db()
        self.assertEqual(req.status, 'accepted')
        self.assertTrue(
            Contact.objects.filter(
                user=self.bob, contact=self.alice,
            ).exists(),
        )
        conversation = Conversation.objects.get(type=Conversation.Type.SINGLE)
        member_ids = set(
            ConversationMember.objects
            .filter(conversation=conversation)
            .values_list('user_id', flat=True)
        )
        self.assertEqual(member_ids, {self.alice.id, self.bob.id})

    def test_accept_friend_request_reuses_existing_private_conversation(self):
        existing = Conversation.objects.create(
            type=Conversation.Type.SINGLE,
            created_by=self.alice,
        )
        ConversationMember.objects.create(conversation=existing, user=self.alice)
        ConversationMember.objects.create(conversation=existing, user=self.bob)
        req = FriendRequest.objects.create(sender=self.bob, receiver=self.alice)

        self.client.post(reverse('friend_request_accept', args=[req.id]))

        self.assertEqual(Conversation.objects.filter(type=Conversation.Type.SINGLE).count(), 1)

    def test_contact_list_has_message_link(self):
        contact = Contact.objects.create(user=self.alice, contact=self.bob)
        response = self.client.get(self.CONTACTS_URL)
        self.assertContains(response, reverse('contact_chat', args=[contact.id]))
        self.assertContains(response, 'Message')

    def test_contact_chat_creates_conversation_and_redirects(self):
        contact = Contact.objects.create(user=self.alice, contact=self.bob)

        response = self.client.get(reverse('contact_chat', args=[contact.id]))

        conversation = Conversation.objects.get(type=Conversation.Type.SINGLE)
        self.assertRedirects(
            response,
            f'{reverse("index")}?conversation={conversation.id}',
            fetch_redirect_response=False,
        )

    def test_cannot_accept_others_request(self):
        req = FriendRequest.objects.create(
            sender=self.bob, receiver=self.charlie,
        )
        response = self.client.post(
            reverse('friend_request_accept', args=[req.id]),
        )
        self.assertEqual(response.status_code, 404)
        req.refresh_from_db()
        self.assertEqual(req.status, 'pending')

    def test_reject_friend_request(self):
        req = FriendRequest.objects.create(
            sender=self.bob, receiver=self.alice,
        )
        response = self.client.post(
            reverse('friend_request_reject', args=[req.id]),
        )
        self.assertRedirects(response, self.CONTACTS_URL)
        req.refresh_from_db()
        self.assertEqual(req.status, 'rejected')

    def test_cannot_reject_others_request(self):
        req = FriendRequest.objects.create(
            sender=self.bob, receiver=self.charlie,
        )
        response = self.client.post(
            reverse('friend_request_reject', args=[req.id]),
        )
        self.assertEqual(response.status_code, 404)
        req.refresh_from_db()
        self.assertEqual(req.status, 'pending')

    def test_delete_contact(self):
        contact = Contact.objects.create(user=self.alice, contact=self.bob)
        response = self.client.post(
            reverse('contact_delete', args=[contact.id]),
        )
        self.assertRedirects(response, self.CONTACTS_URL)
        self.assertFalse(Contact.objects.filter(id=contact.id).exists())

    def test_cannot_delete_others_contact(self):
        contact = Contact.objects.create(user=self.bob, contact=self.charlie)
        response = self.client.post(
            reverse('contact_delete', args=[contact.id]),
        )
        self.assertRedirects(response, self.CONTACTS_URL)
        self.assertTrue(Contact.objects.filter(id=contact.id).exists())

    def test_search_users_finds_match(self):
        response = self.client.get(
            reverse('search_users'), {'q': 'bob'},
        )
        self.assertEqual(response.status_code, 200)
        data = response.json()
        self.assertEqual(len(data['results']), 1)
        self.assertEqual(data['results'][0]['username'], 'bob')

    def test_search_excludes_self(self):
        response = self.client.get(
            reverse('search_users'), {'q': 'alice'},
        )
        data = response.json()
        usernames = [r['username'] for r in data['results']]
        self.assertNotIn('alice', usernames)

    def test_search_empty_query(self):
        response = self.client.get(
            reverse('search_users'), {'q': ''},
        )
        data = response.json()
        self.assertEqual(len(data['results']), 0)

    def test_full_friend_flow(self):
        # Alice sends request to Charlie
        self.client.post(
            reverse('friend_request_send'), {'username': 'charlie'},
        )
        self.assertTrue(
            FriendRequest.objects.filter(
                sender=self.alice, receiver=self.charlie, status='pending',
            ).exists(),
        )

        # Charlie logs in and accepts
        self.client.login(username='charlie', password='charliepass')
        req = FriendRequest.objects.get(
            sender=self.alice, receiver=self.charlie, status='pending',
        )
        self.client.post(reverse('friend_request_accept', args=[req.id]))
        self.assertTrue(
            Contact.objects.filter(
                user=self.alice, contact=self.charlie,
            ).exists(),
        )

        # Alice removes the contact
        self.client.login(username='alice', password='alicepass')
        contact = Contact.objects.get(user=self.alice, contact=self.charlie)
        self.client.post(reverse('contact_delete', args=[contact.id]))
        self.assertFalse(
            Contact.objects.filter(
                user=self.alice, contact=self.charlie,
            ).exists(),
        )

    # ── T26: multi-field search ────────────────────────────────────

    def test_search_by_nickname(self):
        # Profile already auto-created by post_save signal — update it
        UserProfile.objects.filter(user=self.bob).update(nickname='Bobby')
        response = self.client.get(
            reverse('search_users'), {'q': 'Bobby'},
        )
        self.assertEqual(response.status_code, 200)
        data = response.json()
        self.assertEqual(len(data['results']), 1)
        self.assertEqual(data['results'][0]['username'], 'bob')

    def test_search_by_partial_nickname(self):
        UserProfile.objects.filter(user=self.charlie).update(nickname='Charles')
        response = self.client.get(
            reverse('search_users'), {'q': 'char'},
        )
        data = response.json()
        self.assertTrue(any(r['username'] == 'charlie' for r in data['results']))

    def test_search_by_user_id(self):
        response = self.client.get(
            reverse('search_users'), {'q': str(self.bob.id)},
        )
        data = response.json()
        self.assertEqual(len(data['results']), 1)
        self.assertEqual(data['results'][0]['username'], 'bob')

    def test_search_result_includes_nickname(self):
        UserProfile.objects.filter(user=self.bob).update(nickname='Bobster')
        response = self.client.get(
            reverse('search_users'), {'q': 'bob'},
        )
        data = response.json()
        result = data['results'][0]
        self.assertIn('nickname', result)
        self.assertEqual(result['nickname'], 'Bobster')

    def test_send_request_by_user_id(self):
        response = self.client.post(
            reverse('friend_request_send'),
            {'user_id': str(self.charlie.id)},
        )
        self.assertRedirects(response, self.CONTACTS_URL)
        self.assertTrue(
            FriendRequest.objects.filter(
                sender=self.alice, receiver=self.charlie, status='pending',
            ).exists(),
        )

    def test_search_by_username_still_works(self):
        response = self.client.get(
            reverse('search_users'), {'q': 'char'},
        )
        data = response.json()
        self.assertTrue(any(r['username'] == 'charlie' for r in data['results']))


# ─── Profile ──────────────────────────────────────────────────────────


def _profile_ticket(client, operation):
    document = client.get(reverse('api-profile-me')).json()['document']
    response = client.post(reverse('profile-command'), {
        'action': 'begin', 'operation': operation, 'document': document,
    })
    client.defaults['HTTP_X_PROFILE_DOCUMENT'] = document
    return response.json()['ticket']


class ProfileEditTests(TestCase):
    """Test profile editing."""

    PROFILE_EDIT_URL = reverse('profile_edit')
    INDEX_URL = reverse('index')

    @classmethod
    def setUpTestData(cls):
        cls.alice = User.objects.create_user(
            username='alice', password='alicepass',
        )

    def setUp(self):
        self.client.login(username='alice', password='alicepass')

    def test_profile_edit_page_loads(self):
        response = self.client.get(self.PROFILE_EDIT_URL)
        self.assertEqual(response.status_code, 200)
        self.assertTemplateUsed(response, 'pages/profile_edit.html')

    def test_profile_edit_requires_login(self):
        self.client.post(reverse('logout'))
        response = self.client.get(self.PROFILE_EDIT_URL)
        self.assertEqual(response.status_code, 302)

    def test_profile_edit_creates_profile(self):
        # T27: profile is now auto-created on user creation.
        self.assertTrue(
            UserProfile.objects.filter(user=self.alice).exists(),
        )
        self.client.post(self.PROFILE_EDIT_URL, {
            '_profile_command': _profile_ticket(self.client, 'standalone'),
            'username': 'alice',
            'nickname': 'Ally',
            'bio': 'Hello world',
            'first_name': 'Alice',
            'last_name': 'Smith',
        })
        profile = UserProfile.objects.get(user=self.alice)
        self.assertEqual(profile.nickname, 'Ally')
        self.alice.refresh_from_db()
        self.assertEqual(self.alice.first_name, 'Alice')
        self.assertEqual(self.alice.last_name, 'Smith')

    def test_profile_edit_updates_nickname(self):
        # T27: profile is auto-created on user creation; update it.
        self.alice.profile.nickname = 'Old'
        self.alice.profile.save()
        self.client.post(self.PROFILE_EDIT_URL, {
            '_profile_command': _profile_ticket(self.client, 'standalone'),
            'username': 'alice',
            'nickname': 'NewName',
            'bio': '',
        })
        self.alice.profile.refresh_from_db()
        self.assertEqual(self.alice.profile.nickname, 'NewName')

    def test_profile_edit_success_redirect(self):
        response = self.client.post(self.PROFILE_EDIT_URL, {
            '_profile_command': _profile_ticket(self.client, 'standalone'),
            'username': 'alice',
            'nickname': 'Ally',
            'bio': 'Hi',
        })
        self.assertRedirects(response, self.INDEX_URL)

    def test_profile_edit_updates_username(self):
        new_username = 'alice_new'
        self.assertNotEqual(self.alice.username, new_username)
        self.client.post(self.PROFILE_EDIT_URL, {
            '_profile_command': _profile_ticket(self.client, 'standalone'),
            'username': new_username,
            'nickname': 'Ally',
            'bio': 'Hi',
        })
        self.alice.refresh_from_db()
        self.assertEqual(self.alice.username, new_username)

    def test_profile_edit_username_duplicate(self):
        User.objects.create_user(username='bob', password='bobpass')
        response = self.client.post(self.PROFILE_EDIT_URL, {
            '_profile_command': _profile_ticket(self.client, 'standalone'),
            'username': 'bob',
            'nickname': 'Ally',
            'bio': 'Hi',
        })
        self.assertEqual(response.status_code, 200)
        self.alice.refresh_from_db()
        self.assertNotEqual(self.alice.username, 'bob')

    def test_profile_edit_username_too_short(self):
        response = self.client.post(self.PROFILE_EDIT_URL, {
            '_profile_command': _profile_ticket(self.client, 'standalone'),
            'username': 'ab',
            'nickname': 'Ally',
            'bio': 'Hi',
        })
        self.assertEqual(response.status_code, 200)
        self.alice.refresh_from_db()
        self.assertNotEqual(self.alice.username, 'ab')

    def test_profile_edit_sidebar_mode_renders_sidebar_template(self):
        response = self.client.post(self.PROFILE_EDIT_URL, {
            '_profile_command': _profile_ticket(self.client, 'standalone'),
            '_sidebar': '1',
            'username': '---invalid---',
            'nickname': 'x',
            'bio': '',
        })
        self.assertEqual(response.status_code, 200)
        self.assertTemplateUsed(response, 'pages/profile_edit_sidebar.html')

    def test_profile_me_api_gets_current_profile(self):
        self.alice.first_name = 'Alice'
        self.alice.last_name = 'Smith'
        self.alice.save(update_fields=['first_name', 'last_name'])
        self.alice.profile.nickname = 'Ally'
        self.alice.profile.bio = 'Hello'
        self.alice.profile.save(update_fields=['nickname', 'bio'])

        response = self.client.get(reverse('api-profile-me'))

        self.assertEqual(response.status_code, 200)
        data = response.json()['profile']
        self.assertEqual(data['username'], 'alice')
        self.assertEqual(data['first_name'], 'Alice')
        self.assertEqual(data['last_name'], 'Smith')
        self.assertEqual(data['nickname'], 'Ally')
        self.assertEqual(data['bio'], 'Hello')

    def test_profile_me_api_put_updates_profile(self):
        response = self.client.put(
            reverse('api-profile-me'),
            HTTP_X_PROFILE_COMMAND=_profile_ticket(self.client, 'profile'),
            data=json.dumps({
                'username': 'alice_new',
                'first_name': 'Alice',
                'last_name': 'Updated',
                'nickname': 'Ally',
                'bio': 'Updated bio',
                'birthday': '2000-01-02',
            }),
            content_type='application/json',
        )

        self.assertEqual(response.status_code, 200)
        self.alice.refresh_from_db()
        self.alice.profile.refresh_from_db()
        self.assertEqual(self.alice.username, 'alice_new')
        self.assertEqual(self.alice.first_name, 'Alice')
        self.assertEqual(self.alice.last_name, 'Updated')
        self.assertEqual(self.alice.profile.nickname, 'Ally')
        self.assertEqual(self.alice.profile.bio, 'Updated bio')
        self.assertEqual(str(self.alice.profile.birthday), '2000-01-02')

    def test_profile_me_api_post_accepts_sidebar_form_data(self):
        response = self.client.post(reverse('api-profile-me'), {
            '_profile_command': _profile_ticket(self.client, 'profile'),
            'username': 'alice',
            'first_name': 'Alice',
            'last_name': 'Form',
            'nickname': 'Ally',
            'bio': 'Saved from sidebar',
        })

        self.assertEqual(response.status_code, 200)
        self.alice.refresh_from_db()
        self.alice.profile.refresh_from_db()
        self.assertEqual(self.alice.last_name, 'Form')
        self.assertEqual(self.alice.profile.bio, 'Saved from sidebar')


# ─── Groups ───────────────────────────────────────────────────────────


class GroupModelTests(TestCase):
    """Test chat.Conversation and ConversationMember as canonical group models (T22)."""

    @classmethod
    def setUpTestData(cls):
        cls.alice = User.objects.create_user(username='alice', password='p')
        cls.bob = User.objects.create_user(username='bob', password='p')

    def test_create_group_conversation(self):
        conv = Conversation.objects.create(
            type=Conversation.Type.GROUP, name='Test', created_by=self.alice,
        )
        self.assertEqual(conv.type, Conversation.Type.GROUP)
        self.assertEqual(conv.name, 'Test')
        self.assertEqual(conv.members.count(), 0)

    def test_add_member(self):
        conv = Conversation.objects.create(
            type=Conversation.Type.GROUP, name='G1', created_by=self.alice,
        )
        cm = ConversationMember.objects.create(
            conversation=conv, user=self.bob, role=ConversationMember.Role.MEMBER,
        )
        self.assertEqual(conv.members.count(), 1)
        self.assertIn(cm, conv.members.all())

    def test_unique_member_constraint(self):
        conv = Conversation.objects.create(
            type=Conversation.Type.GROUP, name='G2', created_by=self.alice,
        )
        ConversationMember.objects.create(
            conversation=conv, user=self.bob,
        )
        from django.db import IntegrityError
        with self.assertRaises(IntegrityError):
            ConversationMember.objects.create(
                conversation=conv, user=self.bob,
            )

    def test_group_str(self):
        conv = Conversation.objects.create(
            type=Conversation.Type.GROUP, name='MyGroup', created_by=self.alice,
        )
        expected = f'Conversation #{conv.id} (Group Chat)'
        self.assertEqual(str(conv), expected)


class GroupViewTests(TestCase):
    """Test group CRUD views using chat.Conversation (T22)."""

    GROUPS_URL = reverse('groups')

    @classmethod
    def setUpTestData(cls):
        cls.alice = User.objects.create_user(username='alice', password='p')
        cls.bob = User.objects.create_user(username='bob', password='q')
        Contact.objects.create(user=cls.alice, contact=cls.bob)

    def setUp(self):
        self.client.login(username='alice', password='p')

    def test_groups_page_loads(self):
        response = self.client.get(self.GROUPS_URL)
        self.assertEqual(response.status_code, 200)
        self.assertTemplateUsed(response, 'pages/chat.html')

    def test_groups_requires_login(self):
        self.client.post(reverse('logout'))
        response = self.client.get(self.GROUPS_URL)
        self.assertEqual(response.status_code, 302)

    def test_create_group(self):
        from chat.tests.group_requests import standalone_document
        self.client.post(reverse('group_create'), {'name': 'Alpha', '_group_document': standalone_document(self.client)})
        self.assertTrue(
            Conversation.objects.filter(
                name='Alpha', type=Conversation.Type.GROUP,
            ).exists(),
        )
        conv = Conversation.objects.get(name='Alpha', type=Conversation.Type.GROUP)
        self.assertTrue(
            ConversationMember.objects.filter(
                conversation=conv, user=self.alice, role='owner',
            ).exists(),
        )

    def test_create_group_empty_name(self):
        from chat.tests.group_requests import standalone_document
        result = self.client.post(reverse('group_create'), {'name': '', '_group_document': standalone_document(self.client)})
        self.assertEqual(result.status_code, 400)
        self.assertFalse(
            Conversation.objects.filter(type=Conversation.Type.GROUP).exists(),
        )

    def test_group_detail_loads(self):
        conv = Conversation.objects.create(
            type=Conversation.Type.GROUP, name='Beta', created_by=self.alice,
        )
        ConversationMember.objects.create(
            conversation=conv, user=self.alice, role=ConversationMember.Role.OWNER,
        )
        response = self.client.get(
            reverse('group_detail', args=[conv.id]),
        )
        self.assertEqual(response.status_code, 200)

    def test_group_detail_redirects_non_member(self):
        conv = Conversation.objects.create(
            type=Conversation.Type.GROUP, name='Secret', created_by=self.bob,
        )
        response = self.client.get(
            reverse('group_detail', args=[conv.id]),
        )
        self.assertRedirects(response, self.GROUPS_URL)

    def test_add_member_to_group(self):
        conv = Conversation.objects.create(
            type=Conversation.Type.GROUP, name='Gamma', created_by=self.alice,
        )
        ConversationMember.objects.create(
            conversation=conv, user=self.alice, role=ConversationMember.Role.OWNER,
        )
        response = self.client.post(
            reverse('group_add_member', args=[conv.id]),
            {'username': 'bob'},
        )
        self.assertRedirects(
            response, reverse('group_detail', args=[conv.id]),
        )
        self.assertTrue(
            ConversationMember.objects.filter(
                conversation=conv, user=self.bob,
            ).exists(),
        )

    def test_add_non_contact_to_group(self):
        stranger = User.objects.create_user(username='stranger', password='x')
        conv = Conversation.objects.create(
            type=Conversation.Type.GROUP, name='Delta', created_by=self.alice,
        )
        ConversationMember.objects.create(
            conversation=conv, user=self.alice, role=ConversationMember.Role.OWNER,
        )
        response = self.client.post(
            reverse('group_add_member', args=[conv.id]),
            {'username': 'stranger'},
        )
        self.assertFalse(
            ConversationMember.objects.filter(
                conversation=conv, user=stranger,
            ).exists(),
        )

    def test_leave_group(self):
        conv = Conversation.objects.create(
            type=Conversation.Type.GROUP, name='Epsilon', created_by=self.alice,
        )
        ConversationMember.objects.create(
            conversation=conv, user=self.alice,
        )
        response = self.client.post(
            reverse('group_leave', args=[conv.id]),
        )
        self.assertRedirects(response, self.GROUPS_URL)
        membership = ConversationMember.objects.get(
            conversation=conv, user=self.alice,
        )
        self.assertEqual(membership.status, ConversationMember.Status.LEFT)

    # ── T23: authorization tests ───────────────────────────────────

    def test_non_member_cannot_add_member(self):
        """Outsider cannot add members by guessing a group ID."""
        conv = Conversation.objects.create(
            type=Conversation.Type.GROUP, name='Outsider', created_by=self.bob,
        )
        # alice is not a member
        response = self.client.post(
            reverse('group_add_member', args=[conv.id]),
            {'username': 'bob'},
        )
        self.assertFalse(
            ConversationMember.objects.filter(
                conversation=conv, user=self.bob,
            ).exists(),
        )

    def test_regular_member_cannot_add_member(self):
        """Regular member without admin role cannot add others."""
        conv = Conversation.objects.create(
            type=Conversation.Type.GROUP, name='Regular', created_by=self.bob,
        )
        ConversationMember.objects.create(
            conversation=conv, user=self.bob, role=ConversationMember.Role.OWNER,
        )
        ConversationMember.objects.create(
            conversation=conv, user=self.alice, role=ConversationMember.Role.MEMBER,
        )
        self.client.login(username='alice', password='p')
        response = self.client.post(
            reverse('group_add_member', args=[conv.id]),
            {'username': 'stranger'},
        )
        # alice is a member but not an admin — should be blocked
        stranger = User.objects.filter(username='stranger').first()
        self.assertFalse(
            ConversationMember.objects.filter(
                conversation=conv, user=stranger,
            ).exists(),
        )

    def test_add_member_requires_login(self):
        """Unauthenticated user cannot add members."""
        conv = Conversation.objects.create(
            type=Conversation.Type.GROUP, name='Auth', created_by=self.alice,
        )
        self.client.post(reverse('logout'))
        response = self.client.post(
            reverse('group_add_member', args=[conv.id]),
            {'username': 'bob'},
        )
        self.assertTrue(response.status_code in (301, 302))

# ── P2 T23: Notification settings API ───────────────────────────

class GeneralAndChatFolderSettingsApiTests(TestCase):
    def setUp(self):
        self.user = User.objects.create_user(username='settingstest', password='p')
        self.client.force_login(self.user)

    def test_general_settings_are_persisted_and_sanitized(self):
        response = self.client.get('/api/settings/general/')
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()['settings']['theme'], 'system')

        response = self.client.post(
            '/api/settings/general/',
            data=json.dumps({
                'theme': 'dark',
                'wallpaper': 'green',
                'message_font_size': 99,
                'time_format': '12h',
                'power_saving': True,
            }),
            content_type='application/json',
        )
        self.assertEqual(response.status_code, 200)

        settings = self.client.get('/api/settings/general/').json()['settings']
        self.assertEqual(settings['theme'], 'dark')
        self.assertEqual(settings['wallpaper'], 'green')
        self.assertEqual(settings['message_font_size'], '24')
        self.assertEqual(settings['time_format'], '12h')
        self.assertTrue(settings['power_saving'])

    def test_chat_folder_settings_are_persisted_and_sanitized(self):
        response = self.client.post(
            '/api/settings/chat-folders/',
            data=json.dumps({
                'folders_view': 'sidebar',
                'folders': [
                    {
                        'id': 'work',
                        'name': 'Work',
                        'chat_count': -3,
                        'created_at': '2026-06-14T00:00:00.000Z',
                    },
                    {'id': 'empty', 'name': '   '},
                ],
            }),
            content_type='application/json',
        )
        self.assertEqual(response.status_code, 200)

        settings = self.client.get('/api/settings/chat-folders/').json()['settings']
        self.assertEqual(settings['folders_view'], 'sidebar')
        self.assertEqual(len(settings['folders']), 1)
        self.assertEqual(settings['folders'][0]['name'], 'Work')
        self.assertEqual(settings['folders'][0]['chat_count'], 0)

    def test_settings_require_login(self):
        self.client.logout()
        general = self.client.get('/api/settings/general/')
        folders = self.client.get('/api/settings/chat-folders/')
        self.assertEqual(general.status_code, 401)
        self.assertEqual(folders.status_code, 401)


class NotificationSettingsApiTests(TestCase):
    def setUp(self):
        self.user = User.objects.create_user(username='ntest', password='p')

    def _get(self):
        self.client.login(username='ntest', password='p')
        return self.client.get('/api/settings/notifications/')

    def _put(self, data):
        self.client.login(username='ntest', password='p')
        return self.client.put(
            '/api/settings/notifications/update/',
            data=json.dumps(data),
            content_type='application/json',
        )

    def test_get_returns_defaults(self):
        resp = self._get()
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertTrue(data['display_notifications'])
        self.assertTrue(data['offline_notifications'])
        self.assertEqual(data['notification_sound'], 'default')
        self.assertEqual(data['volume'], 80)

    def test_update_changes_settings(self):
        resp = self._put({'volume': 50, 'notification_sound': 'off', 'display_notifications': False})
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertFalse(data['display_notifications'])
        self.assertEqual(data['volume'], 50)
        self.assertEqual(data['notification_sound'], 'off')

    def test_get_reflects_update(self):
        self._put({'private_chat_notifications': False})
        resp = self._get()
        self.assertFalse(resp.json()['private_chat_notifications'])

    def test_update_requires_login(self):
        resp = self.client.put(
            '/api/settings/notifications/update/',
            data=json.dumps({'volume': 10}),
            content_type='application/json',
        )
        self.assertEqual(resp.status_code, 401)

    def test_get_is_idempotent(self):
        first = self._get()
        second = self._get()
        self.assertEqual(first.json(), second.json())

    def test_update_clamps_volume(self):
        resp = self._put({'volume': 150})
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.json()['volume'], 100)

    def test_update_rejects_invalid_sound(self):
        resp = self._put({'notification_sound': 'chime'})
        self.assertEqual(resp.status_code, 400)

# ── P2 T30: QR card API ─────────────────────────────────────────

class QrCardApiTests(TestCase):
    def setUp(self):
        self.user = User.objects.create_user(username='qrtest', password='p')

    def test_qr_card_returns_profile(self):
        self.client.login(username='qrtest', password='p')
        resp = self.client.get('/api/qr-card/')
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertEqual(data['username'], 'qrtest')
        self.assertIn('nickname', data)

    def test_qr_card_requires_login(self):
        resp = self.client.get('/api/qr-card/')
        self.assertEqual(resp.status_code, 401)

# ── P2 T35: Multi-account context ────────────────────────────────

class AvatarAndProfilePrivacyTests(TestCase):
    @classmethod
    def setUpClass(cls):
        # avatar_crop_save_view writes through the default storage into the
        # real MEDIA_ROOT. Point it at a throwaway directory so the suite
        # never leaves files in media/avatars/. Keep the Path type used by
        # settings, since other code builds paths with MEDIA_ROOT / '...'.
        cls._media_root = Path(tempfile.mkdtemp(prefix='ichat-test-media-'))
        cls.enterClassContext(override_settings(MEDIA_ROOT=cls._media_root))
        cls.addClassCleanup(shutil.rmtree, cls._media_root, ignore_errors=True)
        super().setUpClass()

    def setUp(self):
        self.alice = User.objects.create_user(username='avataralice', password='p')
        self.bob = User.objects.create_user(username='avatarbob', password='p')
        self.mallory = User.objects.create_user(username='avatarmallory', password='p')
        Contact.objects.create(user=self.alice, contact=self.bob)
        self.client.login(username='avataralice', password='p')

    def test_qr_card_respects_private_profile_fields(self):
        profile = self.alice.profile
        profile.bio = 'private bio'
        profile.phone_number = '123456'
        profile.save()
        privacy, _ = UserPrivacySettings.objects.get_or_create(user=self.alice)
        privacy.bio_visibility = 'nobody'
        privacy.phone_number_visibility = 'contacts'
        privacy.save()

        resp = self.client.get('/api/qr-card/')

        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.json()['bio'], '')
        self.assertEqual(resp.json()['phone_number'], '')

    def test_avatar_crop_rejects_non_image_payload(self):
        payload = 'data:image/png;base64,' + base64.b64encode(b'<script>alert(1)</script>').decode()
        resp = self.client.post('/api/profile/avatar/crop/', {'cropped_data': payload},
                                HTTP_X_PROFILE_COMMAND=_profile_ticket(self.client, 'avatar'))
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(resp.json()['error'], 'invalid_image')

    def test_avatar_crop_accepts_real_image(self):
        buffer = io.BytesIO()
        Image.new('RGB', (4, 4), color='red').save(buffer, format='PNG')
        payload = 'data:image/png;base64,' + base64.b64encode(buffer.getvalue()).decode()
        resp = self.client.post('/api/profile/avatar/crop/', {'cropped_data': payload},
                                HTTP_X_PROFILE_COMMAND=_profile_ticket(self.client, 'avatar'))
        self.assertEqual(resp.status_code, 200)

    def test_profile_updates_only_include_self_and_contacts(self):
        UserProfileUpdateLog.objects.create(user=self.alice)
        UserProfileUpdateLog.objects.create(user=self.bob)
        hidden = UserProfileUpdateLog.objects.create(user=self.mallory)

        resp = self.client.get('/api/profile/updates/')

        self.assertEqual(resp.status_code, 200)
        update_user_ids = {item['user_id'] for item in resp.json()['updates']}
        self.assertIn(self.alice.id, update_user_ids)
        self.assertIn(self.bob.id, update_user_ids)
        self.assertNotIn(hidden.user_id, update_user_ids)


class MultiAccountApiTests(TestCase):
    def setUp(self):
        self.user = User.objects.create_user(username='mactest', password='p')

    def test_get_returns_default(self):
        self.client.login(username='mactest', password='p')
        resp = self.client.get('/api/account/context/')
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.json()['context_json'], {})

    def test_update_persists(self):
        self.client.login(username='mactest', password='p')
        blob = {'accounts': [{'id': 1, 'label': 'Work'}]}
        resp = self.client.put(
            '/api/account/context/update/',
            data=json.dumps({'context_json': blob}),
            content_type='application/json',
        )
        self.assertEqual(resp.json()['context_json'], blob)

# ── P2 T36: Session management API ───────────────────────────────

class SessionApiTests(TestCase):
    def setUp(self):
        self.user = User.objects.create_user(username='sestest', password='p')

    def test_session_list_requires_login(self):
        resp = self.client.get('/api/sessions/')
        self.assertEqual(resp.status_code, 401)

    def test_logged_in_user_has_sessions(self):
        self.client.login(username='sestest', password='p')
        resp = self.client.get('/api/sessions/')
        self.assertEqual(resp.status_code, 200)
        self.assertGreater(len(resp.json()['sessions']), 0)
