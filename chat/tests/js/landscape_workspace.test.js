const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const CHAT_JS_PATH = path.resolve(__dirname, '../../../static/js/chat.js');
const CHAT_JS_SOURCE = fs.readFileSync(CHAT_JS_PATH, 'utf8');

function extractSlice(source, startAnchor, endAnchor) {
  const start = source.indexOf(startAnchor);
  assert.ok(start >= 0, `missing start anchor: ${startAnchor}`);
  const end = source.indexOf(endAnchor, start);
  assert.ok(end > start, `missing end anchor: ${endAnchor}`);
  return source.slice(start, end);
}

const RESIZER_SOURCE = extractSlice(
  CHAT_JS_SOURCE,
  'function setupSidebarResizer() {',
  'function closeFingerprintModal() {'
);

const OVERLAY_AND_MODAL_SOURCE = extractSlice(
  CHAT_JS_SOURCE,
  '// 5. Collapse overlay right panel on outside click in narrow/medium landscape (768px–1279px)',
  '// Close main dropdown when scrolling sidebar list'
);

class FakeClassList {
  constructor(initial = []) {
    this._set = new Set(initial);
  }
  add(...names) { names.forEach(n => this._set.add(n)); }
  remove(...names) { names.forEach(n => this._set.delete(n)); }
  contains(name) { return this._set.has(name); }
  toggle(name) {
    if (this._set.has(name)) { this._set.delete(name); return false; }
    this._set.add(name); return true;
  }
}

class FakeElement {
  constructor(id, classes = [], attrs = {}) {
    this.id = id;
    this.classList = new FakeClassList(classes);
    this.attrs = attrs;
    this.children = [];
    this.parentElement = null;
    this.listeners = new Map();
    this._width = 340;
  }
  appendChild(child) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  contains(node) {
    if (!node) return false;
    if (node === this) return true;
    return this.children.some(c => (typeof c.contains === 'function' ? c.contains(node) : c === node));
  }
  matches(selector) {
    return selector.split(',').some((part) => {
      const s = part.trim();
      if (s.startsWith('#')) return this.id === s.slice(1);
      const attrMatch = s.match(/^\[data-ichat-onclick\*='([^']+)'\]$/);
      if (attrMatch) return String(this.attrs['data-ichat-onclick'] || '').includes(attrMatch[1]);
      return false;
    });
  }
  closest(selector) {
    let cur = this;
    while (cur) {
      if (typeof cur.matches === 'function' && cur.matches(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  dispatch(type, event) {
    for (const fn of this.listeners.get(type) || []) fn(event);
  }
  getBoundingClientRect() {
    return { width: this._width };
  }
  setPointerCapture() {}
  hasPointerCapture() { return false; }
  releasePointerCapture() {}
}

function createResizerHarness({ width = 1440, includeHandle = true, rightCollapsed = true, storage = null } = {}) {
  const sidebar = new FakeElement('sidebar-container');
  const handle = includeHandle ? new FakeElement('sidebar-resize-handle') : null;
  const rightPanel = new FakeElement('right-panel', rightCollapsed ? ['collapsed'] : []);
  const elements = new Map([
    ['sidebar-container', sidebar],
    ['right-panel', rightPanel],
  ]);
  if (handle) elements.set('sidebar-resize-handle', handle);

  const cssVars = new Map();
  const winListeners = new Map();
  const backingStore = new Map();
  const localStorageObj = storage || {
    getItem(k) { return backingStore.has(k) ? backingStore.get(k) : null; },
    setItem(k, v) { backingStore.set(k, String(v)); },
  };

  const sandbox = {
    Element: FakeElement,
    localStorage: localStorageObj,
    requestAnimationFrame(cb) { cb(); return 1; },
    cancelAnimationFrame() {},
    document: {
      getElementById(id) { return elements.get(id) || null; },
      documentElement: {
        style: {
          setProperty(name, value) { cssVars.set(name, value); },
          getPropertyValue(name) { return cssVars.get(name) || ''; },
        },
      },
      body: { classList: new FakeClassList() },
    },
    window: {
      innerWidth: width,
      addEventListener(type, fn) {
        if (!winListeners.has(type)) winListeners.set(type, []);
        winListeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        const list = winListeners.get(type) || [];
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(`${RESIZER_SOURCE}\nsetupSidebarResizer();`, sandbox);
  return {
    sandbox,
    sidebar,
    handle,
    rightPanel,
    cssVars,
    backingStore,
    resizeTo(nextWidth) {
      sandbox.window.innerWidth = nextWidth;
      for (const fn of winListeners.get('resize') || []) fn();
    },
    fireWin(type, ev) {
      for (const fn of winListeners.get(type) || []) fn(ev);
    },
  };
}

test('setupSidebarResizer initializes width sync and resize listener even without #sidebar-resize-handle', () => {
  const h = createResizerHarness({ width: 1440, includeHandle: false });
  assert.equal(typeof h.sandbox.window.syncLandscapeSidebarWidth, 'function');
  assert.equal(h.cssVars.get('--sidebar-user-width'), '390px');
  assert.equal(h.cssVars.get('--sidebar-width'), '390px');

  h.resizeTo(900);
  assert.equal(h.cssVars.get('--sidebar-user-width'), '306px');

  h.resizeTo(1680);
  assert.equal(h.cssVars.get('--sidebar-user-width'), '400px');
});

test('setupSidebarResizer clamps across all 4 tiers without overwriting saved preference on resize', () => {
  const h = createResizerHarness({ width: 1700, includeHandle: true });
  h.backingStore.set('ichat-sidebar-width', '430');
  h.sandbox.window.syncLandscapeSidebarWidth();
  assert.equal(h.cssVars.get('--sidebar-user-width'), '430px');

  // Shrink to Tier 1 (900px): clamps live width to floor(900*0.34)=306 without clobbering saved 430
  h.resizeTo(900);
  assert.equal(h.cssVars.get('--sidebar-user-width'), '306px');
  assert.equal(h.backingStore.get('ichat-sidebar-width'), '430');

  // Tier 2 (1100px): clamps to floor(1100*0.33)=363
  h.resizeTo(1100);
  assert.equal(h.cssVars.get('--sidebar-user-width'), '363px');
  assert.equal(h.backingStore.get('ichat-sidebar-width'), '430');

  // Tier 3 (1280px) with right panel docked: reserves 356 + 460 => max 420
  h.rightPanel.classList.remove('collapsed');
  h.resizeTo(1280);
  assert.equal(h.cssVars.get('--sidebar-user-width'), '420px');

  // Restore to Tier 4 (1700px): restores user preference 430
  h.resizeTo(1700);
  assert.equal(h.cssVars.get('--sidebar-user-width'), '430px');
});

test('setupSidebarResizer handles pointer drag and saves clamped preference', () => {
  const h = createResizerHarness({ width: 1680, includeHandle: true });
  h.sidebar._width = 400;
  h.handle.dispatch('pointerdown', { clientX: 400, pointerId: 1, preventDefault() {} });
  h.fireWin('pointermove', { clientX: 560 }); // attempts 560px -> clamped to 440px
  h.fireWin('pointerup', { pointerId: 1 });
  assert.equal(h.cssVars.get('--sidebar-user-width'), '440px');
  assert.equal(h.backingStore.get('ichat-sidebar-width'), '440');
});

test('setupSidebarResizer survives malformed or throwing localStorage across narrow extremes', () => {
  const throwingStorage = {
    getItem() { throw new Error('SecurityError'); },
    setItem() { throw new Error('QuotaExceededError'); },
  };
  const h = createResizerHarness({ width: 768, includeHandle: false, storage: throwingStorage });
  assert.equal(h.cssVars.get('--sidebar-user-width'), '264px');

  for (const badValue of ['', 'abc', 'NaN', 'Infinity', '-50', '100']) {
    const h2 = createResizerHarness({ width: 1260, includeHandle: false });
    h2.backingStore.set('ichat-sidebar-width', badValue);
    h2.sandbox.window.syncLandscapeSidebarWidth();
    assert.equal(h2.cssVars.get('--sidebar-user-width'), '368px', `bad storage value ${JSON.stringify(badValue)}`);
  }
});

test('overlay right panel outside click respects composedPath, Text nodes, Escape, and privacy-blocked-modal backdrop', () => {
  const rightPanel = new FakeElement('right-panel', []);
  const detachedOption = new FakeElement('ai-endpoint-opt');
  const headerInfoBtn = new FakeElement('chat-header-info-btn');
  const textNode = { parentElement: headerInfoBtn };
  const outsideNode = new FakeElement('message-history-container');
  const privacyBlockedModal = new FakeElement('privacy-blocked-modal', ['flex']);
  const privacyCard = new FakeElement('privacy-blocked-card');
  privacyBlockedModal.appendChild(privacyCard);

  const elements = new Map([
    ['right-panel', rightPanel],
    ['chat-header-info-btn', headerInfoBtn],
    ['privacy-blocked-modal', privacyBlockedModal],
  ]);

  const docListeners = new Map();
  let blockedCloseCount = 0;
  const noop = () => {};

  const wrappedScript = `
    document.addEventListener("click", (e) => {
      ${OVERLAY_AND_MODAL_SOURCE}
  `;
  const sandbox = {
    Element: FakeElement,
    closeReportModal: noop,
    closeDeleteConfirmModal: noop,
    closeLogoutConfirmModal: noop,
    closeQRCodeModal: noop,
    closeFingerprintModal: noop,
    closeBirthdayModal: noop,
    closeClearAllModal: noop,
    closeVisibilityPicker: noop,
    closeAutoDeletePicker: noop,
    closeBlockedUsersList: () => { blockedCloseCount += 1; },
    closePrivacyConfirmModal: noop,
    closeContactsFab: noop,
    closeMainMenuMoreSubmenu: noop,
    window: { innerWidth: 1100 },
    document: {
      getElementById(id) { return elements.get(id) || null; },
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, []);
        docListeners.get(type).push(fn);
      },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(wrappedScript, sandbox);

  const fireDoc = (type, ev) => {
    for (const fn of docListeners.get(type) || []) fn(ev);
  };

  // 1. Detached child inside rightPanel (AI endpoint option after innerHTML re-render) stays open via composedPath
  fireDoc('click', { target: detachedOption, composedPath: () => [detachedOption, rightPanel] });
  assert.equal(rightPanel.classList.contains('collapsed'), false);

  // 2. Non-Element Text node inside #chat-header-info-btn stays open via parentElement / composedPath
  fireDoc('click', { target: textNode, composedPath: () => [textNode, headerInfoBtn] });
  assert.equal(rightPanel.classList.contains('collapsed'), false);

  // 2b. Detached SVG inside AI header trigger (after lucide.createIcons() replaces <svg>) stays open via composedPath
  const aiTriggerBtn = new FakeElement('ai-info-btn', [], { 'data-ichat-onclick': 'toggleAiRightPanel()' });
  const detachedLucideSvg = new FakeElement('detached-svg'); // parentElement === null (detached by lucide)
  fireDoc('click', { target: detachedLucideSvg, composedPath: () => [detachedLucideSvg, aiTriggerBtn] });
  assert.equal(rightPanel.classList.contains('collapsed'), false);

  // 2c. Fallback without composedPath still honors Text node inside #chat-header-info-btn
  fireDoc('click', { target: textNode });
  assert.equal(rightPanel.classList.contains('collapsed'), false);

  // 3. Click outside in 768..1279 collapses overlay rightPanel
  fireDoc('click', { target: outsideNode, composedPath: () => [outsideNode] });
  assert.equal(rightPanel.classList.contains('collapsed'), true);

  // 4. Re-open and press Escape in 768..1279 collapses overlay rightPanel
  rightPanel.classList.remove('collapsed');
  fireDoc('keydown', { key: 'Escape' });
  assert.equal(rightPanel.classList.contains('collapsed'), true);

  // 5. At >= 1280px (docked 3-column), outside click does NOT collapse rightPanel
  sandbox.window.innerWidth = 1440;
  rightPanel.classList.remove('collapsed');
  fireDoc('click', { target: outsideNode, composedPath: () => [outsideNode] });
  assert.equal(rightPanel.classList.contains('collapsed'), false);

  // 6. #privacy-blocked-modal backdrop click closes it, inner card click does not
  // (Escape in step 4 already triggered closeBlockedUsersList once)
  assert.equal(blockedCloseCount, 1);
  privacyBlockedModal.dispatch('click', { target: privacyCard });
  assert.equal(blockedCloseCount, 1);
  privacyBlockedModal.dispatch('click', { target: privacyBlockedModal });
  assert.equal(blockedCloseCount, 2);
});

test('search sidebar private_chats matches single conversations and empty scopes keep #search-results-card visible', () => {
  const CONTACTS_ACCOUNTS_SOURCE = fs.readFileSync(
    path.join(__dirname, '..', '..', '..', 'static', 'js', 'features', 'contacts-accounts.js'),
    'utf8'
  );
  const searchSlice = extractSlice(
    CONTACTS_ACCOUNTS_SOURCE,
    'function renderSearchResults(',
    'function showSearchPlaceholder('
  );

  function makeNode(id, initialClasses = []) {
    const cls = new Set(initialClasses);
    const children = [];
    const node = {
      id,
      value: 'all',
      textContent: '',
      _innerHTML: '',
      get innerHTML() { return this._innerHTML; },
      set innerHTML(v) { this._innerHTML = v; if (v === '') children.length = 0; },
      children,
      appendChild(child) { children.push(child); return child; },
      querySelector(sel) {
        if (sel === 'p') return children.find((c) => c.tagName === 'P') || null;
        return null;
      },
      classList: {
        add(c) { cls.add(c); },
        remove(c) { cls.delete(c); },
        contains(c) { return cls.has(c); },
        toggle(c, force) {
          if (force === undefined) {
            if (cls.has(c)) cls.delete(c); else cls.add(c);
          } else if (force) cls.add(c);
          else cls.delete(c);
        },
      },
    };
    return node;
  }

  const emptyP = { tagName: 'P', textContent: '' };
  const emptyState = makeNode('search-empty-state');
  emptyState.appendChild(emptyP);
  const resultsCard = makeNode('search-results-card', ['hidden']);
  const headerLabel = makeNode('search-results-header-label');
  const resultsContent = makeNode('search-results-content', ['hidden']);
  const loading = makeNode('search-loading', ['hidden']);
  const scopeSelect = makeNode('search-scope-select');
  scopeSelect.value = 'all';

  const elements = new Map([
    ['search-empty-state', emptyState],
    ['search-results-card', resultsCard],
    ['search-results-header-label', headerLabel],
    ['search-results-content', resultsContent],
    ['search-loading', loading],
    ['search-scope-select', scopeSelect],
  ]);

  const sandbox = {
    currentSearchTab: 'chats',
    conversations: [
      { id: 1, type: 'single', name: 'Carol', peer_username: 'carol', last_message_preview: 'hi' },
      { id: 2, type: 'group', name: 'Dev Team', last_message_preview: 'ship it' },
      { id: 3, type: 'single', name: 'AI Assistant', is_ai_assistant: true },
    ],
    _t4: (en) => en,
    escapeHtml: (s) => String(s || ''),
    navigateSidebar: () => {},
    selectChat: () => {},
    document: {
      getElementById(id) { return elements.get(id) || null; },
      createElement(tag) { return makeNode(tag); },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(extractSlice(CHAT_JS_SOURCE, 'function peerAvatarAttr(', 'function bindConversationAvatar(') +
    '\n' + searchSlice, sandbox);

  // 1. Default 'all' scope shows both single & group (excluding AI assistant)
  sandbox.showSearchEmpty();
  assert.equal(resultsCard.classList.contains('hidden'), false);
  assert.equal(resultsContent.classList.contains('hidden'), false);
  assert.equal(emptyState.classList.contains('hidden'), true);
  assert.equal(resultsContent.children.filter((c) => c.className === 'search-result-item').length, 2);

  // 2. 'private_chats' scope matches backend type 'single'
  scopeSelect.value = 'private_chats';
  sandbox.showSearchEmpty();
  const privateItems = resultsContent.children.filter((c) => c.className === 'search-result-item');
  assert.equal(privateItems.length, 1);
  assert.match(privateItems[0].innerHTML, /Carol/);
  assert.equal(resultsCard.classList.contains('hidden'), false);

  // 3. Switching to an empty scope ('channels') keeps #search-results-card visible so scope selector is never deadlocked
  scopeSelect.value = 'channels';
  sandbox.showSearchEmpty();
  assert.equal(resultsCard.classList.contains('hidden'), false);
  assert.equal(resultsContent.classList.contains('hidden'), true);
  assert.equal(emptyState.classList.contains('hidden'), false);
  assert.equal(emptyP.textContent, 'No chats in this filter');

  // 4. Switching back to 'all' recovers recent chats immediately
  scopeSelect.value = 'all';
  sandbox.showSearchEmpty();
  assert.equal(resultsContent.classList.contains('hidden'), false);
  assert.equal(resultsContent.children.filter((c) => c.className === 'search-result-item').length, 2);

  // 5. Empty search results on 'chats' tab keep #search-results-card visible; non-chats tabs hide it
  sandbox.renderSearchResults({ results: { contacts: [], groups: [], conversations: [] } }, 'nonexistent');
  assert.equal(resultsCard.classList.contains('hidden'), false);
  assert.equal(resultsContent.classList.contains('hidden'), true);
  assert.equal(emptyState.classList.contains('hidden'), false);

  sandbox.currentSearchTab = 'channels';
  sandbox.renderSearchResults({ results: { contacts: [], groups: [], conversations: [] } }, 'nonexistent');
  assert.equal(resultsCard.classList.contains('hidden'), true);
});
