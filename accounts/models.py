from django.conf import settings
from django.db import models
from django.db.models.signals import post_save
from django.dispatch import receiver

# Imported for model registration; defined in its own module (login step task).
from .login_step_model import LoginStepEnrollment  # noqa: F401
from .group_command_model import GroupCommand  # noqa: F401
from .profile_command_model import ProfileCommand  # noqa: F401


class QRLoginChallenge(models.Model):
    """A short-lived approval bound to the browser that requested it."""

    browser_digest = models.CharField(max_length=64, unique=True)
    token_digest = models.CharField(max_length=64, unique=True)
    expires_at = models.DateTimeField(db_index=True)
    approved_user = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        null=True,
        blank=True,
        related_name='+',
    )
    approved_auth_hash = models.CharField(max_length=64, blank=True)


class UserProfile(models.Model):
    """
    Extended profile for Django's built-in User model.
    Supports nickname, avatar, and bio.
    """
    class UserType(models.TextChoices):
        USER = 'user', 'User'
        AGENT = 'agent', 'Agent'
        BOT = 'bot', 'Bot'

    user = models.OneToOneField(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name='profile',
    )
    user_type = models.CharField(
        max_length=10,
        choices=UserType.choices,
        default=UserType.USER,
    )
    nickname = models.CharField(max_length=100, blank=True)
    avatar = models.ImageField(upload_to='avatars/', blank=True, null=True)
    avatar_revision = models.PositiveBigIntegerField(default=0)
    profile_revision = models.PositiveBigIntegerField(default=0)
    bio = models.TextField(max_length=500, blank=True)
    verified_email = models.EmailField(blank=True, default='', editable=False)

    # P2 T29: extended profile fields
    phone_number = models.CharField(max_length=20, blank=True)
    location = models.CharField(max_length=100, blank=True)
    birthday = models.DateField(null=True, blank=True)

    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(
                fields=['verified_email'],
                condition=~models.Q(verified_email=''),
                name='accounts_unique_verified_email',
            ),
        ]

    def __str__(self):
        return self.nickname or self.user.get_short_name() or self.user.username


class EmailVerificationCode(models.Model):
    key = models.CharField(primary_key=True, max_length=64)
    nonce = models.CharField(max_length=32)
    digest = models.CharField(max_length=64)
    expires_at = models.DateTimeField(db_index=True)
    attempts_remaining = models.PositiveSmallIntegerField()


class UserPrivacySettings(models.Model):
    """
    Per-user privacy and security preferences (P2 T06).
    One-to-one with User; auto-created via post_save signal.
    """
    user = models.OneToOneField(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name='privacy_settings',
    )

    # ── Visibility: 'everyone' | 'contacts' | 'nobody' ──
    last_seen_visibility = models.CharField(max_length=20, default='everyone')
    profile_photo_visibility = models.CharField(max_length=20, default='everyone')
    phone_number_visibility = models.CharField(max_length=20, default='contacts')
    bio_visibility = models.CharField(max_length=20, default='everyone')
    forward_link_visibility = models.CharField(max_length=20, default='everyone')
    birthday_visibility = models.CharField(max_length=20, default='contacts')
    gifts_visibility = models.CharField(max_length=20, default='everyone')
    saved_music_visibility = models.CharField(max_length=20, default='everyone')

    # ── Permissions: 'everyone' | 'contacts' ──
    who_can_send_messages = models.CharField(max_length=20, default='contacts')
    who_can_voice_video_call = models.CharField(max_length=20, default='contacts')
    who_can_add_me_to_groups = models.CharField(max_length=20, default='everyone')

    # ── Auto-delete messages: 0=off, 1, 7, 30 days ──
    READ_TIMER_SECONDS = (0, 60, 3600, 86400, 604800)
    self_destruct_seconds = models.PositiveIntegerField(default=0)
    auto_delete_messages_days = models.PositiveSmallIntegerField(default=0)

    # ── UNIMPLEMENTED toggles (legacy columns, no migration allowed) ──
    # The fields below are stored only for backward compatibility with older
    # deployments.  NO server code reads them to change behaviour, so they
    # must not be presented as working options in any UI:
    #   * sensitive_content_filter      – no media filtering feature exists
    #   * passcode_lock_enabled/passcode – no passcode lock feature exists
    #   * two_step_verification_enabled – no 2SV flow exists
    #   * passkey_enabled               – no WebAuthn/passkey feature exists
    #   * login_email                   – stored string only, never verified
    #                                     and no mail is ever sent to it
    # Visibility columns without an enforcing feature (stored only):
    #   * forward_link_visibility – forwards never link back to the author
    #   * gifts_visibility        – no gifts feature exists
    #   * saved_music_visibility  – no saved-music feature exists
    #   * who_can_voice_video_call – no calling feature exists
    # See chat/views.py (_IMPLEMENTED_PRIVACY_FIELDS /
    # _UNIMPLEMENTED_PRIVACY_FIELDS) for the authoritative audit list.
    sensitive_content_filter = models.BooleanField(default=False)
    passcode_lock_enabled = models.BooleanField(default=False)
    two_step_verification_enabled = models.BooleanField(default=False)
    passkey_enabled = models.BooleanField(default=False)  # P2 T28 placeholder

    # ── Login email for two-step verification ──
    login_email = models.EmailField(blank=True, default='')

    # ── Passcode placeholder (P2 T28) ──
    passcode = models.CharField(max_length=128, blank=True, default='')

    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    def __str__(self):
        return f'PrivacySettings for {self.user.username}'


class BlockedUser(models.Model):
    """Tracks which users a user has blocked (P2 T06)."""
    blocker = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name='blocked_users',
    )
    blocked = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name='blocked_by',
    )
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(
                fields=['blocker', 'blocked'],
                name='unique_block',
            ),
        ]
        ordering = ['-created_at']

    def __str__(self):
        return f'{self.blocker.username} blocked {self.blocked.username}'


class UserStorageSettings(models.Model):
    """Per-user storage & auto-download preferences (P2 T05).

    Persisted in the database so settings survive session expiry and sync
    across the user's login sessions.  The `settings_json` field holds the
    full auto-download, file-size-limit, cache-retention and cache-max-size
    blob that the frontend reads and saves.
    """

    user = models.OneToOneField(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name='storage_settings',
    )
    settings_json = models.JSONField(default=dict)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    def __str__(self):
        return f'StorageSettings for {self.user.username}'


class UserNotificationSettings(models.Model):
    """Per-user notification preferences (P2 T23)."""

    user = models.OneToOneField(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name='notification_settings',
    )
    display_notifications = models.BooleanField(default=True)
    offline_notifications = models.BooleanField(default=True)
    all_accounts_notifications = models.BooleanField(default=True)
    notification_sound = models.CharField(max_length=100, default='default')
    volume = models.PositiveSmallIntegerField(default=80)
    message_sent_sound = models.CharField(max_length=100, default='default')
    private_chat_notifications = models.BooleanField(default=True)
    group_chat_notifications = models.BooleanField(default=True)
    channel_notifications = models.BooleanField(default=False)
    message_preview_private = models.BooleanField(default=True)
    message_preview_group = models.BooleanField(default=True)
    message_preview_channel = models.BooleanField(default=True)
    contact_join_notifications = models.BooleanField(default=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    def __str__(self):
        return f'NotificationSettings for {self.user.username}'


class UserGeneralSettings(models.Model):
    """Per-user appearance and general UI preferences."""

    user = models.OneToOneField(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name='general_settings',
    )
    settings_json = models.JSONField(default=dict)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    def __str__(self):
        return f'GeneralSettings for {self.user.username}'


class UserChatFolderSettings(models.Model):
    """Per-user chat folder layout and folder definitions."""

    user = models.OneToOneField(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name='chat_folder_settings',
    )
    settings_json = models.JSONField(default=dict)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    def __str__(self):
        return f'ChatFolderSettings for {self.user.username}'


class MultiAccountContext(models.Model):
    """Per-user multi-account context storage (P2 T35).

    Stores the user's local account-switching state so the frontend
    can remember which accounts the user has added on this device.
    """

    user = models.OneToOneField(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name='multi_account_context',
    )
    context_json = models.JSONField(default=dict)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    def __str__(self):
        return f'MultiAccountContext for {self.user.username}'


class FriendRequest(models.Model):
    """A friend request from one user to another."""

    class Status(models.TextChoices):
        PENDING = 'pending', 'Pending'
        ACCEPTED = 'accepted', 'Accepted'
        REJECTED = 'rejected', 'Rejected'

    sender = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name='sent_requests',
    )
    receiver = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name='received_requests',
    )
    status = models.CharField(
        max_length=10,
        choices=Status.choices,
        default=Status.PENDING,
    )
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ['-created_at']
        constraints = [
            models.UniqueConstraint(
                fields=['sender', 'receiver'],
                condition=models.Q(status='pending'),
                name='unique_pending_request',
            ),
        ]

    def __str__(self):
        return f'{self.sender} → {self.receiver} ({self.status})'


class Contact(models.Model):
    """
    Represents an established friendship between two users.
    The user who first created the contact is stored as `user`;
    the other party is `contact`.  Query both columns to find
    all contacts for a given user.
    """

    user = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name='contacts_initiated',
    )
    contact = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name='contacts_received',
    )
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ['-created_at']
        constraints = [
            models.UniqueConstraint(
                fields=['user', 'contact'],
                name='unique_contact_pair',
            ),
        ]

    def __str__(self):
        return f'{self.user} ↔ {self.contact}'


class UserPublicKey(models.Model):
    """
    Stores a user's ECDH P-256 identity public key with multi-version
    history. Older versions stay in the table (`is_active=False`) so that
    historical ciphertexts remain decryptable after a key rotation.
    Private keys NEVER leave the client.
    """

    ALGORITHM_ECDH_P256 = 'ECDH-P256'

    user = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name='public_keys',
    )
    identity_public_key = models.TextField()
    key_fingerprint = models.CharField(max_length=64, db_index=True)
    algorithm = models.CharField(max_length=50, default=ALGORITHM_ECDH_P256)
    key_version = models.PositiveIntegerField()
    is_active = models.BooleanField(default=True, db_index=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(
                fields=['user', 'key_version'],
                name='unique_user_public_key_version',
            ),
        ]
        indexes = [
            models.Index(fields=['user', 'is_active']),
        ]
        ordering = ['-key_version']

    def __str__(self):
        return f'{self.user.username} key v{self.key_version}'


# ── P2 T38: Key trust verification ─────────────────────────────────


class KeyTrust(models.Model):
    """Tracks whether a user has verified a contact's public key (T38).

    Trust is per-user, per-contact, per-key-fingerprint — when a contact
    rotates their key, the old trust record is preserved for audit and the
    new key starts as untrusted until verified again.
    """

    class TrustStatus(models.TextChoices):
        UNTRUSTED = "untrusted", "Untrusted"
        TRUSTED = "trusted", "Trusted"
        VERIFIED = "verified", "Verified"

    user = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="key_trusts",
    )
    contact = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="key_trusted_by",
    )
    key_fingerprint = models.CharField(max_length=64)
    key_version = models.PositiveIntegerField()
    trust_status = models.CharField(
        max_length=20,
        choices=TrustStatus.choices,
        default=TrustStatus.UNTRUSTED,
    )
    verified_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(
                fields=["user", "contact", "key_fingerprint"],
                name="unique_key_trust",
            ),
        ]
        indexes = [
            models.Index(fields=["user", "contact"]),
            models.Index(fields=["contact", "key_fingerprint"]),
        ]
        ordering = ["-created_at"]

    def __str__(self):
        return f"User #{self.user_id} trusts {self.contact.username} key {self.key_fingerprint[:12]}"


class KeyVerificationRequest(models.Model):
    """Two-party confirmation flow for trusting the current E2EE keys."""

    class Status(models.TextChoices):
        PENDING = "pending", "Pending"
        ACCEPTED = "accepted", "Accepted"
        DECLINED = "declined", "Declined"
        EXPIRED = "expired", "Expired"
        CANCELLED = "cancelled", "Cancelled"

    requester = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="key_verification_requests_sent",
    )
    responder = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="key_verification_requests_received",
    )
    requester_key_fingerprint = models.CharField(max_length=64)
    requester_key_version = models.PositiveIntegerField()
    responder_key_fingerprint = models.CharField(max_length=64)
    responder_key_version = models.PositiveIntegerField()
    status = models.CharField(
        max_length=20,
        choices=Status.choices,
        default=Status.PENDING,
    )
    responded_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        indexes = [
            models.Index(fields=["requester", "responder", "status"]),
            models.Index(fields=["responder", "status"]),
        ]
        ordering = ["-created_at"]

    def __str__(self):
        return f"Key verification #{self.pk}: {self.requester_id} -> {self.responder_id} ({self.status})"


# ── Signal: auto-create UserProfile on user creation (T27) ─────────


@receiver(post_save, sender=settings.AUTH_USER_MODEL)
def create_user_profile(sender, instance, created, **kwargs):
    """Ensure every new user gets the account-owned companion records."""
    if created:
        UserProfile.objects.get_or_create(user=instance)
        UserPrivacySettings.objects.get_or_create(user=instance)
        UserStorageSettings.objects.get_or_create(user=instance)
        UserGeneralSettings.objects.get_or_create(user=instance)
        UserChatFolderSettings.objects.get_or_create(user=instance)


# Group and GroupMember have been consolidated into chat.Conversation
# and chat.ConversationMember.  See T22 for rationale.


# ── Profile sync event (P2 T39) ──────────────────────────────────

class UserProfileUpdateLog(models.Model):
    """Timestamped record of profile updates for sync notifications."""

    user = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name='profile_updates',
    )
    updated_fields = models.JSONField(default=list)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ['-created_at']
        indexes = [
            models.Index(fields=['user', '-created_at']),
        ]

    def __str__(self):
        return f'ProfileUpdate #{self.id} for {self.user.username}'


# ── Profile update signal (P2 T39) ────────────────────────────────


@receiver(post_save, sender=UserProfile)
def log_profile_update(sender, instance, created, **kwargs):
    """Log profile updates for sync notifications (skip initial creation)."""
    if created:
        return
    UserProfileUpdateLog.objects.create(user=instance.user, updated_fields=[])

# E2EE v3 key management. Secret payloads are client ciphertexts.
class UserKeyVault(models.Model):
    class Mode(models.TextChoices):
        COMPAT = 'v3_enrolled_compat'
        ENFORCED = 'v3_enforced'

    user = models.OneToOneField(settings.AUTH_USER_MODEL, on_delete=models.CASCADE)
    account_mode = models.CharField(max_length=24, choices=Mode, default=Mode.COMPAT)
    vault_version = models.PositiveBigIntegerField(default=1)
    synced_compat_key_version = models.PositiveIntegerField(null=True, blank=True)
    synced_compat_vault_version = models.PositiveBigIntegerField(null=True, blank=True)
    vmk_epoch = models.PositiveBigIntegerField(default=1)
    pin_slot_version = models.PositiveBigIntegerField(default=0)
    used_slot_salts = models.JSONField(default=list)
    ciphertext = models.TextField()
    # Hash-indexed, expiring grants, mutable only while holding the owner row lock.
    unlock_grants = models.JSONField(default=dict)


class UserRootKeyEnvelope(models.Model):
    user = models.OneToOneField(settings.AUTH_USER_MODEL, on_delete=models.CASCADE)
    root_version = models.PositiveBigIntegerField(default=1)
    root_wrap_version = models.PositiveBigIntegerField(default=1)
    ciphertext = models.TextField()


class UserKeyVaultSlot(models.Model):
    class Type(models.TextChoices):
        PIN = 'passphrase_pin'
        RECOVERY = 'recovery_key'

    user = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE)
    slot_type = models.CharField(max_length=16, choices=Type)
    slot_version = models.PositiveBigIntegerField()
    kdf_salt = models.CharField(max_length=24)
    verifier_digest = models.CharField(max_length=64)
    seal_key_id = models.CharField(max_length=64)
    sealed_payload = models.TextField()
    failed_attempts = models.PositiveSmallIntegerField(default=0)
    locked_until = models.DateTimeField(null=True)
    frozen = models.BooleanField(default=False)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['user', 'slot_type'], name='vault_slot_type_unique'),
        ]


class UserCrossSigningKey(models.Model):
    class Kind(models.TextChoices):
        MASTER = 'MSK'
        SELF = 'SSK'
        USER = 'USK'

    user = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE)
    kind = models.CharField(max_length=3, choices=Kind)
    key_version = models.PositiveBigIntegerField()
    root_version = models.PositiveBigIntegerField()
    public_spki = models.TextField()
    master_signature = models.TextField(blank=True)
    is_active = models.BooleanField(default=True)
    superseded_at = models.DateTimeField(null=True)
    last_valid_single_message_id = models.PositiveBigIntegerField(null=True)
    last_valid_group_message_id = models.PositiveBigIntegerField(null=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['user', 'kind', 'key_version'], name='cross_signing_version_unique'),
            models.UniqueConstraint(fields=['user', 'kind'], condition=models.Q(is_active=True),
                                    name='cross_signing_active_unique'),
        ]


class UserDevice(models.Model):
    class StorageMode(models.TextChoices):
        PERSISTENT = 'persistent'
        MEMORY_ONLY = 'memory_only'

    user = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE)
    device_id = models.CharField(max_length=128)
    device_name = models.CharField(max_length=100, blank=True)
    device_enc_public_spki = models.TextField()
    device_sign_public_spki = models.TextField()
    vmk_storage_mode = models.CharField(max_length=12, choices=StorageMode)
    requires_fresh_unlock = models.BooleanField(default=False)
    is_revoked = models.BooleanField(default=False)
    created_at = models.DateTimeField(auto_now_add=True)
    revoked_at = models.DateTimeField(null=True)
    last_valid_single_message_id = models.PositiveBigIntegerField(null=True)
    last_valid_group_message_id = models.PositiveBigIntegerField(null=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['user', 'device_id'], name='e2ee_device_id_unique'),
            models.CheckConstraint(condition=models.Q(vmk_storage_mode__in=['persistent', 'memory_only']),
                                   name='e2ee_device_storage_mode_valid'),
        ]


class UserDeviceCertificate(models.Model):
    device = models.ForeignKey(UserDevice, on_delete=models.CASCADE, related_name='certificates')
    ssk = models.ForeignKey(UserCrossSigningKey, on_delete=models.CASCADE)
    ssk_signature = models.TextField()
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['device', 'ssk'], name='device_certificate_generation_unique'),
        ]


class UserDeviceSession(models.Model):
    device = models.ForeignKey(UserDevice, on_delete=models.CASCADE, related_name='sessions')
    session_key = models.CharField(max_length=40, unique=True)
    is_vmk_unlocked = models.BooleanField(default=False)
    created_at = models.DateTimeField(auto_now_add=True)


class UserBackupKey(models.Model):
    user = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE)
    backup_epoch = models.PositiveBigIntegerField()
    public_spki = models.TextField()
    ssk = models.ForeignKey(UserCrossSigningKey, on_delete=models.CASCADE)
    ssk_signature = models.TextField()
    is_active = models.BooleanField(default=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['user', 'backup_epoch'], name='backup_key_epoch_unique'),
            models.UniqueConstraint(fields=['user'], condition=models.Q(is_active=True), name='backup_key_active_unique'),
        ]


class UserDeviceVmkWrap(models.Model):
    device = models.ForeignKey(UserDevice, on_delete=models.CASCADE, related_name='vmk_wraps')
    sender_certificate = models.ForeignKey(UserDeviceCertificate, on_delete=models.CASCADE)
    vmk_epoch = models.PositiveBigIntegerField()
    wrapped_vmk = models.TextField()
    expires_at = models.DateTimeField(db_index=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=['device', 'vmk_epoch'], name='device_vmk_wrap_epoch_unique'),
        ]


class DevicePairingSession(models.Model):
    class Status(models.TextChoices):
        STARTED = 'started'
        ACCEPTED = 'accepted'
        KEYED = 'keyed'
        MAC = 'mac'
        COMPLETE = 'complete'
        CONSUMED = 'consumed'
        CANCELLED = 'cancelled'
        EXPIRED = 'expired'

    session_id = models.CharField(max_length=64, primary_key=True)
    user = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE)
    initiator_session_key = models.CharField(max_length=40)
    approver_session_key = models.CharField(max_length=40, blank=True)
    approver_device = models.ForeignKey(UserDevice, on_delete=models.CASCADE, null=True)
    status = models.CharField(max_length=12, choices=Status, default=Status.STARTED)
    root_version = models.PositiveBigIntegerField()
    vmk_epoch = models.PositiveBigIntegerField()
    exchange = models.JSONField(default=dict)
    delivery = models.JSONField(default=dict)
    expires_at = models.DateTimeField(db_index=True)


def may_see_avatar(viewer_id, target):
    if not viewer_id or not target.pk or not target.is_active:
        return False
    if viewer_id == target.pk:
        return True
    visibility = UserPrivacySettings.objects.filter(user=target).values_list(
        'profile_photo_visibility', flat=True,
    ).first()
    if visibility == 'contacts':
        return Contact.objects.filter(
            models.Q(user_id=viewer_id, contact=target) |
            models.Q(user=target, contact_id=viewer_id)
        ).exists()
    return visibility == 'everyone'


def shared_avatar_members(viewer_id):
    from chat.models import Conversation, ConversationMember

    active = ConversationMember.objects.filter(
        status=ConversationMember.Status.ACTIVE, conversation__status=Conversation.Status.ACTIVE,
    )
    return active.filter(conversation_id__in=active.filter(user_id=viewer_id).values('conversation_id'))


def is_avatar_peer(viewer_id, target_id):
    """Only these viewers receive revocations and can revalidate through peer GET."""
    return bool(viewer_id and target_id) and (
        viewer_id == target_id or Contact.objects.filter(
            models.Q(user_id=viewer_id, contact_id=target_id) |
            models.Q(user_id=target_id, contact_id=viewer_id)
        ).exists() or shared_avatar_members(viewer_id).filter(user_id=target_id).exists()
    )


def authorized_avatar_url(viewer_id, target):
    profile = getattr(target, 'profile', None)
    if (profile and profile.avatar and is_avatar_peer(viewer_id, target.pk)
            and may_see_avatar(viewer_id, target)):
        # The invalidation service needs the former audience as well as the
        # current relationship graph when access is later revoked.
        from .avatar_events import remember_avatar_viewer
        if not remember_avatar_viewer(target.pk, viewer_id):
            return ''
        return f'{profile.avatar.url}?t={profile.avatar_revision}'
    return ''
