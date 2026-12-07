'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '../../..');
const CHAT_JS = fs.readFileSync(path.join(ROOT, 'static/js/chat.js'), 'utf8');
const LIQUID_GLASS_JS = fs.readFileSync(path.join(ROOT, 'static/js/liquid-glass.js'), 'utf8');
const MAIN_ACTIVITY_JAVA = fs.readFileSync(
  path.join(ROOT, 'mobile/android/app/src/main/java/com/ichat/pro/MainActivity.java'),
  'utf8'
);
const SIDEBAR_HTML = fs.readFileSync(path.join(ROOT, 'templates/components/sidebar.html'), 'utf8');
const CHAT_HTML = fs.readFileSync(path.join(ROOT, 'templates/pages/chat.html'), 'utf8');
const CONV_ACTIONS_JS = fs.readFileSync(path.join(ROOT, 'static/js/chat-conversation-actions.js'), 'utf8');

function extractSlice(source, startAnchor, endAnchor) {
  const start = source.indexOf(startAnchor);
  assert.ok(start >= 0, `missing start anchor: ${startAnchor}`);
  const end = source.indexOf(endAnchor, start);
  assert.ok(end > start, `missing end anchor: ${endAnchor}`);
  return source.slice(start, end);
}

class FakeClassList {
  constructor(initial = []) {
    this._set = new Set(initial);
  }
  add(...names) { names.forEach((n) => this._set.add(n)); }
  remove(...names) { names.forEach((n) => this._set.delete(n)); }
  contains(name) { return this._set.has(name); }
  toggle(name, force) {
    if (force === true) { this._set.add(name); return true; }
    if (force === false) { this._set.delete(name); return false; }
    if (this._set.has(name)) { this._set.delete(name); return false; }
    this._set.add(name);
    return true;
  }
}

class FakeElement {
  constructor(id, classes = [], extra = {}) {
    this.id = id;
    this.classList = new FakeClassList(classes);
    this.dataset = extra.dataset || {};
    this.attrs = {};
    this.open = Boolean(extra.open);
    this.offsetWidth = extra.offsetWidth || 0;
    this.closed = false;
    this.clicked = false;
    this.hidden = Boolean(extra.hidden);
    this._queryMap = extra.queryMap || {};
  }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k]; }
  close() { this.open = false; this.closed = true; }
  click() { this.clicked = true; }
  querySelector(sel) { return this._queryMap[sel] || null; }
}

function buildMobileStateHarness(overrides = {}) {
  const elements = {
    'sidebar-container': new FakeElement('sidebar-container', []),
    'chat-window-container': new FakeElement('chat-window-container', ['hidden']),
    'active-chat-window': new FakeElement('active-chat-window', ['hidden']),
    'ai-assistant-window': new FakeElement('ai-assistant-window', ['hidden']),
    'mobile-liquid-dock-nav': new FakeElement('mobile-liquid-dock-nav', []),
    'key-vault-dialog': new FakeElement('key-vault-dialog', [], { open: false, dataset: { mandatory: 'false' } }),
    'image-preview-viewer': new FakeElement('image-preview-viewer', ['hidden']),
    'context-menu': new FakeElement('context-menu', []),
    'settings-home-more-dropdown': new FakeElement('settings-home-more-dropdown', ['hidden']),
    'main-menu-dropdown': new FakeElement('main-menu-dropdown', ['hidden']),
    'ai-search-overlay': new FakeElement('ai-search-overlay', ['hidden']),
    'drawer-btn': new FakeElement('drawer-btn', []),
    'right-panel': new FakeElement('right-panel', ['collapsed'], { offsetWidth: 0 }),
    ...(overrides.elements || {}),
  };
  const layout = new FakeElement('chat-layout', overrides.layoutClasses || ['chat-layout']);
  const body = new FakeElement('body', overrides.bodyClasses || []);
  const navigated = [];
  let dockUnread = 0;
  let dockActive = 'chat';
  let ctxVisible = Boolean(overrides.ctxVisible);
  let ctxHiddenCalled = false;
  const replacedUrls = [];

  const context = {
    window: {
      innerWidth: overrides.innerWidth ?? 390,
      innerHeight: overrides.innerHeight ?? 844,
      location: {
        pathname: overrides.pathname || '/',
        search: overrides.search || '',
        hash: overrides.hash || '',
      },
      history: {
        replaceState: (_state, _title, url) => {
          replacedUrls.push(url);
          const hashIdx = String(url).indexOf('#');
          context.window.location.hash = hashIdx >= 0 ? String(url).slice(hashIdx) : '';
        },
      },
      ContextMenu: {
        isVisible: () => ctxVisible,
        hide: () => { ctxVisible = false; ctxHiddenCalled = true; },
      },
      iChatMobileDock: {
        setUnreadCount: (n) => { dockUnread = n; },
        setActiveView: (v) => { dockActive = v; },
        refreshGeometry: () => {},
      },
      toggleRightPanel: () => {
        elements['right-panel'].classList.add('collapsed');
        elements['right-panel'].offsetWidth = 0;
      },
    },
    document: {
      body,
      documentElement: { style: { setProperty() {}, removeProperty() {} } },
      getElementById: (id) => elements[id] || null,
      querySelector: (sel) => {
        if (sel === '.chat-layout') return layout;
        if (sel === '.context-menu.context-menu-visible') {
          return elements['context-menu'].classList.contains('context-menu-visible')
            ? elements['context-menu']
            : null;
        }
        return null;
      },
      querySelectorAll: () => [],
      addEventListener: () => {},
    },
    conversations: overrides.conversations || [],
    lastSidebarView: overrides.lastSidebarView || 'chat',
    isSelectingMessages: Boolean(overrides.isSelectingMessages),
    navigateSidebar: (view) => {
      navigated.push(view);
      context.lastSidebarView = view;
    },
    exitSelectMode: () => { context.isSelectingMessages = false; },
    closeImagePreviewViewer: () => { elements['image-preview-viewer'].classList.add('hidden'); },
    closeChatSearch: () => {},
    closeAiSearch: () => { elements['ai-search-overlay'].classList.add('hidden'); },
    closeFingerprintModal: () => {},
    toggleDrawer: () => {},
    scrollToBottom: () => {},
    scrollAiToBottom: () => {},
    setTimeout,
  };
  context.window.window = context.window;

  const mobileSlice = extractSlice(
    CHAT_JS,
    '// 6. Mobile Layout Back Button Handler & Unified Portrait State Machine',
    '// Helper to derive initials and background color for user avatars based on name'
  );
  vm.runInNewContext(mobileSlice, context, { filename: 'chat.js:mobile-state' });

  return {
    context,
    elements,
    layout,
    body,
    navigated,
    getDockUnread: () => dockUnread,
    getDockActive: () => dockActive,
    wasCtxHidden: () => ctxHiddenCalled,
    replacedUrls,
  };
}

test('P0-1: backToSidebar and handleMobileNavigation synchronize .chat-window-active cleanly', () => {
  const h = buildMobileStateHarness({
    innerWidth: 390,
    hash: '#chat-open',
    layoutClasses: ['chat-layout', 'chat-window-active'],
  });
  h.elements['active-chat-window'].classList.remove('hidden');
  h.elements['chat-window-container'].classList.remove('hidden');
  h.elements['sidebar-container'].classList.add('hidden');

  h.context.handleMobileNavigation();
  assert.equal(h.layout.classList.contains('chat-window-active'), true);
  assert.equal(h.elements['mobile-liquid-dock-nav'].classList.contains('mobile-dock-hidden'), true);

  h.context.backToSidebar();
  assert.equal(h.layout.classList.contains('chat-window-active'), false);
  assert.equal(h.elements['chat-window-container'].classList.contains('hidden'), true);
  assert.equal(h.elements['sidebar-container'].classList.contains('hidden'), false);
  assert.equal(h.context.window.location.hash, '');
  assert.equal(h.elements['mobile-liquid-dock-nav'].classList.contains('mobile-dock-hidden'), false);
});

test('P0-1: handleMobileNavigation preserves server-rendered standalone panels on resize', () => {
  const h = buildMobileStateHarness({
    innerWidth: 390,
    hash: '',
    layoutClasses: ['chat-layout', 'chat-window-active'],
    elements: {
      'active-chat-window': null,
      'ai-assistant-window': null,
      'chat-window-container': new FakeElement('chat-window-container', []),
      'sidebar-container': new FakeElement('sidebar-container', ['hidden']),
    },
  });
  h.context.handleMobileNavigation();
  assert.equal(h.layout.classList.contains('chat-window-active'), true, 'standalone panel stays active on resize');
  assert.equal(h.elements['chat-window-container'].classList.contains('hidden'), false);
  assert.equal(h.elements['sidebar-container'].classList.contains('hidden'), true);
});

test('P0-2: handleMobileBack follows key-vault-ui.js close button visibility instead of static data-mandatory', () => {
  // Locked/mandatory state: close button is hidden -> absorbed, never calls raw vault.close()
  const hiddenCloseBtn = new FakeElement('vault-close', [], { hidden: true });
  const locked = buildMobileStateHarness({
    elements: {
      'key-vault-dialog': new FakeElement('key-vault-dialog', [], {
        open: true,
        dataset: { mandatory: 'false' },
        queryMap: { '[data-vault-action="close"]': hiddenCloseBtn },
      }),
    },
  });
  assert.equal(locked.context.handleMobileBack(), 'handled');
  assert.equal(hiddenCloseBtn.clicked, false, 'hidden close button must not be clicked');
  assert.equal(locked.elements['key-vault-dialog'].closed, false, 'raw vault.close() must never bypass lock');

  // Unlocked manage modal even when static data-mandatory="true": close button is visible -> clicks close cleanly
  const visibleCloseBtn = new FakeElement('vault-close', [], { hidden: false });
  const unlockedManage = buildMobileStateHarness({
    elements: {
      'key-vault-dialog': new FakeElement('key-vault-dialog', [], {
        open: true,
        dataset: { mandatory: 'true' },
        queryMap: { '[data-vault-action="close"]': visibleCloseBtn },
      }),
    },
  });
  assert.equal(unlockedManage.context.handleMobileBack(), 'handled');
  assert.equal(visibleCloseBtn.clicked, true, 'visible close button is triggered on unlocked manage modal');
});

test('P0-2: handleMobileBack closes #ai-search-overlay and routes settings-birthday back to settings-profile', () => {
  const h = buildMobileStateHarness({ lastSidebarView: 'settings-birthday' });
  h.elements['ai-search-overlay'].classList.remove('hidden');

  assert.equal(h.context.handleMobileBack(), 'handled');
  assert.equal(h.elements['ai-search-overlay'].classList.contains('hidden'), true);

  assert.equal(h.context.handleMobileBack(), 'handled');
  assert.deepEqual(h.navigated, ['settings-profile']);
});

test('P0-2: handleMobileBack dismisses context menu, settings-home-more-dropdown, subviews, and Dock tabs in priority order', () => {
  const h = buildMobileStateHarness({
    ctxVisible: true,
    lastSidebarView: 'privacy-security',
  });
  h.elements['settings-home-more-dropdown'].classList.remove('hidden');

  // 1. Context menu first
  assert.equal(h.context.handleMobileBack(), 'handled');
  assert.equal(h.wasCtxHidden(), true);

  // 2. Dropdown next
  assert.equal(h.context.handleMobileBack(), 'handled');
  assert.equal(h.elements['settings-home-more-dropdown'].classList.contains('hidden'), true);

  // 3. Settings subview -> settings-home
  assert.equal(h.context.handleMobileBack(), 'handled');
  assert.deepEqual(h.navigated, ['settings-home']);

  // 4. Non-chat Dock tab (settings-home) -> chat
  assert.equal(h.context.handleMobileBack(), 'handled');
  assert.deepEqual(h.navigated, ['settings-home', 'chat']);

  // 5. Chat root with no overlays -> unhandled (let OS exit/minimize)
  assert.equal(h.context.handleMobileBack(), 'unhandled');
});

test('P0-1: backToSidebar replaces hash without pushing history and prevents ghost reopen', () => {
  const h = buildMobileStateHarness({
    innerWidth: 390,
    hash: '#chat-open',
    layoutClasses: ['chat-layout', 'chat-window-active'],
  });
  h.elements['active-chat-window'].classList.remove('hidden');
  h.elements['chat-window-container'].classList.remove('hidden');
  h.elements['sidebar-container'].classList.add('hidden');

  h.context.backToSidebar();
  assert.deepEqual(h.replacedUrls, ['/'], 'backToSidebar clears #chat-open via history.replaceState');
  assert.equal(h.elements['active-chat-window'].classList.contains('hidden'), true, 'detail view hidden after back');

  // Even if an older #chat-open hash fires hashchange, closed chat cannot ghost-reopen
  h.context.window.location.hash = '#chat-open';
  h.context.handleMobileNavigation();
  assert.equal(h.layout.classList.contains('chat-window-active'), false, 'closed chat does not ghost-reopen');
  assert.equal(h.elements['chat-window-container'].classList.contains('hidden'), true);
});

test('P0-2: handleMobileBack returns unhandled on standalone server panels so WebView goBack runs', () => {
  const h = buildMobileStateHarness({
    innerWidth: 390,
    hash: '',
    layoutClasses: ['chat-layout', 'chat-window-active'],
    elements: {
      'active-chat-window': null,
      'ai-assistant-window': null,
      'chat-window-container': new FakeElement('chat-window-container', []),
      'sidebar-container': new FakeElement('sidebar-container', ['hidden']),
    },
  });
  assert.equal(h.context.handleMobileBack(), 'unhandled');
  assert.equal(h.layout.classList.contains('chat-window-active'), true, 'standalone panel is not collapsed by backToSidebar');
  assert.equal(h.elements['chat-window-container'].classList.contains('hidden'), false);
});

test('P0-2: handleMobileBack delegates #chat-open hash pop to WebView history cleanly', () => {
  const h = buildMobileStateHarness({
    hash: '#chat-open',
    layoutClasses: ['chat-layout', 'chat-window-active'],
  });
  h.elements['chat-window-container'].classList.remove('hidden');
  assert.equal(h.context.handleMobileBack(), 'unhandled');

  // Without hash, fallback calls backToSidebar() directly
  h.context.window.location.hash = '';
  assert.equal(h.context.handleMobileBack(), 'handled');
  assert.equal(h.layout.classList.contains('chat-window-active'), false);
});

test('Dock unread count aggregates non-archived conversations only', () => {
  const h = buildMobileStateHarness({
    conversations: [
      { id: 1, unread: 3, archived_at: null },
      { id: 2, unread: 10, archived_at: null },
      { id: 3, unread: 99, archived_at: '2026-12-01T00:00:00Z' },
    ],
  });
  h.context.syncMobileDockUnread();
  assert.equal(h.getDockUnread(), 13);
});

test('Liquid Glass optics engine generates valid displacement scale and caches repeated geometries', () => {
  let canvasCreates = 0;
  const fakeDoc = {
    readyState: 'complete',
    getElementById: () => null,
    addEventListener: () => {},
    createElement: (tag) => {
      if (tag === 'canvas') {
        canvasCreates++;
        return {
          width: 0,
          height: 0,
          getContext: () => ({
            createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
            putImageData: () => {},
          }),
          toDataURL: () => 'data:image/png;base64,iVBORw0KGgo=',
        };
      }
      return {};
    },
  };
  const sandbox = {
    window: {},
    document: fakeDoc,
    Float32Array,
    Map,
    Math,
  };
  vm.runInNewContext(LIQUID_GLASS_JS, sandbox, { filename: 'liquid-glass.js' });
  assert.equal(typeof sandbox.window.iChatLiquidGlass.generateLiquidGlassMaps, 'function');

  const first = sandbox.window.iChatLiquidGlass.generateLiquidGlassMaps({
    width: 120,
    height: 44,
    radius: 22,
    bevel: 12,
    refraction: 24,
  });
  assert.ok(first.scale > 2, 'scale encodes non-trivial SDF bevel displacement');
  assert.ok(first.mapUrl.startsWith('data:image/png;base64,'));
  assert.ok(first.rimUrl.startsWith('data:image/png;base64,'));

  const countAfterFirst = canvasCreates;
  const second = sandbox.window.iChatLiquidGlass.generateLiquidGlassMaps({
    width: 120,
    height: 44,
    radius: 22,
    bevel: 12,
    refraction: 24,
  });
  assert.strictEqual(first, second, 'identical geometry hits optics cache');
  assert.equal(canvasCreates, countAfterFirst, 'cache hit avoids re-encoding canvas');
});

test('Android WebView hard contracts and SVG/hash invariants remain intact', () => {
  assert.ok(
    SIDEBAR_HTML.includes('id="main-menu-dropdown"') && SIDEBAR_HTML.includes('main-menu-item-custom'),
    'QR_LOGIN_MENU_JS target selector remains intact in sidebar.html'
  );
  assert.ok(
    CHAT_HTML.includes('id="mobile-liquid-dock-nav"') && CHAT_HTML.includes("static 'js/liquid-glass.js'"),
    'mobile floating Liquid Dock mount and script are present in chat.html'
  );
  assert.ok(
    MAIN_ACTIVITY_JAVA.includes('window.handleMobileBack') &&
      MAIN_ACTIVITY_JAVA.includes('key-vault-dialog') &&
      MAIN_ACTIVITY_JAVA.includes('!vClose.hidden') &&
      MAIN_ACTIVITY_JAVA.includes('isStandalone') &&
      MAIN_ACTIVITY_JAVA.includes('VmkKeystoreBridge.register'),
    'MainActivity.java delegates back handling, guards hidden vault close button & standalone panels, and retains VmkKeystoreBridge'
  );
  assert.ok(
    CONV_ACTIONS_JS.includes('window.syncMobileDockUnread'),
    'chat-conversation-actions.js syncs Dock unread badge after markRead/markUnread'
  );
  assert.ok(
    LIQUID_GLASS_JS.includes("'color-interpolation-filters': 'sRGB'") &&
      !LIQUID_GLASS_JS.includes('colorInterpolationFilters'),
    'SVG filter uses valid kebab-case color-interpolation-filters attribute'
  );
  assert.ok(
    LIQUID_GLASS_JS.includes("barEl.addEventListener('pointercancel', cancelPointer)"),
    'pointercancel cancels drag without triggering navigation'
  );
  assert.ok(
    CHAT_JS.includes("window.location.hash !== '#ai-assistant-open'"),
    'openAiAssistant compares hash with leading #'
  );
  assert.ok(
    LIQUID_GLASS_JS.includes("insideClip.style.display = 'none'") &&
      LIQUID_GLASS_JS.includes("cell.classList.toggle('is-resting-active', idx === activeIdx)"),
    'resting Dock clears clip-path/transform GPU layers so CJK labels stay razor-sharp'
  );
});
