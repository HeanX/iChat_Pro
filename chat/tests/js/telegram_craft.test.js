'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const ROOT = path.resolve(__dirname, '../../..');
const NAV_JS = fs.readFileSync(path.join(ROOT, 'static/js/core/navigation.js'), 'utf8');
const SCROLL_BTN_JS = fs.readFileSync(path.join(ROOT, 'static/js/components/scroll-to-bottom.js'), 'utf8');
const CRAFT_CSS = fs.readFileSync(path.join(ROOT, 'static/css/telegram-craft.css'), 'utf8');
const CHAT_JS = fs.readFileSync(path.join(ROOT, 'static/js/chat.js'), 'utf8');
const CHAT_SYNC_JS = fs.readFileSync(path.join(ROOT, 'static/js/services/chat-sync.js'), 'utf8');
const BUBBLES_JS = fs.readFileSync(path.join(ROOT, 'static/js/components/chat-bubbles.js'), 'utf8');

test('core/navigation.js manages LIFO overlay stack and restores focus', () => {
  const ctx = { window: {} };
  vm.createContext(ctx);
  vm.runInContext(NAV_JS, ctx);
  const nav = ctx.window.iChatNav;

  const events = [];
  let focused = false;
  let openA = true;
  let openB = true;

  nav.registerOverlay({
    id: 'sheet-a',
    isOpen: () => openA,
    close: () => { openA = false; events.push('close-a'); },
    focusTarget: { focus: () => { focused = true; } },
  });
  nav.registerOverlay({
    id: 'sheet-b',
    isOpen: () => openB,
    close: () => { openB = false; events.push('close-b'); },
  });

  assert.equal(nav.hasOpenOverlay(), true);
  assert.equal(nav.handleBack(), 'handled');
  assert.deepEqual(events, ['close-b']);
  assert.equal(focused, false);

  assert.equal(nav.handleBack(), 'handled');
  assert.deepEqual(events, ['close-b', 'close-a']);
  assert.equal(focused, true);

  assert.equal(nav.handleBack(), 'unhandled');
  assert.equal(nav.hasOpenOverlay(), false);
});

test('scroll-to-bottom component toggles on history scroll and counts unread messages', () => {
  const btnClasses = new Set();
  const badgeClasses = new Set(['hidden']);
  const listeners = new Map();
  let scrolledTo = null;

  const timeline = {
    scrollHeight: 2400,
    clientHeight: 600,
    scrollTop: 1800, // at bottom
    addEventListener(type, fn) { listeners.set('timeline:' + type, fn); },
    scrollTo(opts) { scrolledTo = opts; this.scrollTop = opts.top; },
  };
  const btn = {
    attrs: {},
    classList: {
      toggle(name, force) { if (force) btnClasses.add(name); else btnClasses.delete(name); },
      remove(name) { btnClasses.delete(name); },
    },
    setAttribute(k, v) { this.attrs[k] = v; },
    addEventListener(type, fn) { listeners.set('btn:' + type, fn); },
  };
  const badge = {
    textContent: '',
    classList: {
      add(name) { badgeClasses.add(name); },
      remove(name) { badgeClasses.delete(name); },
    },
  };

  const ctx = {
    window: {},
    document: {
      readyState: 'complete',
      getElementById: (id) => id === 'message-history-container' ? timeline
        : id === 'chat-scroll-bottom-btn' ? btn
        : id === 'chat-scroll-bottom-badge' ? badge : null,
      addEventListener() {},
    },
  };
  vm.createContext(ctx);
  vm.runInContext(SCROLL_BTN_JS, ctx);
  const ctrl = ctx.window.iChatScrollToBottom;

  // At bottom -> hidden
  assert.equal(btnClasses.has('is-visible'), false);

  // User scrolls up 500px into history -> visible
  timeline.scrollTop = 1300;
  listeners.get('timeline:scroll')();
  assert.equal(btnClasses.has('is-visible'), true);

  // Incoming messages while reading history increment badge
  ctrl.notifyIncomingUnread();
  ctrl.notifyIncomingUnread();
  assert.equal(ctrl.getUnreadCount(), 2);
  assert.equal(badge.textContent, '2');
  assert.equal(badgeClasses.has('hidden'), false);

  // Clicking button scrolls smoothly to bottom and clears badge
  listeners.get('btn:click')({ preventDefault() {}, stopPropagation() {} });
  assert.deepEqual({ ...scrolledTo }, { top: 2400, behavior: 'smooth' });
  assert.equal(ctrl.getUnreadCount(), 0);
  assert.equal(badgeClasses.has('hidden'), true);
  assert.equal(btnClasses.has('is-visible'), false);
});

test('Telegram craft layer covers inline meta, avatars (#26), composer alignment (#18), E2EE pill (#17), and thin photos (#20)', () => {
  assert.ok(BUBBLES_JS.includes('message-meta-spacer'), 'bubbles include inline meta spacer');
  assert.match(CRAFT_CSS, /\.message-text-content::after[\s\S]*?width:\s*50px/);
  assert.ok(CHAT_SYNC_JS.includes('chat-header-e2ee-pill'), 'header renders clickable E2EE lock pill');
  assert.match(CRAFT_CSS, /\.main-menu-avatar-wrap\s+\.settings-template-avatar-fallback[\s\S]*?font-size:\s*16px/);
  assert.match(CRAFT_CSS, /\.profile-edit-avatar-icon[\s\S]*?inset:\s*auto 0 0 auto/);
  assert.match(CRAFT_CSS, /\.telegram-composer-field[\s\S]*?align-items:\s*flex-end/);
  assert.match(CRAFT_CSS, /#chat-input-security-banner[\s\S]*?display:\s*none/);
  assert.match(CRAFT_CSS, /\.file-image-bubble[\s\S]*?padding:\s*3px 3px 4px/);
});
