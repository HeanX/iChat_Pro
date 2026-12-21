// R2/R4 regression: message rows carry the REAL server envelope.
//
// - R4: rawPayload keeps the ORIGINAL payload object (the v3 messageAuthority
//   WeakMap in authenticated-e2ee.js is keyed by that object; spreading it
//   into a copy permanently detached the authentication verdict).
// - R2: a just-sent self message gets real matching encrypted metadata after
//   its ACK — from the self echo, the accepted projection or history — for
//   WS and HTTP, echo-before-ACK and ACK-before-echo, without ever using
//   another message's ciphertext or fabricating metadata. Failure paths stay
//   retryable, recalled/deleted rows are never backfilled.
//
// Every test drives the actual functions extracted from static/js/chat.js.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const root = path.resolve(__dirname, '../../..');
const chatSource = [
  'static/js/chat.js',
  'static/js/services/chat-sync.js',
  'static/js/services/chat-send.js',
].map((p) => fs.readFileSync(path.join(root, p), 'utf8').replace(/\r\n/g, '\n')).join('\n');
const connectionSource = fs.readFileSync(path.join(root, 'static/js/chat-connection.js'), 'utf8');

const V3 = 'HPKE-Auth-P256-MEK-v3';

function functionSource(name) {
  const match = chatSource.match(new RegExp('(?:^|\\n)(?:async )?function ' + name + '\\('));
  assert.ok(match, 'production function exists: ' + name);
  const tail = chatSource.slice(match[0].startsWith('\n') ? match.index + 1 : match.index);
  // Skip the parameter list first (destructuring defaults contain braces),
  // then brace-match the body so the extractor never swallows declarations
  // that follow (the file exposes state via defineProperty blocks between fns).
  let i = tail.indexOf('(') + 1;
  let paren = 1;
  for (; i < tail.length && paren > 0; i += 1) {
    if (tail[i] === '(') paren += 1;
    if (tail[i] === ')') paren -= 1;
  }
  let depth = 0;
  let seenBrace = false;
  for (; i < tail.length; i += 1) {
    if (tail[i] === '{') { depth += 1; seenBrace = true; }
    if (tail[i] === '}') {
      depth -= 1;
      if (seenBrace && depth === 0) return tail.slice(0, i + 1);
    }
  }
  return tail;
}

class Element {
  constructor(className = '') {
    this.className = className;
    this.attributes = {};
    this.children = [];
    this.parentNode = null;
    this.dataset = new Proxy({}, {
      get: (_, key) => this.getAttribute('data-' + key.replace(/[A-Z]/g, c => '-' + c.toLowerCase())),
      set: (_, key, value) => {
        this.setAttribute('data-' + key.replace(/[A-Z]/g, c => '-' + c.toLowerCase()), value);
        return true;
      },
    });
  }
  set id(value) { this.setAttribute('id', value); }
  get id() { return this.getAttribute('id'); }
  set innerHTML(value) {
    assert.equal(value, '', 'fixture only implements clearing markup');
    this.children.forEach(child => { child.parentNode = null; });
    this.children = [];
  }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name] ?? null; }
  removeAttribute(name) { delete this.attributes[name]; }
  matches(selector) {
    const absent = selector.match(/:not\(\[([^\]]+)\]\)/);
    if (absent && this.getAttribute(absent[1]) !== null) return false;
    selector = selector.replace(/:not\([^)]*\)/g, '');
    for (const [, name] of selector.matchAll(/\.([\w-]+)/g)) {
      if (!this.className.split(' ').includes(name)) return false;
    }
    for (const [, name, value] of selector.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)) {
      const actual = this.getAttribute(name);
      if (actual === null || (value !== undefined && actual !== value)) return false;
    }
    return true;
  }
  querySelectorAll(selector) {
    const direct = selector.startsWith(':scope > ');
    selector = selector.replace(/^:scope > /, '');
    const nodes = direct ? this.children : this.children.flatMap(child => [child, ...child.descendants()]);
    return nodes.filter(node => node.matches(selector));
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  closest(selector) { return this.matches(selector) ? this : this.parentNode?.closest(selector) || null; }
  remove() {
    if (!this.parentNode) return;
    this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1);
    this.parentNode = null;
  }
  descendants() { return this.children.flatMap(child => [child, ...child.descendants()]); }
  matches(selector) {
    for (const [, name] of selector.matchAll(/\.([\w-]+)/g)) {
      if (!this.className.split(' ').includes(name)) return false;
    }
    for (const [, name, value] of selector.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)) {
      const actual = this.getAttribute(name);
      if (actual === null || (value !== undefined && actual !== value)) return false;
    }
    return true;
  }
  appendChild(node) {
    if (node.parentNode) node.parentNode.children.splice(node.parentNode.children.indexOf(node), 1);
    this.children.push(node);
    node.parentNode = this;
    return node;
  }
}

const B64 = 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=';

function v3Envelope(overrides = {}) {
  return {
    event: 'message.single.new',
    data: {
      message_id: 45, conversation_id: 6, conversation_type: 'single',
      sender_id: 7, client_message_id: 'client-1', message_type: 'text',
      algorithm: V3, body_ciphertext: B64,
      body_nonce: 'AAAAAAAAAAAAAAAAAAAAAA', body_auth_tag: 'AAAAAAAAAAAAAAAAAAAAAA',
      body_commitment_hex: 'a'.repeat(64), body_signature: 'sig', key_wraps: [],
      sender_device_id: 'device-1', created_at: '2026-10-03T12:00:05Z', status: 'sent',
      ...overrides,
    },
  };
}

function fixture(initial, options = {}) {
  const body = new Element();
  const container = body.appendChild(new Element());
  container.id = 'message-history-container';
  const document = {
    querySelector: selector => body.querySelector(selector),
    querySelectorAll: selector => body.querySelectorAll(selector),
    getElementById: id => body.descendants().find(node => node.id === id) || null,
    hidden: false,
  };
  // Stand-in for authenticated-e2ee.js: the authority record is keyed by the
  // ORIGINAL envelope object, exactly like the production WeakMap.
  const authorityMap = new WeakMap();
  const auth = {
    v3Algorithm: V3,
    senderAuthWarning(envelope) {
      const record = authorityMap.get(envelope);
      if (!record) return null;
      return (record.warnings || []).join('+') || null;
    },
    messageAuthority: envelope => authorityMap.get(envelope) || null,
    lookupDevices: async () => new Map(),
    decryptV3Message: async payload => {
      if (state.failV3) throw Object.assign(new Error('auth failed'), { code: 'sender_auth_failed' });
      authorityMap.set(payload, { status: 'normal', warnings: [] });
      return 'v3:' + (payload.message_id ?? payload.id);
    },
  };
  const state = {
    document, module: { exports: {} }, console,
    messages: initial.map(msg => ({ isSelf: false, ...msg })),
    messageMutations: new Map(), currentLanguage: 'en',
    recallLabel: () => 'recalled',
    activeChatId: 6,
    conversationsById: { 6: { id: 6, type: 'single', name: 'Peer' }, 9: { id: 9, type: 'group', name: 'G' } },
    selectedMessageIds: [],
    pendingOutgoingMessages: {},
    chatOutbox: { accepted() {}, get: () => undefined, track() {}, failed() {} },
    formatClockTime: date => new Date(date).toISOString(),
    myUserId: 7,
    chatSelectionVersion: 0,
    hasMoreMessages: false,
    messagePage: 1,
    failV3: false,
    apiFetch: async () => { throw new Error('unexpected apiFetch call'); },
    iChatAuthenticatedE2EE: auth,
    iChatPrivateE2EE: {
      decryptPrivateMessage: async payload => {
        if (state.failV3) throw Object.assign(new Error('auth failed'), { code: 'sender_auth_failed' });
        authorityMap.set(payload, { status: 'normal', warnings: [] });
        return 'single:' + (payload.message_id ?? payload.id);
      },
    },
    iChatGroupE2EE: {
      decryptGroupMessage: async payload => {
        if (state.failV3) throw Object.assign(new Error('auth failed'), { code: 'sender_auth_failed' });
        authorityMap.set(payload, { status: 'normal', warnings: [] });
        return 'group:' + (payload.message_id ?? payload.id);
      },
    },
    // UI / transport stubs the extracted functions may touch.
    patchMessageStatusInPlace() {}, patchMessageRowInPlace() {}, renderMessages() {},
    appendMessageElement() {}, tagLastMessageRow() {}, scrollToBottom() {},
    updateSidebarPreview() {}, notifyIncomingChatMessage() {}, sendReadReceipts() {},
    readExpired: () => false,
    ensureNotificationConversation: async () => {},
    getGroupMemberInfo: () => null,
    decryptFailureLabel: () => '[decrypt failed]',
    groupKeyFromPeerKeyError: () => null,
    syncMobileDockUnread() {}, backgroundMark() {}, backgroundSeen: () => false,
    backgroundUnreadMarked: () => false, backgroundMarkUnread() {},
    senderAuthWarningLabel: warning => String(warning),
  };
  state.window = state;
  const context = vm.createContext(state);
  vm.runInContext(connectionSource, context, { filename: 'chat-connection.js' });
  state.ChatConnection = context.module.exports;
  for (const name of [
    'isPlainSystemMessage', 'isLegacyMessageEnvelope', 'messageSenderAuthWarning',
    'isPositiveIntegerValue', 'canDecryptMessagePayload', 'isEncryptedEnvelopePayload',
    'rawPayloadHasAuthority', 'canUpgradeRawPayload',
    'attachMessageEncryptionMetadata', 'decryptConversationPayload',
    'applyDecryptedPlaceholder', 'retryFailedDecrypt', 'mergeOutgoingEcho',
    'consumeTerminalMessage', 'applyMessageMutation', 'handleMessageAccepted',
    'handlePrivateMessageReceived', 'handleGroupMessageReceived', 'fetchMessages',
  ]) {
    vm.runInContext(functionSource(name), context, { filename: 'chat.js:' + name });
  }
  const rowFor = msg => {
    const row = new Element('message-row');
    row.dataset.rowMessageId = msg.id;
    const bubble = row.appendChild(new Element('message-bubble-custom'));
    bubble.setAttribute('data-message-id', msg.id);
    return row;
  };
  state.messages.forEach(msg => container.appendChild(rowFor(msg)));
  return { context, authorityMap, auth, container, rowFor };
}

const optimisticSelf = () => ({ id: 'client-1', isSelf: true, status: 'sending', text: 'hi' });

// ── R4: history keeps the original payload object ───────────────────────────

test('R4: history rows keep the original server payload object with its authority record', async () => {
  const h = fixture([]);
  const serverMsg = {
    id: 45, sender_id: 3, created_at: '2026-10-03T12:00:05Z', status: 'sent',
    algorithm: V3, conversation_type: 'single', conversation_id: 6, body_ciphertext: B64,
  };
  h.context.apiFetch = async () => ({ messages: [serverMsg], has_next: false, page: 1 });
  const result = await h.context.fetchMessages(6);
  assert.equal(result.newestId, 45);
  assert.equal(h.context.messages.length, 1);
  const row = h.context.messages[0];
  assert.equal(row.rawPayload, serverMsg, 'rawPayload is the original object, not a spread copy');
  assert.equal(row.algorithm, V3);
  assert.equal(row.text, 'v3:45');
  assert.ok(h.auth.messageAuthority(row.rawPayload), 'messageAuthority still reachable through msg.rawPayload');
});

test('R4: failed history decrypt keeps the original payload and stays retryable', async () => {
  const h = fixture([]);
  const serverMsg = {
    id: 46, sender_id: 3, created_at: '2026-10-03T12:00:06Z', status: 'sent',
    algorithm: V3, conversation_type: 'single', conversation_id: 6, body_ciphertext: 'BROKEN=',
  };
  h.context.failV3 = true;
  h.context.apiFetch = async () => ({ messages: [serverMsg], has_next: false, page: 1 });
  await h.context.fetchMessages(6);
  const row = h.context.messages[0];
  assert.equal(row.decryptError, true);
  assert.equal(row.rawPayload, serverMsg, 'failed row keeps the original envelope for retry');
  assert.equal(row.rawPayload.conversation_id, 6, 'conversation id normalized in place');

  h.context.failV3 = false;
  assert.equal(await h.context.retryFailedDecrypt(row, row.rawPayload), true);
  assert.equal(row.decryptError, false);
  assert.equal(row.text, 'single:46');
  assert.equal(row.algorithm, V3);
  assert.equal(row.rawPayload, serverMsg, 'successful retry still holds the same envelope object');
  assert.ok(h.auth.messageAuthority(row.rawPayload));
});

test('R4: group envelopes are normalized in place, not copied, and stay authoritative', async () => {
  const h = fixture([]);
  h.context.activeChatId = 9;
  const serverMsg = {
    id: 45, sender_id: 3, created_at: '2026-10-03T12:00:05Z', status: 'sent',
    algorithm: V3, conversation_type: 'group', conversation_id: 9, membership_version: 1,
    body_ciphertext: B64,
  };
  h.context.apiFetch = async () => ({ messages: [serverMsg], has_next: false, page: 1 });
  await h.context.fetchMessages(9);
  const row = h.context.messages[0];
  assert.equal(row.rawPayload, serverMsg);
  assert.equal(row.rawPayload.group_id, 9, 'missing group_id normalized on the original object');
  assert.ok(h.auth.messageAuthority(row.rawPayload));
});

// ── R2: self-sent messages get real metadata right after the ACK ────────────

test('R2 single, ACK-first then echo: the echo envelope backfills the ACKed row', async () => {
  const h = fixture([optimisticSelf()]);
  h.context.pendingOutgoingMessages['client-1'] = { conversationId: 6, conversationType: 'single', text: 'hi' };

  // 1) Minimal ACK (WS accepted projection / HTTP response without envelope):
  //    the row gets its server id but no fabricated metadata.
  h.context.handleMessageAccepted({
    data: { client_message_id: 'client-1', message_id: 45, conversation_id: 6, status: 'sent',
      created_at: '2026-10-03T12:00:04Z' },
  });
  const row = h.context.messages[0];
  assert.equal(row.id, 45);
  assert.equal(row.rawPayload ?? null, null, 'no metadata is invented before a real envelope arrives');
  assert.equal(row.algorithm ?? null, null);

  // 2) The self echo carries the stored envelope for exactly this message.
  const echo = v3Envelope();
  await h.context.handlePrivateMessageReceived(echo, {});
  assert.equal(h.context.messages.length, 1);
  assert.equal(row.rawPayload, echo.data, 'the echo payload object itself is retained');
  assert.equal(row.algorithm, V3);
  assert.equal(row.rawPayload.message_id, 45);
  assert.equal(row.rawPayload.conversation_id, 6);
  assert.equal(row.rawPayload.conversation_type, 'single');
  assert.equal(typeof row.rawPayload.body_ciphertext, 'string');
  assert.equal(row.text, 'hi', 'decrypted row content is not overwritten by the echo');
  assert.ok(h.auth.messageAuthority(row.rawPayload), 'authority survives on the ACKed row');
});

test('R2 single, echo before ACK: optimistic row merges and keeps envelope identity', async () => {
  const h = fixture([optimisticSelf()]);
  h.context.pendingOutgoingMessages['client-1'] = { conversationId: 6, conversationType: 'single', text: 'hi' };

  const echo = v3Envelope({ status: 'delivered' });
  await h.context.handlePrivateMessageReceived(echo, {});
  assert.equal(h.context.messages.length, 1, 'echo merges instead of duplicating');
  const row = h.context.messages[0];
  assert.equal(row.id, 45);
  assert.equal(row.status, 'sent', 'echo merge still forces the sent status');
  assert.equal(echo.data.status, 'delivered', 'the original payload status is restored afterwards');
  assert.equal(row.rawPayload, echo.data);
  assert.ok(h.auth.messageAuthority(row.rawPayload));
});

test('R2 group, ACK-first then echo: group envelope attaches with matching ids', async () => {
  const h = fixture([optimisticSelf()]);
  h.context.activeChatId = 9;
  h.context.pendingOutgoingMessages['client-1'] = { conversationId: 9, conversationType: 'group', text: 'hi' };

  h.context.handleMessageAccepted({
    data: { client_message_id: 'client-1', message_id: 45, group_id: 9, status: 'sent',
      created_at: '2026-10-03T12:00:04Z' },
  });
  const row = h.context.messages[0];
  assert.equal(row.id, 45);
  assert.equal(row.rawPayload ?? null, null);

  const echo = v3Envelope({ conversation_type: 'group', group_id: 9, conversation_id: undefined });
  await h.context.handleGroupMessageReceived(echo, {});
  assert.equal(h.context.messages.length, 1);
  assert.equal(row.rawPayload, echo.data);
  assert.equal(row.algorithm, V3);
  assert.equal(row.rawPayload.message_id, 45);
  assert.equal(row.rawPayload.group_id, 9);
  assert.equal(row.rawPayload.conversation_type, 'group');
  assert.ok(h.auth.messageAuthority(row.rawPayload));
});

test('R2/R4: history dedupe backfills metadata onto the live ACKed row', async () => {
  const h = fixture([{ id: 45, isSelf: true, status: 'sent', text: 'optimistic' }]);
  const live = h.context.messages[0];
  const serverMsg = {
    id: 45, sender_id: 7, client_message_id: 'client-1', created_at: '2026-10-03T12:00:05Z',
    status: 'sent', algorithm: V3, conversation_type: 'single', conversation_id: 6,
    body_ciphertext: B64,
  };
  h.context.apiFetch = async () => ({ messages: [serverMsg], has_next: false, page: 1 });
  await h.context.fetchMessages(6);
  assert.equal(h.context.messages.length, 1);
  assert.equal(h.context.messages[0], live, 'the live row wins the dedupe');
  assert.equal(live.rawPayload, serverMsg, 'metadata backfilled from the real history envelope');
  assert.equal(live.algorithm, V3);
  assert.equal(live.text, 'optimistic', 'history never overwrites live content');
  assert.ok(h.auth.messageAuthority(live.rawPayload));
});

// ── guards: no fabricated, foreign or recalled metadata ─────────────────────

test('metadata attach refuses foreign ids, fabricated fields and mutated rows', () => {
  const h = fixture([{ id: 45, isSelf: true, text: 'x' }]);
  const { attachMessageEncryptionMetadata } = h.context;
  const row = h.context.messages[0];

  // Another message's ciphertext must never be attached.
  const foreign = v3Envelope({ message_id: 99 }).data;
  assert.equal(attachMessageEncryptionMetadata(row, foreign), false);
  assert.equal(row.rawPayload ?? null, null);

  // Algorithm without ciphertext is not an envelope.
  assert.equal(attachMessageEncryptionMetadata(row, {
    message_id: 45, algorithm: V3, conversation_id: 6,
  }), false);

  // Legacy envelopes are accepted only with a complete ciphertext triple.
  const legacy = {
    message_id: 45, algorithm: 'AES-256-GCM', ciphertext: B64,
    nonce: 'AAAAAAAAAAAAAAAAAAAAAA', auth_tag: 'AAAAAAAAAAAAAAAAAAAAAA', conversation_id: 6,
  };
  assert.equal(attachMessageEncryptionMetadata(row, legacy), true);
  assert.equal(row.algorithm, 'AES-256-GCM');
  assert.equal(row.rawPayload, legacy);
});

test('recalled or deleted rows never get metadata backfilled', () => {
  const h = fixture([{ id: 45, isSelf: true, text: 'x', rawPayload: v3Envelope().data }]);
  const row = h.context.messages[0];
  h.context.applyMessageMutation(row, { deleted: false, sender_id: 3 });
  assert.equal(row.rawPayload, null, 'recall clears the envelope');
  assert.equal(h.context.attachMessageEncryptionMetadata(row, v3Envelope().data), false,
    'no backfill after recall/delete');
});

test('a retried decrypt that fails again keeps the row retryable with the same envelope', async () => {
  const h = fixture([{ id: 46, isSelf: false, sender: 3, decryptError: true,
    decryptErrorCode: 'sender_auth_failed', rawPayload: null }]);
  const payload = v3Envelope({ message_id: 46, sender_id: 3 }).data;
  const row = h.context.messages[0];
  row.rawPayload = payload;
  h.context.failV3 = true;
  assert.equal(await h.context.retryFailedDecrypt(row, row.rawPayload), false);
  assert.equal(row.decryptError, true, 'failure path stays retryable');
  assert.equal(row.rawPayload, payload, 'the envelope survives a failed retry');
  h.context.failV3 = false;
  assert.equal(await h.context.retryFailedDecrypt(row, row.rawPayload), true);
  assert.equal(row.rawPayload, payload);
  assert.ok(h.auth.messageAuthority(row.rawPayload));
});

// ── R4 upgrade: decrypted authoritative object replaces an earlier raw backfill ──

test('R4: decrypted authoritative envelope upgrades an earlier raw backfill', async () => {
  const h = fixture([{ id: 45, sender: 3, text: '[decrypt failed]' }]);
  const row = h.context.messages[0];
  const raw = v3Envelope().data;
  assert.equal(h.context.attachMessageEncryptionMetadata(row, raw), true,
    'the raw undecrypted envelope is backfilled first');
  assert.equal(row.rawPayload, raw);
  assert.equal(h.auth.messageAuthority(row.rawPayload) ?? null, null,
    'the raw backfill carries no authority record');

  const decrypted = v3Envelope().data;
  assert.equal(await h.context.decryptConversationPayload(decrypted, { id: 6, type: 'single' }), 'v3:45');
  assert.ok(h.auth.messageAuthority(decrypted), 'decrypting registers the authority record');
  assert.equal(h.context.attachMessageEncryptionMetadata(row, decrypted), true,
    'same message, same ciphertext: upgrade is allowed');
  assert.equal(row.rawPayload, decrypted,
    'the authoritative original object replaces the raw envelope');
  assert.equal(row.algorithm, V3);
  assert.ok(h.auth.messageAuthority(row.rawPayload), 'authority reachable through the row');
});

test('R4: upgrade refuses mismatched identity fields', async () => {
  const h = fixture([{ id: 45, sender: 3, text: 'x' }]);
  const row = h.context.messages[0];
  const raw = v3Envelope().data;
  assert.equal(h.context.attachMessageEncryptionMetadata(row, raw), true);
  const decrypted = v3Envelope().data;
  await h.context.decryptConversationPayload(decrypted, { id: 6, type: 'single' });

  const authedCandidate = overrides => {
    const candidate = v3Envelope(overrides).data;
    h.authorityMap.set(candidate, { status: 'normal', warnings: [] });
    return candidate;
  };
  const expectRefused = (candidate, label) => {
    assert.equal(h.context.attachMessageEncryptionMetadata(row, candidate), false, label);
    assert.equal(row.rawPayload, raw, 'raw envelope kept after refusal: ' + label);
    assert.equal(row.algorithm, V3);
  };
  expectRefused(authedCandidate({ body_ciphertext: 'T1hU=' }), 'different body_ciphertext');
  expectRefused(authedCandidate({ sender_id: 8 }), 'different sender');
  expectRefused(authedCandidate({ conversation_id: 7 }), 'different conversation');
  expectRefused(authedCandidate({ algorithm: 'AES-256-GCM' }), 'different algorithm');
  expectRefused(authedCandidate({ message_id: 46 }), 'different server id');
  expectRefused(authedCandidate({ group_id: 9, conversation_id: undefined }), 'single vs group envelope');
});

test('R4: upgrade requires a real authority record on the new object', () => {
  const h = fixture([{ id: 45, sender: 3, text: 'x' }]);
  const row = h.context.messages[0];
  const raw = v3Envelope().data;
  assert.equal(h.context.attachMessageEncryptionMetadata(row, raw), true);
  // Same message, same ciphertext, but never decrypted: no upgrade, no overwrite.
  assert.equal(h.context.attachMessageEncryptionMetadata(row, v3Envelope().data), false);
  assert.equal(row.rawPayload, raw);
});

test('R4: upgrade never overwrites authenticated, failed, recalled or deleted rows', async () => {
  const h = fixture([{ id: 45, sender: 3, text: 'x' }]);
  const row = h.context.messages[0];
  const raw = v3Envelope().data;
  assert.equal(h.context.attachMessageEncryptionMetadata(row, raw), true);

  const makeAuthed = async () => {
    const p = v3Envelope().data;
    await h.context.decryptConversationPayload(p, { id: 6, type: 'single' });
    return p;
  };

  const authed = await makeAuthed();
  assert.equal(h.context.attachMessageEncryptionMetadata(row, authed), true);
  const secondAuthed = await makeAuthed();
  assert.equal(h.context.attachMessageEncryptionMetadata(row, secondAuthed), false,
    'an already-authenticated row is never overwritten');
  assert.equal(row.rawPayload, authed, 'the first authenticated object stays attached');

  const failedRow = { id: 46, sender: 3, text: '[decrypt failed]', decryptError: true,
    decryptErrorCode: 'sender_auth_failed' };
  const failedRaw = v3Envelope({ message_id: 46 }).data;
  assert.equal(h.context.attachMessageEncryptionMetadata(failedRow, failedRaw), true);
  const failedAuthed = v3Envelope({ message_id: 46 }).data;
  h.authorityMap.set(failedAuthed, { status: 'normal', warnings: [] });
  assert.equal(h.context.attachMessageEncryptionMetadata(failedRow, failedAuthed), false,
    'a failed row keeps its retryable envelope');
  assert.equal(failedRow.rawPayload, failedRaw);

  assert.equal(h.context.attachMessageEncryptionMetadata(
    { id: 47, text: 'x', isRecalled: true }, v3Envelope({ message_id: 47 }).data), false,
    'no backfill onto a recalled row');
  assert.equal(h.context.attachMessageEncryptionMetadata(
    { id: 48, text: 'x', isDeleted: true }, v3Envelope({ message_id: 48 }).data), false,
    'no backfill onto a deleted row');
});
