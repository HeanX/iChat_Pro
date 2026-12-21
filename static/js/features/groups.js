// Group Creation & Management Feature Module (extracted from static/js/chat.js)

// ============================================================================
// Create group (Sidebar Redesign)
// ============================================================================

let selectedGroupAvatarBase64 = "";
let selectedMemberIds = new Set();
let groupDraftId = "";
let groupSelectionRevision = 0;
let groupReadyFile;
let groupSubmitSnapshot = null;
let groupSubmitInFlight = false;
let groupSubmitUnknown = false;

function newGroupDraftId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 15) | 64;
  b[8] = (b[8] & 63) | 128;
  return Array.from(b, (n, i) => ([4,6,8,10].includes(i) ? '-' : '') + n.toString(16).padStart(2,'0')).join('');
}

function setGroupDraftEditingLocked(locked) {
  const nameInput = document.getElementById("group-create-name-input");
  if (nameInput) nameInput.disabled = !!locked;
  document.querySelectorAll(".group-member-checkbox-custom").forEach(cb => {
    cb.disabled = !!locked;
  });
  document.querySelectorAll(".group-add-member-item").forEach(row => {
    row.classList.toggle("pointer-events-none", !!locked);
  });
  const avatarInput = document.getElementById("group-avatar-file-input");
  if (avatarInput) avatarInput.disabled = !!locked;
}

function resetGroupCreationFlow() {
  groupDraftGeneration++;
  groupDraftId = '';
  groupDraftReady = null;
  groupSelectionRevision++;
  groupSubmitSnapshot = null;
  groupSubmitInFlight = false;
  groupSubmitUnknown = false;
  setGroupDraftEditingLocked(false);
  clearGroupAvatar();
  const submit = document.getElementById('group-create-submit-btn');
  if (submit) submit.disabled = false;
  selectedMemberIds.clear();

  const searchInput = document.getElementById("group-add-search-input");
  if (searchInput) searchInput.value = "";

  const checkboxes = document.querySelectorAll(".group-member-checkbox-custom");
  checkboxes.forEach(cb => {
    cb.checked = false;
    const row = cb.closest(".group-add-member-item");
    if (row) row.classList.remove("bg-bgSearch/40");
  });

  const listCard = document.getElementById("group-add-members-list-card");
  if (listCard) listCard.classList.remove("hidden");
  const emptyState = document.getElementById("group-add-empty-state");
  if (emptyState) emptyState.classList.add("hidden");

  const nameInput = document.getElementById("group-create-name-input");
  if (nameInput) nameInput.value = "";

  filterGroupAddMembers("");
  updateGroupMemberCount();
}

function filterGroupAddMembers(query) {
  const trimmed = (query || "").toLowerCase().trim();
  const items = document.querySelectorAll(".group-add-member-item");
  let visibleCount = 0;

  items.forEach(item => {
    const username = (item.getAttribute("data-username") || "").toLowerCase();
    const nickname = (item.getAttribute("data-nickname") || "").toLowerCase();
    if (!trimmed || username.includes(trimmed) || nickname.includes(trimmed)) {
      item.classList.remove("hidden");
      visibleCount++;
    } else {
      item.classList.add("hidden");
    }
  });

  const listCard = document.getElementById("group-add-members-list-card");
  const emptyState = document.getElementById("group-add-empty-state");

  if (visibleCount === 0 && trimmed.length >= 2) {
    fetch('/contacts/search/?q=' + encodeURIComponent(trimmed))
      .then(r => r.json())
      .then(data => {
        if (data.results && data.results.length > 0) {
          if (emptyState) emptyState.classList.add("hidden");
          if (listCard) listCard.classList.remove("hidden");

          data.results.forEach(user => {
            let existing = document.querySelector(`.group-add-member-item[data-user-id="${user.id}"]`);
            if (!existing) {
              const row = document.createElement("div");
              row.className = "settings-template-row group-add-member-item cursor-pointer";
              row.setAttribute("data-user-id", user.id);
              row.setAttribute("data-username", user.username);
              row.setAttribute("data-nickname", user.nickname || "");

              const isChecked = selectedMemberIds.has(String(user.id)) ? "checked" : "";
              const initials = user.username.slice(0, 1).toUpperCase();

              row.innerHTML = `
                <div class="flex items-center justify-center group-member-checkbox-wrap">
                  <input type="checkbox" class="group-member-checkbox-custom w-5 h-5 rounded border-borderColor text-brand-light focus:ring-brand-light bg-transparent" value="${escapeHtml(user.id)}" ${isChecked}>
                </div>
                <div class="w-10 h-10 rounded-full text-white flex items-center justify-center font-bold text-sm bg-brand-light flex-shrink-0 overflow-hidden">
                  <span>${escapeHtml(initials)}</span>
                </div>
                <div class="settings-template-row-main">
                  <span class="settings-template-row-title">${escapeHtml(user.nickname || user.username)}</span>
                  <span class="settings-template-row-subtitle">${user.user_type === 'agent' ? '智能代理' : (user.user_type === 'bot' ? '机器人' : (user.username.toLowerCase().endsWith('bot') ? '机器人' : '未添加联系人'))}</span>
                </div>
              `;
              const checkboxWrap = row.querySelector(".group-member-checkbox-wrap");
              if (checkboxWrap) {
                checkboxWrap.addEventListener("click", (ev) => ev.stopPropagation());
              }
              const checkboxInput = row.querySelector(".group-member-checkbox-custom");
              if (checkboxInput) {
                checkboxInput.addEventListener("click", () => updateGroupMemberCount());
              }
              row.onclick = () => toggleGroupMemberSelection(row, user.id);
              if (listCard) listCard.appendChild(row);
            }
          });
        } else {
          if (listCard && listCard.children.length === 0) listCard.classList.add("hidden");
          if (emptyState) emptyState.classList.remove("hidden");
        }
      });
  } else {
    if (visibleCount === 0) {
      if (listCard) listCard.classList.add("hidden");
      if (emptyState) emptyState.classList.remove("hidden");
    } else {
      if (listCard) listCard.classList.remove("hidden");
      if (emptyState) emptyState.classList.add("hidden");
    }
  }
}

function toggleGroupMemberSelection(rowEl, userId) {
  if (groupSubmitInFlight || groupSubmitUnknown) return;
  const cb = rowEl.querySelector(".group-member-checkbox-custom");
  if (cb) {
    cb.checked = !cb.checked;
    if (cb.checked) {
      rowEl.classList.add("bg-bgSearch/40");
      selectedMemberIds.add(String(userId));
    } else {
      rowEl.classList.remove("bg-bgSearch/40");
      selectedMemberIds.delete(String(userId));
    }
    updateGroupMemberCount();
    groupSelectionRevision++;
  }
}

function updateGroupMemberCount() {
  if (groupSubmitInFlight || groupSubmitUnknown) return;
  const checkboxes = document.querySelectorAll(".group-member-checkbox-custom");
  checkboxes.forEach(cb => {
    const row = cb.closest(".group-add-member-item");
    if (cb.checked) {
      selectedMemberIds.add(String(cb.value));
      if (row) row.classList.add("bg-bgSearch/40");
    } else {
      selectedMemberIds.delete(String(cb.value));
      if (row) row.classList.remove("bg-bgSearch/40");
    }
  });

  groupSelectionRevision++;
  const nextBtn = document.getElementById("group-add-next-btn");
  if (nextBtn) {
    if (selectedMemberIds.size > 0) {
      nextBtn.classList.remove("opacity-50", "pointer-events-none");
    } else {
      nextBtn.classList.add("opacity-50", "pointer-events-none");
    }
  }
}

function goToGroupCreateFinalStep() {
  if (selectedMemberIds.size === 0) {
    window.showToast(_t4("Please select at least one member", "请选择至少一位成员", "請選擇至少一位成員", "メンバーを少なくとも1人選択してください"));
    return;
  }

  navigateSidebar('group-create-final');

  const countEl = document.getElementById("group-create-members-count");
  if (countEl) countEl.textContent = _t4(selectedMemberIds.size + " people", selectedMemberIds.size + " 人", selectedMemberIds.size + " 人", selectedMemberIds.size + " 人");

  const listEl = document.getElementById("group-create-selected-list");
  if (listEl) {
    listEl.innerHTML = "";
    selectedMemberIds.forEach(uid => {
      const row = document.querySelector(`.group-add-member-item[data-user-id="${uid}"]`);
      if (row) {
        const title = row.querySelector(".settings-template-row-title").textContent.trim();
        const avatarHtml = escapeHtml(title.slice(0, 2).toUpperCase());

        const item = document.createElement("div");
        item.className = "settings-template-row py-2";
        item.innerHTML = `
          <div${peerAvatarAttr(uid)} class="w-8 h-8 rounded-full text-white flex items-center justify-center font-bold text-xs flex-shrink-0 overflow-hidden bg-brand-light">
            ${avatarHtml}
          </div>
          <div class="settings-template-row-main">
            <span class="settings-template-row-title text-sm">${escapeHtml(title)}</span>
          </div>
          <button class="p-1 rounded-full text-textSecondary hover:text-red-500 transition-colors" data-ichat-onclick="removeSelectedMemberStep2('${escapeHtml(uid)}')">
            <i data-lucide="x" class="w-4 h-4"></i>
          </button>
        `;
        listEl.appendChild(item);
      }
    });
    if (window.lucide && typeof window.lucide.createIcons === 'function') {
      window.lucide.createIcons();
    }
  }
}

function removeSelectedMemberStep2(uid) {
  if (groupSubmitInFlight || groupSubmitUnknown) return;
  selectedMemberIds.delete(String(uid));

  const cb = document.querySelector(`.group-member-checkbox-custom[value="${uid}"]`);
  if (cb) cb.checked = false;

  const row = document.querySelector(`.group-add-member-item[data-user-id="${uid}"]`);
  if (row) row.classList.remove("bg-bgSearch/40");

  goToGroupCreateFinalStep();
  if (selectedMemberIds.size === 0) {
    navigateSidebar('group-add-members');
  }
}

// Keep the draft file, preview and serializable value under one owner.
let groupDraftGeneration = 0;
let groupAvatarReader = null;
let groupAvatarFailed = false;

let groupSessionLeaving = false;
let groupSessionEnded = false;
window.addEventListener('ichat:session-leaving', () => {
  groupSessionLeaving = true;
  groupPageEpoch++;
});
window.addEventListener('ichat:session-kept', () => {
  groupSessionLeaving = false;
});
window.addEventListener('ichat:session-ended', () => {
  groupSessionEnded = true;
  groupPageEpoch++;
  resetGroupCreationFlow();
});

// A sidebar transition (including Back to member selection) keeps this draft.
// A document leaving the page must not let an old reader publish after restore.
window.addEventListener('beforeunload', event => {
  if (hasActiveGroupDraft() && !groupSubmitInFlight) {
    event.preventDefault();
    event.returnValue = '';
  }
});
window.addEventListener('pagehide', () => {
  groupPageEpoch++;
  const reader = groupAvatarReader;
  groupAvatarReader = null;
  if (reader) reader.abort();
});
window.addEventListener('ichat:profile-restored', () => {
  if (!isProfileOwnerCurrent()) return;
  const input = document.getElementById('group-avatar-file-input');
  if (input?.files.length && !selectedGroupAvatarBase64 && !groupAvatarReader) previewGroupAvatar(input);
  if (!input?.files.length && selectedGroupAvatarBase64) {
    clearGroupAvatar();
    groupAvatarFailed = true;
  }
});

function hasActiveGroupDraft() {
  return !!(selectedMemberIds.size || groupAvatarReader || selectedGroupAvatarBase64 ||
    document.getElementById('group-avatar-file-input')?.files?.length ||
    document.getElementById('group-create-name-input')?.value.trim());
}

function clearGroupAvatar() {
  groupReadyFile = undefined;
  const reader = groupAvatarReader;
  groupAvatarReader = null;
  if (reader) reader.abort();
  selectedGroupAvatarBase64 = '';
  groupAvatarFailed = false;
  const preview = document.getElementById('group-avatar-preview');
  if (preview) {
    preview.removeAttribute('src');
    preview.classList.add('hidden');
  }
  document.getElementById('group-avatar-placeholder')?.classList.remove('hidden');
  const input = document.getElementById('group-avatar-file-input');
  if (input) input.value = '';
}

function previewGroupAvatar(input) {
  if (groupSubmitInFlight || groupSubmitUnknown) return;
  if (input !== document.getElementById('group-avatar-file-input')) return;
  const file = input.files?.[0];
  if (!file) {
    const lost = !!(groupReadyFile || groupAvatarReader || groupAvatarFailed);
    clearGroupAvatar();
    groupAvatarFailed = lost;
    return;
  }
  groupSelectionRevision++;
  groupReadyFile = undefined;
  const draft = groupDraftGeneration;
  const previous = groupAvatarReader;
  const reader = new FileReader();
  groupAvatarReader = reader;
  if (previous) previous.abort();
  selectedGroupAvatarBase64 = '';
  groupAvatarFailed = false;
  const preview = document.getElementById('group-avatar-preview');
  const placeholder = document.getElementById('group-avatar-placeholder');
  preview.classList.add('hidden');
  preview.removeAttribute('src');
  placeholder.classList.remove('hidden');

  function current() {
    return reader === groupAvatarReader && draft === groupDraftGeneration &&
      input.isConnected && input.files[0] === file && preview.isConnected && placeholder.isConnected &&
      isProfileOwnerCurrent();
  }
  function fail() {
    if (!current()) return;
    clearGroupAvatar();
    groupAvatarFailed = true;
    window.showToast(_t4('Select the group photo again', '请重新选择群头像', '請重新選擇群組頭像', 'グループ画像を選び直してください'));
  }
  reader.onerror = reader.onabort = fail;
  reader.onload = function() {
    if (!current()) return;
    if (!reader.result) return fail();
    groupReadyFile = file;
    selectedGroupAvatarBase64 = reader.result;
    preview.src = reader.result;
    preview.classList.remove('hidden');
    placeholder.classList.add('hidden');
    groupAvatarReader = null;
  };
  try {
    reader.readAsDataURL(file);
  } catch {
    fail();
  }
}

// A document proof is issued at page render. Never refresh it from another login.
let groupPageEpoch = 0;
let groupSwitchPending = false;
const groupLoginCookie = getCookie('csrftoken');

function groupLoginCurrent() {
  // Login rotates CSRF even if the replacement account has the same user ID.
  // This is a late-response guard only. The server checks the actual session.
  return !groupSessionEnded && !groupSessionLeaving && !groupSwitchPending && !!groupLoginCookie && groupLoginCookie === getCookie('csrftoken') &&
    isProfileOwnerCurrent();
}
let groupDraftReady = null;

async function groupRequest(snapshot, action) {
  const headers = {
    'X-CSRFToken': getCookie('csrftoken'),
    'X-Group-Document': groupDocument,
    "X-Group-Draft": snapshot.draftId,
    "X-Group-Submit": snapshot.submitId,
    ...window.iChatAuthenticatedE2EE?.capabilityHeaders
  };
  if (!action) headers['Content-Type'] = 'application/json';
  const response = await fetch(action ? '/api/groups/commands/' : '/api/groups/', {
    method: 'POST', headers, cache: 'no-store', redirect: 'error', mode: 'same-origin',
    body: action ? new URLSearchParams({action}) : snapshot.body,
    signal: AbortSignal.timeout(30000)
  });
  const data = await response.json();
  if (!response.ok || data.command !== snapshot.draftId) {
    throw Object.assign(new Error('Group command rejected'), {status:response.status, code:data.error});
  }
  return data;
}

function bindGroupDraft() {
  groupDraftId = newGroupDraftId();
  const draftId = groupDraftId;
  groupDraftReady = groupRequest({draftId, submitId:draftId}, 'begin').catch(() => null);
}

function groupSnapshotCurrent(snapshot) {
  return snapshot === groupSubmitSnapshot && groupDraftId === snapshot.draftId &&
    snapshot.generation === groupDraftGeneration && groupLoginCurrent();
}

async function submitCreateGroupForm() {
  if (groupSubmitInFlight || !groupLoginCurrent() || lastSidebarView !== 'group-create-final') return;
  const checking = groupSubmitUnknown;
  if (!checking) {
    const input = document.getElementById('group-avatar-file-input');
    if (groupAvatarReader || groupAvatarFailed || input.files[0] !== groupReadyFile ||
        Boolean(groupReadyFile) !== Boolean(selectedGroupAvatarBase64)) {
      window.showToast(_t4('Wait or select the photo again', '请等待读取或重新选择群头像', '請等待讀取或重選群組頭像', '画像を選び直してください'));
      return;
    }
    const name = document.getElementById('group-create-name-input').value.trim();
    if (!name || !selectedMemberIds.size) {
      window.showToast(_t4('Enter a name and select members', '请输入群名并选择成员', '請輸入群名並選擇成員', '名前とメンバーを指定してください'));
      return;
    }
    if (!groupDraftReady) return;
    const snapshot = Object.freeze({
      draftId: groupDraftId, submitId: groupDraftId, generation: groupDraftGeneration,
      ready: groupDraftReady, body: JSON.stringify({
        name, selection: groupSelectionRevision, avatar: selectedGroupAvatarBase64,
        initial_member_ids: Array.from(selectedMemberIds, Number)
      })
    });
    groupSubmitSnapshot = snapshot;
  }
  const snapshot = groupSubmitSnapshot;
  const page = groupPageEpoch;
  const current = () => groupSnapshotCurrent(snapshot) && page === groupPageEpoch &&
    lastSidebarView === 'group-create-final';
  const button = document.getElementById('group-create-submit-btn');
  button.disabled = true;
  groupSubmitInFlight = true;
  setGroupDraftEditingLocked(true);
  try {
    let result;
    if (!checking) {
      let ready = await snapshot.ready;
      if (!current()) return;
      if (!ready) {
        groupDraftReady = groupRequest(snapshot, 'begin').catch(() => null);
        ready = await groupDraftReady;
      }
      if (!current()) return;
      if (ready?.state !== 'pending') {
        window.showToast(_t4('Draft unavailable. Check your login.', '草稿不可用，请核对登录状态', '草稿無法使用，請核對登入狀態', 'ログインを確認してください'));
        return;
      }
      groupSubmitUnknown = true;
      try {
        await groupRequest(snapshot);
      } catch (err) {
        if (!current()) return;
        if (err.status === 400 || (err?.status === 503 && err.code === 'group_avatar_unavailable')) {
          // Definitive validation failures still require a terminal receipt.
          result = await groupRequest(snapshot, 'cancel');
          if (current() && result.state === 'failed' && selectedGroupAvatarBase64) {
            clearGroupAvatar();
            groupAvatarFailed = true;
          }
        }
      }
      if (!current()) return;
    }
    // Check even a successful response under the current cookie before touching the UI.
    result ??= await groupRequest(snapshot, 'status');
    if (!current()) return;
    if (result.state === 'pending') result = await groupRequest(snapshot, 'cancel');
    if (!current()) return;
    if (result.state === 'committed' && result.id) {
      // Never hydrate an unrelated account's full conversation list from a late response.
      fetchConversations.latest = Symbol();
      if (!conversationsById[result.id]) {
        conversationsById[result.id] = result;
        conversations.unshift(result);
      }
      resetGroupCreationFlow();
      navigateSidebar('chat');
      renderChatList();
      selectChat(String(result.id));
      window.showToast(_t4('Group created', '群组已创建', '群組已建立', 'グループを作成しました'));
    } else if (['failed','cancelled','expired'].includes(result.state)) {
      groupSubmitUnknown = false;
      groupSubmitSnapshot = null;
      groupSubmitInFlight = false;
      setGroupDraftEditingLocked(false);
      button.disabled = false;
      bindGroupDraft();
      window.showToast(groupAvatarFailed
        ? _t4('Select the photo again', '请重新选择群头像', '請重新選擇群組頭像', '画像を選び直してください')
        : _t4('Not created. Draft kept.', '未建群，草稿已保留', '未建立群組，已保留下草稿', '未作成です。下書きを保持しました'));
    }
  } catch {
    // Keep the same ID. The next click checks status; it never repeats a POST to create.
  } finally {
    if (groupSubmitSnapshot === snapshot && groupDraftId === snapshot.draftId &&
        isProfileOwnerCurrent() && groupLoginCookie === getCookie('csrftoken')) {
      groupSubmitInFlight = false;
      button.disabled = false;
      setGroupDraftEditingLocked(groupSubmitUnknown);
      if (groupSubmitUnknown && current()) window.showToast(_t4(
        'Click again to check status', '结果待确认，再次点击仅查询状态', '再次點擊僅查詢狀態', '再度押すと状態を確認します'));
    }
  }
}

// ============================================================================
// Group Management Sidebar
// ============================================================================

function getManagedGroupId() {
  return activeGroupManageId || activeChatId;
}

function getManagedGroupConv() {
  const groupId = getManagedGroupId();
  return groupId ? conversationsById[groupId] : null;
}

function getMyGroupManageMember() {
  return groupManageState.members.find(function(member) {
    return Number(member.user_id) === Number(myUserId);
  }) || null;
}

function canManageGroupMembers() {
  const me = getMyGroupManageMember();
  return !!me && (me.role === "owner" || me.role === "admin");
}

function canOwnerManageGroup() {
  const me = getMyGroupManageMember();
  return !!me && me.role === "owner";
}

function groupManageMemberAvatarHtml(member, sizeClass) {
  const classes = sizeClass || "chat-details-member-avatar";
  const color = member && /^#[0-9a-fA-F]{6}$/.test(member.avatar_color || "") ? member.avatar_color : "#5c6bc0";
  const initials = (member && (member.initials || member.display_name || member.username || "?")) || "?";
  return `<div${peerAvatarAttr(member?.user_id)} class="${classes} rounded-full text-white flex items-center justify-center font-bold text-sm flex-shrink-0" style="background-color:${color}">${escapeHtml(String(initials).slice(0, 2).toUpperCase())}</div>`;
}

async function fetchGroupManageState(groupId) {
  const membersData = await apiFetch(`/api/groups/${groupId}/members-advanced/`);
  let announcementData = { announcement: null };
  let inviteCandidatesData = { candidates: [] };
  try {
    announcementData = await apiFetch(`/api/groups/${groupId}/announcement/`);
  } catch (err) {
    console.warn("Failed to load group announcement", err);
  }
  try {
    inviteCandidatesData = await apiFetch(`/api/groups/${groupId}/invite-candidates/`);
  } catch (err) {
    console.warn("Failed to load group invite candidates", err);
  }
  groupManageState.group = membersData;
  groupManageState.members = membersData.members || [];
  groupManageState.pendingInvitations = membersData.pending_invitations || [];
  groupManageState.inviteCandidates = inviteCandidatesData.candidates || [];
  groupManageState.announcement = announcementData.announcement || null;
  groupMembersByConversation[groupId] = {};
  groupManageState.members.forEach(function(member) {
    groupMembersByConversation[groupId][member.user_id] = member;
  });
}

async function navigateToGroupManage(groupId) {
  const conv = conversationsById[groupId || activeChatId];
  if (!conv || conv.type !== "group") {
    window.showToast(currentLanguage === "zh" ? "请选择一个群聊" : "Select a group chat first.");
    return;
  }
  activeGroupManageId = conv.id;
  groupManageState.mode = "manage";
  groupManageState.inviteOpen = false;
  openGroupSubPanel("manage");
  await refreshGroupManageSidebar();
}

function showRightPanelMainView() {
  const mainView = document.getElementById("right-panel-main-view");
  const manageView = document.getElementById("right-panel-group-manage-view");
  const inviteView = document.getElementById("right-panel-group-invite-view");
  if (manageView) manageView.classList.add("hidden");
  if (inviteView) inviteView.classList.add("hidden");
  if (mainView) mainView.classList.remove("hidden");
}

async function openGroupInviteFromDetails(groupId) {
  const conv = conversationsById[groupId || activeChatId];
  if (!conv || conv.type !== "group") {
    window.showToast(currentLanguage === "zh" ? "请选择一个群聊" : "Select a group chat first.");
    return;
  }
  activeGroupManageId = conv.id;
  groupManageState.mode = "invite";
  groupManageState.inviteOpen = true;
  openGroupSubPanel("invite");
  await refreshGroupManageSidebar();
}

function openGroupManagePanel() {
  openGroupSubPanel(groupManageState.mode === "invite" ? "invite" : "manage");
}

function openGroupSubPanel(mode) {
  const mainView = document.getElementById("right-panel-main-view");
  const manageView = document.getElementById("right-panel-group-manage-view");
  const inviteView = document.getElementById("right-panel-group-invite-view");
  const rightPanel = document.getElementById("right-panel");
  if (mainView) mainView.classList.add("hidden");
  if (manageView) manageView.classList.toggle("hidden", mode !== "manage");
  if (inviteView) inviteView.classList.toggle("hidden", mode !== "invite");
  if (rightPanel) rightPanel.classList.remove("collapsed");
}

function closeGroupManagePanel() {
  showRightPanelMainView();
  groupManageState.inviteOpen = false;
  groupManageState.mode = "manage";
  if (activeChatId && conversationsById[activeChatId]) {
    updateDetailsPanelRich(conversationsById[activeChatId]);
  }
}

async function refreshGroupManageSidebar() {
  const groupId = getManagedGroupId();
  if (!groupId) return;
  const isInviteMode = groupManageState.mode === "invite";
  const loading = document.getElementById(isInviteMode ? "group-invite-loading" : "group-manage-loading");
  const loaded = document.getElementById(isInviteMode ? "group-invite-loaded" : "group-manage-loaded");
  if (loading) loading.classList.remove("hidden");
  if (loaded) loaded.classList.add("hidden");
  try {
    await fetchGroupManageState(groupId);
    renderGroupManageSidebar();
    renderGroupInviteSidebar();
  } catch (err) {
    console.error("Failed to load group management panel:", err);
    window.showToast(err.message || (currentLanguage === "zh" ? "加载群管理失败" : "Could not load group management."));
  } finally {
    if (loading) loading.classList.add("hidden");
    if (loaded) loaded.classList.remove("hidden");
  }
}

function renderGroupManageSidebar() {
  const conv = getManagedGroupConv();
  if (!conv) return;
  const group = groupManageState.group || {};
  const members = groupManageState.members || [];
  const me = getMyGroupManageMember();
  const canAdmin = canManageGroupMembers();
  const canOwner = canOwnerManageGroup();
  const panelTitle = document.getElementById("group-manage-panel-title");
  if (panelTitle) panelTitle.textContent = _t4('Group Management', '群组管理', '群組管理', 'グループ管理');

  const avatar = document.getElementById("group-manage-avatar");
  if (avatar) {
    if (conv.avatar_url || group.avatar) {
      avatar.innerHTML = `<img src="${escapeHtml(conv.avatar_url || group.avatar)}" alt="" class="w-full h-full rounded-full object-cover">`;
      avatar.style.backgroundColor = "transparent";
    } else {
      avatar.textContent = conv.initials || String(group.name || conv.name || "G").slice(0, 2).toUpperCase();
      avatar.style.backgroundColor = conv.avatar_color || "#5c6bc0";
    }
    avatar.classList.toggle("cursor-pointer", canOwner);
    avatar.title = canOwner ? _t4("Tap to change group avatar", "点击修改群头像", "點擊修改群頭像", "タップしてグループアバターを変更") : "";
  }

  const name = document.getElementById("group-manage-name");
  if (name) {
    name.textContent = group.name || conv.name || "";
    name.classList.toggle("cursor-pointer", canOwner);
    name.classList.toggle("hover:underline", canOwner);
    name.title = canOwner ? _t4("Tap to edit group name", "点击修改群名称", "點擊修改群名稱", "タップしてグループ名を編集") : "";
  }
  const count = document.getElementById("group-manage-member-count");
  if (count) count.textContent = (members.length || conv.member_count || 0) + " " + _t4("members", "位成员", "位成員", "メンバー");
  const myRole = document.getElementById("group-manage-my-role");
  if (myRole) myRole.textContent = me ? getRoleTranslation(me.role) : "";

  const settings = document.getElementById("group-manage-settings-section");
  if (settings) settings.classList.toggle("hidden", !canAdmin);
  const annActions = document.getElementById("group-announcement-actions");
  if (annActions) annActions.classList.toggle("hidden", !canAdmin);
  const disbandBtn = document.getElementById("group-manage-disband-btn");
  if (disbandBtn) disbandBtn.classList.toggle("hidden", !canOwner);

  renderGroupManageAnnouncement();
  renderGroupManagePendingInvitations();
  renderGroupManageMembers();
  if (typeof window !== "undefined" && typeof window.decorateTelegramAvatars === "function") window.decorateTelegramAvatars(document.getElementById("right-panel-group-manage-view"));
  if (window.lucide) window.lucide.createIcons();
}

function renderGroupInviteSidebar() {
  const conv = getManagedGroupConv();
  const content = document.getElementById("group-invite-content");
  if (!conv || !content) return;
  const group = groupManageState.group || {};
  const members = groupManageState.members || [];
  const me = getMyGroupManageMember();
  const avatar = document.getElementById("group-invite-avatar");
  if (avatar) {
    if (conv.avatar_url || group.avatar) {
      avatar.innerHTML = `<img src="${escapeHtml(conv.avatar_url || group.avatar)}" alt="" class="w-full h-full rounded-full object-cover">`;
      avatar.style.backgroundColor = "transparent";
    } else {
      avatar.textContent = conv.initials || String(group.name || conv.name || "G").slice(0, 2).toUpperCase();
      avatar.style.backgroundColor = conv.avatar_color || "#5c6bc0";
    }
  }
  const name = document.getElementById("group-invite-name");
  if (name) name.textContent = group.name || conv.name || "";
  const count = document.getElementById("group-invite-member-count");
  if (count) count.textContent = (members.length || conv.member_count || 0) + " " + _t4("members", "位成员", "位成員", "メンバー");
  const myRole = document.getElementById("group-invite-my-role");
  if (myRole) myRole.textContent = me ? getRoleTranslation(me.role) : "";
  renderGroupManageInviteList();
  if (typeof window !== "undefined" && typeof window.decorateTelegramAvatars === "function") window.decorateTelegramAvatars(document.getElementById("right-panel-group-invite-view"));
  if (window.lucide) window.lucide.createIcons();
}

function renderGroupManageAnnouncement() {
  const content = document.getElementById("group-announcement-content");
  if (!content) return;
  const ann = groupManageState.announcement;
  if (!ann || !ann.content) {
    content.innerHTML = `<span class="text-textSecondary italic">${_t4("No announcement", "暂无公告", "暫無公告", "公告はありません")}</span>`;
    return;
  }
  content.innerHTML = `<div class="whitespace-pre-wrap leading-relaxed">${escapeHtml(ann.content)}</div>
    <div class="text-[10px] text-textSecondary mt-2">${escapeHtml(ann.author_username || "")}</div>`;
}

function renderGroupManagePendingInvitations() {
  const section = document.getElementById("group-manage-pending-section");
  const list = document.getElementById("group-manage-pending-list");
  if (!section || !list) return;
  const invitations = groupManageState.pendingInvitations || [];
  section.classList.toggle("hidden", invitations.length === 0);
  list.innerHTML = invitations.map(function(inv) {
    const member = {
      display_name: inv.invitee_display_name,
      username: inv.invitee_username,
      initials: inv.invitee_initials,
      avatar_color: inv.invitee_avatar_color,
      user_id: inv.invitee_id,
    };
    return `<div class="group-manage-invite-row">
      ${groupManageMemberAvatarHtml(member)}
      <div class="chat-details-member-copy">
        <div class="chat-details-member-name">${escapeHtml(inv.invitee_display_name || inv.invitee_username || "Unknown")}</div>
        <div class="chat-details-member-status">${_t4("Invited by", "由", "由", "招待者:")} @${escapeHtml(inv.inviter_username || "")}</div>
      </div>
      <div class="group-manage-member-actions">
        <button data-ichat-onclick="groupManageApproveInvitation(${Number(inv.id)})" title="${_t4("Approve invitation", "同意邀请", "同意邀請", "招待を承認")}"><i data-lucide="check" class="w-4 h-4"></i></button>
        <button data-ichat-onclick="groupManageRejectInvitation(${Number(inv.id)})" title="${_t4("Reject invitation", "拒绝邀请", "拒絕邀請", "招待を拒否")}"><i data-lucide="x" class="w-4 h-4"></i></button>
      </div>
    </div>`;
  }).join("");
}

function renderGroupManageMembers() {
  const list = document.getElementById("group-manage-members-list");
  const header = document.getElementById("group-manage-members-header");
  if (!list) return;
  const members = (groupManageState.members || []).slice().sort(function(a, b) {
    const rank = { owner: 0, admin: 1, member: 2 };
    return (rank[a.role] || 3) - (rank[b.role] || 3) || String(a.display_name || a.username).localeCompare(String(b.display_name || b.username));
  });
  if (header) header.textContent = currentLanguage === "zh" ? `成员 (${members.length})` : `Members (${members.length})`;
  list.innerHTML = members.map(function(member) {
    const canAct = Number(member.user_id) !== Number(myUserId);
    const actions = groupManageMemberActions(member, canAct);
    return `<div class="group-manage-member-row"
        data-user-id="${escapeHtml(member.user_id)}"
        data-search="${escapeHtml((member.display_name || "") + " " + (member.username || "") + " " + getRoleTranslation(member.role))}">
      ${groupManageMemberAvatarHtml(member)}
      <div class="chat-details-member-copy">
        <div class="chat-details-member-name">${escapeHtml(member.display_name || member.username || "Unknown")}</div>
        <div class="chat-details-member-status">@${escapeHtml(member.username || "")}</div>
      </div>
      <div class="group-manage-member-actions-wrap">
        <span class="chat-details-member-role">${escapeHtml(getRoleTranslation(member.role))}</span>
        ${actions}
      </div>
    </div>`;
  }).join("") || `<div class="text-xs text-textSecondary text-center py-6">${currentLanguage === "zh" ? "暂无成员" : "No members"}</div>`;
  if (typeof window !== "undefined" && typeof window.decorateTelegramAvatars === "function") window.decorateTelegramAvatars(list);
}

async function groupManageApproveInvitation(invitationId) {
  if (!invitationId) return;
  try {
    await apiFetch(`/api/group-invitations/${invitationId}/approve/`, { method: "POST" });
    window.showToast(currentLanguage === "zh" ? "已批准，等待对方同意" : "Approved. Waiting for the invitee.");
    await refreshGroupManageAfterMutation();
  } catch (err) {
    window.showToast(err.message || (currentLanguage === "zh" ? "批准失败" : "Approval failed."));
  }
}

async function groupManageRejectInvitation(invitationId) {
  if (!invitationId) return;
  try {
    await apiFetch(`/api/group-invitations/${invitationId}/reject/`, { method: "POST" });
    window.showToast(currentLanguage === "zh" ? "已拒绝邀请" : "Invitation rejected.");
    await refreshGroupManageAfterMutation();
  } catch (err) {
    window.showToast(err.message || (currentLanguage === "zh" ? "拒绝失败" : "Reject failed."));
  }
}

function groupManageMemberActions(member, canAct) {
  if (!canAct) return "";
  const role = String(member.role || "member").toLowerCase();
  const buttons = [];
  if (canOwnerManageGroup()) {
    if (role === "member") {
      buttons.push(`<button data-ichat-onclick="groupManagePromoteMember(${Number(member.user_id)})" class="p-1.5 rounded-full hover:bg-bgSearch text-textSecondary hover:text-brand-light" title="${_t4('Set admin', '设为管理员', '設為管理員', '管理者に設定')}"><i data-lucide="shield-plus" class="w-4 h-4"></i></button>`);
    } else if (role === "admin") {
      buttons.push(`<button data-ichat-onclick="groupManageDemoteMember(${Number(member.user_id)})" class="p-1.5 rounded-full hover:bg-bgSearch text-textSecondary hover:text-amber-500" title="${_t4('Remove admin', '撤销管理员', '撤銷管理員', '管理者を削除')}"><i data-lucide="shield-minus" class="w-4 h-4"></i></button>`);
    }
    if (role !== "owner") {
      buttons.push(`<button data-ichat-onclick="groupManageTransferOwner(${Number(member.user_id)})" class="p-1.5 rounded-full hover:bg-bgSearch text-textSecondary hover:text-purple-500" title="${_t4('Transfer owner', '转让群主', '轉讓群主', 'オーナー権限を譲渡')}"><i data-lucide="crown" class="w-4 h-4"></i></button>`);
    }
  }
  if (canManageGroupMembers() && role !== "owner" && (canOwnerManageGroup() || role === "member")) {
    buttons.push(`<button data-ichat-onclick="groupManageRemoveMember(${Number(member.user_id)})" class="p-1.5 rounded-full hover:bg-bgSearch text-textSecondary hover:text-red-500" title="${_t4('Remove member', '移出群组', '移出群組', 'メンバーを削除')}"><i data-lucide="user-minus" class="w-4 h-4"></i></button>`);
  }
  return buttons.length ? `<div class="group-manage-member-actions">${buttons.join("")}</div>` : "";
}

function groupManageFilterMembers(query) {
  const cleaned = String(query || "").trim().toLowerCase();
  document.querySelectorAll(".group-manage-member-row").forEach(function(row) {
    const haystack = String(row.dataset.search || "").toLowerCase();
    row.classList.toggle("hidden", !!cleaned && !haystack.includes(cleaned));
  });
}

function getInviteCandidateAvatarHtml(contact) {
  const initials = String(contact.initials || contact.display_name || contact.username || "?").slice(0, 2).toUpperCase();
  return `<div class="chat-details-member-avatar"${peerAvatarAttr(contact.user_id)} style="background-color:${escapeHtml(contact.avatar_color || "#5c6bc0")}">${escapeHtml(initials)}</div>`;
}

function getContactCandidatesFromSidebar() {
  const map = new Map(groupInviteContactCache);
  (groupManageState.inviteCandidates || []).forEach(function(contact) {
    const id = Number(contact.user_id);
    if (!id) return;
    map.set(id, Object.assign({}, map.get(id) || {}, contact, {
      user_id: id,
      username: contact.username || "",
      display_name: contact.display_name || contact.username || "",
      can_invite: contact.can_invite !== false,
      reason_code: contact.reason_code || "available",
      reason: contact.reason || (currentLanguage === "zh" ? "可邀请" : "Available"),
      user_type: contact.user_type || "user",
    }));
  });
  document.querySelectorAll(".group-add-member-item[data-user-id]").forEach(function(row) {
    const id = Number(row.dataset.userId);
    if (!id || map.has(id)) return;
    const title = row.querySelector(".settings-template-row-title");
    map.set(id, {
      user_id: id,
      username: row.dataset.username || "",
      display_name: title ? title.textContent.trim() : (row.dataset.username || ""),
      can_invite: true,
      reason_code: "available",
      reason: currentLanguage === "zh" ? "可邀请" : "Available",
    });
  });
  document.querySelectorAll("#sidebar-contacts-content .avatar-clickable[data-user-id]").forEach(function(avatar) {
    const id = Number(avatar.dataset.userId);
    if (!id || map.has(id)) return;
    const row = avatar.closest("[data-contact-search]");
    const nameEl = row ? row.querySelector(".contacts-row-name, p.text-sm, .settings-template-row-title") : null;
    const username = row ? String(row.dataset.contactSearch || "").trim() : "";
    const displayName = nameEl ? nameEl.textContent.trim() : username;
    map.set(id, {
      user_id: id,
      username: username,
      display_name: displayName || username,
      can_invite: true,
      reason_code: "available",
      reason: currentLanguage === "zh" ? "可邀请" : "Available",
    });
  });
  groupInviteContactCache = map;
  return Array.from(map.values());
}

function renderGroupManageInviteList(query) {
  const list = document.getElementById("group-manage-invite-list");
  if (!list) return;
  const input = document.getElementById("group-manage-invite-search");
  const cleaned = String(query != null ? query : (input ? input.value : "")).trim().toLowerCase();
  const candidates = getContactCandidatesFromSidebar().filter(function(contact) {
    if (!cleaned) return true;
    const haystack = String((contact.display_name || "") + " " + (contact.username || "") + " " + (contact.reason || "")).toLowerCase();
    return haystack.includes(cleaned);
  });
  list.innerHTML = candidates.map(function(contact) {
    const canInvite = contact.can_invite !== false;
    const statusText = contact.reason || (canInvite ? _t4("Available", "可邀请", "可邀請", "招待可能") : "");
    const statusClass = canInvite ? "group-invite-status is-ready" : "group-invite-status is-disabled";
    const actionHtml = canInvite
      ? `<button type="button" data-ichat-onclick="groupManageInviteMember(${Number(contact.user_id)})" class="group-invite-check-btn" title="${_t4("Invite", "邀请", "邀請", "招待")}"><i data-lucide="check"></i></button>`
      : `<span class="group-invite-check-btn is-disabled" title="${escapeHtml(statusText)}"><i data-lucide="check"></i></span>`;
    return `<div class="group-manage-invite-row${canInvite ? "" : " is-disabled"}"
        data-search="${escapeHtml((contact.display_name || "") + " " + (contact.username || "") + " " + statusText)}">
      ${getInviteCandidateAvatarHtml(contact)}
      <div class="chat-details-member-copy">
        <div class="chat-details-member-name">${escapeHtml(contact.display_name || contact.username || "Unknown")}</div>
        <div class="chat-details-member-status">@${escapeHtml(contact.username || "")}</div>
        <div class="${statusClass}">${escapeHtml(statusText)}</div>
      </div>
      ${actionHtml}
    </div>`;
  }).join("") || `<div class="text-xs text-textSecondary text-center py-4">${cleaned ? _t4("No matching contacts", "没有匹配的联系人", "沒有符合的聯絡人", "一致する連絡先はありません") : _t4("No contacts to invite", "没有可邀请的联系人", "獲得可能な連絡先はありません", "招待できる連絡先はありません")}</div>`;
  if (typeof window !== "undefined" && typeof window.decorateTelegramAvatars === "function") window.decorateTelegramAvatars(list);
  if (window.lucide) window.lucide.createIcons();
}

function groupManageFilterInviteContacts(query) {
  renderGroupManageInviteList(query);
  const cleaned = String(query || "").trim();
  clearTimeout(groupInviteSearchTimer);
  if (cleaned.length < 1) return;
  groupInviteSearchTimer = setTimeout(function() {
    fetchGroupInviteSearchContacts(cleaned);
  }, 220);
}

async function fetchGroupInviteSearchContacts(query) {
  try {
    const data = await apiFetch("/contacts/search/?q=" + encodeURIComponent(query));
    const results = Array.isArray(data.results) ? data.results : [];
    results.forEach(function(user) {
      if (!user || !user.is_contact) return;
      const id = Number(user.id);
      if (!id || groupInviteContactCache.has(id)) return;
      groupInviteContactCache.set(id, {
        user_id: id,
        username: user.username || "",
        display_name: user.nickname || user.username || "",
        can_invite: true,
        reason_code: "available",
        reason: currentLanguage === "zh" ? "可邀请" : "Available",
      });
    });
    renderGroupManageInviteList(query);
  } catch (err) {
    console.warn("Failed to search invite contacts", err);
  }
}function groupManageToggleInvitePanel(forceOpen) {
  if (!getMyGroupManageMember()) return;
  if (forceOpen === false) {
    closeGroupManagePanel();
    return;
  }
  openGroupInviteFromDetails(getManagedGroupId());
}

async function groupManageInviteMember(userId) {
  const groupId = getManagedGroupId();
  if (!groupId || !userId) return;
  try {
    const data = await apiFetch(`/api/groups/${groupId}/invite/`, {
      method: "POST",
      body: JSON.stringify({ user_id: Number(userId) })
    });
    const status = data.status || "pending";
    window.showToast(currentLanguage === "zh"
      ? (status === "pending_invitee" ? "邀请已发送，等待对方同意" : "邀请已提交，等待管理员审核")
      : (status === "pending_invitee" ? "Invitation sent. Waiting for the invitee." : "Invitation submitted for admin approval."));
    await refreshGroupManageAfterMutation();
  } catch (err) {
    window.showToast(err.message || (currentLanguage === "zh" ? "邀请失败" : "Invite failed."));
  }
}

async function refreshGroupManageAfterMutation() {
  const groupId = getManagedGroupId();
  await refreshGroupManageSidebar();
  await fetchConversations();
  if (groupId && conversationsById[groupId]) {
    updateDetailsPanelRich(conversationsById[groupId]);
  }
}

async function fetchPendingGroupInvitations() {
  try {
    const [data, keyData] = await Promise.all([
      apiFetch("/api/group-invitations/pending/"),
      apiFetch("/api/keys/verification-requests/")
    ]);
    pendingGroupInvitations = Array.isArray(data.invitations) ? data.invitations : [];
    pendingKeyVerificationRequests = Array.isArray(keyData.requests) ? keyData.requests : [];
    renderPendingGroupInvitations();
    renderPendingKeyVerifications();
  } catch (err) {
    console.warn("Failed to load pending notifications", err);
  }
}

function renderPendingGroupInvitations() {
  const tray = document.getElementById("group-invite-notification-tray");
  if (!tray) return;
  tray.classList.toggle("hidden", pendingGroupInvitations.length === 0);
  tray.innerHTML = pendingGroupInvitations.map(function(invitation) {
    const groupName = invitation.group_name || (currentLanguage === "zh" ? "群聊" : "Group");
    const avatarHtml = invitation.group_avatar
      ? `<img src="${escapeHtml(invitation.group_avatar)}" alt="">`
      : escapeHtml(invitation.group_initials || String(groupName).slice(0, 2).toUpperCase());
    const avatarColor = invitation.group_avatar ? "transparent" : (invitation.group_avatar_color || "#5c6bc0");
    const inviter = invitation.inviter_display_name || invitation.inviter_username || "";
    return `<section class="group-invite-notification-card" data-invitation-id="${Number(invitation.id)}">
      <div class="group-invite-notification-avatar" style="background-color:${escapeHtml(avatarColor)}">${avatarHtml}</div>
      <div class="group-invite-notification-main">
        <div class="group-invite-notification-title">${escapeHtml(groupName)}</div>
        <div class="group-invite-notification-text">${currentLanguage === "zh"
          ? `${escapeHtml(inviter)} 邀请你加入该群聊`
          : `${escapeHtml(inviter)} invited you to join this group`}</div>
        <div class="group-invite-notification-actions">
          <button type="button" data-ichat-onclick="respondToGroupInvitation(${Number(invitation.id)}, 'reject')">${currentLanguage === "zh" ? "拒绝" : "Decline"}</button>
          <button type="button" data-ichat-onclick="respondToGroupInvitation(${Number(invitation.id)}, 'accept')">${currentLanguage === "zh" ? "同意" : "Accept"}</button>
        </div>
      </div>
    </section>`;
  }).join("");
  if (typeof window !== "undefined" && typeof window.decorateTelegramAvatars === "function") window.decorateTelegramAvatars(tray);
}

function renderPendingKeyVerifications() {
  const tray = document.getElementById("group-invite-notification-tray");
  if (!tray) return;
  const existing = tray.querySelectorAll("[data-key-verification-id]");
  existing.forEach(function(node) { node.remove(); });
  const cards = pendingKeyVerificationRequests.map(function(request) {
    const incoming = request.direction === "incoming";
    const otherName = incoming
      ? (request.requester_username || (currentLanguage === "zh" ? "联系人" : "Contact"))
      : (request.responder_username || (currentLanguage === "zh" ? "联系人" : "Contact"));
    const versionText = incoming
      ? `v${escapeHtml(request.requester_key_version)} / v${escapeHtml(request.responder_key_version)}`
      : `v${escapeHtml(request.responder_key_version)} / v${escapeHtml(request.requester_key_version)}`;
    return `<section class="group-invite-notification-card" data-key-verification-id="${Number(request.id)}">
      <div class="group-invite-notification-avatar" style="background-color:#10b981"><i data-lucide="shield-check" class="w-5 h-5 text-white"></i></div>
      <div class="group-invite-notification-main">
        <div class="group-invite-notification-title">${currentLanguage === "zh" ? "安全验证请求" : "Security verification"}</div>
        <div class="group-invite-notification-text">${incoming
          ? (currentLanguage === "zh"
            ? `${escapeHtml(otherName)} 请求与你确认当前加密密钥（${versionText}）`
            : `${escapeHtml(otherName)} wants to verify the current encryption keys (${versionText})`)
          : (currentLanguage === "zh"
            ? `已向 ${escapeHtml(otherName)} 发送安全验证请求，等待对方同意`
            : `Waiting for ${escapeHtml(otherName)} to accept your security request`)}</div>
        <div class="group-invite-notification-actions">
          ${incoming
            ? `<button type="button" data-ichat-onclick="respondToKeyVerification(${Number(request.id)}, 'decline')">${currentLanguage === "zh" ? "拒绝" : "Decline"}</button>
               <button type="button" data-ichat-onclick="respondToKeyVerification(${Number(request.id)}, 'accept')">${currentLanguage === "zh" ? "同意" : "Accept"}</button>`
            : `<button type="button" data-ichat-onclick="respondToKeyVerification(${Number(request.id)}, 'cancel')">${currentLanguage === "zh" ? "取消" : "Cancel"}</button>`}
        </div>
      </div>
    </section>`;
  });
  if (cards.length) {
    tray.insertAdjacentHTML("beforeend", cards.join(""));
  }
  tray.classList.toggle(
    "hidden",
    pendingGroupInvitations.length === 0 && pendingKeyVerificationRequests.length === 0
  );
  if (cards.length && tray.querySelector("[data-lucide]") && window.lucide) lucide.createIcons();
}

async function respondToGroupInvitation(invitationId, action) {
  if (!invitationId) return;
  const endpoint = action === "accept" ? "accept" : "reject";
  try {
    await apiFetch(`/api/group-invitations/${invitationId}/${endpoint}/`, { method: "POST" });
    pendingGroupInvitations = pendingGroupInvitations.filter(function(invitation) {
      return Number(invitation.id) !== Number(invitationId);
    });
    renderPendingGroupInvitations();
    await fetchConversations();
    window.showToast(action === "accept"
      ? (currentLanguage === "zh" ? "已加入群聊" : "Joined group")
      : (currentLanguage === "zh" ? "已拒绝邀请" : "Invitation declined"));
  } catch (err) {
    window.showToast(err.message || (currentLanguage === "zh" ? "处理邀请失败" : "Could not update invitation"));
    await fetchPendingGroupInvitations();
  }
}

function startPendingGroupInvitationPolling() {
  if (pendingGroupInvitationTimer) clearInterval(pendingGroupInvitationTimer);
  fetchPendingGroupInvitations();
  pendingGroupInvitationTimer = setInterval(fetchPendingGroupInvitations, 20000);
}

function handleGroupInvitationNew(data) {
  var payload = data.data || {};
  // If the notification is for the current user as invitee, refresh the tray
  if (payload.invitation_id) {
    fetchPendingGroupInvitations();
  }
  // If the notification is for admins (pending_admin status), refresh the
  // group manage panel if open
  if (payload.status === 'pending_admin' && payload.group_id) {
    var managedGroupId = getManagedGroupId();
    if (managedGroupId === payload.group_id) {
      refreshGroupManageAfterMutation();
    }
  }
}

async function respondToKeyVerification(requestId, action) {
  if (!requestId) return;
  const actionKey = Number(requestId) + ":" + String(action);
  // A double click must not POST twice and race two contradictory toasts.
  if (keyVerificationResponsesInFlight[actionKey]) return;
  keyVerificationResponsesInFlight[actionKey] = true;
  // Recorded BEFORE the POST so an echo that overtakes the response is already
  // recognisable as this page's own action (see rememberLocallyAnswered).
  const answeredHere = rememberLocallyAnswered(requestId);
  // The snapshot the user actually saw and acted on. It is the ONLY source of
  // the authorisation object: a response body may confirm this request but must
  // never choose who is trusted, at which version, or with which fingerprint.
  const snapshot = pendingKeyVerificationRequests.find(function(item) {
    return Number(item.id) === Number(requestId);
  });
  try {
    const data = await apiFetch(`/api/keys/verification-requests/${requestId}/respond/`, {
      method: "POST",
      body: JSON.stringify({ action })
    });
    pendingKeyVerificationRequests = pendingKeyVerificationRequests.filter(function(request) {
      return Number(request.id) !== Number(requestId);
    });
    renderPendingGroupInvitations();
    renderPendingKeyVerifications();
    const confirmation = verificationConfirmation(snapshot, data);
    // Only an accept this client initiated, that the server confirmed for the
    // same request, may authorise trust -- and only for the fingerprint the
    // local snapshot pinned. Decline, cancel and expiry trust nothing.
    let authorisation = null;
    if (action === "accept" && snapshot) {
      if (confirmation === "accepted") {
        authorisation = Object.assign({}, snapshot, { status: "accepted" });
      } else if (confirmation === "mismatch") {
        // The server answered about a different request/peer than the one the
        // user approved. Refuse to act on it at all.
        window.showToast(currentLanguage === "zh"
          ? "服务端返回的验证请求与本地记录不一致，未授予信任"
          : "The server answered with a different verification request. No trust was granted.");
        return;
      }
    }
    const outcome = await refreshKeyVerificationAfterChange(
      keyVerificationOtherUserId(snapshot),
      authorisation ? { grantTrustFor: authorisation } : undefined
    );
    if (action === "accept" && !(outcome && outcome.granted)) {
      // The refresh reports WHY it did not grant: with no snapshot there was
      // never an authorisation object in this page (someone else answered it),
      // the endpoint may have been unreadable, or the key really did move.
      window.showToast(!snapshot
        ? keyVerificationRefusalMessage("no-authorisation")
        : keyVerificationRefusalMessage(outcome && outcome.reason));
      return;
    }
    window.showToast(action === "accept"
      ? (currentLanguage === "zh" ? "安全验证已完成" : "Security verification completed")
      : (currentLanguage === "zh" ? "安全验证请求已处理" : "Security request updated"));
  } catch (err) {
    // The POST did not land, so this page did not answer the request; a later
    // echo must not be silently swallowed by the self-echo guard.
    forgetLocallyAnswered(requestId);
    // Nothing is trusted until the server answered, so a failed authorisation
    // must not keep rendering a stale "verified" verdict either.
    contactKeyStatusCacheByUserId = {};
    keyTrustListCache = null;
    // A 204 No Content (or a proxy-stripped body) makes apiFetch() throw a raw
    // JSON parse error. That is safe -- nothing is granted -- but it is not a
    // message a user can act on, so name what happened instead.
    const raw = err && err.message ? String(err.message) : "";
    const unreadable = /Unexpected end of JSON input|JSON parse|Unexpected token/i.test(raw);
    window.showToast(
      unreadable
        ? (currentLanguage === "zh"
          ? "服务端未返回确认信息，本次未授予信任。请重新发起安全验证。"
          : "The server returned no confirmation, so nothing was trusted. Start verification again.")
        : (raw || (currentLanguage === "zh" ? "处理安全验证失败" : "Could not update security verification"))
    );
    await fetchPendingGroupInvitations();
  } finally {
    delete keyVerificationResponsesInFlight[actionKey];
  }
}

// ── self-echo bookkeeping ────────────────────────────────────────────────
// The server pushes `key.verification.new` to both parties, so this page also
// receives an `accepted` event for an accept it just performed over HTTP. By
// then the tray entry is gone, so without this record the echo would look like
// an unverifiable request and the user would be told "nothing was trusted"
// immediately after a real success.
function rememberLocallyAnswered(requestId) {
  const id = Number(requestId);
  if (!Number.isSafeInteger(id) || id <= 0) return false;
  const now = Date.now();
  for (const key of Object.keys(locallyAnsweredVerificationIds)) {
    if (now - locallyAnsweredVerificationIds[key] > KEY_VERIFICATION_ECHO_TTL_MS) {
      delete locallyAnsweredVerificationIds[key];
    }
  }
  locallyAnsweredVerificationIds[id] = now;
  return true;
}

function forgetLocallyAnswered(requestId) {
  delete locallyAnsweredVerificationIds[Number(requestId)];
}

// True while an `accepted` event for this id is (or recently was) this page's
// own answer. Expired entries are treated as unknown so a stale id cannot
// suppress a genuine event forever.
function isLocallyAnswered(requestId) {
  const id = Number(requestId);
  const stamp = locallyAnsweredVerificationIds[id];
  if (!stamp) return false;
  if (Date.now() - stamp > KEY_VERIFICATION_ECHO_TTL_MS) {
    delete locallyAnsweredVerificationIds[id];
    return false;
  }
  return true;
}

// Interprets the respond response against the local snapshot.
//   "accepted" -- the server confirmed exactly the request the user approved
//   "mismatch" -- the server answered about a different request or peer
//   "rejected" -- 2xx but the request is not accepted, so nothing may be granted
// A body-less 2xx is treated as confirmation of the request we held.
function verificationConfirmation(snapshot, data) {
  if (!snapshot) return "rejected";
  const confirmed = data && data.request ? data.request : null;
  if (!confirmed) return "accepted";
  return verificationIdentifiesSameRequest(snapshot, confirmed)
    ? (confirmed.status === "accepted" ? "accepted" : "rejected")
    : "mismatch";
}

// True when two verification payloads describe the same request between the
// same two parties. Only identity is compared here; the runtime state of the
// keys is checked later, against the live fingerprint endpoint.
function verificationIdentifiesSameRequest(snapshot, candidate) {
  if (!snapshot || !candidate) return false;
  if (Number(candidate.id) !== Number(snapshot.id)) return false;
  if (Number(candidate.requester_id) !== Number(snapshot.requester_id)) return false;
  if (Number(candidate.responder_id) !== Number(snapshot.responder_id)) return false;
  return true;
}

function keyVerificationOtherUserId(verification) {
  if (!verification) return null;
  if (Number(verification.requester_id) === Number(myUserId)) return verification.responder_id;
  if (Number(verification.responder_id) === Number(myUserId)) return verification.requester_id;
  return null;
}

// The peer fingerprint a verification request pinned when it was created. Only
// an accepted request carries an authorisation; for every other status this
// returns null and no caller may use it to grant trust.
function acceptedVerificationPeer(verification) {
  if (!verification || verification.status !== "accepted") return null;
  const iAmRequester = Number(verification.requester_id) === Number(myUserId);
  const iAmResponder = Number(verification.responder_id) === Number(myUserId);
  if (!iAmRequester && !iAmResponder) return null;
  const peerId = iAmRequester ? verification.responder_id : verification.requester_id;
  const fingerprint = iAmRequester
    ? verification.responder_key_fingerprint
    : verification.requester_key_fingerprint;
  const keyVersion = iAmRequester
    ? verification.responder_key_version
    : verification.requester_key_version;
  if (!peerId || !fingerprint) return null;
  return {
    userId: Number(peerId),
    keyVersion: keyVersion === undefined || keyVersion === null ? null : Number(keyVersion),
    keyFingerprint: String(fingerprint)
  };
}

// The active key the server reports must still be the fingerprint the accepted
// request pinned; a rotation in between invalidates the authorisation.
function keyStatusMatchesAcceptedVerification(contactStatus, verification) {
  const peer = acceptedVerificationPeer(verification);
  if (!peer) return null;
  const active = getActiveKeyStatus(contactStatus);
  if (!active || !active.key_fingerprint) return null;
  if (String(active.key_fingerprint) !== peer.keyFingerprint) return null;
  if (peer.keyVersion !== null && Number(active.key_version) !== peer.keyVersion) return null;
  return active;
}

// Re-reads server state after a verification event. Passing `grantTrustFor` is
// the only way this function can extend local trust, so plain refreshes,
// declines, cancels and expiries never do.
//
// Resolves to { granted, reason } so a caller can report the truth instead of
// assuming that asking for a grant produced one, and can tell the three
// distinct failures apart:
//   'granted'       -- the pinned fingerprint was written to the trust store
//   'key-changed'   -- the live key no longer matches the pinned one
//   'lookup-failed' -- the fingerprint endpoint could not be read at all
//   'mismatch'      -- the authorisation names a different contact than userId
//   'not-authorised'-- no authorisation was requested (plain refresh)
// `fetchContactKeyStatus()` swallows its own errors and returns null, so a null
// read is the only signal that the lookup failed; without surfacing it the UI
// would report "keys changed" for what is really a transient network problem.
async function refreshKeyVerificationAfterChange(userId = null, options = {}) {
  contactKeyStatusCacheByUserId = {};
  keyTrustListCache = null;
  const grantTrustFor = options && options.grantTrustFor ? options.grantTrustFor : null;
  let granted = false;
  let reason = "not-authorised";
  if (userId) {
    const refreshed = await fetchContactKeyStatus(userId, { force: true });
    const peer = acceptedVerificationPeer(grantTrustFor);
    if (peer && peer.userId === Number(userId)) {
      if (refreshed === null || refreshed === undefined) {
        reason = "lookup-failed";
      } else {
        const verified = keyStatusMatchesAcceptedVerification(refreshed, grantTrustFor);
        if (verified && window.iChatPrivateE2EE && window.iChatPrivateE2EE.trustPeerKey) {
          window.iChatPrivateE2EE.trustPeerKey(verified);
          granted = true;
          reason = "granted";
        } else {
          reason = "key-changed";
        }
      }
    } else if (peer) {
      reason = "mismatch";
    }
  }
  const conv = activeChatId ? conversationsById[activeChatId] : null;
  if (conv && conv.type === "single" && conv.peer_id) {
    // Display only: having a conversation open is not a verification of it.
    const refreshed = await fetchContactKeyStatus(conv.peer_id, { force: true });
    const active = getActiveKeyStatus(refreshed);
    updateDetailsPanel(conv);
    const modal = document.getElementById("fingerprint-modal");
    if (modal && !modal.classList.contains("hidden")) {
      renderFingerprintModalState(conv, active, contactKeyHasChanged(refreshed));
      setSecurityVerificationModalCopy(conv);
    }
  }
  return { granted, reason };
}

// User-facing text for a refused verification, keyed by the reason the refresh
// reported. "Could not read the key" and "the key changed" are different facts
// and must not share a sentence.
function keyVerificationRefusalMessage(reason) {
  const zh = currentLanguage === "zh";
  if (reason === "lookup-failed") {
    return zh
      ? "无法确认对方当前密钥，本次未授予信任。请检查网络后重试。"
      : "Could not confirm the contact's current key, so nothing was trusted. Check your connection and try again.";
  }
  if (reason === "mismatch" || reason === "no-authorisation") {
    return zh
      ? "此验证请求已不在本页的待处理列表中，未授予信任。请重新发起安全验证。"
      : "This verification request is no longer in this page's pending list, so nothing was trusted. Start verification again.";
  }
  return zh
    ? "密钥已变化，本次验证未授予信任，请重新发起安全验证"
    : "Keys changed. Nothing was trusted. Start verification again.";
}

function handleKeyVerificationNew(data) {
  const payload = data.data || {};
  const verification = payload.verification;
  if (!verification) return;
  // Captured before the tray is updated: the accepted/expired branches need the
  // request the user actually saw, and the update below drops terminal entries.
  const snapshot = pendingKeyVerificationRequests.find(function(item) {
    return Number(item.id) === Number(verification.id);
  });
  if (verification.status === "pending") {
    const idx = pendingKeyVerificationRequests.findIndex(function(item) {
      return Number(item.id) === Number(verification.id);
    });
    if (idx >= 0) pendingKeyVerificationRequests[idx] = verification;
    else pendingKeyVerificationRequests.unshift(verification);
  } else {
    pendingKeyVerificationRequests = pendingKeyVerificationRequests.filter(function(item) {
      return Number(item.id) !== Number(verification.id);
    });
  }
  renderPendingGroupInvitations();
  renderPendingKeyVerifications();
  if (payload.event === "requested" && verification.direction === "incoming") {
    window.showToast(currentLanguage === "zh" ? "收到安全验证请求" : "Security verification request received");
  } else if (payload.event === "accepted") {
    // A socket event is a server statement, not a user authorisation. Local
    // trust may only be extended for the request this tab actually showed the
    // user, so the snapshot is the single source of the authorisation object:
    //   * snapshot present  -> the event must identify that same request;
    //   * snapshot absent   -> fail closed. The user never saw this request in
    //     this tab, so "the server accepted it" is not "the user approved it".
    // The pinned fingerprint and version are then re-checked against the live
    // endpoint by keyStatusMatchesAcceptedVerification(), which also fails shut.
    //
    // An echo of this page's own accept is neither a grant nor a refusal: the
    // HTTP path already granted (or already explained why it could not), and
    // saying anything here produces a duplicate success toast or, worse, a
    // "nothing was trusted" line right after a real success. Stay silent and
    // still clear the tray entry (done above).
    if (isLocallyAnswered(verification.id)) {
      return;
    }
    let authorisation = null;
    let refusal = null;
    if (snapshot) {
      if (verificationIdentifiesSameRequest(snapshot, verification)) {
        authorisation = Object.assign({}, snapshot, { status: "accepted" });
      } else {
        refusal = currentLanguage === "zh"
          ? "服务端返回的验证请求与本地记录不一致，未授予信任"
          : "The server answered with a different verification request. No trust was granted.";
      }
    } else {
      refusal = currentLanguage === "zh"
        ? "此验证请求已不在本页的待处理列表中，未授予信任。请重新发起安全验证。"
        : "This verification request is no longer in this page's pending list, so nothing was trusted. Start verification again.";
    }
    if (!authorisation) {
      // Nothing to grant: report the refusal and stop. No success toast may be
      // shown on this path.
      window.showToast(refusal);
      return;
    }
    refreshKeyVerificationAfterChange(
      keyVerificationOtherUserId(authorisation),
      { grantTrustFor: authorisation }
    ).then(function(outcome) {
      // The caller does not await this branch, so the toast is emitted here and
      // only a real grant may claim success.
      if (outcome && outcome.granted) {
        window.showToast(currentLanguage === "zh" ? "安全验证已完成" : "Security verification completed");
        return;
      }
      // The refresh reports WHY it did not grant. A transient failure to read
      // the fingerprint endpoint must not be described as "the key changed".
      window.showToast(keyVerificationRefusalMessage(outcome && outcome.reason));
    }).catch(function(err) {
      // An unawaited rejection here used to surface as a console error next to
      // a success toast (review m-2).
      window.showToast(err && err.message
        ? err.message
        : (currentLanguage === "zh" ? "处理安全验证失败" : "Could not update security verification"));
    });
  } else if (payload.event === "expired") {
    // Refresh only: an expiry is exactly the case where the fingerprints no
    // longer match, so it must never endorse the current key.
    refreshKeyVerificationAfterChange(keyVerificationOtherUserId(verification)).catch(function() {});
    window.showToast(currentLanguage === "zh" ? "密钥已变化，请重新发起安全验证" : "Keys changed. Start verification again.");
  }
}

function groupManageEditAnnouncement() {
  if (!canManageGroupMembers()) return;
  const content = document.getElementById("group-announcement-content");
  const editor = document.getElementById("group-announcement-editor");
  const textarea = document.getElementById("group-announcement-textarea");
  if (textarea) textarea.value = groupManageState.announcement ? groupManageState.announcement.content || "" : "";
  if (content) content.classList.add("hidden");
  if (editor) editor.classList.remove("hidden");
  if (textarea) textarea.focus();
}

function groupManageCancelEditAnnouncement() {
  const content = document.getElementById("group-announcement-content");
  const editor = document.getElementById("group-announcement-editor");
  if (content) content.classList.remove("hidden");
  if (editor) editor.classList.add("hidden");
}

async function groupManageSaveAnnouncement() {
  const groupId = getManagedGroupId();
  const textarea = document.getElementById("group-announcement-textarea");
  const content = textarea ? textarea.value.trim() : "";
  if (!content) {
    window.showToast(currentLanguage === "zh" ? "公告不能为空" : "Announcement cannot be empty.");
    return;
  }
  try {
    const data = await apiFetch(`/api/groups/${groupId}/announcement/`, {
      method: "POST",
      body: JSON.stringify({ content: content })
    });
    groupManageState.announcement = data.announcement || null;
    groupManageCancelEditAnnouncement();
    renderGroupManageAnnouncement();
    window.showToast(currentLanguage === "zh" ? "群公告已更新" : "Announcement updated.");
  } catch (err) {
    window.showToast(err.message || (currentLanguage === "zh" ? "公告保存失败" : "Could not save announcement."));
  }
}

async function groupManageRemoveAnnouncement() {
  const groupId = getManagedGroupId();
  if (!groupManageState.announcement) return;
  if (!window.confirm(currentLanguage === "zh" ? "删除当前群公告？" : "Delete the current announcement?")) return;
  try {
    await apiFetch(`/api/groups/${groupId}/announcement/`, { method: "DELETE" });
    groupManageState.announcement = null;
    renderGroupManageAnnouncement();
    window.showToast(currentLanguage === "zh" ? "群公告已删除" : "Announcement deleted.");
  } catch (err) {
    window.showToast(err.message || (currentLanguage === "zh" ? "删除失败" : "Delete failed."));
  }
}

async function groupManageEditName() {
  if (!canOwnerManageGroup()) return;
  const conv = getManagedGroupConv();
  const value = window.prompt(currentLanguage === "zh" ? "新的群聊名称" : "New group name", conv ? conv.name || "" : "");
  if (value === null) return;
  const name = value.trim();
  if (!name) return;
  await groupManageUpdateGroup({ name: name });
}

async function groupManageEditAvatar() {
  if (!canOwnerManageGroup()) return;
  const conv = getManagedGroupConv();
  const value = window.prompt(currentLanguage === "zh" ? "群头像 URL 或 base64" : "Group avatar URL or base64", conv ? conv.avatar_url || "" : "");
  if (value === null) return;
  await groupManageUpdateGroup({ avatar: value.trim() });
}

async function groupManageUpdateGroup(payload) {
  const groupId = getManagedGroupId();
  try {
    const data = await apiFetch(`/api/groups/${groupId}/`, {
      method: "PUT",
      body: JSON.stringify(payload)
    });
    if (conversationsById[groupId]) {
      if (data.name) conversationsById[groupId].name = data.name;
      if (data.avatar !== undefined) conversationsById[groupId].avatar_url = data.avatar;
    }
    await fetchConversations();
    await refreshGroupManageSidebar();
    renderChatList();
    if (activeChatId && conversationsById[activeChatId]) {
      updateDetailsPanelRich(conversationsById[activeChatId]);
      updateHeaderPresence(conversationsById[activeChatId]);
    }
    window.showToast(currentLanguage === "zh" ? "群资料已更新" : "Group updated.");
  } catch (err) {
    window.showToast(err.message || (currentLanguage === "zh" ? "更新失败" : "Update failed."));
  }
}

async function groupManagePromoteMember(userId) {
  await groupManagePostMemberAction(`/api/groups/${getManagedGroupId()}/promote/${userId}/`, currentLanguage === "zh" ? "已设为管理员" : "Admin added.");
}

async function groupManageDemoteMember(userId) {
  await groupManagePostMemberAction(`/api/groups/${getManagedGroupId()}/demote/${userId}/`, currentLanguage === "zh" ? "已取消管理员" : "Admin removed.");
}

async function groupManageTransferOwner(userId) {
  if (!window.confirm(currentLanguage === "zh" ? "确认转让群主？" : "Transfer group ownership?")) return;
  await groupManagePostMemberAction(`/api/groups/${getManagedGroupId()}/transfer/`, currentLanguage === "zh" ? "群主已转让" : "Ownership transferred.", { user_id: Number(userId) });
}

async function groupManageRemoveMember(userId) {
  if (!window.confirm(currentLanguage === "zh" ? "移除该成员？" : "Remove this member?")) return;
  await groupManagePostMemberAction(`/api/groups/${getManagedGroupId()}/remove/`, currentLanguage === "zh" ? "成员已移除" : "Member removed.", { user_id: Number(userId) });
}

async function groupManagePostMemberAction(url, successMessage, payload) {
  try {
    await apiFetch(url, {
      method: "POST",
      body: JSON.stringify(payload || {})
    });
    window.showToast(successMessage);
    await refreshGroupManageAfterMutation();
  } catch (err) {
    window.showToast(err.message || (currentLanguage === "zh" ? "操作失败" : "Action failed."));
  }
}

async function groupManageMuteGroup() {
  if (!canManageGroupMembers()) return;
  const input = window.prompt(currentLanguage === "zh" ? "禁言分钟数" : "Mute duration in minutes", "60");
  if (input === null) return;
  const minutes = parseInt(input, 10);
  if (!Number.isFinite(minutes) || minutes < 1) return;
  try {
    await apiFetch(`/api/groups/${getManagedGroupId()}/mute-group/`, {
      method: "POST",
      body: JSON.stringify({ duration_minutes: minutes })
    });
    window.showToast(currentLanguage === "zh" ? "群聊已禁言" : "Group muted.");
    await fetchConversations();
  } catch (err) {
    window.showToast(err.message || (currentLanguage === "zh" ? "禁言失败" : "Mute failed."));
  }
}

function groupManageAutoDelete() {
  window.showToast(currentLanguage === "zh" ? "请在会话设置中配置自动删除" : "Use conversation settings to configure auto-delete.");
}

async function openLeaveGroupModal() {
  const groupId = getManagedGroupId();
  if (!groupId) return;
  if (!window.confirm(currentLanguage === "zh" ? "确认退出该群聊？" : "Leave this group?")) return;
  try {
    await apiFetch(`/api/groups/${groupId}/leave/`, { method: "POST" });
    conversations = conversations.filter(function(conv) { return Number(conv.id) !== Number(groupId); });
    conversationsById = {};
    conversations.forEach(function(conv) { conversationsById[conv.id] = conv; });
    renderChatList();
    if (Number(activeChatId) === Number(groupId)) {
      activeChatId = null;
      const emptyState = document.getElementById("empty-state-window");
      const activeChatWindow = document.getElementById("active-chat-window");
      if (emptyState) emptyState.classList.remove("hidden");
      if (activeChatWindow) activeChatWindow.classList.add("hidden");
    }
    closeGroupManagePanel();
    window.showToast(currentLanguage === "zh" ? "已退出群聊" : "Left group.");
  } catch (err) {
    window.showToast(err.message || (currentLanguage === "zh" ? "退群失败" : "Could not leave group."));
  }
}

async function openDisbandGroupModal() {
  const groupId = getManagedGroupId();
  if (!groupId) return;
  if (!window.confirm(currentLanguage === "zh" ? "确认解散该群聊？此操作不可撤销。" : "Disband this group? This cannot be undone.")) return;
  try {
    await apiFetch(`/api/groups/${groupId}/disband/`, { method: "POST" });
    conversations = conversations.filter(function(conv) { return Number(conv.id) !== Number(groupId); });
    conversationsById = {};
    conversations.forEach(function(conv) { conversationsById[conv.id] = conv; });
    renderChatList();
    if (Number(activeChatId) === Number(groupId)) {
      activeChatId = null;
      const emptyState = document.getElementById("empty-state-window");
      const activeChatWindow = document.getElementById("active-chat-window");
      if (emptyState) emptyState.classList.remove("hidden");
      if (activeChatWindow) activeChatWindow.classList.add("hidden");
    }
    closeGroupManagePanel();
    window.showToast(currentLanguage === "zh" ? "群聊已解散" : "Group disbanded.");
  } catch (err) {
    window.showToast(err.message || (currentLanguage === "zh" ? "解散失败" : "Could not disband group."));
  }
}
