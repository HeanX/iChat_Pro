/**
 * iChat Pro — Encrypted Download Resume for V3 files
 *
 * Chunked, resumable ciphertext downloader with an IndexedDB resume cache.
 * Intended to replace the single-shot whole-file fetch inside
 * file-transfer.js ``decryptV3File`` for multi-chunk V3 files:
 *
 *     const ciphertext = await window.iChatDownloadResume(
 *         fileId, meta, authenticatedHash, headers);
 *     // -> Uint8Array of the *full ciphertext*, whole-file SHA-256 verified
 *        against ``authenticatedHash`` before it is returned.
 *
 * Guarantees
 * ──────────
 *  - Cache stores **ciphertext only** (never plaintext, file keys, or
 *    metadata), keyed by  session-digest / user / fileId / authenticatedHash
 *    so records are never shared across browser sessions, accounts, or
 *    different content versions of the same file id.
 *  - Cached entries expire after 24 hours; the cache is bounded (total bytes
 *    + file count) and garbage-collected oldest-first, with an aggressive
 *    pass when the browser reports QuotaExceededError.
 *  - Every chunk is verified (length + SHA-256 against the authenticated
 *    ``meta.chunks[i].ciphertext_sha256`` or the server's
 *    ``X-iChat-Chunk-SHA256`` header); corrupt cached bytes are dropped and
 *    re-fetched, corrupt fetched bytes fail with ``file_integrity_failed``.
 *  - Partial failures keep every already-verified chunk in the cache so the
 *    next attempt resumes; the error carries ``chunkIndex`` details.
 *  - At least one chunk is fetched **live** on every call (the first missing
 *    chunk, or chunk 0 re-validated when the whole file is cached). A failed
 *    or unauthorized live fetch is never papered over by cache-only assembly.
 *  - Concurrent calls for the same session/user/file/hash single-flight on
 *    one download; concurrent calls for different hashes (or sessions) get
 *    separate cache keys and cannot mix chunks.
 *
 * Exposed as ``window.iChatDownloadResume`` (plus
 * ``window.iChatDownloadResume.forTesting(deps)`` for unit tests).
 */
(function (root) {
    'use strict';

    const DB_NAME = 'ichat-download-resume';
    const DB_VERSION = 1;
    const STORE = 'ciphertext-chunks';

    const DEFAULT_LIMITS = Object.freeze({
        ttlMs: 24 * 60 * 60 * 1000,       // cached ciphertext expires after 24h
        maxTotalBytes: 256 * 1024 * 1024, // bounded cache
        maxFiles: 64,
    });

    const CHUNK_FETCH_ATTEMPTS = 2; // one retry for transient network / 5xx errors
    const INTEGRITY_CODE = 'file_integrity_failed';
    const RESUME_CODE = 'download_resume_failed';

    const encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

    // ── Error helpers ────────────────────────────────────────────────────

    function integrityError(cause) {
        return Object.assign(new Error(INTEGRITY_CODE, { cause }), { code: INTEGRITY_CODE });
    }

    function resumeError(code, message, details) {
        return Object.assign(new Error(message), { code, details: details || {} });
    }

    function isQuotaError(err) {
        return !!err && (err.name === 'QuotaExceededError' || /quota/i.test(String(err.message || '')));
    }

    // ── Hash helpers ─────────────────────────────────────────────────────

    function sha256Hex(crypto, bytes) {
        if (!crypto || !crypto.subtle) throw resumeError('crypto_unavailable', 'WebCrypto unavailable.');
        return crypto.subtle.digest('SHA-256', bytes).then(buf => {
            const view = new Uint8Array(buf);
            let out = '';
            for (let i = 0; i < view.length; i++) out += view[i].toString(16).padStart(2, '0');
            return out;
        });
    }

    function sessionDigestInput(headers) {
        const parts = [];
        for (const key of Object.keys(headers || {}).sort()) {
            const value = headers[key];
            if (value === undefined || value === null) continue;
            parts.push(String(key).toLowerCase() + '\u0000' + String(value));
        }
        return parts.join('\u0001');
    }

    // ── Plan validation (mirrors download_chunk_view's data model) ───────

    function validatePlan(fileId, meta, authenticatedHash) {
        if (typeof authenticatedHash !== 'string' || !/^[0-9a-f]{64}$/.test(authenticatedHash.toLowerCase())) {
            throw integrityError();
        }
        const id = Number(fileId);
        if (!Number.isSafeInteger(id) || id <= 0) throw integrityError();

        if (meta == null || typeof meta !== 'object') throw integrityError();
        const metaFileId = Number(meta.file_id);
        if (!Number.isSafeInteger(metaFileId) || metaFileId !== id) throw integrityError();

        const authHash = authenticatedHash.toLowerCase();
        if (typeof meta.ciphertext_sha256 === 'string' && meta.ciphertext_sha256 &&
            meta.ciphertext_sha256.toLowerCase() !== authHash) {
            throw integrityError();
        }

        const chunks = meta.chunks;
        if (!Array.isArray(chunks) || chunks.length < 1) throw integrityError();
        let offset = 0;
        for (let i = 0; i < chunks.length; i++) {
            const chunk = chunks[i];
            if (!chunk || typeof chunk !== 'object' || chunk.chunk_index !== i || chunk.offset_bytes !== offset) {
                throw integrityError();
            }
            if (!Number.isSafeInteger(chunk.size_bytes) || chunk.size_bytes < 1) throw integrityError();
            offset += chunk.size_bytes;
        }
        if (Number.isSafeInteger(meta.total_size_bytes) && meta.total_size_bytes !== offset) throw integrityError();

        return { fileId: id, chunks, totalSize: offset, authenticatedHash: authHash };
    }

    // ── Cache keys ───────────────────────────────────────────────────────
    //   v1/<sessionDigest>/<user>/<fileId>/<hash>[/meta|/chunk/<i>]

    function sanitizePart(value) {
        const clean = String(value).replace(/[^0-9A-Za-z_-]/g, '');
        return clean || 'anon';
    }

    function metaKey(prefix) { return prefix + '/meta'; }
    function chunkKey(prefix, index) { return prefix + '/chunk/' + index; }

    async function computeCachePrefix(deps, fileId, authenticatedHash, headers) {
        if (!encoder) throw resumeError('crypto_unavailable', 'TextEncoder unavailable.');
        const sessionDigest = await sha256Hex(deps.crypto, encoder.encode(sessionDigestInput(headers)));
        return ['v1', sessionDigest, sanitizePart(deps.getUserId()), String(fileId), authenticatedHash.toLowerCase()].join('/');
    }

    // ── IndexedDB plumbing (best-effort: cache failures never fail the download) ─

    function openDb(deps, holder) {
        if (!holder.dbPromise) {
            if (!deps.idb || typeof deps.idb.open !== 'function') {
                holder.dbPromise = Promise.reject(resumeError('idb_unavailable', 'IndexedDB unavailable.'));
            } else {
                holder.dbPromise = new Promise((resolve, reject) => {
                    let request;
                    try {
                        request = deps.idb.open(DB_NAME, DB_VERSION);
                    } catch (err) {
                        reject(err);
                        return;
                    }
                    request.onupgradeneeded = () => {
                        const db = request.result;
                        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
                    };
                    request.onsuccess = () => resolve(request.result);
                    request.onerror = () => reject(request.error);
                });
            }
            holder.dbPromise.catch(() => { holder.dbPromise = null; }); // retry next call
        }
        return holder.dbPromise;
    }

    function storeOp(db, mode, fn) {
        return new Promise((resolve, reject) => {
            let request = null;
            let tx;
            try {
                tx = db.transaction(STORE, mode);
                request = fn(tx.objectStore(STORE));
            } catch (err) {
                reject(err);
                return;
            }
            tx.oncomplete = () => resolve(request ? request.result : undefined);
            tx.onabort = () => reject(tx.error || new Error('idb_transaction_aborted'));
            tx.onerror = () => reject(tx.error || new Error('idb_transaction_failed'));
        });
    }

    const idbGet = (db, key) => storeOp(db, 'readonly', store => store.get(key));
    const idbGetAllKeys = db => storeOp(db, 'readonly', store => store.getAllKeys());

    function idbBatchDelete(db, keys) {
        return storeOp(db, 'readwrite', store => {
            for (const key of keys) store.delete(key);
            return null;
        });
    }

    // ── Bounded garbage collection ───────────────────────────────────────

    async function gcCache(deps, db, now, protectPrefix, aggressive) {
        const keys = (await idbGetAllKeys(db)).map(String);
        const groups = new Map();
        const toDelete = [];

        for (const key of keys) {
            const isMeta = key.endsWith('/meta');
            const chunkPos = key.indexOf('/chunk/');
            if (!isMeta && chunkPos === -1) continue; // never touch foreign keys
            const prefix = isMeta ? key.slice(0, -'/meta'.length) : key.slice(0, chunkPos);
            let group = groups.get(prefix);
            if (!group) {
                group = { metaKey: null, chunkKeys: [], meta: null, updatedAt: 0 };
                groups.set(prefix, group);
            }
            if (isMeta) group.metaKey = key;
            else group.chunkKeys.push(key);
        }

        for (const [prefix, group] of Array.from(groups)) {
            if (!group.metaKey) { // orphaned chunks: no metadata record
                toDelete.push(...group.chunkKeys);
                groups.delete(prefix);
                continue;
            }
            const metaRec = await idbGet(db, group.metaKey).catch(() => null);
            if (!metaRec || !Array.isArray(metaRec.sizes) || typeof metaRec.updatedAt !== 'number') {
                toDelete.push(group.metaKey, ...group.chunkKeys);
                groups.delete(prefix);
                continue;
            }
            group.meta = metaRec;
            group.updatedAt = metaRec.updatedAt;
        }

        // Expired groups (TTL).
        for (const [prefix, group] of Array.from(groups)) {
            if (now() - group.updatedAt > deps.limits.ttlMs) {
                toDelete.push(group.metaKey, ...group.chunkKeys);
                groups.delete(prefix);
            }
        }

        // Enforce caps (and, on quota pressure, evict everything but the
        // in-flight file, oldest first).
        let totalBytes = 0;
        for (const group of groups.values()) totalBytes += Math.max(0, group.meta.totalBytes || 0);
        const candidates = Array.from(groups)
            .filter(([prefix]) => prefix !== protectPrefix)
            .sort((a, b) => a[1].updatedAt - b[1].updatedAt);
        for (const [prefix, group] of candidates) {
            if (!aggressive && totalBytes <= deps.limits.maxTotalBytes && groups.size <= deps.limits.maxFiles) break;
            toDelete.push(group.metaKey, ...group.chunkKeys);
            totalBytes -= Math.max(0, group.meta.totalBytes || 0);
            groups.delete(prefix);
        }

        if (toDelete.length) await idbBatchDelete(db, toDelete);
    }

    async function purgeGroup(db, prefix) {
        if (!db) return;
        const keys = (await idbGetAllKeys(db)).map(String)
            .filter(key => key === metaKey(prefix) || key.startsWith(prefix + '/chunk/'));
        if (keys.length) await idbBatchDelete(db, keys);
    }

    // ── Cache reads / writes ─────────────────────────────────────────────

    async function readCachedChunks(deps, db, prefix, chunks, now) {
        const result = chunks.map(() => null);
        if (!db) return result;
        try {
            const metaRec = await idbGet(db, metaKey(prefix));
            if (!metaRec || !Array.isArray(metaRec.sizes)) return result;
            for (let i = 0; i < chunks.length; i++) {
                if (metaRec.sizes[i] !== chunks[i].size_bytes) continue;
                const record = await idbGet(db, chunkKey(prefix, i)).catch(() => null);
                if (!record) continue;
                const key = chunkKey(prefix, i);
                const drop = () => idbBatchDelete(db, [key]).catch(() => {});
                if (typeof record.cachedAt !== 'number' || now() - record.cachedAt > deps.limits.ttlMs) {
                    await drop();
                    continue;
                }
                const bytes = record.bytes instanceof ArrayBuffer ? new Uint8Array(record.bytes) : null;
                if (!bytes || bytes.byteLength !== chunks[i].size_bytes || typeof record.sha256 !== 'string') {
                    await drop();
                    continue;
                }
                // Corrupt cached bytes: drop the record and treat as a miss.
                let digest;
                try {
                    digest = await sha256Hex(deps.crypto, bytes);
                } catch (_) {
                    await drop();
                    continue;
                }
                if (digest !== record.sha256.toLowerCase()) {
                    await drop();
                    continue;
                }
                result[i] = { bytes, sha256: digest };
            }
        } catch (_) {
            // Cache unavailable → straight network download.
        }
        return result;
    }

    async function cacheWrite(deps, db, prefix, index, bytes, sha256, now, cacheState) {
        if (!db || !cacheState.writable) return;
        const attempt = async () => {
            const metaRec = await idbGet(db, metaKey(prefix)).catch(() => null);
            const sizes = metaRec && Array.isArray(metaRec.sizes) ? metaRec.sizes.slice() : [];
            sizes[index] = bytes.byteLength;
            let total = 0;
            for (const size of sizes) if (Number.isSafeInteger(size) && size > 0) total += size;
            await storeOp(db, 'readwrite', store => {
                // Ciphertext only: raw bytes + bookkeeping (size/hash/timestamp).
                store.put({ bytes: bytes.slice().buffer, size: bytes.byteLength, sha256, cachedAt: now() },
                    chunkKey(prefix, index));
                store.put({ sizes, totalBytes: total, updatedAt: now() }, metaKey(prefix));
                return null;
            });
        };
        try {
            await attempt();
        } catch (err) {
            if (!isQuotaError(err)) return; // cache is best-effort; never fail the download
            // Quota pressure: aggressively evict everything else, retry once.
            cacheState.writable = false;
            try {
                await gcCache(deps, db, now, prefix, true);
            } catch (_) {
                return;
            }
            cacheState.writable = true;
            try {
                await attempt();
            } catch (_) {
                cacheState.writable = false;
            }
        }
    }

    // ── Live chunk download + verification ──────────────────────────────

    function chunkUrl(fileId, index) {
        return '/api/files/' + fileId + '/chunks/' + index + '/';
    }

    async function fetchChunkOnce(deps, fileId, chunkMeta, headers) {
        if (typeof deps.fetch !== 'function') {
            throw resumeError('fetch_unavailable', 'fetch() unavailable.');
        }
        const url = chunkUrl(fileId, chunkMeta.chunk_index);
        const resp = await deps.fetch(url, {
            method: 'GET',
            headers: { ...(headers || {}) },
            credentials: 'same-origin',
        });
        if (!resp || !resp.ok) {
            const status = resp ? resp.status : 0;
            let detail = '';
            try {
                const body = await resp.json();
                detail = body.error || body.detail || '';
            } catch (_) { /* non-JSON error body */ }
            const error = resumeError('download_chunk_http_' + status,
                'Chunk ' + chunkMeta.chunk_index + ' download failed (HTTP ' + status + ').',
                { chunkIndex: chunkMeta.chunk_index, status, error: detail });
            error.status = status;
            throw error;
        }
        const bytes = new Uint8Array(await resp.arrayBuffer());
        const headerSha = resp.headers && typeof resp.headers.get === 'function'
            ? (resp.headers.get('X-iChat-Chunk-SHA256') || '') : '';
        return { bytes, headerSha };
    }

    function chunkFetchErrorRetryable(err) {
        if (!err || !err.code) return true; // raw network failure from fetch()
        if (err.code === INTEGRITY_CODE) return false;
        if (String(err.code).startsWith('download_chunk_http_')) {
            const status = (err.details && err.details.status) || 0;
            return status >= 500; // transient server-side errors may be retried
        }
        return false;
    }

    async function fetchChunkWithRetry(deps, fileId, chunkMeta, headers) {
        let lastErr = null;
        for (let attempt = 0; attempt < CHUNK_FETCH_ATTEMPTS; attempt++) {
            try {
                return await fetchChunkOnce(deps, fileId, chunkMeta, headers);
            } catch (err) {
                lastErr = err;
                if (err && err.code === INTEGRITY_CODE) throw err;
                if (!chunkFetchErrorRetryable(err)) break;
            }
        }
        throw lastErr;
    }

    async function verifyChunkBytes(deps, chunkMeta, bytes, headerSha) {
        if (bytes.byteLength !== chunkMeta.size_bytes) {
            throw integrityError({ chunk: chunkMeta.chunk_index, reason: 'size_mismatch' });
        }
        const digest = await sha256Hex(deps.crypto, bytes);
        const expected = String(chunkMeta.ciphertext_sha256 || headerSha || '').toLowerCase();
        if (expected && expected !== digest) {
            throw integrityError({ chunk: chunkMeta.chunk_index, reason: 'sha256_mismatch' });
        }
        return digest;
    }

    async function downloadVerifiedChunk(deps, fileId, chunkMeta, headers) {
        const fetched = await fetchChunkWithRetry(deps, fileId, chunkMeta, headers);
        const sha256 = await verifyChunkBytes(deps, chunkMeta, fetched.bytes, fetched.headerSha);
        return { bytes: fetched.bytes, sha256, fromCache: false };
    }

    // ── Main download pipeline ───────────────────────────────────────────

    function createInstance(overrides) {
        const options = overrides || {};
        const rootObj = typeof window !== 'undefined' ? window : globalThis;
        const deps = {
            idb: options.idb !== undefined ? options.idb : (rootObj.indexedDB || null),
            crypto: options.crypto !== undefined ? options.crypto : (rootObj.crypto || null),
            fetch: options.fetch !== undefined ? options.fetch
                : (typeof rootObj.fetch === 'function' ? rootObj.fetch.bind(rootObj) : null),
            now: options.now || (() => Date.now()),
            getUserId: options.getUserId || (() => {
                const id = rootObj.document?.getElementById?.('ichat-key-manager-script')?.dataset?.currentUserId || rootObj.myUserId;
                return (id === undefined || id === null || String(id).trim() === '') ? 'anon' : String(id);
            }),
            limits: { ...DEFAULT_LIMITS, ...(options.limits || {}) },
        };

        const inflight = new Map(); // cacheKey prefix -> Promise<Uint8Array>
        const dbHolder = { dbPromise: null };

        async function runDownload(plan, prefix, headers) {
            const now = () => deps.now();
            let db = null;
            try {
                db = await openDb(deps, dbHolder);
            } catch (_) {
                db = null;
            }

            if (db) {
                try { await gcCache(deps, db, now, prefix, false); } catch (_) { /* best effort */ }
            }

            const cacheState = { writable: true };
            const cached = await readCachedChunks(deps, db, prefix, plan.chunks, now);

            const resolved = plan.chunks.map(() => null);
            const missing = [];
            for (let i = 0; i < plan.chunks.length; i++) {
                if (cached[i]) {
                    resolved[i] = { bytes: cached[i].bytes, sha256: cached[i].sha256, fromCache: true };
                } else {
                    missing.push(i);
                }
            }
            const cachedChunks = plan.chunks.length - missing.length;

            // Require at least one live, authorized chunk on every call:
            // the first missing chunk, or chunk 0 re-validated when the whole
            // file is already cached. Never assemble cache-only.
            const liveIndex = missing.length ? missing[0] : 0;
            const fetchAndStore = async index => {
                const chunk = await downloadVerifiedChunk(deps, plan.fileId, plan.chunks[index], headers);
                resolved[index] = chunk;
                await cacheWrite(deps, db, prefix, index, chunk.bytes, chunk.sha256, now, cacheState);
                return chunk;
            };

            try {
                await fetchAndStore(liveIndex);
            } catch (err) {
                if (err && err.code === INTEGRITY_CODE) {
                    await purgeGroup(db, prefix).catch(() => {});
                    throw err;
                }
                if ([401, 403, 404, 410].includes(err?.status)) throw err;
                throw resumeError(RESUME_CODE,
                    'Chunk ' + liveIndex + ' download failed: ' + (err && err.message ? err.message : err),
                    { chunkIndex: liveIndex, cachedChunks, cause: err });
            }

            for (const index of missing) {
                if (index === liveIndex) continue;
                try {
                    await fetchAndStore(index);
                } catch (err) {
                    if (err && err.code === INTEGRITY_CODE) {
                        await purgeGroup(db, prefix).catch(() => {});
                        throw err;
                    }
                    if ([401, 403, 404, 410].includes(err?.status)) throw err;
                    throw resumeError(RESUME_CODE,
                        'Chunk ' + index + ' download failed: ' + (err && err.message ? err.message : err),
                        { chunkIndex: index, cachedChunks: plan.chunks.length - missing.length, cause: err });
                }
            }

            // Assemble and enforce the whole-file authenticated hash.
            const ciphertext = new Uint8Array(plan.totalSize);
            for (let i = 0; i < plan.chunks.length; i++) {
                ciphertext.set(resolved[i].bytes, plan.chunks[i].offset_bytes);
            }
            const wholeHash = await sha256Hex(deps.crypto, ciphertext);
            if (wholeHash !== plan.authenticatedHash) {
                await purgeGroup(db, prefix).catch(() => {});
                throw integrityError({ reason: 'whole_file_sha256_mismatch' });
            }

            // Enforce the cache caps after this download's writes as well.
            if (db) {
                try { await gcCache(deps, db, now, prefix, false); } catch (_) { /* best effort */ }
            }
            return ciphertext;
        }

        async function download(fileId, meta, authenticatedHash, headers) {
            const plan = validatePlan(fileId, meta, authenticatedHash);
            const prefix = await computeCachePrefix(deps, plan.fileId, plan.authenticatedHash, headers);
            if (inflight.has(prefix)) return inflight.get(prefix);
            const job = runDownload(plan, prefix, headers).finally(() => inflight.delete(prefix));
            inflight.set(prefix, job);
            return job;
        }

        return { download };
    }

    // ── Public API ───────────────────────────────────────────────────────

    const defaultInstance = createInstance();

    function iChatDownloadResume(fileId, meta, authenticatedHash, headers) {
        return defaultInstance.download(fileId, meta, authenticatedHash, headers);
    }

    // Test seam: builds an isolated instance with injected dependencies
    // (idb, crypto, fetch, now, getUserId, limits). Not used at runtime.
    iChatDownloadResume.forTesting = createInstance;

    root.iChatDownloadResume = iChatDownloadResume;
}(typeof window !== 'undefined' ? window : globalThis));
