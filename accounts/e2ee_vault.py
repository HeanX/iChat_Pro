"""Transaction helpers for the E2EE vault. Call mutation helpers under the owner row lock."""

import hmac
import re
import secrets
from datetime import timedelta

from asgiref.sync import async_to_sync
from channels.layers import get_channel_layer
from django.contrib.auth import SESSION_KEY
from django.contrib.sessions.models import Session
from django.core.cache import cache
from django.db import transaction
from django.db.models import Max, Q
from django.utils import timezone

from chat.errors import PayloadError, get_error
from chat.models import EncryptedMessage, GroupMessage

from . import e2ee_crypto as crypto
from .e2ee_access import BOUND_DEVICE
from .models import (
    DevicePairingSession, UserBackupKey, UserCrossSigningKey, UserDevice, UserDeviceCertificate,
    UserDeviceSession, UserDeviceVmkWrap, UserKeyVault, UserKeyVaultSlot, UserPublicKey, UserRootKeyEnvelope,
)

PIN = UserKeyVaultSlot.Type.PIN
RECOVERY = UserKeyVaultSlot.Type.RECOVERY
MSK = UserCrossSigningKey.Kind.MASTER
SSK = UserCrossSigningKey.Kind.SELF
USK = UserCrossSigningKey.Kind.USER
PERSISTENT = UserDevice.StorageMode.PERSISTENT
PAIR = DevicePairingSession.Status
TERMINAL_PAIR_STATES = (PAIR.CONSUMED, PAIR.CANCELLED, PAIR.EXPIRED)
GRANT_TTL = 300
PAIR_DELIVERY_TTL = 120
PIN_LOCKS = {5: timedelta(minutes=5), 8: timedelta(minutes=30)}


def fail(code):
    raise PayloadError(code, get_error(code).message)


def require(condition, code='invalid_payload'):
    if not condition:
        fail(code)


def integer(value):
    require(type(value) is int and 0 < value <= 2**53 - 1)
    return value


def opaque_id(value):
    require(isinstance(value, str) and re.fullmatch(r'[A-Za-z0-9_-]{1,128}', value))
    return value


def secret_blob(value, *, minimum=28):
    require(isinstance(value, str) and len(value) <= 2_000_000)
    require(len(crypto.decode64(value)) >= minimum)
    return value


def signed(spki, array, signature, *, error_code='invalid_vault_proof'):
    require(crypto.verify_signature(spki, array, signature), error_code)


def compat_sync_payload(user_id, identity, envelope):
    return [
        'ichat-vault-compat-sync-v1', user_id, identity.key_version, identity.identity_public_key,
        envelope['vault_version'], envelope['vmk_epoch'],
        crypto.sha256(crypto.decode64(envelope['ciphertext'])).hex(),
    ]


def compat_sync_fields(user_id, envelope, *, required=False):
    error_code = 'invalid_payload' if required else 'invalid_vault_proof'
    if 'compat_key_sync' not in envelope:
        require(not required, error_code)
        return {'synced_compat_key_version': None, 'synced_compat_vault_version': None}
    identity = UserPublicKey.objects.filter(user_id=user_id, is_active=True).first()
    require(identity, error_code)
    ssk = active_key(user_id, SSK)
    signed(ssk.public_spki, compat_sync_payload(user_id, identity, envelope), envelope['compat_key_sync'],
           error_code=error_code)
    return {
        'synced_compat_key_version': identity.key_version,
        'synced_compat_vault_version': envelope['vault_version'],
    }


def broadcast(user_id, event, data, *, session_keys=()):
    message = {'type': event, 'data': data, 'session_keys': tuple(session_keys)}

    def send():
        layer = get_channel_layer()
        if layer is not None:
            async_to_sync(layer.group_send)(f'user_{user_id}', message)

    transaction.on_commit(send, robust=True)


def revocation_scope(user_id, session_key, device_id=None):
    return {
        'user_id': user_id, 'device_id': device_id,
        'session_digest': crypto.sha256(session_key.encode('ascii')).hex(),
    }


def broadcast_revocation(user_id, sessions, *, devices_revoked=False):
    for session_key, device_id in sessions.items():
        if session_key:
            broadcast(user_id, 'device.revoked', {
                **revocation_scope(user_id, session_key, device_id),
                'device_invalidated': devices_revoked and device_id is not None,
            }, session_keys=[session_key])


def challenge_key(user_id, session_key, purpose, nonce):
    return f'e2ee:challenge:{user_id}:{session_key}:{purpose}:{nonce}'


def consume_challenge(user_id, session_key, purpose, nonce):
    key = challenge_key(user_id, session_key, purpose, opaque_id(nonce))
    require(bool(cache.delete(key)), 'invalid_vault_proof')


def account_sessions(user_id, except_key):
    """Find both device-bound sessions and legacy, never-bound Django sessions."""
    sessions = Session.objects.filter(expire_date__gt=timezone.now()).exclude(
        session_key=except_key or '',
    ).only('session_key', 'session_data')
    matched = []
    for session in sessions.iterator():
        try:
            decoded = session.get_decoded()
        except Exception:
            continue
        if decoded.get(SESSION_KEY) == str(user_id):
            matched.append(session.session_key)
    return matched


def revoke_all_user_sessions(user_id, *, except_session_key=None, clear_vmk_wraps=True):
    """Revoke all Django & E2EE device sessions for a user and close live sockets."""
    session_keys = set(account_sessions(user_id, except_session_key))
    bindings = list(
        UserDeviceSession.objects.filter(device__user_id=user_id)
        .exclude(session_key=except_session_key or '')
        .select_related('device')
    )
    scopes = {key: None for key in session_keys}
    device_ids = set()
    for binding in bindings:
        scopes[binding.session_key] = binding.device.device_id
        session_keys.add(binding.session_key)
        device_ids.add(binding.device_id)
    if clear_vmk_wraps and device_ids:
        UserDevice.objects.filter(pk__in=device_ids).update(requires_fresh_unlock=True)
        UserDeviceVmkWrap.objects.filter(device_id__in=device_ids).delete()
    if bindings:
        UserDeviceSession.objects.filter(pk__in=[b.pk for b in bindings]).delete()
    if session_keys:
        Session.objects.filter(session_key__in=session_keys).delete()
        purge_pending(user_id, UserKeyVault.objects.filter(user_id=user_id).first(), session_keys)
        broadcast_revocation(user_id, scopes)


def purge_pending(user_id, vault, session_keys):
    session_keys = set(session_keys)
    if vault is not None:
        vault.unlock_grants = {
            digest: grant for digest, grant in vault.unlock_grants.items()
            if grant['session_key'] not in session_keys
        }
        vault.save(update_fields=['unlock_grants'])
    DevicePairingSession.objects.filter(user_id=user_id).exclude(status__in=TERMINAL_PAIR_STATES).filter(
        Q(initiator_session_key__in=session_keys) | Q(approver_session_key__in=session_keys)
    ).update(status=PAIR.CANCELLED, delivery={})


def end_device_session(user_id, session_key, *, normal_logout=False):
    binding = UserDeviceSession.objects.filter(session_key=session_key, device__user_id=user_id).first()
    if binding:
        if normal_logout:
            UserDevice.objects.filter(pk=binding.device_id).update(requires_fresh_unlock=True)
            UserDeviceVmkWrap.objects.filter(device_id=binding.device_id).delete()
        binding.delete()
    purge_pending(user_id, UserKeyVault.objects.filter(user_id=user_id).first(), [session_key])
    broadcast_revocation(user_id, {session_key: binding.device.device_id if binding else None})


def public_device(device):
    return {
        'device_id': device.device_id, 'device_enc_public_spki': device.device_enc_public_spki,
        'device_sign_public_spki': device.device_sign_public_spki, 'vmk_storage_mode': device.vmk_storage_mode,
        'requires_fresh_unlock': device.requires_fresh_unlock, 'is_revoked': device.is_revoked,
        'revoked_at': device.revoked_at,
        **message_boundaries(device),
    }


def message_boundaries(record):
    return {
        'last_valid_single_message_id': record.last_valid_single_message_id,
        'last_valid_group_message_id': record.last_valid_group_message_id,
    }


def public_certificate(certificate, master=None):
    ssk = certificate.ssk
    if master is None:
        master = UserCrossSigningKey.objects.get(user_id=ssk.user_id, kind=MSK, root_version=ssk.root_version)
    return {
        'ssk_version': ssk.key_version, 'ssk_public_spki': ssk.public_spki,
        'ssk_signature': certificate.ssk_signature, 'master_signature': ssk.master_signature,
        'master_key_version': master.key_version, 'master_public_spki': master.public_spki,
        'master_fingerprint': crypto.sha256(crypto.decode64(master.public_spki)).hex().upper(),
        'sender_msk_version': master.key_version, 'sender_ssk_version': ssk.key_version,
    }


def mark_sync_login(request, user):
    # Only a QR login approved on another device can auto-enroll.
    request.session['sync_login'] = [user.pk, int(timezone.now().timestamp()), 'qr']


def bind(request, device, unlocked):
    if unlocked:
        request.session.pop('sync_login', None)
    key = request.session.session_key
    binding = UserDeviceSession.objects.filter(session_key=key).first()
    require(binding is None or binding.device_id == device.pk, 'invalid_vault_proof')
    binding, _ = UserDeviceSession.objects.update_or_create(
        session_key=key, defaults={'device': device, 'is_vmk_unlocked': unlocked},
    )
    request.session[BOUND_DEVICE] = device.device_id
    request.session.save()
    return binding


def vault_data(vault):
    return {'vault_version': vault.vault_version, 'vmk_epoch': vault.vmk_epoch, 'ciphertext': vault.ciphertext}


def active_key(user_id, kind):
    return UserCrossSigningKey.objects.filter(user_id=user_id, kind=kind, is_active=True).get()


def next_version(query, field='key_version'):
    return (query.aggregate(max_version=Max(field))['max_version'] or 0) + 1


def identity_from_payload(payload):
    spki = payload['identity_public_key']
    crypto.public_key(spki)
    fingerprint = crypto.sha256(crypto.decode64(spki)).hex().upper()
    require(payload.get('algorithm', UserPublicKey.ALGORITHM_ECDH_P256) == UserPublicKey.ALGORITHM_ECDH_P256)
    require(payload.get('key_fingerprint', fingerprint) == fingerprint)
    return {'identity_public_key': spki, 'key_fingerprint': fingerprint}


def activate_identity(user_id, identity, *, force_new):
    keys = UserPublicKey.objects.filter(user_id=user_id)
    current = keys.filter(is_active=True).first()
    if current and current.identity_public_key == identity['identity_public_key']:
        require(not force_new)
        return current
    require(not keys.filter(identity_public_key=identity['identity_public_key']).exists())
    version = next_version(keys)
    keys.filter(is_active=True).update(is_active=False)
    return UserPublicKey.objects.create(user_id=user_id, key_version=version, **identity)


def build_certificate(device, ssk, signature):
    signed(ssk.public_spki, [
        'ichat-cs-device-v1', device.user_id, ssk.key_version, device.device_id,
        device.device_enc_public_spki, device.device_sign_public_spki,
    ], signature)
    return UserDeviceCertificate.objects.create(device=device, ssk=ssk, ssk_signature=signature)


def create_device(user_id, data, ssk):
    enc_spki, sign_spki = data['device_enc_public_spki'], data['device_sign_public_spki']
    for spki in (enc_spki, sign_spki):
        crypto.public_key(spki)
    require(enc_spki != sign_spki)
    device_id = opaque_id(data['device_id'])
    storage_mode = data['vmk_storage_mode']
    require(storage_mode in UserDevice.StorageMode.values)
    require(not UserDevice.objects.filter(user_id=user_id).filter(
        Q(device_id=device_id) | Q(device_enc_public_spki__in=[enc_spki, sign_spki])
        | Q(device_sign_public_spki__in=[enc_spki, sign_spki])
    ).exists(), 'device_already_registered')
    device_name = data.get('device_name', '')
    require(isinstance(device_name, str) and len(device_name) <= 100)
    device = UserDevice.objects.create(
        user_id=user_id, device_id=device_id, device_name=device_name.strip(), device_enc_public_spki=enc_spki,
        device_sign_public_spki=sign_spki, vmk_storage_mode=storage_mode,
    )
    build_certificate(device, ssk, data['ssk_signature'])
    return device


def create_cross_key(user_id, kind, root_version, data, master=None, *, force_new=False):
    keys = UserCrossSigningKey.objects.filter(user_id=user_id, kind=kind)
    version = next_version(keys)
    require(integer(data['key_version']) == version)
    spki = data['public_spki']
    crypto.public_key(spki)
    if force_new:
        require(not UserCrossSigningKey.objects.filter(user_id=user_id, public_spki=spki).exists())
    signature = ''
    if master:
        signature = data['master_signature']
        fingerprint = crypto.sha256(crypto.decode64(master.public_spki)).hex().upper()
        signed(master.public_spki, [f'ichat-cs-{kind.lower()}-v1', user_id, fingerprint, version, spki], signature)
    return UserCrossSigningKey.objects.create(
        user_id=user_id, kind=kind, key_version=version, root_version=root_version,
        public_spki=spki, master_signature=signature,
    )


def rotate_backup(user_id, ssk, data):
    keys = UserBackupKey.objects.filter(user_id=user_id)
    epoch = next_version(keys, 'backup_epoch')
    require(integer(data['backup_epoch']) == epoch)
    spki = data['public_spki']
    signature = data['ssk_signature']
    crypto.public_key(spki)
    require(not keys.filter(public_spki=spki).exists())
    signed(ssk.public_spki, ['ichat-cs-backup-v1', user_id, ssk.key_version, epoch, spki], signature)
    keys.filter(is_active=True).update(is_active=False)
    return UserBackupKey.objects.create(
        user_id=user_id, backup_epoch=epoch, public_spki=spki, ssk=ssk, ssk_signature=signature,
    )


def get_slot(user_id, slot_type):
    require(slot_type in UserKeyVaultSlot.Type.values)
    slot = UserKeyVaultSlot.objects.select_for_update().filter(user_id=user_id, slot_type=slot_type).first()
    require(slot is not None, 'slot_unavailable')
    return slot


def slot_proof(slot, auth_verifier):
    supplied = crypto.decode64(auth_verifier, 32)
    return hmac.compare_digest(slot.verifier_digest, crypto.verifier_digest(slot.user_id, slot.slot_type, supplied))


def slot_available(slot):
    if slot.frozen:
        return 'pin_frozen'
    if slot.locked_until and slot.locked_until > timezone.now():
        return 'pin_locked'
    return None


def check_slot_credential(slot, verifier, *, reset_on_success=True):
    if code := slot_available(slot):
        return code
    if not slot_proof(slot, verifier):
        if slot.slot_type == PIN:
            slot.failed_attempts += 1
            slot.frozen = slot.failed_attempts >= 10
            if delay := PIN_LOCKS.get(slot.failed_attempts):
                slot.locked_until = timezone.now() + delay
            slot.save(update_fields=['failed_attempts', 'locked_until', 'frozen'])
        return slot_available(slot) or 'invalid_vault_proof'
    if reset_on_success and slot.slot_type == PIN and (slot.failed_attempts or slot.locked_until):
        slot.failed_attempts = 0
        slot.locked_until = None
        slot.save(update_fields=['failed_attempts', 'locked_until'])
    return None


def set_slot(user_id, slot_type, expected_version, data):
    version = integer(data['slot_version'])
    require(version == expected_version)
    salt = data['kdf_salt']
    crypto.decode64(salt, 16)
    vault = UserKeyVault.objects.get(user_id=user_id)
    require(salt not in vault.used_slot_salts)
    vault.used_slot_salts.append(salt)
    vault.save(update_fields=['used_slot_salts'])
    payload = {name: secret_blob(data[name]) for name in ('wrapped_vmk', 'wrapped_root_wrap_key')}
    key_id, ciphertext = crypto.seal_slot(user_id, slot_type, version, payload)
    slot, _ = UserKeyVaultSlot.objects.update_or_create(user_id=user_id, slot_type=slot_type, defaults={
        'slot_version': version, 'kdf_salt': salt, 'verifier_digest': crypto.verifier_digest(
            user_id, slot_type, crypto.decode64(data['auth_verifier'], 32),
        ), 'seal_key_id': key_id, 'sealed_payload': ciphertext, 'failed_attempts': 0,
        'locked_until': None, 'frozen': False,
    })
    return slot


def root_envelope(user_id):
    return UserRootKeyEnvelope.objects.get(user_id=user_id)


def issue_grant(request, vault, device_fields, *, slot=None, pairing=None):
    token = secrets.token_urlsafe(32)
    digest = crypto.sha256(token.encode()).hex()
    now = timezone.now().timestamp()
    grants = vault.unlock_grants
    grants = {key: grant for key, grant in grants.items()
              if grant['expires_at'] > now and (pairing is None or grant.get('pairing_id') != pairing.pk)}
    root = root_envelope(request.user.pk)
    grant = {
        'user_id': request.user.pk, 'session_key': request.session.session_key,
        'auth_method': 'credential' if slot else 'sas', 'device': device_fields,
        'root_version': root.root_version, 'vmk_epoch': vault.vmk_epoch,
        'expires_at': now + (GRANT_TTL if slot else PAIR_DELIVERY_TTL),
    }
    if slot is not None:
        grant.update(slot_type=slot.slot_type, slot_version=slot.slot_version)
    else:
        grant['pairing_id'] = pairing.pk
        grant['expires_at'] = min(grant['expires_at'], pairing.expires_at.timestamp())
    grants[digest] = grant
    vault.unlock_grants = grants
    vault.save(update_fields=['unlock_grants'])
    return token


def checked_grant(request, vault, token, device_fields):
    invalid = 'unlock_token_invalidated'
    require(isinstance(token, str) and 0 < len(token) <= 128, invalid)
    digest = crypto.sha256(token.encode()).hex()
    grant = vault.unlock_grants.get(digest)
    require(grant and grant['user_id'] == request.user.pk and grant['session_key'] == request.session.session_key
            and grant['device'] == device_fields and grant['expires_at'] > timezone.now().timestamp()
            and grant['root_version'] == root_envelope(request.user.pk).root_version
            and grant['vmk_epoch'] == vault.vmk_epoch, invalid)
    pairing = None
    if grant['auth_method'] == 'credential':
        slot = UserKeyVaultSlot.objects.select_for_update().filter(
            user=request.user, slot_type=grant['slot_type'],
        ).first()
        require(slot and not slot.frozen and slot.slot_version == grant['slot_version'], invalid)
    else:
        pairing = DevicePairingSession.objects.filter(pk=grant['pairing_id'], user=request.user).first()
        require(pairing and pairing.status == PAIR.COMPLETE and pairing.expires_at > timezone.now()
                and pairing.delivery and pairing.approver_device and not pairing.approver_device.is_revoked
                and pairing.approver_device.device_id != device_fields[0]
                and pairing.root_version == grant['root_version'] and pairing.vmk_epoch == grant['vmk_epoch']
                and pairing.delivery['ssk_version'] == active_key(request.user.pk, SSK).key_version, invalid)
    return digest, pairing


def consume_grant(vault, digest, pairing):
    if pairing:
        pairing.status = PAIR.CONSUMED
        pairing.delivery = {}
        pairing.save(update_fields=['status', 'delivery'])
    vault.unlock_grants.pop(digest)
    vault.save(update_fields=['unlock_grants'])


def boundaries(user_id):
    return {
        'last_valid_single_message_id': EncryptedMessage.objects.filter(sender_id=user_id).aggregate(
            last=Max('id'))['last'] or 0,
        'last_valid_group_message_id': GroupMessage.objects.filter(sender_id=user_id).aggregate(
            last=Max('id'))['last'] or 0,
    }


def revoke_devices(devices, user_id, boundary):
    active = devices.filter(is_revoked=False)
    ids = list(active.values_list('pk', flat=True))
    active.update(is_revoked=True, revoked_at=timezone.now(), **boundary)
    bindings = UserDeviceSession.objects.filter(device__in=devices)
    session_keys = dict(bindings.values_list('session_key', 'device__device_id'))
    bindings.delete()
    Session.objects.filter(session_key__in=session_keys).delete()
    UserDeviceVmkWrap.objects.filter(device_id__in=ids).delete()
    DevicePairingSession.objects.filter(user_id=user_id, approver_device_id__in=ids).exclude(
        status__in=TERMINAL_PAIR_STATES,
    ).update(status=PAIR.CANCELLED, delivery={})
    return session_keys


def supersede_keys(user_id, kinds, boundary):
    UserCrossSigningKey.objects.filter(user_id=user_id, kind__in=kinds, is_active=True).update(
        is_active=False, superseded_at=timezone.now(), **boundary,
    )


def install_wraps(user_id, sender, ssk, vmk_epoch, submitted):
    require(isinstance(submitted, dict))
    eligible = UserDevice.objects.filter(user_id=user_id, is_revoked=False, vmk_storage_mode=PERSISTENT,
                                         requires_fresh_unlock=False)
    devices = {device.device_id: device for device in eligible}
    require(set(submitted) == set(devices), 'device_list_changed')
    certificate = UserDeviceCertificate.objects.get(device=sender, ssk=ssk)
    expiry = timezone.now() + timedelta(days=30)
    UserDeviceVmkWrap.objects.filter(device__user_id=user_id).delete()
    UserDeviceVmkWrap.objects.bulk_create([
        UserDeviceVmkWrap(device=device, sender_certificate=certificate, vmk_epoch=vmk_epoch,
                          wrapped_vmk=secret_blob(submitted[device_id]), expires_at=expiry)
        for device_id, device in devices.items()
    ])
