// M0 E2EE Security Regression Suite (v12 Frozen Spec)
//
// Verifies:
// 1. Multi-account isolation for peer trust (`u:{uid}:ichat_peer_identity:{peer}`),
//    public-key caches (`u:{uid}:ichat_e2ee_*_public_key_cache`), and drafts (`u:{uid}:ichat_drafts`),
//    strictly ensuring legacy unscoped `ichat_peer_identity:*` is NEVER promoted into a switched account.
// 2. Formal per-member fingerprint verification in groups (zero bulk blind-trust).
// 3. Unified HPKE-Auth message & attachment (`unwrapFileKey`) trust enforcement,
//    preserving historical v1 decryption and forwarding.
// 4. Live group decrypt-failure placeholder rendering, single-counted unread,
//    and in-place re-decryption via `verifyAndRetryPeerKeyMessages`.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const { test } = require('node:test');

const root = path.resolve(__dirname, '../../..');

function read(rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');
}

function bytesToBase64(bytes) {
  return Buffer.from(bytes).toString('base64');
}

async function createIdentity(userId, keyVersion = 1) {
  const pair = await webcrypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits']
  );
  const spki = await webcrypto.subtle.exportKey('spki', pair.publicKey);
  const fingerprint = Buffer.from(await webcrypto.subtle.digest('SHA-256', spki)).toString('hex').toUpperCase();
  return {
    local: {
      user_id: String(userId),
      key_version: keyVersion,
      identity_public_key: bytesToBase64(spki),
      private_key: await webcrypto.subtle.exportKey('jwk', pair.privateKey),
    },
    server: {
      user_id: userId,
      identity_public_key: bytesToBase64(spki),
      key_fingerprint: fingerprint,
      algorithm: 'ECDH-P256',
      key_version: keyVersion,
    },
  };
}

function createSharedBrowserContext(storage, localRecordRef, serverKeys, privateKeysByUser) {
  async function importPrivateKey(jwk) {
    return webcrypto.subtle.importKey(
      'jwk',
      jwk,
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      ['deriveBits']
    );
  }
  const context = {
    TextDecoder,
    TextEncoder,
    URL,
    CustomEvent: function CustomEvent(type, init) {
      return { type, detail: init && init.detail };
    },
    atob: v => Buffer.from(v, 'base64').toString('binary'),
    btoa: v => Buffer.from(v, 'binary').toString('base64'),
    encodeURIComponent,
    console,
    document: { cookie: '' },
    crypto: webcrypto,
    dispatchEvent: () => true,
    localStorage: {
      getItem: k => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: k => storage.delete(k),
    },
    fetch: async (url, options = {}) => {
      if (/\/api\/keys\/batch\//.test(url)) {
        const body = JSON.parse(options.body || '{}');
        const keys = (body.user_ids || []).map(uid => {
          const list = serverKeys.get(Number(uid)) || [];
          return list[list.length - 1] || null;
        }).filter(Boolean);
        return { ok: true, status: 200, json: async () => ({ keys }) };
      }
      const match = url.match(/\/api\/keys\/(\d+)\/(?:(\d+)\/)?/);
      if (match) {
        const uid = Number(match[1]);
        const ver = match[2] ? Number(match[2]) : null;
        const list = serverKeys.get(uid) || [];
        const key = ver === null ? list[list.length - 1] : list.find(k => k.key_version === ver);
        return key
          ? { ok: true, status: 200, json: async () => ({ key }) }
          : { ok: false, status: 404, json: async () => ({ error: 'public_key_not_found' }) };
      }
      throw new Error('Unexpected fetch: ' + url);
    },
  };
  context.window = context;
  context.iChatKeyManager = {
    loadCurrentRecord: () => localRecordRef.value,
    getCurrentPrivateKey: async keyVersion => {
      const rec = localRecordRef.value;
      if (!rec) return null;
      const map = privateKeysByUser.get(Number(rec.user_id));
      if (!map) return null;
      const ver = Number(keyVersion || rec.key_version);
      return map.has(ver) ? importPrivateKey(map.get(ver)) : null;
    },
  };
  vm.runInNewContext(read('static/js/authenticated-e2ee.js'), context);
  vm.runInContext(read('static/js/private-chat-e2ee.js'), context);
  vm.runInContext(read('static/js/group-chat-e2ee.js'), context);
  return context;
}

function extractFunction(source, name) {
  let start = -1;
  for (const prefix of ['async function ' + name + '(', 'function ' + name + '(']) {
    const idx = source.indexOf(prefix);
    if (idx !== -1) {
      start = idx;
      break;
    }
  }
  assert.notEqual(start, -1, 'Expected function ' + name + ' in chat.js');
  const openParen = source.indexOf('(', start);
  let depth = 0;
  let cursor = openParen;
  for (; cursor < source.length; cursor += 1) {
    if (source[cursor] === '(') depth += 1;
    else if (source[cursor] === ')') {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  const bodyStart = source.indexOf('{', cursor);
  depth = 0;
  for (let i = bodyStart; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  assert.fail('Unbalanced braces for ' + name);
}

test('M0-1: legacy unscoped ichat_peer_identity:* never leaks or promotes on account switch', async () => {
  const alice = await createIdentity(1, 1);
  const bob = await createIdentity(2, 1);
  const carol = await createIdentity(3, 1);
  const storage = new Map();

  // Simulate legacy pre-M0 browser state left behind by Account A (Alice)
  storage.set('ichat_peer_identity:2', JSON.stringify({
    user_id: 2,
    versions: { 1: bob.server.key_fingerprint },
  }));

  const serverKeys = new Map([
    [1, [alice.server]],
    [2, [bob.server]],
    [3, [carol.server]],
  ]);
  const privMap = new Map([
    [1, new Map([[1, alice.local.private_key]])],
    [2, new Map([[1, bob.local.private_key]])],
    [3, new Map([[1, carol.local.private_key]])],
  ]);

  const localRef = { value: alice.local };
  const browser = createSharedBrowserContext(storage, localRef, serverKeys, privMap);

  // Account A (Alice) explicitly trusts Bob v1 under u:1:ichat_peer_identity:2
  browser.iChatPrivateE2EE.trustPeerKey(bob.server);
  assert.ok(storage.has('u:1:ichat_peer_identity:2'));
  assert.equal(
    browser.iChatAuthenticatedE2EE.senderAuthWarning(
      { algorithm: browser.iChatAuthenticatedE2EE.algorithm, sender_id: 2, sender_key_version: 1 },
      1
    ),
    null,
    'Alice sees Bob v1 as verified'
  );

  // Switch same browser to Account B (Carol, user_id = 3)
  localRef.value = carol.local;
  browser.myUserId = 3;

  // CRITICAL M0 ACCEPTANCE: Neither legacy unscoped `ichat_peer_identity:2` nor Alice's
  // `u:1:ichat_peer_identity:2` may become a verified trust record for Carol!
  assert.equal(browser.iChatPrivateE2EE.loadPeerTrust(2), null);
  assert.equal(browser.iChatGroupE2EE.loadPeerTrust(2), null);
  assert.equal(
    browser.iChatAuthenticatedE2EE.senderAuthWarning(
      { algorithm: browser.iChatAuthenticatedE2EE.algorithm, sender_id: 2, sender_key_version: 1 },
      3
    ),
    'historical_key',
    'Switched account must NOT treat legacy unscoped or Account A trust as verified'
  );

  // Carol trusts Bob v2: must write only u:3:... without touching u:1:...
  const bobV2 = await createIdentity(2, 2);
  serverKeys.get(2).push(bobV2.server);
  browser.iChatPrivateE2EE.trustPeerKey(bobV2.server);
  assert.ok(storage.has('u:3:ichat_peer_identity:2'));
  assert.equal(JSON.parse(storage.get('u:1:ichat_peer_identity:2')).versions['2'], undefined);
  assert.equal(JSON.parse(storage.get('u:3:ichat_peer_identity:2')).versions['1'], undefined);
  assert.equal(JSON.parse(storage.get('u:3:ichat_peer_identity:2')).versions['2'], bobV2.server.key_fingerprint);

  // Public key caches must also stay strictly partitioned per account
  assert.ok(storage.has('u:1:ichat_e2ee_public_key_cache'));
  assert.ok(storage.has('u:3:ichat_e2ee_public_key_cache'));
  assert.equal(storage.has('ichat_e2ee_public_key_cache'), false);
});

test('M0-1b: drafts storage key is strictly isolated per account', () => {
  const chatSource = read('static/js/chat.js') + '\n' + read('static/js/services/drafts.js') + '\n' + read('static/js/services/chat-sync.js') + '\n' + read('static/js/services/chat-send.js') + '\n' + read('static/js/components/chat-bubbles.js');
  const code = [
    'const CHAT_DRAFTS_STORAGE_KEY = "ichat_drafts";',
    extractFunction(chatSource, 'getDraftsStorageKey'),
    extractFunction(chatSource, 'readChatDrafts'),
    extractFunction(chatSource, 'writeChatDrafts'),
    extractFunction(chatSource, 'getConversationDraft'),
    extractFunction(chatSource, 'setConversationDraft'),
  ].join('\n');

  const secureKvCache = {};
  const ctx = vm.createContext({
    myUserId: 1,
    secureKvCache,
    secureKvWrite: (key, val) => { secureKvCache[key] = val; },
  });
  vm.runInContext(code, ctx);

  ctx.setConversationDraft(42, 'Alice private draft');
  assert.equal(ctx.getConversationDraft(42), 'Alice private draft');
  assert.ok(secureKvCache['u:1:ichat_drafts']);

  // Switch account to user 3
  ctx.myUserId = 3;
  assert.equal(ctx.getConversationDraft(42), '', 'Account B must not read Account A drafts');
  ctx.setConversationDraft(42, 'Carol private draft');
  assert.equal(ctx.getConversationDraft(42), 'Carol private draft');

  // Switch back to user 1
  ctx.myUserId = 1;
  assert.equal(ctx.getConversationDraft(42), 'Alice private draft');
});

test('M0-2: group key rotation prompts individually per member and never bulk blind-trusts', async () => {
  const alice = await createIdentity(1, 1);
  const bobV1 = await createIdentity(2, 1);
  const bobV2 = await createIdentity(2, 2);
  const carolV1 = await createIdentity(3, 1);
  const carolV2 = await createIdentity(3, 2);

  const storage = new Map();
  const serverKeys = new Map([
    [1, [alice.server]],
    [2, [bobV1.server, bobV2.server]],
    [3, [carolV1.server, carolV2.server]],
  ]);
  const privMap = new Map([
    [1, new Map([[1, alice.local.private_key]])],
  ]);
  const localRef = { value: alice.local };
  const browser = createSharedBrowserContext(storage, localRef, serverKeys, privMap);

  // Alice previously trusted Bob v1 and Carol v1
  browser.iChatGroupE2EE.trustPeerKey(bobV1.server);
  browser.iChatGroupE2EE.trustPeerKey(carolV1.server);

  const chatSource = read('static/js/chat.js') + '\n' + read('static/js/services/drafts.js') + '\n' + read('static/js/services/chat-sync.js') + '\n' + read('static/js/services/chat-send.js') + '\n' + read('static/js/components/chat-bubbles.js');
  const helperCode = [
    extractFunction(chatSource, 'groupKeyFromPeerKeyError'),
    extractFunction(chatSource, 'encryptGroupMessageWithTrustRetry'),
  ].join('\n');

  const prompted = [];
  let decisions = [true, false]; // Accept Bob, reject Carol
  const ctx = vm.createContext({
    window: browser,
    conversationsById: { 77: { id: 77, type: 'group', name: 'SecTeam', membership_version: 1 } },
    confirmRotatedPeerFingerprint: async key => {
      prompted.push({ user_id: key.user_id, key_version: key.key_version, fp: key.key_fingerprint });
      return decisions.shift();
    },
  });
  vm.runInContext(helperCode, ctx);

  // Must prompt for Bob AND Carol separately; declining Carol must abort encryption
  await assert.rejects(
    () => ctx.encryptGroupMessageWithTrustRetry({
      plaintext: 'hello group',
      groupId: 77,
      membershipVersion: 1,
      memberIds: [1, 2, 3],
    }),
    err => err.code === 'peer_key_changed' && Number(err.user_id) === 3
  );
  assert.equal(prompted.length, 2, 'must prompt once per rotated member, never bulk-trust');
  assert.equal(prompted[0].user_id, 2);
  assert.equal(prompted[1].user_id, 3);
  assert.equal(browser.iChatGroupE2EE.loadPeerTrust(2).versions['2'], bobV2.server.key_fingerprint);
  assert.equal(browser.iChatGroupE2EE.loadPeerTrust(3).versions['2'], undefined, 'declined member stays untrusted');

  // Now approving Carol allows encryption to succeed
  decisions = [true];
  const encrypted = await ctx.encryptGroupMessageWithTrustRetry({
    plaintext: 'hello group',
    groupId: 77,
    membershipVersion: 1,
    memberIds: [1, 2, 3],
  });
  assert.equal(encrypted.recipients.length, 3);
  assert.equal(prompted.length, 3);
});

test('M0-3: HPKE attachment unwrapFileKey enforces peer_key_changed identically to messages while keeping v1 history', async () => {
  const alice = await createIdentity(1, 1);
  const bobV1 = await createIdentity(2, 1);
  const bobV2 = await createIdentity(2, 2);

  const serverKeys = new Map([
    [1, [alice.server]],
    [2, [bobV1.server, bobV2.server]],
  ]);
  const privMap = new Map([
    [1, new Map([[1, alice.local.private_key]])],
    [2, new Map([[1, bobV1.local.private_key], [2, bobV2.local.private_key]])],
  ]);

  const aliceBrowser = createSharedBrowserContext(new Map(), { value: alice.local }, serverKeys, privMap);
  const bobRef = { value: bobV1.local };
  const bobBrowser = createSharedBrowserContext(new Map(), bobRef, serverKeys, privMap);

  // Alice trusts Bob v1
  aliceBrowser.iChatPrivateE2EE.trustPeerKey(bobV1.server);

  const fileKey1 = webcrypto.getRandomValues(new Uint8Array(32));
  const fileKey2 = webcrypto.getRandomValues(new Uint8Array(32));

  // Bob v1 wraps a private & group file key
  const privWrapV1 = await bobBrowser.iChatPrivateE2EE.wrapFileKey(fileKey1, 501, 1, { receiver_key_version: 1 });
  const grpWrapV1 = await bobBrowser.iChatGroupE2EE.wrapFileKey(fileKey1, 502, 1, { receiver_key_version: 1, membership_version: 1 });

  // Bob rotates to v2 and wraps new file keys
  bobRef.value = bobV2.local;
  const privWrapV2 = await bobBrowser.iChatPrivateE2EE.wrapFileKey(fileKey2, 503, 1, { receiver_key_version: 1 });
  const grpWrapV2 = await bobBrowser.iChatGroupE2EE.wrapFileKey(fileKey2, 504, 1, { receiver_key_version: 1, membership_version: 1 });

  // Alice MUST reject untrusted Bob v2 attachments (both private & group) with peer_key_changed
  await assert.rejects(
    () => aliceBrowser.iChatPrivateE2EE.unwrapFileKey(privWrapV2, 503, 1, 2),
    err => err.code === 'peer_key_changed' && err.key && err.key.key_version === 2
  );
  await assert.rejects(
    () => aliceBrowser.iChatGroupE2EE.unwrapFileKey(grpWrapV2, 504, 1, 2),
    err => err.code === 'peer_key_changed' && err.key && err.key.key_version === 2
  );

  // After Alice explicitly verifies & trusts Bob v2, BOTH v2 and historical v1 attachments unwrap cleanly
  aliceBrowser.iChatPrivateE2EE.trustPeerKey(bobV2.server);
  assert.deepEqual(Buffer.from(await aliceBrowser.iChatPrivateE2EE.unwrapFileKey(privWrapV2, 503, 1, 2)), Buffer.from(fileKey2));
  assert.deepEqual(Buffer.from(await aliceBrowser.iChatGroupE2EE.unwrapFileKey(grpWrapV2, 504, 1, 2)), Buffer.from(fileKey2));
  assert.deepEqual(Buffer.from(await aliceBrowser.iChatPrivateE2EE.unwrapFileKey(privWrapV1, 501, 1, 2)), Buffer.from(fileKey1));
  assert.deepEqual(Buffer.from(await aliceBrowser.iChatGroupE2EE.unwrapFileKey(grpWrapV1, 502, 1, 2)), Buffer.from(fileKey1));
});

test('M0-4: live group decrypt failure renders placeholder, supports in-place re-decrypt, and counts background unread once', async () => {
  const chatSource = read('static/js/chat.js') + '\n' + read('static/js/services/drafts.js') + '\n' + read('static/js/services/chat-sync.js') + '\n' + read('static/js/services/chat-send.js') + '\n' + read('static/js/components/chat-bubbles.js');
  const code = [
    extractFunction(chatSource, 'isPlainSystemMessage'),
    extractFunction(chatSource, 'isLegacyMessageEnvelope'),
    extractFunction(chatSource, 'canDecryptMessagePayload'),
    extractFunction(chatSource, 'isPositiveIntegerValue'),
    extractFunction(chatSource, 'decryptFailureLabel'),
    extractFunction(chatSource, 'groupKeyFromPeerKeyError'),
    extractFunction(chatSource, 'applyDecryptedPlaceholder'),
    extractFunction(chatSource, 'retryFailedDecrypt'),
    extractFunction(chatSource, 'verifyAndRetryPeerKeyMessages'),
    'const messageMutations = new Map(), readTimers = new Map();',
    extractFunction(chatSource, 'readExpired'),
    extractFunction(chatSource, 'consumeTerminalMessage'),
    extractFunction(chatSource, 'mergeOutgoingEcho'),
    extractFunction(chatSource, 'handleGroupMessageReceived'),
  ].join('\n');

  let trustBobV2 = false;
  const bobV2Key = { user_id: 2, key_version: 2, key_fingerprint: 'AABBCCDD' };
  const appended = [];
  const patched = [];
  const previews = [];
  const bgSeen = new Set();
  const bgUnread = new Set();
  const activeConv = { id: 7, type: 'group', name: 'Core', unread: 0 };
  const bgConv = { id: 8, type: 'group', name: 'BgGroup', unread: 0 };

  const ctx = vm.createContext({
    console,
    Date,
    currentLanguage: 'zh',
    myUserId: 1,
    activeChatId: 7,
    messages: [],
    pendingOutgoingMessages: {},
    conversationsById: { 7: activeConv, 8: bgConv },
    sendReadReceipts: () => {},
    ChatConnection: {
      timelineInsertIndex: arr => arr.length,
      repositionMessageRow: () => {},
    },
    formatClockTime: () => '12:00',
    getGroupMemberInfo: () => ({ display_name: 'Bob' }),
    messageSenderAuthWarning: () => null,
    senderAuthWarningLabel: w => String(w),
    appendMessageElement: m => appended.push(m),
    tagLastMessageRow: () => {},
    patchMessageRowInPlace: m => patched.push(m),
    scrollToBottom: () => {},
    updateSidebarPreview: (conv, preview) => previews.push({ convId: conv.id, preview }),
    notifyIncomingChatMessage: () => {},
    backgroundSeen: (cid, mid) => bgSeen.has(`${cid}:${mid}`),
    backgroundMark: (cid, mid) => bgSeen.add(`${cid}:${mid}`),
    backgroundUnreadMarked: (cid, mid) => bgUnread.has(`${cid}:${mid}`),
    backgroundMarkUnread: (cid, mid) => bgUnread.add(`${cid}:${mid}`),
    document: { getElementById: () => null },
    confirmRotatedPeerFingerprint: async () => true,
    window: null,
  });
  ctx.window = ctx;
  ctx.iChatAuthenticatedE2EE = { algorithm: 'HPKE-Auth-P256-HKDF-SHA256-AES256GCM' };
  ctx.iChatPrivateE2EE = { trustPeerKey: () => { trustBobV2 = true; } };
  ctx.iChatGroupE2EE = {
    trustPeerKey: () => { trustBobV2 = true; },
    decryptGroupMessage: async () => {
      if (!trustBobV2) {
        const err = new Error('peer key changed');
        err.code = 'peer_key_changed';
        err.key_change_reason = 'new_key_version';
        err.key = bobV2Key;
        throw err;
      }
      return 'decrypted after verification';
    },
  };
  vm.runInContext(code, ctx);

  // 1) Active group receives decrypt-failed message -> renders placeholder with verify metadata
  const appliedActive = await ctx.handleGroupMessageReceived({
    group_id: 7,
    message_id: 301,
    sender_id: 2,
    sender_name: 'Bob',
    algorithm: 'HPKE-Auth-P256-HKDF-SHA256-AES256GCM',
  });
  assert.equal(appliedActive, false);
  assert.equal(ctx.messages.length, 1);
  assert.equal(ctx.messages[0].decryptError, true);
  assert.equal(ctx.messages[0].decryptErrorCode, 'peer_key_changed');
  assert.deepEqual(ctx.messages[0].decryptErrorKey, bobV2Key);
  assert.equal(appended.length, 1);
  assert.equal(previews.at(-1).preview, 'Encrypted message');

  // 2) User clicks "核对新指纹" -> verifies & re-decrypts in-place!
  const recovered = await ctx.verifyAndRetryPeerKeyMessages(ctx.messages[0]);
  assert.equal(recovered, true);
  assert.equal(ctx.messages[0].decryptError, false);
  assert.equal(ctx.messages[0].text, 'decrypted after verification');
  assert.equal(previews.at(-1).preview, 'decrypted after verification');

  // 3) Background group decrypt failure updates sidebar & increments unread ONCE (even on sync retries)
  trustBobV2 = false;
  const bgPayload = {
    group_id: 8,
    message_id: 401,
    sender_id: 2,
    sender_name: 'Bob',
    algorithm: 'HPKE-Auth-P256-HKDF-SHA256-AES256GCM',
  };
  assert.equal(await ctx.handleGroupMessageReceived(bgPayload), false);
  assert.equal(bgConv.unread, 1);
  assert.equal(bgSeen.has('8:401'), false, 'failed decrypt must stay eligible for sync retry');
  assert.equal(previews.at(-1).preview, 'Encrypted message');

  // Sync retry still failing must NOT double-increment unread
  assert.equal(await ctx.handleGroupMessageReceived(bgPayload, { source: 'sync' }), false);
  assert.equal(bgConv.unread, 1);

  // Sync retry after trust succeeds, marks seen, updates preview, and still does NOT double-count unread
  trustBobV2 = true;
  assert.equal(await ctx.handleGroupMessageReceived(bgPayload, { source: 'sync' }), true);
  assert.equal(bgSeen.has('8:401'), true);
  assert.equal(bgConv.unread, 1);
  assert.equal(previews.at(-1).preview, 'decrypted after verification');
});
