'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const CHAT_JS = fs.readFileSync(path.join(__dirname, '../../../static/js/chat.js'), 'utf8');
const CHAT_CSS = fs.readFileSync(path.join(__dirname, '../../../static/css/chat.css'), 'utf8');
const HISTORY_SEARCH_JS = fs.readFileSync(path.join(__dirname, '../../../static/js/history-search.js'), 'utf8');
const TRANSLATIONS_JS = fs.readFileSync(path.join(__dirname, '../../../static/js/translations_data.js'), 'utf8');

test('IME composition helpers block Enter during active composition and allow normal Enter', () => {
  const start = CHAT_JS.indexOf('function isImeComposingEvent(');
  const end = CHAT_JS.indexOf('function scrollToBottom(', start);
  assert.ok(start > 0 && end > start, 'IME & timeline helpers exist');

  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(CHAT_JS.slice(start, end), ctx);

  const listeners = new Map();
  const fakeEl = {
    dataset: {},
    addEventListener(type, fn) { listeners.set(type, fn); },
  };
  ctx.bindImeCompositionTracking(fakeEl);

  assert.equal(ctx.isImeComposingEvent({ isComposing: true }, fakeEl), true);
  assert.equal(ctx.isImeComposingEvent({ keyCode: 229 }, fakeEl), true);
  assert.equal(ctx.isImeComposingEvent({ isComposing: false, keyCode: 13 }, fakeEl), false);

  listeners.get('compositionstart')();
  assert.equal(ctx.isImeComposingEvent({ isComposing: false, keyCode: 13 }, fakeEl), true);

  listeners.get('compositionend')();
  assert.equal(ctx.isImeComposingEvent({ isComposing: false, keyCode: 13 }, fakeEl), false);

  // History search also guards IME composition before submitting on Enter
  assert.match(HISTORY_SEARCH_JS, /compositionstart[\s\S]*event\.isComposing \|\| event\.keyCode === 229/);
});

test('isTimelineFollowingBottom preserves reader history position (#01)', () => {
  const start = CHAT_JS.indexOf('function isTimelineFollowingBottom(');
  const end = CHAT_JS.indexOf('function scrollToBottom(', start);
  const ctx = { document: { getElementById: () => null } };
  vm.createContext(ctx);
  vm.runInContext(CHAT_JS.slice(start, end), ctx);

  // At bottom: should follow
  assert.equal(ctx.isTimelineFollowingBottom({ scrollHeight: 2000, clientHeight: 600, scrollTop: 1400 }), true);
  // Within 64px threshold: should follow
  assert.equal(ctx.isTimelineFollowingBottom({ scrollHeight: 2000, clientHeight: 600, scrollTop: 1350 }), true);
  // Scrolled up reading history (698px from bottom): must NOT yank reader to bottom
  assert.equal(ctx.isTimelineFollowingBottom({ scrollHeight: 2000, clientHeight: 600, scrollTop: 702 }), false);
});

test('toggleMoreMenu constrains maxHeight to short landscape viewports (#04)', () => {
  const start = CHAT_JS.indexOf('window.toggleMoreMenu = function');
  const end = CHAT_JS.indexOf('\nwindow.toggleSettingsHomeMoreMenu', start);
  const classes = new Set(['hidden']);
  const dropdown = {
    style: { maxHeight: '' },
    classList: {
      contains: (c) => classes.has(c),
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
    },
    querySelectorAll: () => [],
  };
  const btn = {
    classList: { add() {}, remove() {} },
    getBoundingClientRect: () => ({ bottom: 54 }),
  };
  const ctx = {
    window: { innerHeight: 320 },
    document: {
      getElementById: (id) => id === 'chat-header-more-dropdown' ? dropdown : id === 'chat-header-more-btn' ? btn : null,
    },
  };
  vm.createContext(ctx);
  vm.runInContext(CHAT_JS.slice(start, end), ctx);

  ctx.window.toggleMoreMenu({ stopPropagation() {} });
  assert.equal(classes.has('hidden'), false);
  assert.equal(dropdown.style.maxHeight, '250px');

  ctx.window.toggleMoreMenu({ stopPropagation() {} });
  assert.equal(classes.has('hidden'), true);
  assert.equal(dropdown.style.maxHeight, '');
});

test('toggleEmojiDropdown positions picker above multiline composer (#07)', () => {
  const EMOJI_JS = fs.readFileSync(path.join(__dirname, '../../../static/js/components/emoji-picker.js'), 'utf8');
  const classes = new Set(['hidden']);
  const picker = {
    style: { bottom: '', right: '', left: '' },
    innerHTML: '',
    classList: {
      contains: (c) => classes.has(c),
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
    },
    querySelectorAll: () => [],
  };
  const props = new Map();
  const activeWindow = {
    style: { setProperty: (k, v) => props.set(k, v) },
    getBoundingClientRect: () => ({ width: 1500, right: 1920 }),
    querySelector: (sel) => {
      if (sel === '.chat-input-capsule') return { getBoundingClientRect: () => ({ width: 760, right: 1550 }) };
      return { getBoundingClientRect: () => ({ height: 196 }) };
    },
  };
  const ctx = {
    window: {},
    localStorage: { getItem: () => '[]', setItem() {} },
    document: {
      getElementById: (id) => id === 'emoji-picker' ? picker : id === 'active-chat-window' ? activeWindow : null,
    },
  };
  vm.createContext(ctx);
  vm.runInContext(EMOJI_JS, ctx);

  ctx.window.toggleEmojiDropdown();
  assert.equal(classes.has('hidden'), false);
  assert.equal(props.get('--chat-composer-height'), '196px');
  assert.equal(picker.style.bottom, '204px');
  assert.equal(picker.style.right, '370px');
  assert.equal(picker.style.left, 'auto');
});

test('CSS and translations fix menu hidden specificity (#08), header z-index (#05), and i18n (#10)', () => {
  assert.match(CHAT_CSS, /\.menu-item-custom\.hidden,\s*\.main-menu-item-custom\.hidden\s*\{\s*display:\s*none !important;/);
  assert.match(CHAT_CSS, /#chat-header-normal:has\(#chat-header-more-dropdown:not\(\.hidden\)\)[\s\S]*?z-index:\s*40;/);
  assert.equal((TRANSLATIONS_JS.match(/menu_group_info:/g) || []).length, 4);
  assert.equal((TRANSLATIONS_JS.match(/quick_emojis:/g) || []).length, 4);
});

test('avatar-gradients.js maps hue buckets, detects multi-char CJK initials, and skips images/AI logos', () => {
  const AVATAR_GRAD_JS = fs.readFileSync(path.join(__dirname, '../../../static/js/components/avatar-gradients.js'), 'utf8');
  const makeAvatar = ({ bg = '', text = '', hasImg = false, classes = [], grad = '' } = {}) => {
    const attrs = new Map();
    if (grad) attrs.set('data-tg-grad', grad);
    const classSet = new Set(classes);
    return {
      id: '',
      style: { backgroundColor: bg },
      textContent: text,
      classList: { contains: (c) => classSet.has(c) },
      querySelector: (sel) => (sel === 'img' && hasImg ? {} : null),
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      setAttribute: (k, v) => attrs.set(k, String(v)),
      removeAttribute: (k) => attrs.delete(k),
      _attrs: attrs,
    };
  };
  const cjk = makeAvatar({ bg: '#f5a623', text: '软件' });
  const latin = makeAvatar({ bg: '#e94e77', text: 'BO' });
  const photo = makeAvatar({ bg: '#3390ec', text: 'A', hasImg: true, grad: '' });
  photo.setAttribute('data-cjk-2', '1');
  const aiLogo = makeAvatar({ bg: '#ffffff', text: '', classes: ['ai-model-avatar'] });
  const aiSparkle = makeAvatar({ bg: '#5b6ee1', text: '', grad: 'ai' });

  const ctx = {
    window: {},
    document: { querySelectorAll: () => [cjk, latin, photo, aiLogo, aiSparkle] },
  };
  vm.createContext(ctx);
  vm.runInContext(AVATAR_GRAD_JS, ctx);

  const api = ctx.window.iChatAvatarGradients;
  assert.equal(api.getTelegramAvatarGrad('#ff516a', 'a'), '0');
  assert.equal(api.getTelegramAvatarGrad('#f5a623', 'b'), '1');
  assert.equal(api.getTelegramAvatarGrad('#665fff', 'c'), '2');
  assert.equal(api.getTelegramAvatarGrad('#34c759', 'd'), '3');
  assert.equal(api.getTelegramAvatarGrad('#28c9b7', 'e'), '4');
  assert.equal(api.getTelegramAvatarGrad('#2a9ef1', 'f'), '5');
  assert.equal(api.getTelegramAvatarGrad('#d669ed', 'g'), '6');
  assert.match(api.getTelegramAvatarGrad('', 'fallback-seed'), /^[0-6]$/);
  assert.equal(api.isCjkMultiInitials('软件'), true);
  assert.equal(api.isCjkMultiInitials('BO'), false);
  assert.equal(api.isCjkMultiInitials('王'), false);

  api.decorateTelegramAvatars();
  assert.equal(cjk.getAttribute('data-tg-grad'), '1');
  assert.equal(cjk.getAttribute('data-cjk-2'), '1');
  assert.equal(latin.getAttribute('data-tg-grad'), '0');
  assert.equal(latin.getAttribute('data-cjk-2'), null);
  assert.equal(photo.getAttribute('data-tg-grad'), null);
  assert.equal(photo.getAttribute('data-cjk-2'), null);
  assert.equal(aiLogo.getAttribute('data-tg-grad'), null);
  assert.equal(aiSparkle.getAttribute('data-tg-grad'), 'ai');
});
