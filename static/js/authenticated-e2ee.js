(function () {
  'use strict';

  // RFC 9180 Auth mode, DHKEM(P-256, HKDF-SHA256), HKDF-SHA256, AES-256-GCM.
  // Each envelope uses a fresh encapsulation and seals exactly one record (sequence 0).
  const algorithm = 'HPKE-Auth-P256-HKDF-SHA256-AES256GCM';
  const curve = { name: 'ECDH', namedCurve: 'P-256' };
  const encoder = new TextEncoder();
  const version = encoder.encode('HPKE-v1');
  const kemSuite = new Uint8Array([75, 69, 77, 0, 16]);
  const hpkeSuite = new Uint8Array([72, 80, 75, 69, 0, 16, 0, 1, 0, 2]);
  const zeroSalt = new Uint8Array(32);
  const empty = new Uint8Array(0);

  function concat(...parts) {
    const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let offset = 0;
    for (const part of parts) {
      bytes.set(part, offset);
      offset += part.length;
    }
    return bytes;
  }

  function encodeBase64(bytes) {
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
  }

  function decodeBase64(value) {
    const bytes = Uint8Array.from(atob(value), character => character.charCodeAt(0));
    if (encodeBase64(bytes) !== value) throw new Error('Invalid HPKE envelope encoding.');
    return bytes;
  }

  async function hmac(key, bytes) {
    const subtle = window.crypto.subtle;
    const signingKey = await subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return new Uint8Array(await subtle.sign('HMAC', signingKey, bytes));
  }

  function labeledExtract(suite, salt, label, input) {
    return hmac(salt, concat(version, suite, encoder.encode(label), input));
  }

  async function labeledExpand(suite, prk, label, info, length) {
    // This suite only requests outputs within the first HKDF expansion block.
    const input = concat(new Uint8Array([0, length]), version, suite, encoder.encode(label), info);
    const block = await hmac(prk, concat(input, new Uint8Array([1])));
    return block.slice(0, length);
  }

  async function setup(ephemeralDH, staticDH, enc, recipientBytes, senderBytes, info, usage) {
    const kemContext = concat(enc, recipientBytes, senderBytes);
    const prk = await labeledExtract(kemSuite, zeroSalt, 'eae_prk', concat(ephemeralDH, staticDH));
    const sharedSecret = await labeledExpand(kemSuite, prk, 'shared_secret', kemContext, 32);
    const [pskHash, infoHash, secret] = await Promise.all([
      labeledExtract(hpkeSuite, zeroSalt, 'psk_id_hash', empty),
      labeledExtract(hpkeSuite, zeroSalt, 'info_hash', info),
      labeledExtract(hpkeSuite, sharedSecret, 'secret', empty)
    ]);
    const context = concat(new Uint8Array([2]), pskHash, infoHash);
    const [keyBytes, nonce] = await Promise.all([
      labeledExpand(hpkeSuite, secret, 'key', context, 32),
      labeledExpand(hpkeSuite, secret, 'base_nonce', context, 12)
    ]);
    const key = await window.crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, [usage]);
    return { key, nonce };
  }

  async function importIdentity(spki) {
    return window.crypto.subtle.importKey('spki', decodeBase64(spki), curve, true, []);
  }

  async function rawPublic(key) {
    return new Uint8Array(await window.crypto.subtle.exportKey('raw', key));
  }

  async function dh(privateKey, publicKey) {
    return new Uint8Array(await window.crypto.subtle.deriveBits({ name: 'ECDH', public: publicKey }, privateKey, 256));
  }

  async function seal({ plaintext, info, aad = empty, senderPrivate, senderPublic, receiverPublic }) {
    const subtle = window.crypto.subtle;
    const [sender, receiver, ephemeral] = await Promise.all([
      importIdentity(senderPublic),
      importIdentity(receiverPublic),
      subtle.generateKey(curve, false, ['deriveBits'])
    ]);
    const [ephemeralDH, staticDH, enc, receiverBytes, senderBytes] = await Promise.all([
      dh(ephemeral.privateKey, receiver),
      dh(senderPrivate, receiver),
      rawPublic(ephemeral.publicKey),
      rawPublic(receiver),
      rawPublic(sender)
    ]);
    const { key, nonce } = await setup(ephemeralDH, staticDH, enc, receiverBytes, senderBytes, info, 'encrypt');
    const encrypted = new Uint8Array(await subtle.encrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: aad, tagLength: 128 }, key, plaintext
    ));
    return {
      algorithm,
      ciphertext: encodeBase64(encrypted.slice(0, -16)),
      nonce: encodeBase64(nonce),
      auth_tag: encodeBase64(encrypted.slice(-16)),
      sender_ephemeral_public_key: encodeBase64(enc)
    };
  }

  async function open({ envelope, info, aad = empty, receiverPrivate, receiverPublic, senderPublic }) {
    if (envelope.algorithm !== algorithm) throw new Error('Unsupported HPKE envelope.');
    const subtle = window.crypto.subtle;
    const enc = decodeBase64(envelope.sender_ephemeral_public_key);
    const tag = decodeBase64(envelope.auth_tag);
    if (enc.length !== 65 || enc[0] !== 4 || tag.length !== 16) throw new Error('Invalid HPKE envelope.');
    const [sender, receiver, ephemeral] = await Promise.all([
      importIdentity(senderPublic),
      importIdentity(receiverPublic),
      subtle.importKey('raw', enc, curve, false, [])
    ]);
    const [ephemeralDH, staticDH, receiverBytes, senderBytes] = await Promise.all([
      dh(receiverPrivate, ephemeral),
      dh(receiverPrivate, sender),
      rawPublic(receiver),
      rawPublic(sender)
    ]);
    const { key, nonce } = await setup(ephemeralDH, staticDH, enc, receiverBytes, senderBytes, info, 'decrypt');
    if (encodeBase64(nonce) !== envelope.nonce) throw new Error('Invalid HPKE nonce.');
    return new Uint8Array(await subtle.decrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: aad, tagLength: 128 },
      key, concat(decodeBase64(envelope.ciphertext), tag)
    ));
  }

  async function verifyFingerprint(record) {
    const digest = new Uint8Array(await window.crypto.subtle.digest('SHA-256', decodeBase64(record.identity_public_key)));
    const fingerprint = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('').toUpperCase();
    if (fingerprint !== record.key_fingerprint) throw new Error('Identity public key fingerprint does not match.');
  }

  async function localPublicKey(local, keyVersion, fetchPublicKey) {
    if (Number(local.key_version) === keyVersion) return local.identity_public_key;
    return (await fetchPublicKey(local.user_id, keyVersion)).identity_public_key;
  }

  function messageInfo(context, message) {
    return encoder.encode(JSON.stringify([
      'ichat-message-v2', context, message.message_type || 'text',
      Number(message.file_id || (message.file && message.file.file_id) || 0)
    ]));
  }

  function fileKeyInfo(fileId, senderId, holderId, senderVersion, receiverVersion, membershipVersion) {
    return encoder.encode(JSON.stringify([
      'ichat-file-key-v2', Number(fileId), Number(senderId), Number(holderId),
      Number(senderVersion), Number(receiverVersion), Number(membershipVersion || 0)
    ]));
  }

  function isHistoricalIdentity(key, trusted) {
    return Object.keys(trusted.versions).some(version => Number(version) > Number(key.key_version));
  }

  function senderAuthWarning(envelope, viewerId) {
    if (envelope.algorithm !== algorithm) return 'legacy';
    if (Number(envelope.sender_id) === Number(viewerId)) return null;
    const stored = window.localStorage.getItem('ichat_peer_identity:' + envelope.sender_id);
    if (stored) {
      try {
        const trusted = JSON.parse(stored);
        if (trusted?.versions?.[envelope.sender_key_version] ||
            Number(trusted?.key_version) === Number(envelope.sender_key_version)) return null;
      } catch (_) {}
    }
    return 'historical_key';
  }

  window.iChatAuthenticatedE2EE = {
    algorithm, seal, open, verifyFingerprint, localPublicKey, messageInfo, fileKeyInfo,
    isHistoricalIdentity, senderAuthWarning
  };
})();
