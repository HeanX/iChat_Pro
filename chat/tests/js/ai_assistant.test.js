'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const AI_JS = fs.readFileSync(
  path.join(__dirname, '../../../static/js/features/ai-assistant.js'),
  'utf8',
);

function createStorage() {
  const map = new Map();
  return {
    get length() { return map.size; },
    key(index) { return Array.from(map.keys())[index] ?? null; },
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(String(k), String(v)); },
    removeItem(k) { map.delete(k); },
    _raw: map,
  };
}

function createFakeElement(id) {
  const listeners = new Map();
  const classes = new Set();
  return {
    id,
    value: '',
    innerHTML: '',
    textContent: '',
    style: { height: '', removeProperty() {} },
    dataset: {},
    className: '',
    title: '',
    isConnected: true,
    classList: {
      add(...names) { names.forEach(n => classes.add(n)); },
      remove(...names) { names.forEach(n => classes.delete(n)); },
      contains(n) { return classes.has(n); },
      toggle(n, force) {
        const next = force === undefined ? !classes.has(n) : Boolean(force);
        if (next) classes.add(n); else classes.delete(n);
        return next;
      },
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type) || [];
      listeners.set(type, list.filter(item => item !== fn));
    },
    dispatch(type, ev) {
      for (const fn of (listeners.get(type) || []).slice()) fn(ev);
    },
    insertAdjacentHTML(_pos, html) { this.innerHTML += html; },
    appendChild() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    removeAttribute() {},
    focus() {},
    select() {},
  };
}

function loadAiModule({ userId = 101, fetchImpl = null } = {}) {
  const localStorage = createStorage();
  const secureKvCache = {};
  const elements = new Map([
    ['ai-input-textarea', createFakeElement('ai-input-textarea')],
    ['ai-history-container', createFakeElement('ai-history-container')],
    ['ai-assistant-window', createFakeElement('ai-assistant-window')],
    ['ai-search-overlay', createFakeElement('ai-search-overlay')],
    ['ai-search-input', createFakeElement('ai-search-input')],
    ['ai-search-results', createFakeElement('ai-search-results')],
    ['empty-state-window', createFakeElement('empty-state-window')],
    ['active-chat-window', createFakeElement('active-chat-window')],
    ['right-panel', createFakeElement('right-panel')],
  ]);
  elements.get('ai-search-overlay').classList.add('hidden');
  elements.get('right-panel').classList.add('collapsed');

  const fetchCalls = [];
  const defaultFetch = async (url, opts) => {
    fetchCalls.push({ url, opts });
    if (url.startsWith('/api/ai/config/')) {
      return { ok: true, json: async () => ({ has_api_key: false, endpoint: '' }) };
    }
    return {
      ok: true,
      headers: { get: () => 'application/json' },
      json: async () => ({ response: 'AI reply ok' }),
    };
  };

  const sandbox = {
    console,
    Date,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    JSON,
    URL,
    Error,
    Promise,
    Uint8Array,
    TextDecoder,
    AbortController,
    decodeURIComponent,
    encodeURIComponent,
    setTimeout,
    clearTimeout,
    localStorage,
    secureKvCache,
    secureKvWrite(key, val) {
      secureKvCache[key] = val;
      localStorage.setItem(key, JSON.stringify(val));
    },
    secureKvClear(key) {
      delete secureKvCache[key];
      localStorage.removeItem(key);
    },
    myUserId: userId,
    activeAiAssistantId: 'ai-assistant',
    activeSpecialChatId: null,
    activeChatId: null,
    currentAiMode: 'chat',
    currentLanguage: 'zh',
    detailsPanelRequestId: 0,
    aiMessages: [],
    apiFetch: async () => ({ mock_mode: false, active_model: 'qwen-plus' }),
    fetch: fetchImpl || defaultFetch,
    getCookie: () => 'csrf-token',
    escapeHtml: (s) => String(s || ''),
    formatClockTime: () => '12:00',
    renderChatList: () => {},
    saveActiveConversationDraftFromInput: () => {},
    closeChatSearch: () => {},
    showRightPanelMainView: () => {},
    syncMobileDockState: () => {},
    adjustTextareaHeight: () => {},
    renderMessageMarkdown: (s) => String(s || ''),
    getMarkdownPayload: () => null,
    sleep: async () => {},
    setDetailsText: () => {},
    setDetailsHidden: () => {},
    getSearchResultAvatarHtmlRich: () => '',
    renderAiSearchResultSnippet: (m) => m.text || '',
    renderSearchResultSnippet: (m) => m.text || '',
    formatSearchResultDate: () => '',
    _t4: (en, zh) => zh || en,
    document: {
      getElementById: (id) => elements.get(id) || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
    },
    window: {
      innerWidth: 1280,
      location: { hash: '' },
      t: (_k, fallback) => fallback || _k,
      showToast: () => {},
      toggleRightPanel: () => {},
    },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(AI_JS, sandbox);
  return { sandbox, localStorage, secureKvCache, elements, fetchCalls };
}

test('AI storage keys are strictly scoped per authenticated user and exclude unowned legacy keys', () => {
  const env = loadAiModule({ userId: 101 });
  const { sandbox, localStorage } = env;

  // Seed legacy unowned keys (from another/older user) and verify they are never read or deleted
  localStorage.setItem('ichat_ai_assistants', JSON.stringify([{ id: 'ai-assistant', title: 'Legacy Secret' }]));
  localStorage.setItem('ichat_ai_history', JSON.stringify([{ role: 'user', content: 'legacy prompt' }]));
  localStorage.setItem('ichat_ai_endpoint_history', JSON.stringify(['https://legacy.example/v1']));

  const sessionsA = sandbox.getAiAssistantSessions();
  assert.equal(sessionsA.length, 1);
  assert.equal(sessionsA[0].title, 'AI Assistant');
  assert.deepEqual(Array.from(sandbox.getAiHistory('ai-assistant')), []);
  assert.deepEqual(Array.from(sandbox.getAiEndpointHistory()), []);
  assert.deepEqual(Array.from(sandbox.getAiHistoryStorageKeys()), ['u:101:ichat_ai_history:ai-assistant']);

  // Write User A's private data
  sandbox.setAiHistory([{ role: 'user', content: 'User A secret', id: 'a1' }], 'ai-assistant');
  sandbox.rememberAiEndpoint('https://user-a.example/v1');

  // Switch to User B in the same browser storage
  sandbox.myUserId = 202;
  assert.deepEqual(Array.from(sandbox.getAiHistory('ai-assistant')), []);
  assert.deepEqual(Array.from(sandbox.getAiEndpointHistory()), []);
  assert.deepEqual(Array.from(sandbox.getAiHistoryStorageKeys()), ['u:202:ichat_ai_history:ai-assistant']);

  // Unauthenticated state fails closed
  sandbox.myUserId = null;
  assert.equal(sandbox.getAiAccountScopePrefix(), null);
  assert.deepEqual(Array.from(sandbox.getAiHistoryStorageKeys()), []);
  assert.deepEqual(Array.from(sandbox.getAiHistory('ai-assistant')), []);

  // Legacy keys were never destroyed
  assert.ok(localStorage.getItem('ichat_ai_history').includes('legacy prompt'));
});

test('forwardMessagesToAiAssistant preserves existing composer draft and returns real delivery outcome', async () => {
  const sentBodies = [];
  const env = loadAiModule({
    userId: 101,
    fetchImpl: async (url, opts) => {
      if (url.startsWith('/api/ai/config/')) {
        return { ok: true, json: async () => ({ has_api_key: false }) };
      }
      sentBodies.push(JSON.parse(opts.body));
      return {
        ok: true,
        headers: { get: () => 'application/json' },
        json: async () => ({ response: 'Summary ready' }),
      };
    },
  });
  const { sandbox, elements } = env;
  const textarea = elements.get('ai-input-textarea');
  textarea.value = 'User draft in progress';

  const ok = await sandbox.window.forwardMessagesToAiAssistant(
    [{ id: 'm1', text: 'Forwarded payload', sender_name: 'Alice' }],
    'ai-assistant-custom',
  );

  assert.equal(ok, true);
  assert.equal(textarea.value, 'User draft in progress', 'existing AI draft must not be overwritten');
  assert.equal(sentBodies.length, 1);
  assert.equal(sentBodies[0].message, 'Forwarded payload');
  assert.equal(sentBodies[0].model_config.assistant_id, 'ai-assistant-custom');

  // Verify failed request returns false (never fake true)
  const failingEnv = loadAiModule({
    userId: 101,
    fetchImpl: async (url) => {
      if (url.startsWith('/api/ai/config/')) {
        return { ok: true, json: async () => ({ has_api_key: false }) };
      }
      return {
        ok: false,
        headers: { get: () => 'application/json' },
        json: async () => ({ error: 'Upstream unavailable' }),
      };
    },
  });
  failingEnv.elements.get('ai-input-textarea').value = 'Keep me safe';
  const failed = await failingEnv.sandbox.window.forwardMessagesToAiAssistant(
    [{ id: 'm2', text: 'Should fail', sender_name: 'Bob' }],
    'ai-assistant',
  );
  assert.equal(failed, false);
  assert.equal(failingEnv.elements.get('ai-input-textarea').value, 'Keep me safe');
});

test('AI composer ignores Enter while IME composition is active', () => {
  const env = loadAiModule({ userId: 101 });
  const { sandbox, elements, fetchCalls } = env;
  const textarea = elements.get('ai-input-textarea');

  sandbox.openAiAssistant('ai-assistant');
  textarea.value = 'nihao';

  let prevented = false;
  textarea.dispatch('keydown', {
    key: 'Enter',
    shiftKey: false,
    isComposing: true,
    preventDefault() { prevented = true; },
  });
  assert.equal(prevented, false);
  assert.equal(fetchCalls.filter(c => c.url === '/api/ai/chat/').length, 0);

  // Also respect compositionstart / compositionend lifecycle
  textarea.dispatch('compositionstart', {});
  textarea.dispatch('keydown', {
    key: 'Enter',
    shiftKey: false,
    isComposing: false,
    preventDefault() { prevented = true; },
  });
  assert.equal(prevented, false);
  assert.equal(fetchCalls.filter(c => c.url === '/api/ai/chat/').length, 0);

  textarea.dispatch('compositionend', {});
  textarea.dispatch('keydown', {
    key: 'Enter',
    shiftKey: false,
    isComposing: false,
    preventDefault() { prevented = true; },
  });
  assert.equal(prevented, true);
  assert.equal(fetchCalls.filter(c => c.url === '/api/ai/chat/').length, 1);
});
