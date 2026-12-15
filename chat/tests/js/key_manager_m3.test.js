const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');
const { test } = require('node:test');

global.window = { crypto: webcrypto };
const script = { dataset: { currentUserId: '42' } };
global.document = { getElementById: () => script, cookie: '' };
require('../../../static/js/cross-signing');
require('../../../static/js/key-manager');
const C = window.iChatCrossSigning;
const KM = window.iChatKeyManager;
const uid = '42';
const ec = { name: 'ECDH', namedCurve: 'P-256' };

require('../../../static/js/key-vault');
const V = window.iChatKeyVault;

function storageFixture() {
  const data = new Map();
  return {
    getItem: key => data.get(key) || null,
    setItem: (key, value) => data.set(key, value),
    removeItem: key => data.delete(key)
  };
}

// Model the IndexedDB request lifecycle and structured clone. Tests exercise
// the key-manager's actual onupgradeneeded cursor and its v2 readers/writers.
function databaseFixture(initialVersion, initialEntries) {
  const data = new Map(initialEntries);
  let version = initialVersion;
  let opens = 0;

  function transaction() {
    const tx = {};
    let pending = 0;
    const finish = () => {
      if (!pending) setImmediate(() => { if (!pending) tx.oncomplete?.(); });
    };
    function perform(worker) {
      pending++;
      const req = {};
      setImmediate(() => {
        req.result = worker();
        req.onsuccess?.();
        pending--;
        finish();
      });
      return req;
    }
    const store = {
      get: key => perform(() => structuredClone(data.get(key))),
      put: (value, key) => perform(() => data.set(key, structuredClone(value))),
      add: (value, key) => perform(() => {
        assert(!data.has(key));
        data.set(key, structuredClone(value));
      }),
      delete: key => perform(() => data.delete(key)),
      openCursor: () => {
        const req = {};
        const entries = [...data.keys()];
        let index = 0;
        const next = () => {
          if (index === entries.length) {
            req.result = null;
            req.onsuccess?.();
            pending--;
            finish();
            return;
          }
          const key = entries[index++];
          req.result = { key, value: structuredClone(data.get(key)), continue: () => setImmediate(next),
            delete: () => perform(() => data.delete(key)) };
          req.onsuccess?.();
        };
        pending++;
        setImmediate(next);
        return req;
      }
    };
    tx.objectStore = () => store;
    finish();
    return tx;
  }
  const factory = {
    open(name, requestedVersion) {
      assert.equal(name, 'ichat-e2ee-keys');
      assert.equal(requestedVersion, 2);
      opens++;
      const db = {
        close() {},
        createObjectStore() {},
        objectStoreNames: { contains: () => version > 0 },
        transaction
      };
      const req = { result: db };
      setImmediate(() => {
        if (version === requestedVersion) return req.onsuccess();
        req.transaction = transaction();
        req.transaction.oncomplete = () => {
          version = requestedVersion;
          req.onsuccess();
        };
        req.onupgradeneeded({ oldVersion: version });
      });
      return req;
    }
  };
  return { factory, data, get opens() { return opens; } };
}

async function identity(version) {
  const record = await KM.generateCompatibility(uid);
  const key = await webcrypto.subtle.importKey('jwk', record.private_key, ec, false, ['deriveBits']);
  return { key, record: { ...record, key_version: version }, server: {
    user_id: Number(uid), key_version: version, algorithm: record.algorithm,
    identity_public_key: record.identity_public_key, key_fingerprint: record.key_fingerprint,
    is_active: false
  } };
}

async function sameKey(actual, expected) {
  assert(actual);
  assert.equal(actual.extractable, false);
  const probe = await webcrypto.subtle.generateKey(ec, false, ['deriveBits']);
  const params = { name: 'ECDH', public: probe.publicKey };
  assert.deepEqual(await webcrypto.subtle.deriveBits(params, actual, 256),
    await webcrypto.subtle.deriveBits(params, expected, 256));
}

function resetFixture(entries, version = 2) {
  const db = databaseFixture(version, entries);
  global.indexedDB = db.factory;
  global.localStorage = storageFixture();
  global.sessionStorage = storageFixture();
  return db;
}

test('Android migrates a pending backup to native protection and preserves one-time export', async () => {
  resetFixture([]);
  const { record, server } = await identity(3);
  const name = 'ichat_identity_key_pending_backup:' + uid;
  sessionStorage.setItem(name, JSON.stringify(record));
  let wrapped;
  window.iChatAndroidKeyStore = {
    async encrypt(id, aad, value) {
      assert.equal(id, uid);
      assert.equal(C.from64(value).length, 32);
      wrapped = { aad, value };
      return 'opaque';
    },
    async decrypt(id, aad, value) {
      assert.equal(id, uid);
      assert.equal(value, 'opaque');
      assert.equal(aad, wrapped.aad);
      return wrapped.value;
    }
  };
  try {
    await KM.migrateCompatibility(uid, [server]);
    const raw = sessionStorage.getItem(name);
    assert.ok(raw.startsWith('android:v1:'));
    assert.ok(!raw.includes(record.private_key.d) && !raw.includes(wrapped.value));
    const result = await KM.migrateCompatibility(uid, [server]);
    assert.equal(result.roaming[3].key_fingerprint, record.key_fingerprint);
    let clicked = false;
    document.createElement = () => ({ click() { clicked = true; } });
    await KM.exportBackup();
    assert.ok(clicked);
    assert.equal(sessionStorage.getItem(name), null);
  } finally {
    delete document.createElement;
    delete window.iChatAndroidKeyStore;
  }
});

test('Windows preserves the only pending backup across failed preview and export, then retries', async () => {
  resetFixture([]);
  const { record, server } = await identity(3);
  server.is_active = true;
  const name = 'ichat_identity_key_pending_backup:' + uid;
  const original = JSON.stringify(record);
  sessionStorage.setItem(name, original);
  let available = false;
  const protectedRecords = new Map();
  window.iChatDesktop = { secureStorage: {
    isAvailable: async () => available,
    async encrypt(value) { protectedRecords.set('opaque', value); return 'opaque'; },
    async decrypt(value) { return protectedRecords.get(value); }
  } };
  try {
    await assert.rejects(KM.migrateCompatibility(uid, [server], { preview: true }), /Retry backup migration/);
    assert.ok(sessionStorage.getItem(name) === original);
    await assert.rejects(KM.exportBackup(), /Retry backup migration/);
    assert.ok(sessionStorage.getItem(name) === original);
    available = true;
    const preview = await KM.migrateCompatibility(uid, [server], { preview: true });
    assert.equal(preview.path, 'a');
    assert.equal(sessionStorage.getItem(name), 'enc:opaque');
    const result = await KM.migrateCompatibility(uid, [server]);
    assert.equal(result.roaming[3].key_fingerprint, record.key_fingerprint);
    document.createElement = () => ({ click() {} });
    await KM.exportBackup();
    assert.equal(sessionStorage.getItem(name), null);
  } finally {
    delete document.createElement;
    delete window.iChatDesktop;
  }
});

test('first import protects the backup before registration and rolls back if registration fails', async () => {
  const { record, server } = await identity(3);
  const db = resetFixture([]);
  const slot = 'ichat_identity_key_pending_backup:42';
  const previousFetch = global.fetch;
  const file = { text: async () => JSON.stringify(record) };
  let posts = 0, wraps = 0;
  global.fetch = async (path, options) => {
    if (path === '/api/keys/fingerprints/') return { ok: true, json: async () => ({ user_id: 42, keys: [] }) };
    assert.equal(options.method, 'POST');
    assert.ok(sessionStorage.getItem(slot).startsWith('android:v1:'));
    if (++posts === 1) return { status: 409, ok: false };
    return { ok: true, json: async () => ({ key: { ...server, key_version: 1 } }) };
  };
  window.Capacitor = { getPlatform: () => 'android' };
  try {
    await assert.rejects(KM.importBackup(file), { code: 'android_keystore_unavailable' });
    assert.equal(posts, 0);
    window.iChatAndroidKeyStore = { async encrypt() { wraps++; return 'opaque'; }, decrypt() {} };
    await assert.rejects(KM.importBackup(file), /already has/);
    assert.equal(sessionStorage.getItem(slot), null);
    assert.ok(!db.data.has(uid));
    assert.equal((await KM.importBackup(file)).key_version, 1);
    assert.ok(db.data.has(uid + ':v1') && !db.data.has(uid + ':v3'));
    assert.equal(posts, 2);
    assert.equal(wraps, 2);
  } finally {
    global.fetch = previousFetch;
    delete window.Capacitor;
    delete window.iChatAndroidKeyStore;
  }
});

test('Android failed import and rotation preserve the prior public record, backup and key slots', async () => {
  const [old, next] = await Promise.all([identity(2), identity(3)]);
  next.server.is_active = true;
  const db = resetFixture([[uid, old.key], [uid + ':v2', old.key]]);
  const { private_key, ...publicRecord } = old.record;
  localStorage.setItem('ichat_identity_key:42', JSON.stringify(publicRecord));
  const slot = 'ichat_identity_key_pending_backup:42';
  sessionStorage.setItem(slot, 'existing');
  const previousFetch = global.fetch;
  global.fetch = async () => ({ ok: true, json: async () => ({ user_id: 42, keys: [next.server] }) });
  window.Capacitor = { getPlatform: () => 'android' };
  try {
    await assert.rejects(KM.importBackup({ text: async () => JSON.stringify(next.record) }),
      { code: 'android_keystore_unavailable' });
    await assert.rejects(KM.resetIdentityKey(), { code: 'android_keystore_unavailable' });
    assert.equal(KM.loadCurrentRecord().key_version, 2);
    assert.equal(sessionStorage.getItem(slot), 'existing');
    await sameKey(db.data.get(uid), old.key);
    await sameKey(db.data.get(uid + ':v2'), old.key);
    assert.ok(!db.data.has(uid + ':v3') && !db.data.has('u:42:legacy:v3'));
  } finally {
    global.fetch = previousFetch;
    delete window.Capacitor;
  }
});

test('Android without an available bridge does not fall back to web backup storage', async () => {
  const db = resetFixture([]);
  const { record, server } = await identity(3);
  localStorage.setItem('ichat_identity_key:42', JSON.stringify(record));
  window.Capacitor = { getPlatform: () => 'android' };
  try {
    await assert.rejects(KM.migrateCompatibility(uid, [server]), { code: 'android_keystore_unavailable' });
    assert.ok(!db.data.has(uid));
    assert.equal(sessionStorage.getItem('ichat_identity_key_pending_backup:42'), null);
  } finally {
    delete window.Capacitor;
  }
});

test('Android never writes a plaintext pending backup when its native bridge fails', async () => {
  resetFixture([]);
  const { record, server } = await identity(3);
  localStorage.setItem('ichat_identity_key:42', JSON.stringify(record));
  window.iChatAndroidKeyStore = { encrypt: async () => { throw Error('native unavailable'); }, decrypt() {} };
  try {
    await assert.rejects(KM.migrateCompatibility(uid, [server]), /native unavailable/);
    assert.equal(sessionStorage.getItem('ichat_identity_key_pending_backup:42'), null);
  } finally {
    delete window.iChatAndroidKeyStore;
  }
});

test('Path B upgrades all old version slots and unknown unversioned main via opaque structured clones', async () => {
  const [main, first, second, other] = await Promise.all([identity(0), identity(1), identity(8), identity(3)]);
  const db = resetFixture([
    [uid, main.key], [uid + ':v1', first.key], [uid + ':v8', second.key], ['18:v3', other.key]
  ], 1);
  const originalCrypto = window.crypto;
  window.crypto = { subtle: { exportKey: () => assert.fail('Path B must not export legacy handles') } };
  try {
    const slots = await KM.readSlots(uid, ['legacy:unversioned', 'legacy:v1', 'legacy:v8', 'legacy:v2']);
    await sameKey(slots['legacy:unversioned'], main.key);
    await sameKey(slots['legacy:v1'], first.key);
    await sameKey(slots['legacy:v8'], second.key);
    assert.equal(slots['legacy:v2'], undefined);
    await sameKey(db.data.get('u:18:legacy:v3'), other.key);
    await sameKey(await KM.getCurrentPrivateKey(), main.key);
    await sameKey(await KM.getCurrentPrivateKey(8), second.key);
  } finally {
    window.crypto = originalCrypto;
  }
});

test('Path A matches the historical fingerprint and SPKI without displacing the active key', async () => {
  const [main, active] = await Promise.all([identity(4), identity(7)]);
  active.server.is_active = true;
  const db = resetFixture([[uid, main.key], [uid + ':v7', active.key]], 1);
  const { private_key, ...publicRecord } = main.record;
  localStorage.setItem('ichat_identity_key:42', JSON.stringify({ ...publicRecord, key_version: 99 }));
  const fakeMatch = { ...main.server, key_version: 99, key_fingerprint: '0'.repeat(64) };
  const migration = await KM.migrateCompatibility(uid, [active.server, fakeMatch, main.server]);
  assert.equal(migration.active.key_version, 7);
  await sameKey(db.data.get('u:42:legacy:v4'), main.key);
  await sameKey(db.data.get('u:42:legacy:unversioned'), main.key);
  assert(!db.data.has('u:42:legacy:v99'));
  assert.equal(KM.loadCurrentRecord().key_version, 7);
  await sameKey(await KM.getCurrentPrivateKey(), active.key);
});

test('Path C validates imported versions, preserves original handles and imports without rotating the active key', async () => {
  const [initial, active] = await Promise.all([identity(1), identity(4)]);
  active.server.is_active = true;
  const db = resetFixture([[uid, active.key], [uid + ':v4', active.key], ['u:42:legacy:unversioned', active.key]]);
  global.fetch = async path => {
    assert.equal(path, '/api/keys/fingerprints/');
    return { ok: true, json: async () => ({ user_id: Number(uid), keys: [active.server, initial.server] }) };
  };
  window.iChatKeyVault = { current: () => ({
    importCompatibilityBackup: async record => {
      assert.equal(record.private_key.d, initial.record.private_key.d);
      await KM.installCompatibility(uid, active.server, { 1: initial.record });
    }
  }) };
  try {
    const result = await KM.importBackup({ text: async () => JSON.stringify(initial.record) });
    assert.equal(result.key_version, 1);
    await sameKey(await KM.getCurrentPrivateKey(1), initial.key);
    await sameKey(await KM.getCurrentPrivateKey(4), active.key);
    await sameKey(db.data.get('u:42:legacy:unversioned'), active.key);
    await sameKey(await KM.getCurrentPrivateKey(), active.key);
    assert.equal(KM.loadCurrentRecord().key_version, 4);
    assert(!KM.loadCurrentRecord().private_key);
  } finally {
    delete window.iChatKeyVault;
  }
});

test('switch preserves state, normal logout removes sealed VMK only, and public-computer cleanup is account-scoped', async () => {
  const [first, other] = await Promise.all([identity(1), identity(2)]);
  const db = resetFixture([
    [uid, first.key], [uid + ':v1', first.key], ['u:42:legacy:v1', first.key], ['u:42:legacy:unversioned', first.key],
    ['u:42:vmk_sealed', { ciphertext: 'sealed' }], ['u:42:local_kek', 'KEK'], ['u:42:device_sign', 'signing handle'],
    ['u:42:pending_device_enc', 'pending enc'], ['u:42:pending_registration', { device_id: 'pending', sealed: 'secret' }],
    ['u:18:legacy:v2', other.key], ['u:18:vmk_sealed', { ciphertext: 'other sealed' }]
  ]);
  await KM.clearAccountKeys(uid, 'switch');
  assert.equal(db.opens, 0);
  assert(db.data.has('u:42:vmk_sealed'));
  await KM.clearAccountKeys(uid, 'normal');
  assert(!db.data.has('u:42:vmk_sealed'));
  assert.equal(db.data.get('u:42:pending_registration').sealed, null);
  assert(db.data.has('u:42:pending_device_enc'));
  assert(db.data.has('u:42:device_sign'));
  await sameKey(await KM.getCurrentPrivateKey(1), first.key);
  await sameKey(db.data.get('u:42:legacy:unversioned'), first.key);
  await KM.clearAccountKeys(uid, 'public');
  assert.deepEqual([...db.data.keys()].sort(), ['u:18:legacy:v2', 'u:18:vmk_sealed']);
});

test('old device revocation leaves rotated and switched-account VMK slots intact', async () => {
  const db = resetFixture([
    ['u:42:device', { device_id: 'new-root-device' }],
    ['u:42:vmk_sealed', { epoch: 2 }],
    ['u:42:pending_registration', { device_id: 'old-root-device', sealed: { epoch: 1 } }],
    ['u:43:device', { device_id: 'switched-account' }],
    ['u:43:vmk_sealed', { epoch: 1 }]
  ]);
  const oldTab = new V.Client(uid, KM);
  const scope = { user_id: 42, device_id: 'old-root-device', session_digest: 'a'.repeat(64) };
  oldTab.bindSessionScope(scope);
  await oldTab.discardRevokedSession({ ...scope, device_invalidated: true });
  assert.deepEqual(db.data.get('u:42:vmk_sealed'), { epoch: 2 });
  assert.deepEqual(db.data.get('u:43:vmk_sealed'), { epoch: 1 });
  assert.equal(db.data.get('u:42:pending_registration').sealed, null);

  const switched = new V.Client(uid, KM);
  const switchedScope = { ...scope, device_id: 'new-root-device', session_digest: 'b'.repeat(64) };
  switched.bindSessionScope(switchedScope);
  await switched.discardRevokedSession(switchedScope);
  assert.deepEqual(db.data.get('u:42:vmk_sealed'), { epoch: 2 });
});

test('private and group legacy AES attachments use the retained unversioned key after rotation', async () => {
  require('../../../static/js/private-chat-e2ee');
  require('../../../static/js/group-chat-e2ee');
  const { subtle } = webcrypto;
  const [original, next] = await Promise.all([identity(4), identity(5)]);
  original.server.is_active = true;
  resetFixture([[uid, original.key], ['u:42:legacy:v4', original.key]]);
  await KM.installCompatibility(uid, original.server);
  await KM.migrateCompatibility(uid, [original.server]);
  const sender = await subtle.generateKey(ec, true, ['deriveBits']);
  const senderSpki = C.b64(await subtle.exportKey('spki', sender.publicKey));
  const secret = await subtle.deriveBits({ name: 'ECDH', public: sender.publicKey }, original.key, 256);
  const sourceKey = await subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
  const plaintext = new Uint8Array(32).fill(7);
  const nonce = new Uint8Array(12).fill(8);
  const aad = C.utf8('ichat-file-key-wrap-v1:19:42');
  const metadata = {
    conversation_id: 71, group_id: 71, membership_version: 3,
    sender_id: 43, receiver_id: 42, sender_key_version: 2, receiver_key_version: 4,
  };
  const modules = [
    [window.iChatPrivateE2EE, window.iChatPrivateE2EE.privateContext(metadata)],
    [window.iChatGroupE2EE, window.iChatGroupE2EE.groupContext(metadata)],
  ];
  // Use the current compatibility slot only after the original key is retained.
  await KM.installCompatibility(uid, { ...next.server, is_active: true }, { 5: next.record });
  await sameKey(await KM.getCurrentPrivateKey(), next.key);
  for (const [module, context] of modules) {
    const aes = await subtle.deriveKey({
      name: 'HKDF', hash: 'SHA-256', salt: await C.digest(C.utf8(context)), info: C.utf8('ichat-file-key-wrap-v1'),
    }, sourceKey, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
    const packed = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad }, aes, plaintext));
    const wrapped = {
      algorithm: 'AES-256-GCM', encrypted_file_key: C.b64(packed.slice(0, -16)), nonce: C.b64(nonce),
      auth_tag: C.b64(packed.slice(-16)), sender_ephemeral_public_key: senderSpki, sender_key_version: 2,
    };
    const contextMeta = { ...metadata, receiver_key_version: undefined };
    assert.deepEqual(await module.unwrapFileKey(wrapped, 19, 42, 43, contextMeta), plaintext);
    await assert.rejects(module.unwrapFileKey({ ...wrapped, receiver_key_version: 5 }, 19, 42, 43, contextMeta),
      { name: 'OperationError' });
    await assert.rejects(module.unwrapFileKey({ ...wrapped, auth_tag: C.b64(new Uint8Array(16)) }, 19, 42, 43, contextMeta),
      { name: 'OperationError' });
  }
});

test('oldest private and group attachments recover the original sender generation after both peers rotate', async () => {
  require('../../../static/js/file-transfer');
  const files = window.iChatFileTransfer;
  const [receiverBefore, receiverAfter] = await Promise.all([identity(4), identity(5)]);
  const senderBefore = await KM.generateCompatibility('43');
  const senderAfter = await KM.generateCompatibility('43');
  resetFixture([[uid, receiverBefore.key], ['u:42:legacy:v4', receiverBefore.key]]);
  await KM.installCompatibility(uid, { ...receiverBefore.server, is_active: true });
  await KM.migrateCompatibility(uid, [{ ...receiverBefore.server, is_active: true }]);
  await KM.installCompatibility(uid, { ...receiverAfter.server, is_active: true }, { 5: receiverAfter.record });
  const subtle = webcrypto.subtle;
  const oldPublic = await subtle.importKey('spki', C.from64(senderBefore.identity_public_key), ec, false, []);
  const secret = await subtle.deriveBits({ name: 'ECDH', public: oldPublic }, receiverBefore.key, 256);
  const hkdf = await subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
  const { fileKey, fileKeyBytes } = await files.generateFileKey();
  const raw = C.utf8('legacy attachment before ECDH rotation');
  const clientFileId = 'earliest-legacy';
  const chunk = await files.encryptFileChunk(raw, fileKey, clientFileId, 0);
  const meta = await files.encryptFileMetadata({ original_name: 'legacy.txt', mime_type: 'text/plain' }, fileKey, clientFileId);
  const associated = { conversation_id: 71, group_id: 71, membership_version: 3,
    sender_id: 43, receiver_id: 42, sender_key_version: 2, receiver_key_version: 4 };
  const senderRecord = (record, key_version) => ({ ...record, key_version, user_id: 43 });
  window.myUserId = 42;
  for (const [type, context] of [
    ['single', window.iChatPrivateE2EE.privateContext(associated)],
    ['group', window.iChatGroupE2EE.groupContext(associated)]
  ]) {
    const aes = await subtle.deriveKey({
      name: 'HKDF', hash: 'SHA-256', salt: await C.digest(C.utf8(context)), info: C.utf8('ichat-file-key-wrap-v1'),
    }, hkdf, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
    const nonce = webcrypto.getRandomValues(new Uint8Array(12));
    const packed = new Uint8Array(await subtle.encrypt({
      name: 'AES-GCM', iv: nonce, additionalData: C.utf8('ichat-file-key-wrap-v1:19:42')
    }, aes, fileKeyBytes));
    const wrapped = { algorithm: 'AES-256-GCM', sender_id: 43, membership_version: 3,
      encrypted_file_key: C.b64(packed.slice(0, -16)), auth_tag: C.b64(packed.slice(-16)), nonce: C.b64(nonce) };
    const metadata = { ...meta, owner_id: 43, conversation_id: 71, client_file_id: clientFileId,
      original_sender_key_version: 2, encrypted_file_key: wrapped, chunks: [{
        chunk_index: 0, offset_bytes: 0, size_bytes: chunk.ciphertext.length,
        nonce: C.b64(chunk.nonce), auth_tag: C.b64(chunk.authTag)
      }] };
    window.apiFetch = async url => { assert.equal(url, '/api/files/19/'); return metadata; };
    let historyReads = 0;
    global.fetch = async url => {
      if (url === '/api/keys/43/2/') return { ok: true, json: async () => ({ key: senderRecord(senderBefore, 2) }) };
      if (url === '/api/keys/contacts/43/fingerprints/') {
        historyReads++;
        return { ok: true, json: async () => ({ keys: [senderRecord(senderAfter, 3), senderRecord(senderBefore, 2)] }) };
      }
      assert.equal(url, '/api/files/19/download/');
      return { ok: true, arrayBuffer: async () => chunk.ciphertext.buffer };
    };
    const open = () => files.fetchAndDecryptFile(19, type);
    assert.equal(await (await open()).blob.text(), new TextDecoder().decode(raw));
    assert.equal(historyReads, 0);
    delete metadata.original_sender_key_version;
    assert.equal(await (await open()).blob.text(), new TextDecoder().decode(raw));
    assert.equal(historyReads, 1);
    wrapped.auth_tag = C.b64(new Uint8Array(16));
    await assert.rejects(open(), { name: 'OperationError' });
  }
});
