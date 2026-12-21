import base64
import hashlib

from cryptography.fernet import Fernet, InvalidToken
from django.conf import settings
from django.db import models


class Conversation(models.Model):
    """Unified conversation table for both private and group chats."""

    class Type(models.TextChoices):
        SINGLE = "single", "Private Chat"
        GROUP = "group", "Group Chat"

    class Status(models.TextChoices):
        ACTIVE = "active", "Active"
        ARCHIVED = "archived", "Archived"
        DELETED = "deleted", "Deleted"

    type = models.CharField(max_length=20, choices=Type.choices)
    name = models.CharField(max_length=100, blank=True, help_text="Group chat name; empty for private chats.")
    avatar = models.CharField(max_length=255, blank=True, help_text="Group avatar URL.")
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        related_name="created_conversations",
    )
    last_message_at = models.DateTimeField(null=True, blank=True)
    last_message_id = models.IntegerField(null=True, blank=True)
    membership_version = models.IntegerField(default=1)
    status = models.CharField(
        max_length=20, choices=Status.choices, default=Status.ACTIVE
    )
    # T27: Auto-delete messages — global default for the conversation (seconds)
    auto_delete_seconds = models.PositiveIntegerField(
        null=True, blank=True,
        help_text="Auto-delete messages after N seconds. NULL means disabled.",
    )
    # T37: Group mute
    muted_until = models.DateTimeField(null=True, blank=True)
    # T34: monotonically increasing per-conversation sync sequence. Allocated
    # inside the send transaction while the conversation row is locked, so
    # sequences are dense and gap-free per conversation.
    sync_sequence = models.PositiveBigIntegerField(default=0)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        indexes = [
            models.Index(fields=["type"]),
            models.Index(fields=["last_message_at"]),
        ]

    def __str__(self):
        return f"Conversation #{self.id} ({self.get_type_display()})"


class ConversationEvent(models.Model):
    """Durable per-conversation sync event (P4 T34).

    One row per committed conversation mutation that clients must learn
    about. Personal deletions are projected to their owner only.
    Stores references and metadata — never plaintext or ciphertext.

    ``sequence`` is unique per conversation and allocated by the messaging
    service under the conversation row lock.
    """

    class Kind(models.TextChoices):
        MESSAGE = "message", "Message"
        RECALLED = "recalled", "Recalled"
        DELETED = "deleted", "Deleted"

    target_user = models.ForeignKey(
        settings.AUTH_USER_MODEL, null=True, blank=True, on_delete=models.SET_NULL, related_name="+"
    )

    conversation = models.ForeignKey(
        Conversation, on_delete=models.CASCADE, related_name="events"
    )
    sequence = models.PositiveBigIntegerField()
    kind = models.CharField(max_length=20, choices=Kind.choices, default=Kind.MESSAGE)
    message_type = models.CharField(max_length=20, null=True, blank=True)
    message_id = models.IntegerField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(
                fields=["conversation", "sequence"],
                name="unique_conversation_event_sequence",
            )
        ]
        indexes = [
            models.Index(fields=["conversation", "sequence"]),
        ]

    def __str__(self):
        return f"Event #{self.sequence} of Conversation #{self.conversation_id} ({self.kind})"


class ConversationMember(models.Model):
    """Membership relationship between conversations and users."""

    class Role(models.TextChoices):
        OWNER = "owner", "Owner"
        ADMIN = "admin", "Admin"
        MEMBER = "member", "Member"

    class Status(models.TextChoices):
        ACTIVE = "active", "Active"
        LEFT = "left", "Left"
        REMOVED = "removed", "Removed"
        MUTED = "muted", "Muted"

    conversation = models.ForeignKey(
        Conversation, on_delete=models.CASCADE, related_name="members"
    )
    user = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="conversation_memberships",
    )
    role = models.CharField(
        max_length=20, choices=Role.choices, default=Role.MEMBER
    )
    joined_at = models.DateTimeField(auto_now_add=True)
    left_at = models.DateTimeField(null=True, blank=True)
    status = models.CharField(
        max_length=20, choices=Status.choices, default=Status.ACTIVE
    )
    unread_count = models.IntegerField(default=0)
    last_read_message_id = models.IntegerField(null=True, blank=True)
    # T19 per-user conversation state
    is_pinned = models.BooleanField(default=False)
    muted_until = models.DateTimeField(null=True, blank=True)
    archived_at = models.DateTimeField(null=True, blank=True)
    hidden_at = models.DateTimeField(null=True, blank=True)
    cleared_at = models.DateTimeField(null=True, blank=True)
    # T27: Per-conversation auto-delete override (seconds, null = inherit global)
    auto_delete_seconds = models.PositiveIntegerField(
        null=True, blank=True,
        help_text="Per-conversation auto-delete override in seconds.",
    )

    class Meta:
        constraints = [
            models.UniqueConstraint(
                fields=["conversation", "user"],
                name="unique_conversation_member",
            )
        ]
        indexes = [
            models.Index(fields=["conversation_id"]),
            models.Index(fields=["user_id"]),
            models.Index(fields=["conversation_id", "status"]),
            models.Index(fields=["user", "hidden_at", "is_pinned"]),
            models.Index(fields=["user", "archived_at"]),
        ]

    def __str__(self):
        return f"Member #{self.user_id} in Conversation #{self.conversation_id}"


class GroupInvitation(models.Model):
    """Two-step invitation workflow for adding users to existing groups."""

    class Status(models.TextChoices):
        PENDING_ADMIN = "pending_admin", "Pending Admin Approval"
        PENDING_INVITEE = "pending_invitee", "Pending Invitee Approval"
        ACCEPTED = "accepted", "Accepted"
        REJECTED = "rejected", "Rejected"
        CANCELLED = "cancelled", "Cancelled"

    conversation = models.ForeignKey(
        Conversation, on_delete=models.CASCADE, related_name="group_invitations"
    )
    inviter = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="sent_group_invitations",
    )
    invitee = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="received_group_invitations",
    )
    status = models.CharField(
        max_length=20, choices=Status.choices, default=Status.PENDING_ADMIN
    )
    reviewed_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="reviewed_group_invitations",
    )
    reviewed_at = models.DateTimeField(null=True, blank=True)
    responded_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(
                fields=["conversation", "invitee"],
                condition=models.Q(status__in=["pending_admin", "pending_invitee"]),
                name="unique_pending_group_invitation",
            )
        ]
        indexes = [
            models.Index(fields=["conversation", "status"]),
            models.Index(fields=["invitee", "status"]),
            models.Index(fields=["inviter", "status"]),
        ]

    def __str__(self):
        return f"Invite #{self.id}: user #{self.invitee_id} to group #{self.conversation_id}"


V3_MESSAGE_ALGORITHM = "HPKE-Auth-P256-MEK-v3"


class EncryptedMessage(models.Model):
    """Private chat encrypted message. NO plaintext fields allowed."""

    class MessageType(models.TextChoices):
        TEXT = "text", "Text"
        IMAGE = "image", "Image"
        FILE = "file", "File"
        STICKER = "sticker", "Sticker"
        SYSTEM = "system", "System"

    class Status(models.TextChoices):
        SENT = "sent", "Sent"
        DELIVERED = "delivered", "Delivered"
        READ = "read", "Read"
        DELETED = "deleted", "Deleted"
        FAILED = "failed", "Failed"
        RECALLED = "recalled", "Recalled"

    conversation = models.ForeignKey(
        Conversation, on_delete=models.CASCADE, related_name="messages"
    )
    sender = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="sent_messages",
    )
    receiver = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="received_messages",
    )
    message_type = models.CharField(
        max_length=20, choices=MessageType.choices, default=MessageType.TEXT
    )
    ciphertext = models.TextField(null=True, blank=True)
    nonce = models.CharField(max_length=64, null=True, blank=True)
    auth_tag = models.CharField(max_length=64, null=True, blank=True)
    sender_ephemeral_public_key = models.TextField(null=True, blank=True)
    sender_copy_ciphertext = models.TextField(null=True, blank=True)
    sender_copy_nonce = models.CharField(max_length=64, null=True, blank=True)
    sender_copy_auth_tag = models.CharField(max_length=64, null=True, blank=True)
    sender_copy_ephemeral_public_key = models.TextField(null=True, blank=True)
    algorithm = models.CharField(max_length=50)
    sender_device_id = models.CharField(max_length=128, null=True, blank=True)
    sender_msk_version = models.PositiveBigIntegerField(null=True, blank=True)
    sender_ssk_version = models.PositiveBigIntegerField(null=True, blank=True)
    body_signature = models.CharField(max_length=88, null=True, blank=True)
    body_file_id = models.PositiveBigIntegerField(default=0)
    v3_request_digest = models.CharField(max_length=64, blank=True)
    sender_key_version = models.IntegerField(null=True, blank=True)
    receiver_key_version = models.IntegerField(null=True, blank=True)
    client_message_id = models.CharField(max_length=64, null=True, blank=True)
    reply_to_message_id = models.BigIntegerField(null=True, blank=True, help_text="ID of the message being replied to.")
    # Personal visibility deadline, fixed by the first read receipt.
    read_expires_at = models.DateTimeField(null=True, blank=True)
    status = models.CharField(
        max_length=20, choices=Status.choices, default=Status.SENT
    )
    recalled_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)
    file_id = models.ForeignKey(
        "EncryptedFile",
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="private_messages",
    )
    deleted_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        indexes = [
            models.Index(fields=["conversation_id", "created_at"]),
            models.Index(fields=["sender_id"]),
            models.Index(fields=["receiver_id"]),
            models.Index(fields=["status"]),
            models.Index(fields=["conversation_id", "id"]),
        ]
        constraints = [
            models.UniqueConstraint(
                fields=["sender", "client_message_id"],
                name="unique_client_private_message",
                condition=models.Q(client_message_id__isnull=False),
            ),
        ]

    def __str__(self):
        return f"Message #{self.id} from #{self.sender_id} to #{self.receiver_id}"


class GroupMessage(models.Model):
    """Logical group message, with a shared body for v3."""

    class MessageType(models.TextChoices):
        TEXT = "text", "Text"
        IMAGE = "image", "Image"
        FILE = "file", "File"
        STICKER = "sticker", "Sticker"
        SYSTEM = "system", "System"

    class Status(models.TextChoices):
        ACTIVE = "active", "Active"
        DELETED = "deleted", "Deleted"
        RECALLED = "recalled", "Recalled"

    conversation = models.ForeignKey(
        Conversation, on_delete=models.CASCADE, related_name="group_messages"
    )
    sender = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="sent_group_messages",
    )
    message_type = models.CharField(
        max_length=20, choices=MessageType.choices, default=MessageType.TEXT
    )
    client_message_id = models.CharField(max_length=64, null=True, blank=True)
    algorithm = models.CharField(max_length=50, blank=True, default="")
    body_ciphertext = models.TextField(null=True, blank=True)
    body_nonce = models.CharField(max_length=64, null=True, blank=True)
    body_auth_tag = models.CharField(max_length=64, null=True, blank=True)
    body_signature = models.CharField(max_length=88, null=True, blank=True)
    body_file_id = models.PositiveBigIntegerField(default=0)
    v3_request_digest = models.CharField(max_length=64, blank=True)
    sender_device_id = models.CharField(max_length=128, null=True, blank=True)
    sender_msk_version = models.PositiveBigIntegerField(null=True, blank=True)
    sender_ssk_version = models.PositiveBigIntegerField(null=True, blank=True)
    reply_to_message_id = models.BigIntegerField(null=True, blank=True, help_text="ID of the message being replied to.")
    status = models.CharField(
        max_length=20, choices=Status.choices, default=Status.ACTIVE
    )
    recalled_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)
    file_id = models.ForeignKey(
        "EncryptedFile",
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="group_messages",
    )
    # sender_copy so the sender's other devices can decrypt their own group messages
    sender_copy_ciphertext = models.TextField(null=True, blank=True)
    sender_copy_nonce = models.CharField(max_length=64, null=True, blank=True)
    sender_copy_auth_tag = models.CharField(max_length=64, null=True, blank=True)
    sender_copy_ephemeral_public_key = models.TextField(null=True, blank=True)

    class Meta:
        indexes = [
            models.Index(fields=["conversation_id", "created_at"]),
            models.Index(fields=["sender_id"]),
        ]
        constraints = [
            models.UniqueConstraint(
                fields=["sender", "client_message_id"],
                name="unique_client_group_message",
                condition=models.Q(client_message_id__isnull=False),
            ),
        ]

    def __str__(self):
        return f"GroupMessage #{self.id} in Conversation #{self.conversation_id}"


class GroupMessageRecipient(models.Model):
    """Per-recipient encrypted copy of a group message."""

    class Status(models.TextChoices):
        SENT = "sent", "Sent"
        DELIVERED = "delivered", "Delivered"
        READ = "read", "Read"
        FAILED = "failed", "Failed"
        RECALLED = "recalled", "Recalled"

    group_message = models.ForeignKey(
        GroupMessage, on_delete=models.CASCADE, related_name="recipients"
    )
    receiver = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="group_message_copies",
    )
    ciphertext = models.TextField(null=True, blank=True)
    nonce = models.CharField(max_length=64, null=True, blank=True)
    auth_tag = models.CharField(max_length=64, null=True, blank=True)
    algorithm = models.CharField(max_length=50)
    sender_key_version = models.IntegerField(null=True, blank=True)
    receiver_key_version = models.IntegerField(null=True, blank=True)
    sender_ephemeral_public_key = models.TextField(null=True, blank=True)
    membership_version = models.IntegerField(null=True, blank=True)
    # Personal visibility deadline, fixed by the first read receipt.
    read_expires_at = models.DateTimeField(null=True, blank=True)
    status = models.CharField(
        max_length=20, choices=Status.choices, default=Status.SENT
    )
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(
                fields=["group_message", "receiver"],
                name="unique_group_message_recipient",
            )
        ]
        indexes = [
            models.Index(fields=["receiver_id", "created_at"]),
            models.Index(fields=["group_message_id"]),
        ]

    def __str__(self):
        return f"Recipient #{self.receiver_id} for GroupMessage #{self.group_message_id}"


# ── T21: Per-user message deletion tracking ────────────────────────


class UserMessageDeletion(models.Model):
    """Tracks messages a user has hidden from their own view (T20/T21).

    Messages are never hard-deleted; this record filters them from the
    requesting user's message history queries.
    """

    class MessageType(models.TextChoices):
        PRIVATE = "private", "Private"
        GROUP = "group", "Group"

    user = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="message_deletions",
    )
    conversation = models.ForeignKey(
        Conversation, on_delete=models.CASCADE, related_name="user_deletions",
    )
    message_type = models.CharField(
        max_length=10, choices=MessageType.choices,
    )
    message_id = models.PositiveIntegerField()
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(
                fields=["user", "message_type", "message_id"],
                name="unique_user_message_deletion",
            ),
        ]
        indexes = [
            models.Index(fields=["user", "message_type", "message_id"]),
            models.Index(fields=["conversation", "user"]),
        ]

    def __str__(self):
        return f"User #{self.user_id} deleted {self.message_type} msg #{self.message_id}"


# ── T22: User presence / online status ──────────────────────────────


class ChatReport(models.Model):
    """A user-submitted report for a conversation."""

    class Reason(models.TextChoices):
        SPAM = "spam", "Spam"
        HARASSMENT = "harassment", "Harassment"
        ATTACK = "attack", "Personal Attack"
        ILLEGAL = "illegal", "Illegal Content"
        OTHER = "other", "Other"

    reporter = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="chat_reports",
    )
    conversation = models.ForeignKey(
        Conversation,
        on_delete=models.CASCADE,
        related_name="reports",
    )
    reason = models.CharField(
        max_length=32,
        choices=Reason.choices,
        default=Reason.OTHER,
    )
    details = models.TextField(blank=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        indexes = [
            models.Index(fields=["conversation", "created_at"]),
            models.Index(fields=["reporter", "created_at"]),
        ]

    def __str__(self):
        return f"Report #{self.id} by #{self.reporter_id} on conversation #{self.conversation_id}"


class UserPresence(models.Model):
    """Tracks user online status and last-seen timestamp (T22)."""

    class Status(models.TextChoices):
        ONLINE = "online", "Online"
        AWAY = "away", "Away"
        BUSY = "busy", "Busy"
        OFFLINE = "offline", "Offline"

    class Visibility(models.TextChoices):
        EVERYONE = "everyone", "Everyone"
        CONTACTS = "contacts", "Contacts Only"
        NOBODY = "nobody", "Nobody"

    user = models.OneToOneField(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="presence",
    )
    is_online = models.BooleanField(default=False)
    last_seen = models.DateTimeField(null=True, blank=True)
    status = models.CharField(
        max_length=20, choices=Status.choices, default=Status.ONLINE,
    )
    presence_visibility = models.CharField(
        max_length=20, choices=Visibility.choices, default=Visibility.EVERYONE,
    )
    updated_at = models.DateTimeField(auto_now=True)

    def __str__(self):
        return f"{self.user.username} is {self.get_status_display()}"


# ── Admin audit log (T31) ─────────────────────────────────────────


class AdminOperationLog(models.Model):
    """Timestamped record of sensitive admin actions for audit."""

    class Action(models.TextChoices):
        ACTIVATE_USER = "activate_user", "Activate User"
        DEACTIVATE_USER = "deactivate_user", "Deactivate User"
        DELETE_GROUP = "delete_group", "Delete Group"
        DELETE_MESSAGE = "delete_message", "Delete Message"
        ROLLBACK_V3 = "rollback_v3_accounts_to_compat", "Roll back v3 account to compatibility mode"

    admin = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        related_name="admin_actions",
    )
    action = models.CharField(max_length=30, choices=Action.choices)
    target_type = models.CharField(max_length=50)
    target_id = models.IntegerField()
    details = models.TextField(blank=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["-created_at"]
        indexes = [
            models.Index(fields=["admin_id", "-created_at"]),
            models.Index(fields=["action"]),
        ]

    def __str__(self):
        return f"AdminOp #{self.id}: {self.get_action_display()} by {self.admin}"


# ── T37: Group announcement ─────────────────────────────────────────


class GroupAnnouncement(models.Model):
    """Pinned group announcement. Only one active per group at a time."""

    conversation = models.ForeignKey(
        Conversation, on_delete=models.CASCADE, related_name="announcements",
    )
    author = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="group_announcements",
    )
    content = models.TextField()
    is_active = models.BooleanField(default=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        ordering = ["-created_at"]
        indexes = [
            models.Index(fields=["conversation", "is_active"]),
        ]

    def __str__(self):
        return f"Announcement #{self.id} in Conversation #{self.conversation_id}"


# ── Encrypted File Transfer ───────────────────────────────────────


class EncryptedFile(models.Model):
    """Encrypted file uploaded by a user. Server never sees plaintext."""

    class MessageKind(models.TextChoices):
        IMAGE = "image", "Image"
        FILE = "file", "File"
        STICKER = "sticker", "Sticker"

    class Status(models.TextChoices):
        UPLOADING = "uploading", "Uploading"
        AVAILABLE = "available", "Available"
        FAILED = "failed", "Failed"
        DELETED = "deleted", "Deleted"

    class DerivativeRole(models.TextChoices):
        ORIGINAL = "original", "Original"
        THUMBNAIL = "thumbnail", "Thumbnail"
        PREVIEW = "preview", "Preview"

    upload_id = models.CharField(
        max_length=36, unique=True,
        help_text="UUID for the upload session, used in API URLs.",
    )
    client_file_id = models.CharField(
        max_length=64,
        help_text="Client-generated UUID, idempotency key.",
    )
    owner = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="uploaded_files",
    )
    conversation = models.ForeignKey(
        Conversation,
        on_delete=models.CASCADE,
        related_name="files",
    )
    message_kind = models.CharField(
        max_length=20, choices=MessageKind.choices,
    )
    parent_file_id = models.ForeignKey(
        "self", on_delete=models.SET_NULL, null=True, blank=True,
        related_name="derivatives",
    )
    derivative_role = models.CharField(
        max_length=20, null=True, blank=True, choices=DerivativeRole.choices,
    )
    status = models.CharField(
        max_length=20, choices=Status.choices, default=Status.UPLOADING,
    )
    completion_notification_pending = models.BooleanField(default=False)
    storage_path = models.CharField(
        max_length=512, blank=True,
        help_text="Relative path to merged ciphertext file under MEDIA_ROOT.",
    )
    total_size_bytes = models.PositiveBigIntegerField()
    chunk_size_bytes = models.PositiveIntegerField(default=1048576)
    chunk_count = models.PositiveIntegerField()
    ciphertext_sha256 = models.CharField(
        max_length=64, blank=True,
        help_text="SHA-256 hex digest of the complete merged ciphertext.",
    )
    encrypted_metadata = models.TextField(blank=True)
    metadata_nonce = models.CharField(max_length=64, blank=True)
    metadata_auth_tag = models.CharField(max_length=64, blank=True)
    algorithm = models.CharField(max_length=50, default="AES-256-GCM")
    expires_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)
    deleted_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(
                fields=["owner", "client_file_id"],
                name="unique_client_file_per_owner",
            ),
        ]
        indexes = [
            models.Index(fields=["conversation", "status"]),
            models.Index(fields=["owner", "-created_at"]),
            models.Index(fields=["upload_id"]),
        ]

    def __str__(self):
        return f"EncryptedFile #{self.id} ({self.message_kind}) by #{self.owner_id}"

    @property
    def merged_storage_path(self):
        return f'uploads/files/{self.pk}.enc'


class EncryptedFileChunk(models.Model):
    """Metadata for one chunk of an encrypted file upload."""

    file = models.ForeignKey(
        EncryptedFile, on_delete=models.CASCADE, related_name="chunks",
    )
    chunk_index = models.PositiveIntegerField()
    size_bytes = models.PositiveIntegerField()
    offset_bytes = models.PositiveBigIntegerField()
    nonce = models.CharField(max_length=64)
    auth_tag = models.CharField(max_length=64)
    ciphertext_sha256 = models.CharField(max_length=64, blank=True)
    storage_path = models.CharField(
        max_length=512, null=True, blank=True,
        help_text="Temp chunk file path; null after merge into complete file.",
    )
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(
                fields=["file", "chunk_index"],
                name="unique_file_chunk_index",
            ),
        ]

    def __str__(self):
        return f"Chunk #{self.chunk_index} of EncryptedFile #{self.file_id}"


class DeviceKeyWrap(models.Model):
    """Opaque HPKE envelope addressed to a device or a backup generation."""

    target_device_id = models.CharField(max_length=128, null=True, blank=True)
    backup_epoch = models.PositiveBigIntegerField(null=True, blank=True)
    nonce = models.CharField(max_length=64)
    auth_tag = models.CharField(max_length=64)
    sender_ephemeral_public_key = models.TextField(null=True, blank=True)

    class Meta:
        abstract = True


_DEVICE_TARGET = models.Q(target_device_id__isnull=False, backup_epoch__isnull=True) & ~models.Q(target_device_id="")
_BACKUP_TARGET = models.Q(target_device_id__isnull=True, backup_epoch__isnull=False, backup_epoch__gt=0)
_NO_TARGET = models.Q(target_device_id__isnull=True, backup_epoch__isnull=True)


class MessageKeyWrap(DeviceKeyWrap):
    private_message = models.ForeignKey(
        EncryptedMessage, null=True, blank=True, on_delete=models.CASCADE, related_name="key_wraps",
    )
    group_message = models.ForeignKey(
        GroupMessage, null=True, blank=True, on_delete=models.CASCADE, related_name="key_wraps",
    )
    target_user = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE)
    ciphertext = models.TextField()

    class Meta:
        constraints = [
            models.CheckConstraint(
                condition=models.Q(private_message__isnull=False, group_message__isnull=True)
                | models.Q(private_message__isnull=True, group_message__isnull=False),
                name="message_wrap_one_message",
            ),
            models.CheckConstraint(condition=_DEVICE_TARGET | _BACKUP_TARGET, name="message_wrap_one_target"),
            *[
                models.UniqueConstraint(
                    fields=[message, "target_user", target],
                    condition=models.Q(**{f"{message}__isnull": False, f"{target}__isnull": False}),
                    name=f"{message}_wrap_unique_{target}",
                )
                for message in ("private_message", "group_message")
                for target in ("target_device_id", "backup_epoch")
            ],
        ]


class EncryptedFileKey(DeviceKeyWrap):
    """Per-recipient wrapped file key. Each holder can decrypt the file."""

    file = models.ForeignKey(
        EncryptedFile, on_delete=models.CASCADE, related_name="keys",
    )
    holder = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="file_keys",
    )
    sender = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="wrapped_file_keys",
        help_text="User whose identity key wrapped this file key. Null falls back to file owner for legacy rows.",
    )
    encrypted_file_key = models.TextField()
    algorithm = models.CharField(max_length=50, default="AES-256-GCM")
    sender_key_version = models.PositiveIntegerField(null=True, blank=True)
    receiver_key_version = models.PositiveIntegerField(default=0)
    membership_version = models.PositiveIntegerField(null=True, blank=True)
    # Preserve the HPKE info and the certificate generation used at issuance.
    issuer_user_id = models.PositiveBigIntegerField(null=True, blank=True)
    sender_device_id = models.CharField(max_length=128, null=True, blank=True)
    sender_msk_version = models.PositiveBigIntegerField(null=True, blank=True)
    sender_ssk_version = models.PositiveBigIntegerField(null=True, blank=True)
    ciphertext_sha256 = models.CharField(max_length=64, blank=True)
    file_metadata_digest = models.CharField(max_length=64, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(
                fields=["file", "holder", "receiver_key_version", "algorithm"],
                condition=~models.Q(algorithm=V3_MESSAGE_ALGORITHM),
                name="unique_file_key_holder_suite",
            ),
            models.CheckConstraint(
                condition=(
                    models.Q(
                        algorithm=V3_MESSAGE_ALGORITHM, receiver_key_version=0, sender_key_version__isnull=True,
                        issuer_user_id__isnull=False, sender_device_id__isnull=False,
                        sender_msk_version__isnull=False, sender_ssk_version__isnull=False,
                        membership_version__isnull=False,
                    ) & (_DEVICE_TARGET | _BACKUP_TARGET)
                ) | (~models.Q(algorithm=V3_MESSAGE_ALGORITHM) & _NO_TARGET),
                name="file_key_suite_target_valid",
            ),
            *[
                models.UniqueConstraint(
                    fields=["file", "holder", target, "issuer_user_id", "sender_device_id",
                            "sender_ssk_version", "membership_version"],
                    condition=models.Q(algorithm=V3_MESSAGE_ALGORITHM, **{f"{target}__isnull": False}),
                    name=f"file_wrap_unique_{target}",
                )
                for target in ("target_device_id", "backup_epoch")
            ],
        ]

    def __str__(self):
        return f"FileKey for EncryptedFile #{self.file_id} holder #{self.holder_id}"


# ── Soft-delete policy (documented — T31) ─────────────────────────
#
# - Conversation:   status=DELETED  (soft delete; data preserved)
# - GroupMessage:   status=DELETED  (soft delete; data preserved)
# - EncryptedMessage: deleted_at    (soft delete; ciphertext preserved)
#
# Hard-deletion is never performed so that audit trails and
# historical ciphertexts remain recoverable by administrators.


class UserLLMConfig(models.Model):
    """Stores LLM Endpoint and API Key configurations for each AI assistant session."""
    user = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="llm_configs"
    )
    assistant_id = models.CharField(max_length=80, default="ai-assistant")
    api_url = models.CharField(
        max_length=255,
        blank=True,
        null=True,
        help_text="Custom request base URL or full Anthropic Messages endpoint URL"
    )
    api_key = models.CharField(
        max_length=255,
        blank=True,
        null=True,
        help_text="Custom API Key for LLM provider"
    )
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    ENCRYPTED_PREFIX = "fernet:"

    @staticmethod
    def _fernet():
        digest = hashlib.sha256(settings.SECRET_KEY.encode("utf-8")).digest()
        return Fernet(base64.urlsafe_b64encode(digest))

    @classmethod
    def encrypt_api_key(cls, raw_api_key):
        if not raw_api_key:
            return raw_api_key
        token = cls._fernet().encrypt(str(raw_api_key).encode("utf-8")).decode("ascii")
        return f"{cls.ENCRYPTED_PREFIX}{token}"

    @classmethod
    def decrypt_api_key(cls, stored_api_key):
        if not stored_api_key:
            return ""
        stored_api_key = str(stored_api_key)
        if not stored_api_key.startswith(cls.ENCRYPTED_PREFIX):
            # Backward compatibility for rows created before encrypted storage.
            return stored_api_key
        token = stored_api_key[len(cls.ENCRYPTED_PREFIX):]
        try:
            return cls._fernet().decrypt(token.encode("ascii")).decode("utf-8")
        except (InvalidToken, UnicodeError):
            return ""

    def get_api_key(self):
        return self.decrypt_api_key(self.api_key)

    def set_api_key(self, raw_api_key):
        # The API always supplies an unsealed value. A matching prefix in the
        # provider's raw key does not make it an encrypted database token.
        self.api_key = self.encrypt_api_key(raw_api_key)

    def save(self, *args, **kwargs):
        if self.api_key and not str(self.api_key).startswith(self.ENCRYPTED_PREFIX):
            self.api_key = self.encrypt_api_key(self.api_key)
        super().save(*args, **kwargs)

    class Meta:
        constraints = [
            models.UniqueConstraint(
                fields=["user", "assistant_id"],
                name="unique_llm_config_per_assistant",
            )
        ]

    def __str__(self):
        return f"LLM Config for {self.user.username} / {self.assistant_id}"
