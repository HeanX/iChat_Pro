import itertools
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from pathlib import Path
from threading import Event
from unittest.mock import patch
from uuid import uuid4

from asgiref.sync import async_to_sync, sync_to_async
from channels.layers import get_channel_layer
from channels.testing import WebsocketCommunicator
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, utils
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from django.conf import settings
from django.contrib.auth import get_user_model
from django.contrib.sessions.models import Session
from django.core.cache import cache
from django.core.exceptions import ImproperlyConfigured
from django.db import connection, connections
from django.test import Client, SimpleTestCase, TestCase, TransactionTestCase, override_settings
from django.utils import timezone

from accounts import e2ee_crypto as crypto, e2ee_views
from accounts.e2ee_access import ACTIVE, BOUND_DEVICE, LEGACY, REVOKED, UNBOUND, SessionAccess, access_error
from accounts.e2ee_vault import PIN, RECOVERY, revocation_scope
from accounts.models import (
    DevicePairingSession, UserBackupKey, UserCrossSigningKey, UserDevice, UserDeviceCertificate,
    UserDeviceSession, UserDeviceVmkWrap, UserKeyVault, UserKeyVaultSlot, UserPublicKey, UserRootKeyEnvelope,
)

API = '/api/keys/'
VAULT = API + 'vault/'
PASSWORD = 'account login fixture 93'
V3 = {'X-iChat-E2EE-Cap': 'v3'}
FAST_PASSWORDS = ['django.contrib.auth.hashers.MD5PasswordHasher']


class Key:
    def __init__(self, number):
        self.private = ec.derive_private_key(number, ec.SECP256R1())
        self.public = self.private.public_key()
        self.spki = crypto.b64(self.public.public_bytes(
            serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo,
        ))
        self.point = crypto.b64(self.public.public_bytes(
            serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint,
        ))

    def sign(self, payload):
        der = self.private.sign(crypto.canonical_json(payload), ec.ECDSA(hashes.SHA256()))
        return crypto.b64(b''.join(number.to_bytes(32, 'big') for number in utils.decode_dss_signature(der)))


class VaultFixture:
    def setUp(self):
        super().setUp()
        cache.clear()
        self.counter = itertools.count(1)
        self.user = get_user_model().objects.create_user('vault-fixture', password=PASSWORD)
        self.owner = self.client_with_login()
        self.wallet, self.root = self.enrolment()
        response = self.post(self.owner, VAULT + 'init/', self.wallet)
        self.assertEqual(response.status_code, 201, response.content)

    def client_with_login(self, *, v3=True):
        client = Client(headers=V3 if v3 else {})
        client.force_login(self.user)
        return client

    @staticmethod
    def post(client, url, payload):
        return client.post(url, payload, content_type='application/json')

    def key(self):
        return Key(next(self.counter))

    def blob(self, size=40):
        return crypto.b64(next(self.counter).to_bytes(size, 'big'))

    def slot(self, version):
        return {'slot_version': version, 'kdf_salt': self.blob(16), 'auth_verifier': self.blob(32),
                'wrapped_vmk': self.blob(), 'wrapped_root_wrap_key': self.blob()}

    def cross(self, kind, version, key, master):
        fingerprint = crypto.sha256(crypto.decode64(master.spki)).hex().upper()
        return {'key_version': version, 'public_spki': key.spki, 'master_signature': master.sign([
            f'ichat-cs-{kind.lower()}-v1', self.user.pk, fingerprint, version, key.spki,
        ])}

    def backup(self, ssk, ssk_version, epoch):
        backup = self.key()
        return {'backup_epoch': epoch, 'public_spki': backup.spki,
                'ssk_signature': ssk.sign(['ichat-cs-backup-v1', self.user.pk, ssk_version, epoch, backup.spki])}

    def make_device(self, name, ssk, *, ssk_version=1, mode='persistent'):
        enc, sign = self.key(), self.key()
        result = {'device_id': name, 'device_enc_public_spki': enc.spki,
                  'device_sign_public_spki': sign.spki, 'vmk_storage_mode': mode,
                  'ssk_version': ssk_version}
        result['ssk_signature'] = self.cert(ssk, ssk_version, result)
        return result, sign

    def cert(self, ssk, version, device):
        return ssk.sign([
            'ichat-cs-device-v1', self.user.pk, version, device['device_id'],
            device['device_enc_public_spki'], device['device_sign_public_spki'],
        ])

    def confirm_compat_sync(self, envelope, spki, key_version, ssk=None):
        envelope['compat_key_sync'] = (ssk or self.root['ssk']).sign([
            'ichat-vault-compat-sync-v1', self.user.pk, key_version, spki,
            envelope['vault_version'], envelope['vmk_epoch'],
            crypto.sha256(crypto.decode64(envelope['ciphertext'])).hex(),
        ])
        return envelope

    def enrolment(self, version=1):
        master, ssk, usk, identity = [self.key() for _ in range(4)]
        device, sign = self.make_device(f'device-root-{version}', ssk, ssk_version=version)
        payload = {
            'root_envelope': {'root_version': version, 'root_wrap_version': version, 'ciphertext': self.blob()},
            'vault': {'vault_version': version, 'vmk_epoch': version, 'ciphertext': self.blob()},
            'msk': {'key_version': version, 'public_spki': master.spki},
            'ssk': self.cross('SSK', version, ssk, master), 'usk': self.cross('USK', version, usk, master),
            'backup_key': self.backup(ssk, version, version),
            'device': device, 'compat_key': {'identity_public_key': identity.spki},
            'slots': {PIN: self.slot(version), RECOVERY: self.slot(version)},
        }
        self.confirm_compat_sync(payload['vault'], identity.spki, version, ssk)
        return payload, {'msk': master, 'ssk': ssk, 'device_sign': sign, 'compat': identity}

    def slot_proof(self, client, slot_type, action, before, after, payload, *, credential=RECOVERY,
                   master=None, submitted=None):
        nonce = self.issue_challenge(client, 'slot-update')
        verifier = submitted if submitted is not None else payload['auth_verifier']
        master = master or self.root['msk']
        return {
            'auth_slot_type': credential, 'auth_verifier': self.wallet['slots'][credential]['auth_verifier'],
            'challenge_nonce': nonce,
            'msk_signature': master.sign([
                'ichat-slot-update-v1', self.user.pk, 1, slot_type, action, before, after,
                crypto.sha256(crypto.decode64(verifier)).hex(), crypto.sha256(crypto.canonical_json(payload)).hex(), nonce,
            ]),
        }

    def issue_challenge(self, client, purpose):
        response = self.post(client, VAULT + 'challenge/', {'purpose': purpose})
        self.assertEqual(response.status_code, 200, response.content)
        return response.json()['challenge_nonce']

    def unlock_for(self, client, device, *, slot_type=RECOVERY, include_root=False, verifier=None):
        return self.post(client, VAULT + 'unlock/', {
            'slot_type': slot_type, 'auth_verifier': verifier or self.wallet['slots'][slot_type]['auth_verifier'],
            'include_root': include_root, 'pending_device_id': device['device_id'],
            'pending_device_enc_spki': device['device_enc_public_spki'],
            'pending_device_sign_spki': device['device_sign_public_spki'],
        })

    def register_for(self, client, device, sign, token):
        return self.post(client, API + 'devices/', {
            **device, 'unlock_token': token, 'device_signature': sign.sign([
                'ichat-register-device-v1', self.user.pk, device['device_id'],
                device['device_enc_public_spki'], device['device_sign_public_spki'],
                crypto.sha256(token.encode()).hex(),
            ]),
        })

    def add_device(self, name, mode='persistent'):
        client = self.client_with_login()
        device, sign = self.make_device(name, self.root['ssk'], mode=mode)
        result = self.unlock_for(client, device)
        self.assertEqual(result.status_code, 200, result.content)
        response = self.register_for(client, device, sign, result.json()['unlock_token'])
        self.assertEqual(response.status_code, 201, response.content)
        return client, device, sign

    def attach(self, client, device, sign, **options):
        nonce = self.issue_challenge(client, 'attach-session')
        return self.post(client, API + f"devices/{device['device_id']}/attach-session/", {
            'challenge_nonce': nonce, 'device_signature': sign.sign([
                'ichat-attach-session-v1', self.user.pk, device['device_id'], nonce,
            ]), **options,
        })

    def confirm(self, client, device, token):
        return self.post(client, API + f"devices/{device['device_id']}/confirm-unlock/", {'unlock_token': token})

    def begin_pairing(self, client, device, key):
        response = self.post(client, API + 'pairing/start/', {
            'pending_device_id': device['device_id'], 'pending_device_enc_spki': device['device_enc_public_spki'],
            'pending_device_sign_spki': device['device_sign_public_spki'], 'pk_new_b64': key.point,
        })
        self.assertEqual(response.status_code, 201, response.content)
        return response.json()

    def pair_post(self, client, sid, action, data=None):
        return self.post(client, API + f'pairing/{sid}/{action}/', data or {})

    def pair_get(self, client, sid, action):
        return client.get(API + f'pairing/{sid}/{action}/')

    def pair_until_complete(self, client, device):
        new, old = self.key(), self.key()
        start = self.begin_pairing(client, device, new)
        sid = start['session_id']
        self.assertEqual(self.pair_get(client, sid, 'secret').status_code, 409)
        self.assertEqual(self.pair_get(self.owner, sid, 'status').json()['status'], 'started')
        commitment = crypto.b64(crypto.sas_commitment(old.point, start['start_payload']))
        result = self.pair_post(self.owner, sid, 'accept', {'commitment': commitment})
        self.assertEqual(result.status_code, 200, result.content)
        result = self.pair_post(self.owner, sid, 'key', {'pk_old_b64': new.point})
        self.assertEqual(result.json()['error'], 'invalid_vault_proof')
        self.assertEqual(self.pair_post(self.owner, sid, 'key', {'pk_old_b64': old.point}).status_code, 200)
        transcript = crypto.sas_transcript(sid, self.user.pk, self.wallet['device']['device_id'], device['device_id'],
                                           device['device_enc_public_spki'], device['device_sign_public_spki'],
                                           new.point, old.point)
        material = crypto.sas_material(new.private.exchange(ec.ECDH(), old.public), transcript)
        mac_new, mac_old = (crypto.b64(material[field]) for field in ['mac_new', 'mac_old'])
        self.assertEqual(self.pair_post(client, sid, 'mac', {'mac': mac_new}).status_code, 200)
        self.assertEqual(self.pair_post(self.owner, sid, 'mac', {'mac': mac_old,
                                                               'verified_peer_mac': mac_new}).status_code, 200)
        nonce = bytes(range(12))
        aes = AESGCM(material['pair_wrap_key'])
        plaintext = {'vmk_b64': self.blob(32), 'vmk_epoch': 1}
        bundle = aes.encrypt(nonce, crypto.canonical_json(plaintext), material['delivery_aad'])
        complete = {'ssk_version': 1, 'ssk_signature': device['ssk_signature'], 'nonce': crypto.b64(nonce),
                    'ciphertext': crypto.b64(bundle)}
        self.assertEqual(self.pair_post(self.owner, sid, 'complete', complete).status_code, 409)
        self.assertEqual(self.pair_post(client, sid, 'mac', {'verified_peer_mac': mac_old}).status_code, 200)
        self.assertEqual(self.pair_post(self.owner, sid, 'complete', complete).status_code, 200)
        self.assertEqual(self.pair_get(self.owner, sid, 'secret').status_code, 404)
        result = self.pair_get(client, sid, 'secret')
        self.assertEqual(result.status_code, 200, result.content)
        grant = result.json()
        self.assertEqual(json.loads(aes.decrypt(crypto.decode64(grant['nonce']),
                                               crypto.decode64(grant['ciphertext']), material['delivery_aad'])),
                         plaintext)
        return sid, grant['unlock_token']


@override_settings(PASSWORD_HASHERS=FAST_PASSWORDS)
class VaultApiTests(VaultFixture, TestCase):
    def test_unlocked_device_can_update_vault_ciphertext_with_compare_and_swap(self):
        envelope = {'vault_version': 2, 'vmk_epoch': 1, 'ciphertext': self.blob()}
        data = {'expected_vault_version': 1, 'vault': envelope}
        self.assertEqual(self.post(self.client_with_login(), VAULT, data).status_code, 403)
        self.assertEqual(self.post(self.owner, VAULT, {
            **data, 'vault': {**envelope, 'vmk_epoch': 2},
        }).status_code, 400)
        response = self.post(self.owner, VAULT, data)
        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(response.json(), {'vault_version': 2})
        self.assertEqual(self.owner.get(VAULT).json()['vault'], envelope)
        self.assertEqual(self.post(self.owner, VAULT, data).json()['error'], 'vault_version_conflict')

    def test_status_root_isolation_and_credential_grant_binding(self):
        self.assertEqual(self.post(self.owner, VAULT + 'init/', {}).status_code, 409)
        client = self.client_with_login()
        status = client.get(VAULT + 'status/').json()
        self.assertEqual(set(status['enabled_slots']), {PIN, RECOVERY})
        for field in ['ciphertext', 'wrapped_vmk', 'auth_verifier', 'sealed_payload']:
            self.assertNotIn(field, json.dumps(status))
        slot = UserKeyVaultSlot.objects.get(user=self.user, slot_type=RECOVERY)
        self.assertNotIn(self.wallet['slots'][RECOVERY]['wrapped_vmk'], slot.sealed_payload)
        self.assertNotEqual(self.wallet['slots'][RECOVERY]['auth_verifier'], slot.verifier_digest)
        self.assertEqual(client.get(VAULT).json()['error'], 'device_not_bound')
        self.assertEqual(client.get(API + 'devices/').json()['error'], 'device_not_bound')

        device, sign = self.make_device('second', self.root['ssk'])
        result = self.unlock_for(client, device, include_root=True).json()
        self.assertEqual(result['root_envelope'], self.wallet['root_envelope'])
        self.assertEqual(result['wrapped_root_wrap_key'], self.wallet['slots'][RECOVERY]['wrapped_root_wrap_key'])
        token = result['unlock_token']
        self.assertEqual(self.register_for(self.client_with_login(), device, sign, token).json()['error'],
                         'unlock_token_invalidated')
        self.assertEqual(self.register_for(client, device, self.key(), token).json()['error'], 'invalid_vault_proof')
        self.assertEqual(self.register_for(client, device, sign, token).status_code, 201)
        self.assertEqual(client.session[BOUND_DEVICE], 'second')
        self.assertEqual(UserKeyVault.objects.get(user=self.user).unlock_grants, {})
        self.assertNotIn('root_envelope', client.get(VAULT).json())
        self.assertEqual(len(client.get(API + 'devices/').json()['devices']), 2)

    def test_pin_progressive_locks_and_recovery_unfreeze(self):
        device, _ = self.make_device('pin-target', self.root['ssk'])
        wrong = self.blob(32)
        for attempt in range(1, 11):
            result = self.unlock_for(self.owner, self.wallet['device'], slot_type=PIN, verifier=wrong)
            expected = 'pin_frozen' if attempt == 10 else 'pin_locked' if attempt in (5, 8) else 'invalid_vault_proof'
            self.assertEqual(result.json()['error'], expected)
            if attempt in (5, 8):
                self.assertEqual(self.unlock_for(self.owner, device, slot_type=PIN).json()['error'], 'pin_locked')
                UserKeyVaultSlot.objects.filter(user=self.user, slot_type=PIN).update(
                    locked_until=timezone.now() - timedelta(seconds=1),
                )
        self.assertEqual(self.unlock_for(self.owner, device, slot_type=PIN).json()['error'], 'pin_frozen')
        wrapped = self.slot(2)
        data = {'expected_vault_version': 1, 'slot_type': PIN, 'action': 'update', 'current_slot_version': 1,
                'new_slot_version': 2, 'wrapped_payload': wrapped,
                'proof': self.slot_proof(self.owner, PIN, 'update', 1, 2, wrapped)}
        self.assertEqual(self.post(self.owner, VAULT + 'slots/', data).status_code, 200)
        self.assertEqual(self.unlock_for(self.owner, self.wallet['device'], slot_type=PIN,
                                         verifier=wrapped['auth_verifier']).status_code, 200)

    def test_pin_failures_across_unlock_slots_and_tier_two_commit_before_return(self):
        _, target, _ = self.add_device('pin-attempt-target')
        slot = UserKeyVaultSlot.objects.get(user=self.user, slot_type=PIN)
        invalid_pin = {'auth_slot_type': PIN, 'auth_verifier': self.blob(32)}
        update = {
            'expected_vault_version': 1, 'slot_type': PIN, 'action': 'update', 'current_slot_version': 1,
            'new_slot_version': 2, 'wrapped_payload': self.slot(2), 'proof': invalid_pin,
        }
        rotate = {
            'tier': 'compromised_device', 'device_id': target['device_id'], 'expected_vault_version': 1,
            'slots': {PIN: {'proof': invalid_pin}, RECOVERY: {}},
        }
        actions = [
            lambda: self.unlock_for(self.owner, self.wallet['device'], slot_type=PIN, verifier=invalid_pin['auth_verifier']),
            lambda: self.post(self.owner, VAULT + 'slots/', update),
            lambda: self.post(self.owner, VAULT + 'reset/', rotate),
        ]
        now = timezone.now()
        for attempt in range(1, 11):
            with self.subTest(attempt=attempt), patch('accounts.e2ee_vault.timezone.now', return_value=now):
                response = actions[(attempt - 1) % len(actions)]()
                slot.refresh_from_db()
                self.assertEqual(slot.failed_attempts, attempt)
                if attempt in (5, 8):
                    self.assertEqual((response.status_code, response.json()['error']), (429, 'pin_locked'))
                    self.assertEqual(slot.locked_until, now + timedelta(minutes=5 if attempt == 5 else 30))
                    for action in actions:
                        self.assertEqual(action().json()['error'], 'pin_locked')
                    slot.refresh_from_db()
                    self.assertEqual(slot.failed_attempts, attempt)
                    now = slot.locked_until + timedelta(seconds=1)
                elif attempt == 10:
                    self.assertEqual((response.status_code, response.json()['error']), (403, 'pin_frozen'))
                    self.assertTrue(slot.frozen)
                else:
                    self.assertEqual((response.status_code, response.json()['error']), (403, 'invalid_vault_proof'))
        self.assertFalse(UserDevice.objects.get(device_id=target['device_id']).is_revoked)
        self.assertEqual(UserKeyVault.objects.get(user=self.user).vault_version, 1)
        self.assertEqual(slot.slot_version, 1)

    def test_slot_dual_proof_version_and_immediate_token_invalidation(self):
        client = self.client_with_login()
        device, sign = self.make_device('late-device', self.root['ssk'])
        token = self.unlock_for(client, device, slot_type=PIN).json()['unlock_token']
        wrapped = self.slot(2)
        data = {'expected_vault_version': 1, 'slot_type': PIN, 'action': 'update', 'current_slot_version': 1,
                'new_slot_version': 2, 'wrapped_payload': wrapped}
        proof = self.slot_proof(self.owner, PIN, 'update', 1, 2, wrapped)
        for bad in [
            {**proof, 'auth_verifier': self.blob(32)},
            {**proof, 'msk_signature': self.slot_proof(self.owner, PIN, 'update', 1, 2, wrapped,
                                                      master=self.key())['msk_signature']},
        ]:
            self.assertEqual(self.post(self.owner, VAULT + 'slots/', {**data, 'proof': bad}).json()['error'],
                             'invalid_vault_proof')
        self.assertEqual(self.post(self.owner, VAULT + 'slots/', {**data, 'proof': proof, 'new_slot_version': 3})
                         .status_code, 400)
        result = self.post(self.owner, VAULT + 'slots/', {**data, 'proof': proof})
        self.assertEqual(result.status_code, 200, result.content)
        self.assertEqual(self.register_for(client, device, sign, token).json()['error'], 'unlock_token_invalidated')
        replay = self.post(self.owner, VAULT + 'slots/', {**data, 'proof': proof})
        self.assertEqual(replay.status_code, 400)
        self.assertEqual(self.post(self.owner, VAULT + 'slots/', {**data, 'slot_type': RECOVERY,
                                                                 'action': 'disable'}).status_code, 400)

    def test_enrollment_records_only_the_confirmed_roaming_compat_version(self):
        for included in (False, True):
            with self.subTest(included=included):
                self.user = get_user_model().objects.create_user(f'reused-compat-{included}')
                client = self.client_with_login()
                payload, _ = self.enrolment()
                self.assertEqual(self.post(client, API + 'upload/', payload['compat_key']).status_code, 201)
                if not included:
                    del payload['vault']['compat_key_sync']
                response = self.post(client, VAULT + 'init/', payload)
                self.assertEqual(response.status_code, 201, response.content)
                self.assertEqual(UserKeyVault.objects.get(user=self.user).synced_compat_key_version,
                                 1 if included else None)
                self.assertEqual(UserKeyVault.objects.get(user=self.user).synced_compat_vault_version,
                                 1 if included else None)

    def test_compat_upload_idempotency_and_rotation_are_atomic(self):
        old = self.wallet['compat_key']
        new = {'identity_public_key': self.key().spki}
        v2 = self.client_with_login(v3=False)
        v3 = self.client_with_login()
        for client in (self.owner, v2, v3):
            self.assertEqual(self.post(client, API + 'upload/', old).status_code, 200)
            result = self.post(client, API + 'upload/', {**new, 'initial_only': True})
            self.assertEqual((result.status_code, result.json()['error']),
                             (409, 'vault_managed_key_rotation_required'))
        payload = {'expected_vault_version': 1, 'compat_key': new,
                   'vault': {'vault_version': 2, 'vmk_epoch': 1, 'ciphertext': self.blob()}}
        self.assertEqual(self.post(v2, VAULT + 'rotate-compat-key/', payload).status_code, 400)
        self.assertEqual(self.post(v3, VAULT + 'rotate-compat-key/', payload).status_code, 403)
        self.assertEqual(self.post(self.owner, VAULT + 'rotate-compat-key/',
                                   {**payload, 'vault': {**payload['vault'], 'ciphertext': 'bad'}}).status_code, 400)
        before = UserKeyVault.objects.values().get(user=self.user)
        self.confirm_compat_sync(payload['vault'], new['identity_public_key'], 2)
        sealed = payload['vault']
        for invalid in (
            {key: value for key, value in sealed.items() if key != 'compat_key_sync'},
            {**sealed, 'ciphertext': self.blob()},
            self.confirm_compat_sync(dict(sealed), new['identity_public_key'], 2, ssk=self.key()),
            self.confirm_compat_sync(dict(sealed), old['identity_public_key'], 2),
        ):
            with self.captureOnCommitCallbacks() as rejected_callbacks:
                rejected = self.post(self.owner, VAULT + 'rotate-compat-key/', {**payload, 'vault': invalid})
            self.assertEqual((rejected.status_code, rejected.json()['error']), (400, 'invalid_payload'))
            self.assertEqual(rejected_callbacks, [])
            self.assertEqual(UserKeyVault.objects.values().get(user=self.user), before)
            self.assertEqual(list(UserPublicKey.objects.filter(user=self.user).values_list('key_version', 'is_active')),
                             [(1, True)])
        with self.captureOnCommitCallbacks() as callbacks:
            result = self.post(self.owner, VAULT + 'rotate-compat-key/', payload)
        self.assertEqual(result.status_code, 200, result.content)
        self.assertEqual(len(callbacks), 1)
        self.assertEqual(result.json()['key']['key_version'], 2)
        vault = UserKeyVault.objects.get(user=self.user)
        self.assertEqual(vault.ciphertext, sealed['ciphertext'])
        self.assertEqual((vault.synced_compat_key_version, vault.synced_compat_vault_version), (2, 2))
        self.assertEqual(self.post(self.owner, VAULT + 'rotate-compat-key/', payload).json()['error'],
                         'vault_version_conflict')
        self.assertEqual(self.post(v2, API + 'upload/', old).status_code, 409)
        self.assertEqual(self.post(v2, API + 'upload/', new).status_code, 200)

    def test_pin_disable_rotates_secrets_and_wrap_eligibility_ack_and_logout(self):
        persistent, good, good_sign = self.add_device('good')
        recovery_session, lost_ack, lost_ack_sign = self.add_device('registered-before-lost-ack')
        recovering = Client(headers=V3)
        recovering.cookies.update(recovery_session.cookies)
        memory_session, memory, memory_sign = self.add_device('memory', 'memory_only')
        logged_out, stale, stale_sign = self.add_device('logged-out')
        self.assertEqual(logged_out.get('/logout/').status_code, 302)
        client = self.client_with_login()
        pending, pending_sign = self.make_device('in-flight', self.root['ssk'])
        token = self.unlock_for(client, pending, slot_type=RECOVERY).json()['unlock_token']
        wrapped = {
            'recovery_key': self.slot(2),
            'root_envelope': {'root_version': 1, 'root_wrap_version': 2, 'ciphertext': self.blob()},
            'vault': {'vault_version': 2, 'vmk_epoch': 2, 'ciphertext': self.blob()},
            'backup_key': self.backup(self.root['ssk'], 1, 2),
            'vmk_wraps': {device_id: self.blob() for device_id in (
                self.wallet['device']['device_id'], good['device_id'], lost_ack['device_id']
            )},
        }

        def change(payload):
            return self.post(self.owner, VAULT + 'slots/', {
                'expected_vault_version': 1, 'slot_type': PIN, 'action': 'disable', 'current_slot_version': 1,
                'new_slot_version': 2, 'wrapped_payload': payload, 'proof': self.slot_proof(
                    self.owner, PIN, 'disable', 1, 2, payload, submitted=payload['recovery_key']['auth_verifier'],
                ),
            })

        forged = {**wrapped, 'vmk_wraps': {**wrapped['vmk_wraps'], memory['device_id']: self.blob()}}
        self.assertEqual(change(forged).json()['error'], 'device_list_changed')
        self.assertEqual(UserRootKeyEnvelope.objects.get(user=self.user).root_wrap_version, 1)
        self.assertEqual(UserKeyVault.objects.get(user=self.user).vmk_epoch, 1)
        self.assertEqual(UserBackupKey.objects.get(user=self.user, is_active=True).backup_epoch, 1)
        self.assertTrue(UserKeyVaultSlot.objects.filter(user=self.user, slot_type=PIN).exists())
        self.assertFalse(UserDeviceVmkWrap.objects.exists())
        response = change(wrapped)
        self.assertEqual(response.status_code, 200, response.content)
        self.assertFalse(UserKeyVaultSlot.objects.filter(user=self.user, slot_type=PIN).exists())
        self.assertEqual(UserKeyVaultSlot.objects.get(user=self.user, slot_type=RECOVERY).slot_version, 2)
        self.assertEqual(UserBackupKey.objects.get(user=self.user, is_active=True).backup_epoch, 2)
        self.assertEqual(UserRootKeyEnvelope.objects.get(user=self.user).root_wrap_version, 2)
        self.assertEqual(self.register_for(client, pending, pending_sign, token).json()['error'],
                         'unlock_token_invalidated')
        self.assertEqual(set(UserDeviceVmkWrap.objects.values_list('device__device_id', flat=True)),
                         set(wrapped['vmk_wraps']))
        expiry = UserDeviceVmkWrap.objects.get(device__device_id=good['device_id']).expires_at
        self.assertAlmostEqual((expiry - timezone.now()).total_seconds(), 30 * 86400, delta=5)
        for query in ({}, {'local_vmk_epoch': 0}, {'local_vmk_epoch': 2}, {'local_vmk_epoch': 99}):
            response = persistent.get(VAULT, query)
            self.assertEqual(response.status_code, 200)
            self.assertIn('vault', response.json())
            self.assertNotIn('vmk_wrap', response.json())
        self.assertEqual(persistent.get(VAULT, {'local_vmk_epoch': 'invalid'}).status_code, 400)
        fetched = persistent.get(VAULT, {'local_vmk_epoch': 1}).json()['vmk_wrap']
        self.assertEqual(fetched['wrapped_vmk'], wrapped['vmk_wraps'][good['device_id']])
        ack = {'vmk_epoch': 2, 'vault_version': 2, 'device_signature': good_sign.sign([
            'ichat-vmk-ack-v1', self.user.pk, good['device_id'], 2, 2,
        ])}
        self.assertEqual(self.post(self.owner, VAULT + 'ack-vmk-epoch/', ack).status_code, 403)
        self.assertEqual(self.post(persistent, VAULT + 'ack-vmk-epoch/', ack).status_code, 200)
        self.assertEqual(self.post(persistent, VAULT + 'ack-vmk-epoch/', ack).status_code, 404)
        self.assertNotIn('vmk_wrap', persistent.get(VAULT).json())
        recovered = self.attach(recovering, lost_ack, lost_ack_sign).json()
        self.assertFalse(recovered['requires_vmk_unlock'])
        self.assertEqual(recovered['current_vmk_epoch'], 2)
        self.assertNotIn('vmk_wrap', recovering.get(VAULT, {'local_vmk_epoch': 0}).json())
        self.assertEqual(recovering.get(VAULT, {'local_vmk_epoch': 1}).json()['vmk_wrap']['wrapped_vmk'],
                         wrapped['vmk_wraps'][lost_ack['device_id']])
        recovered_ack = {**ack, 'device_signature': lost_ack_sign.sign([
            'ichat-vmk-ack-v1', self.user.pk, lost_ack['device_id'], 2, 2,
        ])}
        self.assertEqual(self.post(recovering, VAULT + 'ack-vmk-epoch/', recovered_ack).status_code, 200)
        self.assertFalse(UserDeviceVmkWrap.objects.filter(device__device_id=lost_ack['device_id']).exists())
        UserDeviceVmkWrap.objects.update(expires_at=timezone.now() - timedelta(seconds=1))
        self.assertNotIn('vmk_wrap', self.owner.get(VAULT, {'local_vmk_epoch': 1}).json())
        UserDeviceVmkWrap.objects.update(expires_at=expiry)
        owner_key = self.owner.session.session_key
        scoped_logout = self.owner.post('/logout/', {
            'expected_user_id': self.user.pk,
            'expected_session_digest': revocation_scope(self.user.pk, owner_key)['session_digest'],
        })
        self.assertEqual(scoped_logout.status_code, 200)
        self.assertNotIn(settings.SESSION_COOKIE_NAME, scoped_logout.cookies)
        self.assertFalse(Session.objects.filter(pk=owner_key).exists())
        self.assertFalse(UserDeviceSession.objects.filter(session_key=owner_key).exists())
        own_device = UserDevice.objects.get(user=self.user, device_id=self.wallet['device']['device_id'])
        self.assertTrue(own_device.requires_fresh_unlock)
        self.assertFalse(own_device.vmk_wraps.exists())
        relogin = self.client_with_login()
        result = self.attach(relogin, stale, stale_sign)
        self.assertTrue(result.json()['requires_vmk_unlock'])
        self.assertEqual(relogin.get(VAULT).json()['error'], 'device_vmk_locked')
        self.assertNotIn('vmk_wrap', memory_session.get(VAULT).json())
        self.assertTrue(self.attach(memory_session, memory, memory_sign).json()['requires_vmk_unlock'])
        self.assertEqual(memory_session.get(VAULT).json()['error'], 'device_vmk_locked')
        fresh_grant = self.unlock_for(relogin, stale,
                                      verifier=wrapped['recovery_key']['auth_verifier']).json()['unlock_token']
        self.assertEqual(self.confirm(relogin, stale, fresh_grant).status_code, 200)
        self.assertFalse(UserDevice.objects.get(device_id=stale['device_id']).requires_fresh_unlock)

    def test_memory_mode_requires_fresh_proof_and_rejects_other_sessions(self):
        original, device, sign = self.add_device('ephemeral', 'memory_only')
        self.assertEqual(original.get('/logout/?mode=switch').status_code, 302)
        client = self.client_with_login()
        self.assertTrue(self.attach(client, device, sign).json()['requires_vmk_unlock'])
        self.assertEqual(client.get(VAULT).json()['error'], 'device_vmk_locked')
        token = self.unlock_for(client, device).json()['unlock_token']
        other = self.client_with_login()
        self.attach(other, device, sign)
        self.assertEqual(self.confirm(other, device, token).json()['error'], 'unlock_token_invalidated')
        self.assertEqual(self.confirm(client, device, token).status_code, 200)
        self.assertEqual(self.confirm(client, device, token).status_code, 403)
        self.assertNotIn('vmk_wrap', client.get(VAULT).json())

    def test_persistent_device_with_lost_local_vmk_can_request_locked_attachment(self):
        original, device, sign = self.add_device('lost-vmk')
        self.assertEqual(original.get('/logout/?mode=switch').status_code, 302)
        client = self.client_with_login()
        self.assertFalse(self.attach(client, device, sign).json()['requires_vmk_unlock'])
        self.assertEqual(self.attach(client, device, sign, require_vmk_unlock='true').status_code, 400)
        self.assertTrue(self.attach(client, device, sign, require_vmk_unlock=True).json()['requires_vmk_unlock'])
        self.assertEqual(client.get(VAULT).json()['error'], 'device_vmk_locked')
        token = self.unlock_for(client, device).json()['unlock_token']
        self.assertEqual(self.confirm(client, device, token).status_code, 200)
        self.assertEqual(client.get(VAULT).status_code, 200)

    @override_settings(E2EE_ONLINE_SYNC=True)
    def test_online_sync_requires_recent_login_and_pins_one_device(self):
        def start(client, name):
            device, _ = self.make_device(name, self.root['ssk'])
            return self.post(client, API + 'pairing/start/', {
                'online': True, 'pending_device_id': device['device_id'],
                'pending_device_enc_spki': device['device_enc_public_spki'],
                'pending_device_sign_spki': device['device_sign_public_spki'], 'pk_new_b64': self.key().point,
            })

        self.assertEqual(start(self.owner, 'other-entry').json()['error'], 'pairing_device_conflict')
        self.assertEqual(start(self.client_with_login(), 'old').json()['error'], 'invalid_vault_proof')
        fresh = Client(headers=V3)
        self.assertEqual(fresh.post('/login/', {'username': self.user.username, 'password': PASSWORD}).status_code, 302)
        self.assertFalse(fresh.get(VAULT + 'status/').json()['online_sync'])
        self.assertEqual(start(fresh, 'password').json()['error'], 'invalid_vault_proof')
        session = fresh.session
        session['sync_login'] = [self.user.pk, int(time.time()), 'qr']
        session.save()
        self.assertTrue(fresh.get(VAULT + 'status/').json()['online_sync'])
        response = start(fresh, 'online')
        self.assertEqual(response.status_code, 201, response.content)
        sid = response.json()['session_id']
        discover = API + 'pairing/online/'
        self.assertEqual(self.owner.get(discover).json()['offers'], [sid])
        self.assertNotEqual(fresh.get(discover).status_code, 200)
        self.assertEqual(start(fresh, 'different').json()['error'], 'invalid_vault_proof')
        self.assertEqual(self.pair_post(self.owner, sid, 'accept').json()['error'], 'pairing_state_conflict')
        with self.settings(E2EE_ONLINE_SYNC=False):
            self.assertFalse(fresh.get(VAULT + 'status/').json()['online_sync'])
            self.assertNotEqual(self.owner.get(discover).status_code, 200)
        session = fresh.session
        session['sync_login'] = [self.user.pk, int(time.time()) - 601, 'qr']
        session.save()
        self.assertFalse(fresh.get(VAULT + 'status/').json()['online_sync'])
        self.assertEqual(start(fresh, 'late').json()['error'], 'invalid_vault_proof')

    def test_secondary_entry_has_its_own_login(self):
        secondary = {'HTTP_X_ICHAT_ENTRY': 'secondary'}
        name = settings.SESSION_COOKIE_NAME
        browser = self.owner
        self.assertNotEqual(browser.get(VAULT + 'status/', **secondary).status_code, 200)
        response = browser.post('/login/', {'username': self.user.username, 'password': PASSWORD}, **secondary)
        self.assertEqual(response.status_code, 302)
        self.assertNotIn(name, response.cookies)
        self.assertTrue(response.cookies[name + '_secondary']['httponly'])
        self.assertEqual(browser.get(VAULT + 'status/', **secondary).status_code, 200)
        self.assertNotEqual(browser.get(API + 'devices/', **secondary).status_code, 200)
        self.assertEqual(browser.get(API + 'devices/').status_code, 200)

    def test_pairing_registration_cancel_and_attached_confirm(self):
        client = self.client_with_login()
        device, sign = self.make_device('paired', self.root['ssk'], mode='memory_only')
        sid, first = self.pair_until_complete(client, device)
        latest = self.pair_get(client, sid, 'secret').json()['unlock_token']
        self.assertNotEqual(first, latest)
        self.assertEqual(self.register_for(client, device, sign, first).json()['error'], 'unlock_token_invalidated')
        self.assertEqual(self.register_for(client, device, sign, latest).status_code, 201)
        self.assertEqual(self.pair_post(client, sid, 'cancel').json()['error'], 'already_consumed')
        self.assertEqual(DevicePairingSession.objects.get(pk=sid).delivery, {})
        client.get('/logout/?mode=switch')
        client = self.client_with_login()
        self.assertTrue(self.attach(client, device, sign).json()['requires_vmk_unlock'])
        sid, token = self.pair_until_complete(client, device)
        self.assertEqual(self.confirm(client, device, token).status_code, 200)
        self.assertEqual(DevicePairingSession.objects.get(pk=sid).delivery, {})

        pending = self.client_with_login()
        fourth, fourth_sign = self.make_device('pair-then-cancel', self.root['ssk'])
        sid, token = self.pair_until_complete(pending, fourth)
        self.assertEqual(self.pair_post(self.client_with_login(), sid, 'cancel').status_code, 404)
        self.assertEqual(self.pair_post(pending, sid, 'cancel').status_code, 200)
        self.assertEqual(self.register_for(pending, fourth, fourth_sign, token).json()['error'],
                         'unlock_token_invalidated')
        self.assertEqual(self.pair_get(pending, sid, 'status').json()['status'], 'cancelled')
        self.assertEqual(DevicePairingSession.objects.get(pk=sid).delivery, {})
        expired_sid = self.begin_pairing(pending, fourth, self.key())['session_id']
        DevicePairingSession.objects.filter(pk=expired_sid).update(expires_at=timezone.now())
        self.assertEqual(self.pair_get(pending, expired_sid, 'secret').status_code, 410)
        self.assertEqual(self.pair_get(pending, expired_sid, 'status').json()['status'], 'expired')

    def test_remote_session_termination_and_multi_session_binding(self):
        other = self.client_with_login()
        binding = self.attach(other, self.wallet['device'], self.root['device_sign'])
        self.assertEqual(binding.status_code, 200)
        self.assertEqual(UserDeviceSession.objects.count(), 2)
        old = other.session.session_key
        sessions = self.owner.get('/api/sessions/').json()['sessions']
        opaque_id = next(item['session_id'] for item in sessions if not item['is_current'])
        self.assertEqual(self.post(self.owner, '/api/sessions/terminate/', {'session_id': opaque_id}).status_code, 200)
        self.assertFalse(UserDeviceSession.objects.filter(session_key=old).exists())
        self.assertFalse(Session.objects.filter(session_key=old).exists())
        self.assertEqual(other.get(VAULT + 'status/').json()['error'], 'device_revoked')
        fresh = self.client_with_login()
        self.assertFalse(self.attach(fresh, self.wallet['device'], self.root['device_sign'])
                         .json()['requires_vmk_unlock'])

    def test_tier_one_revokes_device_and_keeps_other_generations(self):
        client, target, _ = self.add_device('tier-one')
        payload = {'tier': 'standard', 'device_id': target['device_id'], 'expected_vault_version': 1,
                   'vault': {'vault_version': 2, 'vmk_epoch': 1, 'ciphertext': self.blob()},
                   'backup_key': self.backup(self.root['ssk'], 1, 2)}
        response = self.post(self.owner, VAULT + 'reset/', payload)
        self.assertEqual(response.status_code, 200, response.content)
        revoked = UserDevice.objects.get(device_id=target['device_id'])
        self.assertTrue(revoked.is_revoked)
        self.assertEqual(revoked.last_valid_single_message_id, 0)
        self.assertEqual(revoked.last_valid_group_message_id, 0)
        self.assertEqual(UserBackupKey.objects.get(is_active=True).backup_epoch, 2)
        self.assertEqual(UserKeyVault.objects.get().vmk_epoch, 1)
        self.assertEqual(client.get(VAULT).json()['error'], 'device_revoked')

    def test_tier_two_retains_old_cert_rewraps_all_slots_and_rotates_compat(self):
        victim, target, _ = self.add_device('tier-two')
        _, survivor, _ = self.add_device('survivor')
        _, memory, _ = self.add_device('memory-tier-two', 'memory_only')
        root, owner = self.root, self.wallet['device']
        next_ssk, next_usk = self.key(), self.key()
        slots = {PIN: self.slot(2), RECOVERY: self.slot(2)}
        rotation = {
            'vault': {'vault_version': 2, 'vmk_epoch': 2, 'ciphertext': self.blob()},
            'ssk': self.cross('SSK', 2, next_ssk, root['msk']), 'usk': self.cross('USK', 2, next_usk, root['msk']),
            'backup_key': self.backup(next_ssk, 2, 2), 'compat_key': {'identity_public_key': self.key().spki},
            'certificates': {device['device_id']: self.cert(next_ssk, 2, device)
                             for device in (owner, survivor, memory)},
            'vmk_wraps': {device['device_id']: self.blob() for device in (owner, survivor)},
        }
        self.confirm_compat_sync(rotation['vault'], rotation['compat_key']['identity_public_key'], 2, next_ssk)
        signed_payload = {'slots': slots, **rotation, 'revoke_device_id': target['device_id']}
        proposals = {
            slot_type: {'action': 'update', 'wrapped_payload': wrapped, 'proof': self.slot_proof(
                self.owner, slot_type, 'update', 1, 2, signed_payload, credential=slot_type,
                submitted=wrapped['auth_verifier'],
            )} for slot_type, wrapped in slots.items()
        }
        data = {'tier': 'compromised_device', 'device_id': target['device_id'], 'expected_vault_version': 1,
                **rotation, 'slots': proposals}
        self.assertEqual(self.post(self.owner, VAULT + 'reset/', {**data, 'slots': {}}).status_code, 400)
        self.assertFalse(UserDevice.objects.get(device_id=target['device_id']).is_revoked)
        response = self.post(self.owner, VAULT + 'reset/', data)
        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(UserDeviceCertificate.objects.filter(device__device_id=survivor['device_id']).count(), 2)
        self.assertIsNotNone(UserCrossSigningKey.objects.get(kind='SSK', key_version=1).superseded_at)
        self.assertEqual(set(UserKeyVaultSlot.objects.values_list('slot_version', flat=True)), {2})
        self.assertEqual(set(UserDeviceVmkWrap.objects.values_list('device__device_id', flat=True)),
                         set(rotation['vmk_wraps']))
        self.assertEqual(UserPublicKey.objects.get(is_active=True).key_version, 2)
        self.assertEqual(UserKeyVault.objects.get(user=self.user).synced_compat_key_version, 2)
        self.assertEqual(UserKeyVault.objects.get(user=self.user).synced_compat_vault_version, 2)
        self.assertEqual(victim.get(VAULT + 'status/').json()['error'], 'device_revoked')


class VaultProtocolTests(SimpleTestCase):
    @override_settings(E2EE_V3_MANDATORY_SETUP=False)
    def test_all_18_account_capability_binding_states(self):
        compat, enforced = UserKeyVault.Mode.COMPAT, UserKeyVault.Mode.ENFORCED
        cases = {
            (LEGACY, False): (None, None, 'device_revoked'),
            (LEGACY, True): (None, None, 'device_revoked'),
            (compat, False): (None, None, 'device_revoked'),
            (compat, True): ('device_not_bound', None, 'device_revoked'),
            (enforced, False): ('unsupported_protocol_version', 'unsupported_protocol_version', 'device_revoked'),
            (enforced, True): ('device_not_bound', None, 'device_revoked'),
        }
        for (mode, v3), outcomes in cases.items():
            for state, expected in zip((UNBOUND, ACTIVE, REVOKED), outcomes):
                with self.subTest(mode=mode, v3=v3, state=state):
                    access = SessionAccess(mode, state)
                    self.assertEqual(access_error(access, v3, write=True), expected)
                    self.assertEqual(access_error(access, v3, websocket=True), expected)
                    if state in (UNBOUND, REVOKED):
                        self.assertEqual(access_error(access, v3, bootstrap=True, write=True),
                                         'device_revoked' if state == REVOKED else None)
        for (mode, v3), outcomes in cases.items():
            attached_locked = SessionAccess(mode, UNBOUND, object())
            expected = outcomes[0] if mode == enforced and not v3 else (
                None if mode == compat and not v3 else 'device_vmk_locked'
            )
            with self.subTest(mode=mode, v3=v3, state='attached_locked'):
                self.assertEqual(access_error(attached_locked, v3, write=True), expected)
                self.assertEqual(access_error(attached_locked, v3, websocket=True), expected)
                self.assertEqual(access_error(attached_locked, v3, vault=True), 'device_vmk_locked')
                self.assertIsNone(access_error(attached_locked, v3, bootstrap=True, vault=True))
        self.assertEqual(access_error(SessionAccess(compat, UNBOUND, object()), True), 'device_vmk_locked')
        self.assertIsNone(access_error(SessionAccess(enforced, UNBOUND), False))
        with override_settings(E2EE_V3_MANDATORY_SETUP=True):
            self.assertEqual(access_error(SessionAccess(LEGACY, UNBOUND), True, write=True), 'vault_setup_required')
            self.assertIsNone(access_error(SessionAccess(LEGACY, UNBOUND), True, write=True, bootstrap=True))
            self.assertIsNone(access_error(SessionAccess(LEGACY, UNBOUND), False, write=True))

    def test_frozen_python_vectors(self):
        vectors = json.loads((Path(settings.BASE_DIR) / 'docs/phase4/e2ee-key-vault-vectors.json')
                             .read_text(encoding='utf-8'))
        for case in vectors['recovery_key']:
            self.assertEqual(crypto.encode_recovery_key(bytes.fromhex(case['raw_hex'])), case['encoded'])
            self.assertEqual(crypto.decode_recovery_key(case['encoded'].lower()).hex(), case['raw_hex'])
        zeros = vectors['recovery_key'][0]['encoded']
        self.assertEqual(crypto.decode_recovery_key(zeros.replace('0', 'o').replace('-', ' ')), bytes(32))
        with self.assertRaises(ValueError):
            crypto.decode_recovery_key(zeros[:-1] + '1')
        for kind, case in vectors['credential_derivations'].items():
            keys = crypto.credential_keys(case['input'], crypto.decode64(case['salt_b64']), pin=kind == PIN)
            for field, key in zip(('auth_verifier', 'vmk_wrap_key', 'root_wrap_key'), keys, strict=True):
                self.assertEqual(crypto.b64(key), case[f'{field}_b64'])
            self.assertEqual(crypto.slot_aad(42, kind, 3).decode(), case['vmk_wrap_aad_utf8'])
            self.assertEqual(crypto.slot_aad(42, kind, 3, root=True).decode(), case['root_wrap_aad_utf8'])
        self.assertEqual(crypto.root_aad(42, 2, 3).decode(), vectors['root_aad_utf8'])
        self.assertEqual(crypto.vault_aad(42, 7, 11).decode(), vectors['vault_aad_utf8'])
        self.assertEqual(crypto.device_wrap_info(42, 7, 'fixture-old', 'fixture-new').decode(),
                         vectors['device_vmk_wrap_info_utf8'])
        case = vectors['p1363']
        self.assertTrue(crypto.verify_signature(case['public_spki_b64'], case['payload'], case['signature_b64']))
        self.assertFalse(crypto.verify_signature(case['public_spki_b64'], case['payload'], self.bad_signature()))
        self.assertEqual(crypto.canonical_json(case['payload']).decode(), case['payload_utf8'])
        sas = vectors['sas']
        _, sid, uid, device, enc, sign, new_point = sas['start_payload']
        start = crypto.sas_start_payload(sid, uid, device, enc, sign, new_point)
        self.assertEqual(crypto.canonical_json(start).decode(), sas['start_payload_utf8'])
        self.assertEqual(crypto.b64(crypto.sas_commitment(sas['pk_old_b64'], start)), sas['commitment_b64'])
        transcript = crypto.sas_transcript(sid, uid, 'fixture-old', device, enc, sign, new_point, sas['pk_old_b64'])
        self.assertEqual(transcript.decode(), sas['transcript_utf8'])
        self.assertEqual(crypto.b64(crypto.sha256(transcript)), sas['salt_b64'])
        new_key = Key(int.from_bytes(crypto.decode64(sas['private_scalar_new_b64']), 'big'))
        self.assertEqual(new_key.point, new_point)
        old_key = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), crypto.decode64(sas['pk_old_b64']))
        secret = new_key.private.exchange(ec.ECDH(), old_key)
        self.assertEqual(crypto.b64(secret), sas['shared_secret_b64'])
        material = crypto.sas_material(secret, transcript)
        for name, value in material.items():
            self.assertEqual(value.decode() if name == 'delivery_aad' else crypto.b64(value),
                             sas[name + ('_utf8' if name == 'delivery_aad' else '_b64')])
        self.assertEqual(crypto.sas_display(material['digits_bytes'], material['emoji_bytes']),
                         (sas['digits'], sas['emoji_indices'], sas['emoji']))
        self.assertEqual(crypto.SAS_EMOJI_TABLE, vectors['sas_emoji_table'])
        encrypted = AESGCM(material['pair_wrap_key']).encrypt(
            crypto.decode64(sas['delivery_nonce_b64']), crypto.canonical_json(sas['delivery_plaintext']),
            material['delivery_aad'],
        )
        self.assertEqual(crypto.b64(encrypted), sas['delivery_ciphertext_and_tag_b64'])
        for body in vectors['body']:
            data = body['input']
            commitment = crypto.body_commitment(data)
            self.assertEqual(crypto.body_commit_array(data), body['commit_array'])
            self.assertEqual(commitment, body['body_commitment_hex'])
            self.assertEqual(crypto.body_aad(data).decode(), body['aad_utf8'])
            signing = crypto.body_signature_payload(commitment)
            self.assertEqual(signing, body['signing_array'])
            self.assertTrue(crypto.verify_signature(case['public_spki_b64'], signing, body['body_signature_b64']))
            for kind, ref in (('device', 'fixture-target'), ('backup', 5)):
                self.assertEqual(crypto.mek_info(data['conversation_type'], data['conversation_id'],
                                                data['membership_version'], 43, kind, ref, commitment).decode(),
                                 body['mek_info_utf8'][kind])
        file = vectors['file_metadata']
        ciphertext_hash = crypto.sha256(crypto.decode64(file['ciphertext_b64'])).hex()
        self.assertEqual(ciphertext_hash, file['input'][1])
        self.assertEqual(crypto.file_meta_array(*file['input']), file['meta_array'])
        digest = crypto.file_metadata_digest(*file['input'])
        self.assertEqual(digest, file['digest_hex'])
        self.assertEqual(crypto.file_key_info(17, 42, 'fixture-new', 43, 'backup', 5, 0, ciphertext_hash,
                                              digest).decode(), file['file_key_info_utf8'])

    @staticmethod
    def bad_signature():
        return crypto.b64(bytes(63))

    def test_deployment_seal_key_preflight_rejects_missing_malformed_and_template_values(self):
        root = Path(settings.BASE_DIR)
        key = 'ICHAT_VAULT_SEAL_KEYS'
        deploy = (root / 'deploy/deploy.sh').read_text(encoding='utf-8')
        self.assertLess(deploy.index('validate_deployment_seal_keys(os.environ)'), deploy.index('manage.py" migrate'))
        for template in ('deploy/env.production.example', 'deploy/staging/env.staging.example'):
            value = next(line.partition('=')[2].strip("'") for line in (
                root / template
            ).read_text(encoding='utf-8').splitlines() if line.startswith(key + '='))
            with self.assertRaises(ImproperlyConfigured):
                crypto.validate_deployment_seal_keys({key: value})
        for env in ({}, {key: ''}, {key: '{"primary":"malformed"}'}, {key: json.dumps({'primary': crypto.b64(bytes(32))})}):
            with self.subTest(env=env), self.assertRaises(ImproperlyConfigured):
                crypto.validate_deployment_seal_keys(env)
        generated = bytes(range(32))
        self.assertEqual(crypto.validate_deployment_seal_keys({key: json.dumps({'primary': crypto.b64(generated)})}),
                         {'primary': generated})

    def test_seal_keys_required_when_debug_false(self):
        with self.assertRaises(ImproperlyConfigured):
            crypto.load_seal_keys({}, debug=False, secret_key='test')
        with self.assertRaises(ImproperlyConfigured):
            crypto.load_seal_keys({'ICHAT_VAULT_SEAL_KEYS': '{"current":"abc"}'}, debug=False, secret_key='test')
        key = bytes(32)
        self.assertEqual(crypto.load_seal_keys(
            {'ICHAT_VAULT_SEAL_KEYS': json.dumps({'current': crypto.b64(key)})}, debug=False, secret_key='test',
        ), {'current': key})


@override_settings(PASSWORD_HASHERS=FAST_PASSWORDS, ALLOWED_HOSTS=['testserver'])
class VaultCommitBoundaryTests(VaultFixture, TransactionTestCase):
    @override_settings(SESSION_SAVE_EVERY_REQUEST=True)
    def test_late_revoked_vault_get_cannot_overwrite_a_replacement_login_cookie(self):
        cookie_name = settings.SESSION_COOKIE_NAME
        old_key = self.owner.cookies[cookie_name].value
        stale = Client(headers=V3)
        stale.cookies.update(self.owner.cookies)
        admitted, resume = Event(), Event()

        def pause_before_account_lock(execute, sql, params, many, context):
            if sql.startswith('SELECT') and 'FROM "auth_user"' in sql and connection.in_atomic_block:
                admitted.set()
                if not resume.wait(15):
                    raise TimeoutError('Vault read was not released')
            return execute(sql, params, many, context)

        def read_old_vault():
            try:
                with connection.execute_wrapper(pause_before_account_lock):
                    return stale.get(VAULT)
            finally:
                connections.close_all()

        replacement = get_user_model().objects.create_user('replacement-account', password=PASSWORD)
        with ThreadPoolExecutor(max_workers=1) as pool:
            pending = pool.submit(read_old_vault)
            try:
                self.assertTrue(admitted.wait(10), 'Vault read did not pass middleware')
                signed_out = self.owner.post('/logout/', {
                    'expected_user_id': self.user.pk,
                    'expected_session_digest': revocation_scope(self.user.pk, old_key)['session_digest'],
                })
                self.assertEqual(signed_out.status_code, 200, signed_out.content)
                signed_in = self.owner.post('/login/', {'username': replacement.username, 'password': PASSWORD})
                self.assertEqual(signed_in.status_code, 302, signed_in.content)
                new_key = signed_in.cookies[cookie_name].value
            finally:
                resume.set()
            late_response = pending.result(timeout=15)

        self.assertFalse(Session.objects.filter(pk=old_key).exists())
        for rejected in (late_response, stale.get(VAULT), stale.get('/api/conversations/')):
            self.assertEqual((rejected.status_code, rejected.json()['error']), (403, 'device_revoked'))
            self.assertNotIn(cookie_name, rejected.cookies)
            self.owner.cookies.update(rejected.cookies)
        self.assertEqual(self.owner.cookies[cookie_name].value, new_key)
        self.assertEqual(self.owner.get(API + 'fingerprints/').json()['user_id'], replacement.pk)
        self.assertTrue(Session.objects.filter(pk=new_key).exists())

    def test_revoked_device_api_response_deletes_existing_session_without_cookie(self):
        key = self.owner.session.session_key
        UserDevice.objects.filter(user=self.user, device_id=self.wallet['device']['device_id']).update(is_revoked=True)
        self.assertTrue(Session.objects.filter(pk=key).exists())
        response = self.owner.get(VAULT)
        self.assertEqual((response.status_code, response.json()['error']), (403, 'device_revoked'))
        self.assertNotIn(settings.SESSION_COOKIE_NAME, response.cookies)
        self.assertFalse(Session.objects.filter(pk=key).exists())

    def test_revoking_already_revoked_target_keeps_caller_session_active(self):
        other, target, target_sign = self.add_device('already-revoked-target')
        first_payload = {
            'tier': 'standard',
            'device_id': target['device_id'],
            'expected_vault_version': 1,
            'vault': {'vault_version': 2, 'vmk_epoch': 1, 'ciphertext': self.blob()},
            'backup_key': self.backup(self.root['ssk'], 1, 2),
        }
        first = self.post(self.owner, VAULT + 'reset/', first_payload)
        self.assertEqual(first.status_code, 200, first.content)

        owner_key = self.owner.session.session_key
        second_payload = {
            'tier': 'standard',
            'device_id': target['device_id'],
            'expected_vault_version': 2,
            'vault': {'vault_version': 3, 'vmk_epoch': 1, 'ciphertext': self.blob()},
            'backup_key': self.backup(self.root['ssk'], 1, 3),
        }
        second = self.post(self.owner, VAULT + 'reset/', second_payload)
        self.assertEqual((second.status_code, second.json()['error']), (409, 'device_already_revoked'))
        self.assertTrue(Session.objects.filter(pk=owner_key).exists())
        self.assertEqual(self.owner.get(VAULT).status_code, 200)

        # An unbound fresh session attempting to attach a revoked device must return the target-device
        # conflict without invalidating the caller's fresh session (avoiding a /login/ redirect loop).
        fresh = self.client_with_login()
        fresh_key = fresh.session.session_key
        attached = self.attach(fresh, target, target_sign)
        self.assertEqual((attached.status_code, attached.json()['error']), (409, 'device_already_revoked'))
        self.assertTrue(Session.objects.filter(pk=fresh_key).exists())
        self.assertEqual(fresh.get(VAULT + 'status/').status_code, 200)

    def test_scoped_logout_keeps_qr_login_and_public_auth_routes_working(self):
        old_key = self.owner.session.session_key
        signed_out = self.owner.post('/logout/', {
            'expected_user_id': self.user.pk,
            'expected_session_digest': revocation_scope(self.user.pk, old_key)['session_digest'],
        })
        self.assertEqual(signed_out.status_code, 200, signed_out.content)
        self.assertFalse(Session.objects.filter(pk=old_key).exists())
        # Browser still carries the deleted sessionid cookie when landing on /login/.
        self.assertEqual(self.owner.cookies[settings.SESSION_COOKIE_NAME].value, old_key)

        login_page = self.owner.get('/login/')
        self.assertEqual(login_page.status_code, 200)
        self.assertNotIn(settings.SESSION_COOKIE_NAME, login_page.cookies)

        qr_start = self.owner.post('/login/qr/start/')
        self.assertEqual(qr_start.status_code, 200, qr_start.content)
        token = qr_start.json()['token']

        qr_status = self.owner.post('/login/qr/status/', {'token': token})
        self.assertEqual((qr_status.status_code, qr_status.json()['status']), (200, 'pending'))

        self.assertEqual(self.owner.get('/register/').status_code, 200)
        stale = Client()
        stale.cookies[settings.SESSION_COOKIE_NAME] = old_key
        self.assertEqual(stale.get(VAULT).status_code, 403)

    def test_compat_public_key_and_encrypted_vault_become_visible_together(self):
        if not connection.features.has_select_for_update:
            self.skipTest('requires PostgreSQL visibility during an open write transaction')

        receiver, _, _ = self.add_device('compat-receiver')
        identity = self.key()
        vmk = AESGCM(bytes(range(32)))
        nonce = bytes(range(12))
        aad = crypto.vault_aad(self.user.pk, 1, 2)
        clear = {'legacy_identity_keys': {'2': identity.private.private_numbers().private_value}}
        ciphertext = crypto.b64(nonce + vmk.encrypt(nonce, crypto.canonical_json(clear), aad))
        payload = {'expected_vault_version': 1, 'compat_key': {'identity_public_key': identity.spki},
                   'vault': {'vault_version': 2, 'vmk_epoch': 1, 'ciphertext': ciphertext}}
        self.confirm_compat_sync(payload['vault'], identity.spki, 2)

        def snapshot():
            try:
                return (UserPublicKey.objects.get(user=self.user, is_active=True).key_version,
                        UserKeyVault.objects.get(user=self.user).vault_version)
            finally:
                connections.close_all()

        original = e2ee_views.update_vault
        with ThreadPoolExecutor(max_workers=1) as pool:
            def update_after_read(vault, data, **kwargs):
                self.assertEqual(pool.submit(snapshot).result(timeout=10), (1, 1))
                original(vault, data, **kwargs)

            with patch.object(e2ee_views, 'update_vault', side_effect=update_after_read):
                result = self.post(self.owner, VAULT + 'rotate-compat-key/', payload)
            self.assertEqual(result.status_code, 200, result.content)
            self.assertEqual(pool.submit(snapshot).result(timeout=10), (2, 2))

        public_key = UserPublicKey.objects.get(user=self.user, is_active=True)
        for client in (self.owner, receiver):
            envelope = client.get(VAULT).json()['vault']
            encrypted = crypto.decode64(envelope['ciphertext'])
            recovered = json.loads(vmk.decrypt(encrypted[:12], encrypted[12:], aad))
            private_key = Key(recovered['legacy_identity_keys']['2'])
            self.assertEqual(private_key.spki, identity.spki)
            self.assertEqual(public_key.identity_public_key, identity.spki)

    def test_attach_404_precedes_inflight_pair_registration_commit(self):
        if not connection.features.has_select_for_update:
            self.skipTest('requires PostgreSQL account row lock')

        original = self.client_with_login()
        device, sign = self.make_device('in-flight-pair', self.root['ssk'])
        sid, token = self.pair_until_complete(original, device)
        resumed = Client(headers=V3)
        resumed.cookies.update(original.cookies)
        waiting, release = Event(), Event()

        def pause_before_user_lock(execute, sql, params, many, context):
            if not waiting.is_set() and 'FOR UPDATE' in sql and '"auth_user"' in sql:
                waiting.set()
                if not release.wait(timeout=12):
                    raise TimeoutError('registration was not released')
            return execute(sql, params, many, context)

        def register():
            try:
                with connection.execute_wrapper(pause_before_user_lock):
                    return self.register_for(original, device, sign, token)
            finally:
                connections.close_all()

        with ThreadPoolExecutor(max_workers=1) as pool:
            in_flight = pool.submit(register)
            try:
                self.assertTrue(waiting.wait(timeout=10))
                self.assertEqual(self.attach(resumed, device, sign).status_code, 404)
                self.assertFalse(UserDevice.objects.filter(user=self.user, device_id=device['device_id']).exists())
            finally:
                release.set()
            registered = in_flight.result(timeout=10)
        self.assertEqual(registered.status_code, 201, registered.content)
        self.assertIn(self.pair_get(resumed, sid, 'secret').status_code, (404, 409, 410))
        self.assertEqual(self.pair_get(resumed, sid, 'status').json()['status'], 'consumed')
        rebound = self.attach(resumed, device, sign)
        self.assertEqual(rebound.status_code, 200, rebound.content)
        self.assertEqual(rebound.json()['device']['device_id'], device['device_id'])
        self.assertFalse(rebound.json()['requires_vmk_unlock'])
        persisted = UserDevice.objects.get(user=self.user, device_id=device['device_id'])
        self.assertEqual(persisted.device_enc_public_spki, device['device_enc_public_spki'])
        self.assertEqual(persisted.device_sign_public_spki, device['device_sign_public_spki'])

    def test_tier_three_commit_revokes_http_and_legacy_ws_without_broadcast(self):
        from ichat_pro.asgi import application

        initiator = self.client_with_login()
        old_legacy = self.client_with_login(v3=False)
        outgoing = self.client_with_login(v3=False)
        v3_inbound, _, _ = self.add_device('old-v3')
        bound, memory, sign = self.add_device('old-memory', 'memory_only')
        bound.get('/logout/?mode=switch')
        bound = self.client_with_login()
        self.assertTrue(self.attach(bound, memory, sign).json()['requires_vmk_unlock'])
        pending, pending_sign = self.make_device('old-credential', self.root['ssk'])
        token = self.unlock_for(old_legacy, pending).json()['unlock_token']
        sid, _ = self.pair_until_complete(outgoing, pending)
        confirm_token = self.unlock_for(bound, memory).json()['unlock_token']
        old_ids = {client.session.session_key for client in (
            self.owner, initiator, old_legacy, outgoing, bound, v3_inbound
        )}
        outgoing_key = outgoing.session.session_key
        replacement, _ = self.enrolment(2)
        data = {**replacement, 'tier': 'compromised_root', 'password': PASSWORD}

        def comm(client, path='/ws/chat/'):
            cookie = f'{settings.SESSION_COOKIE_NAME}={client.cookies[settings.SESSION_COOKIE_NAME].value}'
            return WebsocketCommunicator(application, path,
                                         headers=[(b'origin', b'http://testserver'), (b'cookie', cookie.encode())])

        async def exercise():
            legacy_socket, outbound = comm(old_legacy), comm(outgoing)
            current_socket = comm(v3_inbound, '/ws/chat/?e2ee_cap=v3')
            for connection in (legacy_socket, current_socket, outbound):
                self.assertTrue((await connection.connect())[0])
                self.assertEqual((await connection.receive_json_from())['event'], 'connection.ready')
            with patch('accounts.e2ee_vault.broadcast') as notify:
                reset = await sync_to_async(self.post)(initiator, VAULT + 'reset/', data)
                self.assertEqual(reset.status_code, 201, reset.content)
                self.assertTrue(any(call.args[1] == 'device.revoked' for call in notify.call_args_list))
                result = await sync_to_async(self.register_for)(old_legacy, pending, pending_sign, token)
                self.assertEqual(result.json()['error'], 'device_revoked')
                result = await sync_to_async(self.pair_get)(outgoing, sid, 'secret')
                self.assertEqual(result.json()['error'], 'device_revoked')
                result = await sync_to_async(self.confirm)(bound, memory, confirm_token)
                self.assertEqual(result.json()['error'], 'device_revoked')
                result = await sync_to_async(self.owner.get)(VAULT + 'status/')
                self.assertEqual(result.json()['error'], 'device_revoked')
                for inbound in (legacy_socket, current_socket):
                    await inbound.send_json_to({'event': 'message.single.send', 'data': {}})
                    revoked = await inbound.receive_json_from()
                    self.assertEqual(revoked['event'], 'device.revoked')
                    if inbound is current_socket:
                        self.assertEqual(revoked['data']['device_id'], 'old-v3')
                        self.assertTrue(revoked['data']['device_invalidated'])
                    self.assertEqual((await inbound.receive_output())['code'], 4401)
                    await inbound.disconnect()
                await get_channel_layer().group_send(f'user_{self.user.pk}',
                                                     {'type': 'message.single.new', 'data': {'sensitive': 'old'}})
                revoked = await outbound.receive_json_from()
                self.assertEqual(revoked['event'], 'device.revoked')
                self.assertEqual(revoked['data'], revocation_scope(self.user.pk, outgoing_key))
                self.assertEqual((await outbound.receive_output())['code'], 4401)
                await outbound.disconnect()
        async_to_sync(exercise)()
        self.assertFalse(Session.objects.filter(session_key__in=old_ids).exists())
        self.assertEqual(initiator.session[BOUND_DEVICE], replacement['device']['device_id'])
        self.assertEqual(UserDeviceSession.objects.count(), 1)
        self.assertEqual(UserKeyVault.objects.get().unlock_grants, {})
        self.assertEqual(UserPublicKey.objects.get(is_active=True).key_version, 2)
        self.assertEqual(UserRootKeyEnvelope.objects.get().root_version, 2)
        self.assertEqual(DevicePairingSession.objects.get(pk=sid).status, 'cancelled')
        self.assertEqual(DevicePairingSession.objects.get(pk=sid).delivery, {})
        for key in UserCrossSigningKey.objects.filter(is_active=False, kind__in=['MSK', 'SSK']):
            self.assertIsNotNone(key.superseded_at)
            self.assertEqual(key.last_valid_single_message_id, 0)
            self.assertEqual(key.last_valid_group_message_id, 0)

    def test_failed_tier_three_keeps_existing_session_and_key(self):
        replacement, _ = self.enrolment(2)
        original_key = self.owner.session.session_key
        data = {**replacement, 'tier': 'compromised_root', 'password': 'incorrect'}
        self.assertEqual(self.post(self.owner, VAULT + 'reset/', data).json()['error'], 'invalid_password')
        data.update(password=PASSWORD, root_envelope={**replacement['root_envelope'], 'ciphertext': 'bad'})
        self.assertEqual(self.post(self.owner, VAULT + 'reset/', data).status_code, 400)
        self.assertEqual(self.owner.session.session_key, original_key)
        self.assertEqual(self.owner.get(VAULT).status_code, 200)
        self.assertEqual(UserPublicKey.objects.get(is_active=True).key_version, 1)

        # A password hash eligible for upgrade must leave the cycled session usable.
        from django.contrib.auth.hashers import make_password

        with override_settings(PASSWORD_HASHERS=[
            *FAST_PASSWORDS, 'django.contrib.auth.hashers.PBKDF2PasswordHasher',
        ]):
            self.user.password = make_password(PASSWORD, hasher='pbkdf2_sha256')
            self.user.save(update_fields=['password'])
            fresh = self.client_with_login()
            data['root_envelope'] = replacement['root_envelope']
            result = self.post(fresh, VAULT + 'reset/', data)
            self.assertEqual(result.status_code, 201, result.content)
            self.assertEqual(fresh.get(VAULT).status_code, 200)

    def test_session_terminated_between_ws_admission_and_message_write(self):
        from ichat_pro.asgi import application
        from chat.models import Conversation, ConversationMember, EncryptedMessage
        from chat.services import messaging

        receiver = get_user_model().objects.create_user('receiver')
        conversation = Conversation.objects.create(type=Conversation.Type.SINGLE, created_by=self.user)
        for member in (receiver, self.user):
            ConversationMember.objects.create(conversation=conversation, user=member)
        client, device, sign = self.add_device('interleaved')
        old_key = client.session.session_key
        cookie = f'{settings.SESSION_COOKIE_NAME}={old_key}'.encode()
        payload = {
            'conversation_id': conversation.pk, 'receiver_id': receiver.pk, 'client_message_id': 'stale-session',
            'message_type': 'text', 'algorithm': 'AES-256-GCM', 'sender_key_version': 1,
            'receiver_key_version': 1, 'ciphertext': self.blob(), 'nonce': self.blob(12), 'auth_tag': self.blob(16),
        }
        sessions = self.owner.get('/api/sessions/').json()['sessions']
        target = next(item['session_id'] for item in sessions if not item['is_current'])
        original = messaging.send_private_message

        def terminate_then_write(*args, **kwargs):
            self.assertEqual(self.post(self.owner, '/api/sessions/terminate/', {'session_id': target}).status_code, 200)
            return original(*args, **kwargs)

        async def exercise():
            socket = WebsocketCommunicator(application, '/ws/chat/?e2ee_cap=v3',
                                           headers=[(b'origin', b'http://testserver'), (b'cookie', cookie)])
            self.assertTrue((await socket.connect())[0])
            self.assertEqual((await socket.receive_json_from())['event'], 'connection.ready')
            with patch('chat.services.messaging.send_private_message', side_effect=terminate_then_write) as write:
                await socket.send_json_to({'event': 'message.single.send', 'data': payload})
                self.assertEqual((await socket.receive_json_from())['event'], 'device.revoked')
                self.assertEqual((await socket.receive_output())['code'], 4401)
                write.assert_called_once()
            await socket.disconnect()

        async_to_sync(exercise)()
        self.assertFalse(EncryptedMessage.objects.filter(client_message_id='stale-session').exists())
        fresh = self.client_with_login()
        self.assertEqual(self.attach(fresh, device, sign).status_code, 200)
        self.assertTrue(UserDeviceSession.objects.get(session_key=fresh.session.session_key).is_vmk_unlocked)

    def test_pair_cancel_and_registration_are_mutually_exclusive_under_row_lock(self):
        from concurrent.futures import ThreadPoolExecutor
        from threading import Barrier

        from django.db import close_old_connections, connection

        if not connection.features.has_select_for_update:
            self.skipTest('requires database row locks')

        pending = self.client_with_login()
        device, sign = self.make_device('register-or-cancel', self.root['ssk'])
        sid, token = self.pair_until_complete(pending, device)
        key = pending.session.session_key
        gate = Barrier(2, timeout=8)

        def submit(action):
            close_old_connections()
            try:
                client = Client(headers=V3)
                client.cookies[settings.SESSION_COOKIE_NAME] = key
                gate.wait()
                if action == 'cancel':
                    result = self.pair_post(client, sid, 'cancel')
                else:
                    result = self.register_for(client, device, sign, token)
                return result.status_code, result.json()
            finally:
                close_old_connections()

        with ThreadPoolExecutor(max_workers=2) as pool:
            register = pool.submit(submit, 'register')
            cancel = pool.submit(submit, 'cancel')
            registered, registration = register.result(timeout=15)
            cancelled, cancellation = cancel.result(timeout=15)
        self.assertIn((registered, cancelled), {(201, 409), (403, 200)})
        pairing = DevicePairingSession.objects.get(pk=sid)
        self.assertFalse(pairing.delivery)
        if registered == 201:
            self.assertEqual(cancellation['error'], 'already_consumed')
            self.assertEqual(pairing.status, 'consumed')
            self.assertTrue(UserDevice.objects.filter(device_id=device['device_id']).exists())
        else:
            self.assertEqual(registration['error'], 'unlock_token_invalidated')
            self.assertEqual(pairing.status, 'cancelled')
            self.assertFalse(UserDevice.objects.filter(device_id=device['device_id']).exists())

    def test_http_and_ws_compat_never_bound_and_attached_locked(self):
        from ichat_pro.asgi import application

        for mode, v3, attached in itertools.product(
            (LEGACY, UserKeyVault.Mode.COMPAT, UserKeyVault.Mode.ENFORCED), (False, True), (False, True),
        ):
            with self.subTest(mode=mode, v3=v3, attached=attached):
                vaults = UserKeyVault.objects.filter(user=self.user)
                if mode == LEGACY:
                    # Legacy users have no Vault. Keep the fixture for subsequent modes.
                    vault = vaults.get()
                    vaults.delete()
                else:
                    vaults.update(account_mode=mode)
                try:
                    client = self.client_with_login(v3=v3)
                    session = client.session
                    if attached:
                        device = UserDevice.objects.get(user=self.user)
                        session[BOUND_DEVICE] = device.device_id
                        session.save()
                        UserDeviceSession.objects.create(device=device, session_key=session.session_key)
                    incompatible = mode == UserKeyVault.Mode.ENFORCED and not v3
                    protected = v3 and mode != LEGACY or attached and mode != UserKeyVault.Mode.COMPAT
                    expected = ('device_vmk_locked' if attached else 'device_not_bound') if protected else None
                    http = self.post(client, '/api/conversations/999/unread/', {})
                    if incompatible:
                        self.assertEqual(http.json()['error'], 'unsupported_protocol_version')
                    elif expected:
                        self.assertEqual(http.json()['error'], expected)
                    else:
                        self.assertEqual(http.status_code, 404)
                    if attached:
                        self.assertNotEqual(client.get(VAULT).status_code, 200)

                    cookie = f'{settings.SESSION_COOKIE_NAME}={session.session_key}'.encode()
                    comm = WebsocketCommunicator(application, '/ws/chat/' + ('?e2ee_cap=v3' if v3 else ''),
                        headers=[(b'origin', b'http://testserver'), (b'cookie', cookie)])

                    async def exercise():
                        self.assertEqual(await comm.connect(), (True, None))
                        try:
                            if incompatible:
                                self.assertEqual((await comm.receive_output())['code'], 4003)
                                return
                            self.assertEqual((await comm.receive_json_from())['event'], 'connection.ready')
                            await comm.send_json_to({'event': 'typing.start', 'data': {}})
                            result = await comm.receive_json_from()
                            self.assertEqual(result['data']['code'], expected or 'invalid_payload')
                        finally:
                            await comm.disconnect()

                    async_to_sync(exercise)()
                finally:
                    if mode == LEGACY:
                        vault.save(force_insert=True)

    def test_daphne_upgrade_delivers_protocol_close_code(self):
        if connection.vendor != 'postgresql':
            self.skipTest('Daphne subprocess needs a shared PostgreSQL test database')
        UserKeyVault.objects.filter(user=self.user).update(account_mode=UserKeyVault.Mode.ENFORCED)
        with socket.socket() as listener:
            listener.bind(('127.0.0.1', 0))
            port = listener.getsockname()[1]

        # Stop the reactor through stdin so Windows and Linux both release the listener.
        program = """
import os, sys
from threading import Thread

os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'ichat_pro.settings')
from django.conf import settings
settings.DATABASES['default']['NAME'] = sys.argv[2]
settings.ALLOWED_HOSTS = ['127.0.0.1']
from daphne.server import Server
from twisted.internet import reactor
from ichat_pro.asgi import application

def stop():
    sys.stdin.readline()
    reactor.callFromThread(reactor.stop)

Thread(target=stop, daemon=True).start()
Server(application=application, endpoints=[f'tcp:port={sys.argv[1]}:interface=127.0.0.1']).run()
"""
        cookie = f'{settings.SESSION_COOKIE_NAME}={self.owner.session.session_key}'
        with tempfile.TemporaryFile() as log:
            server = subprocess.Popen(
                [sys.executable, '-c', program, str(port), connection.settings_dict['NAME']],
                cwd=settings.BASE_DIR, stdin=subprocess.PIPE, stdout=log, stderr=log,
                creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
            )
            try:
                deadline = time.monotonic() + 20
                while True:
                    try:
                        ws = socket.create_connection(('127.0.0.1', port), timeout=1)
                        break
                    except OSError:
                        if server.poll() is not None or time.monotonic() >= deadline:
                            log.seek(0)
                            self.fail(log.read().decode(errors='replace'))
                        time.sleep(0.05)
                with ws, ws.makefile('rb') as incoming:
                    ws.settimeout(10)
                    ws.sendall((
                        f'GET /ws/chat/ HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n'
                        f'Origin: http://127.0.0.1:{port}\r\nCookie: {cookie}\r\n'
                        f'Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\n'
                        f'Sec-WebSocket-Key: {crypto.b64(uuid4().bytes)}\r\n\r\n'
                    ).encode('ascii'))
                    self.assertIn(b' 101 ', incoming.readline())
                    while incoming.readline() != b'\r\n':
                        pass
                    opcode, length = incoming.read(2)
                    self.assertEqual(opcode, 0x88)
                    self.assertGreaterEqual(length, 2)
                    self.assertEqual(int.from_bytes(incoming.read(length)[:2], 'big'), 4003)
            finally:
                if server.poll() is None:
                    server.stdin.write(b'\n')
                    server.stdin.flush()
                    try:
                        server.wait(timeout=12)
                    except subprocess.TimeoutExpired:
                        server.terminate()
                        server.wait(timeout=5)
                        self.fail('Daphne reactor did not stop')
                server.stdin.close()
            self.assertEqual(server.returncode, 0)
            self.assertIsNone(cache.get(f'ws:connections:{self.user.pk}'))

    def test_enforced_ws_handshake_and_live_bind_without_reconnect(self):
        from ichat_pro.asgi import application

        UserKeyVault.objects.filter(user=self.user).update(account_mode=UserKeyVault.Mode.ENFORCED)
        client = self.client_with_login()
        cookie = f'{settings.SESSION_COOKIE_NAME}={client.session.session_key}'.encode()
        headers = [(b'origin', b'http://testserver'), (b'cookie', cookie)]

        async def exercise():
            old = WebsocketCommunicator(application, '/ws/chat/', headers=headers)
            self.assertEqual(await old.connect(), (True, None))
            self.assertEqual(await old.receive_output(), {'type': 'websocket.close', 'code': 4003})
            await old.disconnect()
            current = WebsocketCommunicator(application, '/ws/chat/?e2ee_cap=v3', headers=headers)
            self.assertTrue((await current.connect())[0])
            self.assertEqual((await current.receive_json_from())['event'], 'connection.ready')
            await current.send_json_to({'event': 'typing.start', 'data': {}})
            self.assertEqual((await current.receive_json_from())['data']['code'], 'device_not_bound')
            await current.send_json_to({'event': 'connection.ping'})
            self.assertEqual((await current.receive_json_from())['event'], 'connection.pong')
            bound = await sync_to_async(self.attach)(client, self.wallet['device'], self.root['device_sign'])
            self.assertEqual(bound.status_code, 200, bound.content)
            await current.send_json_to({'event': 'device.session.bind'})
            self.assertEqual((await current.receive_json_from())['data']['binding_state'], ACTIVE)
            await current.disconnect()

        async_to_sync(exercise)()
