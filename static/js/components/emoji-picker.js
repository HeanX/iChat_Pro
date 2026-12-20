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
      icon: '🕒',
      label: { en: 'Recent', zh: '最近', 'zh-TW': '最近', ja: '最近' },
      emojis: [],
    },
    {
      id: 'smileys',
      icon: '😀',
      label: { en: 'Smileys', zh: '表情', 'zh-TW': '表情', ja: '顔文字' },
      emojis: [
        '😀', '😃', '😄', '😁', '😆', '😂', '🤣', '😊', '😇', '🙂',
        '😉', '😍', '🥰', '😘', '😋', '😜', '🤪', '🤨', '🧐', '🤓',
        '😎', '🥳', '😏', '😔', '😢', '😭', '😤', '😡', '🤯', '😱',
        '😳', '🥺', '🤔', '🤫', '😴',
      ],
    },
    {
      id: 'gestures',
      icon: '👍',
      label: { en: 'Gestures', zh: '手势', 'zh-TW': '手勢', ja: 'ジェスチャー' },
      emojis: [
        '👍', '👎', '👌', '✌️', '🤞', '🤟', '🤘', '👏', '🙌', '🤝',
        '🙏', '💪', '👋', '🤚', '✋', '🫶', '🫡', '✍️', '👀', '🎉',
      ],
    },
    {
      id: 'symbols',
      icon: '❤️',
      label: { en: 'Symbols', zh: '符号', 'zh-TW': '符號', ja: '記号' },
      emojis: [
        '❤️', '🧡', '💛', '💚', '💙', '💜', '🖤', '🤍', '🔥', '✨',
        '⭐', '🌟', '💯', '✅', '❌', '⚡', '💡', '📌', '📎', '🔒',
      ],
    },
  ];

  let activeCategory = 'smileys';

  function getLang() {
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
      const activeWindow = document.getElementById('active-chat-window');
      const footer = activeWindow ? activeWindow.querySelector('footer.chat-footer') : null;
      if (footer && typeof footer.getBoundingClientRect === 'function') {
        const footerHeight = Math.ceil(footer.getBoundingClientRect().height);
        if (footerHeight > 0) {
          activeWindow.style.setProperty('--chat-composer-height', footerHeight + 'px');
          picker.style.bottom = (footerHeight + 8) + 'px';
        }
      }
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
