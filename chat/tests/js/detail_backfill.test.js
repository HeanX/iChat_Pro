'use strict';
/**
 * detail_backfill.test.js — behaviour tests for the lean-ACK envelope backfill
 * (scheduleOutgoingEnvelopeFetch / hydrateOutgoingEnvelopes) in static/js/chat.js.
 *
 * The production functions are extracted verbatim from chat.js and evaluated in
 * a sandbox with stubbed browser globals; only real production logic is tested
 * (attachMessageEncryptionMetadata included), no logic is copied here.
 *
 * Usage: node chat/tests/js/detail_backfill.test.js
 */

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');

// ---------------------------------------------------------------------------
// Locate the production chat.js (static/js/chat.js in the deployed tree; the
// isolated fallback copy keeps chat.js at the workspace root).
// ---------------------------------------------------------------------------
function findChatJs() {
  const candidates = [
    path.resolve(__dirname, '../../static/js/chat.js'),
    path.resolve(__dirname, '../../chat.js'),
  ];
  let dir = __dirname;
  for (let i = 0; i < 6; i++) {
    candidates.push(path.join(dir, 'static', 'js', 'chat.js'));
    candidates.push(path.join(dir, 'chat.js'));
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error('chat.js not found (looked for static/js/chat.js and chat.js)');
}

const chatJsPath = findChatJs();
const chatSyncPath = path.join(path.dirname(chatJsPath), 'services', 'chat-sync.js');
const chatSource = fs.readFileSync(chatJsPath, 'utf8')
  + (fs.existsSync(chatSyncPath) ? '\n' + fs.readFileSync(chatSyncPath, 'utf8') : '');

// ---------------------------------------------------------------------------
// Extract top-level declarations from the production source by name.
// ---------------------------------------------------------------------------
function extractTopLevel(name) {
  // Function declaration: skip the parameter list, then brace-match the body.
  const fnMatch = chatSource.match(new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`));
  if (fnMatch) {
    let depth = 0, seenParen = false, i = fnMatch.index;
    for (; i < chatSource.length; i++) {
      if (chatSource[i] === '(') { depth++; seenParen = true; }
      else if (chatSource[i] === ')') { depth--; if (seenParen && depth === 0) break; }
    }
    const bodyStart = chatSource.indexOf('{', i);
    let d = 0;
    for (let j = bodyStart; j < chatSource.length; j++) {
      if (chatSource[j] === '{') d++;
      else if (chatSource[j] === '}') { d--; if (d === 0) return chatSource.slice(fnMatch.index, j + 1); }
    }
    throw new Error(`unbalanced body for ${name}`);
  }
  // Variable declaration: brace-match the initializer, keep the trailing `;`.
  const varMatch = chatSource.match(new RegExp(`(?:const|let|var)\\s+${name}\\s*=`));
  if (varMatch) {
    const braceStart = chatSource.indexOf('{', varMatch.index);
    let d = 0;
    for (let j = braceStart; j < chatSource.length; j++) {
      if (chatSource[j] === '{') d++;
      else if (chatSource[j] === '}') {
        d--;
        if (d === 0) {
          let end = j + 1;
          while (end < chatSource.length && /\s/.test(chatSource[end])) end++;
          if (chatSource[end] === ';') end += 1;
          return chatSource.slice(varMatch.index, end);
        }
      }
    }
  }
  throw new Error(`declaration not found in ${path.basename(chatJsPath)}: ${name}`);
}

const PRODUCTION_SNIPPETS = [
  extractTopLevel('outgoingEnvelopeFetches'),
  extractTopLevel('isLocalTempTextRow'),
  extractTopLevel('scheduleOutgoingEnvelopeFetch'),
  extractTopLevel('hydrateOutgoingEnvelopes'),
  // Real metadata-attaching path used for assignment (no stub logic here).
  extractTopLevel('isPositiveIntegerValue'),
  extractTopLevel('isLegacyMessageEnvelope'),
  extractTopLevel('isPlainSystemMessage'),
  extractTopLevel('messageSenderAuthWarning'),
  extractTopLevel('isEncryptedEnvelopePayload'),
  extractTopLevel('attachMessageEncryptionMetadata'),
].join('\n\n');

// ---------------------------------------------------------------------------
// Sandbox factory
// ---------------------------------------------------------------------------
let fetchLog;          // URLs requested by apiFetch
let envelopesByConv;   // convId -> array of server envelopes
let patchLog;          // messages passed to patchMessageRowInPlace

function makeSandbox() {
  fetchLog = [];
  envelopesByConv = {};
  patchLog = [];
  const context = {
    console,
    setTimeout,
    clearTimeout,
    window: { location: { pathname: '/', search: '' }, myUserId: 7 },
    document: { getElementById: () => null },
    conversationsById: {},
    activeChatId: null,
    messages: [],
    selectedMessageIds: [],
    myUserId: 7,
    pendingOutgoingMessages: {},
    currentLanguage: 'zh',
    apiFetch: async (url) => {
      fetchLog.push(url);
      const match = url.match(/\/(groups|conversations)\/(\d+)\//);
      const envelopes = envelopesByConv[Number(match[2])] || [];
      return { messages: envelopes };
    },
    patchMessageRowInPlace: (msg) => { patchLog.push(msg); },
    patchMessageStatusInPlace: () => {},
    renderMessages: () => {},
    formatClockTime: () => '',
    updateSidebarPreview: () => {},
    fetchConversations: async () => {},
    syncCatchUp: async () => {},
    ChatConnection: {
      timelineInsertIndex: () => 0,
      repositionMessageRow: () => false,
    },
  };
  vm.createContext(context);
  vm.runInContext(PRODUCTION_SNIPPETS, context, { filename: 'chat.js#backfill' });
  return context;
}

function textEnvelope(id, overrides = {}) {
  return {
    id,
    sender_id: 7,
    algorithm: 'AES-256-GCM',
    ciphertext: 'Y2lwaGVydGV4dA==',
    nonce: 'bm9uY2U=',
    auth_tag: 'dGFndGFn',
    message_type: 'text',
    ...overrides,
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------

test('batch: several lean ACKs merge into one delayed history request and backfill envelopes', async () => {
  const ctx = makeSandbox();
  ctx.activeChatId = 42;
  ctx.conversationsById[42] = { id: 42, type: 'group' };
  envelopesByConv[42] = [
    textEnvelope(101, { client_message_id: 'tmp-1' }),
    textEnvelope(102, { client_message_id: 'tmp-2' }),
  ];
  const row1 = { id: 101, isSelf: true, text: 'hi' };
  const row2 = { id: 102, isSelf: true, text: 'ho' };
  ctx.messages.push(row1, row2);

  vm.runInContext('scheduleOutgoingEnvelopeFetch(42, 101, "tmp-1")', ctx);
  vm.runInContext('scheduleOutgoingEnvelopeFetch(42, 102, "tmp-2")', ctx);

  await sleep(120); // inside the 350ms window: nothing sent yet
  assert.equal(fetchLog.length, 0, 'no request before the 350ms delay');
  assert.equal(row1.rawPayload, undefined);
  assert.equal(patchLog.length, 0, 'no rendering while waiting');

  await sleep(400); // let the batched timer fire
  assert.equal(fetchLog.length, 1, 'requests are merged into one');
  assert.match(fetchLog[0], /\/groups\/42\//);
  assert.ok(row1.rawPayload && row1.rawPayload.id === 101, 'row 101 got the envelope');
  assert.ok(row2.rawPayload && row2.rawPayload.id === 102, 'row 102 got the envelope');
  assert.equal(patchLog.length, 0, 'detail metadata only update, no re-render needed');
});

test('conversation switched away: pending backfill no longer touches any row', async () => {
  const ctx = makeSandbox();
  ctx.activeChatId = 42;
  ctx.conversationsById[42] = { id: 42, type: 'conversation' };
  envelopesByConv[42] = [textEnvelope(201)];
  const row = { id: 201, isSelf: true, text: 'hi' };
  ctx.messages.push(row);

  vm.runInContext('scheduleOutgoingEnvelopeFetch(42, 201, null)', ctx);
  ctx.activeChatId = 99; // user switched conversations before the timer fired

  await sleep(450);
  assert.equal(row.rawPayload, undefined, 'row in the inactive conversation is untouched');
  assert.equal(patchLog.length, 0, 'no needless rendering after a conversation switch');
});

test('wrong message id / wrong sender / wrong client_message_id: envelope is rejected', async () => {
  const ctx = makeSandbox();
  ctx.activeChatId = 42;
  ctx.conversationsById[42] = { id: 42, type: 'conversation' };
  envelopesByConv[42] = [
    textEnvelope(999, { client_message_id: 'tmp-5' }),               // id mismatch for row 555
    textEnvelope(555, { sender_id: 8, client_message_id: 'tmp-5' }), // not mine
    textEnvelope(556, { client_message_id: 'other-tmp' }),           // client_message_id mismatch
  ];
  const rowA = { id: 555, isSelf: true, text: 'a' };
  const rowB = { id: 556, isSelf: true, text: 'b' };
  ctx.messages.push(rowA, rowB);

  vm.runInContext('scheduleOutgoingEnvelopeFetch(42, 555, "tmp-5")', ctx);
  vm.runInContext('scheduleOutgoingEnvelopeFetch(42, 556, "tmp-6")', ctx);
  await sleep(450);

  assert.equal(rowA.rawPayload, undefined, 'id mismatch and non-self sender rejected');
  assert.equal(rowB.rawPayload, undefined, 'client_message_id mismatch rejected');
  assert.equal(patchLog.length, 0);
});

test('recalled message: neither the recalled row nor the server-recalled envelope backfills', async () => {
  const ctx = makeSandbox();
  ctx.activeChatId = 42;
  ctx.conversationsById[42] = { id: 42, type: 'conversation' };
  envelopesByConv[42] = [
    textEnvelope(301),
    textEnvelope(302, { recalled_at: '2024-01-01T00:00:00Z' }),
  ];
  const recalledRow = { id: 301, isSelf: true, text: 'recalled', isRecalled: true, rawPayload: null };
  const serverRecalledRow = { id: 302, isSelf: true, text: 'hi' };
  ctx.messages.push(recalledRow, serverRecalledRow);

  vm.runInContext('scheduleOutgoingEnvelopeFetch(42, 301, null)', ctx);
  vm.runInContext('scheduleOutgoingEnvelopeFetch(42, 302, null)', ctx);
  await sleep(450);

  assert.equal(recalledRow.rawPayload, null, 'locally recalled row stays untouched');
  assert.equal(serverRecalledRow.rawPayload, undefined, 'server-recalled envelope is skipped');
  assert.equal(patchLog.length, 0, 'no rendering for recalled messages');
});

test('echo already attached the envelope: backfill skips the row', async () => {
  const ctx = makeSandbox();
  ctx.activeChatId = 42;
  ctx.conversationsById[42] = { id: 42, type: 'conversation' };
  const echoEnvelope = textEnvelope(401);
  envelopesByConv[42] = [echoEnvelope];
  const row = { id: 401, isSelf: true, text: 'hi', rawPayload: echoEnvelope };
  ctx.messages.push(row);

  vm.runInContext('scheduleOutgoingEnvelopeFetch(42, 401, null)', ctx);
  await sleep(450);

  assert.equal(row.rawPayload, echoEnvelope, 'the echo payload object is preserved');
  assert.equal(patchLog.length, 0, 'no needless rendering');
});

test('history request fails: no error escapes and the row is left alone', async () => {
  const ctx = makeSandbox();
  ctx.activeChatId = 42;
  ctx.conversationsById[42] = { id: 42, type: 'conversation' };
  ctx.apiFetch = async () => { throw new Error('network down'); };
  const row = { id: 501, isSelf: true, text: 'hi' };
  ctx.messages.push(row);

  vm.runInContext('scheduleOutgoingEnvelopeFetch(42, 501, null)', ctx);
  await sleep(450); // must not throw

  assert.equal(row.rawPayload, undefined);
  assert.equal(patchLog.length, 0);
});

test('handleMessageAccepted schedules a backfill for a lean ACK and not for a full envelope', async () => {
  const ctx = makeSandbox();
  ctx.activeChatId = 42;
  ctx.conversationsById[42] = { id: 42, type: 'conversation' };
  // Real accepted-handler plus the real mutation applier; shims only for the
  // unrelated browser globals the handler may touch.
  const accepted = [
    'const messageMutations = new Map();\nlet mutationRefresh;\nlet chatOutbox = null;',
    extractTopLevel('pendingOutgoingMessages'),
    extractTopLevel('applyMessageMutation'),
    'function recallLabel() { return "recalled"; }',
    'function refreshAfterMutation() {}',
    extractTopLevel('handleMessageAccepted'),
  ].join('\n');
  vm.runInContext(accepted, ctx, { filename: 'chat.js#accepted' });

  envelopesByConv[42] = [textEnvelope(601, { client_message_id: 'tmp-9' })];
  const row = { id: 'tmp-9', isSelf: true, status: 'sending', text: 'hi' };
  ctx.messages.push(row);

  // Lean ACK: no ciphertext → backfill scheduled for the server id.
  vm.runInContext(
    'handleMessageAccepted({ data: { client_message_id: "tmp-9", message_id: 601, status: "sent", sender_id: 7, conversation_id: 42 } })',
    ctx,
  );
  assert.equal(row.id, 601, 'ACK promoted the temporary id');
  assert.equal(row.rawPayload, undefined, 'lean ACK cannot fill the envelope itself');

  await sleep(450);
  assert.equal(fetchLog.length, 1, 'lean ACK triggered exactly one batched fetch');
  assert.match(fetchLog[0], /\/conversations\/42\//);
  assert.ok(row.rawPayload && row.rawPayload.id === 601, 'history echo completed the envelope');

  // Full envelope ACK: attaches immediately, nothing else is scheduled.
  const row2 = { id: 'tmp-10', isSelf: true, status: 'sending', text: 'ho' };
  ctx.messages.push(row2);
  const fetchCountBefore = fetchLog.length;
  vm.runInContext(
    'handleMessageAccepted({ data: { client_message_id: "tmp-10", message_id: 602, status: "sent", sender_id: 7, conversation_id: 42, algorithm: "AES-256-GCM", ciphertext: "Y2lwaGVydGV4dA==", nonce: "bm9uY2U=", auth_tag: "dGFndGFn" } })',
    ctx,
  );
  assert.ok(row2.rawPayload && Number(row2.rawPayload.message_id ?? row2.rawPayload.id) === 602,
    'full envelope attached inline');
  await sleep(450);
  assert.equal(fetchLog.length, fetchCountBefore, 'no extra fetch after a full envelope');
});
