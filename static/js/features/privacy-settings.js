// Privacy & Security Settings Feature Module (extracted from static/js/chat.js)

// ============================================================================
// P2 T06: Privacy & Security Settings
// ============================================================================

var _privacySettingsCache = null;

var _visibilityLabelMap = {
  'everyone': 'Everyone',
  'contacts': 'My Contacts',
  'nobody': 'Nobody'
};

var _visibilityLabelMapZh = {
  'everyone': '所有人',
  'contacts': '我的联系人',
  'nobody': '无人'
};

var _autoDeleteLabelMap = {
  0: 'Off',
  1: '1 Day',
  7: '7 Days',
  30: '30 Days'
};

var _autoDeleteLabelMapZh = {
  0: '关闭',
  1: '1 天',
  7: '7 天',
  30: '30 天'
};

function _privacyVisLabel(value) {
  var map = currentLanguage === 'zh' ? _visibilityLabelMapZh : _visibilityLabelMap;
  return map[value] || value;
}

function _privacyBoolLabel(value) {
  if (currentLanguage === 'zh') {
    return value ? '开启' : '关闭';
  }
  return value ? 'On' : 'Off';
}

async function loadPrivacySettings() {
  try {
    var data = await apiFetch('/api/privacy/settings/');
    _privacySettingsCache = data.settings;

    // Update visibility labels
    ['last_seen_visibility', 'profile_photo_visibility', 'phone_number_visibility',
     'bio_visibility', 'forward_link_visibility', 'who_can_send_messages',
     'who_can_voice_video_call'].forEach(function(key) {
      var el = document.getElementById('privacy-label-' + key);
      if (el && _privacySettingsCache[key] !== undefined) {
        el.textContent = _privacyVisLabel(_privacySettingsCache[key]);
      }
    });

    // Update boolean toggles
    ['two_step_verification_enabled', 'passcode_lock_enabled',
     'sensitive_content_filter'].forEach(function(key) {
      var el = document.getElementById('privacy-label-' + key);
      if (el && _privacySettingsCache[key] !== undefined) {
        el.textContent = _privacyBoolLabel(_privacySettingsCache[key]);
      }
    });

    // Update login email input
    var emailInput = document.getElementById('privacy-input-login_email');
    if (emailInput && _privacySettingsCache.login_email !== undefined) {
      emailInput.value = _privacySettingsCache.login_email || '';
    }

    // Update auto-delete
    var autoDeleteEl = document.getElementById('privacy-label-auto_delete_messages_days');
    if (autoDeleteEl && _privacySettingsCache.auto_delete_messages_days !== undefined) {
      var days = _privacySettingsCache.auto_delete_messages_days;
      var labelMap = currentLanguage === 'zh' ? _autoDeleteLabelMapZh : _autoDeleteLabelMap;
      autoDeleteEl.textContent = labelMap[days] || (days + ' days');
    }

    // Load blocked users count
    loadBlockedUsersCount();
  } catch (err) {
    console.error('Failed to load privacy settings:', err);
    window.showToast(currentLanguage === 'zh'
      ? '加载隐私设置失败'
      : 'Failed to load privacy settings');
  }
}

var _P2_T28_PLACEHOLDER_FIELDS = [
  'passcode_lock_enabled',
  'two_step_verification_enabled',
  'login_email',
];

async function savePrivacySetting(key, value) {
  // T28 placeholder fields — not yet implemented server-side
  if (_P2_T28_PLACEHOLDER_FIELDS.indexOf(key) >= 0) {
    window.showToast(currentLanguage === 'zh'
      ? '此功能尚未开放 (P2 T28)'
      : 'This feature is not yet available (P2 T28)');
    return;
  }
  var payload = {};
  payload[key] = value;
  return savePrivacySettings(payload);
}

async function savePrivacySettings(settings) {
  try {
    var data = await apiFetch('/api/privacy/settings/', {
      method: 'POST',
      body: JSON.stringify(settings)
    });
    _privacySettingsCache = data.settings;
    // Reload UI to reflect changes
    loadPrivacySettings();
    var lang = currentLanguage;
    window.showToast(lang === 'zh' ? '隐私设置已保存' : 'Privacy settings saved');
  } catch (err) {
    console.error('Failed to save privacy settings:', err);
    window.showToast(currentLanguage === 'zh'
      ? '保存隐私设置失败'
      : 'Failed to save privacy settings');
  }
}

// ── Visibility Picker (bottom sheet) ──

var _visibilityPickerKey = null;
var _visibilityPickerIsPermission = false;

function showVisibilityPicker(rowEl, key, isPermission) {
  _visibilityPickerKey = key;
  _visibilityPickerIsPermission = !!isPermission;

  var picker = document.getElementById('privacy-visibility-picker');
  if (!picker) return;
  picker.classList.remove('hidden');

  var title = document.getElementById('privacy-picker-title');
  var optionsEl = document.getElementById('privacy-picker-options');
  if (!title || !optionsEl) return;

  // Set title based on the row's text
  var rowTitle = rowEl.querySelector('.text-sm') || rowEl.querySelector('.font-medium');
  if (title && rowTitle) {
    title.textContent = rowTitle.textContent.trim();
  }

  // Determine which options to show
  var options;
  if (_visibilityPickerIsPermission) {
    options = [
      { value: 'everyone', label: _visibilityLabelMap['everyone'], labelZh: _visibilityLabelMapZh['everyone'] },
      { value: 'contacts', label: _visibilityLabelMap['contacts'], labelZh: _visibilityLabelMapZh['contacts'] },
    ];
  } else {
    options = [
      { value: 'everyone', label: _visibilityLabelMap['everyone'], labelZh: _visibilityLabelMapZh['everyone'] },
      { value: 'contacts', label: _visibilityLabelMap['contacts'], labelZh: _visibilityLabelMapZh['contacts'] },
      { value: 'nobody', label: _visibilityLabelMap['nobody'], labelZh: _visibilityLabelMapZh['nobody'] },
    ];
  }

  var currentValue = _privacySettingsCache ? _privacySettingsCache[key] : null;

  var html = '';
  options.forEach(function(opt) {
    var isSelected = currentValue === opt.value;
    var label = currentLanguage === 'zh' ? opt.labelZh : opt.label;
    html += '<button data-ichat-onclick="selectVisibilityOption(\'' + escapeHtml(opt.value) + '\')" class="w-full py-3 px-4 text-left text-sm text-textMain hover:bg-bgSearch rounded-custom-md transition-colors flex items-center justify-between">';
    html += '<span>' + label + '</span>';
    html += '<i data-lucide="check" class="w-4 h-4 text-brand-light' + (isSelected ? '' : ' hidden') + '"></i>';
    html += '</button>';
  });

  optionsEl.innerHTML = html;
  if (window.lucide) setTimeout(function() { lucide.createIcons(); }, 50);
}

function selectVisibilityOption(value) {
  if (_visibilityPickerKey) {
    savePrivacySetting(_visibilityPickerKey, value);
  }
  closeVisibilityPicker();
}

function closeVisibilityPicker() {
  var picker = document.getElementById('privacy-visibility-picker');
  if (picker) picker.classList.add('hidden');
  _visibilityPickerKey = null;
}

// ── Auto-Delete Picker ──

function showAutoDeletePicker(rowEl) {
  var picker = document.getElementById('privacy-autodelete-picker');
  if (!picker) return;
  picker.classList.remove('hidden');

  // Highlight current value
  var currentDays = _privacySettingsCache ? _privacySettingsCache.auto_delete_messages_days : 0;
  [0, 1, 7, 30].forEach(function(d) {
    var check = document.getElementById('autodelete-check-' + d);
    if (check) {
      if (d === currentDays) {
        check.classList.remove('hidden');
      } else {
        check.classList.add('hidden');
      }
    }
  });
  if (window.lucide) setTimeout(function() { lucide.createIcons(); }, 50);
}

function closeAutoDeletePicker() {
  var picker = document.getElementById('privacy-autodelete-picker');
  if (picker) picker.classList.add('hidden');
}

// ── Boolean toggle ──

async function togglePrivacySwitch(key) {
  if (!_privacySettingsCache) return;
  var currentValue = _privacySettingsCache[key];
  var newValue = !currentValue;
  await savePrivacySetting(key, newValue);
}

// ── Blocked Users ──

async function loadBlockedUsersCount() {
  try {
    var data = await apiFetch('/api/privacy/blocked/');
    var count = data.blocked_users ? data.blocked_users.length : 0;
    var el = document.getElementById('privacy-blocked-count');
    if (el) el.textContent = String(count);
    _blockedUsersCache = data.blocked_users || [];
  } catch (err) {
    console.error('Failed to load blocked users:', err);
  }
}

var _blockedUsersCache = [];

async function openBlockedUsersList() {
  var modal = document.getElementById('privacy-blocked-modal');
  if (!modal) return;

  try {
    var data = await apiFetch('/api/privacy/blocked/');
    _blockedUsersCache = data.blocked_users || [];

    var listEl = document.getElementById('privacy-blocked-list');
    if (!listEl) return;

    if (_blockedUsersCache.length === 0) {
      var emptyMsg = currentLanguage === 'zh' ? '没有被屏蔽的用户' : 'No blocked users';
      listEl.innerHTML = '<p class="text-sm text-textSecondary text-center py-8">' + emptyMsg + '</p>';
    } else {
      var html = '<div class="space-y-2">';
      _blockedUsersCache.forEach(function(user) {
        var displayName = user.nickname || user.username;
        html += '<div class="flex items-center justify-between py-2 px-2 hover:bg-bgSearch/50 rounded-custom-md">';
        html += '<div class="flex items-center space-x-3">';
        html += '<div class="w-9 h-9 rounded-full bg-brand-light dark:bg-brand-dark text-white flex items-center justify-center font-bold text-sm">' + escapeHtml((displayName[0] || '?').toUpperCase()) + '</div>';
        html += '<div>';
        html += '<div class="text-sm font-medium text-textMain">' + escapeHtml(displayName) + '</div>';
        html += '<div class="text-[10px] text-textSecondary">@' + escapeHtml(user.username) + '</div>';
        html += '</div></div>';
        html += '<button data-ichat-onclick="unblockUser(' + Number(user.id) + ')" class="px-3 py-1.5 text-xs font-semibold text-red-500 hover:bg-red-500/10 rounded-custom-md transition-colors">';
        html += (currentLanguage === 'zh' ? '解除屏蔽' : 'Unblock');
        html += '</button></div>';
      });
      html += '</div>';
      listEl.innerHTML = html;
    }

    modal.classList.remove('hidden');
    modal.classList.add('flex');
    if (window.lucide) setTimeout(function() { lucide.createIcons(); }, 50);

    // Update count
    var countEl = document.getElementById('privacy-blocked-count');
    if (countEl) countEl.textContent = String(_blockedUsersCache.length);
  } catch (err) {
    console.error('Failed to load blocked users:', err);
    window.showToast(currentLanguage === 'zh'
      ? '加载已屏蔽用户失败'
      : 'Failed to load blocked users');
  }
}

function closeBlockedUsersList() {
  var modal = document.getElementById('privacy-blocked-modal');
  if (modal) {
    modal.classList.remove('flex');
    modal.classList.add('hidden');
  }
}

async function unblockUser(userId) {
  try {
    await apiFetch('/api/privacy/unblock/', {
      method: 'POST',
      body: JSON.stringify({ user_id: userId })
    });
    window.showToast(currentLanguage === 'zh'
      ? '已解除屏蔽'
      : 'User unblocked');
    // Refresh the list
    openBlockedUsersList();
    loadBlockedUsersCount();
  } catch (err) {
    console.error('Failed to unblock user:', err);
    window.showToast(currentLanguage === 'zh'
      ? '解除屏蔽失败'
      : 'Failed to unblock user');
  }
}

// ── Delete Synced Contacts ──

function deleteSyncedContacts() {
  var title = currentLanguage === 'zh' ? '删除同步联系人' : 'Delete Synced Contacts';
  var desc = currentLanguage === 'zh'
    ? '确定要删除所有同步的联系人吗？此操作不可撤销。'
    : 'Are you sure you want to delete all synced contacts? This cannot be undone.';
  showPrivacyConfirmModal(title, desc, async function() {
    try {
      var data = await apiFetch('/api/privacy/delete-contacts/', { method: 'POST' });
      window.showToast(currentLanguage === 'zh'
        ? '已删除 ' + data.deleted_count + ' 个联系人'
        : 'Deleted ' + data.deleted_count + ' contacts');
      closePrivacyConfirmModal();
    } catch (err) {
      console.error('Failed to delete contacts:', err);
      window.showToast(currentLanguage === 'zh'
        ? '删除联系人失败'
        : 'Failed to delete contacts');
    }
  });
}

// ── Delete Account ──

function deleteAccount() {
  var title = currentLanguage === 'zh' ? '删除账号' : 'Delete Account';
  var desc = currentLanguage === 'zh'
    ? '确定要永久删除您的账号吗？所有数据将被清除，此操作不可撤销。'
    : 'Are you sure you want to permanently delete your account? All data will be lost. This cannot be undone.';
  showPrivacyConfirmModal(title, desc, async function() {
    try {
      await apiFetch('/api/privacy/delete-account/', { method: 'POST' });
      window.location.href = '/login/';
    } catch (err) {
      console.error('Failed to delete account:', err);
      window.showToast(currentLanguage === 'zh'
        ? '删除账号失败'
        : 'Failed to delete account');
    }
  });
}

// ── Generic Confirm Modal ──

var _privacyConfirmCallback = null;

function showPrivacyConfirmModal(title, desc, callback) {
  var modal = document.getElementById('privacy-confirm-modal');
  if (!modal) return;
  document.getElementById('privacy-confirm-title').textContent = title;
  document.getElementById('privacy-confirm-desc').textContent = desc;
  _privacyConfirmCallback = callback;
  var btn = document.getElementById('privacy-confirm-btn');
  if (btn) {
    btn.onclick = function() {
      if (_privacyConfirmCallback) _privacyConfirmCallback();
    };
  }
  modal.classList.remove('hidden');
  modal.classList.add('flex');
}

function closePrivacyConfirmModal() {
  var modal = document.getElementById('privacy-confirm-modal');
  if (modal) {
    modal.classList.remove('flex');
    modal.classList.add('hidden');
  }
  _privacyConfirmCallback = null;
}
