from django.contrib.auth import views as auth_views
from django.urls import path, reverse_lazy
from . import e2ee_views
from .forms import ResetPasswordOnlyForm

from . import email_auth, login_step, qr_login, views

urlpatterns = [
    # Auth
    path('login/', views.login_view, name='login'),
    # Optional email second step for password login
    path('login/step/', login_step.login_step_view, name='login-step'),
    path('login/step/code/', login_step.send_login_step_code, name='login-step-code'),
    path('settings/login-step/', login_step.login_step_settings_view, name='login-step-settings'),
    path('settings/login-step/code/', login_step.send_login_step_setting_code, name='login-step-setting-code'),
    path('login/qr/start/', qr_login.start, name='qr-login-start'),
    path('login/qr/status/', qr_login.status, name='qr-login-status'),
    path('login/qr/confirm/<str:token>/', qr_login.confirm, name='qr-login-confirm'),
    path('register/', views.register_view, name='register'),
    path('register/email-code/', email_auth.send_registration_code, name='register-email-code'),
    path('register/check-password/', views.check_registration_password_view, name='register-check-password'),
    path('profile/verify-email/', email_auth.verify_account_email, name='verify-account-email'),
    path('profile/verify-email/code/', email_auth.send_account_email_code, name='account-email-code'),
    path('password-reset/', email_auth.VerifiedPasswordResetView.as_view(), name='password_reset'),
    path(
        'password-reset/done/',
        auth_views.PasswordResetDoneView.as_view(
            template_name='pages/password_reset.html',
            extra_context={'stage': 'done'},
        ),
        name='password_reset_done',
    ),
    path(
        'reset/<uidb64>/<token>/',
        auth_views.PasswordResetConfirmView.as_view(
            form_class=ResetPasswordOnlyForm,
            template_name='pages/password_reset.html',
            success_url=reverse_lazy('password_reset_complete'),
            extra_context={'stage': 'confirm'},
        ),
        name='password_reset_confirm',
    ),
    path(
        'reset/done/',
        auth_views.PasswordResetCompleteView.as_view(
            template_name='pages/password_reset.html',
            extra_context={'stage': 'complete'},
        ),
        name='password_reset_complete',
    ),
    path('logout/', views.logout_view, name='logout'),

    # Profile
    path('profile/edit/', views.profile_edit_view, name='profile_edit'),
    path('profile/avatar/edit/', views.avatar_editor_view, name='avatar_editor'),
    path('api/profile/peers/<int:user_id>/avatar/', views.peer_avatar_view, name='peer-avatar'),
    path('api/profile/commands/', views.profile_command_view, name='profile-command'),
    path('api/profile/me/', views.profile_me_api_view, name='api-profile-me'),
    path('api/profile/avatar/crop/', views.avatar_crop_save_view, name='api-avatar-crop'),

    # Contacts
    path('contacts/', views.contact_list_view, name='contacts'),
    path('contacts/search/', views.search_users, name='search_users'),
    path(
        'contacts/request/send/',
        views.friend_request_send,
        name='friend_request_send',
    ),
    path(
        'contacts/request/<int:request_id>/accept/',
        views.friend_request_accept,
        name='friend_request_accept',
    ),
    path(
        'contacts/request/<int:request_id>/reject/',
        views.friend_request_reject,
        name='friend_request_reject',
    ),
    # T17: friend request actions by user_id (JSON API for profile detail)
    path(
        'contacts/request/cancel/<int:user_id>/',
        views.friend_request_cancel,
        name='friend_request_cancel',
    ),
    path(
        'contacts/request/accept-by-user/<int:user_id>/',
        views.friend_request_accept_by_user,
        name='friend_request_accept_by_user',
    ),
    path(
        'contacts/request/reject-by-user/<int:user_id>/',
        views.friend_request_reject_by_user,
        name='friend_request_reject_by_user',
    ),
    path(
        'contacts/<int:contact_id>/delete/',
        views.contact_delete,
        name='contact_delete',
    ),
    path(
        'contacts/<int:contact_id>/chat/',
        views.contact_chat_view,
        name='contact_chat',
    ),

    # Groups
    path('groups/', views.group_list_view, name='groups'),
    path('groups/create/', views.group_create_view, name='group_create'),
    path(
        'groups/<int:group_id>/',
        views.group_detail_view,
        name='group_detail',
    ),
    path(
        'groups/<int:group_id>/add-member/',
        views.group_add_member_view,
        name='group_add_member',
    ),
    path(
        'groups/<int:group_id>/leave/',
        views.group_leave_view,
        name='group_leave',
    ),

    path('api/keys/vault/', e2ee_views.read_vault, name='vault-read'),
    path('api/keys/vault/status/', e2ee_views.status, name='vault-status'),
    path('api/keys/vault/init/', e2ee_views.initialize, name='vault-init'),
    path('api/keys/vault/unlock/', e2ee_views.unlock, name='vault-unlock'),
    path('api/keys/vault/challenge/', e2ee_views.challenge, name='vault-challenge'),
    path('api/keys/vault/slots/', e2ee_views.update_slot, name='vault-slot-update'),
    path('api/keys/vault/rotate-compat-key/', e2ee_views.rotate_compat_key, name='vault-rotate-compat-key'),
    path('api/keys/vault/ack-vmk-epoch/', e2ee_views.ack_vmk_epoch, name='vault-ack-vmk-epoch'),
    path('api/keys/vault/reset/', e2ee_views.reset, name='vault-reset'),
    path('api/keys/devices/', e2ee_views.devices, name='device-register'),
    path('api/keys/devices/lookup/', e2ee_views.lookup_devices, name='device-lookup'),
    path('api/keys/devices/<str:device_id>/attach-session/', e2ee_views.attach, name='device-attach'),
    path('api/keys/devices/<str:device_id>/confirm-unlock/', e2ee_views.confirm_unlock, name='device-confirm-unlock'),
    path('api/keys/pairing/online/', e2ee_views.online, name='pairing-online'),
    path('api/keys/pairing/start/', e2ee_views.pairing_start, name='pairing-start'),
    path('api/keys/pairing/<str:session_id>/<str:action>/', e2ee_views.pairing_action, name='pairing-action'),

    # Public-key management (multi-version E2EE API)
    path('api/keys/upload/', views.upload_public_key_view, name='upload-public-key'),
    path('api/keys/batch/', views.batch_public_keys_view, name='batch-public-keys'),
    path(
        'api/keys/fingerprint/<int:user_id>/',
        views.public_key_fingerprint_view,
        name='public-key-fingerprint',
    ),
    path(
        'api/keys/<int:user_id>/<int:key_version>/',
        views.public_key_version_view,
        name='public-key-version',
    ),
    path('api/keys/<int:user_id>/', views.public_key_view, name='public-key'),
    # T38: Key trust management
    path(
        'api/keys/fingerprints/',
        views.my_fingerprints_view,
        name='my-fingerprints',
    ),
    path(
        'api/keys/contacts/<int:user_id>/fingerprints/',
        views.contact_fingerprints_view,
        name='contact-fingerprints',
    ),
    path(
        'api/keys/contacts/<int:user_id>/trust/',
        views.key_trust_view,
        name='key-trust',
    ),
    path(
        'api/keys/trust/',
        views.key_trust_list_view,
        name='key-trust-list',
    ),
    path(
        'api/keys/verification-requests/',
        views.key_verification_requests_view,
        name='key-verification-requests',
    ),
    path(
        'api/keys/verification-requests/<int:request_id>/respond/',
        views.key_verification_request_respond_view,
        name='key-verification-request-respond',
    ),
    # Notification settings (P2 T23)
    path(
        'api/settings/notifications/',
        views.notification_settings_view,
        name='notification-settings',
    ),
    path(
        'api/settings/notifications/update/',
        views.notification_settings_update_view,
        name='notification-settings-update',
    ),
    # General settings and chat folders
    path(
        'api/settings/general/',
        views.general_settings_view,
        name='general-settings',
    ),
    path(
        'api/settings/chat-folders/',
        views.chat_folder_settings_view,
        name='chat-folder-settings',
    ),
    # Storage, privacy, and blocked-user endpoints have been consolidated
    # into chat/urls.py (ketter1024's P2 T05/T06/T19-T40 views).
    # QR code card (P2 T30)
    path('api/qr-card/', views.qr_card_view, name='qr-card'),
    # Multi-account context (P2 T35)
    path('api/account/context/', views.multi_account_view, name='multi-account'),
    path('api/account/context/update/', views.multi_account_update_view, name='multi-account-update'),
    # Session management (P2 T36)
    path('api/sessions/', views.session_list_view, name='session-list'),
    path('api/sessions/terminate/', views.session_terminate_view, name='session-terminate'),
    # Profile sync events (P2 T39)
    path('api/profile/updates/', views.profile_updates_view, name='profile-updates'),
]
