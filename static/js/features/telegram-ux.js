// Telegram Web K / iOS Interactive UX Features:
// - 1-click Night Mode toggle in Main Menu
// - Real Global Keyboard Shortcuts (Ctrl+K, Ctrl+N, Ctrl+,, Ctrl+Shift+D, Ctrl+Shift+E, Ctrl+Home, ArrowUp edit last, Esc)
// - Right Details Panel Shared Media / Shared Files / Shared Links browser
// - Per-user Saved Messages (Personal Notes) modal
// - Interactive Stickers & Emoji preferences persistence
// - Media Devices Inspector (microphones / speakers / cameras)

(function () {
  'use strict';

  function _lang() {
    return typeof window.currentLanguage === 'string' ? window.currentLanguage : 'zh';
  }

  function _tx(en, zh) {
    return _lang() === 'en' ? en : zh;
  }

  function _esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function _getUserId() {
    if (typeof window.myUserId !== 'undefined' && window.myUserId) return String(window.myUserId);
    var script = document.getElementById('ichat-key-manager-script');
    return script && script.dataset && script.dataset.currentUserId ? String(script.dataset.currentUserId) : '';
  }

  // ── 1. Main Menu Night Mode Quick Switch ──────────────────────────────────
  function syncNightModeSwitch() {
    var sw = document.getElementById('main-menu-night-switch');
    if (!sw) return;
    var isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    sw.classList.toggle('is-on', isDark);
  }

  function toggleNightModeQuick(event) {
    if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
    var isDark = document.documentElement.getAttribute('data-theme') === 'dark';
    var next = isDark ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    document.documentElement.classList.toggle('dark', next === 'dark');
    try {
      localStorage.setItem('ichat-theme', next);
      var gen = JSON.parse(localStorage.getItem('ichat_general') || '{}');
      gen.theme = next;
      localStorage.setItem('ichat_general', JSON.stringify(gen));
    } catch (_) {}
    if (typeof window.syncChatWallpaperWithTheme === 'function') {
      window.syncChatWallpaperWithTheme();
    }
    syncNightModeSwitch();
    // Sync with backend general settings silently
    try {
      var csrf = typeof window.getCookie === 'function' ? (window.getCookie('csrftoken') || '') : '';
      fetch('/api/settings/general/', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRFToken': csrf,
          'X-Requested-With': 'XMLHttpRequest'
        },
        body: JSON.stringify({ theme: next })
      }).catch(function () {});
    } catch (_) {}
  }

  window.toggleNightModeQuick = toggleNightModeQuick;
  window.syncNightModeSwitch = syncNightModeSwitch;

  // ── 2. Right Details Panel: Shared Media / Files / Links Browser ──────────
  var activeSharedTab = null;

  function ensureSharedBrowserCard() {
    var card = document.getElementById('right-panel-shared-browser');
    if (card) return card;
    var mainView = document.getElementById('right-panel-main-view');
    var actionsCard = document.getElementById('right-panel-actions-card');
    if (!mainView || !actionsCard) return null;
    card = document.createElement('section');
    card.id = 'right-panel-shared-browser';
    card.className = 'chat-details-card shared-browser-card hidden';
    actionsCard.insertAdjacentElement('afterend', card);
    return card;
  }

  function extractSharedItems(convId) {
    var list = (window.chatHistories && Array.isArray(window.chatHistories[convId]))
      ? window.chatHistories[convId] : [];
    var media = [];
    var files = [];
    var links = [];
    var urlRegex = /https?:\/\/[^\s<>"'`]+/gi;

    list.forEach(function (msg) {
      if (!msg || msg.isRecalled || msg.isDeleted) return;
      var timeStr = msg.time || '';
      var meta = msg.fileMetadata || msg.file_metadata || null;
      var isFile = msg.messageType === 'file' || msg.message_type === 'file' || !!msg.fileUrl || !!meta;
      if (isFile) {
        var name = (meta && (meta.name || meta.filename)) || msg.fileName || msg.file_name || _tx('Encrypted file', '加密文件');
        var mime = (meta && (meta.type || meta.mime_type)) || msg.fileType || msg.file_type || '';
        var size = (meta && meta.size) || msg.fileSize || msg.file_size || 0;
        var isImage = /^image\//i.test(mime) || /\.(png|jpe?g|gif|webp|bmp|avif)$/i.test(name);
        var entry = { id: msg.id, name: name, size: size, time: timeStr, mime: mime, isImage: isImage };
        if (isImage) media.push(entry);
        else files.push(entry);
      }
      var text = typeof msg.text === 'string' ? msg.text : '';
      if (text) {
        var matches = text.match(urlRegex);
        if (matches) {
          matches.forEach(function (url) {
            links.push({ id: msg.id, url: url.replace(/[.,!?;:)\]]+$/, ''), time: timeStr });
          });
        }
      }
    });

    return { media: media.reverse(), files: files.reverse(), links: links.reverse() };
  }

  function formatBytesCompact(bytes) {
    var n = Number(bytes) || 0;
    if (n <= 0) return '';
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1048576).toFixed(1) + ' MB';
  }

  function jumpToMessageInTimeline(msgId) {
    if (!msgId) return;
    var el = document.querySelector('[data-message-id="' + String(msgId).replace(/"/g, '') + '"]');
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el.classList.add('message-search-hit');
      setTimeout(function () { el.classList.remove('message-search-hit'); }, 1800);
    }
  }

  function openSharedBrowser(tab) {
    var card = ensureSharedBrowserCard();
    if (!card) return;
    if (activeSharedTab === tab && !card.classList.contains('hidden')) {
      card.classList.add('hidden');
      activeSharedTab = null;
      return;
    }
    activeSharedTab = tab;
    var convId = typeof window.activeChatId !== 'undefined' ? window.activeChatId : null;
    var items = extractSharedItems(convId);
    var tabs = [
      { id: 'media', label: _tx('Media', '媒体'), count: items.media.length },
      { id: 'files', label: _tx('Files', '文件'), count: items.files.length },
      { id: 'links', label: _tx('Links', '链接'), count: items.links.length }
    ];
    var tabBar = '<div class="shared-browser-tabs">' + tabs.map(function (t) {
      return '<button type="button" class="shared-browser-tab' + (t.id === tab ? ' is-active' : '') + '" data-shared-tab="' + t.id + '">'
        + _esc(t.label) + (t.count ? ' (' + t.count + ')' : '') + '</button>';
    }).join('') + '<button type="button" class="shared-browser-close" data-shared-close="1" aria-label="Close">&times;</button></div>';

    card.innerHTML = tabBar + buildSharedItemsHtml(tab, items);
    card.classList.remove('hidden');
  }

  function buildSharedItemsHtml(tab, items) {
    if (tab === 'media') {
      if (!items.media.length) {
        return '<div class="shared-empty">' + _tx('No shared media in this chat yet', '此会话暂无共享图片或视频') + '</div>';
      }
      return '<div class="shared-list">' + items.media.map(function (m) {
        return '<button type="button" class="shared-item-row" data-jump-msg="' + _esc(m.id) + '">'
          + '<span class="shared-item-badge">🖼</span>'
          + '<span class="shared-item-copy"><span class="shared-item-title">' + _esc(m.name) + '</span>'
          + '<span class="shared-item-meta">' + _esc([formatBytesCompact(m.size), m.time].filter(Boolean).join(' · ')) + '</span></span>'
          + '</button>';
      }).join('') + '</div>';
    }
    if (tab === 'files') {
      if (!items.files.length) {
        return '<div class="shared-empty">' + _tx('No shared files in this chat yet', '此会话暂无共享文件') + '</div>';
      }
      return '<div class="shared-list">' + items.files.map(function (f) {
        return '<button type="button" class="shared-item-row" data-jump-msg="' + _esc(f.id) + '">'
          + '<span class="shared-item-badge">📄</span>'
          + '<span class="shared-item-copy"><span class="shared-item-title">' + _esc(f.name) + '</span>'
          + '<span class="shared-item-meta">' + _esc([formatBytesCompact(f.size), f.time].filter(Boolean).join(' · ')) + '</span></span>'
          + '</button>';
      }).join('') + '</div>';
    }
    if (!items.links.length) {
      return '<div class="shared-empty">' + _tx('No shared links in this chat yet', '此会话暂无共享链接') + '</div>';
    }
    return '<div class="shared-list">' + items.links.map(function (l) {
      return '<a class="shared-item-row" href="' + _esc(l.url) + '" target="_blank" rel="noopener noreferrer">'
        + '<span class="shared-item-badge">🔗</span>'
        + '<span class="shared-item-copy"><span class="shared-item-title">' + _esc(l.url) + '</span>'
        + '<span class="shared-item-meta">' + _esc(l.time) + '</span></span>'
        + '</a>';
    }).join('') + '</div>';
  }

  function renderInlineGroupSharedTab(tabName) {
    var groupSection = document.getElementById('right-panel-group-section');
    if (!groupSection) return;
    var membersCard = groupSection.querySelector('.chat-details-members-card');
    var inlinePanel = document.getElementById('right-panel-group-shared-inline');
    if (!inlinePanel) {
      inlinePanel = document.createElement('div');
      inlinePanel.id = 'right-panel-group-shared-inline';
      inlinePanel.className = 'chat-details-group-shared-inline';
      groupSection.appendChild(inlinePanel);
    }
    if (tabName === 'members') {
      inlinePanel.classList.add('hidden');
      if (membersCard) membersCard.classList.remove('hidden');
      return;
    }
    var convId = typeof window.activeChatId !== 'undefined' ? window.activeChatId : null;
    var items = extractSharedItems(convId);
    inlinePanel.innerHTML = buildSharedItemsHtml(tabName, items);
    inlinePanel.classList.remove('hidden');
    if (membersCard) membersCard.classList.add('hidden');
  }

  function bindRightPanelSharedActions() {
    var mediaBtn = document.getElementById('right-panel-action-media');
    var filesBtn = document.getElementById('right-panel-action-files');
    var usernameRow = document.getElementById('right-panel-username-row');
    var qrBtn = document.getElementById('right-panel-qr-btn');

    if (mediaBtn && !mediaBtn.dataset.uxBound) {
      mediaBtn.dataset.uxBound = '1';
      mediaBtn.addEventListener('click', function () {
        var groupSec = document.getElementById('right-panel-group-section');
        if (groupSec && !groupSec.classList.contains('hidden')) {
          var mediaTab = groupSec.querySelector('[data-details-tab="media"]');
          if (mediaTab) {
            mediaTab.click();
            groupSec.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            return;
          }
        }
        openSharedBrowser('media');
      });
    }
    if (filesBtn && !filesBtn.dataset.uxBound) {
      filesBtn.dataset.uxBound = '1';
      filesBtn.addEventListener('click', function () { openSharedBrowser('files'); });
    }
    if (usernameRow && !usernameRow.dataset.uxBound) {
      usernameRow.dataset.uxBound = '1';
      usernameRow.style.cursor = 'pointer';
      usernameRow.addEventListener('click', function (ev) {
        if (ev.target.closest('button')) return;
        var valEl = document.getElementById('right-panel-username');
        var raw = valEl ? (valEl.textContent || '').trim() : '';
        if (!raw || raw === '--') return;
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(raw).catch(function () {});
        }
        if (typeof window.showToast === 'function') {
          window.showToast(_tx('Copied ' + raw, '已复制 ' + raw));
        }
      });
    }
    if (qrBtn && !qrBtn.dataset.uxBound) {
      qrBtn.dataset.uxBound = '1';
      qrBtn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        if (typeof window.showQRCodeModal === 'function') window.showQRCodeModal();
      });
    }
    document.addEventListener('click', function (e) {
      var detailsTab = e.target.closest('#right-panel-group-section [data-details-tab]');
      if (detailsTab) {
        var tabName = detailsTab.getAttribute('data-details-tab');
        document.querySelectorAll('#right-panel-group-section [data-details-tab]').forEach(function (b) {
          b.classList.toggle('is-active', b === detailsTab);
        });
        var floatingShared = document.getElementById('right-panel-shared-browser');
        if (floatingShared) floatingShared.classList.add('hidden');
        activeSharedTab = null;
        renderInlineGroupSharedTab(tabName);
        return;
      }
      var sharedTabBtn = e.target.closest('#right-panel-shared-browser [data-shared-tab]');
      if (sharedTabBtn) {
        activeSharedTab = null;
        openSharedBrowser(sharedTabBtn.getAttribute('data-shared-tab'));
        return;
      }
      if (e.target.closest('#right-panel-shared-browser [data-shared-close]')) {
        var c = document.getElementById('right-panel-shared-browser');
        if (c) c.classList.add('hidden');
        activeSharedTab = null;
        return;
      }
      var jumpBtn = e.target.closest('[data-jump-msg]');
      if (jumpBtn) {
        jumpToMessageInTimeline(jumpBtn.getAttribute('data-jump-msg'));
      }
    });
  }

  // ── 3. Per-User Saved Messages (Personal Notes Modal) ─────────────────────
  function savedNotesKey() {
    var uid = _getUserId();
    return uid ? ('ichat:u:' + uid + ':saved_notes') : null;
  }

  function loadSavedNotes() {
    var key = savedNotesKey();
    if (!key) return [];
    try {
      var arr = JSON.parse(localStorage.getItem(key) || '[]');
      return Array.isArray(arr) ? arr : [];
    } catch (_) {
      return [];
    }
  }

  function saveSavedNotes(notes) {
    var key = savedNotesKey();
    if (!key) return;
    try { localStorage.setItem(key, JSON.stringify(notes)); } catch (_) {}
  }

  function ensureSavedNotesModal() {
    var modal = document.getElementById('saved-notes-modal');
    if (modal) return modal;
    modal = document.createElement('div');
    modal.id = 'saved-notes-modal';
    modal.className = 'modal-backdrop fixed inset-0 z-50 bg-black/50 backdrop-blur-[2px] hidden items-center justify-center p-4';
    modal.innerHTML =
      '<div class="workspace-modal-card saved-notes-card w-full max-w-[440px] rounded-2xl shadow-2xl overflow-hidden flex flex-col">'
      + '<div class="saved-notes-head">'
      +   '<div class="flex items-center gap-2.5"><span class="saved-notes-icon">🔖</span><div><h3 class="saved-notes-title">' + _tx('Saved Messages', '收藏夹') + '</h3><p class="saved-notes-sub">' + _tx('Private notes stored locally on this device', '个人备忘与快捷摘录（仅保存在本机）') + '</p></div></div>'
      +   '<button type="button" id="saved-notes-close-btn" class="saved-notes-close" aria-label="Close">&times;</button>'
      + '</div>'
      + '<div id="saved-notes-list" class="saved-notes-list custom-scrollbar"></div>'
      + '<form id="saved-notes-form" class="saved-notes-form">'
      +   '<input id="saved-notes-input" type="text" autocomplete="off" placeholder="' + _tx('Write a note...', '记一条备忘或贴一段常用内容...') + '">'
      +   '<button type="submit">' + _tx('Save', '保存') + '</button>'
      + '</form>'
      + '</div>';
    document.body.appendChild(modal);

    modal.addEventListener('click', function (e) {
      if (e.target === modal || e.target.id === 'saved-notes-close-btn') {
        modal.classList.add('hidden');
        modal.classList.remove('flex');
      }
      var delBtn = e.target.closest('[data-note-delete]');
      if (delBtn) {
        var id = delBtn.getAttribute('data-note-delete');
        var next = loadSavedNotes().filter(function (n) { return String(n.id) !== String(id); });
        saveSavedNotes(next);
        renderSavedNotesList();
        return;
      }
      var copyBtn = e.target.closest('[data-note-copy]');
      if (copyBtn) {
        var text = copyBtn.getAttribute('data-note-copy') || '';
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(function () {
            window.showToast && window.showToast(_tx('Copied', '已复制'));
          }).catch(function () {});
        }
      }
    });

    var form = modal.querySelector('#saved-notes-form');
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var input = modal.querySelector('#saved-notes-input');
      var text = input ? input.value.trim() : '';
      if (!text) return;
      var notes = loadSavedNotes();
      notes.unshift({ id: String(Date.now()), text: text, time: new Date().toLocaleString([], { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) });
      saveSavedNotes(notes);
      if (input) input.value = '';
      renderSavedNotesList();
    });

    return modal;
  }

  function renderSavedNotesList() {
    var listEl = document.getElementById('saved-notes-list');
    if (!listEl) return;
    var notes = loadSavedNotes();
    if (!notes.length) {
      listEl.innerHTML = '<div class="saved-notes-empty">' + _tx('No saved notes yet. Add quick links, reminders, or message drafts below.', '还没有收藏内容。可在下方随手记下链接、待办或常用文本。') + '</div>';
      return;
    }
    listEl.innerHTML = notes.map(function (n) {
      return '<div class="saved-note-item">'
        + '<div class="saved-note-body">' + _esc(n.text) + '</div>'
        + '<div class="saved-note-foot"><span>' + _esc(n.time) + '</span>'
        + '<div class="saved-note-actions">'
        +   '<button type="button" data-note-copy="' + _esc(n.text) + '">' + _tx('Copy', '复制') + '</button>'
        +   '<button type="button" class="danger" data-note-delete="' + _esc(n.id) + '">' + _tx('Delete', '删除') + '</button>'
        + '</div></div>'
        + '</div>';
    }).join('');
  }

  function openSavedMessagesNotes(event) {
    if (event && typeof event.preventDefault === 'function') event.preventDefault();
    var modal = ensureSavedNotesModal();
    renderSavedNotesList();
    modal.classList.remove('hidden');
    modal.classList.add('flex');
    var input = modal.querySelector('#saved-notes-input');
    if (input) setTimeout(function () { input.focus(); }, 60);
  }
  window.openSavedMessagesNotes = openSavedMessagesNotes;

  // ── 4. Real Media & Audio Device Inspector (replaces dead Phase 2 stub) ───
  async function openMediaDevicesCheck() {
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.enumerateDevices !== 'function') {
      window.showToast && window.showToast(_tx('Browser does not expose media device list', '当前浏览器不支持媒体设备检测'));
      return;
    }
    try {
      var devices = await navigator.mediaDevices.enumerateDevices();
      var mics = devices.filter(function (d) { return d.kind === 'audioinput'; }).length;
      var speakers = devices.filter(function (d) { return d.kind === 'audiooutput'; }).length;
      var cams = devices.filter(function (d) { return d.kind === 'videoinput'; }).length;
      var summary = _lang() === 'en'
        ? ('Detected: ' + mics + ' mic, ' + speakers + ' speaker, ' + cams + ' camera')
        : ('已检测到：' + mics + ' 个麦克风 · ' + speakers + ' 个扬声器 · ' + cams + ' 个摄像头');
      window.showToast && window.showToast(summary);
    } catch (_) {
      window.showToast && window.showToast(_tx('Unable to inspect media devices', '无法读取系统音视频设备'));
    }
  }
  window.openMediaDevicesCheck = openMediaDevicesCheck;

  // ── 5. Interactive Stickers & Emoji Preferences Persistence ───────────────
  var QUICK_REACTIONS = ['❤️', '👍', '🔥', '😂', '😮', '😢', '🎉'];
  var SUGGEST_MODES = [
    { id: 'all', zh: '全部', en: 'All' },
    { id: 'recent', zh: '仅常用', en: 'Recent' },
    { id: 'off', zh: '关闭', en: 'Off' }
  ];

  function loadStickerPrefs() {
    var defaults = { quickReaction: '❤️', suggestMode: 'all', loop: true, suggestEmoji: true, largeEmoji: true, dynamicOrder: true };
    try {
      return Object.assign(defaults, JSON.parse(localStorage.getItem('ichat_stickers_prefs') || '{}'));
    } catch (_) {
      return defaults;
    }
  }

  function saveStickerPrefs(prefs) {
    try { localStorage.setItem('ichat_stickers_prefs', JSON.stringify(prefs)); } catch (_) {}
    document.documentElement.classList.toggle('large-emoji-enabled', !!prefs.largeEmoji);
  }

  function applyStickerPrefsUI() {
    var prefs = loadStickerPrefs();
    document.documentElement.classList.toggle('large-emoji-enabled', !!prefs.largeEmoji);
    var heart = document.querySelector('.stickers-row-icon--heart');
    if (heart) heart.textContent = prefs.quickReaction || '❤️';
    var val = document.querySelector('.stickers-row-value');
    if (val) {
      var found = SUGGEST_MODES.find(function (m) { return m.id === prefs.suggestMode; }) || SUGGEST_MODES[0];
      val.textContent = _lang() === 'en' ? found.en : found.zh;
    }
    var map = {
      'sticker-loop': 'loop',
      'sticker-suggest-emoji': 'suggestEmoji',
      'sticker-large-emoji': 'largeEmoji',
      'sticker-dynamic-order': 'dynamicOrder'
    };
    Object.keys(map).forEach(function (id) {
      var el = document.getElementById(id);
      if (el) el.checked = !!prefs[map[id]];
    });
  }

  window.cycleQuickReaction = function () {
    var prefs = loadStickerPrefs();
    var idx = QUICK_REACTIONS.indexOf(prefs.quickReaction);
    prefs.quickReaction = QUICK_REACTIONS[(idx + 1) % QUICK_REACTIONS.length];
    saveStickerPrefs(prefs);
    applyStickerPrefsUI();
    window.showToast && window.showToast(_tx('Quick reaction: ', '快速回应已设为：') + prefs.quickReaction);
  };

  window.cycleSuggestEmojiMode = function () {
    var prefs = loadStickerPrefs();
    var idx = SUGGEST_MODES.findIndex(function (m) { return m.id === prefs.suggestMode; });
    var next = SUGGEST_MODES[(idx + 1) % SUGGEST_MODES.length];
    prefs.suggestMode = next.id;
    saveStickerPrefs(prefs);
    applyStickerPrefsUI();
    window.showToast && window.showToast(_tx('Emoji suggestions: ', '表情联想已设为：') + (_lang() === 'en' ? next.en : next.zh));
  };

  function bindStickerPrefs() {
    applyStickerPrefsUI();
    var map = {
      'sticker-loop': 'loop',
      'sticker-suggest-emoji': 'suggestEmoji',
      'sticker-large-emoji': 'largeEmoji',
      'sticker-dynamic-order': 'dynamicOrder'
    };
    Object.keys(map).forEach(function (id) {
      var el = document.getElementById(id);
      if (el && !el.dataset.uxBound) {
        el.dataset.uxBound = '1';
        el.addEventListener('change', function () {
          var prefs = loadStickerPrefs();
          prefs[map[id]] = !!el.checked;
          saveStickerPrefs(prefs);
        });
      }
    });
  }

  // ── 6. Global Telegram Web K Keyboard Shortcuts ───────────────────────────
  function isEditableTarget(el) {
    if (!el) return false;
    var tag = (el.tagName || '').toLowerCase();
    return tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable;
  }

  function bindTelegramKeyboardShortcuts() {
    document.addEventListener('keydown', function (e) {
      if (e.isComposing || e.keyCode === 229) return;
      var mod = e.ctrlKey || e.metaKey;
      var key = (e.key || '').toLowerCase();
      var inComposer = e.target && e.target.id === 'chat-input-textarea';

      // ArrowUp inside empty composer -> Edit last own message (classic Telegram shortcut)
      if (e.key === 'ArrowUp' && inComposer && !e.shiftKey && !mod && !e.altKey) {
        if (!e.target.value && typeof window.activeChatId !== 'undefined' && window.chatHistories) {
          var hist = window.chatHistories[window.activeChatId] || [];
          for (var i = hist.length - 1; i >= 0; i--) {
            var m = hist[i];
            if (m && m.isSelf && !m.isRecalled && !m.isDeleted && m.messageType !== 'file' && typeof m.text === 'string' && m.text.trim()) {
              if (typeof window.startEditMessage === 'function') {
                e.preventDefault();
                window.startEditMessage(m);
              }
              break;
            }
          }
        }
        return;
      }

      if (mod && !e.altKey) {
        // Ctrl+K (outside chat composer, where Ctrl+K inserts markdown link) -> Global Search
        if (!e.shiftKey && key === 'k' && !inComposer) {
          e.preventDefault();
          if (typeof window.navigateSidebar === 'function') window.navigateSidebar('search');
          var s = document.getElementById('search-sidebar-input');
          if (s) setTimeout(function () { s.focus(); }, 40);
          return;
        }
        // Ctrl+N -> Contacts / New Chat
        if (!e.shiftKey && key === 'n' && !isEditableTarget(e.target)) {
          e.preventDefault();
          if (typeof window.navigateSidebar === 'function') window.navigateSidebar('contacts');
          return;
        }
        // Ctrl+, -> Settings
        if (!e.shiftKey && e.key === ',') {
          e.preventDefault();
          if (typeof window.navigateSidebar === 'function') window.navigateSidebar('settings-home');
          return;
        }
        // Ctrl+Shift+D -> Toggle Dark Mode
        if (e.shiftKey && key === 'd') {
          e.preventDefault();
          toggleNightModeQuick();
          return;
        }
        // Ctrl+Shift+E -> Toggle Emoji Picker
        if (e.shiftKey && key === 'e') {
          e.preventDefault();
          if (typeof window.toggleEmojiDropdown === 'function') window.toggleEmojiDropdown();
          return;
        }
        // Ctrl+Home -> Jump to top of chat history
        if (!e.shiftKey && e.key === 'Home') {
          var timeline = document.getElementById('message-history-container');
          if (timeline) {
            e.preventDefault();
            timeline.scrollTo({ top: 0, behavior: 'smooth' });
          }
          return;
        }
      }

      // Escape: close Saved Notes modal, or step back from sidebar subviews to chat list
      if (e.key === 'Escape') {
        var notesModal = document.getElementById('saved-notes-modal');
        if (notesModal && !notesModal.classList.contains('hidden')) {
          notesModal.classList.add('hidden');
          notesModal.classList.remove('flex');
          return;
        }
        // If no open input is focused and a sidebar subview is active, go back to chat/settings
        if (!isEditableTarget(e.target) && typeof window.activeSidebarView === 'string' && window.activeSidebarView !== 'chat') {
          if (typeof window.navigateSidebar === 'function') {
            window.navigateSidebar(window.activeSidebarView === 'settings-home' || window.activeSidebarView === 'contacts' || window.activeSidebarView === 'groups' || window.activeSidebarView === 'search' ? 'chat' : 'settings-home');
          }
        }
      }
    });
  }

  // ── 7. Real About & Help / Keyboard Shortcuts Modals (replaces dead toast stubs) ──
  function openInfoDialog(id, title, subtitle, bodyHtml) {
    var existing = document.getElementById(id);
    if (existing) existing.remove();
    var modal = document.createElement('div');
    modal.id = id;
    modal.className = 'modal-backdrop fixed inset-0 z-[130] flex items-center justify-center p-4';
    modal.innerHTML =
      '<div class="workspace-modal-card w-full max-w-[420px] p-6 select-none flex flex-col">'
      + '<div class="flex items-start justify-between gap-3 mb-3">'
      +   '<div><h3 class="text-base font-bold">' + _esc(title) + '</h3>'
      +   (subtitle ? '<p class="text-xs text-textSecondary mt-0.5">' + _esc(subtitle) + '</p>' : '')
      +   '</div>'
      +   '<button type="button" data-close-info-modal="1" class="saved-notes-close" aria-label="Close">&times;</button>'
      + '</div>'
      + '<div class="text-sm leading-relaxed space-y-2.5">' + bodyHtml + '</div>'
      + '<div class="flex items-center justify-end gap-2 mt-5">'
      +   '<button type="button" data-open-shortcuts="1" class="workspace-modal-btn-secondary">' + _tx('Shortcuts', '快捷键设置') + '</button>'
      +   '<button type="button" data-close-info-modal="1" class="workspace-modal-btn-primary">' + _tx('Got it', '知道了') + '</button>'
      + '</div>'
      + '</div>';
    modal.addEventListener('click', function (ev) {
      if (ev.target === modal || ev.target.closest('[data-close-info-modal]')) {
        modal.remove();
      } else if (ev.target.closest('[data-open-shortcuts]')) {
        modal.remove();
        if (typeof window.navigateSidebar === 'function') window.navigateSidebar('sessions-shortcuts');
      }
    });
    document.body.appendChild(modal);
  }

  function closeMainMenusForModal() {
    var mainDropdown = document.getElementById('main-menu-dropdown');
    var mainBtn = document.getElementById('drawer-btn');
    if (mainDropdown) mainDropdown.classList.add('hidden');
    if (mainBtn) mainBtn.classList.remove('active');
    if (typeof window.closeMainMenuMoreSubmenu === 'function') window.closeMainMenuMoreSubmenu();
  }

  window.showAboutInfo = function (e) {
    if (e) e.stopPropagation();
    closeMainMenusForModal();
    var body =
      '<div class="p-3 rounded-xl" style="background:rgba(51,144,236,0.08)">'
      + '<div class="font-semibold" style="color:#3390ec">' + _tx('End-to-End Encrypted Messaging', '端到端安全加密通信') + '</div>'
      + '<div class="text-xs text-textSecondary mt-1">' + _tx('ECDH P-256 · HKDF-SHA256 · AES-256-GCM local keys never leave your device.', '采用 ECDH P-256 + HKDF-SHA256 + AES-256-GCM，私钥仅保存在本机。') + '</div>'
      + '</div>'
      + '<div class="text-xs text-textSecondary">' + _tx('Version: iChat Pro Web K Edition v2.1 (2026)', '版本：iChat Pro Web K Edition v2.1 (2026)') + '</div>';
    openInfoDialog('ichat-about-modal', _tx('About iChat Pro', '关于 iChat Pro'), _tx('Encrypted Workspace Client', '安全端到端即时通讯客户端'), body);
  };

  window.showHelpFeedback = function (e) {
    if (e) e.stopPropagation();
    closeMainMenusForModal();
    var rows = [
      ['Ctrl + K', _tx('Global Search', '全局搜索对话与消息')],
      ['Ctrl + N', _tx('New Chat / Contacts', '新建对话 / 联系人')],
      ['Ctrl + ,', _tx('Open Settings', '打开设置')],
      ['Ctrl + Shift + D', _tx('Toggle Night Mode', '快速切换夜间模式')],
      ['↑', _tx('Edit Last Sent Message', '编辑上一条已发消息')],
      ['Esc', _tx('Close Modal / Go Back', '关闭弹窗或返回上一级')]
    ];
    var list = rows.map(function (r) {
      return '<div class="flex items-center justify-between py-1">'
        + '<span class="text-xs">' + _esc(r[1]) + '</span>'
        + '<kbd class="shortcut-key">' + _esc(r[0]) + '</kbd>'
        + '</div>';
    }).join('');
    var body =
      '<div class="text-xs text-textSecondary mb-2">' + _tx('Tip: Export or pair your encryption key under Settings → Privacy & Security → Encryption Keys.', '提示：更换设备时可在「设置 → 隐私和安全 → 管理加密密钥」导出或扫码同步私钥。') + '</div>'
      + '<div class="divide-y divide-borderColor/40">' + list + '</div>';
    openInfoDialog('ichat-help-modal', _tx('Help & Keyboard Shortcuts', '帮助与快捷键指南'), _tx('Quick reference for iChat Pro', '常用操作与快捷方式速查'), body);
  };

  // ── 8. Desktop Compose Pencil FAB Mini Menu (New Group / New Private Chat) ─
  function closeSidebarComposeMenu() {
    var menu = document.getElementById('sidebar-compose-menu');
    if (menu) menu.classList.add('hidden');
  }

  function toggleSidebarComposeMenu(e) {
    if (e) e.stopPropagation();
    var menu = document.getElementById('sidebar-compose-menu');
    if (!menu) {
      if (typeof window.navigateSidebar === 'function') window.navigateSidebar('contacts');
      return;
    }
    var willOpen = menu.classList.contains('hidden');
    if (willOpen) {
      menu.classList.remove('hidden');
      if (window.lucide) window.lucide.createIcons();
    } else {
      menu.classList.add('hidden');
    }
  }

  window.closeSidebarComposeMenu = closeSidebarComposeMenu;
  window.toggleSidebarComposeMenu = toggleSidebarComposeMenu;

  document.addEventListener('click', function (ev) {
    var menu = document.getElementById('sidebar-compose-menu');
    if (!menu || menu.classList.contains('hidden')) return;
    if (!ev.target.closest('#sidebar-compose-menu') && !ev.target.closest('#sidebar-compose-fab')) {
      menu.classList.add('hidden');
    }
  });

  function init() {
    syncNightModeSwitch();
    bindRightPanelSharedActions();
    bindStickerPrefs();
    bindTelegramKeyboardShortcuts();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
