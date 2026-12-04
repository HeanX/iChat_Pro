"""Byte-level primitives for the v12 E2EE key management protocol."""

import base64
import hashlib
import hmac
import json
import os
from functools import partial

from cryptography.exceptions import InvalidSignature, UnsupportedAlgorithm
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, utils
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from django.conf import settings
from django.core.exceptions import ImproperlyConfigured
from django.utils.crypto import salted_hmac

CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'


def canonical_json(value):
    return json.dumps(value, separators=(',', ':'), ensure_ascii=False, allow_nan=False).encode()


def b64(data):
    return base64.b64encode(data).decode('ascii')


def decode64(value, length=None):
    if not isinstance(value, str):
        raise ValueError('Expected canonical Base64')
    data = base64.b64decode(value, validate=True)
    if b64(data) != value or (length is not None and len(data) != length):
        raise ValueError('Invalid canonical Base64')
    return data


def encode_recovery_key(data):
    if len(data) != 32:
        raise ValueError('Expected a 256-bit recovery key')
    bits = int.from_bytes(data, 'big') << 4
    text = ''.join(CROCKFORD[(bits >> shift) & 31] for shift in range(255, -1, -5))
    return '-'.join(text[i:i + 4] for i in range(0, 52, 4))


def decode_recovery_key(text):
    if not text.isascii():
        raise ValueError('Invalid recovery key character')
    text = text.replace(' ', '').replace('-', '').upper().translate(str.maketrans('OIL', '011'))
    if len(text) != 52:
        raise ValueError('Expected a 52-character recovery key')
    bits = 0
    for char in text:
        bits = (bits << 5) | CROCKFORD.index(char)
    if bits & 15:
        raise ValueError('Invalid recovery key padding')
    return (bits >> 4).to_bytes(32, 'big')


def sha256(data):
    return hashlib.sha256(data).digest()


def hkdf(secret, salt, label, length):
    return HKDF(algorithm=hashes.SHA256(), length=length, salt=salt, info=label.encode()).derive(secret)


def credential_keys(credential, salt, *, pin):
    if len(salt) != 16:
        raise ValueError('Expected a 16-byte salt')
    if pin:
        if len(credential) != 8 or not credential.isascii() or not credential.isdecimal():
            raise ValueError('Expected an eight-digit PIN')
        secret = hashlib.pbkdf2_hmac('sha256', credential.encode(), salt, 600_000, dklen=32)
        prefix = 'pin'
    else:
        secret = decode_recovery_key(credential)
        prefix = 'rk'
    return tuple(hkdf(secret, salt, f'ichat-{prefix}-{label}-v1', 32)
                 for label in ('auth', 'vmk-wrap', 'root-wrap'))


def public_key(spki):
    if not isinstance(spki, str) or len(spki) > 256:
        raise ValueError('Invalid P-256 SPKI')
    raw = decode64(spki)
    try:
        key = serialization.load_der_public_key(raw)
    except UnsupportedAlgorithm as error:
        raise ValueError('Invalid P-256 SPKI') from error
    if not isinstance(key, ec.EllipticCurvePublicKey) or not isinstance(key.curve, ec.SECP256R1):
        raise ValueError('Invalid P-256 SPKI')
    if key.public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo) != raw:
        raise ValueError('Invalid P-256 SPKI')
    return key


def verify_signature(spki, payload, signature):
    try:
        raw = decode64(signature, 64)
        r = int.from_bytes(raw[:32], 'big')
        s = int.from_bytes(raw[32:], 'big')
        public_key(spki).verify(utils.encode_dss_signature(r, s), canonical_json(payload), ec.ECDSA(hashes.SHA256()))
    except (ValueError, InvalidSignature):
        return False
    return True


def sas_commitment(pk_old, start_payload):
    raw = decode64(pk_old, 65)
    if raw[0] != 4:
        raise ValueError('Expected an uncompressed P-256 point')
    ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), raw)
    return sha256(raw + canonical_json(start_payload))


def sas_transcript(session_id, user_id, approver_device_id, pending_device_id,
                   pending_device_enc_spki, pending_device_sign_spki, pk_new, pk_old):
    return canonical_json([
        'ichat-sas-v2', session_id, int(user_id), approver_device_id, pending_device_id,
        pending_device_enc_spki, pending_device_sign_spki, pk_new, pk_old,
    ])


def sas_material(shared_secret, transcript):
    derive = partial(hkdf, shared_secret, sha256(transcript))
    digits = derive('ichat-sas-digits-v2', 4)
    emoji = derive('ichat-sas-emoji-v2', 3)
    mac_new = derive('ichat-sas-mac-new-v2', 32)
    mac_old = derive('ichat-sas-mac-old-v2', 32)
    return {
        'digits_bytes': digits, 'emoji_bytes': emoji,
        'mac_key_new': mac_new, 'mac_key_old': mac_old,
        'mac_new': hmac.digest(mac_new, transcript, 'sha256'),
        'mac_old': hmac.digest(mac_old, transcript, 'sha256'),
        'pair_wrap_key': derive('ichat-sas-wrap-v2', 32),
        'delivery_aad': b'ichat-sas-deliver-v2:' + transcript,
    }


def device_wrap_info(user_id, vmk_epoch, sender_device_id, target_device_id):
    return canonical_json([
        'ichat-vmk-wrap-device-v1', int(user_id), int(vmk_epoch), sender_device_id, target_device_id,
    ])


def load_seal_keys(environ, *, debug, secret_key):
    raw = environ.get('ICHAT_VAULT_SEAL_KEYS')
    if not raw:
        if debug:
            return {'development': sha256(b'ichat-dev-vault-seal\x00' + secret_key.encode())}
        raise ImproperlyConfigured('ICHAT_VAULT_SEAL_KEYS must be set when DJANGO_DEBUG=False.')
    try:
        configured = json.loads(raw)
        if not isinstance(configured, dict) or not configured or any(
            not key or len(key) > 64 for key in configured
        ):
            raise ValueError
        return {key: decode64(value, 32) for key, value in configured.items()}
    except (TypeError, ValueError) as error:
        raise ImproperlyConfigured('ICHAT_VAULT_SEAL_KEYS must be a JSON map of key IDs to Base64 AES-256 keys.') from error


def validate_deployment_seal_keys(environ):
    keys = load_seal_keys(environ, debug=False, secret_key='')
    if any(len(set(value)) == 1 for value in keys.values()):
        raise ImproperlyConfigured('ICHAT_VAULT_SEAL_KEYS contains a placeholder key.')
    return keys


def verifier_digest(user_id, slot_type, verifier):
    return salted_hmac(
        f'ichat-vault-verifier-v1:{user_id}:{slot_type}', verifier,
        secret=settings.ICHAT_VAULT_PEPPER, algorithm='sha256',
    ).hexdigest()


def seal_slot(user_id, slot_type, slot_version, payload):
    key_id, key = next(iter(settings.ICHAT_VAULT_SEAL_KEYS.items()))
    nonce = os.urandom(12)
    aad = canonical_json(['ichat-seal-slot-v1', user_id, slot_type, slot_version, key_id])
    return key_id, b64(nonce + AESGCM(key).encrypt(nonce, canonical_json(payload), aad))


def unseal_slot(slot):
    try:
        key = settings.ICHAT_VAULT_SEAL_KEYS[slot.seal_key_id]
    except KeyError as error:
        raise ImproperlyConfigured(f'Missing vault seal key {slot.seal_key_id!r}.') from error
    aad = canonical_json(['ichat-seal-slot-v1', slot.user_id, slot.slot_type, slot.slot_version, slot.seal_key_id])
    payload = decode64(slot.sealed_payload)
    return json.loads(AESGCM(key).decrypt(payload[:12], payload[12:], aad))

SAS_EMOJI_TABLE = (
    '🐶 🐱 🦁 🐎 🦄 🐷 🐘 🐰 🐼 🐓 🐧 🐢 🐟 🐙 🦋 🌷 '
    '🌳 🌵 🍄 🌏 🌙 ☁️ 🔥 🍌 🍎 🍓 🌽 🍕 🎂 ❤️ 😀 🤖 '
    '🎩 👓 🔧 🎅 👍 ☂️ ⌛ ⏰ 🎁 💡 📕 ✏️ 📎 ✂️ 🔒 🔑 '
    '🔨 ☎️ 🏁 🚂 🚲 ✈️ 🚀 🏆 ⚽ 🎸 🎺 🔔 ⚓ 🎧 📁 📌'
).split()


def sas_start_payload(session_id, user_id, device_id, enc_spki, sign_spki, pk_new):
    return ['ichat-sas-start-v2', session_id, int(user_id), device_id, enc_spki, sign_spki, pk_new]


def sas_display(digits_bytes, emoji_bytes):
    digits = f'{int.from_bytes(digits_bytes, "big") % 1_000_000:06d}'
    packed = int.from_bytes(emoji_bytes, 'big')
    indices = [(packed >> shift) & 63 for shift in (18, 12, 6, 0)]
    return digits, indices, [SAS_EMOJI_TABLE[index] for index in indices]


def body_context(body):
    return [
        body['conversation_type'], int(body['conversation_id']), int(body['membership_version']),
        int(body['sender_id']), body['sender_device_id'], body['client_message_id'], body['message_type'],
        int(body['file_id']), int(body['reply_to_message_id']) if body['reply_to_message_id'] is not None else None,
    ]


def body_commit_array(body):
    context = body_context(body)
    decode64(body['body_nonce'], 12)
    decode64(body['body_auth_tag'], 16)
    return [
        'ichat-body-commit-v3', *context[:5], int(body['sender_msk_version']), int(body['sender_ssk_version']),
        *context[5:], sha256(decode64(body['body_ciphertext'])).hex(), body['body_nonce'], body['body_auth_tag'],
    ]


def body_commitment(body):
    return sha256(canonical_json(body_commit_array(body))).hex()


def body_aad(body):
    return canonical_json(['ichat-body-aad-v3', *body_context(body)])


def body_signature_payload(commitment):
    return ['ichat-body-sig-v3', commitment]


def mek_info(conversation_type, conversation_id, membership_version, target_user_id,
             target_kind, target_ref, commitment):
    return canonical_json([
        'ichat-mek-wrap-v3', conversation_type, int(conversation_id), int(membership_version),
        int(target_user_id), target_kind, int(target_ref) if target_kind == 'backup' else target_ref, commitment,
    ])


def file_meta_array(client_file_id, ciphertext_sha256, encrypted_metadata, metadata_nonce, metadata_auth_tag):
    return ['ichat-file-meta-v3', client_file_id, ciphertext_sha256,
            sha256(decode64(encrypted_metadata)).hex(), metadata_nonce, metadata_auth_tag]


def file_metadata_digest(*args):
    return sha256(canonical_json(file_meta_array(*args))).hex()


def file_key_info(file_id, sender_id, sender_device_id, target_user_id, target_kind, target_ref,
                  membership_version, ciphertext_sha256, metadata_digest):
    return canonical_json([
        'ichat-file-key-v3', int(file_id), int(sender_id), sender_device_id, int(target_user_id),
        target_kind, int(target_ref) if target_kind == 'backup' else target_ref,
        int(membership_version), ciphertext_sha256, metadata_digest,
    ])


def slot_aad(user_id, slot_type, slot_version, *, root=False):
    scope = 'root' if root else 'vmk'
    return f'ichat-{scope}-wrap-v1:{int(user_id)}:{slot_type}:{int(slot_version)}'.encode()


def root_aad(user_id, root_version, root_wrap_version):
    return f'ichat-root-msk-v1:{int(user_id)}:{int(root_version)}:{int(root_wrap_version)}'.encode()


def vault_aad(user_id, vmk_epoch, vault_version):
    return f'ichat-vault-v2:{int(user_id)}:{int(vmk_epoch)}:{int(vault_version)}'.encode()
