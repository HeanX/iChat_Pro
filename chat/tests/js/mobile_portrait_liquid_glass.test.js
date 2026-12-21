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
const CHAT_CSS = fs.readFileSync(path.join(ROOT, 'static/css/chat.css'), 'utf8');
const BASE_INIT_JS = fs.readFileSync(path.join(ROOT, 'static/js/base-init.js'), 'utf8');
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
    activeImageViewer: null,
    filePreviewCache: new Map(),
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

test('Android restores the wide selection on rotating to portrait and leaves normal history back intact', () => {
  for (const [selected, elementId, hash] of [
    ['activeChatId', 'active-chat-window', '#chat-open'],
    ['activeSpecialChatId', 'ai-assistant-window', '#ai-assistant-open'],
  ]) {
    const h = buildMobileStateHarness({ innerWidth: 840 });
    const listeners = {};
    h.context.window.iChatAndroid = {};
    h.context.window.addEventListener = (event, callback) => { listeners[event] = callback; };
    h.context.activeChatId = null;
    h.context.activeSpecialChatId = null;
    h.context[selected] = 1;
    h.elements[elementId].classList.remove('hidden');
    vm.runInNewContext(extractSlice(CHAT_JS, '// Window resize to restore desktop sidebar layout',
      '  setupMobileViewportHandler();'), h.context);

    h.context.window.innerWidth = 390;
    listeners.resize();
    assert.equal(h.context.window.location.hash, hash);
    assert.equal(h.layout.classList.contains('chat-window-active'), true);
    assert.equal(h.elements['sidebar-container'].classList.contains('hidden'), true);

    h.context.window.location.hash = '';
    listeners.hashchange({ type: 'hashchange' });
    listeners.resize();
    assert.equal(h.context.window.location.hash, '');
    assert.equal(h.layout.classList.contains('chat-window-active'), false);
    assert.equal(h.elements['sidebar-container'].classList.contains('hidden'), false);
  }
});

test('Android back dismisses the attachment send confirmation before navigating the chat', () => {
  const h = buildMobileStateHarness({ innerWidth: 390, hash: '#chat-open' });
  h.elements['active-chat-window'].classList.remove('hidden');
  h.context.handleMobileNavigation();
  let confirmationOpen = true;
  h.context.window.iChatFileTransfer = {
    dismissImageUpload() {
      const wasOpen = confirmationOpen;
      confirmationOpen = false;
      return wasOpen;
    },
  };
  assert.equal(h.context.handleMobileBack(), 'handled');
  assert.equal(confirmationOpen, false);
  assert.equal(h.context.window.location.hash, '#chat-open');
  assert.equal(h.context.handleMobileBack(), 'unhandled');
});

test('chat image previews bound cached blobs and release the thumbnail and viewer URLs', async () => {
  const cache = new Map(), requests = [], urls = new Map();
  let id = 0, late;
  const h = buildMobileStateHarness();
  const { context } = h;
  context.FILE_PREVIEW_CACHE_MAX_BYTES = 6;
  context.FILE_PREVIEW_CACHE_MAX_ENTRIES = 2;
  context.filePreviewCache = cache;
  context.URL = {
    createObjectURL(blob) { const url = 'blob:preview-' + ++id; urls.set(url, blob); return url; },
    revokeObjectURL(url) { urls.delete(url); },
  };
  context.console = console;
  context.findLoadedMessageById = () => null;
  const image = {
    listeners: {},
    addEventListener(name, callback) { this.listeners[name] = callback; },
    removeAttribute(name) { delete this[name]; },
  };
  context.document.createElement = () => image;
  const frame = {
    isConnected: true,
    classList: new FakeClassList(),
    closest: () => null,
    replaceChildren(...children) { this.children = children; },
  };
  const viewer = h.elements['image-preview-viewer'];
  viewer._queryMap['.image-preview-full'] = {
    removeAttribute(name) { delete this[name]; },
  };
  context.ensureImagePreviewViewer = () => viewer;
  context.updateImageViewerTransform = () => {};
  context.window.iChatFileTransfer = {
    fetchAndDecryptFile(fileId) {
      requests.push(fileId);
      if (fileId === 7) return new Promise(resolve => { late = resolve; });
      return Promise.resolve({ blob: new Blob([fileId === 3 ? '3333' : '12'], { type: 'image/png' }) });
    },
  };
  const BUBBLES_JS = fs.readFileSync(path.join(ROOT, 'static/js/components/chat-bubbles.js'), 'utf8');
  const preview = extractSlice(BUBBLES_JS, 'function loadFileImagePreview(', 'function ensureImagePreviewViewer(');
  const viewerActions = extractSlice(BUBBLES_JS, 'function openImagePreviewViewer(', '// P4 T19: inside the desktop shell');
  vm.runInNewContext(preview + viewerActions, context);

  const div = { querySelector: selector => selector === '.file-image-frame' ? frame : null };
  context.applyImagePreviewToBubble(div, 1, 'single');
  await new Promise(setImmediate);
  assert.equal(urls.size, 1);
  image.listeners.load();
  assert.equal(urls.size, 0, 'the decoded thumbnail does not retain its object URL');
  await context.loadFileImagePreview('2', 2, 'single');
  await context.loadFileImagePreview('3', 3, 'single');
  assert.deepEqual([...cache.keys()], ['2', '3']);
  await frame.onclick({ preventDefault() {}, stopPropagation() {} });
  assert.deepEqual(requests, [1, 2, 3, 1], 'opening an evicted thumbnail reloads its original');
  assert.equal(urls.size, 1);
  context.closeImagePreviewViewer();
  assert.equal(urls.size, 0);
  assert.equal(viewer._queryMap['.image-preview-full'].src, undefined);

  const pending = context.loadFileImagePreview('7', 7, 'single');
  context.backToSidebar();
  late({ blob: new Blob(['late'], { type: 'image/png' }) });
  await pending;
  assert.equal(cache.size, 0, 'a response arriving after navigation cannot refill the cache');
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
  const AI_ASSISTANT_JS = fs.readFileSync(
    path.join(__dirname, '../../../static/js/features/ai-assistant.js'),
    'utf8'
  );
  assert.ok(
    AI_ASSISTANT_JS.includes("window.location.hash !== '#ai-assistant-open'"),
    'openAiAssistant compares hash with leading #'
  );
  assert.ok(
    LIQUID_GLASS_JS.includes("insideClip.style.display = 'none'") &&
      LIQUID_GLASS_JS.includes("cell.classList.toggle('is-resting-active', idx === activeIdx)"),
    'resting Dock clears clip-path/transform GPU layers so CJK labels stay razor-sharp'
  );
});

test('Liquid Glass optics engine supports RGB chromatic dispersion, dark/light cache isolation, and HiDPI rim maps', () => {
  const canvasDims = [];
  const fakeDoc = {
    readyState: 'complete',
    getElementById: () => null,
    addEventListener: () => {},
    createElement: (tag) => {
      if (tag === 'canvas') {
        const canvas = {
          width: 0,
          height: 0,
          getContext: () => ({
            createImageData: (w, h) => {
              canvasDims.push([w, h]);
              return { data: new Uint8ClampedArray(w * h * 4) };
            },
            putImageData: () => {},
          }),
          toDataURL: () => 'data:image/png;base64,iVBORw0KGgo=',
        };
        return canvas;
      }
      return {};
    },
  };
  const sandbox = {
    window: { devicePixelRatio: 2 },
    document: fakeDoc,
    Float32Array,
    Map,
    Math,
  };
  vm.runInNewContext(LIQUID_GLASS_JS, sandbox, { filename: 'liquid-glass.js:optics' });

  const noDisp = sandbox.window.iChatLiquidGlass.generateLiquidGlassMaps({
    width: 120,
    height: 44,
    radius: 22,
    bevel: 12,
    refraction: 24,
    dispersion: 0,
    dark: false,
    dpr: 2,
  });
  assert.equal(noDisp.redMapUrl, undefined);
  assert.equal(noDisp.blueMapUrl, undefined);
  assert.equal(noDisp.rimWidth, 240);
  assert.equal(noDisp.rimHeight, 88);
  assert.deepEqual(canvasDims, [[120, 44], [240, 88]]);

  const withDispLight = sandbox.window.iChatLiquidGlass.generateLiquidGlassMaps({
    width: 120,
    height: 44,
    radius: 22,
    bevel: 12,
    refraction: -12,
    dispersion: 6.0,
    dark: false,
    dpr: 2,
  });
  assert.ok(withDispLight.redMapUrl && withDispLight.redMapUrl.startsWith('data:image/png;base64,'));
  assert.ok(withDispLight.blueMapUrl && withDispLight.blueMapUrl.startsWith('data:image/png;base64,'));

  const withDispDark = sandbox.window.iChatLiquidGlass.generateLiquidGlassMaps({
    width: 120,
    height: 44,
    radius: 22,
    bevel: 12,
    refraction: -12,
    dispersion: 6.0,
    dark: true,
    dpr: 2,
  });
  assert.notStrictEqual(withDispLight, withDispDark, 'light and dark rim maps are cached separately');
  assert.equal(withDispDark.dark, true);
});

test('Portrait Dock fixes layering, rounded mask, layout measurement, pill geometry, and hidden pointer capture', () => {
  assert.ok(
    LIQUID_GLASS_JS.includes('barEl.appendChild(rimImg)') &&
      !LIQUID_GLASS_JS.includes('surfaceEl.appendChild(rimImg)'),
    'rimImg is mounted on barEl above platterEl instead of trapped inside surfaceEl'
  );
  assert.ok(
    LIQUID_GLASS_JS.includes('url(#lg-dock-outside-mask)') &&
      !LIQUID_GLASS_JS.includes('polygon(evenodd,'),
    'outsideLayer uses rounded SVG mask instead of rectangular evenodd polygon'
  );
  const measureSlice = extractSlice(LIQUID_GLASS_JS, 'function measure()', 'function computePosAndOverdrag');
  assert.ok(
    (measureSlice.includes('clientWidth') || measureSlice.includes('offsetWidth')) &&
      !measureSlice.includes('getBoundingClientRect'),
    'measure() reads layout dimensions unaffected by barEl scale transform'
  );
  const applySlice = extractSlice(LIQUID_GLASS_JS, 'function applyFrame()', 'function tick');
  assert.ok(
    !applySlice.includes('scale(scaleX'),
    'applyFrame() does not apply non-uniform scale(scaleX, scaleY) to platterEl or lensEl'
  );
  assert.ok(
    CHAT_CSS.includes('.mobile-liquid-dock-nav.mobile-dock-hidden .mobile-dock-bar') &&
      CHAT_CSS.includes('.chat-layout.chat-window-active .mobile-liquid-dock-nav .mobile-dock-bar'),
    'hidden Dock explicitly disables pointer-events on child .mobile-dock-bar'
  );
});

test('Portrait Chats, Contacts, Groups, Settings, Subpages, and Chat Window follow neutral Telegram iOS 26 + Liquid Glass design', () => {
  const portraitCss = CHAT_CSS.slice(CHAT_CSS.indexOf('@media (max-width: 767px)'));
  assert.ok(
    portraitCss.includes('--lg-chat-list-bg:') &&
      portraitCss.includes('--lg-grouped-bg:') &&
      portraitCss.includes('--lg-chrome-bg:') &&
      portraitCss.includes('--lg-topbar-fade-grouped:') &&
      !portraitCss.includes('--lg-canvas-bg:'),
    'portrait CSS uses neutral Telegram iOS 26 tokens and removes pastel aurora canvas'
  );
  assert.ok(
    portraitCss.includes('#sidebar-chat-header::before') &&
      portraitCss.includes('mask-image: linear-gradient('),
    'portrait headers apply progressive-blur mask-image fade'
  );
  assert.ok(
    portraitCss.includes('#sidebar-view-contacts .mobile-search-wrap > span') &&
      portraitCss.includes('padding-left: 0 !important;'),
    'search icon span resets Tailwind padding so icon never overlaps placeholder text'
  );
  assert.ok(
    portraitCss.includes('.telegram-general') &&
      portraitCss.includes('.notification-settings-view') &&
      portraitCss.includes('.telegram-privacy') &&
      portraitCss.includes('.telegram-data-storage') &&
      portraitCss.includes('.telegram-folders'),
    'settings subpages are unified under portrait iOS 26 grouped cards'
  );
  assert.ok(
    portraitCss.includes('#chat-header-normal') &&
      portraitCss.includes('.chat-footer') &&
      portraitCss.includes('#ai-input-wrapper') &&
      portraitCss.includes('position: absolute !important;'),
    'chat window and AI assistant use floating Liquid Glass header and composer overlays'
  );
  assert.ok(
    portraitCss.includes('#main-menu-dropdown.main-menu-dropdown') &&
      portraitCss.includes('#settings-home-more-dropdown') &&
      portraitCss.includes('#contacts-fab-menu') &&
      portraitCss.includes('#search-results-dropdown') &&
      portraitCss.includes('backdrop-filter: none !important;'),
    'high-opacity dropdown menus stay opaque without backdrop-filter blur (Redline 5)'
  );
  assert.ok(
    portraitCss.includes('.contacts-section-block[data-contacts-add-section="1"]') &&
      portraitCss.includes('z-index: 8;'),
    'add-contact section raises z-index so search dropdown stays above contacts card'
  );
});

test('Portrait Light & Dark surface palette and wallpaper tile match Landscape Telegram theme', () => {
  const portraitCss = CHAT_CSS.slice(CHAT_CSS.indexOf('@media (max-width: 767px)'));
  assert.ok(
    portraitCss.includes('--lg-chat-list-bg: #ffffff;') &&
      portraitCss.includes('--lg-grouped-bg: #f1f3f5;') &&
      portraitCss.includes('--lg-ink-primary: #0f172a;'),
    'portrait Light mode matches landscape #ffffff / #f1f3f5 / #0f172a palette'
  );
  assert.ok(
    portraitCss.includes('--lg-chat-list-bg: #17212b;') &&
      portraitCss.includes('--lg-grouped-bg: #121b23;') &&
      portraitCss.includes('--lg-card-bg: #17212b;') &&
      portraitCss.includes('background: #17212b !important;') &&
      portraitCss.includes('background-color: var(--chat-layout-bg, #0f1218) !important;'),
    'portrait Dark mode matches landscape #17212b / #121b23 / #0f1218 Telegram slate-navy palette'
  );
  const mobileChatContainer = extractSlice(CHAT_CSS, '  #chat-window-container {', '  /* Slide views based on container active state');
  assert.ok(
    mobileChatContainer.includes('background-size: 120px 120px;') &&
      portraitCss.includes('background-size: 120px 120px !important;'),
    'portrait chat window doodle tile size matches landscape 120px 120px'
  );
  assert.ok(
    CHAT_HTML.includes("const storedTheme = localStorage.getItem('ichat-theme');"),
    'chat.html early boot wallpaper script prioritizes ichat-theme matching base-init.js'
  );
});

test('syncChatWallpaperWithTheme updates --chat-layout-bg and .chat-layout background on theme switch', () => {
  const styleProps = new Map();
  const rootAttrs = new Map();
  const layoutEl = { style: { backgroundColor: '' } };
  const listeners = new Map();
  const storage = new Map([
    ['ichat-theme', 'dark'],
    ['ichat_general', JSON.stringify({ theme: 'light', wallpaper: 'default' })],
  ]);

  const fakeRoot = {
    setAttribute: (k, v) => rootAttrs.set(k, v),
    getAttribute: (k) => rootAttrs.get(k) || '',
    style: {
      setProperty: (k, v) => styleProps.set(k, v),
      removeProperty: (k) => styleProps.delete(k),
    },
  };

  const sandbox = {
    window: {
      addEventListener: (ev, cb) => listeners.set(ev, cb),
    },
    document: {
      documentElement: fakeRoot,
      body: { classList: new FakeClassList() },
      querySelector: (sel) => (sel === '.chat-layout' ? layoutEl : null),
      addEventListener: () => {},
    },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, v),
    },
    setTimeout,
  };
  sandbox.window.window = sandbox.window;

  vm.runInNewContext(BASE_INIT_JS, sandbox, { filename: 'base-init.js' });
  assert.equal(typeof sandbox.window.syncChatWallpaperWithTheme, 'function');
  assert.equal(styleProps.get('--chat-layout-bg'), '#0f1218');
  assert.equal(layoutEl.style.backgroundColor, '#0f1218');

  // Switch to light mode via event listener
  rootAttrs.set('data-theme', 'light');
  listeners.get('themeChanged')({ detail: { theme: 'light' } });
  assert.equal(styleProps.get('--chat-layout-bg'), '#deecf9');
  assert.equal(layoutEl.style.backgroundColor, '#deecf9');

  // Green wallpaper toggles cleanly between dark (#1b2a1c) and light (#d4e6c9)
  rootAttrs.set('data-wallpaper', 'green');
  sandbox.window.syncChatWallpaperWithTheme('dark');
  assert.equal(styleProps.get('--chat-layout-bg'), '#1b2a1c');
  assert.equal(layoutEl.style.backgroundColor, '#1b2a1c');

  sandbox.window.syncChatWallpaperWithTheme('light');
  assert.equal(styleProps.get('--chat-layout-bg'), '#d4e6c9');
  assert.equal(layoutEl.style.backgroundColor, '#d4e6c9');
});
