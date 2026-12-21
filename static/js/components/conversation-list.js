// Conversation List Component (extracted from static/js/chat.js)

// ============================================================================
// 2. Render Sidebar Chat List
// ============================================================================

var activeChatFolderFilter = 'all';

function getSavedCustomChatFolders() {
  try {
    const raw = JSON.parse(localStorage.getItem('ichat_folders') || '{}');
    return Array.isArray(raw.folders) ? raw.folders : [];
  } catch (_) {
    return [];
  }
}

function setActiveChatFolder(folderId) {
  activeChatFolderFilter = folderId || 'all';
  renderChatList();
}
if (typeof window !== 'undefined') {
  window.setActiveChatFolder = setActiveChatFolder;
}

function renderSidebarFolderTabs() {
  const bar = document.getElementById('sidebar-folder-tabs');
  if (!bar) return;
  const customFolders = getSavedCustomChatFolders();
  if (!customFolders.length && activeChatFolderFilter === 'all') {
    bar.innerHTML = '';
    bar.classList.add('hidden');
    return;
  }
  bar.classList.remove('hidden');
  const unreadCount = (conversations || []).reduce(function(acc, c) {
    return acc + (c && Number(c.unread) > 0 ? 1 : 0);
  }, 0);
  const tabs = [
    { id: 'all', label: _t4('All', '全部', '全部', 'すべて') },
    { id: 'private', label: _t4('Private', '私聊', '私聊', '個人') },
    { id: 'groups', label: _t4('Groups', '群组', '群組', 'グループ') },
    { id: 'unread', label: _t4('Unread', '未读', '未讀', '未読'), badge: unreadCount }
  ];
  customFolders.forEach(function(folder) {
    if (folder && folder.name) {
      tabs.push({ id: 'custom:' + String(folder.id), label: String(folder.name) });
    }
  });
  bar.innerHTML = tabs.map(function(tab) {
    const active = activeChatFolderFilter === tab.id ? ' is-active' : '';
    const badgeHtml = tab.badge > 0
      ? '<span class="sidebar-folder-badge">' + (tab.badge > 99 ? '99+' : tab.badge) + '</span>'
      : '';
    return '<button type="button" role="tab" aria-selected="' + (active ? 'true' : 'false')
      + '" class="sidebar-folder-tab' + active + '" data-folder-id="' + escapeHtml(tab.id)
      + '" data-ichat-onclick="setActiveChatFolder(\'' + escapeHtml(tab.id).replace(/'/g, "\\'") + '\')">'
      + '<span>' + escapeHtml(tab.label) + '</span>' + badgeHtml + '</button>';
  }).join('');
}

function matchesActiveChatFolder(conv) {
  if (!conv) return false;
  if (activeChatFolderFilter === 'all') return true;
  if (activeChatFolderFilter === 'private') return conv.type !== 'group';
  if (activeChatFolderFilter === 'groups') return conv.type === 'group';
  if (activeChatFolderFilter === 'unread') return Number(conv.unread) > 0;
  if (String(activeChatFolderFilter).startsWith('custom:')) {
    const folderId = String(activeChatFolderFilter).slice('custom:'.length);
    const folder = getSavedCustomChatFolders().find(function(item) {
      return item && String(item.id) === folderId;
    });
    if (!folder) return false;
    const ids = Array.isArray(folder.chat_ids)
      ? folder.chat_ids
      : (Array.isArray(folder.conversation_ids) ? folder.conversation_ids : null);
    if (ids && ids.length) {
      return ids.some(function(id) { return String(id) === String(conv.id); });
    }
    if (Array.isArray(folder.include_types) && folder.include_types.length) {
      const kind = conv.type === 'group' ? 'group' : 'private';
      return folder.include_types.includes(kind) || folder.include_types.includes(conv.type);
    }
    if (folder.unread_only) return Number(conv.unread) > 0;
    return false;
  }
  return true;
}

function renderChatList() {
  const chatListContainer = document.getElementById("sidebar-chat-list");
  if (!chatListContainer) return;
  renderSidebarFolderTabs();
  chatListContainer.innerHTML = "";
  let renderedCount = 0;
  if (activeChatFolderFilter === 'all') {
    getAiAssistantSessions().forEach(function(session) {
      appendChatItemToSidebar(getAiConversationListItem(session.id));
      renderedCount += 1;
    });
  }
  conversations.forEach(conv => {
    if (!matchesActiveChatFolder(conv)) return;
    appendChatItemToSidebar(conv);
    renderedCount += 1;
  });
  if (renderedCount === 0 && activeChatFolderFilter !== 'all') {
    const empty = document.createElement('div');
    empty.className = 'sidebar-folder-empty';
    empty.textContent = activeChatFolderFilter === 'unread'
      ? _t4('No unread chats', '暂无未读会话', '暫無未讀會話', '未読チャットはありません')
      : _t4('No chats in this folder', '当前分组暂无会话', '目前分組暫無會話', 'このフォルダにチャットはありません');
    chatListContainer.appendChild(empty);
  }
  renderGroupsSidebar();
  if (typeof syncMobileDockUnread === 'function') syncMobileDockUnread();
}

function getSidebarGroups() {
  return (conversations || []).filter(function(conv) {
    return conv && conv.type === "group";
  });
}

function renderGroupsSidebar(query) {
  const list = document.getElementById("groups-sidebar-list");
  if (!list) return;
  const count = document.getElementById("groups-sidebar-count");
  const input = document.getElementById("groups-sidebar-search");
  const cleaned = String(query != null ? query : (input ? input.value : "")).trim().toLowerCase();
  const groups = getSidebarGroups().filter(function(group) {
    if (!cleaned) return true;
    const haystack = String((group.name || "") + " " + (group.last_message_preview || "")).toLowerCase();
    return haystack.includes(cleaned);
  });
  if (count) count.textContent = String(groups.length);
  if (groups.length === 0) {
    list.innerHTML = `<div class="groups-sidebar-empty">
      <i data-lucide="users-round"></i>
      <span>${cleaned ? (currentLanguage === "zh" ? "没有匹配的群聊" : "No matching groups") : (currentLanguage === "zh" ? "暂无群聊" : "No groups yet")}</span>
    </div>`;
    if (window.lucide) window.lucide.createIcons();
    return;
  }
  list.innerHTML = groups.map(function(group) {
    const safeName = escapeHtml(group.name || "Unnamed Group");
    const safeInitials = escapeHtml(group.initials || String(group.name || "G").slice(0, 2).toUpperCase());
    const safeAvatarColor = /^#[0-9a-fA-F]{6}$/.test(group.avatar_color || "") ? group.avatar_color : "#5c6bc0";
    const avatarInner = group.avatar_url
      ? `<img src="${escapeHtml(group.avatar_url)}" alt="" class="w-full h-full object-cover">`
      : safeInitials;
    const avatarStyle = group.avatar_url ? "background-color: transparent" : `background-color: ${safeAvatarColor}`;
    const members = Number(group.member_count || group.members_count || 0);
    const preview = group.last_message_preview
      ? renderSidebarPreview(group, group.last_message_preview, group.last_message_sender_id)
      : escapeHtml(_t4("Open group chat", "打开群聊", "打開群聊", "グループチャットを開く"));
    const gradAttr = !group.avatar_url && typeof window !== 'undefined' && typeof window.getTelegramAvatarGrad === 'function'
      ? ` data-tg-grad="${window.getTelegramAvatarGrad(safeAvatarColor, group.id)}"`
      : '';
    const cjkAttr = !group.avatar_url && typeof window !== 'undefined' && typeof window.isCjkMultiInitials === 'function' && window.isCjkMultiInitials(group.initials || group.name)
      ? ' data-cjk-2="1"'
      : '';
    return `<div class="groups-sidebar-row" data-group-id="${Number(group.id)}">
      <button type="button" class="groups-sidebar-main" data-ichat-onclick="openGroupFromSidebar(${Number(group.id)})">
        <span class="groups-sidebar-avatar"${gradAttr}${cjkAttr} style="${avatarStyle}">${avatarInner}</span>
        <span class="groups-sidebar-copy">
          <span class="groups-sidebar-title">${safeName}</span>
          <span class="groups-sidebar-subtitle">${preview}</span>
        </span>
        <span class="groups-sidebar-meta">${members ? members : ""}</span>
      </button>
      <button type="button" class="groups-sidebar-action" data-ichat-onclick="openGroupInviteFromSidebar(${Number(group.id)})" title="${_t4("Invite Members", "邀请成员", "邀請成員", "メンバーを招待")}">
        <i data-lucide="user-plus"></i>
      </button>
    </div>`;
  }).join("");
  if (window.lucide) window.lucide.createIcons();
}

function startGroupCreationFromGroups() {
  if (groupSubmitInFlight || groupSubmitUnknown) {
    navigateSidebar('group-create-final');
    return;
  }
  resetGroupCreationFlow();
  bindGroupDraft();
  navigateSidebar("group-add-members");
}

async function openGroupFromSidebar(groupId) {
  if (!groupId || !conversationsById[groupId]) return;
  navigateSidebar("chat");
  await selectChat(groupId);
}

async function openGroupInviteFromSidebar(groupId) {
  if (!groupId || !conversationsById[groupId]) return;
  navigateSidebar("chat");
  await selectChat(groupId);
  await openGroupInviteFromDetails(groupId);
}

function renderDraftPreview(text) {
  const markdownPayload = getMarkdownPayload(text);
  const draftText = markdownPayload === null
    ? escapeHtml(formatDraftPreview(text))
    : renderInlineMarkdown(formatDraftPreview(markdownPayload));
  const draftLabel = escapeHtml((typeof window !== 'undefined' && typeof window.t === 'function')
    ? window.t('draft_prefix', _t4('Draft:', '草稿:', '草稿:', '下書き:'))
    : _t4('Draft:', '草稿:', '草稿:', '下書き:'));
  return `<span class="telegram-chat-draft-label">${draftLabel}</span> ${draftText}`;
}

function renderConversationListPreview(conv) {
  const draft = getConversationDraft(conv.id);
  if (draft.trim()) {
    return renderDraftPreview(draft);
  }
  return renderSidebarPreview(conv, conv.last_message_preview || "", conv.last_message_sender_id);
}

function refreshConversationDraftPreview(conversationId) {
  const conv = conversationsById[conversationId];
  if (!conv) return;
  const lastMsgEl = document.getElementById(`last-msg-${conversationId}`);
  if (lastMsgEl) {
    lastMsgEl.innerHTML = renderConversationListPreview(conv);
  }
}

function saveActiveConversationDraftFromInput() {
  if (!activeChatId) return;
  const textarea = document.getElementById("chat-input-textarea");
  if (!textarea) return;
  // A preview can be selected again before its draft has ever been restored.
  const owned = textarea.draftOwner === activeChatId;
  textarea.draftOwner = null;
  if (!owned || textarea.disabled) return;
  setConversationDraft(activeChatId, textarea.value);
  refreshConversationDraftPreview(activeChatId);
}

function restoreDraftForActiveConversation() {
  if (!activeChatId) return;
  const textarea = document.getElementById("chat-input-textarea");
  if (!textarea || textarea.disabled) return;
  textarea.value = getConversationDraft(activeChatId);
  textarea.draftOwner = activeChatId;
  adjustTextareaHeight(textarea);
  updateMarkdownPreview();
}

function appendChatItemToSidebar(conv) {
  const chatListContainer = document.getElementById("sidebar-chat-list");
  if (!chatListContainer) return;

  const wrapper = document.createElement("div");
  wrapper.id = `chat-item-wrapper-${conv.id}`;
  wrapper.className = "w-full";

  const lastMsgTime = conv.last_message_at ? formatClockTime(new Date(conv.last_message_at)) : '';
  const unreadCount = Number(conv.unread || 0);
  const safeId = encodeURIComponent(String(conv.id));
  const safeName = escapeHtml(conv.name || 'Unknown');
  const safeInitials = escapeHtml(conv.initials || '??');
  const safeLastMsg = renderConversationListPreview(conv);
  const safeLastTime = escapeHtml(lastMsgTime);
  const safeUnread = escapeHtml(unreadCount);
  const safeAvatarColor = /^#[0-9a-fA-F]{6}$/.test(conv.avatar_color || '') ? conv.avatar_color : '#5c6bc0';
  const directPhoto = conv.type === "group" || conv.is_ai_assistant ? conv.avatar_url : "";
  var aiSparkleSvg = '<svg class="tg-ai-avatar-glyph" width="24" height="24" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">'
    + '<path d="M12 2.5l1.95 5.55L19.5 10l-5.55 1.95L12 17.5l-1.95-5.55L4.5 10l5.55-1.95L12 2.5z"/>'
    + '<path d="M18.2 14.8l.85 2.35 2.35.85-2.35.85-.85 2.35-.85-2.35-2.35-.85 2.35-.85.85-2.35z"/>'
    + '</svg>';
  var avatarInner = directPhoto
    ? `<img src="${escapeHtml(conv.avatar_url)}" class="${conv.avatar_fit === 'contain' ? 'ai-model-logo-img' : 'w-full h-full object-cover rounded-full'}">`
    : (conv.is_ai_assistant ? aiSparkleSvg : safeInitials);
  var avatarBgStyle = directPhoto
    ? (conv.avatar_fit === 'contain' ? 'background-color: #ffffff' : 'background-color: transparent')
    : `background-color: ${safeAvatarColor}`;
  var avatarExtraClass = conv.avatar_fit === 'contain' ? ' ai-model-avatar flex items-center justify-center' : '';
  var avatarGradAttr = directPhoto
    ? ''
    : (conv.is_ai_assistant
      ? ' data-tg-grad="ai"'
      : (typeof window !== 'undefined' && typeof window.getTelegramAvatarGrad === 'function' ? ` data-tg-grad="${window.getTelegramAvatarGrad(safeAvatarColor, conv.id)}"` : ''));
  var avatarCjkAttr = (!directPhoto && !conv.is_ai_assistant && typeof window !== 'undefined' && typeof window.isCjkMultiInitials === 'function' && window.isCjkMultiInitials(conv.initials))
    ? ' data-cjk-2="1"'
    : '';

  const isSelectedChat = conv.is_ai_assistant
    ? (typeof activeSpecialChatId !== 'undefined' && activeSpecialChatId === conv.id)
    : (typeof activeChatId !== 'undefined' && activeChatId != null && String(activeChatId) === String(conv.id));

  wrapper.innerHTML = `
    <button id="chat-item-${safeId}" data-ichat-onclick="${conv.is_ai_assistant ? `openAiAssistant('${safeId}')` : `selectChat('${safeId}')`}"
      class="chat-item-btn telegram-chat-item w-full text-left focus:outline-none relative group select-none ${isSelectedChat ? 'active' : ''}">

      <div class="telegram-chat-avatar-wrap">
        <div class="telegram-chat-avatar${avatarExtraClass}"${conv.type === "single" && !conv.is_ai_assistant ? peerAvatarAttr(conv.peer_id) : ""}${avatarGradAttr}${avatarCjkAttr} style="${avatarBgStyle}; overflow: hidden;">
          ${avatarInner}
        </div>
      </div>

      <div class="telegram-chat-content">
        <div class="telegram-chat-topline">
          <h3 class="telegram-chat-title">
            <span>${safeName}</span>
            ${conv.is_ai_assistant ? `<span class="user-role-badge badge-agent">${currentLanguage === 'zh' ? '智能助理' : 'Assistant'}</span>` : ''}
            ${conv.peer_user_type === 'agent' ? `<span class="user-role-badge badge-agent">${currentLanguage === 'zh' ? '智能代理' : 'Agent'}</span>` : ''}
            ${conv.peer_user_type === 'bot' ? `<span class="user-role-badge badge-bot">${currentLanguage === 'zh' ? '机器人' : 'Bot'}</span>` : ''}
            ${conv.is_secure ? `<i data-lucide="lock" class="w-3.5 h-3.5 text-brand-light dark:text-brand-dark inline-block flex-shrink-0" title="${escapeHtml(window.t('e2ee_badge', 'Chat messages are end-to-end encrypted'))}" data-i18n-title="e2ee_badge"></i>` : ''}
          </h3>
          <span id="chat-time-${safeId}" class="chat-item-time telegram-chat-time">${safeLastTime}</span>
        </div>

        <div class="telegram-chat-bottomline">
          <p id="last-msg-${safeId}" class="telegram-chat-preview">
            ${safeLastMsg}
          </p>

          <span id="unread-badge-${safeId}" class="${unreadCount > 0 ? "" : "hidden"} unread-badge telegram-chat-unread">
            ${safeUnread}
          </span>
        </div>
      </div>
    </button>
  `;

  chatListContainer.appendChild(wrapper);
  lucide.createIcons();

  // Wire right-click & mobile touch long-press context menu on this conversation item
  const btn = wrapper.querySelector('.chat-item-btn');
  if (btn) {
    const openConvMenu = function(evt) {
      if (conv.is_ai_assistant) {
        showAiAssistantConversationMenu(evt, conv);
        return;
      }
      if (typeof ConversationActions !== 'undefined' && ConversationActions.showMenu) {
        ConversationActions.showMenu(evt, conv);
      }
    };
    btn.addEventListener('contextmenu', function(e) {
      e.preventDefault();
      e.stopPropagation();
      openConvMenu(e);
    });
    let longPressTimer = null;
    let longPressTriggered = false;
    let touchStartX = 0;
    let touchStartY = 0;
    btn.addEventListener('touchstart', function(e) {
      if (!e.touches || e.touches.length !== 1) return;
      longPressTriggered = false;
      const touch = e.touches[0];
      touchStartX = touch.clientX;
      touchStartY = touch.clientY;
      clearTimeout(longPressTimer);
      longPressTimer = setTimeout(function() {
        longPressTriggered = true;
        if (navigator.vibrate) {
          try { navigator.vibrate(14); } catch (_) {}
        }
        openConvMenu({
          clientX: touchStartX,
          clientY: touchStartY,
          preventDefault: function() {},
          stopPropagation: function() {}
        });
      }, 480);
    }, { passive: true });
    btn.addEventListener('touchmove', function(e) {
      if (!longPressTimer || !e.touches || e.touches.length !== 1) return;
      const touch = e.touches[0];
      if (Math.hypot(touch.clientX - touchStartX, touch.clientY - touchStartY) > 10) {
        clearTimeout(longPressTimer);
        longPressTimer = null;
      }
    }, { passive: true });
    const cancelLongPress = function() {
      if (longPressTimer) {
        clearTimeout(longPressTimer);
        longPressTimer = null;
      }
    };
    btn.addEventListener('touchend', cancelLongPress, { passive: true });
    btn.addEventListener('touchcancel', cancelLongPress, { passive: true });
    btn.addEventListener('click', function(e) {
      if (longPressTriggered) {
        longPressTriggered = false;
        e.preventDefault();
        e.stopPropagation();
      }
    }, true);
  }

  // Add avatar class for online indicator
  const avatarDiv = wrapper.querySelector('.w-12.h-12.rounded-full');
  if (avatarDiv) {
    avatarDiv.classList.add('avatar');
    // Check if peer is online (for private chats)
    if (conv.type === 'single' && conv.is_online) {
      avatarDiv.classList.add('online');
    }
  }

  // Add status icons (pin, mute) after insertion
  if (typeof ConversationActions !== 'undefined' && ConversationActions.updateStatusIcons) {
    ConversationActions.updateStatusIcons(conv);
  }
}

function renderSidebarPreviewMarkdown(text) {
  let singleLine = String(text || '').replace(/\s*\r?\n\s*/g, ' ').trim();
  const decryptMatch = singleLine.match(/^\[((?:无法解密|無法解密|Cannot decrypt|Unable to decrypt|復号できません)[\s\S]*)\]$/i);
  if (decryptMatch) {
    singleLine = decryptMatch[1].replace(/^(无法解密|無法解密|復号できません):\s*/, '$1：');
  }
  const markdownPayload = getMarkdownPayload(singleLine);
  if (markdownPayload !== null) {
    return renderInlineMarkdown(markdownPayload);
  }
  return escapeHtml(singleLine);
}

function formatSidebarPreviewText(conv, text, senderId) {
  const previewText = text || '';
  const numericSenderId = senderId == null ? null : Number(senderId);
  if (!previewText || !numericSenderId || numericSenderId === Number(myUserId)) {
    return previewText;
  }
  return `${numericSenderId}: ${previewText}`;
}

function renderSidebarPreview(conv, text, senderId) {
  const previewText = text || '';
  const numericSenderId = senderId == null ? null : Number(senderId);
  const previewHtml = renderSidebarPreviewMarkdown(previewText);
  if (!previewText || !numericSenderId || numericSenderId === Number(myUserId)) {
    return previewHtml;
  }

  let senderLabel = null;
  if (conv) {
    if (conv.type === 'single') {
      senderLabel = conv.name || null;
    } else {
      const member = getGroupMemberInfo(conv.id, numericSenderId);
      senderLabel = member ? (member.display_name || member.username) : null;
    }
  }
  const prefix = senderLabel || String(numericSenderId);
  return escapeHtml(`${prefix}: `) + previewHtml;
}

// Server messages follow the same (created_at, id) order as history.
function olderPreview(id, at, currentId, currentAt) {
  if (!Number.isInteger(id) || !Number.isInteger(currentId) || id === currentId) return false;
  const delta = Date.parse(at) - Date.parse(currentAt);
  return delta ? delta < 0 : id < currentId;
}

function updateSidebarPreview(conv, text, time, senderId, previewId = null, createdAt = null) {
  if (!conv) return;
  const currentId = conv.previewId === undefined ? conv.last_message_id : conv.previewId;
  if (olderPreview(previewId, createdAt, currentId, conv.last_message_at)) return;
  conv.previewRevision = Symbol();
  conv.last_message_at = createdAt;
  conv.previewId = previewId;
  conv.last_message_preview = text || "";
  conv.last_message_sender_id = senderId;
  const lastMsgEl = document.getElementById(`last-msg-${conv.id}`);
  const timeEl = document.getElementById(`chat-time-${conv.id}`);
  if (lastMsgEl) lastMsgEl.innerHTML = renderConversationListPreview(conv);
  if (timeEl) timeEl.textContent = time;
}
