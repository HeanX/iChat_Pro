/**
 * iChat Pro — Persistent Encrypted Upload Resume (static/js/upload-resume.js)
 *
 * Lets an interrupted encrypted upload survive a page reload: when the user
 * re-selects the *identical* file (verified by hashing the ENTIRE file with
 * SHA-256 before any key material is reused), the upload continues with
 *
 *   - the same client_file_id          → the server's idempotent-create view
 *                                        returns the same upload_id / file_id
 *                                        and the list of already-stored chunks,
 *   - the same file key                → already-stored ciphertext chunks stay
 *                                        decryptable and consistent with the
 *                                        chunks this session produces,
 *   - the same metadata ciphertext     → the encrypted metadata bytes stored on
 *                                        the server are byte-identical,
 *   - the same per-chunk nonces        → re-encrypting a not-yet-uploaded chunk
 *                                        reproduces the exact original
 *                                        ciphertext (AES-GCM is deterministic
 *                                        for a fixed key+nonce+plaintext),
 *   - skipping chunks the server       → uploadAll() already honours the
 *     already stored                     uploaded_chunks list.
 *
 * What is stored at rest (IndexedDB, one database per user):
 *   - a NON-EXTRACTABLE AES-GCM CryptoKey for the file (structured-cloned into
 *     IndexedDB; `crypto.subtle.exportKey` on it always throws),
 *   - the raw file key wrapped under a per-user non-extractable "wrap key"
 *     (also non-extractable, stored in the same DB). The raw bytes are needed
 *     in memory only when wrapping the file key for message recipients — they
 *     are never persisted in the clear,
 *   - the encrypted metadata, per-chunk nonces, and wrapped pending send body,
 *   - the full-file SHA-256 digest (a hash — never file content),
 *   - display metadata only: file name, MIME type, size, conversation/kind.
 *
 * No plaintext file bytes, no plaintext key material, no captions/reply ids
 * are ever persisted.  Records are scoped per user id AND per browsing
 * session (a sessionStorage epoch; with sessionStorage unavailable — e.g.
 * hardened browsers or tests — a shared epoch is used so resume still works),
 * they expire after 24 h (mirroring the server's _UPLOAD_EXPIRY_HOURS) and
 * they are deleted after the message is acknowledged or the upload is cancelled.
 *
 * Load order: BEFORE static/js/file-transfer.js (this file must not depend on
 * window.iChatFileTransfer; file-transfer.js consumes this module via
 * window.iChatUploadResume).
 *
 * Hooks required in file-transfer.js (implemented there):
 *   - UploadSession(options.resume)            — resume plan from planUpload()
 *   - UploadSession.chunkNonces                — persisted per-chunk nonces
 *   - encryptFileChunk(..., fixedNonce)        — deterministic re-encryption
 *   - UploadSession.init()                     — stages the upload before POST
 *                                                and records the acknowledged IDs
 *   - UploadSession._uploadChunk()             — onChunkUploaded() per chunk
 *   - UploadSession.complete()/cancel()        — record upload completion or cancel
 *   - sendFileMessage()                        — stage and replay the exact encrypted request
 *   - startUploadFlow()                        — planUpload() + progress note +
 *                                                failureGuidance() on error
 *
 * Optional integration hooks for other modules (chat.js):
 *   - window.iChatUploadResume.announcePendingUploads(conversationId?)
 *     → toasts "unfinished upload … re-select the same file to resume".
 *       Called automatically once the user id is known; can be called again
 *       when a conversation is opened.
 *   - window.iChatUploadResume.pendingUploads(conversationId?) → records for
 *     building custom resume UI.
 *
 * Exposed as ``window.iChatUploadResume``.
 */
(function () {
    'use strict';

    const DB_NAME_PREFIX = 'ichat-upload-resume';
    const DB_VERSION = 1;
    const STORE_SESSIONS = 'sessions';
    const STORE_META = 'meta';
    // Mirrors the server's _UPLOAD_EXPIRY_HOURS (chat/views.py = 24 h). A
    // record older than this can no longer be resumed server-side.
    const RECORD_TTL_MS = 24 * 60 * 60 * 1000;
    const EPOCH_STORAGE_KEY = 'ichat-upload-resume-epoch';
    const SHARED_EPOCH = 'shared';          // fallback when sessionStorage is unavailable
    const DIGEST_SLICE_BYTES = 8 * 1024 * 1024;
    const MAX_ANNOUNCEMENTS = 3;
    const UPLOAD_LEASE_MS = 30000;

    const RESUME_GUIDANCE_TEXT =
        '请在此会话重新选择同一文件继续上传。';

    // ── Byte / base64 helpers (duplicated to avoid cross-module deps) ────

    function bytesToBase64(bytes) {
        let binary = '';
        for (let i = 0; i < bytes.length; i++) {
            binary += String.fromCharCode(bytes[i]);
        }
        return btoa(binary);
    }

    function base64ToBytes(b64) {
        const binary = atob(b64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
        }
        return bytes;
    }

    function bytesToHex(bytes) {
        return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
    }

    // ── Scoping: per user id, per browsing session ───────────────────────

    function currentUserId() {
        const id = window.document?.getElementById?.('ichat-key-manager-script')?.dataset?.currentUserId || window.myUserId;
        return (id === 0 || id) ? String(id) : null;
    }

    function resumeSupported() {
        return Boolean(
            currentUserId() !== null && currentEpoch() !== null &&
            typeof window.indexedDB === 'object' && window.indexedDB !== null &&
            window.crypto && window.crypto.subtle &&
            typeof window.crypto.getRandomValues === 'function'
        );
    }

    /**
     * Session epoch. sessionStorage survives a page reload within the same
     * tab, so reload-resume works while other tabs / later logins get their
     * own epoch and never reuse this session's records.
     */
    function currentEpoch() {
        if (window.document?.getElementById) {
            return window.document.getElementById('key-vault-dialog')?.dataset?.sessionDigest || null;
        }
        try {
            const existing = window.sessionStorage.getItem(EPOCH_STORAGE_KEY);
            if (existing) return existing;
            const created = (window.crypto && window.crypto.randomUUID)
                ? window.crypto.randomUUID()
                : String(Date.now()) + ':' + String(Math.random());
            window.sessionStorage.setItem(EPOCH_STORAGE_KEY, created);
            return created;
        } catch (_) {
            return SHARED_EPOCH;
        }
    }

    function dbName(userId) {
        return DB_NAME_PREFIX + '-u' + userId;
    }

    async function recordKeyFor(digestHex, context, file) {
        // The encrypted metadata is immutable for a given upload. Bind the
        // original name and MIME as well, without persisting either in clear.
        const identity = JSON.stringify([digestHex, file.name, file.type || 'application/octet-stream']);
        const digest = await window.crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity));
        return [bytesToHex(new Uint8Array(digest)), context.conversationId,
            context.conversationType, context.messageKind].join('|');
    }

    function scopedRecordKey(epoch, key) {
        return JSON.stringify([epoch, key]);
    }

    function currentScope() {
        return { userId: currentUserId(), epoch: currentEpoch() };
    }

    function requireScope(scope) {
        if (scope && (scope.userId !== currentUserId() || scope.epoch !== currentEpoch())) {
            throw Object.assign(new Error('登录会话已变化，请在当前会话重新选择附件。'), { code: 'attachment_scope_changed' });
        }
    }

    function uploadBusy() {
        return Object.assign(new Error('同一附件正在发送，请等待发送结束后再试。'), { code: 'attachment_upload_busy' });
    }

    function sessionRecordKey(session) {
        return session.resumeRecordKey ||
            (session.resumePlan && session.resumePlan.record && session.resumePlan.record.recordKey) ||
            null;
    }

    // ── IndexedDB plumbing ───────────────────────────────────────────────

    const dbCache = new Map();

    function openDb(name) {
        if (dbCache.has(name)) return dbCache.get(name);
        const promise = new Promise(function (resolve, reject) {
            let request;
            try {
                request = window.indexedDB.open(name, DB_VERSION);
            } catch (err) {
                reject(err);
                return;
            }
            request.onupgradeneeded = function () {
                const db = request.result;
                if (!db.objectStoreNames.contains(STORE_SESSIONS)) {
                    db.createObjectStore(STORE_SESSIONS, { keyPath: 'recordKey' });
                }
                if (!db.objectStoreNames.contains(STORE_META)) {
                    db.createObjectStore(STORE_META, { keyPath: 'id' });
                }
            };
            request.onsuccess = function () { resolve(request.result); };
            request.onerror = function () { reject(request.error || new Error('indexeddb_open_failed')); };
        });
        dbCache.set(name, promise);
        promise.catch(function () { dbCache.delete(name); });
        return promise;
    }

    function txDone(db, storeName, mode, operation) {
        return new Promise(function (resolve, reject) {
            const tx = db.transaction(storeName, mode);
            const request = operation(tx.objectStore(storeName));
            tx.oncomplete = function () { resolve(request.result); };
            tx.onabort = function () { reject(tx.error || new Error('indexeddb_transaction_aborted')); };
            request.onerror = function () { reject(request.error || new Error('indexeddb_request_failed')); };
        });
    }

    const metaGet = (db, id) => txDone(db, STORE_META, 'readonly', s => s.get(id));
    const metaAdd = (db, value) => txDone(db, STORE_META, 'readwrite', s => s.add(value));
    const recordGet = (db, key) => txDone(db, STORE_SESSIONS, 'readonly', s => s.get(key));
    const recordGetAll = db => txDone(db, STORE_SESSIONS, 'readonly', s => s.getAll());

    function changeRecord(db, key, change, { storeName = STORE_SESSIONS, legacyKey, removeLegacy } = {}) {
        return new Promise((resolve, reject) => {
            const tx = db.transaction(storeName, 'readwrite');
            const store = tx.objectStore(storeName);
            const request = store.get(key);
            const legacy = legacyKey ? store.get(legacyKey) : null;
            let next;
            (legacy || request).onsuccess = () => {
                try {
                    const current = request.result;
                    next = change(current, legacy?.result);
                    if (next === null && current) store.delete(key);
                    else if (next && next !== current) store.put(next);
                    if (legacy?.result && removeLegacy?.(legacy.result, next)) store.delete(legacyKey);
                } catch (error) {
                    reject(error);
                    tx.abort();
                }
            };
            tx.oncomplete = () => resolve(next);
            tx.onabort = () => reject(tx.error || new Error('indexeddb_transaction_aborted'));
            tx.onerror = () => reject(tx.error || new Error('indexeddb_request_failed'));
        });
    }

    function readUploadRecord(db, key, legacyKey) {
        return new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_SESSIONS, 'readonly');
            const store = tx.objectStore(STORE_SESSIONS);
            const scoped = store.get(key);
            const legacy = store.get(legacyKey);
            tx.oncomplete = () => resolve(scoped.result || legacy.result);
            tx.onabort = () => reject(tx.error || new Error('indexeddb_transaction_aborted'));
            tx.onerror = () => reject(tx.error || new Error('indexeddb_request_failed'));
        });
    }

    // Web Locks release on page teardown. Older hosts use an expiring IndexedDB
    // lease so a crashed page cannot keep the same file locked indefinitely.
    async function withUpload(file, context, run) {
        if (!resumeSupported()) return run();
        const scope = currentScope();
        let digestHex, legacyKey;
        try {
            digestHex = await computeFileDigestHex(file);
            if (!digestHex) return run();
            legacyKey = await recordKeyFor(digestHex, context, file);
        } catch (_) {
            return run();
        }
        requireScope(scope);
        const id = 'ichat-upload:' + scope.userId + ':' + scopedRecordKey(scope.epoch, legacyKey);
        const runLocked = checkLease => run({ digestHex, legacyKey, scope, checkLease });
        if (window.navigator?.locks?.request) {
            return window.navigator.locks.request(id, { ifAvailable: true }, lock => {
                if (!lock) throw uploadBusy();
                return runLocked();
            });
        }

        let db;
        try { db = await openDb(dbName(scope.userId)); } catch (_) { return runLocked(); }
        const owner = window.crypto.randomUUID();
        const update = change => changeRecord(db, id, change, { storeName: STORE_META });
        const lease = () => ({ id, owner, until: Date.now() + UPLOAD_LEASE_MS });
        const acquired = await update(current => !current || current.until <= Date.now() ? lease() : current);
        if (acquired?.owner !== owner) throw uploadBusy();
        const renew = () => update(current => current?.owner === owner ? lease() : current);
        const checkLease = async () => {
            if ((await renew())?.owner !== owner) throw uploadBusy();
        };
        const timer = window.setInterval(() => {
            void renew().catch(() => {});
        }, UPLOAD_LEASE_MS / 3);
        try {
            return await runLocked(checkLease);
        } finally {
            window.clearInterval(timer);
            await update(current => current?.owner === owner ? null : current).catch(() => {});
        }
    }

    // ── Wrap key: non-extractable AES-GCM key that protects raw file-key
    //    bytes at rest.  Raw bytes are only unwrapped in memory, and only to
    //    wrap the file key for message recipients (never re-persisted). ────

    const WRAP_KEY_ID = 'wrap-key';

    async function loadWrapKey(userId) {
        const db = await openDb(dbName(userId));
        const existing = await metaGet(db, WRAP_KEY_ID).catch(() => null);
        if (existing && existing.key && existing.key.algorithm) return existing.key;
        const key = await window.crypto.subtle.generateKey(
            { name: 'AES-GCM', length: 256 },
            false,   // non-extractable: the wrap key itself never leaves the DB
            ['encrypt', 'decrypt']
        );
        try {
            await metaAdd(db, { id: WRAP_KEY_ID, key: key, createdAt: Date.now() });
            return key;
        } catch (error) {
            // Another tab may have initialized the same vault first.
            const winner = await metaGet(db, WRAP_KEY_ID);
            if (!winner?.key) throw error;
            return winner.key;
        }
    }

    function keyWrapAad(recordKey) {
        return new TextEncoder().encode('ichat-upload-key-wrap-v1:' + recordKey);
    }

    async function wrapFileKeyBytes(userId, recordKey, rawBytes) {
        const wrapKey = await loadWrapKey(userId);
        const iv = window.crypto.getRandomValues(new Uint8Array(12));
        const combined = new Uint8Array(await window.crypto.subtle.encrypt(
            { name: 'AES-GCM', iv: iv, tagLength: 128, additionalData: keyWrapAad(recordKey) },
            wrapKey,
            rawBytes
        ));
        return { iv: bytesToBase64(iv), data: bytesToBase64(combined) };
    }

    async function unwrapFileKeyBytes(userId, recordKey, wrapped) {
        const wrapKey = await loadWrapKey(userId);
        const plain = await window.crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: base64ToBytes(wrapped.iv), tagLength: 128, additionalData: keyWrapAad(recordKey) },
            wrapKey,
            base64ToBytes(wrapped.data)
        );
        return new Uint8Array(plain);
    }

    // ── Full-file digest (verification before any key reuse) ─────────────

    /**
     * SHA-256 over the ENTIRE file, read in slices.  This is the identity
     * check: a re-selected file only resumes the stored session when the
     * digest matches the one recorded when the session started.
     */
    async function computeFileDigestHex(file) {
        if (!file || typeof file.size !== 'number' || typeof file.slice !== 'function') return null;
        const parts = [];
        for (let offset = 0; offset < file.size; offset += DIGEST_SLICE_BYTES) {
            parts.push(file.slice(offset, Math.min(offset + DIGEST_SLICE_BYTES, file.size)));
        }
        const buffer = await new Blob(parts).arrayBuffer();
        const hash = await window.crypto.subtle.digest('SHA-256', new Uint8Array(buffer));
        return bytesToHex(new Uint8Array(hash));
    }

    // ── Record lifecycle ─────────────────────────────────────────────────

    function recordExpired(record, now) {
        const at = Number(record && record.expiresAt || 0);
        return !at || at <= (now || Date.now());
    }

    function isReusable(record, file) {
        if (!record || record.userId !== currentUserId()) return false;         // per-user scope
        if (record.epoch !== currentEpoch()) return false;                       // per-session scope
        if (recordExpired(record)) return false;                                 // expiry
        if (record.plainSizeBytes !== file.size) return false;
        if (!record.uploadId || !record.fileId) {
            if (!record.awaitingUploadId || !record.clientFileId || record.uploadId || record.fileId) return false;
        }
        if (!record.wrappedKey) return false;
        if (!record.encryptedMetadata || !Array.isArray(record.chunkNonces)) return false;
        if (!Number.isSafeInteger(record.chunkSizeBytes) || record.chunkSizeBytes < 1 ||
            record.chunkCount !== Math.ceil(file.size / record.chunkSizeBytes) ||
            record.chunkNonces.length !== record.chunkCount) return false;
        return true;
    }

    async function purgeExpired(db) {
        try {
            const all = await recordGetAll(db);
            const now = Date.now();
            for (const record of all) {
                if (recordExpired(record, now)) {
                    await changeRecord(db, record.recordKey, current =>
                        current && recordExpired(current, now) ? null : current);
                }
            }
        } catch (_) {
            // Best-effort cleanup; an over-TTL record is also rejected by isReusable.
        }
    }

    /**
     * Decide whether `file` can resume an interrupted upload.
     *
     * @param {File} file
     * @param {{conversationId: number, conversationType: string, messageKind: string}} context
     * @returns {Promise<{resume: boolean, digestHex: ?string, record?: object,
     *                     fileKey?: CryptoKey, fileKeyBytes?: Uint8Array,
     *                     uploadedChunks?: number[]}>}
     */
    async function planUpload(file, context, identity) {
        const fresh = { resume: false, digestHex: null };
        if (!resumeSupported() || !file || !context) return fresh;
        const scope = identity?.scope || currentScope();
        let hasPendingSend = false;
        try {
            // 1. Verify the identity of the re-selected file BEFORE touching
            //    any stored key material.
            const digestHex = identity?.digestHex || await computeFileDigestHex(file);
            if (!digestHex) return fresh;

            const { userId, epoch } = scope;
            const db = await openDb(dbName(userId));
            await purgeExpired(db);

            const legacyKey = identity?.legacyKey || await recordKeyFor(digestHex, context, file);
            const recordKey = scopedRecordKey(epoch, legacyKey);
            const record = await readUploadRecord(db, recordKey, legacyKey);
            requireScope(scope);
            hasPendingSend = record?.userId === userId && record.epoch === epoch &&
                !recordExpired(record) && Boolean(record.pendingMessage);
            if (record && isReusable(record, file)) {
                // 2. Only now is the stored key material unwrapped (memory only).
                const rawBytes = await unwrapFileKeyBytes(userId, record.recordKey, record.wrappedKey);
                const pendingMessage = record.pendingMessage
                    ? await readPendingMessage(userId, record.recordKey, record.pendingMessage)
                    : null;
                return {
                    resume: true,
                    digestHex: digestHex,
                    record: record,
                    fileKey: await window.crypto.subtle.importKey('raw', rawBytes, 'AES-GCM', false, ['encrypt','decrypt']),
                    fileKeyBytes: rawBytes,
                    pendingMessage: pendingMessage,
                    scope: scope,
                    uploadedChunks: Array.isArray(record.uploadedChunks) ? record.uploadedChunks.slice() : [],
                };
            }
            if (hasPendingSend) throw new Error('Invalid pending attachment record');
            return { resume: false, digestHex: digestHex, scope: scope };
        } catch (_) {
            requireScope(scope);
            if (hasPendingSend) throw new Error('已有附件发送待确认，暂时无法读取发送记录，请稍后重试。');
            // Resume is best-effort: never block a normal upload on it.
            return { resume: false, digestHex: null };
        }
    }

    /**
     * Persist (or refresh) the resume record for a live UploadSession.
     * Called before upload creation and again after the server acknowledges it.
     */
    function persistSession(session, { serverConfirmedChunks = false } = {}) {
        return queueWrite(session, () => writeSession(session, serverConfirmedChunks));
    }

    async function writeSession(session, serverConfirmedChunks) {
        if (!resumeSupported() || !session || !session.file) return false;
        const scope = session.resumeScope ||= currentScope();
        requireScope(scope);
        try {
            let digestHex = session.digestHex;
            if (!digestHex) {
                digestHex = await computeFileDigestHex(session.file);
                session.digestHex = digestHex;
            }
            if (!digestHex) return false;

            const { userId, epoch } = scope;
            const context = {
                conversationId: session.conversationId,
                conversationType: session.conversationType,
                messageKind: session.messageKind,
            };
            const legacyKey = await recordKeyFor(digestHex, context, session.file);
            const recordKey = scopedRecordKey(epoch, legacyKey);
            const db = await openDb(dbName(userId));
            const prior = await recordGet(db, recordKey).catch(() => null);
            const previous = prior?.clientFileId === session.clientFileId ? prior : null;

            // Wrap the raw key bytes under the non-extractable wrap key. On a
            // resumed session the same wrapped blob is kept so the record is
            // stable across repeated reloads.
            const wrappedKey = (previous && previous.wrappedKey)
                ? previous.wrappedKey
                : await wrapFileKeyBytes(userId, recordKey, session.fileKeyBytes);

            const uploaded = [];
            session.uploadedChunks.forEach(function (index) {
                if (!uploaded.includes(index)) uploaded.push(index);
            });
            uploaded.sort(function (a, b) { return a - b; });

            const record = {
                recordKey: recordKey,
                userId: userId,
                epoch: epoch,
                digestHex: digestHex,
                clientFileId: session.clientFileId,
                uploadId: session.uploadId,
                fileId: session.fileId,
                awaitingUploadId: !session.uploadId && !session.fileId,
                conversationId: session.conversationId,
                conversationType: session.conversationType,
                messageKind: session.messageKind,
                plainSizeBytes: session.file.size,
                chunkCount: session.chunkCount,
                chunkSizeBytes: session.chunkSize,
                chunkNonces: session.chunkNonces.map(bytesToBase64),
                encryptedMetadata: session.encryptedMetadata,
                wrappedKey: wrappedKey,
                uploadedChunks: uploaded,
                createdAt: (previous && previous.createdAt) || Date.now(),
                updatedAt: Date.now(),
                expiresAt: serverExpiry(session) || previous?.expiresAt ||
                    session.resumePlan?.record?.expiresAt || Date.now() + RECORD_TTL_MS,
            };
            const matches = candidate => candidate?.userId === userId && candidate.epoch === epoch &&
                candidate.clientFileId === session.clientFileId;
            await changeRecord(db, recordKey, (current, legacy) => {
                requireScope(scope);
                const occupied = current || (legacy?.userId === userId && legacy.epoch === epoch ? legacy : null);
                if (occupied && !matches(occupied) && !recordExpired(occupied)) throw uploadBusy();
                const original = matches(current) ? current : matches(legacy) ? legacy : null;
                if (session.resumePlan && (!original || recordExpired(original))) {
                    throw Object.assign(new Error('原附件发送记录已结束或过期，请重新选择附件。'),
                        { code: 'attachment_resume_closed' });
                }
                if (!original) return record;
                return {
                    ...record,
                    createdAt: original.createdAt,
                    expiresAt: serverExpiry(session) || original.expiresAt,
                    uploadedChunks: serverConfirmedChunks ? record.uploadedChunks
                        : [...new Set([...(original.uploadedChunks || []), ...record.uploadedChunks])]
                            .sort((a, b) => a - b),
                    uploadComplete: original.uploadComplete,
                    ciphertextSha256: original.ciphertextSha256,
                    pendingMessage: original.pendingMessage && original.recordKey !== recordKey
                        ? { ...original.pendingMessage, wrappedFor: original.pendingMessage.wrappedFor || original.recordKey }
                        : original.pendingMessage,
                };
            }, { legacyKey, removeLegacy: matches });
            session.resumeRecordKey = recordKey;
            return true;
        } catch (error) {
            if (['attachment_upload_busy', 'attachment_resume_closed', 'attachment_scope_changed'].includes(error?.code)) {
                throw error;
            }
            return false;
        }
    }

    function serverExpiry(session) {
        const iso = session.serverExpiresAt;
        if (!iso) return null;
        const parsed = Date.parse(iso);
        return Number.isFinite(parsed) ? parsed : null;
    }

    const pendingWrites = new WeakMap();
    function queueWrite(session, write) {
        if (!session) return Promise.resolve(false);
        const next = (pendingWrites.get(session) || Promise.resolve()).catch(() => {}).then(write);
        pendingWrites.set(session, next);
        return next;
    }

    function touchSession(session, mutate, options) {
        return queueWrite(session, () => updateRecord(session, mutate, options));
    }

    async function updateRecord(session, mutate, options) {
        if (!resumeSupported() || !session) return false;
        const recordKey = sessionRecordKey(session);
        if (!recordKey) return false;
        const scope = session.resumeScope || currentScope();
        requireScope(scope);
        try {
            const db = await openDb(dbName(scope.userId));
            let matched = false;
            const next = await changeRecord(db, recordKey, record => {
                requireScope(scope);
                if (record?.clientFileId !== session.clientFileId || record.epoch !== scope.epoch ||
                    record.userId !== scope.userId) return record;
                matched = true;
                if (options?.remove) return null;
                const updated = { ...record, updatedAt: Date.now() };
                mutate(updated);
                return updated;
            });
            if (!matched) return false;
            if (options?.remove) {
                session.resumeRecordKey = null;
                return true;
            }
            return next;
        } catch (_) {
            return false;
        }
    }

    /** Track progress so the guidance can show a meaningful percentage. */
    function onChunkUploaded(session, chunkIndex) {
        return touchSession(session, function (record) {
            const uploaded = Array.isArray(record.uploadedChunks) ? record.uploadedChunks : [];
            if (!uploaded.includes(chunkIndex)) uploaded.push(chunkIndex);
            uploaded.sort(function (a, b) { return a - b; });
            record.uploadedChunks = uploaded;
        });
    }

    function onUploadComplete(session) {
        return touchSession(session, record => {
            record.uploadComplete = true;
            record.ciphertextSha256 = session.ciphertextSha256;
            record.expiresAt = serverExpiry(session) || record.expiresAt;
        });
    }

    async function readPendingMessage(userId, recordKey, pending) {
        const bytes = await unwrapFileKeyBytes(userId, 'message:' + (pending.wrappedFor || recordKey), pending.wrapped);
        const text = new TextDecoder().decode(bytes);
        const content = pending.format === 1 ? JSON.parse(text) : { body: text };
        return { ...content, revision: pending.revision };
    }

    async function stageMessage(session, body, previousRevision, intent) {
        const recordKey = sessionRecordKey(session);
        if (!recordKey) return { body, intent, revision: null };
        requireScope(session.resumeScope);
        const userId = session.resumeScope?.userId || currentUserId();
        let prepared;
        try {
            prepared = {
                format: 1,
                revision: window.crypto.randomUUID(),
                wrapped: await wrapFileKeyBytes(userId, 'message:' + recordKey,
                    new TextEncoder().encode(JSON.stringify({ body, intent }))),
            };
        } catch (_) {
            throw new Error('无法保存附件发送状态，请稍后重试。');
        }
        const updated = await touchSession(session, record => {
            if (!record.pendingMessage || record.pendingMessage.revision === previousRevision) {
                record.pendingMessage = prepared;
            }
        });
        if (!updated?.pendingMessage) throw new Error('无法保存附件发送状态，请稍后重试。');
        if (updated.pendingMessage.revision === prepared.revision) return { body, intent, revision: prepared.revision };
        return readPendingMessage(userId, recordKey, updated.pendingMessage);
    }

    /** Message confirmed by the server, or user cancelled the upload. */
    function onComplete(session) {
        return touchSession(session, null, { remove: true });
    }

    /** Upload cancelled by the user — clear the record. */
    const onCancelled = onComplete;

    /** Hard-drop a record (e.g. the server rejected client_file_id for good). */
    function discardSession(session) {
        return touchSession(session, null, { remove: true });
    }

    // ── User-visible guidance ────────────────────────────────────────────

    /**
     * Guidance shown when an upload fails mid-flight: progress is saved, the
     * user can reload and re-select the identical file to resume.
     */
    function failureGuidance(session, error) {
        if (!session || !sessionRecordKey(session)) return null;
        if (['client_file_id_conflict', 'upload_expired', 'attachment_upload_busy', 'attachment_resume_closed',
            'attachment_scope_changed'].includes(error?.code)) return null;
        if (session.status === 'completed') return '附件已上传。请在此会话重新选择同一文件继续发送。';
        const done = session.uploadedChunks ? session.uploadedChunks.size : 0;
        const total = session.chunkCount || 0;
        const pct = total > 0 ? Math.round((Math.min(done, total) / total) * 100) : 0;
        return '上传已暂停，进度 ' + pct + '%。' + RESUME_GUIDANCE_TEXT;
    }

    /**
     * Unfinished uploads for the current user/session, optionally scoped to
     * one conversation.  Returns the raw records (for custom UI) sorted by
     * most-recent activity.
     */
    async function pendingUploads(conversationId) {
        if (!resumeSupported()) return [];
        try {
            const db = await openDb(dbName(currentUserId()));
            const all = await recordGetAll(db);
            const now = Date.now();
            const epoch = currentEpoch();
            return all
                .filter(record => record.userId === currentUserId())
                .filter(record => record.epoch === epoch)
                .filter(record => !recordExpired(record, now) && (record.uploadId || record.awaitingUploadId))
                .filter(record => Array.isArray(record.uploadedChunks))
                .filter(record => conversationId === undefined || conversationId === null ||
                    Number(record.conversationId) === Number(conversationId))
                .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        } catch (_) {
            return [];
        }
    }

    /**
     * Toast guidance for uploads interrupted by a reload/navigation.  Called
     * automatically shortly after load; chat.js may call it again when a
     * conversation is opened.
     */
    async function announcePendingUploads(conversationId) {
        const records = await pendingUploads(conversationId);
        for (const record of records.slice(0, MAX_ANNOUNCEMENTS)) {
            const total = record.chunkCount || 0;
            const pct = total > 0
                ? Math.round(((record.uploadedChunks || []).length / total) * 100)
                : 0;
            if (window.showToast) {
                window.showToast(record.awaitingUploadId
                    ? '上传会话待确认。' + RESUME_GUIDANCE_TEXT
                    : record.uploadComplete
                    ? '附件已上传，发送状态待确认。请在此会话重新选择同一文件继续发送。'
                    : pct === 100
                        ? '文件分块已上传，等待服务端合并。' + RESUME_GUIDANCE_TEXT
                        : '未完成的上传进度为 ' + pct + '%。' + RESUME_GUIDANCE_TEXT);
            }
        }
        return records;
    }

    // Wait for the chat app to expose the user id, then announce once.
    function scheduleAnnouncement() {
        let attempts = 0;
        const timer = window.setInterval(function () {
            attempts += 1;
            if (attempts > 15) {
                window.clearInterval(timer);
                return;
            }
            if (!resumeSupported()) return;
            window.clearInterval(timer);
            announcePendingUploads().catch(function () {});
        }, 2000);
    }

    // ── Public API ───────────────────────────────────────────────────────

    window.iChatUploadResume = {
        // Consumed by file-transfer.js (upload flow)
        planUpload: planUpload,
        withUpload: withUpload,
        requireScope: requireScope,
        persistSession: persistSession,
        onChunkUploaded: onChunkUploaded,
        onUploadComplete: onUploadComplete,
        stageMessage: stageMessage,
        onComplete: onComplete,
        onCancelled: onCancelled,
        discardSession: discardSession,
        failureGuidance: failureGuidance,

        // Guidance / integration hooks
        pendingUploads: pendingUploads,
        announcePendingUploads: announcePendingUploads,
        computeFileDigestHex: computeFileDigestHex,
        RESUME_GUIDANCE_TEXT: RESUME_GUIDANCE_TEXT,
        supported: resumeSupported,
    };

    scheduleAnnouncement();

    console.log('[upload-resume] Module loaded');
})();
