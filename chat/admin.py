from django.contrib import admin
from django.contrib.auth.admin import UserAdmin as BaseUserAdmin
from django.contrib.auth.models import User
from django.db import transaction
from django.db.models import F
from django.utils.translation import gettext_lazy as _

from accounts.avatar_events import invalidate_viewers
from accounts.forms import ManagedPasswordOnlyForm, StaffPasswordOnlyForm
from accounts.models import UserProfile

from .models import (
    AdminOperationLog,
    Conversation,
    ConversationMember,
    EncryptedFile,
    EncryptedFileChunk,
    EncryptedFileKey,
    EncryptedMessage,
    GroupInvitation,
    GroupMessage,
    GroupMessageRecipient,
)

# ---------------------------------------------------------------------------
# Admin site branding
# ---------------------------------------------------------------------------
admin.site.site_header = "iChat Pro 管理后台"
admin.site.site_title = "iChat Pro"
admin.site.index_title = _("注意：后台不存储、不展示消息明文 — 所有消息以密文形式保存。")

# ---------------------------------------------------------------------------
# User admin — manage accounts and enable/disable status
# ---------------------------------------------------------------------------
admin.site.password_change_form = StaffPasswordOnlyForm
admin.site.unregister(User)


@admin.register(User)
class CustomUserAdmin(BaseUserAdmin):
    change_password_form = ManagedPasswordOnlyForm
    list_display = [
        "id",
        "username",
        "email",
        "is_active",
        "is_staff",
        "date_joined",
    ]
    list_filter = ["is_active", "is_staff", "is_superuser"]
    search_fields = ["username", "email"]
    actions = ["activate_users", "deactivate_users"]

    @transaction.atomic
    def save_model(self, request, obj, form, change):
        if not change:
            return super().save_model(request, obj, form, change)
        # Match the command lock order. Do not let an unrelated admin edit
        # restore identity fields from a stale form.
        current = User.objects.select_for_update().get(pk=obj.pk)
        fields = {
            field.name for field in obj._meta.concrete_fields
            if not field.primary_key and field.name != 'password' and field.name in form.changed_data
        }
        changed = any(getattr(current, name) != getattr(obj, name)
                      for name in fields & {'username', 'first_name', 'last_name'})
        if fields:
            obj.save(update_fields=fields)
        obj.refresh_from_db()
        if changed:
            UserProfile.objects.filter(user_id=obj.pk).update(profile_revision=F('profile_revision') + 1)

    @admin.action(description=_("Activate selected users"))
    @transaction.atomic
    def activate_users(self, request, queryset):
        # Materialize under lock before update so filtered admin querysets keep audit logs.
        users = list(queryset.select_for_update().only('id', 'username'))
        updated = User.objects.filter(pk__in=[user.pk for user in users]).update(is_active=True)
        AdminOperationLog.objects.bulk_create([
            AdminOperationLog(
                admin=request.user,
                action=AdminOperationLog.Action.ACTIVATE_USER,
                target_type="User",
                target_id=user.id,
                details=f"Admin {request.user.username} activated {user.username}",
            )
            for user in users
        ])
        self.message_user(request, _(f"{updated} user(s) activated."))

    @admin.action(description=_("Deactivate selected users"))
    @transaction.atomic
    def deactivate_users(self, request, queryset):
        from functools import partial
        from accounts.avatar_events import notify_subject
        from accounts.e2ee_vault import revoke_all_user_sessions

        # Bulk update bypasses post_save and can change the admin list filter.
        users = list(queryset.select_for_update().only('id', 'username'))
        updated = User.objects.filter(pk__in=[user.pk for user in users]).update(is_active=False)
        for user in users:
            revoke_all_user_sessions(user.pk)
            transaction.on_commit(partial(notify_subject, user.pk), robust=True)
            AdminOperationLog.objects.create(
                admin=request.user,
                action=AdminOperationLog.Action.DEACTIVATE_USER,
                target_type="User",
                target_id=user.id,
                details=f"Admin {request.user.username} deactivated {user.username}",
            )
        self.message_user(request, _(f"{updated} user(s) deactivated."))


class _ConversationAvatarAdmin(admin.ModelAdmin):
    """Capture both sides of an admin change before old relationships disappear."""

    def _audience(self, rows):
        group_ids = {row.pk if self.model is Conversation else row.conversation_id for row in rows}
        viewers = set(ConversationMember.objects.filter(
            conversation_id__in=group_ids, status=ConversationMember.Status.ACTIVE,
        ).values_list('user_id', flat=True))
        if self.model is ConversationMember:
            viewers.update(row.user_id for row in rows)
        return viewers

    @transaction.atomic
    def save_model(self, request, obj, form, change):
        previous = self.model.objects.select_for_update().get(pk=obj.pk) if change else None
        changed = previous is None or any(
            getattr(previous, field) != getattr(obj, field) for field in self.avatar_fields
        )
        viewers = self._audience([previous]) if changed and previous else set()
        super().save_model(request, obj, form, change)
        if changed:
            invalidate_viewers(viewers | self._audience([obj]))

    @transaction.atomic
    def delete_model(self, request, obj):
        current = self.model.objects.select_for_update().get(pk=obj.pk)
        viewers = self._audience([current])
        super().delete_model(request, obj)
        invalidate_viewers(viewers)

    @transaction.atomic
    def delete_queryset(self, request, queryset):
        # Freeze the selection so the notification and cascade cover the same rows.
        selected = list(self.model.objects.select_for_update().filter(pk__in=queryset.values('pk')))
        viewers = self._audience(selected)
        super().delete_queryset(request, self.model.objects.filter(pk__in=[row.pk for row in selected]))
        invalidate_viewers(viewers)


@admin.register(Conversation)
class ConversationAdmin(_ConversationAvatarAdmin):
    avatar_fields = ('type', 'status', 'avatar')
    list_display = [
        "id",
        "name",
        "type",
        "created_by",
        "status",
        "last_message_at",
        "created_at",
    ]
    list_filter = ["type", "status"]
    search_fields = ["id", "name", "created_by__username"]
    readonly_fields = ["created_at", "updated_at"]
    ordering = ["-last_message_at", "-created_at"]


@admin.register(ConversationMember)
class ConversationMemberAdmin(_ConversationAvatarAdmin):
    avatar_fields = ('conversation_id', 'user_id', 'status')
    list_display = [
        "id",
        "conversation",
        "user",
        "role",
        "status",
        "unread_count",
        "joined_at",
    ]
    list_filter = ["role", "status"]
    search_fields = ["conversation__id", "user__username"]
    readonly_fields = ["joined_at"]


@admin.register(GroupInvitation)
class GroupInvitationAdmin(admin.ModelAdmin):
    list_display = [
        "id",
        "conversation",
        "inviter",
        "invitee",
        "status",
        "reviewed_by",
        "created_at",
    ]
    list_filter = ["status", "created_at"]
    search_fields = ["conversation__id", "inviter__username", "invitee__username"]
    readonly_fields = ["created_at", "updated_at", "reviewed_at", "responded_at"]


@admin.register(EncryptedMessage)
class EncryptedMessageAdmin(admin.ModelAdmin):
    list_display = [
        "id",
        "conversation",
        "sender",
        "receiver",
        "message_type",
        "algorithm",
        "status",
        "created_at",
    ]
    list_filter = ["message_type", "status", "algorithm"]
    search_fields = ["conversation__id", "sender__username", "receiver__username"]
    readonly_fields = ["created_at", "updated_at"]
    # Exclude ciphertext / nonce / auth_tag from admin (PR #19): admins only
    # see routing and encryption metadata, never the encrypted payload itself.
    fields = [
        "conversation",
        "sender",
        "receiver",
        "message_type",
        "algorithm",
        "sender_key_version",
        "receiver_key_version",
        "status",
        "created_at",
        "updated_at",
        "deleted_at",
    ]


@admin.register(GroupMessage)
class GroupMessageAdmin(admin.ModelAdmin):
    list_display = [
        "id",
        "conversation",
        "sender",
        "message_type",
        "status",
        "created_at",
    ]
    list_filter = ["message_type", "status"]
    search_fields = ["conversation__id", "sender__username"]
    readonly_fields = ["created_at", "updated_at"]
    # Exclude ciphertext / nonce / auth_tag / signature / sender_copy fields (PR #19):
    # admins only see routing and lifecycle metadata, never encrypted payloads.
    fields = [
        "conversation",
        "sender",
        "message_type",
        "algorithm",
        "status",
        "created_at",
        "updated_at",
        "recalled_at",
    ]


@admin.register(GroupMessageRecipient)
class GroupMessageRecipientAdmin(admin.ModelAdmin):
    list_display = [
        "id",
        "group_message",
        "receiver",
        "algorithm",
        "status",
        "created_at",
    ]
    list_filter = ["status", "algorithm"]
    search_fields = ["group_message__id", "receiver__username"]
    readonly_fields = ["created_at"]
    # Same E2EE policy: hide ciphertext / nonce / auth_tag from admin view.
    fields = [
        "group_message",
        "receiver",
        "algorithm",
        "sender_key_version",
        "receiver_key_version",
        "status",
        "created_at",
    ]


@admin.register(AdminOperationLog)
class AdminOperationLogAdmin(admin.ModelAdmin):
    list_display = ["id", "admin", "action", "target_type", "target_id", "created_at"]
    list_filter = ["action", "target_type"]
    search_fields = ["admin__username", "action", "details"]
    readonly_fields = ["created_at"]
    ordering = ["-created_at"]


# ── Encrypted File Transfer admin ──────────────────────────────────


@admin.register(EncryptedFile)
class EncryptedFileAdmin(admin.ModelAdmin):
    list_display = [
        "id", "upload_id", "owner", "conversation", "message_kind",
        "status", "total_size_bytes", "chunk_count", "created_at",
    ]
    list_filter = ["message_kind", "status", "algorithm"]
    search_fields = ["upload_id", "client_file_id", "owner__username"]
    readonly_fields = ["created_at", "updated_at"]
    # Never expose encrypted_metadata, nonce, or auth_tag in admin
    fields = [
        "upload_id", "client_file_id", "owner", "conversation",
        "message_kind", "parent_file_id", "derivative_role", "status",
        "storage_path", "total_size_bytes", "chunk_size_bytes", "chunk_count",
        "ciphertext_sha256", "algorithm", "expires_at",
        "created_at", "updated_at", "deleted_at",
    ]


@admin.register(EncryptedFileChunk)
class EncryptedFileChunkAdmin(admin.ModelAdmin):
    list_display = [
        "id", "file", "chunk_index", "size_bytes", "offset_bytes", "created_at",
    ]
    search_fields = ["file__upload_id"]
    readonly_fields = ["created_at"]
    fields = [
        "file", "chunk_index", "size_bytes", "offset_bytes",
        "ciphertext_sha256", "storage_path", "created_at",
    ]


@admin.register(EncryptedFileKey)
class EncryptedFileKeyAdmin(admin.ModelAdmin):
    list_display = [
        "id", "file", "holder", "algorithm",
        "sender_key_version", "receiver_key_version", "created_at",
    ]
    list_filter = ["algorithm"]
    search_fields = ["file__upload_id", "holder__username"]
    readonly_fields = ["created_at"]
    fields = [
        "file", "holder", "algorithm",
        "sender_key_version", "receiver_key_version", "membership_version",
        "created_at",
    ]
