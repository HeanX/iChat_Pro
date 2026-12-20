from django.urls import path

from . import views

urlpatterns = [
    path('', views.index_view, name='index'),
    path('settings/', views.settings_view, name='settings'),
    path('api/chat-preview/', views.conversations_list_view, {'preview': True}, name='chat-preview'),
    path('api/chat-preview/<int:conversation_id>/', views.preview_history, name='chat-preview-history'),
    # Conversation list & creation
    path('api/conversations/', views.conversations_list_view, name='api_conversations'),
    path(
        'api/conversations/create/',
        views.get_or_create_single_conversation_view,
        name='api_conversation_create',
    ),
    # T19: Conversation management
    path(
        'api/conversations/<int:conversation_id>/pin/',
        views.pin_conversation_view,
        name='api_pin_conversation',
    ),
    path(
        'api/conversations/<int:conversation_id>/mute/',
        views.mute_conversation_view,
        name='api_mute_conversation',
    ),
    path(
        'api/conversations/<int:conversation_id>/archive/',
        views.archive_conversation_view,
        name='api_archive_conversation',
    ),
    path(
        'api/conversations/<int:conversation_id>/unarchive/',
        views.unarchive_conversation_view,
        name='api_unarchive_conversation',
    ),
    path(
        'api/conversations/<int:conversation_id>/clear/',
        views.clear_conversation_view,
        name='api_clear_conversation',
    ),
    path(
        'api/conversations/<int:conversation_id>/read/',
        views.read_conversation_view,
        name='api_read_conversation',
    ),
    path(
        'api/conversations/<int:conversation_id>/unread/',
        views.unread_conversation_view,
        name='api_unread_conversation',
    ),
    path(
        'api/conversations/<int:conversation_id>/',
        views.hide_conversation_view,
        name='api_hide_conversation',
    ),
    # T20: Message operations
    path(
        'api/conversations/<int:conversation_id>/messages/forward/',
        views.forward_message_view,
        name='api_forward_message',
    ),
    path(
        'api/conversations/<int:conversation_id>/messages/<int:message_id>/',
        views.delete_message_view,
        name='api_delete_message',
    ),
    path(
        'api/conversations/<int:conversation_id>/messages/<int:message_id>/recall/',
        views.recall_message_view,
        name='api_recall_message',
    ),
    path(
        'api/conversations/<int:conversation_id>/messages/<int:message_id>/status/',
        views.message_status_view,
        name='api_message_status',
    ),
    # Private chat history (keep after T20 routes to avoid conflicts)
    path(
        'api/conversations/<int:conversation_id>/messages/',
        views.conversation_messages_view,
        name='api_conversation_messages',
    ),
    path(
        'api/conversations/<int:conversation_id>/sync/',
        views.conversation_sync_view,
        name='api_conversation_sync',
    ),
    # T22: Presence
    path(
        'api/users/<int:user_id>/presence/',
        views.user_presence_view,
        name='api_user_presence',
    ),
    path(
        'api/users/presence/',
        views.update_presence_view,
        name='api_update_presence',
    ),
    path(
        'api/conversations/<int:conversation_id>/messages/send/',
        views.send_private_message_view,
        name='api_conversation_message_send',
    ),
    path(
        'api/conversations/<int:conversation_id>/messages/send-group/',
        views.send_group_message_view,
        name='api_group_message_send',
    ),
    # Group management
    path('groups/image/<int:group_id>/<str:token>/', views.group_image, name='group_image'),
    path('api/groups/commands/', views.create_group_view, {'control': True}, name='group_commands'),
    path('api/groups/', views.create_group_view, name='api_create_group'),
    path('api/groups/<int:conversation_id>/', views.update_group_view, name='api_update_group'),
    path('api/groups/<int:conversation_id>/invite/', views.invite_member_view, name='api_invite_member'),
    path('api/groups/<int:conversation_id>/invite-candidates/', views.group_invite_candidates_view, name='api_group_invite_candidates'),
    path('api/group-invitations/pending/', views.pending_group_invitations_view, name='api_pending_group_invitations'),
    path('api/group-invitations/<int:invitation_id>/approve/', views.group_invitation_approve_view, name='api_group_invitation_approve'),
    path('api/group-invitations/<int:invitation_id>/reject/', views.group_invitation_reject_view, name='api_group_invitation_reject'),
    path('api/group-invitations/<int:invitation_id>/accept/', views.group_invitation_accept_view, name='api_group_invitation_accept'),
    path('api/groups/<int:conversation_id>/remove/', views.remove_member_view, name='api_remove_member'),
    path('api/groups/<int:conversation_id>/leave/', views.leave_group_view, name='api_leave_group'),
    path('api/groups/<int:conversation_id>/disband/', views.disband_group_view, name='api_disband_group'),
    path('api/groups/<int:conversation_id>/members/', views.group_members_view, name='api_group_members'),
    path('api/groups/<int:conversation_id>/messages/', views.group_messages_view, name='api_group_messages'),
    # P2 T05: Data & Storage
    path('api/storage/stats/', views.storage_stats_view, name='api_storage_stats'),
    path('api/storage/clear/', views.storage_clear_view, name='api_storage_clear'),
    path('api/storage/settings/', views.storage_settings_view, name='api_storage_settings'),
    # P2 T06: Privacy & Security
    path('api/privacy/settings/', views.privacy_settings_view, name='api_privacy_settings'),
    path('api/privacy/blocked/', views.blocked_users_list_view, name='api_blocked_users_list'),
    path('api/privacy/block/', views.block_user_view, name='api_block_user'),
    path('api/privacy/unblock/', views.unblock_user_view, name='api_unblock_user'),
    path('api/reports/', views.report_conversation_view, name='api_report_conversation'),
    path('api/privacy/delete-contacts/', views.delete_synced_contacts_view, name='api_delete_synced_contacts'),
    path('api/privacy/delete-account/', views.delete_account_view, name='api_delete_account'),
    # T27: Auto-delete
    path('api/settings/auto-delete/', views.auto_delete_setting_view, name='api_auto_delete_setting'),
    path('api/conversations/<int:conversation_id>/auto-delete/', views.conversation_auto_delete_view, name='api_conversation_auto_delete'),
    # T33/T34: Unified search
    path('api/search/', views.search_unified_view, name='api_search'),
    # T37: Advanced group management
    path('api/groups/<int:conversation_id>/promote/<int:user_id>/', views.group_promote_view, name='api_group_promote'),
    path('api/groups/<int:conversation_id>/demote/<int:user_id>/', views.group_demote_view, name='api_group_demote'),
    path('api/groups/<int:conversation_id>/transfer/', views.group_transfer_view, name='api_group_transfer'),
    path('api/groups/<int:conversation_id>/announcement/', views.group_announcement_view, name='api_group_announcement'),
    path('api/groups/<int:conversation_id>/mute-group/', views.group_mute_view, name='api_group_mute'),
    path('api/groups/<int:conversation_id>/members-advanced/', views.group_members_advanced_view, name='api_group_members_advanced'),
    # Encrypted File Transfer API
    path('api/files/uploads/', views.create_upload_session_view, name='api_file_upload_create'),
    path('api/files/uploads/<str:upload_id>/', views.query_upload_view, name='api_file_upload_status'),
    path('api/files/uploads/<str:upload_id>/chunks/<int:chunk_index>/', views.upload_chunk_view, name='api_file_upload_chunk'),
    path('api/files/uploads/<str:upload_id>/complete/', views.complete_upload_view, name='api_file_upload_complete'),
    path('api/files/uploads/<str:upload_id>/cancel/', views.cancel_upload_view, name='api_file_upload_cancel'),
    path('api/files/<int:file_id>/', views.get_file_metadata_view, name='api_file_metadata'),
    path('api/files/<int:file_id>/download/', views.download_file_view, name='api_file_download'),
    path('api/files/<int:file_id>/chunks/<int:chunk_index>/', views.download_chunk_view, name='api_file_download_chunk'),
    path('api/files/<int:file_id>/messages/', views.send_file_message_view, name='api_file_send_message'),
    # Phase 3: AI Assistant API
    path('api/ai/config/', views.ai_config_view, name='api_ai_config'),
    path('api/ai/models/', views.ai_models_view, name='api_ai_models'),
    path('api/ai/status/', views.ai_status_view, name='api_ai_status'),
    path('api/ai/chat/', views.ai_chat_view, name='api_ai_chat'),
]
