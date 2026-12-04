(function () {
  'use strict';

  const IDENTITY_ALGORITHM = 'ECDH-P256';
  const MESSAGE_ALGORITHM = 'AES-256-GCM';
  const HKDF_INFO = 'chat-message-encryption-v1';
  const TRUST_STORAGE_PREFIX = 'ichat_peer_identity:';

  class GroupChatCryptoError extends Error {
    constructor(code, message) {
      super(message);
      this.name = 'GroupChatCryptoError';
      this.code = code;
    }
  }

  function requireInteger(value, field) {
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      console.error(
        '[GroupE2EE] invalid_metadata:',
        `field="${field}"`,
        `value=${JSON.stringify(value)}`,
        `type=${typeof value}`,
        `parsed=${parsed}`,
      );
      throw new GroupChatCryptoError('invalid_metadata', `${field} must be a positive integer.`);
    }
    return parsed;
  }

  function currentRecord() {
    const record = window.iChatKeyManager && window.iChatKeyManager.loadCurrentRecord();
    if (!record || !record.key_version) {
      throw new GroupChatCryptoError(
        'local_key_missing',
        'Local private key is missing. Import your key backup or initialize a new identity key.'
      );
    }
    return record;
  }

  function bytesToBase64(bytes) {
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
  }

  function base64ToBytes(value, field) {
    if (typeof value !== 'string' || !value) {
      throw new GroupChatCryptoError('invalid_ciphertext', `${field} must be Base64 text.`);
    }
    try {
      const binary = atob(value);
      const bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
      if (bytesToBase64(bytes) !== value) throw new Error('Non-canonical Base64.');
      return bytes;
    } catch (error) {
      throw new GroupChatCryptoError('invalid_ciphertext', `${field} must be valid Base64 text.`);
    }
  }

  async function importPrivateKey(privateKeyJwk) {
    if (privateKeyJwk && privateKeyJwk.type === 'private') return privateKeyJwk;
    return window.crypto.subtle.importKey(
      'jwk',
      privateKeyJwk,
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      ['deriveBits']
    );
  }

  async function currentPrivateKey(localRecord, keyVersion = null) {
    if (
      window.iChatKeyManager &&
      typeof window.iChatKeyManager.getCurrentPrivateKey === 'function'
    ) {
      const key = await window.iChatKeyManager.getCurrentPrivateKey(keyVersion);
      if (key) return key;
    }
    if (
      localRecord.private_key &&
      (keyVersion === null || Number(localRecord.key_version) === Number(keyVersion))
    ) {
      return importPrivateKey(localRecord.private_key);
    }
    throw new GroupChatCryptoError(
      'local_key_missing',
      'Local private key is missing. Import your key backup or initialize a new identity key.'
    );
  }

  async function importPublicKey(identityPublicKey) {
    return window.crypto.subtle.importKey(
      'spki',
      base64ToBytes(identityPublicKey, 'identity_public_key'),
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      []
    );
  }

  function groupContext(metadata) {
    return [
      'group',
      requireInteger(metadata.group_id, 'group_id'),
      requireInteger(metadata.membership_version, 'membership_version'),
      requireInteger(metadata.sender_id, 'sender_id'),
      requireInteger(metadata.receiver_id, 'receiver_id'),
      requireInteger(metadata.sender_key_version, 'sender_key_version'),
      requireInteger(metadata.receiver_key_version, 'receiver_key_version')
    ].join(':');
  }

  async function deriveGroupSessionKeyWithPublicKey(localPrivateKey, remotePublicKey, metadata) {
    const contextBytes = new TextEncoder().encode(groupContext(metadata));
    const salt = await window.crypto.subtle.digest('SHA-256', contextBytes);
    const sharedSecret = await window.crypto.subtle.deriveBits(
      { name: 'ECDH', public: remotePublicKey },
      localPrivateKey,
      256
    );
    const hkdfKey = await window.crypto.subtle.importKey('raw', sharedSecret, 'HKDF', false, ['deriveKey']);
    return window.crypto.subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt,
        info: new TextEncoder().encode(HKDF_INFO)
      },
      hkdfKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    );
  }

  async function deriveGroupSessionKey(localPrivateKey, remoteIdentityPublicKey, metadata) {
    return deriveGroupSessionKeyWithPublicKey(
      localPrivateKey,
      await importPublicKey(remoteIdentityPublicKey),
      metadata
    );
  }

  async function encryptText(plaintext, sessionKey) {
    if (typeof plaintext !== 'string' || !plaintext) {
      throw new GroupChatCryptoError('invalid_plaintext', 'Message text cannot be empty.');
    }
    const nonce = window.crypto.getRandomValues(new Uint8Array(12));
    const encrypted = new Uint8Array(await window.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce, tagLength: 128 },
      sessionKey,
      new TextEncoder().encode(plaintext)
    ));
    const tagStart = encrypted.length - 16;
    return {
      ciphertext: bytesToBase64(encrypted.slice(0, tagStart)),
      nonce: bytesToBase64(nonce),
      auth_tag: bytesToBase64(encrypted.slice(tagStart)),
      algorithm: MESSAGE_ALGORITHM
    };
  }

  async function decryptText(encryptedPayload, sessionKey) {
    if (encryptedPayload.algorithm !== MESSAGE_ALGORITHM) {
      throw new GroupChatCryptoError('unsupported_algorithm', 'Unsupported group-message algorithm.');
    }
    const ciphertext = base64ToBytes(encryptedPayload.ciphertext, 'ciphertext');
    const nonce = base64ToBytes(encryptedPayload.nonce, 'nonce');
    const authTag = base64ToBytes(encryptedPayload.auth_tag, 'auth_tag');
    if (nonce.length !== 12 || authTag.length !== 16) {
      throw new GroupChatCryptoError('invalid_ciphertext', 'Encrypted message metadata is malformed.');
    }
    const encrypted = new Uint8Array(ciphertext.length + authTag.length);
    encrypted.set(ciphertext);
    encrypted.set(authTag, ciphertext.length);
    try {
      const plaintext = await window.crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: nonce, tagLength: 128 },
        sessionKey,
        encrypted
      );
      return new TextDecoder().decode(plaintext);
    } catch (error) {
      throw new GroupChatCryptoError(
        'damaged_ciphertext',
        'This message cannot be decrypted because its key changed or its ciphertext was damaged.'
      );
    }
  }

  function getCookie(name) {
    for (const rawCookie of document.cookie.split(';')) {
      const cookie = rawCookie.trim();
      if (cookie.startsWith(`${name}=`)) {
        return decodeURIComponent(cookie.slice(name.length + 1));
      }
    }
    return '';
  }

  async function fetchPublicKey(userId, keyVersion = null) {
    const cached = _getCachedPublicKey(userId, keyVersion);
    if (keyVersion != null && cached) return cached;

    const suffix = keyVersion != null ? `${requireInteger(keyVersion, 'key_version')}/` : '';
    let response;
    try {
      response = await fetch(`/api/keys/${encodeURIComponent(userId)}/${suffix}`, {
        cache: 'no-store', headers: window.iChatAuthenticatedE2EE?.capabilityHeaders
      });
    } catch (error) {
      if (keyVersion == null && cached && error.name === 'TypeError') return cached;
      throw new GroupChatCryptoError('peer_key_unavailable', 'Unable to load the encryption key.');
    }
    if (response.status === 404) {
      throw new GroupChatCryptoError('peer_key_missing', `User ${userId} has not initialized an encryption key.`);
    }
    if (!response.ok) {
      throw new GroupChatCryptoError('peer_key_unavailable', `Unable to load the encryption key for user ${userId}.`);
    }
    const payload = await response.json();
    const key = payload.key;
    if (
      !key ||
      requireInteger(key.user_id, 'user_id') !== requireInteger(userId, 'user_id') ||
      (keyVersion != null && requireInteger(key.key_version, 'key_version') !== requireInteger(keyVersion, 'key_version')) ||
      key.algorithm !== IDENTITY_ALGORITHM
    ) {
      throw new GroupChatCryptoError('invalid_peer_key', 'The identity-key response is invalid or unsupported.');
    }
    // Cache the fetched key
    _cachePublicKey(key.user_id, key.key_version, key);
    return key;
  }

  async function fetchBatchPublicKeys(userIds) {
    const response = await fetch('/api/keys/batch/', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...window.iChatAuthenticatedE2EE?.capabilityHeaders,
        'X-CSRFToken': getCookie('csrftoken')
      },
      body: JSON.stringify({ user_ids: userIds })
    });
    if (!response.ok) {
      throw new GroupChatCryptoError('peer_key_unavailable', 'Unable to load member encryption keys.');
    }
    const payload = await response.json();
    const keyMap = {};
    for (const key of (payload.keys || [])) {
      if (key.algorithm === IDENTITY_ALGORITHM) {
        keyMap[String(key.user_id)] = key;
        _cachePublicKey(key.user_id, key.key_version, key);
      }
    }
    return keyMap;
  }

  function loadPeerTrust(userId) {
    const _ownerId = (
      typeof window !== 'undefined' && window.iChatKeyManager &&
      typeof window.iChatKeyManager.loadCurrentRecord === 'function' &&
      window.iChatKeyManager.loadCurrentRecord() &&
      window.iChatKeyManager.loadCurrentRecord().user_id
    ) || (typeof window !== 'undefined' && window.myUserId) || (typeof myUserId !== 'undefined' ? myUserId : null);
    // M0: strictly scope trust records per account (`u:{uid}:ichat_peer_identity:{peer}`).
    // Never fall back to unscoped `ichat_peer_identity:*` when an account is active.
    const storageKey = _ownerId
      ? `u:${_ownerId}:${TRUST_STORAGE_PREFIX}${userId}`
      : `${TRUST_STORAGE_PREFIX}${userId}`;
    const previous = localStorage.getItem(storageKey);
    if (!previous) return null;
    let trusted;
    try {
      trusted = JSON.parse(previous);
    } catch (error) {
      throw new GroupChatCryptoError(
        'peer_trust_invalid',
        'The saved member security-key record is damaged. Clear it and verify the fingerprint again.'
      );
    }
    if (!trusted || typeof trusted !== 'object') {
      throw new GroupChatCryptoError(
        'peer_trust_invalid',
        'The saved member security-key record is damaged. Clear it and verify the fingerprint again.'
      );
    }
    if (!trusted.versions) {
      trusted.versions = {};
      if (trusted.key_version && trusted.key_fingerprint) {
        trusted.versions[String(trusted.key_version)] = trusted.key_fingerprint;
      }
    }
    return trusted;
  }

  function rememberPeerIdentity(key, options = {}) {
    const trusted = loadPeerTrust(key.user_id);
    if (trusted) {
      const versionStr = String(key.key_version);
      const trustedFingerprint = trusted.versions[versionStr];
      if (trustedFingerprint !== key.key_fingerprint) {
        if (!trustedFingerprint && options.allowHistoricalIdentity &&
            window.iChatAuthenticatedE2EE.isHistoricalIdentity(key, trusted)) return;
        if (!trustedFingerprint && options.allowNewVersionForDecrypt) {
          if (typeof CustomEvent === 'function' && typeof window.dispatchEvent === 'function') {
            window.dispatchEvent(new CustomEvent('ichat:peer-key-observed', {
              detail: {
                user_id: key.user_id,
                key_version: key.key_version,
                key_fingerprint: key.key_fingerprint
              }
            }));
          }
          return;
        }
        const error = new GroupChatCryptoError(
          'peer_key_changed',
          'A group member security key changed. Verify the new fingerprint before sending or decrypting group messages.'
        );
        error.key_change_reason = trustedFingerprint ? 'fingerprint_mismatch' : 'new_key_version';
        error.user_id = key.user_id;
        error.key_version = key.key_version;
        error.key_fingerprint = key.key_fingerprint;
        error.key = {
          user_id: key.user_id,
          key_version: key.key_version,
          key_fingerprint: key.key_fingerprint,
          ...(key.algorithm ? { algorithm: key.algorithm } : {}),
          ...(key.identity_public_key ? { identity_public_key: key.identity_public_key } : {})
        };
        throw error;
      }
      return;
    }
    const _ownerId = (
      typeof window !== 'undefined' && window.iChatKeyManager &&
      typeof window.iChatKeyManager.loadCurrentRecord === 'function' &&
      window.iChatKeyManager.loadCurrentRecord() &&
      window.iChatKeyManager.loadCurrentRecord().user_id
    ) || (typeof window !== 'undefined' && window.myUserId) || (typeof myUserId !== 'undefined' ? myUserId : null);
    const storageKey = _ownerId
      ? `u:${_ownerId}:${TRUST_STORAGE_PREFIX}${key.user_id}`
      : `${TRUST_STORAGE_PREFIX}${key.user_id}`;
    localStorage.setItem(storageKey, JSON.stringify({
      user_id: key.user_id,
      versions: {
        [String(key.key_version)]: key.key_fingerprint
      }
    }));
  }

  function trustPeerKey(key) {
    let trusted = loadPeerTrust(key.user_id);
    if (!trusted) {
      trusted = {
        user_id: key.user_id,
        versions: {}
      };
    }
    trusted.versions[String(key.key_version)] = key.key_fingerprint;
    const _ownerId = (
      typeof window !== 'undefined' && window.iChatKeyManager &&
      typeof window.iChatKeyManager.loadCurrentRecord === 'function' &&
      window.iChatKeyManager.loadCurrentRecord() &&
      window.iChatKeyManager.loadCurrentRecord().user_id
    ) || (typeof window !== 'undefined' && window.myUserId) || (typeof myUserId !== 'undefined' ? myUserId : null);
    const storageKey = _ownerId
      ? `u:${_ownerId}:${TRUST_STORAGE_PREFIX}${key.user_id}`
      : `${TRUST_STORAGE_PREFIX}${key.user_id}`;
    localStorage.setItem(storageKey, JSON.stringify(trusted));
    // An explicitly trusted rotation must also replace the cached send key.
    if (key.algorithm === IDENTITY_ALGORITHM && key.identity_public_key) {
      _cachePublicKey(key.user_id, key.key_version, key);
    }
  }

  function forgetPeerKey(userId) {
    const _ownerId = (
      typeof window !== 'undefined' && window.iChatKeyManager &&
      typeof window.iChatKeyManager.loadCurrentRecord === 'function' &&
      window.iChatKeyManager.loadCurrentRecord() &&
      window.iChatKeyManager.loadCurrentRecord().user_id
    ) || (typeof window !== 'undefined' && window.myUserId) || (typeof myUserId !== 'undefined' ? myUserId : null);
    const uid = requireInteger(userId, 'user_id');
    const storageKey = _ownerId
      ? `u:${_ownerId}:${TRUST_STORAGE_PREFIX}${uid}`
      : `${TRUST_STORAGE_PREFIX}${uid}`;
    localStorage.removeItem(storageKey);
  }

  async function encryptGroupMessage({
    plaintext, groupId, membershipVersion, memberIds, messageType = 'text', fileId = null,
    clientMessageId, replyToMessageId, requireV3
  }) {
    const auth = window.iChatAuthenticatedE2EE;
    requireInteger(groupId, 'group_id');
    requireInteger(membershipVersion, 'membership_version');
    if (!Array.isArray(memberIds) || memberIds.length === 0) {
      throw new GroupChatCryptoError('invalid_members', 'Member list must be a non-empty array.');
    }
    if (typeof plaintext !== 'string' || !plaintext) {
      throw new GroupChatCryptoError('invalid_plaintext', 'Message text cannot be empty.');
    }

    const uniqueMemberIds = [...new Set(memberIds.map(id => requireInteger(id, 'member_id')))];
    const v3 = await auth.encryptConversationV3?.({
      plaintext, conversationType: 'group', conversationId: groupId, memberIds: uniqueMemberIds,
      membershipVersion: Number(membershipVersion), messageType, fileId, clientMessageId, replyToMessageId, requireV3
    });
    if (v3) return v3;
    const local = currentRecord();
    const keyMap = await fetchBatchPublicKeys(uniqueMemberIds);
    const missingIds = uniqueMemberIds.filter(id => !keyMap[String(id)]);
    if (missingIds.length > 0) {
      throw new GroupChatCryptoError(
        'peer_key_missing',
        `Missing encryption keys for members: ${missingIds.join(', ')}`
      );
    }

    const senderId = requireInteger(local.user_id, 'local_user_id');
    const senderKeyVersion = requireInteger(local.key_version, 'local_key_version');
    const senderPrivate = await currentPrivateKey(local, senderKeyVersion);
    const bytes = new TextEncoder().encode(plaintext);
    const metadata = {
      group_id: groupId,
      membership_version: membershipVersion,
      sender_id: senderId,
      sender_key_version: senderKeyVersion,
      message_type: messageType,
      file_id: fileId
    };
    const recipients = [];
    for (const receiverId of uniqueMemberIds) {
      const receiverKey = keyMap[String(receiverId)];
      await auth.verifyFingerprint(receiverKey);
      if (receiverId !== senderId) rememberPeerIdentity(receiverKey);
      const receiverVersion = requireInteger(receiverKey.key_version, 'receiver_key_version');
      const envelope = await auth.seal({
        plaintext: bytes,
        info: auth.messageInfo(groupContext({
          ...metadata, receiver_id: receiverId, receiver_key_version: receiverVersion
        }), metadata),
        senderPrivate,
        senderPublic: local.identity_public_key,
        receiverPublic: receiverKey.identity_public_key
      });
      recipients.push({ ...envelope, receiver_id: receiverId, receiver_key_version: receiverVersion });
    }

    const senderCopy = await auth.seal({
      plaintext: bytes,
      info: auth.messageInfo(groupContext({
        ...metadata, receiver_id: senderId, receiver_key_version: senderKeyVersion
      }), metadata),
      senderPrivate,
      senderPublic: local.identity_public_key,
      receiverPublic: local.identity_public_key
    });

    return {
      algorithm: auth.algorithm,
      sender_key_version: senderKeyVersion,
      membership_version: membershipVersion,
      recipients,
      sender_copy: senderCopy
    };
  }

  async function decryptGroupMessage(payload) {
    const auth = window.iChatAuthenticatedE2EE;
    if (auth?.v3Algorithm && payload.algorithm === auth.v3Algorithm) {
      if (payload.conversation_type !== 'group' ||
          (payload.group_id != null && Number(payload.group_id) !== payload.conversation_id)) {
        throw new GroupChatCryptoError('invalid_metadata');
      }
      return auth.decryptV3Message(payload);
    }
    try {
      return await decryptGroupEnvelope(payload);
    } catch (error) {
      const copy = payload.recipient_copy;
      const localId = Number(window.iChatKeyManager?.loadCurrentRecord()?.user_id ||
        window.iChatKeyManager?.accountId?.() || window.myUserId);
      if (!copy || payload.algorithm !== copy.algorithm ||
          Number(payload.sender_id) !== localId || Number(payload.receiver_id) !== localId ||
          error.code !== 'local_key_missing') {
        throw error;
      }
      return decryptGroupEnvelope({
        ...payload,
        ciphertext: copy.ciphertext,
        nonce: copy.nonce,
        auth_tag: copy.auth_tag,
        sender_ephemeral_public_key: copy.sender_ephemeral_public_key,
        receiver_key_version: copy.receiver_key_version
      });
    }
  }

  async function decryptGroupEnvelope(payload) {
    const manager = window.iChatKeyManager;
    const local = manager?.loadCurrentRecord() || { user_id: manager?.accountId?.() || window.myUserId };
    const auth = window.iChatAuthenticatedE2EE;
    const authenticated = auth && payload.algorithm === auth.algorithm;
    if (payload.algorithm !== MESSAGE_ALGORITHM && !authenticated) {
      throw new GroupChatCryptoError('unsupported_algorithm', 'Unsupported group-message algorithm.');
    }

    const receiverId = requireInteger(payload.receiver_id, 'receiver_id');
    if (receiverId !== requireInteger(local.user_id, 'local_user_id')) {
      throw new GroupChatCryptoError('wrong_receiver', 'This encrypted group message belongs to another user.');
    }

    const receiverKeyVersion = requireInteger(payload.receiver_key_version, 'receiver_key_version');
    let privateKey;
    try {
      privateKey = await currentPrivateKey(local, receiverKeyVersion);
    } catch (cause) {
      throw authenticated ? auth.legacyKeyMissing(cause, payload, receiverKeyVersion, 'group') : cause;
    }

    const senderKeyVersion = requireInteger(payload.sender_key_version, 'sender_key_version');
    const senderId = requireInteger(payload.sender_id, 'sender_id');
    const isSelf = senderId === Number(local.user_id);
    if (authenticated) {
      const senderKey = isSelf ? null : await fetchPublicKey(senderId, senderKeyVersion);
      if (senderKey) await auth.verifyFingerprint(senderKey);
      const receiverPublic = await auth.localPublicKey(local, receiverKeyVersion, fetchPublicKey);
      const senderPublic = senderKey
        ? senderKey.identity_public_key
        : await auth.localPublicKey(local, senderKeyVersion, fetchPublicKey);
      let plaintext;
      try {
        plaintext = await auth.open({
          envelope: payload,
          info: auth.messageInfo(groupContext(payload), payload),
          receiverPrivate: privateKey,
          receiverPublic,
          senderPublic
        });
      } catch {
        throw new GroupChatCryptoError('sender_auth_failed', 'Unable to authenticate the encrypted message.');
      }
      if (senderKey) rememberPeerIdentity(senderKey, { allowHistoricalIdentity: true });
      return new TextDecoder().decode(plaintext);
    }

    const senderKey = await fetchPublicKey(senderId, senderKeyVersion);
    if (!isSelf) {
      rememberPeerIdentity(senderKey, { allowNewVersionForDecrypt: true });
    }

    const metadata = {
      group_id: requireInteger(payload.group_id, 'group_id'),
      membership_version: requireInteger(payload.membership_version, 'membership_version'),
      sender_id: senderId,
      receiver_id: receiverId,
      sender_key_version: senderKeyVersion,
      receiver_key_version: receiverKeyVersion
    };
    const sessionKey = payload.sender_ephemeral_public_key
      ? await deriveGroupSessionKey(
          privateKey,
          payload.sender_ephemeral_public_key,
          metadata
        )
      : await deriveGroupSessionKey(privateKey, senderKey.identity_public_key, metadata);
    return decryptText(payload, sessionKey);
  }

  async function fetchGroupMemberKeys(groupId) {
    const response = await fetch(`/api/groups/${encodeURIComponent(groupId)}/members/`, {
      headers: window.iChatAuthenticatedE2EE?.capabilityHeaders
    });
    if (response.status === 404) {
      throw new GroupChatCryptoError('group_not_found', 'Group chat does not exist or is not available.');
    }
    if (!response.ok) {
      throw new GroupChatCryptoError('group_unavailable', 'Unable to load group member information.');
    }
    const payload = await response.json();
    if (!payload.members || !Array.isArray(payload.members)) {
      throw new GroupChatCryptoError('invalid_group_data', 'Group member data is invalid.');
    }
    return payload;
  }

  // ── File key wrapping (for file transfer) ────────────────────────

  const FILE_KEY_WRAP_HKDF_INFO = 'ichat-file-key-wrap-v1';

  // ── In-memory public key cache (scoped per account) ─────────────
  const _publicKeyCache = new Map();  // key: `${userId}:v${keyVersion}`
  let _groupPublicKeyCacheOwnerId = null;

  const GROUP_PUBLIC_KEY_CACHE_STORAGE_KEY = 'ichat_e2ee_group_public_key_cache';
  function _currentGroupCacheOwnerId() {
    const rec = typeof window !== 'undefined' && window.iChatKeyManager &&
      typeof window.iChatKeyManager.loadCurrentRecord === 'function'
      ? window.iChatKeyManager.loadCurrentRecord()
      : null;
    if (rec && rec.user_id) return String(rec.user_id);
    if (typeof window !== 'undefined' && window.myUserId) return String(window.myUserId);
    if (typeof myUserId !== 'undefined' && myUserId) return String(myUserId);
    return null;
  }
  function _groupPublicKeyCacheStorageKey(ownerId) {
    return ownerId ? `u:${ownerId}:${GROUP_PUBLIC_KEY_CACHE_STORAGE_KEY}` : null;
  }
  function _ensureGroupPublicKeyCacheOwner() {
    const ownerId = _currentGroupCacheOwnerId();
    if (ownerId === _groupPublicKeyCacheOwnerId) return;
    _groupPublicKeyCacheOwnerId = ownerId;
    _publicKeyCache.clear();
    const storageKey = _groupPublicKeyCacheStorageKey(ownerId);
    if (!storageKey) return;
    try {
      const obj = JSON.parse(localStorage.getItem(storageKey) || '{}');
      for (const k of Object.keys(obj)) _publicKeyCache.set(k, obj[k]);
    } catch (_) {}
  }
  function _persistGroupPublicKeyCache() {
    const storageKey = _groupPublicKeyCacheStorageKey(_currentGroupCacheOwnerId());
    if (!storageKey) return;
    try {
      const obj = {};
      for (const [k, v] of _publicKeyCache) obj[k] = v;
      localStorage.setItem(storageKey, JSON.stringify(obj));
    } catch (_) {}
  }
  _ensureGroupPublicKeyCacheOwner();
  const PUBLIC_KEY_CACHE_MAX = 200;

  function _cachePublicKey(userId, keyVersion, key) {
    _ensureGroupPublicKeyCacheOwner();
    const cacheKey = `${userId}:v${keyVersion}`;
    if (_publicKeyCache.size >= PUBLIC_KEY_CACHE_MAX) {
      const firstKey = _publicKeyCache.keys().next().value;
      _publicKeyCache.delete(firstKey);
    }
    _publicKeyCache.set(cacheKey, key);
    _persistGroupPublicKeyCache();
  }

  function _getCachedPublicKey(userId, keyVersion) {
    if (typeof _ensureGroupPublicKeyCacheOwner === 'function') _ensureGroupPublicKeyCacheOwner();
    const cacheKey = `${userId}:v${keyVersion}`;
    const exact = _publicKeyCache.get(cacheKey);
    if (exact) return exact;
    // Historical ciphertext requires its exact version; a newer/older cached
    // key must not stand in for a cache miss. Only versionless sends fall back.
    if (keyVersion != null) return null;
    // Offline fallback: the send path may not know the key version yet -
    // fall back to the latest cached version for this user. startsWith
    // avoids regex-escaping pitfalls in string-constructed patterns.
    const prefix = userId + ":v";
    let best = null;
    let bestVersion = -1;
    for (const [k, v] of _publicKeyCache) {
      if (!k.startsWith(prefix)) continue;
      const ver = parseInt(k.slice(prefix.length), 10);
      if (Number.isFinite(ver) && ver > bestVersion) {
        bestVersion = ver;
        best = v;
      }
    }
    return best;
  }

  async function wrapFileKey(fileKeyBytes, fileId, holderId, metadata = {}) {
    const local = currentRecord();
    const auth = window.iChatAuthenticatedE2EE;
    const senderId = requireInteger(local.user_id, 'sender_id');
    const senderVersion = requireInteger(metadata.sender_key_version || local.key_version, 'sender_key_version');
    const self = Number(holderId) === senderId;
    const selfVersion = Number(metadata.receiver_key_version || senderVersion);
    const useSenderKey = self && selfVersion === senderVersion;
    const receiverKey = useSenderKey ? null : await fetchPublicKey(holderId, metadata.receiver_key_version || null);
    if (receiverKey) {
      await auth.verifyFingerprint(receiverKey);
      if (!self) rememberPeerIdentity(receiverKey);
    }
    const receiverVersion = useSenderKey ? senderVersion : requireInteger(receiverKey.key_version, 'receiver_key_version');
    const senderPublic = await auth.localPublicKey(local, senderVersion, fetchPublicKey);
    const membershipVersion = metadata.membership_version || window.activeMembershipVersion || 1;
    const { ciphertext, ...envelope } = await auth.seal({
      plaintext: fileKeyBytes,
      info: auth.fileKeyInfo(fileId, senderId, holderId, senderVersion, receiverVersion, membershipVersion),
      senderPrivate: await currentPrivateKey(local, senderVersion),
      senderPublic,
      receiverPublic: useSenderKey ? senderPublic : receiverKey.identity_public_key
    });

    return {
      ...envelope,
      holder_id: holderId,
      encrypted_file_key: ciphertext,
      sender_key_version: senderVersion,
      receiver_key_version: receiverVersion,
      membership_version: membershipVersion
    };
  }

  async function unwrapFileKey(wrapped, fileId, holderId, senderId, metadata) {
    const candidateIds = [];
    if (metadata && metadata.group_id) candidateIds.push(Number(metadata.group_id));
    if (window.activeChatId) candidateIds.push(Number(window.activeChatId));

    // Remove duplicates while preserving order, and filter to positive integers only
    const uniqueIds = [...new Set(candidateIds)].filter(id => Number.isInteger(id) && id > 0);

    console.log('[GroupE2EE.unwrapFileKey] Parameters:', {
      fileId,
      holderId,
      senderId,
      activeChatId: window.activeChatId,
      wrappedSenderKeyVer: wrapped.sender_key_version,
      wrappedReceiverKeyVer: wrapped.receiver_key_version,
      hasMetadata: !!metadata,
      candidateGroupIds: uniqueIds
    });

    const local = currentRecord();
    const localKeyVersion = wrapped.receiver_key_version || (metadata && metadata.receiver_key_version) || null;
    const auth = window.iChatAuthenticatedE2EE;
    if (auth && wrapped.algorithm === auth.algorithm) {
      const privateKey = await currentPrivateKey(local, localKeyVersion);
      const senderVersion = requireInteger(wrapped.sender_key_version, 'sender_key_version');
      const receiverVersion = requireInteger(wrapped.receiver_key_version, 'receiver_key_version');
      const senderKey = Number(senderId) === Number(local.user_id) ? null : await fetchPublicKey(senderId, senderVersion);
      if (senderKey) await auth.verifyFingerprint(senderKey);
      const key = await auth.open({
        envelope: { ...wrapped, ciphertext: wrapped.encrypted_file_key },
        info: auth.fileKeyInfo(fileId, senderId, holderId, senderVersion, receiverVersion, wrapped.membership_version),
        receiverPrivate: privateKey,
        receiverPublic: await auth.localPublicKey(local, receiverVersion, fetchPublicKey),
        senderPublic: senderKey
          ? senderKey.identity_public_key
          : await auth.localPublicKey(local, senderVersion, fetchPublicKey)
      });
      if (senderKey) rememberPeerIdentity(senderKey, { allowHistoricalIdentity: true });
      return key;
    }
    if (wrapped.algorithm && wrapped.algorithm !== MESSAGE_ALGORITHM) {
      throw new GroupChatCryptoError('unsupported_algorithm', 'Unsupported file key algorithm.');
    }

    const senderVersion = wrapped.sender_key_version || metadata?.sender_key_version;
    let senderKeys;
    if (wrapped.sender_ephemeral_public_key) {
      senderKeys = [{ key_version: senderVersion || 1, identity_public_key: wrapped.sender_ephemeral_public_key }];
    } else if (senderVersion) {
      senderKeys = [await fetchPublicKey(senderId, senderVersion)];
    } else {
      const response = await fetch('/api/keys/contacts/' + encodeURIComponent(senderId) + '/fingerprints/', {
        cache: 'no-store', headers: window.iChatAuthenticatedE2EE?.capabilityHeaders
      });
      if (!response.ok) throw new GroupChatCryptoError('peer_key_unavailable', 'Unable to load the sender key history.');
      const history = await response.json();
      senderKeys = (history.keys || []).filter(key => Number(key.user_id) === Number(senderId) &&
        key.algorithm === IDENTITY_ALGORITHM && Number.isSafeInteger(key.key_version) && key.key_version > 0);
      if (!senderKeys.length) throw new GroupChatCryptoError('peer_key_missing', 'No sender keys available.');
    }

    const ciphertext = base64ToBytes(wrapped.encrypted_file_key);
    const nonce = base64ToBytes(wrapped.nonce);
    const authTag = base64ToBytes(wrapped.auth_tag);
    const combined = new Uint8Array(ciphertext.length + authTag.length);
    combined.set(ciphertext, 0);
    combined.set(authTag, ciphertext.length);

    const aadStr = 'ichat-file-key-wrap-v1:' + fileId + ':' + holderId;
    console.log('[GroupE2EE.unwrapFileKey] AAD String:', aadStr);
    const aad = new TextEncoder().encode(aadStr);

    async function decryptWith(privateKey, receiverVersions, remotePublicKey, senderVersion) {
      const sharedSecret = await window.crypto.subtle.deriveBits(
        { name: 'ECDH', public: remotePublicKey }, privateKey, 256
      );
      const hkdfKey = await window.crypto.subtle.importKey('raw', sharedSecret, 'HKDF', false, ['deriveKey']);

      let lastError = null;

      for (const groupId of uniqueIds) {
        for (const receiverVersion of receiverVersions) {
          try {
            const testMetadata = {
              group_id: groupId,
              membership_version: wrapped.membership_version || (metadata && metadata.membership_version) || window.activeMembershipVersion || 1,
              sender_id: senderId,
              receiver_id: holderId,
              sender_key_version: senderVersion,
              receiver_key_version: receiverVersion,
            };

            const contextStr = groupContext(testMetadata);
            const contextBytes = new TextEncoder().encode(contextStr);
            const salt = await window.crypto.subtle.digest('SHA-256', contextBytes);

            const wrapSessionKey = await window.crypto.subtle.deriveKey(
              { name: 'HKDF', hash: 'SHA-256', salt, info: new TextEncoder().encode(FILE_KEY_WRAP_HKDF_INFO) },
              hkdfKey, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
            );

            const decrypted = await window.crypto.subtle.decrypt(
              { name: 'AES-GCM', iv: nonce, tagLength: 128, additionalData: aad },
              wrapSessionKey, combined
            );
            console.log('[GroupE2EE.unwrapFileKey] Decrypted successfully using groupId = ' + groupId);
            return new Uint8Array(decrypted);
          } catch (err) {
            lastError = err;
            console.warn('[GroupE2EE.unwrapFileKey] Decryption failed for groupId = ' + groupId + '. Error:', err);
          }
        }
      }

      throw lastError || new Error('No conversation context for the file key.');
    }

    let lastError;
    for (const senderKey of senderKeys) {
      try {
        const remote = await importPublicKey(senderKey.identity_public_key);
        try {
          return await decryptWith(await currentPrivateKey(local, localKeyVersion),
            [localKeyVersion || local.key_version], remote, senderKey.key_version);
        } catch (error) {
          if (wrapped.receiver_key_version || (error.name !== 'OperationError' && error.code !== 'local_key_missing')) {
            throw error;
          }
          const retained = await window.iChatKeyManager?.getUnversionedFileKey?.();
          if (!retained?.key) throw error;
          const versions = new Set([localKeyVersion, ...retained.versions, 1, local.key_version].filter(Boolean));
          return await decryptWith(retained.key, versions, remote, senderKey.key_version);
        }
      } catch (error) {
        if (senderKeys.length === 1) throw error;
        lastError = error;
      }
    }
    throw lastError;
  }

  async function wrapFileKeyForSelf(fileKeyBytes, fileId, holderId) {
    const local = currentRecord();
    const metadata = {
      group_id: window.activeChatId || 0,
      membership_version: window.activeMembershipVersion || 1,
      sender_id: holderId,
      receiver_id: holderId,
      sender_key_version: requireInteger(local.key_version, 'local_key_version'),
      receiver_key_version: requireInteger(local.key_version, 'local_key_version'),
    };
    return wrapFileKey(fileKeyBytes, fileId, holderId, metadata);
  }

  window.iChatGroupE2EE = {
    MESSAGE_ALGORITHM,
    GroupChatCryptoError,
    groupContext,
    deriveGroupSessionKey,
    encryptText,
    decryptText,
    encryptGroupMessage,
    decryptGroupMessage,
    fetchGroupMemberKeys,
    fetchBatchPublicKeys,
    loadPeerTrust,
    trustPeerKey,
    forgetPeerKey,
    // File transfer
    wrapFileKey,
    unwrapFileKey,
    wrapFileKeyForSelf,
  };
})();
