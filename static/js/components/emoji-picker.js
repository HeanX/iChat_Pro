// ── Categorized & Recent Emoji Picker Component (#24, Telegram Web K / iOS) ──
// Replaces the static 10-emoji grid with Recent + 3 categories, cursor-aware
// insertion into #chat-input-textarea, and LIFO overlay back-stack registration.

(function (global) {
  'use strict';

  const RECENT_KEY = 'ichat_recent_emojis';
  const MAX_RECENT = 15;

  const CATEGORIES = [
    {
      id: 'recent',
      icon: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15 14"/></svg>',
      label: { en: 'Recent', zh: '最近', 'zh-TW': '最近', ja: '最近' },
      emojis: [],
    },
    {
      id: 'smileys',
      icon: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M8 14s1.5 2 4 2 4-2 4-2"/><line x1="9" y1="9" x2="9.01" y2="9"/><line x1="15" y1="9" x2="15.01" y2="9"/></svg>',
      label: { en: 'Smileys', zh: '表情', 'zh-TW': '表情', ja: '顔文字' },
      emojis: [
        '😀', '😃', '😄', '😁', '😆', '😂', '🤣', '😊',
        '😇', '🙂', '😉', '😍', '🥰', '😘', '😋', '😜',
        '🤪', '🤨', '🧐', '🤓', '😎', '🤩', '🥳', '😏',
        '😔', '😢', '😭', '😤', '😡', '🤯', '😱', '😳',
        '🥺', '🤔', '🤭', '🤫', '🤗', '😴', '🤤', '🫠',
      ],
    },
    {
      id: 'gestures',
      icon: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 10v12"/><path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z"/></svg>',
      label: { en: 'Gestures', zh: '手势', 'zh-TW': '手勢', ja: 'ジェスチャー' },
      emojis: [
        '👍', '👎', '👌', '✌️', '🤞', '🤟', '🤘', '👏',
        '🙌', '🤝', '🙏', '💪', '👋', '🤚', '✋', '🫶',
        '🫡', '✍️', '👀', '🎉', '🎊', '🥳', '💯', '🚀',
      ],
    },
    {
      id: 'symbols',
      icon: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"/></svg>',
      label: { en: 'Symbols', zh: '符号', 'zh-TW': '符號', ja: '記号' },
      emojis: [
        '❤️', '🧡', '💛', '💚', '💙', '💜', '🖤', '🤍',
        '🔥', '✨', '⭐', '🌟', '⚡', '💡', '✅', '❌',
        '📌', '📎', '🔒', '🛡️', '🎯', '🏆', '🎵', '☕',
      ],
    },
  ];

  let activeCategory = 'smileys';

  function getLang() {
    if (global.iChatI18n && typeof global.iChatI18n.getLocale === 'function') {
      return global.iChatI18n.getLocale();
    }
    if (typeof currentLanguage !== 'undefined' && currentLanguage) return currentLanguage;
    return 'zh';
  }

  function readRecent() {
    try {
      const parsed = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
      return Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string' && x) : [];
    } catch (_) {
      return [];
    }
  }

  function saveRecent(emoji) {
    try {
      const next = [emoji].concat(readRecent().filter((item) => item !== emoji)).slice(0, MAX_RECENT);
      localStorage.setItem(RECENT_KEY, JSON.stringify(next));
    } catch (_) {
      // Ignore restricted storage errors.
    }
  }

  function renderPicker() {
    const picker = document.getElementById('emoji-picker');
    if (!picker) return;
    const lang = getLang();
    const recent = readRecent();
    if (activeCategory === 'recent' && !recent.length) {
      activeCategory = 'smileys';
    }
    const cat = CATEGORIES.find((c) => c.id === activeCategory) || CATEGORIES[1];
    const items = cat.id === 'recent' ? recent : cat.emojis;

    const tabsHtml = CATEGORIES.map((c) => {
      const disabled = c.id === 'recent' && !recent.length;
      const label = (c.label && (c.label[lang] || c.label.en)) || c.id;
      const activeClass = c.id === activeCategory ? ' is-active' : '';
      return '<button type="button" class="emoji-tab-btn' + activeClass + '"' +
        (disabled ? ' disabled' : '') +
        ' data-emoji-cat="' + c.id + '" title="' + label + '" aria-label="' + label + '">' +
        c.icon + '</button>';
    }).join('');

    const gridHtml = items.map((emoji) =>
      '<button type="button" class="emoji-cell-btn" data-emoji-char="' + emoji + '">' + emoji + '</button>'
    ).join('');

    const headerTitle = (cat.label && (cat.label[lang] || cat.label.en)) || 'Quick Emojis';
    picker.innerHTML =
      '<div class="emoji-picker-header">' +
        '<span class="emoji-picker-title">' + headerTitle + '</span>' +
        '<div class="emoji-picker-tabs" role="tablist">' + tabsHtml + '</div>' +
      '</div>' +
      '<div class="emoji-picker-grid">' + gridHtml + '</div>';

    picker.querySelectorAll('[data-emoji-cat]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        activeCategory = btn.dataset.emojiCat;
        renderPicker();
      });
    });

    picker.querySelectorAll('[data-emoji-char]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        insertEmoji(btn.dataset.emojiChar);
      });
    });
  }

  function positionPicker() {
    const picker = document.getElementById('emoji-picker');
    const activeWindow = document.getElementById('active-chat-window');
    if (!picker || !activeWindow) return;
    const footer = activeWindow.querySelector('footer.chat-footer');
    if (footer && typeof footer.getBoundingClientRect === 'function') {
      const footerHeight = Math.ceil(footer.getBoundingClientRect().height);
      if (footerHeight > 0) {
        activeWindow.style.setProperty('--chat-composer-height', footerHeight + 'px');
        picker.style.bottom = (footerHeight + 8) + 'px';
      }
    }
    const capsule = activeWindow.querySelector('.chat-input-capsule');
    if (typeof global.innerWidth === 'number' && global.innerWidth <= 767) {
      picker.style.left = '10px';
      picker.style.right = '10px';
    } else if (
      capsule &&
      typeof capsule.getBoundingClientRect === 'function' &&
      typeof activeWindow.getBoundingClientRect === 'function'
    ) {
      const winRect = activeWindow.getBoundingClientRect();
      const capRect = capsule.getBoundingClientRect();
      if (winRect.width > 0 && capRect.width > 0) {
        const rightOffset = Math.max(12, Math.round(winRect.right - capRect.right));
        picker.style.right = rightOffset + 'px';
        picker.style.left = 'auto';
      }
    }
  }

  function closeEmojiDropdown() {
    const picker = document.getElementById('emoji-picker');
    if (picker) picker.classList.add('hidden');
    if (global.iChatNav) global.iChatNav.unregisterOverlay('emoji-picker');
  }

  function toggleEmojiDropdown() {
    const picker = document.getElementById('emoji-picker');
    if (!picker) return;
    const opening = picker.classList.contains('hidden');
    if (opening) {
      renderPicker();
      positionPicker();
      picker.classList.remove('hidden');
      if (global.iChatNav) {
        global.iChatNav.registerOverlay({
          id: 'emoji-picker',
          isOpen: () => !picker.classList.contains('hidden'),
          close: closeEmojiDropdown,
          focusTarget: document.getElementById('chat-input-textarea'),
        });
      }
    } else {
      closeEmojiDropdown();
    }
  }

  if (typeof global.addEventListener === 'function') {
    global.addEventListener('resize', () => {
      const picker = typeof document !== 'undefined' ? document.getElementById('emoji-picker') : null;
      if (picker && !picker.classList.contains('hidden')) {
        positionPicker();
      }
    });
  }

  function insertEmoji(emoji) {
    if (!emoji) return;
    saveRecent(emoji);
    const textarea = document.getElementById('chat-input-textarea');
    if (textarea) {
      const start = typeof textarea.selectionStart === 'number' ? textarea.selectionStart : textarea.value.length;
      const end = typeof textarea.selectionEnd === 'number' ? textarea.selectionEnd : start;
      const before = textarea.value.slice(0, start);
      const after = textarea.value.slice(end);
      textarea.value = before + emoji + after;
      const caret = start + emoji.length;
      if (typeof textarea.setSelectionRange === 'function') {
        textarea.setSelectionRange(caret, caret);
      }
      if (typeof adjustTextareaHeight === 'function') adjustTextareaHeight(textarea);
      if (typeof textarea.dispatchEvent === 'function' && typeof Event === 'function') {
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
      }
      textarea.focus();
    }
    closeEmojiDropdown();
  }

  global.toggleEmojiDropdown = toggleEmojiDropdown;
  global.closeEmojiDropdown = closeEmojiDropdown;
  global.insertEmoji = insertEmoji;
  global.iChatEmojiPicker = {
    CATEGORIES,
    toggle: toggleEmojiDropdown,
    close: closeEmojiDropdown,
    insert: insertEmoji,
    render: renderPicker,
    readRecent,
  };
})(typeof window !== 'undefined' ? window : globalThis);
