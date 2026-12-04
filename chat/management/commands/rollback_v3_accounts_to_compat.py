import getpass
import json

from django.contrib.auth import get_user_model
from django.core.management.base import BaseCommand, CommandError
from django.db import transaction

from accounts import e2ee_crypto as crypto
from accounts.e2ee_vault import broadcast
from accounts.models import UserKeyVault, UserPublicKey
from chat.models import AdminOperationLog


class Command(BaseCommand):
    help = "Roll back specified v3-enforced accounts to Vault-managed compatibility mode."

    def add_arguments(self, parser):
        parser.add_argument("user_ids", type=int, nargs="+")
        parser.add_argument("--reason", required=True)

    @transaction.atomic
    def handle(self, *args, **options):
        user_ids = sorted(set(options["user_ids"]))
        reason = options["reason"].strip()
        if not reason or any(not 0 < user_id < 2**63 for user_id in user_ids):
            raise CommandError("Specify valid user IDs and an audit reason.")
        users = get_user_model().objects.select_for_update().filter(pk__in=user_ids).order_by("pk")
        if list(users.values_list("pk", flat=True)) != user_ids:
            raise CommandError("One or more requested accounts do not exist.")
        for user_id in user_ids:
            vault = UserKeyVault.objects.filter(user_id=user_id, account_mode=UserKeyVault.Mode.ENFORCED).first()
            if vault is None:
                raise CommandError(f"User {user_id} is not v3_enforced.")
            try:
                key = UserPublicKey.objects.get(user_id=user_id, is_active=True)
                if key.algorithm != UserPublicKey.ALGORITHM_ECDH_P256 or len(crypto.decode64(vault.ciphertext)) < 28:
                    raise ValueError
                crypto.public_key(key.identity_public_key)
                fingerprint = crypto.sha256(crypto.decode64(key.identity_public_key)).hex()
                if fingerprint != key.key_fingerprint.lower():
                    raise ValueError
            except (ValueError, UserPublicKey.DoesNotExist, UserPublicKey.MultipleObjectsReturned) as error:
                raise CommandError(f"User {user_id} has no valid Vault-managed compatibility key.") from error
            if (key.key_version != vault.synced_compat_key_version
                    or vault.synced_compat_vault_version != vault.vault_version):
                raise CommandError(
                    f"User {user_id} must sync the active compatibility key to the current Vault before rollback."
                )
            vault.account_mode = UserKeyVault.Mode.COMPAT
            vault.save(update_fields=["account_mode"])
            AdminOperationLog.objects.create(
                action=AdminOperationLog.Action.ROLLBACK_V3, target_type="user", target_id=user_id,
                details=json.dumps({
                    "actor": getpass.getuser(), "reason": reason, "compat_key_version": key.key_version,
                    "vault_version": vault.vault_version, "from": UserKeyVault.Mode.ENFORCED, "to": vault.account_mode,
                }, ensure_ascii=False),
            )
            broadcast(user_id, "vault.updated", {
                "vault_version": vault.vault_version, "vmk_epoch": vault.vmk_epoch,
                "account_mode": vault.account_mode, "compat_rollback": True,
            })
        self.stdout.write(f"Rolled back {len(user_ids)} account(s) to v3_enrolled_compat.")
