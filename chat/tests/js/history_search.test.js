// history-search.js — E2EE historical text search regression tests.
// The module is evaluated in a fresh VM context per test with a hand-built
// fixture where `window === state` (same pattern as detail_metadata.test.js).
// chat.js globals (apiFetch, selectChat, fetchMessages, E2EE modules, ...) are
// stubbed; the real history-search.js engine runs unmodified.
//
// Privacy invariants verified here:
//   * only paged history endpoints are called, with page parameters only —
//     the search term never appears in any URL (no server-side searching);
//   * decrypted plaintext never leaves the client;
//   * stale runs are cancelled (token + AbortController);
//   * recalled / undecryptable / missing-key messages are handled without
//     blocking or duplicating results.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const root = path.resolve(__dirname, '../../..');
const source = fs.readFileSync(path.join(root, 'static/js/history-search.js'), 'utf8');

const V3 = 'HPKE-Auth-P256-MEK-v3';
const LEGACY = 'AES-256-GCM';

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

function cryptoError(code) {
  return Object.assign(new Error(code), { code });
}

function fakeDecrypt(payload) {
  if (payload.ciphertext === 'BROKEN') throw cryptoError('damaged_ciphertext');
  if (payload.ciphertext === 'NOKEY') throw cryptoError('local_key_missing');
  return payload.ciphertext;
}

/**
 * History pages: { '<convId>': { 1: {messages, has_next}, ... } }
 * `opts.failPrefixes`: URL prefixes that reject (network / permission errors).
 */
function makeApiFetch(pagesByConv, opts = {}) {
  const calls = [];
  const apiFetch = async (url, options = {}) => {
    calls.push({ url, signal: options.signal || null });
    if ((opts.failPrefixes || []).some((p) => url.startsWith(p))) {
      throw Object.assign(new Error('network down'), { status: 500 });
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (opts.hangUrls && opts.hangUrls.some((p) => url.startsWith(p))) {
      // Pending until aborted — simulates a slow request.
      return new Promise((resolve, reject) => {
        const onAbort = () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        };
        if (options.signal) {
          if (options.signal.aborted) return onAbort();
          options.signal.addEventListener('abort', onAbort);
        }
      });
    }
    for (const [convId, pages] of Object.entries(pagesByConv)) {
      const prefix = '/api/conversations/' + convId + '/messages/';
      const groupPrefix = '/api/groups/' + convId + '/messages/';
      if (url.startsWith(prefix) || url.startsWith(groupPrefix)) {
        const page = Number((url.match(/page=(\d+)/) || [])[1] || 1);
        const entry = pages[page] || { messages: [], has_next: false };
        return { messages: entry.messages, page, has_next: Boolean(entry.has_next) };
      }
    }
    throw new Error('unexpected apiFetch url: ' + url);
  };
  return { apiFetch, calls };
}

function makeCryptoStubs() {
  const calls = { private: [], group: [], v3: [] };
  return {
    calls,
    modules: {
      iChatAuthenticatedE2EE: {
        v3Algorithm: V3,
        algorithm: 'HPKE-Auth-P256-HKDF-SHA256-AES256GCM',
        async lookupDevices(userIds) {
          const map = new Map();
          for (const id of userIds) map.set(id, { user_id: id, device_id: 'dev-' + id });
          return map;
        },
        async decryptV3Message(payload, lookupMeta) {
          calls.v3.push({ payload, lookupMeta });
          if (payload.body_ciphertext === 'BROKEN') throw cryptoError('device_vmk_locked');
          if (payload.body_ciphertext === 'NOKEY') throw cryptoError('local_key_missing');
          return payload.body_ciphertext;
        },
      },
      iChatPrivateE2EE: {
        async decryptPrivateMessage(payload) {
          calls.private.push(payload);
          return fakeDecrypt(payload);
        },
      },
      iChatGroupE2EE: {
        async decryptGroupMessage(payload) {
          calls.group.push(payload);
          return fakeDecrypt(payload);
        },
      },
    },
  };
}

function createContext(overrides = {}) {
  const crypto = makeCryptoStubs();
  const state = {
    // window === state (chat.js-style global soup)
    currentLanguage: 'en',
    myUserId: 1,
    activeChatId: null,
    messages: [],
    conversations: [],
    conversationsById: {},
    // Host globals the VM context does not inherit.
    AbortController,
    AbortSignal, Map,
    // Keep the DOM wiring inert: history-search.js defers to DOMContentLoaded.
    document: {
      readyState: 'loading',
      addEventListener() {},
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: () => {
        throw new Error('unexpected DOM element creation in engine test');
      },
      body: null,
      head: { appendChild() {} },
    },
    console: { log() {}, warn() {}, error() {} },
    ...crypto.modules,
    ...overrides,
  };
  state.window = state;
  vm.createContext(state);
  vm.runInContext(source, state, { filename: 'static/js/history-search.js' });
  state.__cryptoCalls = crypto.calls;
  return state;
}

function privateEnvelope(id, ciphertext, extra = {}) {
  return {
    id,
    message_id: id,
    conversation_id: 7,
    sender_id: 2,
    receiver_id: 1,
    message_type: 'text',
    algorithm: LEGACY,
    ciphertext,
    nonce: 'AA==',
    auth_tag: 'BB==',
    sender_key_version: 1,
    receiver_key_version: 1,
    status: 'sent',
    created_at: '2026-01-02T10:00:00Z',
    ...extra,
  };
}

function groupEnvelope(id, ciphertext, extra = {}) {
  return {
    id,
    message_id: id,
    group_id: 9,
    sender_id: 3,
    receiver_id: 1,
    message_type: 'text',
    algorithm: LEGACY,
    ciphertext,
    nonce: 'AA==',
    auth_tag: 'BB==',
    sender_key_version: 1,
    receiver_key_version: 1,
    membership_version: 4,
    sender_name: 'carol',
    status: 'sent',
    created_at: '2026-01-03T10:00:00Z',
    ...extra,
  };
}

const CONV_PRIVATE = { id: 7, type: 'single', name: 'alice' };
const CONV_GROUP = { id: 9, type: 'group', name: 'Dev Team' };

function urlsOf(calls) {
  return calls.map((c) => c.url);
}

// Objects produced inside the VM realm carry a foreign Object.prototype, so
// structural comparisons go through a JSON round-trip.
function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function assertNoLeakage(calls, query) {
  for (const call of calls) {
    assert.match(
      call.url,
      /^\/api\/(conversations|groups)\/\d+\/messages\/\?page=\d+&per_page=30$/,
      'only existing paged history endpoints may be called: ' + call.url
    );
    assert.ok(!call.url.includes(query), 'search term must never reach the server');
  }
}

// ---------------------------------------------------------------------------
// Engine tests
// ---------------------------------------------------------------------------

test('current conversation: memory seed + paged history, deduped, no leakage', async () => {
  const page1 = {
    messages: [
      privateEnvelope(301, 'secret meeting at noon'), // same id as the loaded row
      privateEnvelope(302, 'NOKEY'),                  // missing local key
      privateEnvelope(303, 'secret plans', { status: 'recalled', recalled_at: '2026-01-02T11:00:00Z' }),
      privateEnvelope(304, 'another SECRET note'),
      privateEnvelope(305, 'BROKEN'),                 // damaged ciphertext
    ],
    has_next: false,
  };
  const api = makeApiFetch({ 7: { 1: page1 } });
  const state = createContext({
    conversations: [CONV_PRIVATE],
    conversationsById: { 7: CONV_PRIVATE },
    activeChatId: 7,
    messages: [
      { id: 301, text: 'secret meeting at noon', sender: 2, sender_name: 'alice', created_at: '2026-01-02T10:00:00Z' },
      { id: 300, text: 'secret already deleted', sender: 2, created_at: '2026-01-02T09:00:00Z' },
    ],
    apiFetch: api.apiFetch,
  });

  const snapshots = [];
  const summary = await state.HistorySearch.search({
    query: 'secret',
    scope: 'current',
    onProgress: (p) => snapshots.push(p),
  });

  assert.equal(summary.cancelled, false, 'run must complete');
  assert.deepEqual(plain(summary.results.map((r) => r.messageId)), [304, 301], 'dedup keeps one entry per message; newest first');

  assert.equal(summary.stats.matches, 2);
  assert.equal(summary.stats.undecryptable, 2, 'NOKEY + BROKEN are counted as decrypt failures');
  assert.equal(summary.stats.decryptErrorCodes.local_key_missing, 1);
  assert.equal(summary.stats.decryptErrorCodes.damaged_ciphertext, 1);
  assert.equal(summary.stats.recalled, 1, 'recalled content is skipped, never searchable');
  assert.equal(summary.stats.partial, true);
  assert.equal(summary.stats.messagesScanned, 5, 'only server-visible rows are searched');
  assert.equal(summary.stats.conversationsFailed, 0);

  const result301 = summary.results.find((r) => r.messageId === 301);
  assert.equal(result301.conversationId, 7);
  assert.equal(result301.conversationType, 'single');
  assert.equal(result301.isSelf, false);

  assertNoLeakage(api.calls, 'secret');
  assert.equal(api.calls.length, 1, 'one page fetch for a single-page conversation');

  assert.ok(snapshots.length >= 2, 'progress is streamed');
  assert.equal(snapshots[0].done, false);
  assert.equal(snapshots[snapshots.length - 1].done, true);
  const intermediateMatch = snapshots.find((p) => !p.done && p.matches === 2);
  assert.ok(intermediateMatch, 'matches surface before completion');
});

test('empty query makes no network requests', async () => {
  const api = makeApiFetch({ 7: { 1: { messages: [], has_next: false } } });
  const state = createContext({
    conversations: [CONV_PRIVATE],
    conversationsById: { 7: CONV_PRIVATE },
    activeChatId: 7,
    apiFetch: api.apiFetch,
  });
  const summary = await state.HistorySearch.search({ query: '   ', scope: 'all' });
  assert.equal(summary.results.length, 0);
  assert.equal(api.calls.length, 0, 'no fetch without a query');
});

test('dispatcher routing: private, group (group_id injected), v3 (original payload + lookupMeta)', async () => {
  const pages = {
    7: {
      1: { messages: [privateEnvelope(401, 'needle one'), privateEnvelope(402, 'BROKEN')], has_next: false },
    },
    9: {
      1: {
        messages: [
          groupEnvelope(501, 'needle two'),
          {
            ...groupEnvelope(502, undefined),
            algorithm: V3,
            conversation_type: 'group',
            body_ciphertext: 'needle three v3',
            body_nonce: 'AA==',
            body_auth_tag: 'BB==',
            body_commitment_hex: 'ab',
            body_signature: 'sig',
            key_wraps: [{ target_kind: 'device', target_device_id: 'dev-3' }],
            sender_device_id: 'dev-3',
          },
        ],
        has_next: false,
      },
    },
  };
  const api = makeApiFetch(pages);
  const state = createContext({
    conversations: [CONV_PRIVATE, CONV_GROUP],
    conversationsById: { 7: CONV_PRIVATE, 9: CONV_GROUP },
    activeChatId: null,
    apiFetch: api.apiFetch,
  });

  const summary = await state.HistorySearch.search({ query: 'needle', scope: 'all' });
  assert.equal(summary.results.length, 3, 'matches found in both chats');

  const privateCall = state.__cryptoCalls.private.find((p) => p.id === 401);
  assert.ok(privateCall, 'private decryptor used for the single chat');
  assert.equal(privateCall.conversation_id, 7, 'conversation_id injected for private path');

  const groupCall = state.__cryptoCalls.group.find((p) => p.id === 501);
  assert.ok(groupCall, 'group decryptor used for the group chat');
  assert.equal(groupCall.group_id, 9, 'group_id injected for group path');
  assert.equal(groupCall.membership_version, 4, 'group envelope fields preserved');

  const v3 = state.__cryptoCalls.v3.find((c) => c.payload.id === 502);
  assert.ok(v3, 'v3 envelope routed to decryptV3Message');
  assert.equal(v3.lookupMeta && v3.lookupMeta.user_id, 3, 'prefetched device directory entry passed');
  assert.ok(v3.payload.key_wraps.length === 1, 'v3 payload passed with key wraps intact');

  const summaryConv502 = summary.results.find((r) => r.messageId === 502);
  assert.equal(summaryConv502.text, 'needle three v3');
});

test('global scope: failing conversation is recorded, others still searched', async () => {
  const api = makeApiFetch(
    { 9: { 1: { messages: [groupEnvelope(601, 'surviving match')], has_next: false } } },
    { failPrefixes: ['/api/conversations/7/'] }
  );
  const state = createContext({
    conversations: [CONV_PRIVATE, CONV_GROUP],
    conversationsById: { 7: CONV_PRIVATE, 9: CONV_GROUP },
    activeChatId: null,
    apiFetch: api.apiFetch,
  });

  const summary = await state.HistorySearch.search({ query: 'surviving', scope: 'all' });
  assert.equal(summary.cancelled, false);
  assert.deepEqual(plain(summary.results.map((r) => r.messageId)), [601], 'group chat results survive');
  assert.equal(summary.stats.conversationsTotal, 2);
  assert.equal(summary.stats.conversationsFailed, 1, 'failed chat reported, not fatal');
  assert.equal(summary.stats.failedConversations[0].id, 7);
  assert.equal(summary.stats.partial, true);
  assertNoLeakage(api.calls, 'surviving');
});

test('multi-page conversations are paged until has_next is false', async () => {
  const api = makeApiFetch({
    7: {
      1: { messages: [privateEnvelope(701, 'old secret A')], has_next: true },
      2: { messages: [privateEnvelope(702, 'old secret B')], has_next: false },
    },
  });
  const state = createContext({
    conversations: [CONV_PRIVATE],
    conversationsById: { 7: CONV_PRIVATE },
    activeChatId: 7,
    apiFetch: api.apiFetch,
  });
  const summary = await state.HistorySearch.search({ query: 'secret', scope: 'current' });
  assert.equal(summary.results.length, 2);
  assert.equal(summary.stats.pagesFetched, 2);
  assert.deepEqual(urlsOf(api.calls), [
    '/api/conversations/7/messages/?page=1&per_page=30',
    '/api/conversations/7/messages/?page=2&per_page=30',
  ]);
  assertNoLeakage(api.calls, 'secret');
});

test('stale runs: a newer search aborts the previous in-flight fetch and resolves it as cancelled', async () => {
  const slowApi = makeApiFetch({}, { hangUrls: ['/api/conversations/7/'] });
  const fastApi = makeApiFetch({ 9: { 1: { messages: [groupEnvelope(801, 'fresh match')], has_next: false } } });
  const apiFetch = async (url, options) => {
    if (!slowApi.calls.length && url.startsWith('/api/conversations/7/')) return slowApi.apiFetch(url, options);
    return fastApi.apiFetch(url, options);
  };
  const state = createContext({
    conversations: [CONV_PRIVATE, CONV_GROUP],
    conversationsById: { 7: CONV_PRIVATE, 9: CONV_GROUP },
    activeChatId: 7,
    apiFetch,
  });

  const firstPromise = state.HistorySearch.search({ query: 'stale query', scope: 'current' });
  const secondPromise = state.HistorySearch.search({ query: 'fresh match', scope: 'all' });
  const [first, second] = await Promise.all([firstPromise, secondPromise]);

  assert.equal(first.cancelled, true, 'superseded run resolves as cancelled');
  assert.equal(first.results.length, 0);
  assert.equal(second.cancelled, false);
  assert.deepEqual(plain(second.results.map((r) => r.messageId)), [801]);

  const slowCalls = slowApi.calls;
  assert.ok(slowCalls.length >= 1);
  assert.equal(slowCalls[0].signal.aborted, true, 'in-flight fetch of the stale run is aborted');
  assert.equal(state.HistorySearch.isRunning(), false);
});

test('cancel() stops the run and aborts in-flight requests', async () => {
  const api = makeApiFetch({}, { hangUrls: ['/api/conversations/7/'] });
  const state = createContext({
    conversations: [CONV_PRIVATE],
    conversationsById: { 7: CONV_PRIVATE },
    activeChatId: 7,
    apiFetch: api.apiFetch,
  });
  const updates = [];
  const promise = state.HistorySearch.search({
    query: 'anything', scope: 'current', onProgress: p => updates.push(p),
  });
  state.HistorySearch.cancel();
  updates.length = 0;
  const summary = await promise;
  assert.equal(updates.some(p => !p.cancelled), false);
  assert.equal(summary.cancelled, true);
  assert.equal(api.calls[0].signal.aborted, true);
});

test('window.decryptConversationPayload takes precedence when chat.js is present', async () => {
  const api = makeApiFetch({ 7: { 1: { messages: [privateEnvelope(901, 'via dispatcher')], has_next: false } } });
  const dispatched = [];
  const state = createContext({
    conversations: [CONV_PRIVATE],
    conversationsById: { 7: CONV_PRIVATE },
    activeChatId: 7,
    apiFetch: api.apiFetch,
    decryptConversationPayload: async (payload, conv) => {
      dispatched.push({ id: payload.id, conv });
      return 'via dispatcher ' + payload.ciphertext;
    },
  });
  const summary = await state.HistorySearch.search({ query: 'dispatcher', scope: 'current' });
  assert.deepEqual(plain(dispatched), [{ id: 901, conv: { id: 7, type: 'single', name: 'alice' } }]);
  assert.equal(summary.results[0].text, 'via dispatcher via dispatcher');
  assert.equal(state.__cryptoCalls.private.length, 0, 'fallback dispatcher not used');
});

test('v3 conversation_type mismatch and malformed envelopes count as invalid_metadata', async () => {
  const api = makeApiFetch({
    7: {
      1: {
        messages: [
          { ...privateEnvelope(1001, undefined), algorithm: V3, conversation_type: 'group', body_ciphertext: 'x' },
          { id: 1002, message_type: 'text', sender_id: 2, created_at: '2026-01-02T10:00:00Z' },
        ],
        has_next: false,
      },
    },
  });
  const state = createContext({
    conversations: [CONV_PRIVATE],
    conversationsById: { 7: CONV_PRIVATE },
    activeChatId: 7,
    apiFetch: api.apiFetch,
  });
  const summary = await state.HistorySearch.search({ query: 'x', scope: 'current' });
  assert.equal(summary.stats.undecryptable, 2);
  assert.equal(summary.stats.decryptErrorCodes.invalid_metadata, 2);
  assert.equal(summary.results.length, 0);
});

test('dedup across conversations and overlapping pages', async () => {
  const api = makeApiFetch({
    7: {
      1: { messages: [privateEnvelope(1101, 'shared secret')], has_next: true },
      2: { messages: [privateEnvelope(1101, 'shared secret'), privateEnvelope(1102, 'other')], has_next: false },
    },
  });
  const state = createContext({
    conversations: [CONV_PRIVATE],
    conversationsById: { 7: CONV_PRIVATE },
    activeChatId: 7,
    apiFetch: api.apiFetch,
  });
  const summary = await state.HistorySearch.search({ query: 'secret', scope: 'current' });
  assert.equal(summary.results.length, 1, 'duplicate id across pages is not double-counted');
  assert.equal(summary.stats.messagesScanned, 2, '1101 counted once, 1102 once');
});

// ---------------------------------------------------------------------------
// Pure helper tests
// ---------------------------------------------------------------------------

test('pure helpers: matching, snippets, sorting, result keys', () => {
  const H = createContext().HistorySearch._internals;
  assert.equal(H.resultKey(7, 301), '7:301');
  assert.notEqual(H.resultKey(7, 301), H.resultKey(70, 1));

  assert.equal(H.matchText('Hello World', 'world'), true);
  assert.equal(H.matchText('Hello', 'hello!'), false);
  assert.equal(H.matchText('', 'x'), false);

  const snippet = H.buildSnippet('The quick brown fox jumps over the lazy dog near the secret river', 'secret', 10);
  assert.equal(snippet.match, 'secret');
  assert.ok(snippet.before.endsWith('the '));
  assert.ok(snippet.after.startsWith(' river'));
  assert.equal(snippet.before[0], '…');

  const shortSnippet = H.buildSnippet('short text', 'short');
  assert.equal(shortSnippet.before, '');
  assert.equal(shortSnippet.after, ' text');

  const sorted = H.sortResults([
    { messageId: 2, createdAt: '2026-01-01T00:00:00Z' },
    { messageId: 3, createdAt: '2026-01-05T00:00:00Z' },
    { messageId: 1, createdAt: '2026-01-05T00:00:00Z' },
  ]);
  assert.deepEqual(plain(sorted.map((r) => r.messageId)), [3, 1, 2], 'newest first, id tiebreak desc');

  assert.deepEqual(plain(H.normalizeResultRef({ conversationId: '7', messageId: '9' })), { conversationId: 7, messageId: 9 });
  assert.equal(H.normalizeResultRef(null), null);
  assert.equal(H.normalizeResultRef({ conversationId: 'abc' }), null);
});

test('pure helpers: canDecryptPayload mirrors chat.js gate', () => {
  const H = createContext().HistorySearch._internals;
  assert.equal(H.canDecryptPayload(null, 'single'), true);
  assert.equal(H.canDecryptPayload({ message_type: 'system' }, 'single'), true, 'plain system rows pass the gate');
  assert.equal(
    H.canDecryptPayload({ message_type: 'text', algorithm: LEGACY, ciphertext: 'c', nonce: 'n', auth_tag: 't', sender_id: 1, receiver_id: 2, sender_key_version: 1, receiver_key_version: 1 }, 'single'),
    true
  );
  assert.equal(
    H.canDecryptPayload({ message_type: 'text', algorithm: LEGACY, ciphertext: 'c', nonce: 'n', auth_tag: 't', sender_id: 1, receiver_id: 2, sender_key_version: 1 }, 'single'),
    false,
    'missing receiver_key_version is not decryptable'
  );
  assert.equal(
    H.canDecryptPayload({ message_type: 'text', algorithm: LEGACY, ciphertext: 'c', nonce: 'n', auth_tag: 't', sender_id: 1, receiver_id: 2, sender_key_version: 1, receiver_key_version: 1 }, 'group'),
    false,
    'group envelope needs membership_version'
  );
  assert.equal(
    H.canDecryptPayload({ algorithm: V3, conversation_type: 'single', body_ciphertext: 'b', message_type: 'text' }, 'group'),
    false,
    'v3 conversation_type must match'
  );
  assert.equal(
    H.canDecryptPayload({ algorithm: V3, conversation_type: 'group', body_ciphertext: 'b', message_type: 'text' }, 'group'),
    true
  );
});

test('historyPageUrl uses page parameters only', () => {
  const H = createContext().HistorySearch._internals;
  assert.equal(H.historyPageUrl({ id: 7, type: 'single' }, 2), '/api/conversations/7/messages/?page=2&per_page=30');
  assert.equal(H.historyPageUrl({ id: 9, type: 'group' }, 1), '/api/groups/9/messages/?page=1&per_page=30');
});

test('getTargetConversations: current scope picks the active chat, all scope puts it first and dedups', () => {
  const state = createContext({
    conversations: [CONV_PRIVATE, CONV_GROUP],
    conversationsById: { 7: CONV_PRIVATE, 9: CONV_GROUP },
    activeChatId: 9,
  });
  const H = state.HistorySearch._internals;
  assert.deepEqual(plain(H.getTargetConversations('current')), [{ id: 9, type: 'group', name: 'Dev Team' }]);
  const all = H.getTargetConversations('all');
  assert.deepEqual(plain(all.map((c) => c.id)), [9, 7], 'active chat first, then the rest, no duplicates');
});

// ---------------------------------------------------------------------------
// openResult — opening matches beyond the loaded history
// ---------------------------------------------------------------------------

/**
 * chat.js-like fetchMessages stub: merges the requested page into
 * window.messages, updates messagePage / hasMoreMessages, returns {newestId}.
 * The stub mutates the LIVE context state, bound via `bind(state)` after the
 * VM context has been created.
 */
function makeChatStore(fullMessages, perPage) {
  const apiCalls = [];
  let target = null;
  async function fetchMessages(conversationId, page) {
    assert.ok(target, 'makeChatStore.bind(state) must run before fetchMessages');
    apiCalls.push({ conversationId, page });
    const total = Math.ceil(fullMessages.length / perPage);
    if (page < 1 || page > total) return false;
    const slice = fullMessages.slice((page - 1) * perPage, page * perPage);
    const existing = new Map(target.messages.map((m) => [m.id, m]));
    for (const msg of slice) if (!existing.has(msg.id)) existing.set(msg.id, msg);
    target.messages = Array.from(existing.values()).sort((a, b) => a.id - b.id);
    target.messagePage = page;
    target.hasMoreMessages = page < total;
    return { newestId: slice[0] ? slice[0].id : undefined };
  }
  return { fetchMessages, apiCalls, bind: (s) => { target = s; } };
}

function openContext({ conv, fullMessages, perPage, loadedRow, toasts }) {
  const store = makeChatStore(fullMessages, perPage);
  const bubbles = {};
  const revealed = { scrolled: [], classes: [] };
  const fakeRow = {
    classList: { add(c) { revealed.classes.push(c); } },
  };
  const bubbleFor = (id) => ({
    dataset: { messageId: String(id) },
    closest: () => fakeRow,
    scrollIntoView: (opts) => revealed.scrolled.push(opts),
  });
  let selected = null;
  const state = createContext({
    conversations: [conv],
    conversationsById: { [conv.id]: conv },
    activeChatId: null,
    messagePage: 1,
    hasMoreMessages: true,
    messages: [],
    fetchMessages: store.fetchMessages,
    renderMessages() { store.renderCalls = (store.renderCalls || 0) + 1; },
    selectChat: async (chatId) => {
      selected = chatId;
      state.activeChatId = Number(chatId);
      state.messagePage = 1;
      state.hasMoreMessages = true;
      await store.fetchMessages(chatId, 1);
    },
    showToast: (msg) => toasts.push(msg),
    document: {
      readyState: 'loading',
      addEventListener() {},
      getElementById: () => null,
      querySelector: (selector) => {
        const match = selector.match(/data-message-id="(\d+)"/);
        if (match && bubbles[match[1]]) return bubbles[match[1]];
        // any loaded row has a bubble in the DOM
        if (match) {
          const row = state.messages.find((m) => String(m.id) === match[1]);
          if (row) { bubbles[match[1]] = bubbleFor(match[1]); return bubbles[match[1]]; }
        }
        return null;
      },
      querySelectorAll: () => [],
      body: null,
      head: { appendChild() {} },
    },
  });
  store.bind(state);
  state.__store = store;
  state.__revealed = revealed;
  state.__selected = () => selected;
  return state;
}

test('openResult: switches chat, pages history until the match is found, highlights it', async () => {
  const toasts = [];
  const full = [
    { id: 11, text: 'old one', created_at: '2026-01-01T00:00:00Z' },
    { id: 12, text: 'old two', created_at: '2026-01-01T01:00:00Z' },
    { id: 13, text: 'old three', created_at: '2026-01-01T02:00:00Z' },
    { id: 14, text: 'needle deep in history', created_at: '2026-01-01T03:00:00Z' },
    { id: 15, text: 'newest', created_at: '2026-01-01T04:00:00Z' },
  ];
  const state = openContext({ conv: CONV_PRIVATE, fullMessages: full, perPage: 2, toasts });
  state.messages = [];

  const ok = await state.HistorySearch.openResult({ conversationId: 7, messageId: 14 });
  assert.equal(ok, true, 'deep match opens');
  assert.equal(state.__selected(), 7, 'selectChat switches to the conversation');
  assert.deepEqual(
    state.__store.apiCalls.map((c) => c.page),
    [1, 2],
    'history is paged forward until the message loads'
  );
  assert.ok(state.__store.renderCalls >= 2, 'renderMessages runs after each loaded page');
  assert.deepEqual(state.__revealed.classes, ['message-search-hit']);
  assert.deepEqual(plain(state.__revealed.scrolled), [{ behavior: 'smooth', block: 'center' }]);
  assert.equal(toasts.length, 0);
  assert.equal(state.HistorySearch.isOpen(), false, 'overlay closes after opening a match');
});

test('openResult: message already loaded reveals it without extra paging', async () => {
  const toasts = [];
  const state = openContext({
    conv: CONV_PRIVATE,
    fullMessages: [{ id: 21, text: 'loaded needle', created_at: '2026-01-02T00:00:00Z' }],
    perPage: 30,
    toasts,
  });
  state.activeChatId = 7;
  state.messages = [{ id: 21, text: 'loaded needle', created_at: '2026-01-02T00:00:00Z' }];

  const ok = await state.HistorySearch.openResult({ conversationId: 7, messageId: 21 });
  assert.equal(ok, true);
  assert.equal(state.__store.apiCalls.length, 0, 'no extra fetchMessages when already loaded');
});

test('openResult: recalled loaded row is refused with a toast', async () => {
  const toasts = [];
  const state = openContext({ conv: CONV_PRIVATE, fullMessages: [], perPage: 30, toasts });
  state.activeChatId = 7;
  state.messages = [{ id: 31, text: '[recalled]', isRecalled: true, status: 'recalled' }];
  const ok = await state.HistorySearch.openResult({ conversationId: 7, messageId: 31 });
  assert.equal(ok, false);
  assert.equal(toasts.length, 1, 'user is told the message is gone');
});

test('openResult: deleted/expired message beyond history exhausts paging and reports', async () => {
  const toasts = [];
  // Server no longer returns the message; only pages 1-2 exist and page 2 has
  // unrelated content — messages stop growing and hasMoreMessages goes false.
  const full = [
    { id: 41, text: 'a', created_at: '2026-01-01T00:00:00Z' },
    { id: 42, text: 'b', created_at: '2026-01-01T01:00:00Z' },
  ];
  const state = openContext({ conv: CONV_PRIVATE, fullMessages: full, perPage: 2, toasts });
  state.messages = [];
  const ok = await state.HistorySearch.openResult({ conversationId: 7, messageId: 999 });
  assert.equal(ok, false, 'missing message does not open');
  assert.equal(toasts.length, 1, 'a toast explains the message is gone');
  assert.ok(state.__store.apiCalls.every((c) => c.page <= 2), 'paging stops when history is exhausted');
});

test('openResult: unknown conversation reports and never switches', async () => {
  const toasts = [];
  const state = openContext({ conv: CONV_PRIVATE, fullMessages: [], perPage: 30, toasts });
  const ok = await state.HistorySearch.openResult({ conversationId: 12345, messageId: 1 });
  assert.equal(ok, false);
  assert.equal(state.__selected(), null, 'selectChat is not called for unknown conversations');
  assert.equal(toasts.length, 1);
});
