"""Test data for message-key and public-key API contracts."""

import base64
import hashlib

from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from accounts.models import UserPublicKey


def register_test_message_keys(*users):
    """Register the active v1 directory entries used by synthetic v2 sends."""
    UserPublicKey.objects.bulk_create([UserPublicKey(user=user, key_version=1) for user in users])


def wrapped_file_key_fixture(label):
    """Deterministic, distinct 32-byte stand-in for wrapped file key ciphertext."""
    return base64.b64encode(hashlib.sha256(label.encode("utf-8")).digest()).decode("ascii")


def public_key_der_fixture(curve=None):
    """Generate the DER SubjectPublicKeyInfo used by the browser protocol."""
    return ec.generate_private_key(curve or ec.SECP256R1()).public_key().public_bytes(
        Encoding.DER, PublicFormat.SubjectPublicKeyInfo
    )
