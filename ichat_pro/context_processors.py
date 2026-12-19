"""Template context processors for iChat Pro."""

from django.conf import settings


def tailwind(request):
    """Expose TAILWIND_CDN setting to templates.

    The template always loads the pre-built CSS. This flag enables the Play CDN for debugging.
    """
    return {
        "use_tailwind_cdn": getattr(settings, "TAILWIND_CDN", False),
        "e2ee_vault_setup_required": settings.E2EE_V3_MANDATORY_SETUP or settings.E2EE_ONLINE_SYNC,
        "e2ee_online_sync": settings.E2EE_ONLINE_SYNC,
        "v011_account_avatar_enabled": getattr(settings, "V011_ACCOUNT_AVATAR_ENABLED", False),
    }


def _get_avatar_color(name: str) -> str:
    AVATAR_COLORS = [
        '#5c6bc0', '#26a69a', '#42a5f5', '#ffa726', '#ef5350',
        '#ab47bc', '#66bb6a', '#ec407a', '#8d6e63', '#78909c',
    ]
    try:
        checksum = sum(ord(char) for char in name)
        return AVATAR_COLORS[checksum % len(AVATAR_COLORS)]
    except Exception:
        return '#5c6bc0'


def settings_sidebar(request):
    """Expose real account and sidebar settings data to shared templates."""
    if not getattr(request, "user", None) or not request.user.is_authenticated:
        return {}

    from django.contrib.sessions.models import Session
    from django.utils import timezone

    from accounts.e2ee_vault import revocation_scope
    from accounts.profile_commands import document, snapshot
    from chat.group_commands import document as group_document
    from chat.models import Conversation, ConversationMember, UserPresence

    profile = snapshot(request)
    user = profile.user if profile else request.user
    display_name = (
        getattr(profile, "nickname", "")
        or user.get_full_name()
        or user.username
    )
    phone_number = getattr(profile, "phone_number", "") if profile else ""
    email = user.email or ""

    active_chat_count = ConversationMember.objects.filter(
        user=user,
        status=ConversationMember.Status.ACTIVE,
        conversation__status=Conversation.Status.ACTIVE,
    ).count()
    group_chat_count = ConversationMember.objects.filter(
        user=user,
        status=ConversationMember.Status.ACTIVE,
        conversation__type=Conversation.Type.GROUP,
        conversation__status=Conversation.Status.ACTIVE,
    ).count()
    unread_chat_count = ConversationMember.objects.filter(
        user=user,
        status=ConversationMember.Status.ACTIVE,
        conversation__status=Conversation.Status.ACTIVE,
        unread_count__gt=0,
    ).count()

    active_sessions = []
    # Count total active sessions belonging to this user (scalar query, not per-session decode)
    session_count = 0
    for session in Session.objects.filter(expire_date__gte=timezone.now()):
        try:
            data = session.get_decoded()
        except Exception:
            continue
        if data.get("_auth_user_id") != str(user.pk):
            continue
        session_count += 1
        active_sessions.append({
            # Never expose real session keys to templates.
            # Use an opaque index that is only meaningful alongside the
            # server-side index map stored in the request session.
            "session_index": session_count,
            "short_key": f"session-{session_count}",  # Opaque label — no real key data
            "expires_at": session.expire_date,
            "is_current": session.session_key == request.session.session_key,
        })
    active_sessions.sort(key=lambda item: (not item["is_current"], item["expires_at"]))

    presence = getattr(user, "presence", None)
    if presence is None:
        status_label = "Offline"
        is_online = False
    else:
        is_online = bool(presence.is_online)
        status_label = presence.get_status_display() if is_online else "Offline"

    avatar_url = ""
    if profile and profile.avatar:
        try:
            timestamp = profile.avatar_revision
            avatar_url = f"{profile.avatar.url}?t={timestamp}"
        except Exception:
            try:
                avatar_url = profile.avatar.url
            except ValueError:
                avatar_url = ""

    avatar_color = _get_avatar_color(display_name)

    return {
        "logout_session_digest": (
            revocation_scope(user.pk, request.session.session_key)["session_digest"]
            if request.session.session_key else ""
        ),
        "settings_display_name": display_name,
        "settings_initials": (display_name[:1] or user.username[:1] or "?").upper(),
        "settings_avatar_url": avatar_url,
        "settings_profile_snapshot": profile,
        "settings_avatar_revision": profile.avatar_revision if profile else 0,
        "group_document": group_document(request) if request.session.session_key else "",
        "profile_document": document(request, profile) if profile and request.session.session_key else "",
        "settings_avatar_color": avatar_color,
        "settings_phone_number": phone_number,
        "settings_phone_display": phone_number or "Not set",
        "settings_email": email,
        "settings_email_display": email or "Not set",
        "settings_presence_label": status_label,
        "settings_is_online": is_online,
        "settings_chat_count": active_chat_count,
        "settings_chat_count_label": f"{active_chat_count} chat" + ("" if active_chat_count == 1 else "s"),
        "settings_group_chat_count": group_chat_count,
        "settings_group_chat_count_label": f"{group_chat_count} chat" + ("" if group_chat_count == 1 else "s"),
        "settings_unread_chat_count": unread_chat_count,
        "settings_unread_chat_count_label": f"{unread_chat_count} chat" + ("" if unread_chat_count == 1 else "s"),
        "settings_active_sessions": active_sessions,
        "settings_active_sessions_count": len(active_sessions),
        "settings_active_sessions_label": f"{len(active_sessions)} active",
    }
