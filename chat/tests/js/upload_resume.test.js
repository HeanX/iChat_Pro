'use strict';
/**
 * Persistent encrypted upload resume (upload-resume.js + the upload portions
 * of file-transfer.js), exercised against the shipped code inside a vm
 * sandbox with a fake IndexedDB and a fake upload server that mirrors the
 * semantics of chat/views.py 5.1–5.5 (idempotent create, chunk store,
 * complete-time hash verification, cancel).
 *
 * Covered requirements:
 *  1. Resume after a page reload by re-selecting the IDENTICAL file — the
 *     full-file SHA-256 digest is verified before any stored key is reused.
 *  2. Reuse preserves client_file_id, metadata ciphertext, the file key and
 *     the per-chunk nonces, so server-stored chunks stay valid and locally
 *     re-encrypted chunks are byte-identical (proven by the fake server's
 *     merge hash and by decrypting chunks back to plaintext).
 *  3. Chunks the server already stored are skipped, not re-uploaded.
 *  4. The resume record is cleared on completion and on cancel, and expires.
 *  5. Records are scoped per user id and per browsing session (epoch).
 *  6. Nothing sensitive is stored at rest: the file key lives in IndexedDB as
 *     a NON-extractable CryptoKey (exportKey throws) plus a copy wrapped
 *     under a second non-extractable wrap key; raw key bytes and plaintext
 *     file bytes never appear in the record.
 *  7. User-visible progress notes and resume guidance.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { webcrypto, createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '../../..');
const uploadResumeSource = fs.readFileSync(path.join(root, 'static/js/upload-resume.js'), 'utf8');
const fileTransferSource = fs.readFileSync(path.join(root, 'static/js/file-transfer.js'), 'utf8');

// ── Fake IndexedDB (just enough surface for upload-resume.js) ──────────────

class FakeRequest {
  constructor() {
    this.result = undefined;
    this.error = undefined;
    this.onsuccess = null;
    this.onerror = null;
    this.onupgradeneeded = null;
  }
  settle(result, error) {
    this.result = result;
    this.error = error;
    if (error) {
      if (this.onerror) this.onerror({ target: this });
      return;
    }
    if (this.onsuccess) this.onsuccess({ target: this });
  }
}

function fakeIndexedDB() {
  const databases = new Map();

  class FakeStore {
    constructor(keyPath) {
      this.keyPath = keyPath;
      this.rows = new Map();
    }
    keyOf(value) {
      let key = value;
      for (const part of this.keyPath.split('.')) key = key[part];
      return String(key);
    }
    add(value) { return this.put(value); }
    put(value) {
      const request = new FakeRequest();
      const key = this.keyOf(value);
      queueMicrotask(() => {
        this.rows.set(key, value);
        request.settle(value);
      });
      return request;
    }
    get(key) {
      const request = new FakeRequest();
      queueMicrotask(() => request.settle(this.rows.get(String(key))));
      return request;
    }
    delete(key) {
      const request = new FakeRequest();
      queueMicrotask(() => {
        this.rows.delete(String(key));
        request.settle(undefined);
      });
      return request;
    }
    getAll() {
      const request = new FakeRequest();
      queueMicrotask(() => request.settle([...this.rows.values()]));
      return request;
    }
  }

  class FakeDB {
    constructor(name) {
      this.name = name;
      this.version = 0;
      this.stores = new Map();
      this.objectStoreNames = { contains: name => this.stores.has(name) };
    }
    createObjectStore(name, options) {
      this.stores.set(name, new FakeStore(options.keyPath));
    }
    transaction(name /* , mode */) {
      const store = this.stores.get(name);
      if (!store) throw new Error('no such object store: ' + name);
      const tx = { objectStore: () => store };
      queueMicrotask(() => queueMicrotask(() => tx.oncomplete?.()));
      return tx;
    }
  }

  return {
    open(name, version) {
      const request = new FakeRequest();
      queueMicrotask(() => {
        let db = databases.get(name);
        const isNew = !db;
        if (isNew) {
          db = new FakeDB(name);
          databases.set(name, db);
        }
        if (isNew || db.version !== version) {
          db.version = version;
          request.result = db;
          if (request.onupgradeneeded) request.onupgradeneeded({ target: request });
        }
        request.settle(db);
      });
      return request;
    },
  };
}

function fakeSessionStorage() {
  const map = new Map();
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
  };
}

// ── Fake DOM (progress UI) ─────────────────────────────────────────────────

function fakeElement(tag, registry) {
  const el = {
    tagName: tag,
    className: '',
    style: {},
    children: [],
    parentNode: null,
    textContent: '',
    set id(value) { this._id = String(value); if (registry) registry.byId[this._id] = el; },
    get id() { return this._id; },
    _innerHTML: '',
    set innerHTML(html) {
      this._innerHTML = html;
      // Flat children for each class= occurrence; enough for the progress UI.
      this.children = [];
      for (const match of html.matchAll(/class="([^"]+)"/g)) {
        this.children.push(fakeElement('div', registry, match[1].split(/\s+/)[0]));
      }
    },
    get innerHTML() { return this._innerHTML; },
    appendChild(child) {
      child.parentNode = el;
      if (registry && child._id) registry.byId[child._id] = child;
      this.children.push(child);
      return child;
    },
    querySelector(selector) {
      if (!selector.startsWith('.')) return null;
      const cls = selector.slice(1);
      return this.children.find(child => child.className === cls) || null;
    },
    querySelectorAll() { return []; },
    addEventListener() {},
    removeEventListener() {},
    remove() {
      if (this.parentNode) {
        const index = this.parentNode.children.indexOf(el);
        if (index >= 0) this.parentNode.children.splice(index, 1);
      }
    },
  };
  return el;
}

function fakeDocument() {
  const registry = { byId: Object.create(null) };
  const document = {
    cookie: '',
    body: fakeElement('body', registry),
    createElement: tag => fakeElement(tag, registry),
    getElementById: id => registry.byId[id] || null,
  };
  return { document, registry };
}

// ── Fake upload server (mirrors chat/views.py 5.1–5.5 semantics) ───────────

function fakeServer(options = {}) {
  const files = new Map();        // client_file_id -> state
  const state = {
    apiCalls: [],
    chunkCalls: [],
    completedHashes: new Map(),   // upload_id -> sha256 of merged ciphertext
    failChunkIndices: options.failChunkIndices || new Set(),
    conflictClientFileIds: options.conflictClientFileIds || new Set(),
    expiresAtOverride: options.expiresAtOverride || null,
    nextFileId: 100,
  };

  const byUploadId = uploadId => {
    for (const entry of files.values()) {
      if (entry && entry.upload_id === uploadId) return entry;
    }
    return null;
  };

  const jsonOk = body => ({ ok: true, status: 200, statusText: 'OK', json: async () => body });
  const jsonError = (status, code, detail) => ({
    ok: false, status, statusText: 'error',
    json: async () => ({ error: code, detail: detail || code }),
  });

  function expiry() {
    if (state.expiresAtOverride) return state.expiresAtOverride;
    return new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  }

  async function apiFetch(url, fetchOptions = {}) {
    state.apiCalls.push({ url, method: fetchOptions.method || 'GET' });

    if (url === '/api/files/uploads/' && fetchOptions.method === 'POST') {
      const body = JSON.parse(fetchOptions.body);
      const clientFileId = body.client_file_id;
      const existing = files.get(clientFileId);
      if (existing && (existing.status === 'failed' || existing.status === 'deleted' ||
          state.conflictClientFileIds.has(clientFileId))) {
        throw Object.assign(new Error('client_file_id_conflict'), {
          code: 'client_file_id_conflict', status: 409,
        });
      }
      if (existing) {
        if (existing.status === 'uploading') {
          return jsonOk({
            upload_id: existing.upload_id,
            file_id: existing.file_id,
            client_file_id: clientFileId,
            status: 'uploading',
            chunk_size_bytes: existing.chunk_size_bytes,
            expires_at: existing.expires_at,
            uploaded_chunks: [...existing.chunks.keys()].sort((a, b) => a - b),
          });
        }
        return jsonOk({
          upload_id: existing.upload_id,
          file_id: existing.file_id,
          client_file_id: clientFileId,
          status: 'available',
        });
      }
      const entry = {
        upload_id: 'upload-' + clientFileId.slice(0, 8),
        file_id: ++state.nextFileId,
        client_file_id: clientFileId,
        status: 'uploading',
        chunk_size_bytes: body.chunk_size_bytes,
        chunk_count: body.chunk_count,
        chunks: new Map(),
        expires_at: expiry(),
      };
      files.set(clientFileId, entry);
      return jsonOk({
        upload_id: entry.upload_id,
        file_id: entry.file_id,
        client_file_id: clientFileId,
        status: entry.status,
        chunk_size_bytes: entry.chunk_size_bytes,
        expires_at: entry.expires_at,
        uploaded_chunks: [],
      });
    }

    const completeMatch = url.match(/^\/api\/files\/uploads\/([^/]+)\/complete\/$/);
    if (completeMatch && fetchOptions.method === 'POST') {
      const entry = byUploadId(completeMatch[1]);
      if (!entry || entry.status !== 'uploading') return jsonError(403, 'upload_forbidden');
      const body = JSON.parse(fetchOptions.body || '{}');
      const merged = Buffer.concat([...entry.chunks.keys()].sort((a, b) => a - b)
        .map(index => entry.chunks.get(index).cipher));
      const hash = createHash('sha256').update(merged).digest('hex');
      if (body.ciphertext_sha256 && body.ciphertext_sha256 !== hash) {
        return jsonError(400, 'invalid_chunk_hash', 'Complete ciphertext SHA-256 does not match.');
      }
      entry.status = 'available';
      state.completedHashes.set(entry.upload_id, hash);
      return jsonOk({ file_id: entry.file_id, client_file_id: entry.client_file_id, status: 'available' });
    }

    const cancelMatch = url.match(/^\/api\/files\/uploads\/([^/]+)\/cancel\/$/);
    if (cancelMatch && fetchOptions.method === 'DELETE') {
      const entry = byUploadId(cancelMatch[1]);
      if (entry) entry.status = 'cancelled';
      return jsonOk({ status: 'cancelled' });
    }

    return jsonError(404, 'not_found');
  }

  async function fetch(url, fetchOptions = {}) {
    const chunkMatch = url.match(/^\/api\/files\/uploads\/([^/]+)\/chunks\/(\d+)\/$/);
    if (!chunkMatch) throw new Error('unexpected fetch: ' + url);
    const entry = byUploadId(chunkMatch[1]);
    if (!entry || entry.status !== 'uploading') return jsonError(403, 'upload_forbidden');
    const chunkIndex = Number(chunkMatch[2]);

    const form = fetchOptions.body;
    const cipher = Buffer.from(await form.get('chunk').arrayBuffer());
    const nonce = form.get('nonce');
    const authTag = form.get('auth_tag');

    if (entry.chunks.has(chunkIndex)) {
      return jsonOk({ upload_id: entry.upload_id, chunk_index: chunkIndex, status: 'stored' });
    }
    state.chunkCalls.push({ upload_id: entry.upload_id, index: chunkIndex });

    if (state.failChunkIndices.has(chunkIndex)) {
      return jsonError(503, 'storage_unavailable');
    }

    entry.chunks.set(chunkIndex, { cipher, nonce, authTag });
    return jsonOk({
      upload_id: entry.upload_id,
      chunk_index: chunkIndex,
      status: 'stored',
      uploaded_count: entry.chunks.size,
      total_chunks: entry.chunk_count,
    });
  }

  state.files = files;
  state.apiFetch = apiFetch;
  state.fetch = fetch;
  return state;
}

// ── Sandbox assembly ───────────────────────────────────────────────────────

function loadModules({ indexedDB, sessionStorage, server, userId = 7 }) {
  const { document } = fakeDocument();
  const toasts = [];
  const sandbox = {
    window: {
      crypto: webcrypto,
      myUserId: userId,
      indexedDB,
      sessionStorage,
      apiFetch: async (...args) => {
        const response = await server.apiFetch(...args);
        const data = await response.json();
        if (!response.ok) throw Object.assign(new Error(data.error), { code: data.error, status: response.status });
        return data;
      },
      fetch: server.fetch,
      showToast: message => toasts.push(String(message)),
      location: { href: '', pathname: '/chat/' },
      setInterval: () => 0,
      clearInterval: () => {},
    },
    document,
    fetch: server.fetch,
    crypto: webcrypto,
    atob,
    btoa,
    TextEncoder,
    TextDecoder,
    Blob,
    File,
    FormData,
    console: { log: () => {}, error: () => {}, warn: () => {} },
  };
  vm.createContext(sandbox);
  // Load order as wired in production: upload-resume.js BEFORE file-transfer.js.
  vm.runInContext(uploadResumeSource, sandbox, { filename: 'upload-resume.js' });
  vm.runInContext(fileTransferSource, sandbox, { filename: 'file-transfer.js' });
  return {
    transfer: sandbox.window.iChatFileTransfer,
    resume: sandbox.window.iChatUploadResume,
    toasts,
    window: sandbox.window,
  };
}

// ── Fixtures ───────────────────────────────────────────────────────────────

const CHUNK_SIZE = 1024 * 1024;
const PLAIN_SIZE = Math.floor(CHUNK_SIZE * 2.5);   // 3 chunks: 1 MiB, 1 MiB, 0.5 MiB
const CONTEXT = { conversationId: 42, conversationType: 'single', messageKind: 'file' };

function randomPlain() {
  const bytes = new Uint8Array(PLAIN_SIZE);
  for (let offset = 0; offset < bytes.length; offset += 65536) {
    bytes.set(
      webcrypto.getRandomValues(new Uint8Array(Math.min(65536, bytes.length - offset))),
      offset,
    );
  }
  return bytes;
}

function makeFile(plainBytes, name = 'quarterly-report.pdf') {
  return new File([plainBytes], name, { type: 'application/pdf' });
}

const sha256Hex = bytes => createHash('sha256').update(bytes).digest('hex');
const b64 = bytes => Buffer.from(bytes).toString('base64');

async function freshResumedSession(mod, plain, options = {}) {
  const file = makeFile(plain);
  const plan = await mod.resume.planUpload(file, CONTEXT);
  const session = new mod.transfer.UploadSession(file, CONTEXT.conversationId,
    CONTEXT.conversationType, CONTEXT.messageKind, { digestHex: plan.digestHex, ...options });
  await session.init();
  return { file, plan, session };
}

// ── Tests ──────────────────────────────────────────────────────────────────

test('a fresh upload persists a resume record with a non-extractable key and no plaintext key bytes', async () => {
  const server = fakeServer();
  const { resume, transfer } = loadModules({ indexedDB: fakeIndexedDB(), sessionStorage: fakeSessionStorage(), server });
  const plain = randomPlain();

  const { plan, session } = await freshResumedSession({ resume, transfer }, plain);
  assert.equal(plan.resume, false);
  assert.equal(plan.digestHex, sha256Hex(plain), 'plan digest is the full-file SHA-256');

  const pending = await resume.pendingUploads(CONTEXT.conversationId);
  assert.equal(pending.length, 1);
  const record = pending[0];
  assert.equal(record.clientFileId, session.clientFileId);
  assert.equal(record.uploadId, session.uploadId);
  assert.equal(record.userId, '7');
  assert.equal(record.chunkCount, 3);
  assert.equal(record.plainSizeBytes, PLAIN_SIZE);
  assert.equal(record.digestHex, plan.digestHex);
  assert.equal(record.uploadedChunks.length, 0);

  // The stored CryptoKey is non-extractable: exportKey must throw.
  assert.equal(record.key, undefined);
  const restored = await resume.planUpload(session.file, CONTEXT);
  assert.equal(restored.fileKey.extractable, false);
  await assert.rejects(webcrypto.subtle.exportKey('raw', restored.fileKey), /extract/i);

  // Chunk nonces are stored (needed to reproduce identical ciphertext).
  assert.equal(record.chunkNonces.length, 3);
  for (const nonce of record.chunkNonces) {
    assert.equal(Buffer.from(nonce, 'base64').length, 12);
  }

  // No raw key material or plaintext file bytes at rest.
  const recordJson = JSON.stringify(record);
  assert.ok(!recordJson.includes(b64(session.fileKeyBytes)), 'raw file key never stored in the clear');
  assert.ok(!recordJson.includes(b64(plain.subarray(0, 4096))), 'no plaintext file bytes in the record');
  assert.equal(typeof record.encryptedMetadata.encrypted_metadata, 'string');
  assert.ok(record.wrappedKey.data && record.wrappedKey.iv, 'raw key bytes exist only wrapped');
});

test('reselecting the identical file after a reload resumes: same id, metadata ciphertext, key, chunk nonces; server chunks are skipped', async () => {
  const indexedDB = fakeIndexedDB();
  const sessionStorage = fakeSessionStorage();
  const server = fakeServer();
  const plain = randomPlain();

  // ── Session A: upload 2 of 3 chunks, then the page "reloads" ──
  const first = loadModules({ indexedDB, sessionStorage, server });
  const { session: sessionA } = await freshResumedSession(first, plain);
  await sessionA._uploadChunk(0);
  await sessionA._uploadChunk(1);
  assert.equal(server.files.get(sessionA.clientFileId).chunks.size, 2);

  const storedMetadata = sessionA.encryptedMetadata.encrypted_metadata;
  const storedNonces = (await first.resume.pendingUploads(CONTEXT.conversationId))[0].chunkNonces;

  // ── Session B: brand-new module state (simulated reload), same file re-selected ──
  const second = loadModules({ indexedDB, sessionStorage, server });
  const fileB = makeFile(plain);
  const planB = await second.resume.planUpload(fileB, CONTEXT);

  assert.equal(planB.resume, true, 'identical file digest resumes the stored session');
  assert.equal(planB.digestHex, sha256Hex(plain));
  assert.equal(planB.record.clientFileId, sessionA.clientFileId);
  assert.equal(planB.record.encryptedMetadata.encrypted_metadata, storedMetadata,
    'metadata ciphertext is preserved byte-for-byte');
  assert.deepEqual(planB.record.chunkNonces, storedNonces, 'chunk nonces are preserved');
  assert.deepEqual(Array.from(planB.uploadedChunks), [0, 1]);

  // The unwrapped key is a working AES-GCM key in memory only.
  const fileKeyB = await second.transfer.importFileKey(planB.fileKeyBytes);
  assert.equal(
    (await webcrypto.subtle.encrypt({ name: 'AES-GCM', iv: new Uint8Array(12) }, fileKeyB, new Uint8Array(16))).byteLength,
    32,
  );

  const sessionB = new second.transfer.UploadSession(fileB, CONTEXT.conversationId,
    CONTEXT.conversationType, CONTEXT.messageKind, { resume: planB });
  await sessionB.init();

  assert.equal(sessionB.clientFileId, sessionA.clientFileId, 'same client_file_id after reload');
  assert.equal(sessionB.uploadId, sessionA.uploadId, 'server returned the same upload session');
  assert.deepEqual([...sessionB.uploadedChunks].sort((a, b) => a - b), [0, 1],
    'server-reported chunks are pre-marked as uploaded');

  server.chunkCalls.length = 0;
  await sessionB.uploadAll();
  assert.deepEqual(server.chunkCalls.map(call => call.index), [2],
    'only the missing chunk is uploaded; server-stored chunks are skipped');

  await sessionB.complete();

  // The fake server verified the client hash against its own merge hash —
  // only possible if the re-encrypted chunks are byte-identical.
  assert.equal(server.completedHashes.get(sessionB.uploadId), sessionB.ciphertextSha256);

  // Stored ciphertext decrypts back to the original plaintext with the
  // resumed key and the preserved nonces.
  const entry = server.files.get(sessionA.clientFileId);
  for (const index of [0, 1, 2]) {
    const stored = entry.chunks.get(index);
    const plainChunk = await second.transfer.decryptFileChunk(
      {
        ciphertext: new Uint8Array(stored.cipher),
        nonce: new Uint8Array(Buffer.from(stored.nonce, 'base64')),
        authTag: new Uint8Array(Buffer.from(stored.authTag, 'base64')),
      },
      fileKeyB,
      sessionB.clientFileId,
      index,
    );
    assert.ok(
      Buffer.from(plainChunk).equals(plain.subarray(index * CHUNK_SIZE,
        Math.min((index + 1) * CHUNK_SIZE, PLAIN_SIZE))),
      'chunk ' + index + ' round-trips to the original plaintext',
    );
  }

  // Completion clears the resume record.
  assert.deepEqual(await second.resume.pendingUploads(CONTEXT.conversationId), []);
});

test('a re-selected file with different content (same name and size) never reuses the stored key', async () => {
  const indexedDB = fakeIndexedDB();
  const server = fakeServer();
  const plain = randomPlain();

  const first = loadModules({ indexedDB, sessionStorage: fakeSessionStorage(), server });
  const { session: sessionA } = await freshResumedSession(first, plain);
  await sessionA._uploadChunk(0);

  const tampered = Uint8Array.from(plain);
  tampered[PLAIN_SIZE - 1] ^= 0xff;             // same length, different bytes
  const second = loadModules({ indexedDB, sessionStorage: first.window.sessionStorage, server });
  const renamed = makeFile(plain, 'shared.pdf');
  const changedMime = new File([plain], sessionA.file.name, { type: 'text/plain' });
  assert.equal((await second.resume.planUpload(renamed, CONTEXT)).resume, false);
  assert.equal((await second.resume.planUpload(changedMime, CONTEXT)).resume, false);
  const planB = await second.resume.planUpload(makeFile(tampered), CONTEXT);

  assert.equal(planB.resume, false, 'digest mismatch → fresh session');
  assert.equal(planB.digestHex, sha256Hex(tampered));
  assert.notEqual(planB.digestHex, sha256Hex(plain));
});

test('records are scoped per user and per browsing session, and they expire', async () => {
  const indexedDB = fakeIndexedDB();
  const server = fakeServer();
  const sessionStorage = fakeSessionStorage();
  const plain = randomPlain();

  const owner = loadModules({ indexedDB, sessionStorage, server, userId: 7 });
  const { session: sessionA } = await freshResumedSession(owner, plain);
  await sessionA._uploadChunk(0);

  // Another user sharing the device: no reuse.
  const otherUser = loadModules({ indexedDB, sessionStorage, server, userId: 9 });
  assert.equal((await otherUser.resume.planUpload(makeFile(plain), CONTEXT)).resume, false);

  // A different conversation is a different resume target.
  assert.equal(
    (await owner.resume.planUpload(makeFile(plain), { ...CONTEXT, conversationId: 43 })).resume,
    false,
  );

  // A different browsing session (fresh epoch): no reuse.
  const newSession = loadModules({ indexedDB, sessionStorage: fakeSessionStorage(), server, userId: 7 });
  assert.equal((await newSession.resume.planUpload(makeFile(plain), CONTEXT)).resume, false);

  // Reload in the same tab (same sessionStorage): reuse still works.
  const sameTabReload = loadModules({ indexedDB, sessionStorage, server, userId: 7 });
  assert.equal((await sameTabReload.resume.planUpload(makeFile(plain), CONTEXT)).resume, true);

  // Expired upload session (server-reported expiry in the past): no reuse.
  const expiredServer = fakeServer({ expiresAtOverride: new Date(Date.now() - 1000).toISOString() });
  const expired = loadModules({ indexedDB: fakeIndexedDB(), sessionStorage: fakeSessionStorage(), server: expiredServer });
  const { session: expiredSession } = await freshResumedSession(expired, plain);
  await expiredSession._uploadChunk(0);
  assert.equal(
    (await expired.resume.planUpload(makeFile(plain), CONTEXT)).resume,
    false,
    'a record whose server session expired is never reused',
  );
});

test('cancel while initial persistence is pending cannot revive a cancelled record', async () => {
  const server = fakeServer();
  const mod = loadModules({ indexedDB: fakeIndexedDB(), sessionStorage: fakeSessionStorage(), server });
  const { session } = await freshResumedSession(mod, randomPlain());
  await mod.resume.discardSession(session);
  const initialWrite = mod.resume.persistSession(session);
  await session.cancel();
  assert.equal(await initialWrite, true);
  assert.deepEqual(await mod.resume.pendingUploads(CONTEXT.conversationId), []);
});

test('cancelling the upload clears the resume record', async () => {
  const server = fakeServer();
  const { resume, transfer } = loadModules({ indexedDB: fakeIndexedDB(), sessionStorage: fakeSessionStorage(), server });
  const plain = randomPlain();

  const { session } = await freshResumedSession({ resume, transfer }, plain);
  await session._uploadChunk(0);
  assert.equal((await resume.pendingUploads(CONTEXT.conversationId)).length, 1);

  await session.cancel();
  assert.deepEqual(await resume.pendingUploads(CONTEXT.conversationId), [], 'cancel clears the record');
  assert.equal(server.files.get(session.clientFileId).status, 'cancelled');
});

test('completion (including a session the server already merged) clears the record and skips re-upload', async () => {
  const indexedDB = fakeIndexedDB();
  const sessionStorage = fakeSessionStorage();
  const server = fakeServer();
  const plain = randomPlain();

  const first = loadModules({ indexedDB, sessionStorage, server });
  const { session: sessionA } = await freshResumedSession(first, plain);
  await sessionA.uploadAll();
  // Mark available server-side without clearing the client record (simulates
  // a crash between complete() and the record cleanup).
  server.files.get(sessionA.clientFileId).status = 'available';

  const second = loadModules({ indexedDB, sessionStorage, server });
  const planB = await second.resume.planUpload(makeFile(plain), CONTEXT);
  assert.equal(planB.resume, true);
  const sessionB = new second.transfer.UploadSession(makeFile(plain), CONTEXT.conversationId,
    CONTEXT.conversationType, CONTEXT.messageKind, { resume: planB });
  await sessionB.init();
  assert.equal(sessionB._alreadyAvailable, true);

  server.chunkCalls.length = 0;
  await sessionB.uploadAll();
  assert.deepEqual(server.chunkCalls, [], 'nothing is re-uploaded when the server already merged');
  const completed = await sessionB.complete();
  assert.equal(completed.status, 'available');
  assert.deepEqual(await second.resume.pendingUploads(CONTEXT.conversationId), []);
});

test('a server-side client_file_id conflict discards the stale resume record', async () => {
  const indexedDB = fakeIndexedDB();
  const server = fakeServer();
  const sessionStorage = fakeSessionStorage();
  const plain = randomPlain();

  const first = loadModules({ indexedDB, sessionStorage, server });
  const { session } = await freshResumedSession(first, plain);
  await session._uploadChunk(0);

  // The server forgets the session and marks the client_file_id as failed.
  server.files.get(session.clientFileId).status = 'failed';

  // The re-selected file still has a local record, so the retry goes through
  // the resume plan — and init() discards the stale record on conflict so
  // the NEXT attempt starts fresh instead of conflicting forever.
  const second = loadModules({ indexedDB, sessionStorage, server });
  const retryPlan = await second.resume.planUpload(makeFile(plain), CONTEXT);
  assert.equal(retryPlan.resume, true);
  const retrySession = new second.transfer.UploadSession(makeFile(plain), CONTEXT.conversationId,
    CONTEXT.conversationType, CONTEXT.messageKind, { resume: retryPlan });
  await assert.rejects(retrySession.init(), /conflict/i);
  assert.deepEqual(await second.resume.pendingUploads(CONTEXT.conversationId), []);

  const third = loadModules({ indexedDB, sessionStorage, server });
  const freshPlan = await third.resume.planUpload(makeFile(plain), CONTEXT);
  assert.equal(freshPlan.resume, false, 'after the conflict the file starts a fresh session');
});

test('an interrupted upload reports resume guidance with the saved progress', async () => {
  const server = fakeServer({ failChunkIndices: new Set([2]) });
  const { resume, transfer } = loadModules({ indexedDB: fakeIndexedDB(), sessionStorage: fakeSessionStorage(), server });
  const plain = randomPlain();

  const { session } = await freshResumedSession({ resume, transfer }, plain);
  await session._uploadChunk(0);
  await session._uploadChunk(1);

  await assert.rejects(session.uploadAll(), /Chunk upload failed/);

  const guidance = resume.failureGuidance(session, new Error('Chunk upload failed'));
  assert.match(guidance, /进度 67%/);
  assert.match(guidance, /重新选择同一文件/);
  assert.match(resume.RESUME_GUIDANCE_TEXT, /重新选择同一文件/);
});

test('announcePendingUploads toasts guidance for interrupted uploads after a reload', async () => {
  const indexedDB = fakeIndexedDB();
  const sessionStorage = fakeSessionStorage();
  const server = fakeServer();
  const plain = randomPlain();

  const first = loadModules({ indexedDB, sessionStorage, server });
  const { session } = await freshResumedSession(first, plain);
  await session._uploadChunk(0);
  await session._uploadChunk(1);

  const second = loadModules({ indexedDB, sessionStorage, server });
  const records = await second.resume.announcePendingUploads(CONTEXT.conversationId);
  assert.equal(records.length, 1);
  assert.equal(second.toasts.length, 1);
  assert.doesNotMatch(second.toasts[0], /quarterly-report\.pdf/);
  assert.match(second.toasts[0], /67%/);
  assert.match(second.toasts[0], /重新选择同一文件/);
  // Scoped to the conversation: another conversation gets no toast.
  const other = await second.resume.announcePendingUploads(999);
  assert.equal(other.length, 0);
  assert.equal(second.toasts.length, 1);
});
