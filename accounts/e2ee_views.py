"""HTTP endpoints for the frozen E2EE v12 key-management milestone."""

import hmac
import json
import secrets
from datetime import timedelta
from functools import wraps

from django.conf import settings
from django.contrib.auth import get_user_model
from django.contrib.auth.decorators import login_required
from django.contrib.auth.hashers import check_password
from django.contrib.sessions.models import Session
from django.core.cache import cache
from django.db import transaction
from django.db.models import F, Q
from django.http import JsonResponse
from django.utils import timezone
from django.views.decorators.cache import never_cache
from django.views.decorators.http import require_http_methods

from chat.errors import PayloadError
from chat.models import AdminOperationLog, Conversation, ConversationMember

from . import e2ee_crypto as crypto
from . import e2ee_vault as vault_ops
from .e2ee_access import ACTIVE, LEGACY, REVOKED, access_error, error_response, request_session, session_access
from .e2ee_vault import MSK, PIN, RECOVERY, SSK, USK, fail, integer, opaque_id, require, secret_blob, signed
from .models import (
    BlockedUser, Contact, DevicePairingSession, UserBackupKey, UserCrossSigningKey, UserDevice,
    UserDeviceCertificate, UserDeviceVmkWrap, UserDeviceSession, UserKeyVault, UserKeyVaultSlot,
    UserPublicKey, UserRootKeyEnvelope,
)


def endpoint(*methods):
    def decorate(view):
        @never_cache
        @login_required
        @require_http_methods(methods)
        @wraps(view)
        def dispatch(request, *args, **kwargs):
            try:
                data = json.loads(request.body or '{}') if request.method in ('POST', 'PUT') else {}
                require(isinstance(data, dict))
                with transaction.atomic():
                    request.user = get_user_model().objects.select_for_update().get(pk=request.user.pk)
                    access = session_access(request.user.pk, request.session.session_key)
                    if not request.user.is_active or access.binding == REVOKED:
                        return error_response('device_revoked', caller_session_revoked=True)
                    vault = UserKeyVault.objects.filter(user=request.user).first()
                    return view(request, data, vault, access, *args, **kwargs)
            except PayloadError as error:
                return error_response(error.code)
            except (ValueError, KeyError, TypeError, OverflowError, UnicodeError):
                return error_response('invalid_payload')
        return dispatch
    return decorate


def enrolled(vault):
    require(vault is not None, 'vault_not_found')
    return vault


def active_device(request, access):
    require(request_session(request).v3, 'unsupported_protocol_version')
    require(access.binding == ACTIVE, 'device_vmk_locked' if access.device_session else 'device_not_bound')
    return access.device_session.device


def pending_keys(data):
    fields = [opaque_id(data['pending_device_id']), data['pending_device_enc_spki'], data['pending_device_sign_spki']]
    require(fields[1] != fields[2])
    for spki in fields[1:]:
        crypto.public_key(spki)
    return fields


def device_keys(device):
    return [device.device_id, device.device_enc_public_spki, device.device_sign_public_spki]


def session_device(user_id, device_id):
    device = UserDevice.objects.filter(user_id=user_id, device_id=opaque_id(device_id)).first()
    require(device is not None, 'device_not_found')
    require(not device.is_revoked, 'device_already_revoked')
    return device


def vault_updated(user_id, vault):
    vault_ops.broadcast(user_id, 'vault.updated', {
        'vault_version': vault.vault_version, 'vmk_epoch': vault.vmk_epoch,
    })


def rate_limit(request, bucket, *, limit, seconds):
    from chat.views import _rate_limit
    return _rate_limit(request, bucket, limit=limit, window_seconds=seconds)


@endpoint('GET')
def status(request, data, vault, access):
    slots = UserKeyVaultSlot.objects.filter(user=request.user).order_by('slot_type')
    result = {
        'account_mode': access.mode,
        'online_sync': can_receive_sync(request, access),
        'enabled_slots': [slot.slot_type for slot in slots],
        'slots': {
            slot.slot_type: {
                'slot_version': slot.slot_version, 'kdf_salt': slot.kdf_salt,
                'locked_until': slot.locked_until, 'frozen': slot.frozen,
                **({'attempts_remaining': max(0, 10 - slot.failed_attempts)} if slot.slot_type == PIN else {}),
            } for slot in slots
        },
    }
    if vault:
        root = vault_ops.root_envelope(request.user.pk)
        result.update(vault_version=vault.vault_version, vmk_epoch=vault.vmk_epoch,
                      root_version=root.root_version, root_wrap_version=root.root_wrap_version,
                      pin_slot_version=vault.pin_slot_version,
                      compat_rollback=compat_rollback(vault.user_id, vault.account_mode))
        if request.GET.get('rotation') == '1':
            cross_keys = UserCrossSigningKey.objects.filter(user=request.user)
            result['next_versions'] = {
                kind.lower(): vault_ops.next_version(cross_keys.filter(kind=kind))
                for kind in (MSK, SSK, USK)
            }
            result['next_versions']['compat'] = vault_ops.next_version(UserPublicKey.objects.filter(user=request.user))
            result['next_versions']['backup'] = vault_ops.next_version(
                UserBackupKey.objects.filter(user=request.user), 'backup_epoch',
            )
    return JsonResponse(result)


def compat_rollback(user_id, mode):
    return mode == UserKeyVault.Mode.COMPAT and AdminOperationLog.objects.filter(
        action=AdminOperationLog.Action.ROLLBACK_V3, target_type='user', target_id=user_id,
    ).exists()


def _public_cross_key(key):
    return {
        'key_version': key.key_version, 'root_version': key.root_version, 'public_spki': key.public_spki,
        'fingerprint': crypto.sha256(crypto.decode64(key.public_spki)).hex().upper(),
        'master_signature': key.master_signature, 'is_active': key.is_active,
        'superseded_at': key.superseded_at, **vault_ops.message_boundaries(key),
    }


def _allowed_directory_user_ids(viewer_id, requested_ids):
    candidate_ids = {uid for uid in requested_ids if uid != viewer_id}
    allowed = {viewer_id} if viewer_id in requested_ids else set()
    if not candidate_ids:
        return allowed
    blocked_pairs = BlockedUser.objects.filter(
        Q(blocker_id=viewer_id, blocked_id__in=candidate_ids)
        | Q(blocked_id=viewer_id, blocker_id__in=candidate_ids)
    ).values_list('blocker_id', 'blocked_id')
    excluded = {uid for pair in blocked_pairs for uid in pair if uid != viewer_id}
    candidate_ids -= excluded
    if not candidate_ids:
        return allowed
    contact_pairs = Contact.objects.filter(
        Q(user_id=viewer_id, contact_id__in=candidate_ids)
        | Q(contact_id=viewer_id, user_id__in=candidate_ids)
    ).values_list('user_id', 'contact_id')
    allowed.update(uid for pair in contact_pairs for uid in pair if uid != viewer_id)
    remaining = candidate_ids - allowed
    if remaining:
        viewer_conversations = ConversationMember.objects.filter(
            user_id=viewer_id,
            status=ConversationMember.Status.ACTIVE,
            conversation__status=Conversation.Status.ACTIVE,
        ).values('conversation_id')
        shared_peers = ConversationMember.objects.filter(
            conversation_id__in=viewer_conversations,
            user_id__in=remaining,
            status=ConversationMember.Status.ACTIVE,
        ).values_list('user_id', flat=True)
        allowed.update(shared_peers)
    return allowed


def _device_directories(ordered_user_ids):
    if not ordered_user_ids:
        return []
    modes = dict(
        UserKeyVault.objects.filter(user_id__in=ordered_user_ids).values_list('user_id', 'account_mode')
    )
    compat_ids = [uid for uid in ordered_user_ids if modes.get(uid, LEGACY) == UserKeyVault.Mode.COMPAT]
    rolled_back = (
        set(
            AdminOperationLog.objects.filter(
                action=AdminOperationLog.Action.ROLLBACK_V3,
                target_type='user',
                target_id__in=compat_ids,
            ).values_list('target_id', flat=True)
        )
        if compat_ids
        else set()
    )
    keys_by_user = {uid: [] for uid in ordered_user_ids}
    masters_by_user = {uid: {} for uid in ordered_user_ids}
    for key in UserCrossSigningKey.objects.filter(
        user_id__in=ordered_user_ids, kind__in=[MSK, SSK],
    ).order_by('key_version'):
        keys_by_user[key.user_id].append(key)
        if key.kind == MSK:
            masters_by_user[key.user_id][key.root_version] = key

    devices_by_user = {uid: [] for uid in ordered_user_ids}
    device_user_map = {}
    for device in UserDevice.objects.filter(user_id__in=ordered_user_ids).order_by('device_id'):
        devices_by_user[device.user_id].append(device)
        device_user_map[device.pk] = device.user_id

    certificates = {}
    if device_user_map:
        for cert in UserDeviceCertificate.objects.filter(
            device__user_id__in=ordered_user_ids,
        ).select_related('ssk').order_by('ssk__key_version'):
            owner_id = device_user_map.get(cert.device_id)
            master = masters_by_user.get(owner_id, {}).get(cert.ssk.root_version)
            if master is not None:
                certificates.setdefault(cert.device_id, []).append(vault_ops.public_certificate(cert, master))

    backups_by_user = {uid: [] for uid in ordered_user_ids}
    for row in UserBackupKey.objects.filter(user_id__in=ordered_user_ids).order_by('backup_epoch').values(
        'user_id', 'backup_epoch', 'public_spki', 'ssk_signature', 'is_active', ssk_version=F('ssk__key_version'),
    ):
        uid = row.pop('user_id')
        backups_by_user[uid].append(row)

    results = []
    for user_id in ordered_user_ids:
        mode = modes.get(user_id, LEGACY)
        masters = masters_by_user[user_id]
        keys = keys_by_user[user_id]
        results.append({
            'user_id': user_id,
            'account_mode': mode,
            'compat_rollback': user_id in rolled_back,
            'master_keys': [_public_cross_key(key) for key in masters.values()],
            'self_signing_keys': [_public_cross_key(key) for key in keys if key.kind == SSK],
            'devices': [
                {
                    'device_id': device.device_id,
                    'device_enc_public_spki': device.device_enc_public_spki,
                    'device_sign_public_spki': device.device_sign_public_spki,
                    'is_revoked': device.is_revoked,
                    'revoked_at': device.revoked_at,
                    **vault_ops.message_boundaries(device),
                    'certificates': certificates.get(device.pk, []),
                }
                for device in devices_by_user[user_id]
            ],
            'backup_keys': backups_by_user[user_id],
        })
    return results


@never_cache
@login_required
@require_http_methods(['GET', 'POST'])
def lookup_devices(request):
    """Public key directory, with one consistent view of each account's generations."""
    try:
        if request.method == 'GET':
            user_ids = [int(request.GET.get('user_id', request.user.pk))]
        else:
            body = json.loads(request.body)
            require(isinstance(body, dict))
            user_ids = body['user_ids']
        require(isinstance(user_ids, list) and 0 < len(user_ids) <= 100)
        require(all(type(user_id) is int and 0 < user_id < 2**63 for user_id in user_ids))
    except (PayloadError, TypeError, ValueError, KeyError):
        return error_response('invalid_payload')

    context = request_session(request)
    access = session_access(request.user.pk, context.key)
    code = access_error(access, context.v3)
    if code == 'device_revoked':
        return error_response('device_revoked', caller_session_revoked=True)
    if code:
        return error_response(code)

    unique_ids = list(dict.fromkeys(user_ids))
    allowed_ids = _allowed_directory_user_ids(request.user.pk, unique_ids)
    active_ids = set(
        get_user_model().objects.filter(pk__in=allowed_ids, is_active=True).values_list('pk', flat=True)
    )
    ordered_visible_ids = [uid for uid in unique_ids if uid in active_ids]
    before_versions = dict(
        UserKeyVault.objects.filter(user_id__in=ordered_visible_ids).values_list('user_id', 'vault_version')
    )
    directories = _device_directories(ordered_visible_ids)
    after_versions = dict(
        UserKeyVault.objects.filter(user_id__in=ordered_visible_ids).values_list('user_id', 'vault_version')
    )
    if after_versions != before_versions:
        directories = _device_directories(ordered_visible_ids)
    return JsonResponse({'users': directories})


def install_root(request, data, vault=None, *, force_new=False):
    user_id = request.user.pk
    previous = vault_ops.root_envelope(user_id) if vault else None
    root_version = previous.root_version + 1 if previous else 1
    wrap_version = previous.root_wrap_version + 1 if previous else 1
    vmk_epoch = vault.vmk_epoch + 1 if vault else 1
    vault_version = vault.vault_version + 1 if vault else 1
    envelope = data['root_envelope']
    proposed = data['vault']
    require(integer(envelope['root_version']) == root_version
            and integer(envelope['root_wrap_version']) == wrap_version
            and integer(proposed['vmk_epoch']) == vmk_epoch
            and integer(proposed['vault_version']) == vault_version)
    master = vault_ops.create_cross_key(user_id, MSK, root_version, data['msk'], force_new=True)
    ssk = vault_ops.create_cross_key(user_id, SSK, root_version, data['ssk'], master, force_new=True)
    vault_ops.create_cross_key(user_id, USK, root_version, data['usk'], master, force_new=True)
    backup = vault_ops.rotate_backup(user_id, ssk, data['backup_key'])
    device = vault_ops.create_device(user_id, data['device'], ssk)
    compat = vault_ops.identity_from_payload(data['compat_key'])
    identity = vault_ops.activate_identity(user_id, compat, force_new=force_new)
    require(len({master.public_spki, ssk.public_spki, data['usk']['public_spki'], backup.public_spki,
                 device.device_enc_public_spki, device.device_sign_public_spki, identity.identity_public_key}) == 7)
    UserRootKeyEnvelope.objects.update_or_create(user_id=user_id, defaults={
        'root_version': root_version, 'root_wrap_version': wrap_version,
        'ciphertext': secret_blob(envelope['ciphertext']),
    })
    slots = data['slots']
    require(isinstance(slots, dict) and RECOVERY in slots and set(slots) <= {PIN, RECOVERY})
    pin_version = vault.pin_slot_version if vault else 0
    recovery_version = UserKeyVaultSlot.objects.filter(user_id=user_id, slot_type=RECOVERY).values_list(
        'slot_version', flat=True,
    ).first() or 0
    if PIN in slots:
        pin_version += 1
    vault, _ = UserKeyVault.objects.update_or_create(user_id=user_id, defaults={
        'account_mode': vault.account_mode if vault else UserKeyVault.Mode.COMPAT,
        'vault_version': vault_version, 'vmk_epoch': vmk_epoch, 'pin_slot_version': pin_version,
        'ciphertext': secret_blob(proposed['ciphertext']), 'unlock_grants': {},
        **vault_ops.compat_sync_fields(user_id, proposed),
    })
    if PIN in slots:
        vault_ops.set_slot(user_id, PIN, pin_version, slots[PIN])
    else:
        UserKeyVaultSlot.objects.filter(user_id=user_id, slot_type=PIN).delete()
    vault_ops.set_slot(user_id, RECOVERY, recovery_version + 1, slots[RECOVERY])
    if force_new:
        request.session.pop('_session_index_map', None)
        request.session.cycle_key()
    vault_ops.bind(request, device, True)
    vault_updated(user_id, vault)
    return JsonResponse({
        'device': vault_ops.public_device(device), 'vault_version': vault.vault_version,
        'current_vmk_epoch': vault.vmk_epoch, 'root_version': root_version,
        'compat_key_version': identity.key_version,
    }, status=201)


@endpoint('POST')
def initialize(request, data, vault, access):
    require(vault is None, 'vault_already_initialized')
    return install_root(request, data)


@endpoint('POST')
def unlock(request, data, vault, access):
    limited = rate_limit(request, 'e2ee_vault_unlock', limit=30, seconds=60)
    if limited:
        return limited
    enrolled(vault)
    include_root = data.get('include_root', False)
    require(type(include_root) is bool)
    slot = vault_ops.get_slot(request.user.pk, data['slot_type'])
    if code := vault_ops.check_slot_credential(slot, data['auth_verifier']):
        return error_response(code)
    wrapped = crypto.unseal_slot(slot)
    result = {'wrapped_vmk': wrapped['wrapped_vmk'], 'vault': vault_ops.vault_data(vault)}
    pending_names = {'pending_device_id', 'pending_device_enc_spki', 'pending_device_sign_spki'}
    if pending_names.intersection(data):
        pending = pending_keys(data)
        if access.device_session:
            require(pending == device_keys(access.device_session.device), 'invalid_vault_proof')
        result['unlock_token'] = vault_ops.issue_grant(request, vault, pending, slot=slot)
    else:
        require(include_root)
    if include_root:
        root = vault_ops.root_envelope(request.user.pk)
        result['wrapped_root_wrap_key'] = wrapped['wrapped_root_wrap_key']
        result['root_envelope'] = {
            'root_version': root.root_version, 'root_wrap_version': root.root_wrap_version,
            'ciphertext': root.ciphertext,
        }
    return JsonResponse(result)


@endpoint('POST')
def challenge(request, data, vault, access):
    allowed = {'attach-session', 'slot-update'}
    purpose = data['purpose']
    require(purpose in allowed)
    limited = rate_limit(request, 'e2ee_vault_challenge', limit=30, seconds=60)
    if limited:
        return limited
    nonce = secrets.token_urlsafe(32)
    key = vault_ops.challenge_key(request.user.pk, request.session.session_key, purpose, nonce)
    cache.set(key, True, timeout=vault_ops.GRANT_TTL)
    return JsonResponse({'challenge_nonce': nonce})


@endpoint('GET', 'POST')
def devices(request, data, vault, access):
    enrolled(vault)
    if request.method == 'GET':
        active_device(request, access)
        queryset = UserDevice.objects.filter(user=request.user).order_by('created_at')
        current = access.device_session.device_id
        live_sessions = Session.objects.filter(expire_date__gt=timezone.now()).values('session_key')
        active_devices = set(queryset.filter(
            sessions__session_key__in=live_sessions, sessions__is_vmk_unlocked=True, is_revoked=False,
        ).values_list('pk', flat=True))
        return JsonResponse({'devices': [
            {**vault_ops.public_device(device), 'device_name': device.device_name,
             'is_current': device.pk == current, 'is_active': device.pk in active_devices}
            for device in queryset
        ]})
    fields = [opaque_id(data['device_id']), data['device_enc_public_spki'], data['device_sign_public_spki']]
    token = data['unlock_token']
    digest, pairing = vault_ops.checked_grant(request, vault, token, fields)
    require(access.device_session is None, 'invalid_vault_proof')
    signed(fields[2], ['ichat-register-device-v1', request.user.pk, *fields, digest], data['device_signature'])
    ssk = vault_ops.active_key(request.user.pk, SSK)
    require(integer(data['ssk_version']) == ssk.key_version, 'unlock_token_invalidated')
    if pairing:
        require(hmac.compare_digest(data['ssk_signature'], pairing.delivery['ssk_signature']), 'invalid_vault_proof')
    device = vault_ops.create_device(request.user.pk, data, ssk)
    vault_ops.consume_grant(vault, digest, pairing)
    vault_ops.bind(request, device, True)
    vault_ops.broadcast(request.user.pk, 'device.updated', {'device_id': device.device_id})
    return JsonResponse({'device': vault_ops.public_device(device)}, status=201)


@endpoint('POST')
def attach(request, data, vault, access, device_id):
    enrolled(vault)
    device = session_device(request.user.pk, device_id)
    nonce = data['challenge_nonce']
    signed(device.device_sign_public_spki, ['ichat-attach-session-v1', request.user.pk, device_id, nonce],
           data['device_signature'])
    vault_ops.consume_challenge(request.user.pk, request.session.session_key, 'attach-session', nonce)
    # A persistent client that lost its sealed VMK or cannot catch up needs
    # the same confirm-unlock path as a device returning from normal logout.
    local_unlock = data.get('require_vmk_unlock', False)
    require(type(local_unlock) is bool)
    locked = device.vmk_storage_mode != vault_ops.PERSISTENT or device.requires_fresh_unlock or local_unlock
    vault_ops.bind(request, device, not locked)
    return JsonResponse({'device': vault_ops.public_device(device), 'vault_version': vault.vault_version,
                         'current_vmk_epoch': vault.vmk_epoch, 'requires_vmk_unlock': locked})


@endpoint('POST')
def confirm_unlock(request, data, vault, access, device_id):
    enrolled(vault)
    device = session_device(request.user.pk, device_id)
    binding = access.device_session
    require(binding and binding.device_id == device.pk and not binding.is_vmk_unlocked, 'invalid_vault_proof')
    digest, pairing = vault_ops.checked_grant(request, vault, data['unlock_token'], device_keys(device))
    vault_ops.consume_grant(vault, digest, pairing)
    request.session.pop('sync_login', None)
    binding.is_vmk_unlocked = True
    binding.save(update_fields=['is_vmk_unlocked'])
    if device.vmk_storage_mode == vault_ops.PERSISTENT and device.requires_fresh_unlock:
        device.requires_fresh_unlock = False
        device.save(update_fields=['requires_fresh_unlock'])
    return JsonResponse({'device': vault_ops.public_device(device), 'current_vmk_epoch': vault.vmk_epoch})


@endpoint('GET', 'POST', 'PUT')
def read_vault(request, data, vault, access):
    enrolled(vault)
    device = active_device(request, access)
    if request.method in ('POST', 'PUT'):
        check_vault_version(vault, data)
        update_vault(vault, data['vault'])
        vault_updated(request.user.pk, vault)
        return JsonResponse({'vault_version': vault.vault_version})
    result = {
        'vault': vault_ops.vault_data(vault),
        'session_scope': vault_ops.revocation_scope(request.user.pk, request.session.session_key, device.device_id),
    }
    local_epoch = request.GET.get('local_vmk_epoch')
    if local_epoch is not None:
        require(local_epoch.isascii() and local_epoch.isdecimal() and len(local_epoch) <= 16)
    continuous = local_epoch is not None and 0 < int(local_epoch) == vault.vmk_epoch - 1
    if continuous and device.vmk_storage_mode == vault_ops.PERSISTENT and not device.requires_fresh_unlock:
        wrap = device.vmk_wraps.select_related('sender_certificate__device', 'sender_certificate__ssk').filter(
            vmk_epoch=vault.vmk_epoch, expires_at__gt=timezone.now(),
        ).first()
        if wrap:
            certificate = wrap.sender_certificate
            result['vmk_wrap'] = {
                'wrapped_vmk': wrap.wrapped_vmk, 'vmk_epoch': wrap.vmk_epoch,
                'previous_vmk_epoch': wrap.vmk_epoch - 1, 'expires_at': wrap.expires_at,
                'sender_device': vault_ops.public_device(certificate.device),
                'sender_certificate': vault_ops.public_certificate(certificate),
            }
    return JsonResponse(result)


@endpoint('POST')
def ack_vmk_epoch(request, data, vault, access):
    enrolled(vault)
    device = active_device(request, access)
    epoch, version = integer(data['vmk_epoch']), integer(data['vault_version'])
    require(device.vmk_storage_mode == vault_ops.PERSISTENT and not device.requires_fresh_unlock
            and epoch == vault.vmk_epoch and version == vault.vault_version, 'vmk_wrap_not_found')
    signed(device.device_sign_public_spki, ['ichat-vmk-ack-v1', request.user.pk, device.device_id, epoch, version],
           data['device_signature'])
    deleted, _ = device.vmk_wraps.filter(vmk_epoch=epoch, expires_at__gt=timezone.now()).delete()
    require(deleted, 'vmk_wrap_not_found')
    return JsonResponse({'acknowledged': True})


def check_vault_version(vault, data):
    require(integer(data['expected_vault_version']) == vault.vault_version, 'vault_version_conflict')


def update_vault(vault, data, *, bump_epoch=False, require_compat_sync=False):
    require(integer(data['vault_version']) == vault.vault_version + 1)
    require(integer(data['vmk_epoch']) == vault.vmk_epoch + int(bump_epoch))
    vault.ciphertext = secret_blob(data['ciphertext'])
    vault.vault_version += 1
    if bump_epoch:
        vault.vmk_epoch += 1
        vault.unlock_grants = {}
    sync = vault_ops.compat_sync_fields(vault.user_id, data, required=require_compat_sync)
    for field, value in sync.items():
        setattr(vault, field, value)
    vault.save(update_fields=['ciphertext', 'vault_version', 'vmk_epoch', 'unlock_grants', *sync])


@endpoint('POST')
def rotate_compat_key(request, data, vault, access):
    enrolled(vault)
    active_device(request, access)
    check_vault_version(vault, data)
    identity = vault_ops.activate_identity(request.user.pk, vault_ops.identity_from_payload(data['compat_key']),
                                           force_new=True)
    update_vault(vault, data['vault'], require_compat_sync=True)
    vault_updated(request.user.pk, vault)
    from .views import _serialize_key
    return JsonResponse({'key': _serialize_key(identity), 'vault_version': vault.vault_version})


def slot_authorization(request, master, slot_type, action, current_version, new_version, proof,
                       wrapped_payload, submitted_verifier):
    require(integer(new_version) == current_version + 1)
    nonce = proof['challenge_nonce']
    signature_payload = [
        'ichat-slot-update-v1', request.user.pk, master.key_version, slot_type, action,
        current_version, new_version, crypto.sha256(crypto.decode64(submitted_verifier, 32)).hex(),
        crypto.sha256(crypto.canonical_json(wrapped_payload)).hex(), nonce,
    ]
    signed(master.public_spki, signature_payload, proof['msk_signature'])
    vault_ops.consume_challenge(request.user.pk, request.session.session_key, 'slot-update', nonce)


@endpoint('POST')
def update_slot(request, data, vault, access):
    enrolled(vault)
    device = active_device(request, access)
    user_id = request.user.pk
    check_vault_version(vault, data)
    slot_type, action = data['slot_type'], data['action']
    require(slot_type in (PIN, RECOVERY) and action in ('add', 'update', 'disable'))
    current = UserKeyVaultSlot.objects.select_for_update().filter(user_id=user_id, slot_type=slot_type).first()
    require((current is None) == (action == 'add'))
    require(slot_type == PIN or action == 'update')
    current_version = current.slot_version if current else vault.pin_slot_version
    new_version = integer(data['new_slot_version'])
    require(type(data['current_slot_version']) is int and data['current_slot_version'] == current_version)
    proof = data['proof']
    authorizing_slot = vault_ops.get_slot(user_id, proof['auth_slot_type'])
    if code := vault_ops.check_slot_credential(authorizing_slot, proof['auth_verifier']):
        return error_response(code)
    master = vault_ops.active_key(user_id, MSK)
    payload = data['wrapped_payload']
    verifier = payload['recovery_key']['auth_verifier'] if action == 'disable' else payload['auth_verifier']
    slot_authorization(request, master, slot_type, action, current_version, new_version, proof, payload, verifier)

    if action == 'disable':
        require(authorizing_slot.slot_type == RECOVERY, 'invalid_vault_proof')
        root = vault_ops.root_envelope(user_id)
        root_data = payload['root_envelope']
        require(integer(root_data['root_version']) == root.root_version
                and integer(root_data['root_wrap_version']) == root.root_wrap_version + 1)
        root.root_wrap_version += 1
        root.ciphertext = secret_blob(root_data['ciphertext'])
        root.save(update_fields=['root_wrap_version', 'ciphertext'])
        vault_ops.set_slot(user_id, RECOVERY, authorizing_slot.slot_version + 1, payload['recovery_key'])
        ssk = vault_ops.active_key(user_id, SSK)
        vault_ops.rotate_backup(user_id, ssk, payload['backup_key'])
        update_vault(vault, payload['vault'], bump_epoch=True)
        vault_ops.install_wraps(user_id, device, ssk, vault.vmk_epoch, payload['vmk_wraps'])
        current.delete()
    else:
        vault_ops.set_slot(user_id, slot_type, new_version, payload)
        vault.unlock_grants = {
            digest: grant for digest, grant in vault.unlock_grants.items() if grant.get('slot_type') != slot_type
        }
    if slot_type == PIN:
        vault.pin_slot_version = new_version
    vault.save(update_fields=['pin_slot_version', 'unlock_grants'])
    vault_updated(user_id, vault)
    return JsonResponse({'slot_type': slot_type, 'slot_version': new_version, 'vault_version': vault.vault_version,
                         'vmk_epoch': vault.vmk_epoch})


def tier_two_credentials(user_id, proposals):
    slots = {slot.slot_type: slot for slot in UserKeyVaultSlot.objects.select_for_update().filter(user_id=user_id)}
    require(isinstance(proposals, dict) and set(proposals) == set(slots))
    credentials = {}
    # One request can prove the same slot more than once. Preserve a PIN
    # failure across the whole request, even if an earlier proof was valid.
    for slot_type, proposal in proposals.items():
        proof = proposal['proof']
        require(proof['auth_slot_type'] in slots, 'slot_unavailable')
        credential = slots[proof['auth_slot_type']]
        if code := vault_ops.check_slot_credential(credential, proof['auth_verifier'], reset_on_success=False):
            return None, code
        credentials[slot_type] = credential
    return (slots, credentials), None


def tier_two(request, data, vault, sender, target, boundary, checked):
    user_id = request.user.pk
    root = vault_ops.root_envelope(user_id)
    master = vault_ops.active_key(user_id, MSK)
    slots, credentials = checked
    proposals = data['slots']
    require(any(slot_type == credential.slot_type for slot_type, credential in credentials.items()),
            'invalid_vault_proof')
    wrapped_payload = {
        'slots': {slot_type: proposal['wrapped_payload'] for slot_type, proposal in proposals.items()},
        **{field: data[field] for field in ('vault', 'ssk', 'usk', 'backup_key', 'compat_key', 'certificates', 'vmk_wraps')},
        'revoke_device_id': target.device_id,
    }
    for slot_type, slot in slots.items():
        proposal = proposals[slot_type]
        wrapped = proposal['wrapped_payload']
        action = 'update' if credentials[slot_type].slot_type == slot_type else 'replace'
        require(proposal['action'] == action, 'invalid_vault_proof')
        slot_authorization(request, master, slot_type, action, slot.slot_version,
                           wrapped['slot_version'], proposal['proof'], wrapped_payload, wrapped['auth_verifier'])
        vault_ops.set_slot(user_id, slot_type, slot.slot_version + 1, wrapped)
        if slot_type == PIN:
            vault.pin_slot_version = slot.slot_version + 1
    vault.save(update_fields=['pin_slot_version'])
    vault_ops.supersede_keys(user_id, (SSK, USK), boundary)
    ssk = vault_ops.create_cross_key(user_id, SSK, root.root_version, data['ssk'], master, force_new=True)
    vault_ops.create_cross_key(user_id, USK, root.root_version, data['usk'], master, force_new=True)
    active_devices = UserDevice.objects.filter(user_id=user_id, is_revoked=False).exclude(pk=target.pk)
    certificates = data['certificates']
    require(isinstance(certificates, dict) and set(certificates) == set(active_devices.values_list('device_id', flat=True)),
            'device_list_changed')
    for device in active_devices:
        vault_ops.build_certificate(device, ssk, certificates[device.device_id])
    vault_ops.rotate_backup(user_id, ssk, data['backup_key'])
    vault_ops.activate_identity(user_id, vault_ops.identity_from_payload(data['compat_key']), force_new=True)
    update_vault(vault, data['vault'], bump_epoch=True)
    vault_ops.install_wraps(user_id, sender, ssk, vault.vmk_epoch, data['vmk_wraps'])


def tier_three(request, data, vault):
    limited = rate_limit(request, 'e2ee_vault_reset', limit=5, seconds=300)
    if limited:
        return limited
    password = data['password']
    user = request.user
    require(isinstance(password, str) and check_password(password, user.password), 'invalid_password')
    if vault and 'expected_vault_version' in data:
        check_vault_version(vault, data)
    user_id = user.pk
    old_key = request.session.session_key
    others = vault_ops.account_sessions(user_id, old_key)
    boundary = vault_ops.boundaries(user_id)
    revoked = vault_ops.revoke_devices(UserDevice.objects.filter(user_id=user_id), user_id, boundary)
    Session.objects.filter(session_key__in=others).delete()
    DevicePairingSession.objects.filter(user_id=user_id).exclude(status__in=vault_ops.TERMINAL_PAIR_STATES).update(
        status=vault_ops.PAIR.CANCELLED, delivery={},
    )
    UserDeviceVmkWrap.objects.filter(device__user_id=user_id).delete()
    vault_ops.supersede_keys(user_id, (MSK, SSK, USK), boundary)
    response = install_root(request, data, vault, force_new=True)
    vault_ops.broadcast_revocation(
        user_id, {**dict.fromkeys([old_key, *others]), **revoked}, devices_revoked=True,
    )
    return response


@endpoint('POST')
def reset(request, data, vault, access):
    tier = data['tier']
    if tier == 'compromised_root':
        return tier_three(request, data, vault)
    require(tier in ('standard', 'compromised_device'))
    enrolled(vault)
    sender = active_device(request, access)
    check_vault_version(vault, data)
    user_id = request.user.pk
    target = session_device(user_id, data['device_id'])
    require(tier != 'compromised_device' or target.pk != sender.pk)
    if tier == 'compromised_device':
        checked, code = tier_two_credentials(user_id, data['slots'])
        if code:
            # No business state has changed. Returning commits the attempt
            # counter while the endpoint still owns the User lock.
            return error_response(code)
    boundary = vault_ops.boundaries(user_id)
    revoked_sessions = vault_ops.revoke_devices(UserDevice.objects.filter(pk=target.pk), user_id, boundary)
    vault_ops.purge_pending(user_id, vault, revoked_sessions)
    if tier == 'standard':
        vault_ops.rotate_backup(user_id, vault_ops.active_key(user_id, SSK), data['backup_key'])
        update_vault(vault, data['vault'])
    else:
        tier_two(request, data, vault, sender, target, boundary, checked)
    if revoked_sessions:
        vault_ops.broadcast_revocation(user_id, revoked_sessions, devices_revoked=True)
    vault_updated(user_id, vault)
    return JsonResponse({'vault_version': vault.vault_version, 'vmk_epoch': vault.vmk_epoch})


def pairing_update(pairing):
    session_keys = [key for key in (pairing.initiator_session_key, pairing.approver_session_key) if key]
    vault_ops.broadcast(pairing.user_id, 'pairing.updated', {
        'session_id': pairing.pk, 'status': pairing.status,
    }, session_keys=session_keys)


def p256_point(value):
    from cryptography.hazmat.primitives.asymmetric import ec
    encoded = crypto.decode64(value, 65)
    require(encoded[0] == 4)
    ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), encoded)
    return value


def can_receive_sync(request, access):
    stamp = request.session.get('sync_login')
    return bool(settings.E2EE_ONLINE_SYNC and access.binding != ACTIVE and stamp
                and stamp[2:] == ['qr'] and stamp[0] == request.user.pk and 0 <= timezone.now().timestamp() - stamp[1] < 600)


@endpoint('GET')
def online(request, data, vault, access):
    enrolled(vault)
    device = active_device(request, access)
    manual = request.GET.get('manual') == '1'
    require(manual or settings.E2EE_ONLINE_SYNC, 'pairing_not_found')
    offers = DevicePairingSession.objects.filter(
        user=request.user, status=vault_ops.PAIR.STARTED,
        expires_at__gt=timezone.now(), vmk_epoch=vault.vmk_epoch,
    ).exclude(initiator_session_key=request.session.session_key).order_by('expires_at')
    if manual:
        offers = offers.filter(exchange__binding_v1=True).order_by('-expires_at')
    else:
        offers = offers.filter(exchange__online=True)
    # Discovery is a hint only. Accept and delivery independently recheck both sessions.
    return JsonResponse({
        'offers': [p.pk for p in offers[:16] if p.exchange['device'][0] != device.device_id],
        'vault_version': vault.vault_version,
    })


@endpoint('POST')
def pairing_start(request, data, vault, access):
    enrolled(vault)
    limited = rate_limit(request, 'e2ee_pairing_start', limit=15, seconds=60)
    if limited:
        return limited
    pending = pending_keys(data)
    if access.device_session:
        require(not access.device_session.is_vmk_unlocked and pending == device_keys(access.device_session.device),
                'pairing_device_conflict')
    else:
        require(not UserDevice.objects.filter(user=request.user, device_id=pending[0]).exists(),
                'device_already_registered')
    automatic = data.get('online', False)
    short_code = data.get('short_code', False)
    require(type(automatic) is bool and type(short_code) is bool and not (automatic and short_code))
    if short_code:
        require(data.get('binding_v1') is True, 'pairing_state_conflict')
    if automatic:
        require(can_receive_sync(request, access) and request_session(request).v3, 'invalid_vault_proof')
        previous = DevicePairingSession.objects.filter(
            user=request.user, initiator_session_key=request.session.session_key, exchange__online=True,
        )
        # A retry can replace an abandoned exchange, never change its target keys.
        require(all(p.exchange['device'] == pending for p in previous), 'invalid_vault_proof')
        previous.exclude(status__in=vault_ops.TERMINAL_PAIR_STATES).update(
            status=vault_ops.PAIR.CANCELLED, delivery={},
        )
    pk_new = p256_point(data['pk_new_b64'])
    pairing = DevicePairingSession.objects.create(
        session_id=secrets.token_urlsafe(24), user=request.user, initiator_session_key=request.session.session_key,
        root_version=vault_ops.root_envelope(request.user.pk).root_version, vmk_epoch=vault.vmk_epoch,
        exchange={'device': pending, 'pk_new_b64': pk_new},
        expires_at=timezone.now() + timedelta(seconds=vault_ops.GRANT_TTL),
    )
    if short_code:
        pairing.exchange['binding_v1'] = True
        pairing.exchange['short_code'] = True
        DevicePairingSession.objects.filter(
            user=request.user, initiator_session_key=request.session.session_key,
            status=vault_ops.PAIR.STARTED, exchange__short_code=True,
        ).exclude(pk=pairing.pk).update(status=vault_ops.PAIR.CANCELLED)
    if automatic:
        pairing.exchange['online'] = True
        recipients = UserDeviceSession.objects.filter(
            device__user=request.user, device__is_revoked=False, is_vmk_unlocked=True,
        ).values_list('session_key', flat=True)
        vault_ops.broadcast(request.user.pk, 'pairing.updated', {'online': True}, session_keys=recipients)
    pairing.exchange['start_payload'] = crypto.sas_start_payload(pairing.pk, request.user.pk, *pending, pk_new)
    pairing.save(update_fields=['exchange'])
    pairing_update(pairing)
    return JsonResponse({'session_id': pairing.pk, 'start_payload': pairing.exchange['start_payload']}, status=201)


def pairing_party(request, pairing):
    key = request.session.session_key
    if key == pairing.initiator_session_key:
        return 'new'
    if key == pairing.approver_session_key:
        return 'old'
    return None


def pairing_live(vault, pairing):
    require(pairing.root_version == vault_ops.root_envelope(pairing.user_id).root_version
            and pairing.vmk_epoch == vault.vmk_epoch, 'unlock_token_invalidated')
    if pairing.approver_device:
        require(not pairing.approver_device.is_revoked, 'unlock_token_invalidated')
        require(session_access(pairing.user_id, pairing.approver_session_key).binding == ACTIVE,
                'unlock_token_invalidated')
    require(session_access(pairing.user_id, pairing.initiator_session_key).binding != REVOKED,
            'unlock_token_invalidated')


def pairing_accept(request, data, access, pairing):
    require(pairing.status == vault_ops.PAIR.STARTED, 'pairing_state_conflict')
    approver = active_device(request, access)
    require(approver.device_id != pairing.exchange['device'][0]
            and request.session.session_key != pairing.initiator_session_key, 'invalid_vault_proof')
    crypto.decode64(data['commitment'], 32)
    pairing.approver_device = approver
    pairing.approver_session_key = request.session.session_key
    pairing.exchange['commitment'] = data['commitment']
    pairing.status = vault_ops.PAIR.ACCEPTED


def pairing_key(data, pairing, party):
    require(party == 'old', 'pairing_not_found')
    require(pairing.status == vault_ops.PAIR.ACCEPTED, 'pairing_state_conflict')
    pk_old = p256_point(data['pk_old_b64'])
    expected = crypto.sas_commitment(pk_old, pairing.exchange['start_payload'])
    require(hmac.compare_digest(expected, crypto.decode64(pairing.exchange['commitment'], 32)), 'invalid_vault_proof')
    pairing.exchange['pk_old_b64'] = pk_old
    pairing.status = vault_ops.PAIR.KEYED


def pairing_mac(data, pairing, party):
    require(pairing.status in (vault_ops.PAIR.KEYED, vault_ops.PAIR.MAC, vault_ops.PAIR.COMPLETE),
            'pairing_state_conflict')
    peer = 'old' if party == 'new' else 'new'
    state = pairing.exchange
    require('mac' in data or 'verified_peer_mac' in data)
    if 'mac' in data:
        require(pairing.status != vault_ops.PAIR.COMPLETE, 'pairing_state_conflict')
        mac = data['mac']
        crypto.decode64(mac, 32)
        require(state.get(f'mac_{party}', mac) == mac, 'pairing_state_conflict')
        state[f'mac_{party}'] = mac
    if 'verified_peer_mac' in data:
        confirmed = crypto.decode64(data['verified_peer_mac'], 32)
        require(f'mac_{peer}' in state and hmac.compare_digest(
            confirmed, crypto.decode64(state[f'mac_{peer}'], 32),
        ), 'invalid_vault_proof')
        state[f'verified_{party}'] = True
    if pairing.status == vault_ops.PAIR.KEYED and {'mac_new', 'mac_old'} <= state.keys():
        pairing.status = vault_ops.PAIR.MAC


def pairing_complete(data, pairing, party):
    require(party == 'old', 'pairing_not_found')
    require(pairing.status == vault_ops.PAIR.MAC and pairing.exchange.get('verified_new')
            and pairing.exchange.get('verified_old'), 'pairing_state_conflict')
    ssk = vault_ops.active_key(pairing.user_id, SSK)
    require(integer(data['ssk_version']) == ssk.key_version, 'unlock_token_invalidated')
    signed(ssk.public_spki, ['ichat-cs-device-v1', pairing.user_id, ssk.key_version, *pairing.exchange['device']],
           data['ssk_signature'])
    crypto.decode64(data['nonce'], 12)
    pairing.delivery = {
        'nonce': data['nonce'], 'ciphertext': secret_blob(data['ciphertext'], minimum=16),
        'ssk_version': ssk.key_version, 'ssk_signature': data['ssk_signature'],
    }
    pairing.status = vault_ops.PAIR.COMPLETE
    pairing.expires_at = timezone.now() + timedelta(seconds=vault_ops.PAIR_DELIVERY_TTL)


@endpoint('GET', 'POST')
def pairing_action(request, data, vault, access, session_id, action):
    enrolled(vault)
    require(action in ('accept', 'key', 'mac', 'complete', 'secret', 'cancel', 'status'), 'pairing_not_found')
    if request.method != ('GET' if action in ('secret', 'status') else 'POST'):
        from django.http import HttpResponseNotAllowed
        return HttpResponseNotAllowed(['GET' if action in ('secret', 'status') else 'POST'])
    pairing = DevicePairingSession.objects.filter(pk=opaque_id(session_id), user=request.user).select_related(
        'approver_device',
    ).first()
    require(pairing is not None, 'pairing_not_found')
    states = vault_ops.PAIR
    party = pairing_party(request, pairing)
    preview = action == 'status' and pairing.status == states.STARTED and access.binding == ACTIVE
    require(party or preview or action == 'accept', 'pairing_not_found')
    if action == 'accept':
        require(data.get('online', False) is pairing.exchange.get('online', False), 'pairing_state_conflict')
    if pairing.exchange.get('online') and action not in ('cancel', 'status'):
        require(settings.E2EE_ONLINE_SYNC, 'pairing_not_found')
    if pairing.status not in vault_ops.TERMINAL_PAIR_STATES and pairing.expires_at <= timezone.now():
        pairing.status = states.EXPIRED
        pairing.delivery = {}
        pairing.save(update_fields=['status', 'delivery'])
    if action == 'status':
        exchange = {key: value for key, value in pairing.exchange.items() if key != 'device'}
        return JsonResponse({
            'session_id': pairing.pk, 'status': pairing.status, 'exchange': exchange,
            'approver_device_id': pairing.approver_device.device_id if pairing.approver_device else None,
        })
    if pairing.status == states.CONSUMED:
        fail('already_consumed')
    if action == 'cancel':
        require(party is not None, 'pairing_not_found')
        pairing.status = states.CANCELLED
        pairing.delivery = {}
        vault.unlock_grants = {digest: grant for digest, grant in vault.unlock_grants.items()
                               if grant.get('pairing_id') != pairing.pk}
        vault.save(update_fields=['unlock_grants'])
    else:
        if pairing.status in (states.EXPIRED, states.CANCELLED):
            return error_response('pairing_expired' if pairing.status == states.EXPIRED else 'pairing_cancelled')
        pairing_live(vault, pairing)
        if action == 'secret':
            require(party == 'new', 'pairing_not_found')
            require(pairing.status == states.COMPLETE, 'pairing_state_conflict')
            token = vault_ops.issue_grant(request, vault, pairing.exchange['device'], pairing=pairing)
            return JsonResponse({**pairing.delivery, 'unlock_token': token, 'vmk_epoch': pairing.vmk_epoch})
        if action == 'accept':
            pairing_accept(request, data, access, pairing)
        elif action == 'key':
            pairing_key(data, pairing, party)
        elif action == 'mac':
            pairing_mac(data, pairing, party)
        elif action == 'complete':
            pairing_complete(data, pairing, party)
    pairing.save()
    pairing_update(pairing)
    return JsonResponse({'session_id': pairing.pk, 'status': pairing.status})
