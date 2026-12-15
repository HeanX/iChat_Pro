/**
 * Encrypted download resume (static/js/download-resume.js).
 *
 * Pure Node via node:test + vm: the browser module is loaded into a sandbox
 * `window` and exercised with an in-memory IndexedDB mock and a scriptable
 * chunk server, mirroring download_chunk_view's actual response contract
 * (GET /api/files/<id>/chunks/<index>/, X-iChat-Chunk-SHA256 header).
 *
 * Run: node --test chat/tests/js/download_resume.test.js
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const MODULE_PATH = path.join(__dirname, '..', '..', '..', 'static', 'js', 'download-resume.js');

// ── Small helpers ───────────────────────────────────────────────────────

async function sha256Hex(bytes) {
  const digest = await webcrypto.subtle.digest('SHA-256', bytes);
  return Buffer.from(digest).toString('hex');
}

function concatBytes(parts) {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function loadFactory() {
  const window = {};
  vm.runInNewContext(fs.readFileSync(MODULE_PATH, 'utf8'), { window, TextEncoder });
  assert.equal(typeof window.iChatDownloadResume, 'function', 'window.iChatDownloadResume exported');
  assert.equal(typeof window.iChatDownloadResume.forTesting, 'function', 'forTesting seam exported');
  return window.iChatDownloadResume;
}

const factory = loadFactory();

async function waitFor(cond, timeoutMs = 2000) {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout');
    await new Promise(resolve => setImmediate(resolve));
  }
}

// ── In-memory IndexedDB mock (promise interface used by the module) ─────

function createMockIdb() {
  const store = new Map();
  let failPuts = 0;
  const db = {
    objectStoreNames: { contains: () => true },
    transaction(_name, _mode) {
      const tx = { oncomplete: null, onabort: null, onerror: null, error: null };
      let pending = 0;
      const op = fn => (...args) => {
        const req = { result: undefined, error: null, onsuccess: null, onerror: null };
        pending++;
        queueMicrotask(() => {
          pending--;
          try {
            req.result = fn(...args);
            if (req.onsuccess) req.onsuccess();
          } catch (err) {
            req.error = err;
            if (req.onerror) req.onerror();
            tx.error = err;
            if (tx.onabort) tx.onabort();
          }
          if (pending === 0) queueMicrotask(() => { if (tx.oncomplete) tx.oncomplete(); });
        });
        return req;
      };
      tx.objectStore = () => ({
        get: op(key => store.get(key)),
        put: op((value, key) => {
          if (failPuts > 0) {
            failPuts--;
            throw Object.assign(new Error('quota exceeded'), { name: 'QuotaExceededError' });
          }
          store.set(key, value);
          return undefined;
        }),
        delete: op(key => { store.delete(key); return undefined; }),
        getAllKeys: op(() => Array.from(store.keys())),
      });
      return tx;
    },
  };
  return {
    store,
    failPut: count => { failPuts = count; },
    idb: {
      open(_name, _version) {
        const req = { result: undefined, error: null, onupgradeneeded: null, onsuccess: null, onerror: null };
        queueMicrotask(() => {
          req.result = db;
          if (req.onupgradeneeded) req.onupgradeneeded();
          queueMicrotask(() => { if (req.onsuccess) req.onsuccess(); });
        });
        return req;
      },
    },
    keysForFile: fileId => Array.from(store.keys()).filter(key => String(key).includes('/' + fileId + '/')),
    chunkKey: index => Array.from(store.keys()).find(key => String(key).endsWith('/chunk/' + index)),
  };
}

// ── Scriptable chunk server (download_chunk_view response contract) ─────

function httpResponse(ok, status, bytes, sha) {
  return {
    ok,
    status,
    statusText: ok ? 'OK' : 'Error',
    headers: { get: name => (name === 'X-iChat-Chunk-SHA256' ? sha || '' : null) },
    arrayBuffer: async () => (bytes ? bytes.slice().buffer : new ArrayBuffer(0)),
    json: async () => ({ error: 'file_forbidden' }),
  };
}

function makeServer(files) {
  const calls = [];
  const opts = {}; // fileId -> { failNetwork, failStatus, corrupt, hold }
  const fetch = async (url, options) => {
    const match = /^\/api\/files\/(\d+)\/chunks\/(\d+)\/$/.exec(url);
    assert.ok(match, 'unexpected url: ' + url);
    const fileId = Number(match[1]);
    const idx = Number(match[2]);
    calls.push({ fileId, idx, options });
    const file = files[fileId];
    assert.ok(file, 'no fixture for file ' + fileId);
    const o = opts[fileId] || {};
    if (o.hold && o.hold[idx]) await o.hold[idx];
    if (o.failNetwork && o.failNetwork[idx]) throw new TypeError('Failed to fetch');
    if (o.failStatus && o.failStatus[idx]) return httpResponse(false, o.failStatus[idx], null, '');
    const bytes = o.corrupt && o.corrupt[idx]
      ? Uint8Array.from(Buffer.from('CORRUPTED-' + idx))
      : file.chunksBytes[idx];
    return httpResponse(true, 200, bytes, file.chunkSha.get(idx));
  };
  return {
    fetch,
    calls,
    opts,
    countFor: (fileId, idx) => calls.filter(c => c.fileId === fileId && c.idx === idx).length,
  };
}

// ── Fixtures (chunk schema mirrors GET /api/files/<id>/) ────────────────

async function makeFixture(fileId, sizes) {
  const chunksBytes = [];
  const chunkSha = new Map();
  const chunksMeta = [];
  let offset = 0;
  for (let i = 0; i < sizes.length; i++) {
    const bytes = new Uint8Array(sizes[i]);
    for (let j = 0; j < sizes[i]; j++) bytes[j] = (i * 31 + j * 7 + fileId) % 251;
    chunksBytes.push(bytes);
    const sha = await sha256Hex(bytes);
    chunkSha.set(i, sha);
    chunksMeta.push({
      chunk_index: i,
      size_bytes: sizes[i],
      offset_bytes: offset,
      nonce: 'AAAAAAAAAAAAAAAAAAAAAA==',
      auth_tag: 'AAAAAAAAAAAAAAAAAAAAAA==',
      ciphertext_sha256: sha,
    });
    offset += sizes[i];
  }
  const ciphertext = concatBytes(chunksBytes);
  const authenticatedHash = await sha256Hex(ciphertext);
  const meta = {
    file_id: fileId,
    ciphertext_sha256: authenticatedHash,
    total_size_bytes: ciphertext.byteLength,
    chunk_size_bytes: sizes[0],
    chunk_count: sizes.length,
    chunks: chunksMeta,
  };
  return { fileId, chunksBytes, chunkSha, ciphertext, authenticatedHash, meta };
}

function makeInstance(mock, server, extra = {}) {
  return factory.forTesting({
    idb: mock.idb,
    crypto: webcrypto,
    fetch: server.fetch,
    now: extra.now,
    getUserId: extra.getUserId || (() => '42'),
    limits: extra.limits,
  });
}

const HEADERS_A = { 'X-CSRFToken': 'csrf-a', 'X-Device-Id': 'dev1' };
const HEADERS_B = { 'X-CSRFToken': 'csrf-b', 'X-Device-Id': 'dev1' };

// Cross-realm safe checks (the module runs inside a vm sandbox).
const isUint8Array = value => Object.prototype.toString.call(value) === '[object Uint8Array]';
const isArrayBuffer = value => Object.prototype.toString.call(value) === '[object ArrayBuffer]';

// ── Tests ───────────────────────────────────────────────────────────────

test('module shape', () => {
  assert.equal(typeof factory, 'function');
});

test('fresh multi-chunk download verifies and returns the full ciphertext', async () => {
  const file = await makeFixture(101, [4, 4, 3]);
  const mock = createMockIdb();
  const server = makeServer({ 101: file });
  const api = makeInstance(mock, server);

  const result = await api.download(101, file.meta, file.authenticatedHash, HEADERS_A);
  assert.ok(isUint8Array(result));
  assert.equal(Buffer.compare(Buffer.from(result), Buffer.from(file.ciphertext)), 0);
  assert.equal(await sha256Hex(result), file.authenticatedHash);

  // One live fetch per chunk, in order, with the caller's headers.
  assert.deepEqual(server.calls.map(c => c.idx), [0, 1, 2]);
  for (const call of server.calls) {
    assert.equal(call.options.method, 'GET');
    assert.equal(call.options.credentials, 'same-origin');
    assert.equal(call.options.headers['X-CSRFToken'], 'csrf-a');
    assert.equal(call.options.headers['X-Device-Id'], 'dev1');
  }
});

test('partial failure keeps verified chunks; next attempt resumes only the gap', async () => {
  const file = await makeFixture(102, [4, 4, 3]);
  const mock = createMockIdb();
  const server = makeServer({ 102: file });
  server.opts[102] = { failNetwork: { 2: true } };
  const api = makeInstance(mock, server);

  await assert.rejects(
    api.download(102, file.meta, file.authenticatedHash, HEADERS_A),
    err => err.code === 'download_resume_failed' && err.details.chunkIndex === 2,
  );

  // Chunks 0 and 1 survived in the cache; chunk 2 was never cached.
  assert.ok(mock.chunkKey(0), 'chunk 0 cached');
  assert.ok(mock.chunkKey(1), 'chunk 1 cached');
  assert.ok(!mock.chunkKey(2), 'failed chunk not cached');

  delete server.opts[102].failNetwork[2];
  const result = await api.download(102, file.meta, file.authenticatedHash, HEADERS_A);
  assert.equal(Buffer.compare(Buffer.from(result), Buffer.from(file.ciphertext)), 0);
  assert.equal(server.countFor(102, 0), 1, 'chunk 0 not re-fetched');
  assert.equal(server.countFor(102, 1), 1, 'chunk 1 not re-fetched');
  assert.equal(server.countFor(102, 2), 3, 'chunk 2 fetched twice (retry) then resumed once');
});

test('a full cache still requires one live authorized chunk per call', async () => {
  const file = await makeFixture(103, [4, 4, 3]);
  const mock = createMockIdb();
  const server = makeServer({ 103: file });
  const api = makeInstance(mock, server);

  await api.download(103, file.meta, file.authenticatedHash, HEADERS_A);

  // Server now rejects every chunk request: cache-only assembly must fail.
  server.opts[103] = { failStatus: { 0: 403, 1: 403, 2: 403 } };
  await assert.rejects(
    api.download(103, file.meta, file.authenticatedHash, HEADERS_A),
    err => err.code === 'download_resume_failed' && err.details.cause.code === 'download_chunk_http_403',
  );

  // Authorization restored: only chunk 0 is re-validated live (call 1
  // fetched it once, call 2's live attempt got 403, call 3 re-validates).
  delete server.opts[103];
  await api.download(103, file.meta, file.authenticatedHash, HEADERS_A);
  assert.equal(server.countFor(103, 0), 3, 'live re-validation of chunk 0');
  assert.equal(server.countFor(103, 1), 1, 'chunk 1 served from cache');
  assert.equal(server.countFor(103, 2), 1, 'chunk 2 served from cache');
});

test('corrupt cached bytes are dropped and re-fetched', async () => {
  const file = await makeFixture(104, [4, 4, 3]);
  const mock = createMockIdb();
  const server = makeServer({ 104: file });
  const api = makeInstance(mock, server);

  await api.download(104, file.meta, file.authenticatedHash, HEADERS_A);

  // Flip a byte inside the cached ciphertext of chunk 1.
  const key = mock.chunkKey(1);
  assert.ok(key, 'chunk 1 cached before tampering');
  const record = mock.store.get(key);
  new Uint8Array(record.bytes)[0] ^= 0xff;

  const result = await api.download(104, file.meta, file.authenticatedHash, HEADERS_A);
  assert.equal(Buffer.compare(Buffer.from(result), Buffer.from(file.ciphertext)), 0);
  assert.equal(server.countFor(104, 0), 1, 'untampered chunk still served from cache');
  assert.equal(server.countFor(104, 1), 2, 'corrupt cached chunk re-fetched live');
  assert.equal(server.countFor(104, 2), 1);
});

test('corrupt bytes on the wire fail with file_integrity_failed and purge the cache', async () => {
  const file = await makeFixture(105, [4, 4, 3]);
  const mock = createMockIdb();
  const server = makeServer({ 105: file });
  server.opts[105] = { corrupt: { 1: true } };
  const api = makeInstance(mock, server);

  await assert.rejects(
    api.download(105, file.meta, file.authenticatedHash, HEADERS_A),
    err => err.code === 'file_integrity_failed',
  );
  assert.equal(mock.store.size, 0, 'verified chunk 0 was purged with the poisoned file');
});

test('whole-file authenticated hash is enforced and a mismatch purges the cache', async () => {
  const file = await makeFixture(106, [4, 4, 3]);
  const wrongHash = await sha256Hex(Buffer.from('different file bytes'));
  // Meta must be internally consistent with the (wrong) hash or validation
  // would reject the call before any chunk is fetched.
  const wrongMeta = { ...file.meta, ciphertext_sha256: wrongHash };
  const mock = createMockIdb();
  const server = makeServer({ 106: file });
  const api = makeInstance(mock, server);

  await assert.rejects(
    api.download(106, wrongMeta, wrongHash, HEADERS_A),
    err => err.code === 'file_integrity_failed',
  );
  assert.equal(mock.store.size, 0, 'cache purged after whole-file hash mismatch');
  assert.equal(server.calls.filter(c => c.fileId === 106).length, 3, 'every chunk was fetched before the final check');
});

test('meta/hash disagreement is rejected before any network call', async () => {
  const file = await makeFixture(107, [4, 4, 3]);
  const mock = createMockIdb();
  const server = makeServer({ 107: file });
  const api = makeInstance(mock, server);

  await assert.rejects(
    api.download(107, file.meta, 'f'.repeat(64), HEADERS_A),
    err => err.code === 'file_integrity_failed',
  );
  const badChunks = JSON.parse(JSON.stringify(file.meta));
  badChunks.chunks[1].chunk_index = 7;
  await assert.rejects(
    api.download(107, badChunks, file.authenticatedHash, HEADERS_A),
    err => err.code === 'file_integrity_failed',
  );
  await assert.rejects(
    api.download(999, file.meta, file.authenticatedHash, HEADERS_A),
    err => err.code === 'file_integrity_failed',
  );
  assert.equal(server.calls.length, 0, 'no network calls for invalid plans');
});

test('concurrent same-file calls single-flight and never mix chunks', async () => {
  const file = await makeFixture(108, [4, 4, 3]);
  const mock = createMockIdb();
  const server = makeServer({ 108: file });
  const release = {};
  const gate = new Promise(resolve => { release.go = resolve; });
  server.opts[108] = { hold: { 0: gate } };
  const api = makeInstance(mock, server);

  const p1 = api.download(108, file.meta, file.authenticatedHash, HEADERS_A);
  await waitFor(() => server.calls.length === 1);
  const p2 = api.download(108, file.meta, file.authenticatedHash, HEADERS_A);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(server.calls.length, 1, 'second caller joins the in-flight download');

  release.go();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(server.calls.length, 3, 'exactly one fetch per chunk overall');
  for (const result of [r1, r2]) {
    assert.equal(Buffer.compare(Buffer.from(result), Buffer.from(file.ciphertext)), 0);
  }
});

test('different session headers use separate cache keys and fetch separately', async () => {
  const file = await makeFixture(109, [4, 4, 3]);
  const mock = createMockIdb();
  const server = makeServer({ 109: file });
  const api = makeInstance(mock, server);

  await api.download(109, file.meta, file.authenticatedHash, HEADERS_A);
  await api.download(109, file.meta, file.authenticatedHash, HEADERS_B);
  assert.equal(server.countFor(109, 0), 2, 'new session digest re-fetches live chunk');
  assert.equal(server.countFor(109, 1), 2, 'no chunk reuse across sessions');
  assert.equal(server.countFor(109, 2), 2);
});

test('cached ciphertext expires after 24h (TTL)', async () => {
  const file = await makeFixture(110, [4, 4, 3]);
  const mock = createMockIdb();
  const server = makeServer({ 110: file });
  let t = 1_700_000_000_000;
  const api = makeInstance(mock, server, { now: () => t });

  await api.download(110, file.meta, file.authenticatedHash, HEADERS_A);
  t += 25 * 60 * 60 * 1000; // past the 24h TTL
  await api.download(110, file.meta, file.authenticatedHash, HEADERS_A);
  assert.equal(server.countFor(110, 0), 2);
  assert.equal(server.countFor(110, 1), 2);
  assert.equal(server.countFor(110, 2), 2, 'expired ciphertext is re-fetched');

  // Within TTL only the live re-validation chunk is fetched.
  await api.download(110, file.meta, file.authenticatedHash, HEADERS_A);
  assert.equal(server.countFor(110, 0), 3);
  assert.equal(server.countFor(110, 1), 2);
  assert.equal(server.countFor(110, 2), 2);
});

test('bounded GC evicts oldest files beyond the caps', async () => {
  const a = await makeFixture(201, [4, 4, 4]);
  const b = await makeFixture(202, [4, 4, 4]);
  const c = await makeFixture(203, [4, 3, 3]);
  const mock = createMockIdb();
  const server = makeServer({ 201: a, 202: b, 203: c });
  let t = 1_700_000_000_000;
  const api = makeInstance(mock, server, { now: () => (t += 1), limits: { maxTotalBytes: 1024, maxFiles: 2 } });

  await api.download(201, a.meta, a.authenticatedHash, HEADERS_A);
  await api.download(202, b.meta, b.authenticatedHash, HEADERS_A);
  await api.download(203, c.meta, c.authenticatedHash, HEADERS_A);

  assert.equal(mock.keysForFile(201).length, 0, 'oldest file evicted');
  assert.ok(mock.keysForFile(202).length > 0, 'middle file retained');
  assert.ok(mock.keysForFile(203).length > 0, 'newest file retained');

  // Evicted file downloads fine again.
  const result = await api.download(201, a.meta, a.authenticatedHash, HEADERS_A);
  assert.equal(Buffer.compare(Buffer.from(result), Buffer.from(a.ciphertext)), 0);
  assert.equal(server.countFor(201, 0), 2);
});

test('quota pressure evicts other files and retries; persistent quota degrades gracefully', async () => {
  const a = await makeFixture(301, [4, 4, 4]);
  const b = await makeFixture(302, [4, 4, 3]);
  const mock = createMockIdb();
  const server = makeServer({ 301: a, 302: b });
  const api = makeInstance(mock, server);

  // Transient quota on the first write of file B: aggressive GC evicts A,
  // the retry succeeds and B is cached.
  await api.download(301, a.meta, a.authenticatedHash, HEADERS_A);
  mock.failPut(1);
  const result = await api.download(302, b.meta, b.authenticatedHash, HEADERS_A);
  assert.equal(Buffer.compare(Buffer.from(result), Buffer.from(b.ciphertext)), 0);
  assert.equal(mock.keysForFile(301).length, 0, 'other file evicted for quota');
  assert.ok(mock.keysForFile(302).length > 0, 'current file cached after retry');

  // Persistent quota: download still succeeds, just without caching.
  const mock2 = createMockIdb();
  const server2 = makeServer({ 302: b });
  mock2.failPut(Number.MAX_SAFE_INTEGER);
  const api2 = makeInstance(mock2, server2);
  const result2 = await api2.download(302, b.meta, b.authenticatedHash, HEADERS_A);
  assert.equal(Buffer.compare(Buffer.from(result2), Buffer.from(b.ciphertext)), 0);
  assert.equal(mock2.store.size, 0, 'nothing cached while quota is exhausted');
});

test('cache stores ciphertext bookkeeping only, never plaintext or keys', async () => {
  const file = await makeFixture(303, [4, 4, 3]);
  const mock = createMockIdb();
  const server = makeServer({ 303: file });
  const api = makeInstance(mock, server);
  await api.download(303, file.meta, file.authenticatedHash, HEADERS_A);

  const chunkFields = new Set(['bytes', 'size', 'sha256', 'cachedAt']);
  const metaFields = new Set(['sizes', 'totalBytes', 'updatedAt']);
  for (const [key, value] of mock.store) {
    const allowed = String(key).endsWith('/meta') ? metaFields : chunkFields;
    for (const field of Object.keys(value)) {
      assert.ok(allowed.has(field), `unexpected field "${field}" in record ${key}`);
    }
    if (value.bytes) {
      assert.ok(isArrayBuffer(value.bytes));
      assert.notDeepEqual(Buffer.from(value.bytes), Buffer.from([]));
    }
  }
});
