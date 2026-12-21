// Multi-Account, Contacts FAB & Search Sidebar Module (extracted from static/js/chat.js)

// ============================================================================
// P2 T11: Multi-Account Add & Switch
// ============================================================================

function getSavedAccounts() {
  try {
    return JSON.parse(localStorage.getItem('ichat_accounts') || '[]');
  } catch (e) {
    return [];
  }
}

function saveAccountToLocalList(user) {
  if (!user || !user.username) return;
  var accounts = getSavedAccounts();
  // Remove existing entry for this username (dedup)
  accounts = accounts.filter(function(a) { return a.username !== user.username; });
  // Add to front
  accounts.unshift({
    username: user.username,
    initials: user.initials || user.username[0].toUpperCase(),
    email: user.email || '',
    addedAt: Date.now()
  });
  // Keep max 10 accounts
  if (accounts.length > 10) accounts = accounts.slice(0, 10);
  try {
    localStorage.setItem('ichat_accounts', JSON.stringify(accounts));
  } catch (e) {
    // localStorage full or unavailable
  }
}

function removeSavedAccount(username) {
  var accounts = getSavedAccounts().filter(function(a) { return a.username !== username; });
  try {
    localStorage.setItem('ichat_accounts', JSON.stringify(accounts));
  } catch (e) {}
}

function autoSaveCurrentAccount() {
  var keyScript = document.getElementById('ichat-key-manager-script');
  if (!keyScript) return;
  var username = keyScript.dataset.username;
  if (!username) return;
  var initials = username[0].toUpperCase();
  var email = keyScript.dataset.email || '';
  saveAccountToLocalList({ username: username, initials: initials, email: email });

  // If coming from 'add account' flow, clear the URL param
  var params = new URLSearchParams(window.location.search);
  if (params.get('add_account') === '1') {
    params.delete('add_account');
    var newUrl = window.location.pathname + (params.toString() ? '?' + params.toString() : '');
    if (window.history && window.history.replaceState) {
      window.history.replaceState({}, '', newUrl);
    }
  }
}

function renderAccountsSwitcher() {
  var list = document.getElementById('accounts-switcher-list');
  if (!list) return;
  var accounts = getSavedAccounts();
  var keyScript = document.getElementById('ichat-key-manager-script');
  var currentUsername = keyScript ? keyScript.dataset.username : '';

  list.innerHTML = '';

  if (!accounts.length) {
    list.innerHTML = '<div class="text-xs text-textSecondary text-center py-8">' +
      (currentLanguage === 'zh' ? '暂无已保存的账号。点击下方按钮添加新账号。' : 'No saved accounts. Tap below to add one.') +
      '</div>';
    return;
  }

  accounts.forEach(function(acc) {
    var isCurrent = acc.username === currentUsername;
    var card = document.createElement('div');
    card.className = 'account-card' + (isCurrent ? ' account-card-current' : '');
    card.innerHTML =
      '<div class="account-card-avatar">' + escapeHtml(acc.initials) + '</div>' +
      '<div class="flex-1 min-w-0">' +
        '<div class="text-sm font-semibold text-textMain truncate">' + escapeHtml(acc.username) +
          (isCurrent ? ' <span class="text-[10px] text-brand-light dark:text-brand-dark font-medium ml-1">' + (currentLanguage === 'zh' ? '当前' : 'Current') + '</span>' : '') +
        '</div>' +
        '<div class="text-[11px] text-textSecondary truncate">' + (acc.email ? escapeHtml(acc.email) : '') + '</div>' +
      '</div>';

    if (!isCurrent) {
      var btn = document.createElement('button');
      btn.className = 'text-xs font-semibold text-brand-light dark:text-brand-dark hover:underline flex-shrink-0 ml-2';
      btn.textContent = currentLanguage === 'zh' ? '切换' : 'Switch';
      btn.onclick = function(e) {
        e.stopPropagation();
        switchToAccount(acc.username);
      };
      card.appendChild(btn);
    }

    // Long-press or right-click to remove
    card.addEventListener('contextmenu', function(e) {
      e.preventDefault();
      if (isCurrent) {
        window.showToast(currentLanguage === 'zh' ? '不能移除当前账号' : 'Cannot remove current account');
        return;
      }
      var confirmMsg = currentLanguage === 'zh'
        ? '确定从列表中移除账号 "' + acc.username + '" ？'
        : 'Remove "' + acc.username + '" from the account list?';
      if (window.confirm(confirmMsg)) {
        removeSavedAccount(acc.username);
        renderAccountsSwitcher();
      }
    });

    list.appendChild(card);
  });

  if (typeof window !== 'undefined' && window.lucide) window.lucide.createIcons();
  if (typeof window !== 'undefined' && typeof window.decorateTelegramAvatars === 'function') window.decorateTelegramAvatars(list);
}

function switchGroupSession(url) {
  if (groupSwitchPending) return;
  groupPageEpoch++;
  if (!window.iChatKeyVault?.switchAccount) {
    window.location.href = url;
    return;
  }
  groupSwitchPending = true;
  return window.iChatKeyVault.switchAccount(url).catch(error => {
    window.showToast(error.message);
  }).finally(() => {
    // The backup dialog may also cancel a switch without an exception.
    groupSwitchPending = false;
  });
}

function switchToAccount(username) {
  var msg = currentLanguage === 'zh'
    ? '切换到账号 "' + username + '" ？当前会话将退出。'
    : 'Switch to "' + username + '"? You will be logged out of the current account.';
  if (!window.confirm(msg)) return;
  // T11: logout then redirect to login to switch accounts
  const url = '/logout/?mode=switch&next=' + encodeURIComponent('/login/?next=/');
  switchGroupSession(url);
}

function addNewAccount() {
  // T11: logout first so login_view won't redirect authenticated users away
  const url = '/logout/?mode=switch&next=' + encodeURIComponent('/login/?next=' + encodeURIComponent('/?add_account=1'));
  switchGroupSession(url);
}

// ============================================================================
// P2 T09: Contacts FAB (Floating Action Button) & header search
// ============================================================================

function toggleContactsFab(event) {
  if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
  if (event && typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation();
  const btn = document.getElementById('contacts-fab-btn');
  const menu = document.getElementById('contacts-fab-menu');
  if (!btn || !menu) return;
  const isOpen = !menu.classList.contains('hidden');
  if (isOpen) {
    menu.classList.add('hidden');
    btn.classList.remove('expanded');
  } else {
    menu.classList.remove('hidden');
    btn.classList.add('expanded');
    if (window.lucide) lucide.createIcons();
  }
}

function fabNewPrivateChat(event) {
  event.stopPropagation();
  closeContactsFab();
  // Open the existing contacts modal for adding a contact to start a private chat
  const contactsModal = document.getElementById('contacts-modal');
  if (contactsModal) {
    contactsModal.classList.remove('hidden');
    contactsModal.classList.add('flex');
  }
}

function fabNewGroup(event) {
  event.stopPropagation();
  closeContactsFab();
  startGroupCreationFromGroups();
}

function fabNewChannel(event) {
  event.stopPropagation();
  closeContactsFab();
  window.showToast(_t4('Channels are not yet available', '频道功能暂未开放', '頻道功能暫未開放', 'チャンネル機能はまだ利用できません'));
}

function closeContactsFab() {
  const btn = document.getElementById('contacts-fab-btn');
  const menu = document.getElementById('contacts-fab-menu');
  if (menu) menu.classList.add('hidden');
  if (btn) btn.classList.remove('expanded');
}

function filterContactsInSidebar(query) {
  const trimmed = (query || '').toLowerCase().trim();
  const sections = document.querySelectorAll('#sidebar-contacts-content .contacts-section-block, #sidebar-contacts-content > .divide-y > div');
  const contactItems = document.querySelectorAll('#sidebar-contacts-content [data-contact-search]');

  if (!trimmed) {
    // Show all sections, all items
    if (sections.length) sections.forEach(function(s) { s.style.display = ''; });
    contactItems.forEach(function(el) { el.style.display = ''; });
    return;
  }

  contactItems.forEach(function(el) {
    const searchText = (el.getAttribute('data-contact-search') || '').toLowerCase();
    el.style.display = searchText.includes(trimmed) ? '' : 'none';
  });

  // Hide section headers when searching (simplifies view)
  if (sections.length) {
    sections.forEach(function(s) {
      // Keep visible if it contains visible contact items
      const visibleItems = s.querySelectorAll('[data-contact-search]');
      let hasVisible = false;
      visibleItems.forEach(function(item) {
        if (item.style.display !== 'none') hasVisible = true;
      });
      s.style.display = hasVisible ? '' : 'none';
    });
  }
}

// ============================================================================
// P2 T10: Search Sidebar
// ============================================================================

function switchSearchTab(tab) {
  currentSearchTab = tab;
  // Update active tab styling
  document.querySelectorAll('.search-type-tab').forEach(function(btn) {
    btn.classList.toggle('active', btn.getAttribute('data-tab') === tab);
  });
  // Show/hide scope bar (only for chats)
  const scopeBar = document.getElementById('search-scope-bar');
  if (scopeBar) {
    scopeBar.style.display = (tab === 'chats') ? '' : 'none';
  }
  const scopeSelect = document.getElementById('search-scope-select');
  if (scopeSelect) {
    if (tab === 'private') scopeSelect.value = 'private_chats';
    else if (tab === 'groups') scopeSelect.value = 'group_chats';
    else scopeSelect.value = 'all';
  }
  const input = document.getElementById('search-sidebar-input');
  if (input && input.value.trim()) {
    performSearch();
  } else {
    showSearchEmpty();
  }
}

function onSearchScopeChange() {
  const input = document.getElementById('search-sidebar-input');
  if (input && input.value.trim()) {
    performSearch();
  } else {
    showSearchEmpty();
  }
}

function clearSearchSidebar() {
  const input = document.getElementById('search-sidebar-input');
  const clearBtn = document.getElementById('search-sidebar-clear');
  if (input) input.value = '';
  if (clearBtn) clearBtn.classList.add('hidden');
  showSearchEmpty();
}

function performSearch() {
  var input = document.getElementById('search-sidebar-input');
  var clearBtn = document.getElementById('search-sidebar-clear');
  var query = input ? input.value.trim() : '';

  // Toggle clear button
  if (clearBtn) {
    clearBtn.classList.toggle('hidden', !query);
  }

  if (!query) {
    showSearchEmpty();
    return;
  }

  // Show loading
  var emptyState = document.getElementById('search-empty-state');
  var resultsCard = document.getElementById('search-results-card');
  var resultsContent = document.getElementById('search-results-content');
  var loading = document.getElementById('search-loading');
  if (emptyState) emptyState.classList.add('hidden');
  if (resultsCard) resultsCard.classList.add('hidden');
  if (resultsContent) resultsContent.classList.add('hidden');
  if (loading) loading.classList.remove('hidden');

  var scope = document.getElementById('search-scope-select');
  var scopeValue = scope ? scope.value : 'all';
  if (currentSearchTab === 'private') scopeValue = 'private_chats';
  else if (currentSearchTab === 'groups') scopeValue = 'group_chats';
  else if (currentSearchTab === 'contacts') scopeValue = 'all';

  var url = '/api/search/?q=' + encodeURIComponent(query) + '&scope=' + encodeURIComponent(scopeValue);

  // Race-condition guard: only render if the input hasn't changed since request
  var sentQuery = query;
  fetch(url)
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (loading) loading.classList.add('hidden');
      var currentInput = document.getElementById('search-sidebar-input');
      var currentQuery = currentInput ? currentInput.value.trim() : '';
      if (currentQuery !== sentQuery) return; // stale response, discard
      if (data && data.results) {
        if (currentSearchTab === 'contacts') {
          data = Object.assign({}, data, { results: { contacts: data.results.contacts || [], groups: [], messages: [] } });
        } else if (currentSearchTab === 'groups') {
          data = Object.assign({}, data, { results: { contacts: [], groups: data.results.groups || [], messages: data.results.messages || [] } });
        } else if (currentSearchTab === 'private') {
          data = Object.assign({}, data, { results: { contacts: data.results.contacts || [], groups: [], messages: data.results.messages || [] } });
        }
      }
      renderSearchResults(data, currentQuery);
    })
    .catch(function(err) {
      if (loading) loading.classList.add('hidden');
      console.error('Search failed:', err);
      showSearchEmpty();
      window.showToast(_t4('Search failed. Please retry.', '搜索失败，请重试', '搜尋失敗，請重試', '検索に失敗しました。再試行してください。'));
    });
}

function renderSearchResults(data, query) {
  var emptyState = document.getElementById('search-empty-state');
  var resultsCard = document.getElementById('search-results-card');
  var headerLabel = document.getElementById('search-results-header-label');
  var resultsContent = document.getElementById('search-results-content');
  if (!resultsContent) return;

  resultsContent.innerHTML = '';
  var hasContent = false;
  var firstGroupTitle = '';

  // Group: Contacts
  var contacts = (data.results && data.results.contacts) ? data.results.contacts : [];
  if (contacts.length > 0) {
    hasContent = true;
    var contactsLabel = _t4('Contacts', '联系人', '聯絡人', '連絡先');
    if (!firstGroupTitle) firstGroupTitle = contactsLabel;
    resultsContent.appendChild(createResultGroupLabel(contactsLabel));
    contacts.forEach(function(c) {
      resultsContent.appendChild(createSearchResultItem({
        initials: (c.username || '?')[0].toUpperCase(),
        name: c.nickname || c.username || 'Unknown',
        subtitle: (function() {
          let subText = '@' + (c.username || '');
          if (c.user_type === 'agent') {
            subText = (currentLanguage === 'zh' ? '智能代理' : 'Agent') + ' · ' + subText;
          } else if (c.user_type === 'bot') {
            subText = (currentLanguage === 'zh' ? '机器人' : 'Bot') + ' · ' + subText;
          }
          if (c.is_contact) {
            subText = _t4('Already a contact', '已是联系人', '已是聯絡人', '既に連絡先です') + ' · ' + subText;
          }
          return subText;
        })(),
        color: '#5c6bc0',
        peer_id: c.is_contact ? c.id : null,
        onclick: function() {
          if (c.is_contact) {
            // Navigate to chat with this contact
            apiFetch('/api/conversations/create/', {
              method: 'POST',
              body: JSON.stringify({ peer_id: c.id })
            }).then(function(resp) {
              navigateSidebar('chat');
              fetchConversations().then(function() {
                if (resp.conversation_id) selectChat(resp.conversation_id.toString());
              });
            }).catch(function(err) {
              window.showToast(err.message);
            });
          } else {
            // Open add-contact flow — fill the Add Contact form in contacts view
            clearSearchSidebar();
            navigateSidebar('contacts');
            setTimeout(function() {
              var addInput = document.getElementById('contact-search-input');
              if (addInput) { addInput.value = c.username; addInput.focus(); }
            }, 150);
          }
        }
      }));
    });
  }

  // Group: Groups
  var groups = (data.results && data.results.groups) ? data.results.groups : [];
  if (groups.length > 0) {
    hasContent = true;
    var groupsLabel = _t4('Groups', '群组', '群組', 'グループ');
    if (!firstGroupTitle) firstGroupTitle = groupsLabel;
    resultsContent.appendChild(createResultGroupLabel(groupsLabel));
    groups.forEach(function(g) {
      resultsContent.appendChild(createSearchResultItem({
        initials: (g.name || 'G')[0].toUpperCase(),
        name: g.name || 'Unnamed Group',
        subtitle: (g.is_member ? '' : _t4('Not joined · ', '未加入 · ', '未加入 · ', '未参加 · ')) + (g.member_count || 0) + ' members',
        color: '#6f42c1',
        onclick: function() {
          if (g.is_member) {
            navigateSidebar('chat');
            // Match group by Conversation ID (g.id === Conversation.id)
            fetchConversations().then(function() {
              var conv = conversationsById[g.id];
              if (!conv) {
                // Fallback: id-based scan
                conv = conversations.find(function(c) { return c.type === 'group' && c.id === g.id; });
              }
              if (conv) selectChat(conv.id.toString());
            });
          } else {
            window.showToast(_t4('You are not a member of this group', '你尚未加入该群组', '你尚未加入該群組', 'このグループのメンバーではありません'));
          }
        }
      }));
    });
  }

  // Group: Conversations
  var conversations_ = (data.results && data.results.conversations) ? data.results.conversations : [];
  if (conversations_.length > 0) {
    hasContent = true;
    var convsLabel = _t4('Messages & Chats', '聊天', '聊天', 'チャット');
    if (!firstGroupTitle) firstGroupTitle = convsLabel;
    resultsContent.appendChild(createResultGroupLabel(convsLabel));
    conversations_.forEach(function(conv) {
      resultsContent.appendChild(createSearchResultItem({
        initials: (conv.peer_display_name || conv.peer_username || '?')[0].toUpperCase(),
        name: conv.peer_display_name || conv.peer_username || 'Unknown',
        subtitle: '@' + (conv.peer_username || ''),
        color: '#3390ec',
        peer_id: conv.type === "group" ? null : conv.peer_id,
        avatar_url: conv.type === "group" ? conv.avatar_url : "",
        onclick: function() {
          navigateSidebar('chat');
          if (conv.conversation_id) {
            selectChat(conv.conversation_id.toString());
          }
        }
      }));
    });
  }

  if (!hasContent) {
    if (emptyState) emptyState.classList.remove('hidden');
    if (resultsCard) {
      if (currentSearchTab === 'chats') {
        if (headerLabel) headerLabel.textContent = _t4('Chats', '聊天', '聊天', 'チャット');
        resultsCard.classList.remove('hidden');
      } else {
        resultsCard.classList.add('hidden');
      }
    }
    resultsContent.classList.add('hidden');
    var emptyP = emptyState ? emptyState.querySelector('p') : null;
    if (emptyP) emptyP.textContent = _t4(
      'No results found for "' + query + '"',
      '未找到与 "' + query + '" 相关的结果',
      '未找到與 "' + query + '" 相關的結果',
      '"' + query + '" の検索結果はありません'
    );
  } else {
    if (headerLabel && firstGroupTitle) headerLabel.textContent = firstGroupTitle;
    if (emptyState) emptyState.classList.add('hidden');
    if (resultsCard) resultsCard.classList.remove('hidden');
    resultsContent.classList.remove('hidden');
  }
}

function createResultGroupLabel(text) {
  var div = document.createElement('div');
  div.className = 'search-result-group-label';
  div.textContent = text;
  return div;
}

function createSearchResultItem(opts) {
  var btn = document.createElement('button');
  btn.className = 'search-result-item';
  btn.onclick = opts.onclick;
  var safeColor = /^#[0-9a-fA-F]{6}$/.test(opts.color || '') ? opts.color : '#5c6bc0';
  var avatarInner = opts.avatar_url
    ? '<img src="' + escapeHtml(opts.avatar_url) + '" class="w-full h-full object-cover rounded-full">'
    : escapeHtml(opts.initials || '?');
  var avatarBgStyle = opts.avatar_url
    ? 'background-color: transparent; overflow: hidden;'
    : 'background-color:' + safeColor;
  var timeHtml = opts.time ? '<span class="result-time">' + escapeHtml(opts.time) + '</span>' : '';
  btn.innerHTML = '<div' + peerAvatarAttr(opts.peer_id) + ' class="result-avatar" style="' + avatarBgStyle + '">'
    + avatarInner
    + '</div>'
    + '<div class="result-info">'
    + '<div class="result-topline"><div class="result-name">' + escapeHtml(opts.name || '') + '</div>' + timeHtml + '</div>'
    + '<div class="result-subtitle">' + escapeHtml(opts.subtitle || '') + '</div>'
    + '</div>';
  return btn;
}

function showSearchEmpty() {
  var emptyState = document.getElementById('search-empty-state');
  var resultsCard = document.getElementById('search-results-card');
  var headerLabel = document.getElementById('search-results-header-label');
  var resultsContent = document.getElementById('search-results-content');
  var loading = document.getElementById('search-loading');
  if (loading) loading.classList.add('hidden');

  // Mirror Telegram Web: when on the Chats tab with an empty query, show recent chats/groups immediately inside floating cards
  var scopeEl = document.getElementById('search-scope-select');
  var scopeValue = scopeEl ? scopeEl.value : 'all';
  var recentList = (typeof conversations !== 'undefined' && Array.isArray(conversations))
    ? conversations.filter(function(c) {
        if (!c || c.is_ai_assistant) return false;
        if (scopeValue === 'private_chats') return c.type === 'single' || c.type === 'private';
        if (scopeValue === 'group_chats') return c.type === 'group';
        if (scopeValue === 'channels') return c.type === 'channel';
        return true;
      })
    : [];

  var recentTitle = _t4('Recent Chats', '最近聊天', '最近聊天', '最近のチャット');
  if (currentSearchTab === 'chats' && resultsCard && resultsContent && recentList.length > 0) {
    resultsContent.innerHTML = '';
    if (headerLabel) headerLabel.textContent = recentTitle;
    resultsContent.appendChild(createResultGroupLabel(recentTitle));
    recentList.slice(0, 12).forEach(function(conv) {
      var timeStr = '';
      if (conv.last_message_at) {
        try {
          var d = new Date(conv.last_message_at);
          if (!isNaN(d.getTime())) {
            timeStr = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
          }
        } catch (_e) {}
      }
      var previewText = conv.last_message_preview || (conv.type === 'group'
        ? _t4('Group chat', '群聊', '群聊', 'グループ')
        : (conv.peer_username ? '@' + conv.peer_username : _t4('Contact', '联系人', '聯絡人', '連絡先')));
      resultsContent.appendChild(createSearchResultItem({
        initials: conv.initials || (conv.name || '?')[0].toUpperCase(),
        name: conv.name || 'Unknown',
        subtitle: previewText,
        time: timeStr,
        color: conv.avatar_color || '#3390ec',
        peer_id: conv.type === "group" ? null : conv.peer_id,
        avatar_url: conv.type === "group" ? conv.avatar_url : "",
        onclick: function() {
          navigateSidebar('chat');
          if (conv.id != null) selectChat(conv.id.toString());
        }
      }));
    });
    if (emptyState) emptyState.classList.add('hidden');
    resultsCard.classList.remove('hidden');
    resultsContent.classList.remove('hidden');
    if (typeof window !== 'undefined' && typeof window.decorateTelegramAvatars === 'function') window.decorateTelegramAvatars(resultsContent);
    return;
  }

  if (emptyState) {
    emptyState.classList.remove('hidden');
    var p = emptyState.querySelector('p');
    if (p) {
      p.textContent = (currentSearchTab === 'chats' && scopeValue !== 'all')
        ? _t4(
            'No chats in this filter',
            '当前筛选范围内暂无会话',
            '目前篩選範圍內暫無對話',
            'このフィルターに一致するチャットはありません'
          )
        : _t4(
            'Search for chats, contacts, and messages',
            '搜索聊天、联系人和消息',
            '搜尋聊天、聯絡人與訊息',
            'チャット、連絡先、メッセージを検索'
          );
    }
  }
  if (resultsCard) {
    if (currentSearchTab === 'chats') {
      if (headerLabel) headerLabel.textContent = recentTitle;
      resultsCard.classList.remove('hidden');
    } else {
      resultsCard.classList.add('hidden');
    }
  }
  if (resultsContent) resultsContent.classList.add('hidden');
}

function showSearchPlaceholder(tab) {
  var emptyState = document.getElementById('search-empty-state');
  var resultsCard = document.getElementById('search-results-card');
  var resultsContent = document.getElementById('search-results-content');
  var loading = document.getElementById('search-loading');
  if (resultsCard) resultsCard.classList.add('hidden');
  if (resultsContent) resultsContent.classList.add('hidden');
  if (loading) loading.classList.add('hidden');
  if (emptyState) {
    emptyState.classList.remove('hidden');
    var labels = {
      channels: _t4('Channel search is not yet available', '频道搜索暂未开放', '頻道搜尋暫未開放', 'チャンネル検索はまだ利用できません'),
      apps: _t4('Apps search is not yet available', '应用搜索暂未开放', '應用搜尋暫未開放', 'アプリ検索はまだ利用できません'),
      posts: _t4('Posts search is not yet available', '动态搜索暂未开放', '動態搜尋暫未開放', '投稿検索はまだ利用できません')
    };
    var p = emptyState.querySelector('p');
    if (p) p.textContent = labels[tab] || labels.channels;
  }
}
