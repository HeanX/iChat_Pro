'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const ROOT = path.resolve(__dirname, '../../..');
const BUBBLES_JS = fs.readFileSync(path.join(ROOT, 'static/js/components/chat-bubbles.js'), 'utf8');
const EMOJI_JS = fs.readFileSync(path.join(ROOT, 'static/js/components/emoji-picker.js'), 'utf8');
const HISTORY_SEARCH_JS = fs.readFileSync(path.join(ROOT, 'static/js/history-search.js'), 'utf8');
const NAV_JS = fs.readFileSync(path.join(ROOT, 'static/js/core/navigation.js'), 'utf8');

test('failed outgoing messages render interactive retry button and execute outbox retry once', async () => {
  let retried = 0;
  let patchedStatuses = [];
  const msg = { id: 'tmp-1', client_message_id: 'cid-99', status: 'failed', isSelf: true };
  const pending = {
    retrying: false,
    retrySend: async () => { retried += 1; },
  };

  const ctx = {
    window: {},
    console,
    currentLanguage: 'zh',
    escapeHtml: (s) => String(s || ''),
    messages: [msg],
    pendingOutgoingMessages: { 'cid-99': pending },
    patchMessageStatusInPlace: (m) => patchedStatuses.push(m.status),
  };
  vm.createContext(ctx);
  vm.runInContext(BUBBLES_JS, ctx);

  const html = ctx.renderStatusIconHtml(msg);
  assert.match(html, /class="msg-status-retry-btn"/);
  assert.match(html, /data-retry-msg-id="cid-99"/);

  const ok = await ctx.window.retryFailedOutgoingMessage('cid-99');
  assert.equal(ok, true);
  assert.equal(retried, 1);
  assert.equal(patchedStatuses[0], 'sending');

  // Guard prevents parallel duplicate retries while already retrying
  pending.retrying = true;
  const dup = await ctx.window.retryFailedOutgoingMessage('cid-99');
  assert.equal(dup, false);
  assert.equal(retried, 1);
});

test('formatMiddleEllipsisFilename preserves extension for long Chinese and Latin filenames (#09)', () => {
  const ctx = { window: {}, console };
  vm.createContext(ctx);
  vm.runInContext(BUBBLES_JS, ctx);

  assert.equal(ctx.formatMiddleEllipsisFilename('notes.txt', 28), 'notes.txt');
  const longZh = '2026年度软件工程课程项目架构设计与验收说明书终稿.pdf';
  const shortened = ctx.formatMiddleEllipsisFilename(longZh, 22);
  assert.ok(shortened.endsWith('.pdf'), 'extension preserved: ' + shortened);
  assert.ok(shortened.includes('…'), 'ellipsis inserted: ' + shortened);
  assert.ok(shortened.length <= 22, 'within maxLen: ' + shortened.length);
});

test('categorized emoji picker inserts at cursor position, remembers recents, and integrates with iChatNav (#24)', () => {
  const storage = new Map();
  const classes = new Set(['hidden']);
  const picker = {
    style: { bottom: '' },
    innerHTML: '',
    classList: {
      contains: (c) => classes.has(c),
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
    },
    querySelectorAll: () => [],
  };
  let caretPos = null;
  let focused = false;
  const textarea = {
    value: 'Hello world',
    selectionStart: 5,
    selectionEnd: 5,
    setSelectionRange(s) { caretPos = s; },
    focus() { focused = true; },
  };
  const ctx = {
    window: {},
    currentLanguage: 'zh',
    localStorage: {
      getItem: (k) => storage.has(k) ? storage.get(k) : null,
      setItem: (k, v) => storage.set(k, String(v)),
    },
    document: {
      getElementById: (id) => id === 'emoji-picker' ? picker : id === 'chat-input-textarea' ? textarea : null,
    },
  };
  vm.createContext(ctx);
  vm.runInContext(NAV_JS + '\n' + EMOJI_JS, ctx);

  ctx.window.toggleEmojiDropdown();
  assert.equal(classes.has('hidden'), false);
  assert.equal(ctx.window.iChatNav.hasOpenOverlay(), true);

  // Back/Escape via iChatNav closes picker and returns focus to textarea
  assert.equal(ctx.window.iChatNav.handleBack(), 'handled');
  assert.equal(classes.has('hidden'), true);
  assert.equal(focused, true);

  // Insert emoji at middle cursor position (between "Hello" and " world")
  ctx.window.insertEmoji('🔥');
  assert.equal(textarea.value, 'Hello🔥 world');
  assert.equal(caretPos, 5 + '🔥'.length);
  assert.deepEqual(Array.from(ctx.window.iChatEmojiPicker.readRecent()), ['🔥']);
});

test('history search suppresses redundant sender/conversation title in current private chat (#12)', () => {
  assert.match(HISTORY_SEARCH_JS, /const isCurrentPrivate = state\.scope === 'current' && convRef && convRef\.type !== 'group';/);
  assert.match(HISTORY_SEARCH_JS, /if \(!hideRedundantConv\) meta\.appendChild\(conv\);/);
});
