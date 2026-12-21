"""Unified messaging service (P4 T32/T36).

Single transactional implementation for private and group message sends,
used by BOTH the WebSocket consumer and the HTTP fallback views so the two
entry points can never drift apart (R-03/R-04).

Key guarantees:

- Transaction order (fixes R-01/R-02): structural validation -> conversation
  lock -> identity/permission -> *idempotency replay* -> new-message checks
  (mute / membership version / recipients / file) -> insert -> counters.
- Idempotency (fixes R-01/R-02/R-04): ``(sender, client_message_id)`` replays
  return the original message without re-bumping unread/last_message or
  re-broadcasting. A replayed request whose content differs from the stored
  one raises ``idempotency_conflict`` (409) — never another conversation's
  record. Digests are recomputed from stored columns, so no schema change is
  needed and concurrent same-ID inserts are covered via IntegrityError.
- Push happens in the caller AFTER the (committed) service call returns;
  a failed push never un-saves a message (clients recover via replay/sync).
"""

import base64
import binascii
import hashlib
import json
import re
from dataclasses import dataclass

from asgiref.sync import async_to_sync
from channels.layers import get_channel_layer
from cryptography.hazmat.primitives.asymmetric import ec
from django.conf import settings
from django.contrib.auth import get_user_model
from django.db import IntegrityError, transaction
from django.db.models import Case, F, Q, When
from django.utils import timezone

from accounts import e2ee_crypto as crypto
from accounts.e2ee_access import ACTIVE, LEGACY, SessionContext
from accounts.models import (
    BlockedUser, UserBackupKey, UserCrossSigningKey, UserDevice, UserDeviceCertificate,
    UserKeyVault, UserPublicKey,
)

from ..errors import PayloadError, get_error
from ..models import (
    Conversation,
    ConversationEvent,
    ConversationMember,
    EncryptedFile,
    EncryptedFileKey,
    EncryptedMessage,
    GroupMessage,
    GroupMessageRecipient,
    MessageKeyWrap,
    V3_MESSAGE_ALGORITHM,
)


@dataclass(frozen=True)
class SendResult:
    """Outcome of a send: the persisted message and whether THIS call created it."""

    created: bool
    message: object


# ── payload validation ─────────────────

private_message_algorithm = "AES-256-GCM"
group_message_algorithm = private_message_algorithm
authenticated_message_algorithm = "HPKE-Auth-P256-HKDF-SHA256-AES256GCM"
supported_algorithms = (private_message_algorithm, authenticated_message_algorithm, V3_MESSAGE_ALGORITHM)
max_group_active_members = 50


def _validate_ephemeral_key(envelope, algorithm, *, required=False):
    if algorithm == authenticated_message_algorithm:
        require_base64(envelope, "sender_ephemeral_public_key", decoded_length=65)
    elif required or envelope.get("sender_ephemeral_public_key") is not None:
        require_base64(envelope, "sender_ephemeral_public_key", max_decoded_length=256)


def _validate_authenticated_encoding(envelope, ciphertext_field="ciphertext"):
    for field in (ciphertext_field, "nonce", "auth_tag"):
        require_base64(envelope, field, canonical=True)
    point = require_base64(envelope, "sender_ephemeral_public_key", decoded_length=65, canonical=True)
    if point[0] != 4:
        raise PayloadError("invalid_payload", "sender_ephemeral_public_key must be an uncompressed P-256 point.")
    try:
        ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), point)
    except ValueError as error:
        raise PayloadError("invalid_payload", "sender_ephemeral_public_key must be a valid P-256 point.") from error


def validate_private_message(data):
    if not isinstance(data, dict):
        raise PayloadError("invalid_payload", "消息数据格式错误")
    if data.get("algorithm") not in supported_algorithms:
        raise PayloadError("unsupported_algorithm", "不支持的私聊加密算法")
    if data["algorithm"] == V3_MESSAGE_ALGORITHM:
        return _validate_v3_message(data, group=False)

    message_type = data.get("message_type", EncryptedMessage.MessageType.TEXT)
    if message_type not in EncryptedMessage.MessageType.values:
        raise PayloadError("invalid_payload", "Invalid message type.")

    require_base64(data, "ciphertext", max_decoded_length=65536)
    require_base64(data, "nonce", decoded_length=12)
    require_base64(data, "auth_tag", decoded_length=16)
    _validate_ephemeral_key(data, data["algorithm"])
    sender_copy = data.get("sender_copy")
    if sender_copy is not None:
        if not isinstance(sender_copy, dict):
            raise PayloadError("invalid_payload", "sender_copy must be an object.")
        require_base64(sender_copy, "ciphertext", max_decoded_length=65536)
        require_base64(sender_copy, "nonce", decoded_length=12)
        require_base64(sender_copy, "auth_tag", decoded_length=16)
        _validate_ephemeral_key(sender_copy, data["algorithm"], required=True)
    elif data["algorithm"] == authenticated_message_algorithm:
        raise PayloadError("invalid_payload", "Authenticated messages require sender_copy.")
    client_message_id = data.get("client_message_id")
    if not isinstance(client_message_id, str) or not client_message_id or len(client_message_id) > 64:
        raise PayloadError("invalid_payload", "client_message_id is missing or invalid.")

    reply_to = data.get("reply_to_message_id")
    if reply_to is not None and (isinstance(reply_to, bool) or not isinstance(reply_to, int) or reply_to <= 0 or reply_to >= 2**63):
        raise PayloadError("invalid_payload", "reply_to_message_id must be a positive integer.")

    result = {
        "conversation_id": require_positive_integer(data, "conversation_id"),
        "receiver_id": require_positive_integer(data, "receiver_id"),
        "sender_key_version": require_positive_integer(data, "sender_key_version"),
        "receiver_key_version": require_positive_integer(data, "receiver_key_version"),
        "message_type": message_type,
        "ciphertext": data["ciphertext"],
        "nonce": data["nonce"],
        "auth_tag": data["auth_tag"],
        "sender_ephemeral_public_key": data.get("sender_ephemeral_public_key"),
        "sender_copy": sender_copy,
        "algorithm": data["algorithm"],
        "client_message_id": client_message_id,
    }
    if reply_to is not None:
        result["reply_to_message_id"] = reply_to
    file_id = data.get("file_id")
    if file_id is not None:
        result["file_id"] = require_positive_integer({"file_id": file_id}, "file_id")
    return result


def validate_group_message(data):
    if not isinstance(data, dict):
        raise PayloadError("invalid_payload", "消息数据格式错误")
    if data.get("algorithm") not in supported_algorithms:
        raise PayloadError("unsupported_algorithm", "Unsupported group message algorithm.")
    if data["algorithm"] == V3_MESSAGE_ALGORITHM:
        return _validate_v3_message(data, group=True)

    message_type = data.get("message_type", GroupMessage.MessageType.TEXT)
    if message_type not in GroupMessage.MessageType.values:
        raise PayloadError("invalid_payload", "Invalid message type.")

    recipients = data.get("recipients")
    if not isinstance(recipients, list) or not recipients:
        raise PayloadError("invalid_payload", "recipients must be a non-empty array.")
    seen_receivers = set()
    for r in recipients:
        if not isinstance(r, dict):
            raise PayloadError("invalid_payload", "recipient entries must be objects.")
        receiver_id = require_positive_integer(r, "receiver_id")
        if receiver_id in seen_receivers:
            raise PayloadError("invalid_payload", f"receiver_id {receiver_id} is duplicated.")
        seen_receivers.add(receiver_id)
        require_base64(r, "ciphertext", max_decoded_length=65536)
        require_base64(r, "nonce", decoded_length=12)
        require_base64(r, "auth_tag", decoded_length=16)
        require_positive_integer(r, "receiver_key_version")
        _validate_ephemeral_key(r, data["algorithm"])

    client_message_id = data.get("client_message_id")
    if not isinstance(client_message_id, str) or not client_message_id or len(client_message_id) > 64:
        raise PayloadError("invalid_payload", "client_message_id is missing or invalid.")

    reply_to = data.get("reply_to_message_id")
    if reply_to is not None and (isinstance(reply_to, bool) or not isinstance(reply_to, int) or reply_to <= 0 or reply_to >= 2**63):
        raise PayloadError("invalid_payload", "reply_to_message_id must be a positive integer.")

    sender_copy = data.get("sender_copy")
    if sender_copy is not None:
        if not isinstance(sender_copy, dict):
            raise PayloadError("invalid_payload", "sender_copy must be an object.")
        require_base64(sender_copy, "ciphertext", max_decoded_length=65536)
        require_base64(sender_copy, "nonce", decoded_length=12)
        require_base64(sender_copy, "auth_tag", decoded_length=16)
        _validate_ephemeral_key(sender_copy, data["algorithm"], required=True)
    elif data["algorithm"] == authenticated_message_algorithm:
        raise PayloadError("invalid_payload", "Authenticated messages require sender_copy.")

    result = {
        "group_id": require_positive_integer(data, "group_id"),
        "membership_version": require_positive_integer(data, "membership_version"),
        "sender_key_version": require_positive_integer(data, "sender_key_version"),
        "message_type": message_type,
        "algorithm": data["algorithm"],
        "client_message_id": client_message_id,
        "recipients": [
            {
                "receiver_id": r["receiver_id"],
                "receiver_key_version": r["receiver_key_version"],
                "ciphertext": r["ciphertext"],
                "nonce": r["nonce"],
                "auth_tag": r["auth_tag"],
                "sender_ephemeral_public_key": r.get("sender_ephemeral_public_key"),
            }
            for r in recipients
        ],
    }
    if sender_copy is not None:
        result["sender_copy"] = sender_copy
    if reply_to is not None:
        result["reply_to_message_id"] = reply_to
    file_id = data.get("file_id")
    if file_id is not None:
        result["file_id"] = require_positive_integer({"file_id": file_id}, "file_id")
    return result


def require_positive_integer(data, field, *, max_value=2**63 - 1):
    if not isinstance(data, dict):
        raise PayloadError("invalid_payload", "Message payload must be an object.")
    value = data.get(field)
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0 or value > max_value:
        raise PayloadError("invalid_payload", f"{field} must be a positive integer.")
    return value


def require_base64(data, field, *, decoded_length=None, max_decoded_length=None, canonical=False):
    value = data.get(field)
    if not isinstance(value, str) or not value:
        raise PayloadError("invalid_payload", f"{field} must be Base64 text.")
    try:
        decoded = base64.b64decode(value, validate=True)
    except (ValueError, binascii.Error) as error:
        raise PayloadError("invalid_payload", f"{field} must be valid Base64 text.") from error
    if decoded_length is not None and len(decoded) != decoded_length:
        raise PayloadError("invalid_payload", f"{field} has invalid length.")
    if max_decoded_length is not None and len(decoded) > max_decoded_length:
        raise PayloadError("invalid_payload", f"{field} exceeds maximum length.")
    if canonical and base64.b64encode(decoded).decode("ascii") != value:
        raise PayloadError("invalid_payload", f"{field} must be canonical Base64 text.")
    return decoded


def _reject(code, message=None):
    raise PayloadError(code, message or get_error(code).message)


def _device_id(data, field):
    value = data.get(field)
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", value):
        _reject("invalid_payload", f"{field} must be a device ID.")
    return value


def _target(wrap):
    kind = wrap["target_kind"]
    return (wrap["target_user_id"], kind, wrap["target_device_id"] if kind == "device" else wrap["backup_epoch"])


def _validate_v3_wraps(raw, ciphertext_field):
    if not isinstance(raw, list):
        _reject("invalid_payload", "Key wraps must be an array.")
    wraps = []
    seen = set()
    for wrap in raw:
        user_id = require_positive_integer(wrap, "target_user_id")
        kind = wrap.get("target_kind")
        device_id = epoch = None
        if kind == "device" and wrap.get("backup_epoch") is None:
            device_id = _device_id(wrap, "target_device_id")
        elif kind == "backup" and wrap.get("target_device_id") is None:
            epoch = require_positive_integer(wrap, "backup_epoch")
        else:
            _reject("invalid_payload", "A key wrap must address one device or one backup epoch.")
        require_base64(wrap, ciphertext_field, decoded_length=32, canonical=True)
        require_base64(wrap, "nonce", decoded_length=12, canonical=True)
        require_base64(wrap, "auth_tag", decoded_length=16, canonical=True)
        _validate_authenticated_encoding(wrap, ciphertext_field)
        normalized = {
            "target_user_id": user_id, "target_kind": kind,
            "target_device_id": device_id, "backup_epoch": epoch,
            **{field: wrap[field] for field in (
                ciphertext_field, "nonce", "auth_tag", "sender_ephemeral_public_key",
            )},
        }
        target = _target(normalized)
        if target in seen:
            _reject("invalid_payload", "Duplicate key wrap target.")
        seen.add(target)
        wraps.append(normalized)
    return sorted(wraps, key=_target)


def _validate_v3_message(data, *, group):
    client_id = data.get("client_message_id")
    if not isinstance(client_id, str) or not client_id or len(client_id) > 64 or "\x00" in client_id:
        _reject("invalid_payload", "client_message_id is missing or invalid.")
    try:
        client_id.encode("utf-8")
    except UnicodeError:
        _reject("invalid_payload", "client_message_id must be valid Unicode.")
    message_type = data.get("message_type", "text")
    if message_type not in EncryptedMessage.MessageType.values:
        _reject("invalid_payload", "Invalid message type.")
    file_id, reply_id = data.get("file_id"), data.get("reply_to_message_id")
    if file_id is not None and (type(file_id) is not int or not 0 <= file_id < 2**63):
        _reject("invalid_payload", "file_id must be a nonnegative integer.")
    if reply_id is not None and (type(reply_id) is not int or not 0 < reply_id < 2**63):
        _reject("invalid_payload", "reply_to_message_id must be a positive integer.")
    if not group and (type(data.get("membership_version", 0)) is not int or data.get("membership_version", 0) != 0):
        _reject("invalid_payload", "Private membership_version must be zero.")
    require_base64(data, "body_ciphertext", max_decoded_length=65536, canonical=True)
    for field, size in (("body_nonce", 12), ("body_auth_tag", 16), ("body_signature", 64)):
        require_base64(data, field, decoded_length=size, canonical=True)
    identity = (
        {"group_id": require_positive_integer(data, "group_id")}
        if group else {field: require_positive_integer(data, field) for field in ("conversation_id", "receiver_id")}
    )
    return {
        **identity, "algorithm": V3_MESSAGE_ALGORITHM, "client_message_id": client_id,
        "message_type": message_type, "file_id": file_id or None, "reply_to_message_id": reply_id,
        "membership_version": require_positive_integer(data, "membership_version") if group else 0,
        "sender_device_id": _device_id(data, "sender_device_id"),
        **{field: require_positive_integer(data, field) for field in ("sender_msk_version", "sender_ssk_version")},
        **{field: data[field] for field in ("body_ciphertext", "body_nonce", "body_auth_tag", "body_signature")},
        "key_wraps": _validate_v3_wraps(data.get("key_wraps"), "ciphertext"),
        "file_keys": _validate_v3_wraps(data.get("file_keys", []), "encrypted_file_key"),
    }


def validate_attached_file(*, file_id, sender_id, conversation, message_type,
                           required_holder_ids, enforce_conversation=True,
                           pending_keys=None):
    try:
        attached_file = EncryptedFile.objects.select_for_update().get(pk=file_id)
    except EncryptedFile.DoesNotExist as error:
        raise PayloadError("file_not_found", "Attached file not found.") from error

    # The sender must be the file owner OR a key holder (forwarding lets a
    # recipient re-share a file they can decrypt into their own conversations).
    holds_key = EncryptedFileKey.objects.filter(file=attached_file, holder_id=sender_id).exists()
    if attached_file.owner_id != sender_id and not holds_key:
        raise PayloadError("file_forbidden", "Attached file is not owned by the sender.")
    if attached_file.status != EncryptedFile.Status.AVAILABLE or (
        attached_file.expires_at and attached_file.expires_at <= timezone.now()
    ):
        raise PayloadError("file_unavailable", "Attached file is not available.")
    # Direct sends require the file to live in the message's conversation;
    # forwards intentionally carry a file from another conversation (the
    # re-wrapped per-member keys below remain mandatory either way).
    if enforce_conversation and attached_file.conversation_id != conversation.pk:
        raise PayloadError("file_forbidden", "Attached file does not belong to this conversation.")
    if attached_file.message_kind != message_type:
        raise PayloadError("file_type_mismatch", "Attached file type does not match message type.")

    holder_ids = set(
        EncryptedFileKey.objects.filter(file=attached_file).values_list("holder_id", flat=True)
    )
    pending = pending_keys or []
    # Keys supplied with THIS request count towards coverage; they are only
    # persisted after the message is actually created.
    holder_ids |= {k["holder_id"] for k in pending}
    if set(required_holder_ids) - holder_ids:
        raise PayloadError("file_forbidden", "Attached file keys do not cover all active members.")
    if {k["holder_id"] for k in pending} - set(required_holder_ids):
        raise PayloadError("file_forbidden", "File keys may only target active members of the conversation.")


# ── idempotency digests ───────────────────────────────────────────────────
#
# The digest covers every field that defines the LOGICAL request (everything
# except the transport-level request_id and the client_message_id itself,
# which is the idempotency key). It is recomputed from stored columns on
# replay, so a retried request that differs in ANY content field conflicts.


def _canonical_digest(payload):
    raw = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _normalized_sender_copy(sender_copy):
    """Keep only the persisted fields so extra client keys (e.g. an echoed
    ``algorithm``) cannot change the request digest (P2 review fix)."""
    if not sender_copy:
        return None
    return {
        "ciphertext": sender_copy.get("ciphertext"),
        "nonce": sender_copy.get("nonce"),
        "auth_tag": sender_copy.get("auth_tag"),
        "sender_ephemeral_public_key": sender_copy.get("sender_ephemeral_public_key"),
    }


def _private_digest_payload(data):
    return {
        "kind": "private",
        "conversation_id": data.get("conversation_id"),
        "receiver_id": data.get("receiver_id"),
        "message_type": data.get("message_type"),
        "algorithm": data.get("algorithm"),
        "sender_key_version": data.get("sender_key_version"),
        "receiver_key_version": data.get("receiver_key_version"),
        "ciphertext": data.get("ciphertext"),
        "nonce": data.get("nonce"),
        "auth_tag": data.get("auth_tag"),
        "sender_ephemeral_public_key": data.get("sender_ephemeral_public_key"),
        "sender_copy": _normalized_sender_copy(data.get("sender_copy")),
        "reply_to_message_id": data.get("reply_to_message_id"),
        "file_id": data.get("file_id"),
    }


def _private_stored_payload(message):
    sender_copy = None
    if message.sender_copy_ciphertext and message.sender_copy_nonce and message.sender_copy_auth_tag:
        sender_copy = {
            "ciphertext": message.sender_copy_ciphertext,
            "nonce": message.sender_copy_nonce,
            "auth_tag": message.sender_copy_auth_tag,
            "sender_ephemeral_public_key": message.sender_copy_ephemeral_public_key,
        }
    return {
        "kind": "private",
        "conversation_id": message.conversation_id,
        "receiver_id": message.receiver_id,
        "message_type": message.message_type,
        "algorithm": message.algorithm,
        "sender_key_version": message.sender_key_version,
        "receiver_key_version": message.receiver_key_version,
        "ciphertext": message.ciphertext,
        "nonce": message.nonce,
        "auth_tag": message.auth_tag,
        "sender_ephemeral_public_key": message.sender_ephemeral_public_key,
        "sender_copy": sender_copy,
        "reply_to_message_id": message.reply_to_message_id,
        "file_id": message.file_id_id,
    }


def _group_digest_payload(data):
    return {
        "kind": "group",
        "group_id": data.get("group_id"),
        "membership_version": data.get("membership_version"),
        "sender_key_version": data.get("sender_key_version"),
        "message_type": data.get("message_type"),
        "algorithm": data.get("algorithm"),
        "reply_to_message_id": data.get("reply_to_message_id"),
        "file_id": data.get("file_id"),
        "sender_copy": _normalized_sender_copy(data.get("sender_copy")),
        "recipients": sorted(data.get("recipients") or [], key=lambda r: r["receiver_id"]),
    }


def _group_stored_payload(group_message):
    recipients = sorted(group_message.recipients.all(), key=lambda r: r.receiver_id)
    first = recipients[0] if recipients else None
    return {
        "kind": "group",
        "group_id": group_message.conversation_id,
        "membership_version": first.membership_version if first else None,
        "sender_key_version": first.sender_key_version if first else None,
        "message_type": group_message.message_type,
        "algorithm": first.algorithm if first else None,
        "reply_to_message_id": group_message.reply_to_message_id,
        "file_id": group_message.file_id_id,
        "sender_copy": _normalized_sender_copy(
            {
                "ciphertext": group_message.sender_copy_ciphertext,
                "nonce": group_message.sender_copy_nonce,
                "auth_tag": group_message.sender_copy_auth_tag,
                "sender_ephemeral_public_key": group_message.sender_copy_ephemeral_public_key,
            }
        ) if group_message.sender_copy_ciphertext else None,
        "recipients": [
            {
                "receiver_id": r.receiver_id,
                "receiver_key_version": r.receiver_key_version,
                "ciphertext": r.ciphertext,
                "nonce": r.nonce,
                "auth_tag": r.auth_tag,
                "sender_ephemeral_public_key": r.sender_ephemeral_public_key,
            }
            for r in recipients
        ],
    }


def _positive_int_or_none(value, field):
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int) or value <= 0:
        raise PayloadError("invalid_file_metadata", f"{field} must be a positive integer.")
    return value


def normalize_pending_file_keys(raw):
    """Validate every client-supplied wrap and reject duplicate slots."""
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise PayloadError("invalid_file_metadata", "file_keys must be a list.")
    out, seen = [], set()
    for fk in raw:
        if not isinstance(fk, dict):
            raise PayloadError("invalid_file_metadata", "Each file_key must be an object.")
        holder_id = fk.get("holder_id")
        if isinstance(holder_id, bool) or not isinstance(holder_id, int) or holder_id <= 0:
            raise PayloadError("invalid_file_metadata", "Each file_key must have a valid holder_id.")
        algorithm = fk.get("algorithm", private_message_algorithm)
        if algorithm not in (private_message_algorithm, authenticated_message_algorithm):
            raise PayloadError("unsupported_algorithm", "Unsupported file key algorithm.")

        encrypted_file_key = fk.get("encrypted_file_key")
        if not isinstance(encrypted_file_key, str) or not encrypted_file_key:
            raise PayloadError("invalid_file_metadata", "encrypted_file_key is required.")
        require_base64(fk, "encrypted_file_key", decoded_length=32)
        require_base64(fk, "nonce", decoded_length=12)
        require_base64(fk, "auth_tag", decoded_length=16)
        _validate_ephemeral_key(fk, algorithm)
        sender_version = _positive_int_or_none(fk.get("sender_key_version"), "sender_key_version")
        receiver_version = _positive_int_or_none(fk.get("receiver_key_version"), "receiver_key_version")
        membership_version = _positive_int_or_none(fk.get("membership_version"), "membership_version")
        if algorithm == authenticated_message_algorithm:
            if sender_version is None or receiver_version is None:
                raise PayloadError("invalid_file_metadata", "Authenticated file keys require both key versions.")
            _validate_authenticated_encoding(fk, "encrypted_file_key")
            slot = (holder_id, receiver_version, algorithm)
        else:
            slot = (holder_id, None, algorithm)
        if slot in seen:
            raise PayloadError("invalid_file_metadata", "Duplicate file key slot.")
        seen.add(slot)

        out.append({
            "holder_id": holder_id,
            "encrypted_file_key": encrypted_file_key,
            "nonce": fk["nonce"],
            "auth_tag": fk["auth_tag"],
            "algorithm": algorithm,
            "sender_key_version": sender_version,
            "receiver_key_version": receiver_version,
            "membership_version": membership_version,
            "sender_ephemeral_public_key": fk.get("sender_ephemeral_public_key"),
        })
    return out


def _new_message_file_keys(data, raw_file_keys):
    keys = normalize_pending_file_keys(raw_file_keys)
    if not data.get("file_id") and keys:
        raise PayloadError("invalid_file_metadata", "file_keys require an attached file.")
    if data.get("file_id") and data["algorithm"] == authenticated_message_algorithm and not keys:
        raise PayloadError("invalid_file_metadata", "Authenticated attachments require file_keys.")
    return keys


def _wrap_target_payload(key, user_id):
    return {
        "target_user_id": user_id,
        "target_kind": "device" if key.target_device_id else "backup",
        "target_device_id": key.target_device_id,
        "backup_epoch": key.backup_epoch,
        "nonce": key.nonce,
        "auth_tag": key.auth_tag,
        "sender_ephemeral_public_key": key.sender_ephemeral_public_key,
    }


def _device_wraps(query, device_id):
    if not device_id:
        return query.none()
    return query.filter(Q(target_device_id=device_id) | Q(backup_epoch__isnull=False))


def v3_message_envelope(message, viewer_id, device_id, *, membership_version=0):
    group = isinstance(message, GroupMessage)
    body_prefix = "body_" if group else ""
    wraps = _device_wraps(message.key_wraps.filter(target_user_id=viewer_id), device_id)
    body = {
        "conversation_type": Conversation.Type.GROUP if group else Conversation.Type.SINGLE,
        "conversation_id": message.conversation_id,
        "message_id": message.pk,
        "membership_version": membership_version,
        "algorithm": message.algorithm,
        "client_message_id": message.client_message_id,
        "sender_id": message.sender_id,
        "sender_device_id": message.sender_device_id,
        "sender_msk_version": message.sender_msk_version,
        "sender_ssk_version": message.sender_ssk_version,
        "message_type": message.message_type,
        "file_id": message.body_file_id,
        "reply_to_message_id": message.reply_to_message_id,
        "body_signature": message.body_signature,
        **{f"body_{field}": getattr(message, f"{body_prefix}{field}") for field in ("ciphertext", "nonce", "auth_tag")},
    }
    if body["body_ciphertext"]:
        body["body_commitment_hex"] = crypto.body_commitment(body)
    body["key_wraps"] = [
        {**_wrap_target_payload(wrap, wrap.target_user_id), "ciphertext": wrap.ciphertext}
        for wrap in wraps.order_by("pk")
    ]
    return body


def group_recipient_envelope(recipient, viewer_id, device_id=None):
    message = recipient.group_message
    if message.algorithm == V3_MESSAGE_ALGORITHM:
        return v3_message_envelope(message, viewer_id, device_id, membership_version=recipient.membership_version)
    envelope = {
        "ciphertext": recipient.ciphertext,
        "nonce": recipient.nonce,
        "auth_tag": recipient.auth_tag,
        "algorithm": recipient.algorithm,
        "sender_key_version": recipient.sender_key_version or 0,
        "receiver_key_version": recipient.receiver_key_version or 0,
        "sender_ephemeral_public_key": recipient.sender_ephemeral_public_key,
    }
    if (
        viewer_id is None
        or int(viewer_id) != message.sender_id
        or recipient.receiver_id != message.sender_id
        or not all((
            message.sender_copy_ciphertext, message.sender_copy_nonce,
            message.sender_copy_auth_tag, message.sender_copy_ephemeral_public_key,
        ))
    ):
        return envelope

    sender_copy = {
        **envelope,
        "ciphertext": message.sender_copy_ciphertext,
        "nonce": message.sender_copy_nonce,
        "auth_tag": message.sender_copy_auth_tag,
        "sender_ephemeral_public_key": message.sender_copy_ephemeral_public_key,
        "receiver_key_version": envelope["sender_key_version"],
    }
    if envelope["receiver_key_version"] != sender_copy["receiver_key_version"]:
        sender_copy["recipient_copy"] = envelope
    return sender_copy


def _lock_message_users(sender_id, recipient_ids):
    users = get_user_model().objects.select_for_update().filter(
        pk__in={sender_id, *recipient_ids},
    ).order_by("pk").only("is_active")
    return {user.pk: user for user in users}


def _check_sender_session(sender_id, session, *, is_v3):
    access = (session or SessionContext(None, False)).check_write(sender_id)
    if is_v3 and access.mode != LEGACY and access.binding != ACTIVE:
        _reject("device_vmk_locked" if access.device_session else "device_not_bound")
    return access



RECALL_LIMIT_MINUTES = 30


def check_locked_actor(user_id, session, *, affected_user_ids=()):
    users = _lock_message_users(user_id, affected_user_ids)
    if user_id not in users or not users[user_id].is_active:
        _reject("device_revoked")
    session.check_write(user_id)


def lock_message_mutation(conversation_id, user_id, session):
    conversation = Conversation.objects.select_for_update().filter(
        pk=conversation_id, status=Conversation.Status.ACTIVE,
    ).first()
    if conversation is None:
        _reject("conversation_forbidden", "Conversation not found or not a member.")
    check_locked_actor(user_id, session)
    member = ConversationMember.objects.filter(
        conversation=conversation, user_id=user_id, status=ConversationMember.Status.ACTIVE,
    ).first()
    if member is None:
        _reject("conversation_forbidden", "Conversation not found or not a member.")
    return conversation, member


def publish_message_event(event, data, user_ids, *, channel_layer=None, origin=None):
    recipients = tuple(user_ids)

    def publish():
        layer = channel_layer or get_channel_layer()
        if layer is not None:
            for uid in recipients:
                packet = {"type": event, "data": data}
                if origin:
                    packet["origin"] = origin
                async_to_sync(layer.group_send)(f"user_{uid}", packet)

    transaction.on_commit(publish, robust=True)


def record_message_mutation(conversation, kind, message_id, *, target_user_id=None):
    """Caller holds the conversation row lock in the mutation transaction."""
    conversation.sync_sequence += 1
    conversation.save(update_fields=["sync_sequence"])
    ConversationEvent.objects.create(
        conversation=conversation, sequence=conversation.sync_sequence, kind=kind,
        message_id=message_id, target_user_id=target_user_id,
    )


@transaction.atomic
def recall_message(user_id, message_id, session, *, conversation_id=None, conversation_type=None,
                   channel_layer=None, origin=None):
    http = conversation_id is not None
    if not http:
        model = EncryptedMessage if conversation_type == Conversation.Type.SINGLE else GroupMessage
        conversation_id = model.objects.filter(pk=message_id).values_list("conversation_id", flat=True).first()
        if conversation_id is None:
            _reject("message_not_found", "Message not found or cannot be recalled.")
    conversation, _ = lock_message_mutation(conversation_id, user_id, session)
    members = ConversationMember.objects.filter(conversation=conversation, status=ConversationMember.Status.ACTIVE)
    single = conversation.type == Conversation.Type.SINGLE
    model = EncryptedMessage if single else GroupMessage
    message = model.objects.select_for_update().filter(pk=message_id, conversation=conversation).first()
    if message is None or (not http and message.sender_id != user_id):
        _reject("message_not_found", "Message not found or cannot be recalled.")
    if message.sender_id != user_id:
        _reject("recall_forbidden", "Only the sender can recall this message.")
    if message.status == model.Status.RECALLED:
        _reject("already_recalled", "Message already recalled.")
    if (timezone.now() - message.created_at).total_seconds() > RECALL_LIMIT_MINUTES * 60:
        _reject("recall_timeout", f"Recall time limit exceeded ({RECALL_LIMIT_MINUTES} minutes).")
    message.status = model.Status.RECALLED
    message.recalled_at = timezone.now()
    message.save(update_fields=["status", "recalled_at", "updated_at"])
    record_message_mutation(conversation, ConversationEvent.Kind.RECALLED, message.pk)

    data = {
        "conversation_type": conversation.type, "message_id": message.pk, "conversation_id": conversation.pk,
        "sender_id": user_id, "recalled_at": message.recalled_at.isoformat(),
    }
    if single:
        data["other_user_id"] = message.receiver_id
        recipients = (user_id, message.receiver_id)
    else:
        message.recipients.update(status=GroupMessageRecipient.Status.RECALLED)
        recipients = members.values_list("user_id", flat=True)
    publish_message_event("message.recalled", data, recipients, channel_layer=channel_layer, origin=origin)
    return data


def _check_protocol(data, participant_ids):
    is_v3 = data["algorithm"] == V3_MESSAGE_ALGORITHM
    enforced = UserKeyVault.objects.filter(
        user_id__in=participant_ids, account_mode=UserKeyVault.Mode.ENFORCED,
    ).count() == len(participant_ids)
    if enforced:
        if not settings.E2EE_V3_SEND_ENABLED:
            _reject("v3_send_paused")
        if not is_v3:
            _reject("protocol_upgrade_required")
    elif is_v3:
        _reject("recipient_protocol_unsupported")


def _check_v3_authority(data, conversation, sender_id, participant_ids, access):
    if access.binding != ACTIVE:
        _reject("device_vmk_locked" if access.device_session else "device_not_bound")
    device = access.device_session.device
    if device.device_id != data["sender_device_id"]:
        _reject("device_list_changed", "The sender device does not match the current session.")
    cert = UserDeviceCertificate.objects.filter(device=device).select_related("ssk").order_by("-ssk__key_version").first()
    if (
        cert is None or not cert.ssk.is_active or cert.ssk.kind != UserCrossSigningKey.Kind.SELF
        or cert.ssk.user_id != sender_id or cert.ssk.key_version != data["sender_ssk_version"]
        or not UserCrossSigningKey.objects.filter(
            user_id=sender_id, kind=UserCrossSigningKey.Kind.MASTER, is_active=True,
            key_version=data["sender_msk_version"], root_version=cert.ssk.root_version,
        ).exists()
    ):
        _reject("device_list_changed", "The sender device certificate has changed.")

    commitment = crypto.body_commitment({
        **data, "conversation_type": conversation.type, "conversation_id": conversation.pk,
        "sender_id": sender_id, "file_id": data["file_id"] or 0,
    })
    if not crypto.verify_signature(
        device.device_sign_public_spki,
        crypto.body_signature_payload(commitment),
        data["body_signature"],
    ):
        _reject("invalid_payload", "body_signature is invalid.")

    expected = {
        (uid, "device", device_id) for uid, device_id in UserDevice.objects.filter(
            user_id__in=participant_ids, is_revoked=False,
        ).exclude(pk=device.pk).values_list("user_id", "device_id")
    }
    backups = dict(UserBackupKey.objects.filter(
        user_id__in=participant_ids, is_active=True,
    ).values_list("user_id", "backup_epoch"))
    expected.update((uid, "backup", epoch) for uid, epoch in backups.items())
    if backups.keys() != participant_ids or {_target(w) for w in data["key_wraps"]} != expected:
        _reject("device_list_changed")
    return expected


def _validate_v3_attachment(data, conversation, sender_id, expected, enforce_conversation):
    if data["file_id"] is None:
        if data["file_keys"]:
            _reject("invalid_file_metadata", "file_keys require an attached file.")
        return None, None
    try:
        file = EncryptedFile.objects.select_for_update().get(pk=data["file_id"])
    except EncryptedFile.DoesNotExist:
        _reject("file_not_found")
    if file.owner_id != sender_id and not file.keys.filter(holder_id=sender_id).exists():
        _reject("file_forbidden")
    if file.status != EncryptedFile.Status.AVAILABLE or (
        file.expires_at and file.expires_at <= timezone.now()
    ):
        _reject("file_unavailable")
    if enforce_conversation and file.conversation_id != conversation.pk:
        _reject("file_forbidden")
    if file.message_kind != data["message_type"]:
        _reject("file_type_mismatch")
    supplied = {_target(wrap) for wrap in data["file_keys"]}
    sending_device = (sender_id, "device", data["sender_device_id"])
    if supplied - {sending_device} != expected:
        _reject("device_list_changed")
    digest = file_metadata_digest(file)
    if digest is None:
        _reject("invalid_file_metadata", "The attachment requires authenticated file metadata.")
    return file, digest


def file_metadata_digest(file):
    value = file.ciphertext_sha256
    if len(value) != 64 or any(char not in "0123456789abcdef" for char in value):
        return None
    try:
        crypto.decode64(file.metadata_nonce, 12)
        crypto.decode64(file.metadata_auth_tag, 16)
        if file.encrypted_metadata:
            return crypto.file_metadata_digest(file.client_file_id, value, file.encrypted_metadata,
                                               file.metadata_nonce, file.metadata_auth_tag)
    except ValueError:
        return None


def _write_v3_message(conversation, data, sender_id, participant_ids, access, digest, enforce_file_conversation):
    group = conversation.type == Conversation.Type.GROUP
    if data["message_type"] == EncryptedMessage.MessageType.SYSTEM:
        _reject("invalid_payload", "System messages are reserved for the server.")
    expected = _check_v3_authority(data, conversation, sender_id, participant_ids, access)
    file, metadata_digest = _validate_v3_attachment(data, conversation, sender_id, expected, enforce_file_conversation)
    issuer = {field: data[field] for field in ("sender_device_id", "sender_msk_version", "sender_ssk_version")}
    fields = {
        **issuer, "conversation": conversation, "sender_id": sender_id, "file_id": file,
        "body_file_id": data["file_id"] or 0,
        "v3_request_digest": digest,
        **{name: data[name] for name in (
            "message_type", "client_message_id", "reply_to_message_id", "algorithm", "body_signature",
        )},
    }
    body = {name: data[f"body_{name}"] for name in ("ciphertext", "nonce", "auth_tag")}
    if group:
        message = GroupMessage.objects.create(**fields, **{f"body_{name}": value for name, value in body.items()})
        GroupMessageRecipient.objects.bulk_create([
            GroupMessageRecipient(
                group_message=message, receiver_id=uid, algorithm=V3_MESSAGE_ALGORITHM,
                membership_version=data["membership_version"],
            ) for uid in sorted(participant_ids)
        ])
    else:
        message = EncryptedMessage.objects.create(**fields, **body, receiver_id=data["receiver_id"])
    message_fk = "group_message" if group else "private_message"
    MessageKeyWrap.objects.bulk_create([
        MessageKeyWrap(**{message_fk: message}, **{name: value for name, value in wrap.items() if name != "target_kind"})
        for wrap in data["key_wraps"]
    ])
    for wrap in data["file_keys"]:
        EncryptedFileKey.objects.get_or_create(
            file=file, holder_id=wrap["target_user_id"], target_device_id=wrap["target_device_id"],
            backup_epoch=wrap["backup_epoch"], algorithm=V3_MESSAGE_ALGORITHM, issuer_user_id=sender_id,
            membership_version=data["membership_version"], **issuer,
            defaults={
                "sender_id": sender_id, "ciphertext_sha256": file.ciphertext_sha256,
                "file_metadata_digest": metadata_digest,
                **{name: wrap[name] for name in (
                    "encrypted_file_key", "nonce", "auth_tag", "sender_ephemeral_public_key",
                )},
            },
        )
    return message


def _record_message(conversation, message, recipients):
    conversation.sync_sequence += 1
    ConversationEvent.objects.create(
        conversation=conversation, sequence=conversation.sync_sequence, kind=ConversationEvent.Kind.MESSAGE,
        message_type=message.message_type, message_id=message.pk,
    )
    conversation.last_message_id = message.pk
    conversation.last_message_at = message.created_at
    conversation.save(update_fields=["last_message_id", "last_message_at", "updated_at", "sync_sequence"])
    recipients.update(unread_count=F("unread_count") + 1)


def _validate_message_key_versions(sender_id, data, receiver_versions):
    """Check current sender and recipient versions under the account row locks."""
    if not UserPublicKey.objects.filter(
        user_id=sender_id, key_version=data["sender_key_version"], is_active=True,
    ).exists():
        _reject("sender_key_changed")
    authenticated = data["algorithm"] == authenticated_message_algorithm
    active = dict(
        UserPublicKey.objects.filter(user_id__in=receiver_versions, is_active=True)
        .order_by().values_list("user_id", "key_version")
    )
    for user_id, version in receiver_versions.items():
        if user_id not in active and not authenticated:
            continue
        if active.get(user_id) != version:
            raise PayloadError("recipient_key_changed", "Refresh recipients' encryption keys and send again.")


def _validate_file_key_versions(file_id, pending, sender_id, data, receiver_versions):
    """Match first-write wraps to the message. Earlier file key slots stay available."""
    algorithm = data["algorithm"]
    if any(key["algorithm"] != algorithm for key in pending):
        raise PayloadError("recipient_key_changed", "File key algorithms differ from the message algorithm.")
    if algorithm == authenticated_message_algorithm:
        expected = set(receiver_versions.items()) | {(sender_id, data["sender_key_version"])}
        supplied = {(key["holder_id"], key["receiver_key_version"]) for key in pending}
        if supplied != expected or any(
            key["sender_key_version"] != data["sender_key_version"]
            or key["membership_version"] != data.get("membership_version")
            for key in pending
        ):
            raise PayloadError("recipient_key_changed", "File key versions differ from the message key versions.")
        return

    # Old envelopes can omit the version. Reject a known mismatch even when
    # a client relies on wraps already stored at upload/forward time.
    pending_by_holder = {key["holder_id"]: key["receiver_key_version"] for key in pending}
    peers = {user_id: version for user_id, version in receiver_versions.items() if user_id != sender_id}
    stored = set(
        EncryptedFileKey.objects.filter(
            file_id=file_id, holder_id__in=peers.keys() - pending_by_holder.keys(), algorithm=algorithm,
        )
        .values_list("holder_id", "receiver_key_version")
    )
    for holder_id, version in peers.items():
        if holder_id in pending_by_holder:
            valid = pending_by_holder[holder_id] in (None, version)
        else:
            valid = (holder_id, version) in stored or (holder_id, 0) in stored
        if not valid:
            raise PayloadError("recipient_key_changed", "File key versions differ from the message key versions.")


def file_key_envelope(file, holder_id, device_id=None):
    """Project the caller's usable wraps with the context saved at issuance."""
    holder_keys = EncryptedFileKey.objects.filter(file=file, holder_id=holder_id)
    keys = holder_keys.exclude(algorithm=V3_MESSAGE_ALGORITHM).exclude(
        algorithm=authenticated_message_algorithm, sender__isnull=True,
    ).order_by(
        Case(When(algorithm=private_message_algorithm, then=0), default=1), "created_at", "pk",
    )
    by_issuer = {}
    for key in keys:
        # A later authenticated issuer can add a version without displacing
        # the earlier issuer's copies on devices that can still use them.
        issuer = key.sender_id if key.algorithm == authenticated_message_algorithm else None
        by_issuer.setdefault((key.algorithm, issuer), []).append(key)

    v3_keys = _device_wraps(holder_keys.filter(algorithm=V3_MESSAGE_ALGORITHM), device_id)
    envelopes = [
        {
            **_wrap_target_payload(key, key.holder_id),
            "file_id": key.file_id,
            "encrypted_file_key": key.encrypted_file_key,
            "algorithm": key.algorithm,
            "sender_id": key.issuer_user_id,
            "sender_device_id": key.sender_device_id,
            "sender_msk_version": key.sender_msk_version,
            "sender_ssk_version": key.sender_ssk_version,
            "membership_version": key.membership_version,
            "ciphertext_sha256": key.ciphertext_sha256,
            "file_metadata_digest": key.file_metadata_digest,
        }
        for key in v3_keys.order_by(
            Case(When(target_device_id=device_id, then=0), default=1), "-created_at", "-pk",
        )
    ] + [
        {
            "encrypted_file_key": key.encrypted_file_key,
            "nonce": key.nonce,
            "auth_tag": key.auth_tag,
            "algorithm": key.algorithm,
            "sender_id": key.sender_id or file.owner_id,
            "sender_key_version": key.sender_key_version,
            "receiver_key_version": key.receiver_key_version or None,
            "membership_version": key.membership_version,
            "sender_ephemeral_public_key": key.sender_ephemeral_public_key,
        }
        for issuer_keys in by_issuer.values()
        for key in sorted(issuer_keys, key=lambda copy: copy.receiver_key_version, reverse=True)
    ]
    if not envelopes:
        return None
    first, *copies = envelopes
    if copies:
        first["recipient_copies"] = copies
    return first


def _write_pending_file_keys(file, pending, sender_id):
    # An existing wrap belongs to its original issuer. A forward can grant
    # access to a new holder or receiver version without changing that wrap.
    for fk in pending:
        values = {
            "sender_id": sender_id,
            "encrypted_file_key": fk["encrypted_file_key"],
            "nonce": fk["nonce"],
            "auth_tag": fk["auth_tag"],
            "sender_key_version": fk["sender_key_version"],
            "membership_version": fk["membership_version"],
            "sender_ephemeral_public_key": fk["sender_ephemeral_public_key"],
        }
        wrap, created = EncryptedFileKey.objects.get_or_create(
            file=file,
            holder_id=fk["holder_id"],
            receiver_key_version=fk["receiver_key_version"] or 0,
            algorithm=fk["algorithm"],
            defaults=values,
        )
        if not created and wrap.algorithm == authenticated_message_algorithm and wrap.sender_id is None:
            # The deleted issuer's slot can carry a fresh authorized grant.
            EncryptedFileKey.objects.filter(pk=wrap.pk, sender__isnull=True).update(
                **values, created_at=timezone.now(),
            )


def _replay_or_conflict(existing, incoming_digest, stored_payload):
    """Return a replay result, or raise 409 when the request content differs."""
    stored_digest = existing.v3_request_digest or _canonical_digest(stored_payload)
    if stored_digest != incoming_digest:
        raise PayloadError(
            "idempotency_conflict",
            "client_message_id 已被不同内容使用",
        )
    return SendResult(created=False, message=existing)


# ── private send ──────────────────────────────────────────────────────────


def _created_message(message, on_created):
    if on_created is not None:
        transaction.on_commit(lambda: on_created(message), robust=True)
    return SendResult(created=True, message=message)


def send_private_message(sender_id, data, *, enforce_file_conversation=True, pending_file_keys=None, session=None,
                         on_created=None):
    """Persist one private encrypted message. Returns SendResult."""
    payload = data
    data = validate_private_message(payload)
    client_message_id = data["client_message_id"]
    is_v3 = data["algorithm"] == V3_MESSAGE_ALGORITHM
    incoming_digest = _canonical_digest(data if is_v3 else _private_digest_payload(data))

    with transaction.atomic():
        # 1. conversation lock (identity of the target conversation)
        try:
            conversation = Conversation.objects.select_for_update().get(
                pk=data["conversation_id"],
                type=Conversation.Type.SINGLE,
                status=Conversation.Status.ACTIVE,
            )
        except Conversation.DoesNotExist as error:
            raise PayloadError("conversation_not_found", "Private conversation not found or unavailable.") from error

        # Steps 2?3: lock the conversation and accounts before checking mutable authorization.
        active_members = ConversationMember.objects.filter(
            conversation=conversation,
            status=ConversationMember.Status.ACTIVE,
        )
        participant_ids = set(active_members.values_list("user_id", flat=True))
        users = _lock_message_users(sender_id, participant_ids)
        if len(participant_ids) != 2 or participant_ids != {sender_id, data["receiver_id"]}:
            raise PayloadError("conversation_forbidden", "Cannot send in this private conversation.")
        if sender_id not in users or not users[sender_id].is_active:
            _reject("device_revoked")

        blocked = (
            BlockedUser.objects.filter(blocker=data["receiver_id"], blocked=sender_id).exists()
            or BlockedUser.objects.filter(blocker=sender_id, blocked=data["receiver_id"]).exists()
        )
        if blocked:
            raise PayloadError("conversation_forbidden", "Blocked users cannot send messages.")

        # 2b. the receiver account must still exist and be active (R-06 fix
        # parity: HTTP used to check this, WS did not — single source now)
        if data["receiver_id"] not in users or not users[data["receiver_id"]].is_active:
            raise PayloadError("receiver_not_found", "Receiver not found or inactive.")

        access = _check_sender_session(sender_id, session, is_v3=is_v3)

        # Step 4: idempotency replay with content digest (R-01/R-04).
        if client_message_id:
            existing = (
                EncryptedMessage.objects.filter(
                    sender_id=sender_id, client_message_id=client_message_id
                ).first()
            )
            if existing is not None:
                return _replay_or_conflict(
                    existing, incoming_digest, None if existing.v3_request_digest else _private_stored_payload(existing)
                )

        # Step 5: new-message-only checks and insert.
        _check_protocol(data, participant_ids)
        if is_v3:
            try:
                with transaction.atomic():
                    message = _write_v3_message(
                        conversation, data, sender_id, participant_ids, access, incoming_digest, enforce_file_conversation,
                    )
            except IntegrityError:
                existing = (
                    EncryptedMessage.objects.filter(
                        sender_id=sender_id, client_message_id=client_message_id
                    ).first()
                    if client_message_id
                    else None
                )
                if existing is not None:
                    return _replay_or_conflict(
                        existing, incoming_digest,
                        None if existing.v3_request_digest else _private_stored_payload(existing),
                    )
                raise
            _record_message(conversation, message, active_members.filter(user_id=data["receiver_id"]))
            return _created_message(message, on_created)

        if data["message_type"] == EncryptedMessage.MessageType.SYSTEM:
            raise PayloadError("invalid_payload", "System messages are reserved for the server.")
        if data["algorithm"] == authenticated_message_algorithm:
            _validate_authenticated_encoding(data)
            _validate_authenticated_encoding(data["sender_copy"])
        pending_keys = _new_message_file_keys(
            data, payload.get("file_keys") if pending_file_keys is None else pending_file_keys,
        )
        receiver_versions = {data["receiver_id"]: data["receiver_key_version"]}
        _validate_message_key_versions(sender_id, data, receiver_versions)
        if data.get("file_id"):
            validate_attached_file(
                file_id=data["file_id"],
                sender_id=sender_id,
                conversation=conversation,
                message_type=data["message_type"],
                required_holder_ids=set(active_members.values_list("user_id", flat=True)),
                enforce_conversation=enforce_file_conversation,
                pending_keys=pending_keys,
            )
            _validate_file_key_versions(data["file_id"], pending_keys, sender_id, data, receiver_versions)

        sender_copy = data.get("sender_copy") or {}
        try:
            # Nested atomic = savepoint: an IntegrityError only rolls back the
            # INSERT, leaving the outer transaction usable for the recovery
            # query below (PostgreSQL aborts the whole transaction otherwise).
            with transaction.atomic():
                message = EncryptedMessage.objects.create(
                    conversation=conversation,
                sender_id=sender_id,
                    receiver_id=data["receiver_id"],
                    message_type=data["message_type"],
                    ciphertext=data["ciphertext"],
                    nonce=data["nonce"],
                    auth_tag=data["auth_tag"],
                    sender_ephemeral_public_key=data.get("sender_ephemeral_public_key"),
                    sender_copy_ciphertext=sender_copy.get("ciphertext"),
                    sender_copy_nonce=sender_copy.get("nonce"),
                    sender_copy_auth_tag=sender_copy.get("auth_tag"),
                    sender_copy_ephemeral_public_key=sender_copy.get("sender_ephemeral_public_key"),
                    algorithm=data["algorithm"],
                    sender_key_version=data["sender_key_version"],
                    receiver_key_version=data["receiver_key_version"],
                    client_message_id=client_message_id,
                    reply_to_message_id=data.get("reply_to_message_id"),
                    file_id_id=data.get("file_id"),
                )
        except IntegrityError:
            # Concurrent same-ID insert: re-apply the digest rules.
            if not client_message_id:
                raise
            existing = EncryptedMessage.objects.filter(
                sender_id=sender_id, client_message_id=client_message_id
            ).first()
            if existing is None:
                raise
            return _replay_or_conflict(
                existing, incoming_digest, None if existing.v3_request_digest else _private_stored_payload(existing)
            )

        # 5. wrapped keys + counters (created path only — replay never
        # rewrites key material or re-bumps)
        if data.get("file_id") and pending_keys:
            _write_pending_file_keys(message.file_id, pending_keys, sender_id)
        _record_message(conversation, message, active_members.filter(user_id=data["receiver_id"]))

        return _created_message(message, on_created)


# ── group send ────────────────────────────────────────────────────────────


def send_group_message(sender_id, data, *, enforce_file_conversation=True, pending_file_keys=None, session=None,
                       on_created=None):
    """Persist one group encrypted message with per-recipient copies."""
    payload = data
    data = validate_group_message(payload)
    client_message_id = data["client_message_id"]
    is_v3 = data["algorithm"] == V3_MESSAGE_ALGORITHM
    incoming_digest = _canonical_digest(data if is_v3 else _group_digest_payload(data))

    with transaction.atomic():
        try:
            conversation = Conversation.objects.select_for_update().get(
                pk=data["group_id"],
                type=Conversation.Type.GROUP,
                status=Conversation.Status.ACTIVE,
            )
        except Conversation.DoesNotExist as error:
            raise PayloadError("conversation_not_found", "Group conversation not found or unavailable.") from error

        active_members = ConversationMember.objects.filter(
            conversation=conversation,
            status=ConversationMember.Status.ACTIVE,
        )
        active_member_ids = set(active_members.values_list("user_id", flat=True))
        users = _lock_message_users(sender_id, active_member_ids)
        if sender_id not in active_member_ids:
            raise PayloadError("conversation_forbidden", "Cannot send in this group conversation.")
        if sender_id not in users or not users[sender_id].is_active:
            _reject("device_revoked")

        if BlockedUser.objects.filter(
            Q(blocker_id=sender_id, blocked_id__in=active_member_ids)
            | Q(blocked_id=sender_id, blocker_id__in=active_member_ids)
        ).exists():
            _reject("conversation_forbidden", "Blocked users cannot send messages to each other.")
        access = _check_sender_session(sender_id, session, is_v3=is_v3)

        # R-02: idempotency replay BEFORE membership_version/recipients checks
        # so an ACK-lost retry still finds its original confirmation even when
        # the membership changed in between. The digest guarantees the replay
        # carries the same logical content; the sender must currently be a
        # member (checked above) to touch the conversation at all.
        if client_message_id:
            existing = (
                GroupMessage.objects.filter(sender_id=sender_id, client_message_id=client_message_id)
                .prefetch_related("recipients")
                .first()
            )
            if existing is not None:
                return _replay_or_conflict(
                    existing, incoming_digest, None if existing.v3_request_digest else _group_stored_payload(existing)
                )

        if conversation.muted_until and conversation.muted_until > timezone.now():
            sender_role = active_members.filter(user_id=sender_id).values_list("role", flat=True).first()
            if sender_role not in (ConversationMember.Role.OWNER, ConversationMember.Role.ADMIN):
                raise PayloadError(
                    "group_muted", "This group is muted. Only owners and admins can send messages."
                )

        _check_protocol(data, active_member_ids)
        if len(active_member_ids) > max_group_active_members:
            raise PayloadError(
                "group_too_large", f"Active group members exceed limit {max_group_active_members}."
            )
        if data["membership_version"] != conversation.membership_version:
            raise PayloadError(
                "membership_conflict", "Group membership version changed. Refresh member list."
            )

        if is_v3:
            try:
                with transaction.atomic():
                    message = _write_v3_message(
                        conversation, data, sender_id, active_member_ids, access, incoming_digest, enforce_file_conversation,
                    )
            except IntegrityError:
                existing = (
                    GroupMessage.objects.filter(
                        sender_id=sender_id, client_message_id=client_message_id
                    ).first()
                    if client_message_id
                    else None
                )
                if existing is not None:
                    return _replay_or_conflict(
                        existing, incoming_digest,
                        None if existing.v3_request_digest else _group_stored_payload(existing),
                    )
                raise
            _record_message(conversation, message, active_members.exclude(user_id=sender_id))
            return _created_message(message, on_created)

        recipient_user_ids = {r["receiver_id"] for r in data["recipients"]}
        if recipient_user_ids != active_member_ids:
            raise PayloadError("recipients_mismatch", "Recipient list does not match active members.")

        if data["message_type"] == GroupMessage.MessageType.SYSTEM:
            raise PayloadError("invalid_payload", "System messages are reserved for the server.")
        if data["algorithm"] == authenticated_message_algorithm:
            for recipient in data["recipients"]:
                _validate_authenticated_encoding(recipient)
            _validate_authenticated_encoding(data["sender_copy"])
        pending_keys = _new_message_file_keys(
            data, payload.get("file_keys") if pending_file_keys is None else pending_file_keys,
        )
        receiver_versions = {r["receiver_id"]: r["receiver_key_version"] for r in data["recipients"]}
        _validate_message_key_versions(sender_id, data, receiver_versions)
        if data.get("file_id"):
            validate_attached_file(
                file_id=data["file_id"],
                sender_id=sender_id,
                conversation=conversation,
                message_type=data["message_type"],
                required_holder_ids=active_member_ids,
                enforce_conversation=enforce_file_conversation,
                pending_keys=pending_keys,
            )
            _validate_file_key_versions(data["file_id"], pending_keys, sender_id, data, receiver_versions)

        sender_copy = data.get("sender_copy") or {}
        try:
            # Savepoint, same rationale as the private path.
            with transaction.atomic():
                group_message = GroupMessage.objects.create(
                    conversation=conversation,
                    sender_id=sender_id,
                    message_type=data["message_type"],
                    algorithm=data["algorithm"],
                    client_message_id=client_message_id,
                    reply_to_message_id=data.get("reply_to_message_id"),
                    file_id_id=data.get("file_id"),
                    sender_copy_ciphertext=sender_copy.get("ciphertext"),
                    sender_copy_nonce=sender_copy.get("nonce"),
                    sender_copy_auth_tag=sender_copy.get("auth_tag"),
                    sender_copy_ephemeral_public_key=sender_copy.get("sender_ephemeral_public_key"),
                )
        except IntegrityError:
            if not client_message_id:
                raise
            existing = (
                GroupMessage.objects.filter(sender_id=sender_id, client_message_id=client_message_id)
                .prefetch_related("recipients")
                .first()
            )
            if existing is None:
                raise
            return _replay_or_conflict(
                existing, incoming_digest, None if existing.v3_request_digest else _group_stored_payload(existing)
            )

        GroupMessageRecipient.objects.bulk_create(
            [
                GroupMessageRecipient(
                    group_message=group_message,
                    receiver_id=r["receiver_id"],
                    ciphertext=r["ciphertext"],
                    nonce=r["nonce"],
                    auth_tag=r["auth_tag"],
                    algorithm=data["algorithm"],
                    sender_key_version=data["sender_key_version"],
                    receiver_key_version=r["receiver_key_version"],
                    sender_ephemeral_public_key=r.get("sender_ephemeral_public_key"),
                    membership_version=data["membership_version"],
                )
                for r in data["recipients"]
            ]
        )

        if data.get("file_id") and pending_keys:
            _write_pending_file_keys(group_message.file_id, pending_keys, sender_id)

        _record_message(conversation, group_message, active_members.exclude(user_id=sender_id))

        return _created_message(group_message, on_created)
