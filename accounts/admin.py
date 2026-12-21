from django.contrib import admin

from .models import (
    BlockedUser,
    Contact,
    FriendRequest,
    UserNotificationSettings,
    UserPrivacySettings,
    UserProfile,
    UserPublicKey,
)
# Group & GroupMember consolidated into chat.Conversation (T22)


@admin.register(UserProfile)
class UserProfileAdmin(admin.ModelAdmin):
    list_display = ('user', 'nickname', 'created_at', 'updated_at')
    search_fields = ('user__username', 'nickname')
    readonly_fields = ('avatar', 'avatar_revision', 'profile_revision')

    def has_delete_permission(self, request, obj=None):
        # Never reset the revision lineage by removing a standalone profile.
        # The user admin still needs its normal cascade permission check.
        match = request.resolver_match
        if match and getattr(match.func, 'model_admin', None) is self:
            return False
        return super().has_delete_permission(request, obj)

    def get_readonly_fields(self, request, obj=None):
        return self.readonly_fields + (('user',) if obj else ())

    def save_model(self, request, obj, form, change):
        if not change:
            return super().save_model(request, obj, form, change)
        # Admin edits must not restore the stale file reference of a bound form.
        from django.db.models import F
        obj.profile_revision = F('profile_revision') + 1
        obj.save(update_fields=[*form.changed_data, 'profile_revision', 'updated_at'])
        obj.refresh_from_db()


@admin.register(FriendRequest)
class FriendRequestAdmin(admin.ModelAdmin):
    list_display = ('sender', 'receiver', 'status', 'created_at')
    list_filter = ('status',)
    search_fields = ('sender__username', 'receiver__username')


@admin.register(UserPublicKey)
class UserPublicKeyAdmin(admin.ModelAdmin):
    list_display = (
        'user',
        'algorithm',
        'key_version',
        'key_fingerprint',
        'is_active',
        'created_at',
    )
    list_filter = ('algorithm', 'is_active')
    search_fields = ('user__username', 'key_fingerprint')
    readonly_fields = ('created_at', 'updated_at')


@admin.register(Contact)
class ContactAdmin(admin.ModelAdmin):
    list_display = ('user', 'contact', 'created_at')
    search_fields = ('user__username', 'contact__username')

    def get_readonly_fields(self, request, obj=None):
        # Changing principals in place would bypass withdrawal for the old pair.
        return ('user', 'contact') if obj else ()


@admin.register(UserPrivacySettings)
class UserPrivacySettingsAdmin(admin.ModelAdmin):
    list_display = (
        'user', 'last_seen_visibility', 'profile_photo_visibility',
        'phone_number_visibility', 'two_step_verification_enabled',
        'updated_at',
    )
    list_filter = (
        'last_seen_visibility', 'two_step_verification_enabled',
        'passcode_lock_enabled',
    )
    search_fields = ('user__username',)

    def get_readonly_fields(self, request, obj=None):
        # Changing principals in place would bypass withdrawal for the old pair.
        return ('user',) if obj else ()


@admin.register(BlockedUser)
class BlockedUserAdmin(admin.ModelAdmin):
    list_display = ('blocker', 'blocked', 'created_at')
    search_fields = ('blocker__username', 'blocked__username')


@admin.register(UserNotificationSettings)
class UserNotificationSettingsAdmin(admin.ModelAdmin):
    list_display = ('user', 'notification_sound', 'volume', 'created_at')
    search_fields = ('user__username',)
