/**
 * iChat Pro — Encrypted File Transfer Module
 *
 * Provides chunked AES-256-GCM file encryption, upload session management,
 * and download-with-decryption.  Integrates with the existing E2EE modules
 * (private-chat-e2ee.js / group-chat-e2ee.js) for per-recipient file-key
 * wrapping.
 *
 * Exposed as ``window.iChatFileTransfer``.
 */
(function () {
    'use strict';

    const FILE_ALGORITHM = 'AES-256-GCM';
    const CHUNK_SIZE = 1024 * 1024;          // 1 MiB
    const MAX_FILE_SIZE = 100 * 1024 * 1024;  // 100 MiB
    const MAX_IMAGE_SIZE = 20 * 1024 * 1024;
    const ANDROID_READ_TIMEOUT_MS = 120000;
    let readingAndroidDocument = false;
    let cancelImageUpload = null;
    const MAX_CONCURRENT_CHUNKS = 4;

    // ── Byte / Base64 helpers (duplicated here to avoid cross-module deps) ─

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

    function hexToBytes(hex) {
        const bytes = new Uint8Array(hex.length / 2);
        for (let i = 0; i < hex.length; i += 2) {
            bytes[i / 2] = parseInt(hex.substring(i, i + 2), 16);
        }
        return bytes;
    }

    function escapeHtml(value) {
        return String(value || '').replace(/[&<>"']/g, function (ch) {
            return {
                '&': '&amp;',
                '<': '&lt;',
                '>': '&gt;',
                '"': '&quot;',
                "'": '&#39;',
            }[ch];
        });
    }

    function formatBytes(bytes) {
        if (!bytes) return '';
        if (bytes < 1024) return bytes + ' B';
        if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
        return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
    }

    function getCurrentReplyId() {
        return window.replyToMessage && window.replyToMessage.id ? window.replyToMessage.id : null;
    }

    function clearReplyState() {
        if (window.MessageActions && typeof window.MessageActions.cancelReply === 'function') {
            window.MessageActions.cancelReply();
        } else {
            window.replyToMessage = null;
            const banner = document.getElementById('reply-quote-banner');
            if (banner) banner.style.display = 'none';
        }
    }

    function consumeCurrentReply() {
        const id = getCurrentReplyId();
        clearReplyState();
        return id;
    }

    // ── Crypto helpers ──────────────────────────────────────────────────

    /** Generate a random AES-256-GCM key for file encryption. */
    async function generateFileKey() {
        const key = await window.crypto.subtle.generateKey(
            { name: 'AES-GCM', length: 256 },
            true,  // extractable — needed to wrap for recipients
            ['encrypt', 'decrypt']
        );
        const rawBytes = new Uint8Array(
            await window.crypto.subtle.exportKey('raw', key)
        );
        return { fileKey: key, fileKeyBytes: rawBytes };
    }

    /** Import raw 32 bytes as an AES-GCM CryptoKey. */
    async function importFileKey(rawBytes) {
        return window.crypto.subtle.importKey(
            'raw', rawBytes,
            { name: 'AES-GCM', length: 256 },
            false,  // not extractable (already have raw bytes)
            ['encrypt', 'decrypt']
        );
    }

    /**
     * Encrypt one file chunk with AES-256-GCM.
     *
     * @param {Uint8Array} chunkBytes - plaintext chunk
     * @param {CryptoKey} fileKey
     * @param {string} clientFileId - stable client-generated file UUID (AAD)
     * @param {number} chunkIndex
     * @returns {{ciphertext: Uint8Array, nonce: Uint8Array, authTag: Uint8Array, ciphertextSha256: string}}
     */
    async function encryptFileChunk(chunkBytes, fileKey, clientFileId, chunkIndex, fixedNonce) {
        // A fixed nonce (restored from the resume store) reproduces the
        // byte-identical ciphertext of the original session; fresh uploads
        // draw a random one.
        const nonce = fixedNonce || window.crypto.getRandomValues(new Uint8Array(12));
        const aadStr = 'ichat-file-chunk-v1:' + clientFileId + ':' + chunkIndex;
        const aad = new TextEncoder().encode(aadStr);

        // AES-GCM appends the 16-byte auth tag to the ciphertext
        const combined = new Uint8Array(
            await window.crypto.subtle.encrypt(
                { name: 'AES-GCM', iv: nonce, tagLength: 128, additionalData: aad },
                fileKey,
                chunkBytes
            )
        );
        // Split: last 16 bytes = auth tag
        const tagStart = combined.length - 16;
        const ciphertext = combined.slice(0, tagStart);

        // Compute SHA-256 of ciphertext for integrity verification
        const ciphertextHash = await window.crypto.subtle.digest('SHA-256', ciphertext);
        const ciphertextSha256 = bytesToHex(new Uint8Array(ciphertextHash));

        return {
            ciphertext: ciphertext,
            nonce: nonce,
            authTag: combined.slice(tagStart),
            ciphertextSha256: ciphertextSha256,
        };
    }

    /**
     * Decrypt one file chunk with AES-256-GCM.
     */
    async function decryptFileChunk(encryptedPayload, fileKey, clientFileId, chunkIndex) {
        const nonce = encryptedPayload.nonce;
        const aadStr = 'ichat-file-chunk-v1:' + clientFileId + ':' + chunkIndex;
        const aad = new TextEncoder().encode(aadStr);

        // Recombine ciphertext + auth tag
        const combined = new Uint8Array(encryptedPayload.ciphertext.length + encryptedPayload.authTag.length);
        combined.set(encryptedPayload.ciphertext, 0);
        combined.set(encryptedPayload.authTag, encryptedPayload.ciphertext.length);

        return new Uint8Array(
            await window.crypto.subtle.decrypt(
                { name: 'AES-GCM', iv: nonce, tagLength: 128, additionalData: aad },
                fileKey,
                combined
            )
        );
    }

    /**
     * Encrypt file metadata JSON with AES-256-GCM.
     *
     * @param {object} metadata - {original_name, mime_type, plain_size_bytes, ...}
     * @param {CryptoKey} fileKey
     * @param {string} clientFileId
     */
    async function encryptFileMetadata(metadata, fileKey, clientFileId) {
        const plaintext = new TextEncoder().encode(JSON.stringify(metadata));
        const nonce = window.crypto.getRandomValues(new Uint8Array(12));
        const aadStr = 'ichat-file-metadata-v1:' + clientFileId;
        const aad = new TextEncoder().encode(aadStr);

        const combined = new Uint8Array(
            await window.crypto.subtle.encrypt(
                { name: 'AES-GCM', iv: nonce, tagLength: 128, additionalData: aad },
                fileKey,
                plaintext
            )
        );
        const tagStart = combined.length - 16;
        return {
            encrypted_metadata: bytesToBase64(combined.slice(0, tagStart)),
            metadata_nonce: bytesToBase64(nonce),
            metadata_auth_tag: bytesToBase64(combined.slice(tagStart)),
        };
    }

    /**
     * Decrypt file metadata JSON.
     */
    async function decryptFileMetadata(encryptedB64, nonceB64, authTagB64, fileKey, clientFileId) {
        const ciphertext = base64ToBytes(encryptedB64);
        const nonce = base64ToBytes(nonceB64);
        const authTag = base64ToBytes(authTagB64);
        const combined = new Uint8Array(ciphertext.length + authTag.length);
        combined.set(ciphertext, 0);
        combined.set(authTag, ciphertext.length);

        const aadStr = 'ichat-file-metadata-v1:' + clientFileId;
        const aad = new TextEncoder().encode(aadStr);

        const plainBytes = new Uint8Array(
            await window.crypto.subtle.decrypt(
                { name: 'AES-GCM', iv: nonce, tagLength: 128, additionalData: aad },
                fileKey,
                combined
            )
        );
        return JSON.parse(new TextDecoder().decode(plainBytes));
    }

    // ── File key wrapping (per-recipient) ───────────────────────────────

    /**
     * Wrap raw file key bytes for one recipient using the existing E2EE session key.
     *
     * @param {Uint8Array} fileKeyBytes - raw 32-byte file key
     * @param {CryptoKey} sessionKey - derived via ECDH+HKDF for this recipient
     * @param {number} fileId - server-assigned file ID
     * @param {number} holderId - recipient user ID
     * @returns {{encrypted_file_key: string, nonce: string, auth_tag: string, algorithm: string}}
     */
    async function wrapFileKey(fileKeyBytes, sessionKey, fileId, holderId) {
        const nonce = window.crypto.getRandomValues(new Uint8Array(12));
        const aadStr = 'ichat-file-key-wrap-v1:' + fileId + ':' + holderId;
        const aad = new TextEncoder().encode(aadStr);

        const combined = new Uint8Array(
            await window.crypto.subtle.encrypt(
                { name: 'AES-GCM', iv: nonce, tagLength: 128, additionalData: aad },
                sessionKey,
                fileKeyBytes
            )
        );
        const tagStart = combined.length - 16;
        return {
            encrypted_file_key: bytesToBase64(combined.slice(0, tagStart)),
            nonce: bytesToBase64(nonce),
            auth_tag: bytesToBase64(combined.slice(tagStart)),
            algorithm: 'AES-256-GCM',
        };
    }

    /**
     * Unwrap the file key using the existing E2EE session key.
     *
     * @param {object} wrapped - {encrypted_file_key, nonce, auth_tag}
     * @param {CryptoKey} sessionKey
     * @param {number} fileId
     * @param {number} holderId
     * @returns {Uint8Array} raw 32-byte file key
     */
    async function unwrapFileKey(wrapped, sessionKey, fileId, holderId) {
        const ciphertext = base64ToBytes(wrapped.encrypted_file_key);
        const nonce = base64ToBytes(wrapped.nonce);
        const authTag = base64ToBytes(wrapped.auth_tag);

        const combined = new Uint8Array(ciphertext.length + authTag.length);
        combined.set(ciphertext, 0);
        combined.set(authTag, ciphertext.length);

        const aadStr = 'ichat-file-key-wrap-v1:' + fileId + ':' + holderId;
        const aad = new TextEncoder().encode(aadStr);

        return new Uint8Array(
            await window.crypto.subtle.decrypt(
                { name: 'AES-GCM', iv: nonce, tagLength: 128, additionalData: aad },
                sessionKey,
                combined
            )
        );
    }

    // ── UploadSession ───────────────────────────────────────────────────

    class UploadSession {
        /**
         * @param {File} file - browser File object
         * @param {number} conversationId
         * @param {string} conversationType - 'single' | 'group'
         * @param {string} messageKind - 'image' | 'file' | 'sticker'
         */
        constructor(file, conversationId, conversationType, messageKind, options) {
            options = options || {};
            const resume = options.resume || null;
            this.file = file;
            this.conversationId = conversationId;
            this.conversationType = conversationType;
            this.messageKind = messageKind;
            this.caption = String(options.caption || '').trim();
            this.replyToMessageId = options.replyToMessageId || null;
            // Resume plan (from upload-resume.js): same client_file_id, key,
            // metadata ciphertext and chunk nonces as the interrupted session.
            this.resumePlan = resume;
            this.resumeScope = resume?.scope || options.resumeScope || null;
            this.checkLease = options.checkLease;
            this.pendingMessage = resume?.pendingMessage || null;
            this.clientFileId = resume ? resume.record.clientFileId : crypto.randomUUID();
            this.chunkSize = resume?.record.chunkSizeBytes || CHUNK_SIZE;
            this.chunkCount = Math.ceil(file.size / this.chunkSize);
            // Chunk nonces are drawn up front and persisted by the resume
            // store so a resumed session re-encrypts every chunk with the
            // same nonce → identical ciphertext to the original session.
            this.chunkNonces = new Array(this.chunkCount);
            const storedNonces = resume ? (resume.record.chunkNonces || []) : null;
            for (let i = 0; i < this.chunkCount; i++) {
                this.chunkNonces[i] = (storedNonces && storedNonces[i])
                    ? base64ToBytes(storedNonces[i])
                    : window.crypto.getRandomValues(new Uint8Array(12));
            }
            this.digestHex = (resume && resume.digestHex) || options.digestHex || null;
            this.resumeRecordKey = null;
            this.serverExpiresAt = null;
            this._alreadyAvailable = false;
            this.fileId = null;
            this.uploadId = null;
            this.fileKey = null;
            this.fileKeyBytes = null;
            this.encryptedMetadata = null;
            this.uploadedChunks = new Set();
            this.encryptedChunks = new Map();
            this.status = 'pending';  // pending → uploading → completed → messaged
            this.onProgress = null;   // callback(percent: number)
            this._aborted = false;
        }

        async requireUploadAccess() {
            window.iChatUploadResume?.requireScope?.(this.resumeScope);
            if (this.checkLease) {
                await this.checkLease();
                window.iChatUploadResume?.requireScope?.(this.resumeScope);
            }
        }

        /** Create the upload session, encrypt metadata, and prepare. */
        async init() {
            if (this.status !== 'pending') return;

            const resume = this.resumePlan;
            if (resume) {
                // Resuming: reuse the persisted key and metadata ciphertext so
                // chunks already on the server stay decryptable and the
                // metadata bytes are identical to the original session.
                this.fileKey = resume.fileKey;
                this.fileKeyBytes = resume.fileKeyBytes;
                this.encryptedMetadata = resume.record.encryptedMetadata;
            } else if (!this.encryptedMetadata) {
                const { fileKey, fileKeyBytes } = await generateFileKey();
                const meta = {
                    original_name: this.file.name,
                    mime_type: this.file.type || 'application/octet-stream',
                    plain_size_bytes: this.file.size,
                    chunk_count: this.chunkCount,
                    chunk_size_bytes: this.chunkSize,
                    plain_sha256: '',
                    caption_present: Boolean(this.caption),
                };
                this.encryptedMetadata = await encryptFileMetadata(meta, fileKey, this.clientFileId);
                this.fileKey = fileKey;
                this.fileKeyBytes = fileKeyBytes;
            }

            // Keep the creation payload across reloads even if its response is lost.
            const resumeStore = window.iChatUploadResume;
            await this.requireUploadAccess();
            if (!resume && resumeStore?.supported?.() && !await resumeStore.persistSession(this)) {
                throw new Error('无法保存附件上传状态，请稍后重试。');
            }

            let resp;
            try {
                await this.requireUploadAccess();
                resp = await window.apiFetch('/api/files/uploads/', {
                    method: 'POST',
                    body: JSON.stringify({
                        client_file_id: this.clientFileId,
                        conversation_id: this.conversationId,
                        conversation_type: this.conversationType,
                        message_kind: this.messageKind,
                        total_size_bytes: this.file.size,
                        chunk_count: this.chunkCount,
                        chunk_size_bytes: this.chunkSize,
                        algorithm: FILE_ALGORITHM,
                        encrypted_metadata: this.encryptedMetadata.encrypted_metadata,
                        metadata_nonce: this.encryptedMetadata.metadata_nonce,
                        metadata_auth_tag: this.encryptedMetadata.metadata_auth_tag,
                    }),
                });
            } catch (err) {
                if (err?.code === 'client_file_id_conflict' || err?.code === 'upload_expired') {
                    await resumeStore?.discardSession?.(this);
                }
                throw err;
            }

            this.fileId = resp.file_id;
            this.uploadId = resp.upload_id;
            this.serverExpiresAt = resp.expires_at || null;

            if (resp.status === 'available') {
                // The server already merged the full ciphertext (e.g. the
                // upload completed before a reload). Nothing left to upload;
                // complete() short-circuits and the message flow continues.
                this._alreadyAvailable = true;
                for (let i = 0; i < this.chunkCount; i++) this.uploadedChunks.add(i);
            }

            // If server returned existing uploaded chunks (idempotent resume)
            if (resp.uploaded_chunks && resp.uploaded_chunks.length > 0) {
                for (const idx of resp.uploaded_chunks) {
                    this.uploadedChunks.add(idx);
                }
            }
            this.status = 'uploading';

            // Persist (or refresh) the resume record now that the server has
            // confirmed the session. No plaintext file bytes or raw key bytes
            // are stored — see static/js/upload-resume.js.
            await resumeStore?.persistSession?.(this, {
                serverConfirmedChunks: this._alreadyAvailable || Array.isArray(resp.uploaded_chunks),
            });
        }

        /** Upload all chunks with concurrency control. */
        async uploadAll() {
            if (this.status !== 'uploading') throw new Error('Session not in uploading state');

            const pending = [];
            for (let i = 0; i < this.chunkCount; i++) {
                if (!this.uploadedChunks.has(i)) {
                    pending.push(i);
                }
            }

            if (pending.length === 0) {
                this._reportProgress(100);
                return;
            }

            // Process in batches of MAX_CONCURRENT_CHUNKS
            for (let b = 0; b < pending.length; b += MAX_CONCURRENT_CHUNKS) {
                if (this._aborted) throw new Error('Upload aborted');
                const batch = pending.slice(b, b + MAX_CONCURRENT_CHUNKS);
                const results = await Promise.allSettled(batch.map(i => this._uploadChunk(i)));
                const failure = results.find(result => result.status === 'rejected');
                if (failure) throw failure.reason;
                this._reportProgress(
                    Math.round((this.uploadedChunks.size / this.chunkCount) * 100)
                );
            }
        }

        async _uploadChunk(chunkIndex) {
            let encrypted = this.encryptedChunks.get(chunkIndex);
            if (!encrypted) {
                const start = chunkIndex * this.chunkSize;
                const end = Math.min(start + this.chunkSize, this.file.size);
                const plainChunk = new Uint8Array(await this.file.slice(start, end).arrayBuffer());
                encrypted = await encryptFileChunk(plainChunk, this.fileKey, this.clientFileId, chunkIndex,
                    this.chunkNonces[chunkIndex]);
                this.encryptedChunks.set(chunkIndex, encrypted);
            }

            // Build FormData for multipart upload
            const formData = new FormData();
            formData.append('chunk', new Blob([encrypted.ciphertext]), 'chunk.bin');
            formData.append('nonce', bytesToBase64(encrypted.nonce));
            formData.append('auth_tag', bytesToBase64(encrypted.authTag));
            formData.append('ciphertext_sha256', encrypted.ciphertextSha256 || '');
            formData.append('size_bytes', String(encrypted.ciphertext.length));

            const url = '/api/files/uploads/' + encodeURIComponent(this.uploadId) +
                        '/chunks/' + chunkIndex + '/';

            const csrf = getCookie('csrftoken');
            await this.requireUploadAccess();
            const resp = await fetch(url, {
                method: 'PUT',
                headers: { 'X-CSRFToken': csrf, ...window.iChatAuthenticatedE2EE?.capabilityHeaders },
                body: formData,
            });

            if (!resp.ok) {
                let detail = resp.statusText;
                let code;
                try {
                    const body = await resp.json();
                    code = body.error;
                    detail = code || body.detail || detail;
                } catch (_) {}
                throw Object.assign(new Error('Chunk upload failed: ' + detail), { code, status: resp.status });
            }

            this.uploadedChunks.add(chunkIndex);
            if (window.iChatUploadResume && typeof window.iChatUploadResume.onChunkUploaded === 'function') {
                await window.iChatUploadResume.onChunkUploaded(this, chunkIndex);
            }
        }

        async computeCiphertextSha256() {
            // Hash the locally produced ciphertext in file order before the server assembles it.
            // Chunks restored from the server during a resume are not in
            // encryptedChunks; re-encrypt them (deterministic — same key,
            // same persisted nonce) so the hash covers every chunk.
            const chunks = [];
            for (let index = 0; index < this.chunkCount; index++) {
                let encrypted = this.encryptedChunks.get(index);
                if (!encrypted) {
                    const start = index * this.chunkSize;
                    const end = Math.min(start + this.chunkSize, this.file.size);
                    const plainChunk = new Uint8Array(await this.file.slice(start, end).arrayBuffer());
                    encrypted = await encryptFileChunk(plainChunk, this.fileKey, this.clientFileId, index,
                        this.chunkNonces[index]);
                }
                chunks.push(encrypted.ciphertext);
            }
            const ciphertext = await new Blob(chunks).arrayBuffer();
            return bytesToHex(new Uint8Array(await window.crypto.subtle.digest('SHA-256', ciphertext)));
        }

        /** Complete the upload — merge chunks server-side. */
        async complete() {
            if (this.status !== 'uploading') throw new Error('Session not in uploading state');
            if (this.uploadedChunks.size !== this.chunkCount) {
                throw new Error('Not all chunks uploaded');
            }
            this.ciphertextSha256 = await this.computeCiphertextSha256();
            await this.requireUploadAccess();
            const resp = this._alreadyAvailable ? { file_id: this.fileId, status: 'available', ciphertext_sha256: this.ciphertextSha256 } : await window.apiFetch(
                '/api/files/uploads/' + encodeURIComponent(this.uploadId) + '/complete/',
                { method: 'POST', body: JSON.stringify({ ciphertext_sha256: this.ciphertextSha256 }) }
            );
            this.encryptedChunks.clear();

            this.status = 'completed';
            this.serverExpiresAt = resp.expires_at || this.serverExpiresAt;
            await window.iChatUploadResume?.onUploadComplete?.(this);
            return resp;
        }

        /** Cancel the upload. */
        async cancel() {
            if (this.status !== 'uploading') return;
            this._aborted = true;
            try {
                await window.apiFetch(
                    '/api/files/uploads/' + encodeURIComponent(this.uploadId) + '/cancel/',
                    { method: 'DELETE' }
                );
            } catch (_) {
                // Best-effort cancel
            }
            this.status = 'cancelled';
            await this._clearResumeRecord();
        }

        /** The message was acknowledged or the upload was cancelled. */
        _clearResumeRecord() {
            if (window.iChatUploadResume && typeof window.iChatUploadResume.onComplete === 'function') {
                return window.iChatUploadResume.onComplete(this);
            }
        }

        _reportProgress(percent) {
            if (typeof this.onProgress === 'function') {
                this.onProgress(Math.min(100, Math.max(0, percent)));
            }
        }

        fileKeyMetadata() {
            return { ...this.encryptedMetadata, client_file_id: this.clientFileId,
                ciphertext_sha256: this.ciphertextSha256 };
        }

        /** Get the file metadata (with encrypted_file_key for a specific holder). */
        getMetadataPayload() {
            return this.encryptedMetadata;
        }
    }

    // ── Download & Decrypt ──────────────────────────────────────────────

    /**
     * Download the full encrypted file, decrypt it, and return a Blob.
     *
     * @param {number} fileId
     * @param {CryptoKey} fileKey - imported AES-GCM key
     * @param {object} metadata - result from GET /api/files/<fileId>/
     * @returns {Blob} decrypted file as a Blob
     */
    function fileIntegrityError(cause) {
        return Object.assign(new Error('file_integrity_failed', { cause }), { code: 'file_integrity_failed' });
    }

    async function downloadCiphertext(fileId) {
        const resp = await fetch('/api/files/' + fileId + '/download/', {
            headers: { 'X-CSRFToken': getCookie('csrftoken'), ...window.iChatAuthenticatedE2EE?.capabilityHeaders },
        });
        if (!resp.ok) throw Object.assign(new Error('Download failed: ' + resp.statusText), { status: resp.status });
        return new Uint8Array(await resp.arrayBuffer());
    }

    function decryptMetadata(meta, fileKey) {
        return decryptFileMetadata(meta.encrypted_metadata, meta.metadata_nonce, meta.metadata_auth_tag,
            fileKey, meta.client_file_id);
    }

    async function assembleVerifiedFile(ciphertext, chunks, key, clientFileId, count, length) {
        if (!Array.isArray(chunks) || chunks.length !== count) throw fileIntegrityError();
        let offset = 0;
        for (const [index, chunk] of chunks.entries()) {
            if (chunk.chunk_index !== index || chunk.offset_bytes !== offset ||
                !Number.isSafeInteger(chunk.size_bytes) || chunk.size_bytes < 1 ||
                chunk.size_bytes > ciphertext.byteLength - offset) throw fileIntegrityError();
            offset += chunk.size_bytes;
        }
        if (offset !== ciphertext.byteLength) throw fileIntegrityError();
        const plaintext = [];
        let plainLength = 0;
        for (const chunk of chunks) {
            const bytes = await decryptFileChunk({
                ciphertext: ciphertext.subarray(chunk.offset_bytes, chunk.offset_bytes + chunk.size_bytes),
                nonce: window.iChatCrossSigning.from64(chunk.nonce, 12),
                authTag: window.iChatCrossSigning.from64(chunk.auth_tag, 16),
            }, key, clientFileId, chunk.chunk_index);
            plaintext.push(bytes);
            plainLength += bytes.byteLength;
        }
        if (plainLength !== length) throw fileIntegrityError();
        return plaintext;
    }

    async function authenticatedFileMetadata(meta, fileKey) {
        const metadata = await decryptMetadata(meta, fileKey);
        const { chunk_count: count, plain_size_bytes: length, chunk_size_bytes: size } = metadata;
        if (typeof metadata.original_name !== 'string' || typeof metadata.mime_type !== 'string' ||
            !Number.isSafeInteger(count) || count < 1 || !Number.isSafeInteger(length) || length < 1 ||
            !Number.isSafeInteger(size) || size < 1 || count !== Math.ceil(length / size)) {
            throw fileIntegrityError();
        }
        return metadata;
    }

    async function decryptV3File(fileId, { fileKey, fileMeta: meta, authenticatedHash, metadata }) {
        try {
            const ciphertext = window.iChatDownloadResume && metadata.chunk_count > 1
                ? await window.iChatDownloadResume(fileId, meta, authenticatedHash, {
                    'X-CSRFToken': getCookie('csrftoken'), ...window.iChatAuthenticatedE2EE?.capabilityHeaders,
                }) : await downloadCiphertext(fileId);
            const hash = await window.iChatCrossSigning.hexDigest(ciphertext);
            if (hash !== authenticatedHash || meta.ciphertext_sha256 !== authenticatedHash) throw fileIntegrityError();
            const plaintext = await assembleVerifiedFile(ciphertext, meta.chunks, fileKey, meta.client_file_id,
                metadata.chunk_count, metadata.plain_size_bytes);
            return { blob: new Blob(plaintext, { type: metadata.mime_type }), metadata, fileMeta: meta };
        } catch (cause) {
            if (cause?.code === 'download_resume_failed' || [401, 403, 404, 410].includes(cause?.status)) throw cause;
            throw cause.code === 'file_integrity_failed' ? cause : fileIntegrityError(cause);
        }
    }

    async function downloadAndDecryptFile(fileId, fileKey, metadata) {
        const wrapped = metadata.encrypted_file_key;
        const auth = window.iChatAuthenticatedE2EE;
        if (auth?.v3Algorithm && wrapped?.algorithm === auth.v3Algorithm) {
            const copies = Array.isArray(wrapped.recipient_copies) ? wrapped.recipient_copies : [];
            const result = await readV3FileKey(fileId, metadata, [wrapped, ...copies]);
            return (await decryptV3File(fileId, result)).blob;
        }
        return downloadLegacyFile(fileId, fileKey, metadata);
    }

    async function downloadLegacyFile(fileId, fileKey, metadata) {
        const clientFileId = metadata.client_file_id;
        const chunksMeta = metadata.chunks || [];

        const ciphertextBytes = window.iChatDownloadResume && chunksMeta.length > 1 && metadata.ciphertext_sha256
            ? await window.iChatDownloadResume(fileId, metadata, metadata.ciphertext_sha256, {
                'X-CSRFToken': getCookie('csrftoken'), ...window.iChatAuthenticatedE2EE?.capabilityHeaders,
            }) : await downloadCiphertext(fileId);

        // Slice by chunk offsets and decrypt each
        const decryptedChunks = [];
        for (const cm of chunksMeta) {
            const slice = ciphertextBytes.slice(cm.offset_bytes, cm.offset_bytes + cm.size_bytes);
            const payload = {
                ciphertext: slice,
                nonce: base64ToBytes(cm.nonce),
                authTag: base64ToBytes(cm.auth_tag),
            };
            const plainChunk = await decryptFileChunk(payload, fileKey, clientFileId, cm.chunk_index);
            decryptedChunks.push(plainChunk);
        }

        // Concatenate
        const totalLength = decryptedChunks.reduce((sum, c) => sum + c.length, 0);
        const result = new Uint8Array(totalLength);
        let offset = 0;
        for (const chunk of decryptedChunks) {
            result.set(chunk, offset);
            offset += chunk.length;
        }

        // Detect MIME type from decrypted metadata if available
        let mimeType = 'application/octet-stream';
        try {
            const fileMeta = await decryptFileMetadata(
                metadata.encrypted_metadata,
                metadata.metadata_nonce,
                metadata.metadata_auth_tag,
                fileKey,
                clientFileId
            );
            mimeType = fileMeta.mime_type || mimeType;
        } catch (_) {
            // Metadata decryption failed — use default MIME type
        }

        return new Blob([result], { type: mimeType });
    }

    /**
     * Fetch file metadata and user's encrypted file key, decrypt the file key,
     * then download and decrypt the file.
     *
     * @param {number} fileId
     * @param {string} conversationType - 'single' | 'group'
     * @returns {{blob: Blob, metadata: object}}
     */
    async function fetchAndDecryptFile(fileId, conversationType, expectedAlgorithm) {
        const result = await fetchFileKeyBytes(fileId, conversationType, expectedAlgorithm);
        if (result.authenticatedHash) return decryptV3File(fileId, result);
        const { fileKeyBytes, fileMeta: meta } = result;

        // 3. Import file key
        const fileKey = await importFileKey(fileKeyBytes);

        // 4. Download and decrypt
        const blob = await downloadLegacyFile(fileId, fileKey, meta);

        // 5. Decrypt metadata for filename
        let decryptedMeta = {};
        try {
            decryptedMeta = await decryptFileMetadata(
                meta.encrypted_metadata, meta.metadata_nonce, meta.metadata_auth_tag,
                fileKey, meta.client_file_id
            );
        } catch (_) {}

        return { blob, metadata: decryptedMeta, fileMeta: meta };
    }

    async function readV3FileKey(fileId, meta, candidates) {
        const auth = window.iChatAuthenticatedE2EE;
        if (meta.file_id !== Number(fileId)) throw fileIntegrityError();
        let lastError;
        for (const envelope of candidates) {
            if (envelope?.algorithm !== auth.v3Algorithm) continue;
            try {
                const fileKeyBytes = await auth.openV3FileKey(envelope, meta);
                const fileKey = await importFileKey(fileKeyBytes);
                const metadata = await authenticatedFileMetadata(meta, fileKey);
                return { fileKeyBytes, fileKey, metadata, fileMeta: meta, authenticatedHash: envelope.ciphertext_sha256 };
            } catch (cause) {
                lastError = cause;
            }
        }
        throw fileIntegrityError(lastError);
    }

    async function fetchFileKeyBytes(fileId, conversationType, expectedAlgorithm) {
        const auth = window.iChatAuthenticatedE2EE;
        const meta = await window.apiFetch('/api/files/' + fileId + '/');
        if (!meta.encrypted_file_key) {
            if (expectedAlgorithm && expectedAlgorithm === auth?.v3Algorithm) throw fileIntegrityError();
            throw new Error('No file key available for this user');
        }

        const wrapped = meta.encrypted_file_key;
        const copies = Array.isArray(wrapped.recipient_copies) ? wrapped.recipient_copies : [];
        let candidates = [wrapped, ...copies].filter(envelope => !expectedAlgorithm || envelope.algorithm === expectedAlgorithm);
        if (!expectedAlgorithm && candidates.some(envelope => envelope.algorithm !== auth?.v3Algorithm)) {
            candidates = candidates.filter(envelope => envelope.algorithm !== auth?.v3Algorithm);
        }
        if (auth?.v3Algorithm && (expectedAlgorithm === auth.v3Algorithm ||
                candidates.some(envelope => envelope.algorithm === auth.v3Algorithm))) {
            return readV3FileKey(fileId, meta, candidates);
        }
        if (!candidates.length) throw new Error('No authenticated file key is available for this attachment.');
        const e2eeModule = conversationType === 'group'
            ? window.iChatGroupE2EE : window.iChatPrivateE2EE;
        if (!e2eeModule || typeof e2eeModule.unwrapFileKey !== 'function') {
            throw new Error('File key unwrapping is not available.');
        }
        for (const [index, envelope] of candidates.entries()) {
            const senderId = envelope.sender_id || meta.owner_id || 0;
            const unwrapMetadata = {
                conversation_id: meta.conversation_id,
                group_id: meta.conversation_id,
                membership_version: envelope.membership_version,
                sender_key_version: Number(senderId) === Number(meta.owner_id) ? meta.original_sender_key_version : null,
            };
            try {
                const fileKeyBytes = await e2eeModule.unwrapFileKey(envelope, fileId, window.myUserId, senderId, unwrapMetadata);
                return { fileKeyBytes, fileMeta: meta };
            } catch (error) {
                if (error && error.code === 'peer_key_changed' &&
                    error.key_change_reason === 'new_key_version' &&
                    error.key &&
                    typeof window.confirmRotatedPeerFingerprint === 'function' &&
                    typeof e2eeModule.trustPeerKey === 'function') {
                    const confirmed = await window.confirmRotatedPeerFingerprint(error.key, {
                        isGroup: conversationType === 'group',
                        groupId: conversationType === 'group' ? meta.conversation_id : null,
                    });
                    if (confirmed) {
                        e2eeModule.trustPeerKey(error.key);
                        const fileKeyBytes = await e2eeModule.unwrapFileKey(envelope, fileId, window.myUserId, senderId, unwrapMetadata);
                        return { fileKeyBytes, fileMeta: meta };
                    }
                }
                if (error.code !== 'local_key_missing' || index === candidates.length - 1) throw error;
            }
        }
    }

    function ensureImageUploadModal() {
        let modal = document.getElementById('image-upload-modal');
        if (modal) return modal;

        modal = document.createElement('div');
        modal.id = 'image-upload-modal';
        modal.className = 'image-upload-modal hidden';
        modal.innerHTML =
            '<div class="image-upload-backdrop" data-image-upload-cancel></div>' +
            '<div class="image-upload-panel" role="dialog" aria-modal="true" aria-labelledby="image-upload-title">' +
                '<div class="image-upload-header">' +
                    '<button type="button" class="image-upload-icon-btn" data-image-upload-cancel title="Cancel">' +
                        '<i data-lucide="x" class="w-5 h-5"></i>' +
                    '</button>' +
                    '<div class="image-upload-title" id="image-upload-title">发送 1 张照片</div>' +
                    '<button type="button" class="image-upload-icon-btn" title="More">' +
                        '<i data-lucide="more-vertical" class="w-5 h-5"></i>' +
                    '</button>' +
                '</div>' +
                '<div class="image-upload-body">' +
                    '<img class="image-upload-preview" alt="">' +
                    '<div class="image-upload-file-meta"></div>' +
                '</div>' +
                '<div class="image-upload-footer">' +
                    '<textarea class="image-upload-caption" rows="1" maxlength="2000" placeholder="添加说明..."></textarea>' +
                    '<button type="button" class="image-upload-send" title="Send">' +
                        '<i data-lucide="send" class="w-5 h-5"></i>' +
                    '</button>' +
                '</div>' +
            '</div>';
        document.body.appendChild(modal);
        return modal;
    }

    function showImageUploadModal(file, conversationId, conversationType, messageKind, consumeReply) {
        return new Promise(function (resolve, reject) {
            cancelImageUpload?.();
            const modal = ensureImageUploadModal();
            const preview = modal.querySelector('.image-upload-preview');
            const meta = modal.querySelector('.image-upload-file-meta');
            const captionInput = modal.querySelector('.image-upload-caption');
            const sendBtn = modal.querySelector('.image-upload-send');
            const title = modal.querySelector('.image-upload-title');
            const objectUrl = URL.createObjectURL(file);

            let closed = false;
            const cleanup = function () {
                cancelImageUpload = null;
                modal.classList.add('hidden');
                URL.revokeObjectURL(objectUrl);
                modal.querySelectorAll('[data-image-upload-cancel]').forEach(function (el) {
                    el.removeEventListener('click', onCancel);
                });
                sendBtn.removeEventListener('click', onSend);
                captionInput.removeEventListener('keydown', onKeydown);
            };
            const onCancel = function () {
                if (closed) return;
                closed = true;
                cleanup();
                resolve(false);
            };
            cancelImageUpload = onCancel;
            const onSend = async function () {
                if (closed) return;
                closed = true;
                const caption = captionInput.value.trim();
                cleanup();
                const replyToMessageId = consumeReply();
                try {
                    await startUploadFlow(file, conversationId, conversationType, messageKind, {
                        caption: caption,
                        replyToMessageId: replyToMessageId,
                    });
                    resolve(true);
                } catch (err) {
                    reject(err);
                }
            };
            const onKeydown = function (event) {
                if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
                    event.preventDefault();
                    onSend();
                }
                if (event.key === 'Escape') {
                    event.preventDefault();
                    onCancel();
                }
            };

            title.textContent = '发送 1 张照片';
            preview.src = objectUrl;
            meta.textContent = file.name + (file.size ? ' - ' + formatBytes(file.size) : '');
            captionInput.value = '';
            modal.classList.remove('hidden');
            modal.querySelectorAll('[data-image-upload-cancel]').forEach(function (el) {
                el.addEventListener('click', onCancel);
            });
            sendBtn.addEventListener('click', onSend);
            captionInput.addEventListener('keydown', onKeydown);
            setTimeout(function () {
                captionInput.focus();
                if (window.lucide && window.lucide.createIcons) {
                    window.lucide.createIcons({ nodes: modal.querySelectorAll('[data-lucide]') });
                }
            }, 0);
        });
    }

    // ── File picker ─────────────────────────────────────────────────────

    async function sendSelectedFile(file, conversationId, conversationType, messageKind, options) {
        if (!conversationId) {
            window.showToast && window.showToast('Please select a conversation first.');
            return;
        }

        messageKind = messageKind || 'file';
        options = options || {};

        if (!file) return;
        if (file.size === 0) {
            window.showToast && window.showToast('文件为空或无法读取，请重新选择文件。');
            return;
        }

        const shouldPromoteImage = options.promoteImages !== false;
        const actualKind = shouldPromoteImage && file.type && file.type.indexOf('image/') === 0
            ? 'image'
            : messageKind;

        const limit = actualKind === 'image' ? MAX_IMAGE_SIZE
            : actualKind === 'sticker' ? 2 * 1024 * 1024
            : MAX_FILE_SIZE;
        if (file.size > limit) {
            window.showToast && window.showToast('File too large. Maximum size: ' + (limit / 1024 / 1024) + ' MB.');
            return;
        }

        try {
            const consumeReply = options.consumeReply || consumeCurrentReply;
            if (actualKind === 'image' && options.showImageModal !== false) {
                await showImageUploadModal(file, conversationId, conversationType, actualKind, consumeReply);
            } else {
                const replyToMessageId = consumeReply();
                await startUploadFlow(file, conversationId, conversationType, actualKind, {
                    replyToMessageId: replyToMessageId,
                });
            }
        } catch (err) {
            console.error('File upload failed:', err);
            const fallback = 'Upload failed: ' + (err.message || 'Unknown error') +
                (err.resumeGuidance ? ' — ' + err.resumeGuidance : '');
            window.showToast?.(window.e2eeSendErrorLabel?.(err.code, fallback) || fallback);
        }
    }

    async function sendSelectedFiles(files, conversationId, conversationType, messageKind, options) {
        const list = Array.from(files || []).filter(Boolean);
        for (const file of list) {
            await sendSelectedFile(file, conversationId, conversationType, messageKind, options);
        }
    }

    // Read actual bytes because Android providers can report zero size.
    async function pickAndroidDocument(files) {
        const picked = await files.pickSource();
        if (picked.code === 'source_busy') {
            throw new Error('文件提供方仍在处理之前的请求，请稍后重试。');
        }
        if (!picked.ok || !picked.value) throw new Error('无法打开文件，请检查读取权限。');
        if (picked.value.canceled) return null;
        const { sourceToken, name, type } = picked.value;
        if (!sourceToken) throw new Error('未能打开文件。');
        const limit = String(type || '').toLowerCase().startsWith('image/') ? MAX_IMAGE_SIZE : MAX_FILE_SIZE;
        const controller = new AbortController();
        const composer = document.getElementById('chat-input-normal-wrapper');
        const cancel = composer ? document.createElement('button') : null;
        const expiresAt = Date.now() + ANDROID_READ_TIMEOUT_MS;
        let timedOut = false;
        const deadline = setTimeout(() => {
            timedOut = true;
            controller.abort();
        }, ANDROID_READ_TIMEOUT_MS);
        if (cancel) {
            cancel.type = 'button';
            cancel.className = 'file-image-retry';
            cancel.textContent = '取消读取附件';
            cancel.addEventListener('click', () => controller.abort());
            composer.prepend(cancel);
        }
        let offset = 0, done = false;
        const parts = [];
        try {
            while (!done) {
                const result = await files.readChunk({ sourceToken, offset }, controller.signal);
                if (timedOut || Date.now() >= expiresAt) throw new Error('读取附件超时，请重新选择。');
                if (controller.signal.aborted) {
                    return null;
                }
                const chunk = result.ok && result.value;
                if (chunk?.tooLarge) throw new Error('文件不能超过 100 MiB。');
                if (chunk?.done) { done = true; break; }
                if (!chunk?.data) throw new Error('读取文件失败，请重新选择。');
                const raw = atob(chunk.data);
                const bytes = new Uint8Array(raw.length);
                for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
                offset += bytes.length;
                if (offset > limit) throw new Error('文件不能超过 ' + (limit / (1024 * 1024)) + ' MiB。');
                parts.push(bytes);
            }
            return new File(parts, name || 'attachment', { type: type || 'application/octet-stream' });
        } finally {
            clearTimeout(deadline);
            cancel?.remove();
            if (!done) void files.closeSource({ sourceToken });
        }
    }

    async function showFilePicker(conversationId, conversationType, messageKind) {
        if (!conversationId) {
            window.showToast && window.showToast('Please select a conversation first.');
            return;
        }

        messageKind = messageKind || 'file';

        const files = window.iChatAndroid?.files;
        if (messageKind === 'file' && files?.supportsOpen) {
            if (readingAndroidDocument) {
                window.showToast?.('正在读取已选文件，请稍候。');
                return;
            }
            const isSourceConversation = () => String(window.activeChatId) === String(conversationId);
            const reply = isSourceConversation() ? window.replyToMessage : null;
            const replyId = reply?.id || null;
            const consumeReply = () => {
                if (replyId && isSourceConversation() && window.replyToMessage === reply) clearReplyState();
                return replyId;
            };
            let file;
            readingAndroidDocument = true;
            try {
                file = await pickAndroidDocument(files);
            } catch (error) {
                window.showToast?.(error.message);
            } finally {
                readingAndroidDocument = false;
            }
            if (file) await sendSelectedFile(file, conversationId, conversationType, messageKind, { consumeReply });
            return;
        }

        // Create a temporary file input
        const input = document.createElement('input');
        input.type = 'file';

        if (messageKind === 'image') {
            input.accept = 'image/*';
        } else if (messageKind === 'sticker') {
            input.accept = 'image/png,image/webp';
        } else {
            input.accept = '*/*';
        }

        input.onchange = async function () {
            const file = input.files[0];
            await sendSelectedFile(file, conversationId, conversationType, messageKind);
        };

        input.click();
    }

    /**
     * Full upload → complete → send message flow.
     */
    async function startUploadFlow(file, conversationId, conversationType, messageKind, options) {
        const context = { conversationId, conversationType, messageKind };
        const resume = window.iChatUploadResume;
        const run = identity => uploadFile(file, context, options || {}, identity);
        return resume?.withUpload ? resume.withUpload(file, context, run) : run();
    }

    async function uploadFile(file, context, options, identity) {
        const { conversationId, conversationType, messageKind } = context;
        // Ask the resume store whether this exact file (matched by full-file
        // SHA-256 digest) has an unfinished upload for this conversation. A
        // matching plan reuses the same client_file_id, key, metadata
        // ciphertext and chunk nonces so chunks already on the server stay
        // valid and are not re-uploaded.
        const plan = await window.iChatUploadResume?.planUpload?.(file, context, identity) || { resume: false };
        const session = new UploadSession(file, conversationId, conversationType, messageKind, {
            ...options, digestHex: plan.digestHex, resume: plan.resume ? plan : null,
            resumeScope: plan.scope || identity?.scope,
            checkLease: identity?.checkLease,
        });

        // Show progress in UI
        const resumeNote = session.pendingMessage ? '正在确认附件消息' : plan.resume
            ? '继续上传，已传 ' + (plan.uploadedChunks ? plan.uploadedChunks.length : 0) +
              ' / ' + session.chunkCount + ' 个分块'
            : null;
        createUploadProgressElement(session.clientFileId, conversationId, file.name, resumeNote);
        session.onProgress = function (pct) {
            updateUploadProgress(session.clientFileId, pct);
        };

        try {
            if (session.pendingMessage) {
                // A stored send body was staged only after the server merged the file.
                session.fileId = plan.record.fileId;
                session.fileKey = plan.fileKey;
                session.fileKeyBytes = plan.fileKeyBytes;
                session.encryptedMetadata = plan.record.encryptedMetadata;
                session.ciphertextSha256 = plan.record.ciphertextSha256;
                session.status = 'completed';
                session._reportProgress(100);
            } else {
                window.showToast?.('Uploading: ' + file.name + '...');
                await session.init();
                await session.uploadAll();
                await session.complete();
                window.showToast?.('Upload complete. Sending file message...');
            }
            await sendFileMessage(session, conversationType);
        } catch (err) {
            if (err?.code === 'upload_expired') {
                if (session.status === 'uploading') await window.iChatUploadResume?.discardSession?.(session);
                removeUploadProgress(session.clientFileId);
                err.message = '上传会话已过期，请重新选择附件开始上传。';
            }
            let guidance = null;
            if (window.iChatUploadResume && typeof window.iChatUploadResume.failureGuidance === 'function') {
                guidance = window.iChatUploadResume.failureGuidance(session, err);
            }
            if (guidance) {
                err.resumeGuidance = guidance;
                updateUploadProgressNote(session.clientFileId, guidance);
            }
            throw err;
        }

        // Remove progress element
        removeUploadProgress(session.clientFileId);

        window.showToast && window.showToast('File sent!');
    }

    /**
     * Send the file message via REST API after upload is complete.
     */
    async function wrapMessageFileKeys(fileKeyBytes, fileId, conversationType, card, meta) {
        const auth = window.iChatAuthenticatedE2EE;
        if (auth?.v3Algorithm && card.algorithm === auth.v3Algorithm) {
            return auth.wrapV3FileKeys(fileKeyBytes, fileId, card, meta);
        }
        const group = conversationType === 'group';
        const e2ee = group ? window.iChatGroupE2EE : window.iChatPrivateE2EE;
        const senderId = Number(window.myUserId);
        const recipients = group ? card.recipients : [card];
        const ownVersion = recipients.find(recipient => Number(recipient.receiver_id) === senderId)?.receiver_key_version;
        const targets = ownVersion === card.sender_key_version ? recipients : [
            ...recipients, { receiver_id: senderId, receiver_key_version: card.sender_key_version },
        ];
        return Promise.all(targets.map(recipient => e2ee.wrapFileKey(
            fileKeyBytes, fileId, Number(recipient.receiver_id), {
                membership_version: card.membership_version,
                sender_key_version: card.sender_key_version,
                receiver_key_version: recipient.receiver_key_version,
            }
        )));
    }

    async function sendFileMessage(session, conversationType) {
        const auth = window.iChatAuthenticatedE2EE;
        const stagedPayload = session.pendingMessage ? JSON.parse(session.pendingMessage.body) : null;
        const clientMsgId = stagedPayload?.client_message_id || session.clientFileId ||
            (session.clientMessageId ||= crypto.randomUUID());
        const post = async body => {
            await session.requireUploadAccess?.();
            return window.apiFetch('/api/files/' + session.fileId + '/messages/', { method: 'POST', body });
        };
        const send = async options => {
            const intent = session.pendingMessage?.intent || {
                caption: session.caption,
                replyToMessageId: stagedPayload
                    ? (stagedPayload.reply_to_message_id ?? null)
                    : session.replyToMessageId,
            };
            const body = await prepareFileMessage(session, conversationType, clientMsgId, options, intent);
            await session.requireUploadAccess?.();
            // The server's idempotency check includes the ciphertext and wraps.
            // Save the exact body before the first attempt, then replay it verbatim.
            session.pendingMessage = await window.iChatUploadResume?.stageMessage?.(
                session, body, session.pendingMessage?.revision, intent) || { body, intent, revision: null };
            return post(session.pendingMessage.body);
        };
        let result;
        if (session.pendingMessage) {
            try {
                result = await post(session.pendingMessage.body);
            } catch (error) {
                // Only a definitive protocol rejection can safely rebuild the envelope.
                if (!auth?.canRetrySend?.(error)) throw error;
                result = await auth.retrySend(send, error);
            }
        } else {
            result = await (auth?.retrySend ? auth.retrySend(send) : send({}));
        }
        if (typeof session._clearResumeRecord === 'function') await session._clearResumeRecord();
        return result;
    }

    async function prepareFileMessage(session, conversationType, clientMsgId, { requireV3 }, intent) {
        const group = conversationType === 'group';
        const e2ee = group ? window.iChatGroupE2EE : window.iChatPrivateE2EE;
        const conv = window.conversationsById && window.conversationsById[session.conversationId];
        const messageType = session.messageKind || 'file';
        const plaintext = intent.caption || ('[' + messageType + ']');
        const fileId = session.fileId;
        const clientMessageId = clientMsgId;
        const replyToMessageId = intent.replyToMessageId ?? null;
        const binding = { clientMessageId, replyToMessageId, requireV3 };
        if (!conv || !e2ee) throw new Error('Conversation encryption is unavailable.');
        let cardEncryption;
        if (group) {
            const memberIds = await window.fetchGroupMemberIds(session.conversationId);
            const membershipVersion = window.conversationsById[session.conversationId]?.membership_version
                || conv.membership_version || window.activeMembershipVersion || 1;
            const options = {
                plaintext, conv, groupId: session.conversationId, messageType, fileId, membershipVersion, memberIds,
                ...binding,
            };
            cardEncryption = window.encryptGroupMessageWithTrustRetry
                ? await window.encryptGroupMessageWithTrustRetry(options)
                : await e2ee.encryptGroupMessage(options);
        } else {
            cardEncryption = window.encryptPrivateMessageWithTrustRetry
                ? await window.encryptPrivateMessageWithTrustRetry({ text: plaintext, conv, messageType, fileId, ...binding })
                : await e2ee.encryptPrivateMessage({
                    plaintext, conversationId: session.conversationId, receiverId: conv.peer_id, messageType, fileId,
                    ...binding,
                });
        }
        if (cardEncryption.algorithm === window.iChatAuthenticatedE2EE?.v3Algorithm &&
            !session.ciphertextSha256 && typeof session.computeCiphertextSha256 === 'function') {
            session.ciphertextSha256 = await session.computeCiphertextSha256();
        }
        const fileKeys = await wrapMessageFileKeys(session.fileKeyBytes, fileId, conversationType,
            cardEncryption, session.fileKeyMetadata?.());
        if (window.iChatAuthenticatedE2EE?.v3Algorithm &&
            cardEncryption.algorithm === window.iChatAuthenticatedE2EE.v3Algorithm) {
            return JSON.stringify({ ...cardEncryption, file_keys: fileKeys });
        }

        const body = {
            client_message_id: clientMsgId,
            conversation_id: session.conversationId,
            conversation_type: conversationType,
            message_type: messageType,
            file_keys: fileKeys,
            ciphertext: cardEncryption.ciphertext || '',
            nonce: cardEncryption.nonce || '',
            auth_tag: cardEncryption.auth_tag || '',
            sender_ephemeral_public_key: cardEncryption.sender_ephemeral_public_key,
            sender_copy: cardEncryption.sender_copy,
            algorithm: cardEncryption.algorithm || 'AES-256-GCM',
            sender_key_version: cardEncryption.sender_key_version || 0,
            receiver_key_version: cardEncryption.receiver_key_version || 0,
            reply_to_message_id: replyToMessageId || undefined,
        };

        // For single chat, also need receiver_id
        if (conversationType === 'single') {
            body.receiver_id = conv ? conv.peer_id : 0;
        }

        // For group chat, add recipients with per-member ciphertext
        if (conversationType === 'group') {
            body.membership_version = cardEncryption.membership_version;
            body.recipients = cardEncryption.recipients || [];
        }

        return JSON.stringify(body);
    }

    async function prepareV3Forward(source, targetConv, messageType) {
        if (source.authenticatedHash) return source;
        const meta = source.fileMeta;
        let metadata, plaintext;
        try {
            const key = await importFileKey(source.fileKeyBytes);
            metadata = await decryptMetadata(meta, key);
            const ciphertext = await downloadCiphertext(meta.file_id);
            const count = metadata.chunk_count ?? meta.chunks.length;
            plaintext = await assembleVerifiedFile(ciphertext, meta.chunks, key, meta.client_file_id,
                count, metadata.plain_size_bytes);
            if (typeof metadata.original_name === 'string' && typeof metadata.mime_type === 'string' &&
                Number.isSafeInteger(metadata.chunk_size_bytes) && metadata.chunk_size_bytes > 0 &&
                metadata.chunk_count === Math.ceil(metadata.plain_size_bytes / metadata.chunk_size_bytes) &&
                await window.iChatCrossSigning.hexDigest(ciphertext) === meta.ciphertext_sha256) return source;
        } catch (cause) {
            throw fileIntegrityError(cause);
        }
        // Historical uploads lack authenticated chunk counts. Give the forwarded
        // copy fresh metadata and a content hash without changing the original.
        const file = new File(plaintext, metadata.original_name, { type: metadata.mime_type });
        const session = new UploadSession(file, targetConv.id, targetConv.type, messageType);
        await session.init();
        await session.uploadAll();
        await session.complete();
        return { fileKeyBytes: session.fileKeyBytes, fileMeta: { ...session.fileKeyMetadata(), file_id: session.fileId } };
    }

    // ── Progress UI helpers ─────────────────────────────────────────────

    function createUploadProgressElement(clientFileId, conversationId, fileName, noteText) {
        document.getElementById('file-progress-' + clientFileId)?.remove();

        let layer = document.getElementById('file-upload-progress-layer');
        if (!layer) {
            layer = document.createElement('div');
            layer.id = 'file-upload-progress-layer';
            layer.className = 'file-upload-progress-layer';
            const history = document.getElementById('message-history-container');
            const host = history && history.parentNode ? history.parentNode : document.body;
            host.appendChild(layer);
        }

        const container = document.createElement('div');
        container.id = 'file-progress-' + clientFileId;
        container.className = 'file-upload-progress';
        container.dataset.conversationId = String(conversationId);
        container.hidden = container.dataset.conversationId !== String(window.activeChatId);
        container.innerHTML =
            '<div class="file-upload-progress-info">' +
                '<span class="file-upload-progress-name">' + escapeHtml(fileName) + '</span>' +
                '<span class="file-upload-progress-pct">0%</span>' +
            '</div>' +
            '<div class="file-upload-progress-track">' +
                '<div class="file-upload-progress-bar" style="width:0%"></div>' +
            '</div>' +
            (noteText ? '<div class="file-upload-progress-note">' + escapeHtml(noteText) + '</div>' : '');

        layer.appendChild(container);
    }

    function syncUploadProgress(conversationId) {
        const layer = document.getElementById('file-upload-progress-layer');
        if (!layer) return;
        for (const entry of layer.children) {
            entry.hidden = entry.dataset.conversationId !== String(conversationId);
        }
    }

    /** Update (or add) the small status/hint line under a progress bar. */
    function updateUploadProgressNote(clientFileId, noteText) {
        const el = document.getElementById('file-progress-' + clientFileId);
        if (!el) return;
        let note = el.querySelector('.file-upload-progress-note');
        if (!note) {
            note = document.createElement('div');
            note.className = 'file-upload-progress-note';
            el.appendChild(note);
        }
        note.textContent = noteText || '';
    }

    function updateUploadProgress(clientFileId, percent) {
        const el = document.getElementById('file-progress-' + clientFileId);
        if (!el) return;
        const bar = el.querySelector('.file-upload-progress-bar');
        const pct = el.querySelector('.file-upload-progress-pct');
        if (bar) bar.style.width = percent + '%';
        if (pct) pct.textContent = percent + '%';
    }

    function removeUploadProgress(clientFileId) {
        const el = document.getElementById('file-progress-' + clientFileId);
        if (el) {
            el.style.opacity = '0';
            el.style.transition = 'opacity 0.3s';
            setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 350);
        }
    }

    function escapeHtml(str) {
        const div = document.createElement('div');
        div.textContent = str;
        return div.innerHTML;
    }

    // ── CSRF helper ─────────────────────────────────────────────────────

    function getCookie(name) {
        let cookieValue = null;
        if (document.cookie && document.cookie !== '') {
            const cookies = document.cookie.split(';');
            for (let i = 0; i < cookies.length; i++) {
                const cookie = cookies[i].trim();
                if (cookie.substring(0, name.length + 1) === (name + '=')) {
                    cookieValue = decodeURIComponent(cookie.substring(name.length + 1));
                    break;
                }
            }
        }
        return cookieValue;
    }

    // ── Native save / open (P4 T19, Electron only) ──────────────────────
    //
    // In the Chromium build a Blob reaches disk through an <a download>. Inside
    // the desktop shell that anchor is bound to the app origin, so the browser
    // download manager may place the file anywhere or drop it silently - the
    // user cannot tell whether the bytes landed. When the narrow native bridge
    // is present the decrypted bytes go through an OS save dialog instead.

    const NATIVE_WRITE_CHUNK_BYTES = 2 * 1024 * 1024; // mirrors desktop/file-io.js

    function nativeFileBridge() {
        const bridge = window.iChatDesktop || window.iChatAndroid;
        return bridge && bridge.files && typeof bridge.files.pickSaveTarget === 'function'
            ? bridge.files
            : null;
    }

    // Error text keyed by the codes desktop/file-io.js raises. "交付" wording
    // for the codes a user can actually act on; everything else falls back.
    const NATIVE_FILE_MESSAGES = {
        not_found: '上次的保存凭证已失效，请重新下载。',
        expired: '下载超时，请重新下载。',
        offset_mismatch: '写入位置不一致，已中止，请重新下载。',
        write_failed: '写入失败：磁盘已满或文件被占用。',
        blocked_type: '出于安全考虑，安装包和脚本不能直接打开，请在下载目录中查看。',
        open_failed: '打开失败：系统没有关联的应用。文件已保存，可在下载目录中打开。',
        incomplete: '文件没有接收完整，已中止，请重新下载。',
        too_many_grants: '同时进行的下载过多，请等待其他下载完成或稍后重试。',
        too_large: '文件超过允许的大小上限，无法保存。',
        invalid_target: '所选位置不可用，请换一个目录再试。',
        dialog_in_progress: '已有一个保存对话框打开，请先处理它。',
        target_in_use: '该文件正在被另一个下载写入，请等它完成、换一个文件名，或稍后再试。',
    };

    function describeNativeFileError(err) {
        const code = err && err.code;
        if (code && NATIVE_FILE_MESSAGES[code]) return NATIVE_FILE_MESSAGES[code];
        return '保存失败：' + ((err && (err.message || err.toString())) || '未知错误');
    }

    function rewrapNativeFileError(err) {
        const wrapped = new Error(describeNativeFileError(err));
        wrapped.cause = err;
        wrapped.nativeCode = err && err.code;
        return wrapped;
    }

    /**
     * Unwrap the `{ok, value|code}` envelope main.js resolves with.
     *
     * `ipcMain.handle` only carries `message` across the process boundary, so a
     * thrown error would lose its code and every message above would collapse
     * into "Error invoking remote method ...". Expected failures therefore come
     * back as data and are re-thrown here, inside the renderer, where the code
     * is still intact (review round 1, verified on Electron 39.8.10).
     */
    async function callNativeFileBridge(operation) {
        const envelope = await operation();
        if (envelope && envelope.ok === false) {
            const error = new Error(envelope.code);
            error.code = envelope.code;
            if (envelope.detail !== undefined) error.detail = envelope.detail;
            throw error;
        }
        if (!envelope || envelope.ok !== true) {
            throw new Error('保存通道返回了无法识别的响应。');
        }
        return envelope.value;
    }

    /**
     * Ask for a save target, then stream the blob through the native writer.
     *
     * @param {Blob} blob - decrypted bytes
     * @param {{original_name?: string, name?: string}} [metadata]
     * @returns {Promise<{status: 'canceled'|'saved', fileName?: string, token?: string, canceled?: boolean}>}
     */
    async function saveBlobToDisk(blob, metadata) {
        const bridge = nativeFileBridge();
        if (!bridge) return { status: 'canceled', canceled: true };
        // Review round 1 (MAJOR): a 0-byte file is legitimate (file-io.js seals
        // it), so it must take the native path too instead of being pushed back
        // into the invisible browser download.
        if (!blob || typeof blob.size !== 'number') {
            throw new Error('文件内容不可用，无法保存。');
        }
        const fileName = String((metadata && (metadata.original_name || metadata.name)) || '')
            .replace(/[\\/]+$/, '') || 'download';

        let target;
        try {
            target = await callNativeFileBridge(function () {
                return bridge.pickSaveTarget({ fileName: fileName, totalBytes: blob.size });
            });
        } catch (err) {
            throw rewrapNativeFileError(err);
        }
        if (!target || target.canceled) return { status: 'canceled', canceled: true };

        let offset = 0;
        try {
            while (offset < blob.size) {
                const chunkSize = window.iChatAndroid ? 128 * 1024 : NATIVE_WRITE_CHUNK_BYTES;
                const slice = blob.slice(offset, Math.min(offset + chunkSize, blob.size));
                const chunk = new Uint8Array(await slice.arrayBuffer());
                // btoa() only accepts a binary string; 2 MiB keeps the argv-free
                // JSON payload and the base64 copy comfortably bounded.
                let binary = '';
                for (let i = 0; i < chunk.length; i += 0x8000) {
                    binary += String.fromCharCode.apply(null, chunk.subarray(i, i + 0x8000));
                }
                const result = await callNativeFileBridge(function () {
                    return bridge.writeChunk({
                        token: target.token,
                        offset: offset,
                        dataBase64: btoa(binary),
                    });
                });
                if (!result || result.written !== offset + chunk.length) {
                    const mismatch = new Error('offset_mismatch');
                    mismatch.code = 'offset_mismatch';
                    throw mismatch;
                }
                offset = result.written;
            }
            await callNativeFileBridge(function () {
                return bridge.seal({ token: target.token });
            });
        } catch (err) {
            // Round 2 review (MAJOR): hand the quota slot back. A retry starts a
            // fresh grant, so repeatedly failing saves (disk full, locked file)
            // cannot lock the user out of saving anything else for 30 minutes.
            if (typeof bridge.release === 'function') {
                try {
                    await callNativeFileBridge(function () {
                        return bridge.release({ token: target.token });
                    });
                } catch (_) { /* best effort: the TTL reclaims it eventually */ }
            }
            throw rewrapNativeFileError(err);
        }
        return {
            status: 'saved',
            // Android's document picker grants a one-shot write, not an open handle.
            token: window.iChatAndroid ? undefined : target.token,
            fileName: (target && target.fileName) || fileName,
        };
    }

    /**
     * Open a file this session saved. Resolves to a status instead of throwing
     * for the expected "the OS refused" cases so callers can show a hint.
     */
    async function openSavedFile(token) {
        const bridge = nativeFileBridge();
        if (!bridge) return { status: 'unsupported' };
        try {
            const result = await callNativeFileBridge(function () {
                return bridge.openDownloaded({ token: token });
            });
            return { status: 'opened', fileName: result && result.fileName };
        } catch (err) {
            return { status: 'failed', reason: describeNativeFileError(err), code: err && err.code };
        }
    }

    // ── Public API ──────────────────────────────────────────────────────

    window.iChatFileTransfer = {
        // Constants
        FILE_ALGORITHM: FILE_ALGORITHM,
        CHUNK_SIZE: CHUNK_SIZE,
        MAX_FILE_SIZE: MAX_FILE_SIZE,

        // Crypto primitives
        generateFileKey: generateFileKey,
        importFileKey: importFileKey,
        encryptFileChunk: encryptFileChunk,
        decryptFileChunk: decryptFileChunk,
        encryptFileMetadata: encryptFileMetadata,
        decryptFileMetadata: decryptFileMetadata,
        wrapFileKey: wrapFileKey,
        unwrapFileKey: unwrapFileKey,

        // Upload
        UploadSession: UploadSession,
        startUploadFlow: startUploadFlow,
        sendFileMessage: sendFileMessage,
        wrapMessageFileKeys: wrapMessageFileKeys,
        prepareV3Forward: prepareV3Forward,
        sendSelectedFile: sendSelectedFile,
        sendSelectedFiles: sendSelectedFiles,

        // Download
        downloadAndDecryptFile: downloadAndDecryptFile,
        fetchAndDecryptFile: fetchAndDecryptFile,
        fetchFileKeyBytes: fetchFileKeyBytes,

        // Native save (Android/Electron), open (Electron)
        nativeSaveAvailable: function () { return nativeFileBridge() !== null; },
        saveBlobToDisk: saveBlobToDisk,
        openSavedFile: openSavedFile,

        // UI
        showFilePicker: showFilePicker,
        dismissImageUpload() {
            if (!cancelImageUpload) return false;
            cancelImageUpload();
            return true;
        },
        syncUploadProgress: syncUploadProgress,
    };

    console.log('[file-transfer] Module loaded');
})();
