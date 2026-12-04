(function () {
  'use strict';

  // RFC 9180 Auth mode, DHKEM(P-256, HKDF-SHA256), HKDF-SHA256, AES-256-GCM.
  // Each envelope uses a fresh encapsulation and seals exactly one record (sequence 0).
  const algorithm = 'HPKE-Auth-P256-HKDF-SHA256-AES256GCM';
  const v3Algorithm = 'HPKE-Auth-P256-MEK-v3';
  const capabilityHeaders = { 'X-iChat-E2EE-Cap': 'v3' };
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
    for (let offset = 0; offset < bytes.length; offset += 8192) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
    }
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
    if (envelope.algorithm === v3Algorithm) return messageAuthority.get(envelope)?.warnings.join('+') || null;
    if (envelope.algorithm !== algorithm) return 'legacy';
    if (Number(envelope.sender_id) === Number(viewerId)) return null;
    const ownerId = viewerId || (
      typeof window !== 'undefined' && window.iChatKeyManager &&
      typeof window.iChatKeyManager.loadCurrentRecord === 'function' &&
      window.iChatKeyManager.loadCurrentRecord() &&
      window.iChatKeyManager.loadCurrentRecord().user_id
    ) || (typeof window !== 'undefined' && window.myUserId) || null;
    // M0: strictly namespace trust records by current account; never promote
    // legacy unscoped `ichat_peer_identity:*` records into another account.
    const storageKey = ownerId
      ? 'u:' + ownerId + ':ichat_peer_identity:' + envelope.sender_id
      : 'ichat_peer_identity:' + envelope.sender_id;
    const stored = window.localStorage.getItem(storageKey);
    if (stored) {
      try {
        const trusted = JSON.parse(stored);
        if (trusted?.versions?.[envelope.sender_key_version] ||
            Number(trusted?.key_version) === Number(envelope.sender_key_version)) return null;
      } catch (_) {}
    }
    return 'historical_key';
  }

  const cross = () => window.iChatCrossSigning;
  const vault = () => window.iChatKeyVault?.current();
  const messageAuthority = new WeakMap();
  const sendContexts = new WeakMap();
  const observedBoundaries = new Map();
  const canonical = array => encoder.encode(JSON.stringify(array));
  const hexDigest = bytes => cross().hexDigest(bytes);
  const retryCodes = new Set([
    'device_list_changed', 'sender_key_changed', 'protocol_upgrade_required', 'recipient_protocol_unsupported',
    'membership_conflict', 'recipients_mismatch'
  ]);

  function error(code, details) {
    return Object.assign(new Error(code), { code }, details);
  }

  function requireValue(condition, code = 'sender_auth_failed') {
    if (!condition) throw error(code);
  }

  function integer(value, minimum = 1) {
    requireValue(Number.isSafeInteger(value) && value >= minimum, 'invalid_metadata');
    return value;
  }

  function target(wrap) {
    const uid = integer(wrap.target_user_id);
    if (wrap.target_kind === 'device') {
      requireValue(typeof wrap.target_device_id === 'string' && wrap.target_device_id.length > 0 &&
        wrap.backup_epoch == null);
      return [uid, 'device', wrap.target_device_id];
    }
    requireValue(wrap.target_kind === 'backup' && wrap.target_device_id == null);
    return [uid, 'backup', integer(wrap.backup_epoch)];
  }

  function conversationContext(body) {
    requireValue(body.conversation_type === 'single' || body.conversation_type === 'group', 'invalid_metadata');
    return [body.conversation_type, integer(body.conversation_id),
      integer(body.membership_version, body.conversation_type === 'single' ? 0 : 1)];
  }

  function bodyContext(body) {
    requireValue(typeof body.sender_device_id === 'string' && body.sender_device_id.length > 0 &&
      typeof body.client_message_id === 'string' && [...body.client_message_id].length > 0 &&
      [...body.client_message_id].length <= 64 && !body.client_message_id.includes('\0') &&
      typeof body.message_type === 'string' && body.message_type.length > 0, 'invalid_metadata');
    requireValue(body.conversation_type !== 'single' || body.membership_version === 0, 'invalid_metadata');
    return [...conversationContext(body), integer(body.sender_id), body.sender_device_id,
      body.client_message_id, body.message_type, integer(body.file_id ?? 0, 0),
      body.reply_to_message_id === null ? null : integer(body.reply_to_message_id)];
  }

  const bodyAAD = body => canonical(['ichat-body-aad-v3', ...bodyContext(body)]);
  const bodySignaturePayload = commitment => ['ichat-body-sig-v3', commitment];
  const mekInfo = (body, wrap, commitment) => canonical([
    'ichat-mek-wrap-v3', ...conversationContext(body), ...target(wrap), commitment
  ]);

  async function bodyCommitment(body) {
    const context = bodyContext(body);
    cross().from64(body.body_nonce, 12);
    cross().from64(body.body_auth_tag, 16);
    return hexDigest(canonical([
      'ichat-body-commit-v3', ...context.slice(0, 5),
      integer(body.sender_msk_version), integer(body.sender_ssk_version), ...context.slice(5),
      await hexDigest(cross().from64(body.body_ciphertext)), body.body_nonce, body.body_auth_tag
    ]));
  }

  async function fileMetadataDigest(meta) {
    cross().from64(meta.metadata_nonce, 12);
    cross().from64(meta.metadata_auth_tag, 16);
    requireValue(/^[a-f0-9]{64}$/.test(meta.ciphertext_sha256) && typeof meta.client_file_id === 'string');
    return hexDigest(canonical([
      'ichat-file-meta-v3', meta.client_file_id, meta.ciphertext_sha256,
      await hexDigest(cross().from64(meta.encrypted_metadata)), meta.metadata_nonce, meta.metadata_auth_tag
    ]));
  }

  const fileKeyInfoV3 = wrap => canonical([
    'ichat-file-key-v3', integer(wrap.file_id), integer(wrap.sender_id), wrap.sender_device_id,
    ...target(wrap), integer(wrap.membership_version, 0), wrap.ciphertext_sha256, wrap.file_metadata_digest
  ]);

  async function lookupDevices(userIds, client = window.iChatKeyVault?.forAccount?.(localAccount())) {
    requireValue(client, 'device_vmk_locked');
    const unique = [...new Set(userIds.map(id => integer(Number(id))))];
    const pages = [];
    for (let index = 0; index < unique.length; index += 100) {
      const ids = unique.slice(index, index + 100);
      pages.push(await client.request('devices/lookup/', { user_ids: ids }));
    }
    const users = pages.flatMap(page => page.users);
    const byId = new Map(users.map(user => [user.user_id, user]));
    requireValue(unique.every(id => byId.has(id)), 'device_list_changed');
    for (const directory of byId.values()) await observeDirectory(client, directory);
    return byId;
  }

  function localAccount() {
    return Number(window.iChatKeyManager?.accountId?.() || window.myUserId);
  }

  async function checkedMaster(master, anchor) {
    requireValue(master && anchor && master.key_version === anchor.key_version &&
      master.public_spki === anchor.public_spki && master.fingerprint === anchor.fingerprint &&
      await cross().fingerprint(master.public_spki) === master.fingerprint);
  }

  async function checkedSSK(directory, master, version) {
    const ssk = directory.self_signing_keys.find(key => key.key_version === version);
    await checkSSKRecord(directory, master, ssk);
    return ssk;
  }

  async function checkSSKRecord(directory, master, ssk) {
    requireValue(ssk && ssk.root_version === master.root_version && await cross().verify(
      master.public_spki, cross().payload.subordinate('ssk', directory.user_id, master.fingerprint,
        ssk.key_version, ssk.public_spki), ssk.master_signature
    ));
  }

  async function checkedDevice(directory, device, master, ssk) {
    const cert = device?.certificates.find(key => key.sender_msk_version === master.key_version &&
      key.sender_ssk_version === ssk.key_version);
    requireValue(cert && cert.master_key_version === master.key_version &&
      cert.master_public_spki === master.public_spki && cert.master_fingerprint === master.fingerprint &&
      cert.ssk_version === ssk.key_version && cert.ssk_public_spki === ssk.public_spki &&
      cert.master_signature === ssk.master_signature && await cross().verify(
        ssk.public_spki, cross().payload.device(directory.user_id, ssk.key_version, device), cert.ssk_signature
      ));
    return device;
  }

  // Persist the first observed cutoff for each independent generation and ID space.
  function observeBoundary(ownerId, senderId, kind, ref, record, inactive, type) {
    const storageKey = `u:${ownerId}:ichat_v3_boundary:${senderId}:${kind}:${ref}:observed_${type}_seq`;
    const stored = window.localStorage?.getItem(storageKey);
    const cached = observedBoundaries.get(storageKey);
    let observed = stored == null ? cached : Math.min(cached ?? Infinity, Number(stored));
    let cutoff;
    if (inactive) {
      requireValue(Object.hasOwn(record, `last_valid_${type}_message_id`));
      cutoff = integer(record[`last_valid_${type}_message_id`] ?? 0, 0);
      if (observed === undefined || cutoff < observed) {
        observed = cutoff;
        window.localStorage?.setItem(storageKey, String(observed));
      }
    }
    if (observed !== undefined) observedBoundaries.set(storageKey, integer(observed, 0));
    return { cutoff, observed, historical: inactive || observed !== undefined };
  }

  async function observeDirectory(client, directory) {
    const masters = directory.master_keys || [];
    const keys = directory.self_signing_keys || [];
    const revoked = (directory.devices || []).filter(device => device.is_revoked);
    if (!revoked.length && masters.every(key => key.is_active) && keys.every(key => key.is_active)) return;
    let peer;
    try {
      peer = client.messageTrust?.(directory.user_id);
    } catch (error) {
      if (error.code === 'device_vmk_locked') return;
      throw error;
    }
    if (!peer) return;

    const observe = (kind, ref, record) => {
      for (const type of ['single', 'group']) {
        observeBoundary(client.uid, directory.user_id, kind, ref, record, true, type);
      }
    };
    const verifiedSSKs = [];
    for (const master of masters) {
      const anchor = master.key_version === peer.current_master?.key_version ? peer.current_master :
        peer.historical_masters?.[String(master.key_version)];
      try {
        await checkedMaster(master, anchor);
      } catch (_) {
        continue;
      }
      if (!master.is_active) observe('msk', master.key_version, master);
      for (const ssk of keys.filter(key => key.root_version === master.root_version)) {
        try {
          await checkSSKRecord(directory, master, ssk);
        } catch (_) {
          continue;
        }
        if (!ssk.is_active) observe('ssk', ssk.key_version, ssk);
        verifiedSSKs.push({ master, ssk });
      }
    }
    for (const device of revoked) {
      for (const { master, ssk } of verifiedSSKs) {
        try {
          await checkedDevice(directory, device, master, ssk);
        } catch (_) {
          continue;
        }
        observe('device', device.device_id, device);
        break;
      }
    }
  }

  async function issuerAuthority(fields, directory, client, type, messageId) {
    requireValue(directory?.user_id === fields.sender_id);
    const peer = client.messageTrust(fields.sender_id);
    const version = integer(fields.sender_msk_version);
    const master = directory.master_keys.find(key => key.key_version === version);
    const current = peer?.current_master;
    const anchor = version === current?.key_version ? current : peer?.historical_masters?.[String(version)];
    const upgrade = !anchor && master?.is_active && (!current || version > current.key_version);
    requireValue(master && (upgrade || (anchor && (!master.is_active || version === current?.key_version))));
    await checkedMaster(master, anchor || master);
    const ssk = await checkedSSK(directory, master, integer(fields.sender_ssk_version));
    const device = await checkedDevice(directory,
      directory.devices.find(entry => entry.device_id === fields.sender_device_id), master, ssk);
    if (upgrade) return { device, upgrade: { peerId: fields.sender_id, master } };
    const warnings = [];
    const boundaries = [];
    for (const space of ['single', 'group']) {
      const old = observeBoundary(client.uid, fields.sender_id, 'msk', version, master, !master.is_active, space);
      const replaced = observeBoundary(client.uid, fields.sender_id, 'ssk', ssk.key_version, ssk, !ssk.is_active, space);
      const revoked = observeBoundary(client.uid, fields.sender_id, 'device', device.device_id, device, device.is_revoked, space);
      if (space === type) {
        boundaries.push(old, replaced, revoked);
        if (old.historical) warnings.push('historical_master');
        if (revoked.historical) warnings.push('revoked_device_history');
      }
    }
    requireValue(boundaries.every(({ cutoff, observed }) =>
      (cutoff === undefined || messageId <= cutoff) && (observed === undefined || messageId <= observed)));
    return { device, warnings, status: warnings[0] || 'normal' };
  }

  async function openLocalWrap(outer, wraps, info, senderPublic, client, ciphertextField) {
    let hasKey = false;
    for (const wrap of wraps) {
      const [uid, kind, ref] = target(wrap);
      if (uid !== Number(client.uid)) continue;
      const receiver = await client.messageRecipient(kind, ref);
      if (!receiver) continue;
      hasKey = true;
      try {
        const raw = await open({
          envelope: { ...wrap, algorithm, ciphertext: wrap[ciphertextField] },
          info: info(outer, wrap), senderPublic, receiverPrivate: receiver.privateKey,
          receiverPublic: receiver.publicSpki
        });
        requireValue(raw.length === 32);
        return raw;
      } catch (_) {
        // A separate authenticated slot can still provide the same key.
      }
    }
    throw error(hasKey ? 'sender_auth_failed' : 'local_key_missing');
  }

  async function verifyMessageSenderAuthority(msg, lookupMeta) {
    requireValue(msg.algorithm === v3Algorithm && Array.isArray(msg.key_wraps) &&
      (msg.id == null || msg.message_id == null || msg.id === msg.message_id), 'invalid_metadata');
    const client = vault();
    requireValue(client, 'device_vmk_locked');
    const directory = lookupMeta || (await lookupDevices([msg.sender_id], client)).get(msg.sender_id);
    const result = await issuerAuthority(msg, directory, client, msg.conversation_type, integer(msg.message_id ?? msg.id));
    const commitment = await bodyCommitment(msg);
    requireValue(msg.body_commitment_hex === commitment && await cross().verify(
      result.device.device_sign_public_spki, bodySignaturePayload(commitment), msg.body_signature
    ));
    if (result.upgrade) throw error('unverified_upgrade', result.upgrade);
    const mek = await openLocalWrap(msg, msg.key_wraps, (body, wrap) => mekInfo(body, wrap, commitment),
      result.device.device_enc_public_spki, client, 'ciphertext');
    return { ...result, mek };
  }

  async function decryptV3Message(msg, lookupMeta) {
    try {
      const authority = await verifyMessageSenderAuthority(msg, lookupMeta);
      try {
        const key = await window.crypto.subtle.importKey('raw', authority.mek, 'AES-GCM', false, ['decrypt']);
        const bytes = await window.crypto.subtle.decrypt({
          name: 'AES-GCM', iv: cross().from64(msg.body_nonce, 12), additionalData: bodyAAD(msg)
        }, key, concat(cross().from64(msg.body_ciphertext), cross().from64(msg.body_auth_tag, 16)));
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        messageAuthority.set(msg, { status: authority.status, warnings: authority.warnings });
        return text;
      } finally {
        authority.mek.fill(0);
      }
    } catch (cause) {
      throw cause.code ? cause : error('sender_auth_failed');
    }
  }

  async function confirmMaster(directory, master, client) {
    const pinned = client.messageTrust(directory.user_id)?.current_master;
    if (pinned?.key_version === master.key_version) return checkedMaster(master, pinned);
    requireValue(directory.user_id !== Number(client.uid) && (!pinned || master.key_version > pinned.key_version));
    await checkedMaster(master, master);
    const confirm = window.confirmE2EEUpgrade || (details => window.confirm?.(
      `Verify the new encryption fingerprint for user ${details.peerId} before continuing:\n\n${details.master.fingerprint}`
    ));
    const details = { code: 'unverified_upgrade', peerId: directory.user_id, master };
    if (!await confirm(details)) throw error('unverified_upgrade', details);
    await client.pinMessageMaster(directory.user_id, master);
  }

  async function confirmMessageUpgrade(peerId, candidate) {
    const client = vault();
    requireValue(client, 'device_vmk_locked');
    const directory = (await lookupDevices([peerId], client)).get(peerId);
    const active = directory.master_keys.find(key => key.is_active);
    await checkedMaster(active, candidate);
    return confirmMaster(directory, active, client);
  }

  async function sendingTargets(directory, sender, client) {
    const master = directory.master_keys.find(key => key.is_active);
    const activeSSK = directory.self_signing_keys.find(key => key.is_active);
    const backup = directory.backup_keys.find(key => key.is_active);
    requireValue(master && activeSSK && backup, 'device_list_changed');
    await checkedMaster(master, master);
    const ssk = await checkedSSK(directory, master, activeSSK.key_version);
    const backupSSK = await checkedSSK(directory, master, backup.ssk_version);
    requireValue(await cross().verify(backupSSK.public_spki, cross().payload.backup(
      directory.user_id, backup.ssk_version, backup.backup_epoch, backup.public_spki
    ), backup.ssk_signature));
    const devices = await Promise.all(directory.devices.filter(device => !device.is_revoked &&
      !(directory.user_id === sender.sender_id && device.device_id === sender.sender_device_id)).map(async device => {
      await checkedDevice(directory, device, master, ssk);
      return { target_user_id: directory.user_id, target_kind: 'device', target_device_id: device.device_id,
        backup_epoch: null, publicSpki: device.device_enc_public_spki };
    }));
    await confirmMaster(directory, master, client);
    return [...devices, { target_user_id: directory.user_id, target_kind: 'backup', target_device_id: null,
      backup_epoch: backup.backup_epoch, publicSpki: backup.public_spki }];
  }

  async function sealTarget(raw, { publicSpki, ...wrap }, context, info, ciphertextField) {
    const { ciphertext, nonce, auth_tag, sender_ephemeral_public_key } = await seal({
      plaintext: raw, info: info(wrap), senderPrivate: context.device.encKey,
      senderPublic: context.device.device_enc_public_spki, receiverPublic: publicSpki
    });
    return { ...wrap, [ciphertextField]: ciphertext, nonce, auth_tag, sender_ephemeral_public_key };
  }

  async function encryptConversationV3(options) {
    const client = vault();
    // Old callers and standalone legacy clients do not supply a signed client ID.
    if (!options.clientMessageId || !window.iChatKeyVault) {
      requireValue(!options.requireV3, 'protocol_upgrade_required');
      return null;
    }
    const uid = integer(localAccount());
    const directories = await lookupDevices([uid, ...options.memberIds], client || undefined);
    const participants = [...directories.values()];
    window.showE2EECompatibilityNotice?.(options.conversationId, participants.some(directory => directory.compat_rollback));
    if (participants.some(directory => directory.account_mode !== 'v3_enforced')) {
      requireValue(!options.requireV3, 'protocol_upgrade_required');
      return null;
    }
    requireValue(client, 'device_vmk_locked');
    const device = await client.messageDevice();
    const self = directories.get(uid);
    const master = self.master_keys.find(key => key.is_active);
    const activeSSK = self.self_signing_keys.find(key => key.is_active);
    requireValue(device && master && activeSSK, 'device_list_changed');
    await checkedMaster(master, client.messageTrust(uid)?.current_master);
    const ssk = await checkedSSK(self, master, activeSSK.key_version);
    const certified = await checkedDevice(self, self.devices.find(entry => entry.device_id === device.device_id), master, ssk);
    requireValue(!certified.is_revoked && certified.device_enc_public_spki === device.device_enc_public_spki &&
      certified.device_sign_public_spki === device.device_sign_public_spki, 'device_list_changed');
    const body = {
      algorithm: v3Algorithm, conversation_type: options.conversationType,
      conversation_id: integer(Number(options.conversationId)), membership_version: options.membershipVersion,
      sender_id: uid, sender_device_id: device.device_id,
      sender_msk_version: master.key_version, sender_ssk_version: ssk.key_version,
      client_message_id: options.clientMessageId, message_type: options.messageType,
      file_id: options.fileId == null ? 0 : integer(Number(options.fileId)),
      reply_to_message_id: options.replyToMessageId == null ? null : integer(Number(options.replyToMessageId)),
    };
    if (body.conversation_type === 'group') body.group_id = body.conversation_id;
    else body.receiver_id = integer(Number(options.memberIds[0]));
    requireValue(typeof options.plaintext === 'string' && options.plaintext.length > 0, 'invalid_plaintext');
    const targets = [];
    for (const directory of directories.values()) targets.push(...await sendingTargets(directory, body, client));
    const context = { device, targets };
    const mek = window.crypto.getRandomValues(new Uint8Array(32));
    try {
      const nonce = window.crypto.getRandomValues(new Uint8Array(12));
      const key = await window.crypto.subtle.importKey('raw', mek, 'AES-GCM', false, ['encrypt']);
      const ciphertext = new Uint8Array(await window.crypto.subtle.encrypt({
        name: 'AES-GCM', iv: nonce, additionalData: bodyAAD(body)
      }, key, encoder.encode(options.plaintext)));
      body.body_ciphertext = encodeBase64(ciphertext.subarray(0, -16));
      body.body_nonce = encodeBase64(nonce);
      body.body_auth_tag = encodeBase64(ciphertext.subarray(-16));
      body.body_commitment_hex = await bodyCommitment(body);
      body.body_signature = await cross().sign(device.signKey, bodySignaturePayload(body.body_commitment_hex));
      body.key_wraps = await Promise.all(targets.map(wrap => sealTarget(mek, wrap, context,
        targetFields => mekInfo(body, targetFields, body.body_commitment_hex), 'ciphertext')));
      sendContexts.set(body, context);
      return body;
    } finally {
      mek.fill(0);
    }
  }

  async function wrapV3FileKeys(fileKey, fileId, body, meta) {
    const context = sendContexts.get(body);
    requireValue(context && Number(fileId) === body.file_id && fileKey.length === 32 && meta, 'invalid_file_metadata');
    const issuance = { file_id: body.file_id, sender_id: body.sender_id, sender_device_id: body.sender_device_id,
      membership_version: body.membership_version, ciphertext_sha256: meta.ciphertext_sha256,
      file_metadata_digest: await fileMetadataDigest(meta) };
    const ownDevice = { target_user_id: body.sender_id, target_kind: 'device', target_device_id: body.sender_device_id,
      backup_epoch: null, publicSpki: context.device.device_enc_public_spki };
    return Promise.all([...context.targets, ownDevice].map(wrap => sealTarget(fileKey, wrap, context,
      fields => fileKeyInfoV3({ ...issuance, ...fields }), 'encrypted_file_key')));
  }

  async function openV3FileKey(wrap, meta) {
    const client = vault();
    requireValue(client, 'device_vmk_locked');
    requireValue(wrap.algorithm === v3Algorithm && wrap.file_id === meta.file_id && wrap.ciphertext_sha256 === meta.ciphertext_sha256 &&
      wrap.file_metadata_digest === await fileMetadataDigest(meta));
    const directory = (await lookupDevices([wrap.sender_id], client)).get(wrap.sender_id);
    const issuer = await issuerAuthority(wrap, directory, client, null, null);
    if (issuer.upgrade) throw error('unverified_upgrade', issuer.upgrade);
    return openLocalWrap(wrap, [wrap], fileKeyInfoV3, issuer.device.device_enc_public_spki, client, 'encrypted_file_key');
  }

  async function refreshSendAuthority(rejection) {
    if (rejection.code === 'sender_key_changed' || rejection.code === 'device_list_changed' ||
        rejection.code === 'protocol_upgrade_required') {
      const client = vault();
      if (client) await client.refresh();
      if (rejection.code === 'sender_key_changed') await window.iChatKeyManager?.refreshCompatibilitySender?.();
    }
  }

  function canRetrySend(rejection) {
    return retryCodes.has(rejection?.code) && (rejection.status === undefined || rejection.status === 409);
  }

  async function retrySend(send, firstRejection) {
    let rejection = firstRejection;
    let requireV3 = false;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (rejection) {
        if (!canRetrySend(rejection)) throw rejection;
        if (rejection.code === 'protocol_upgrade_required') requireV3 = true;
        if (rejection.code === 'recipient_protocol_unsupported') requireV3 = false;
        await refreshSendAuthority(rejection);
      }
      try {
        return await send({ requireV3 });
      } catch (cause) {
        rejection = cause;
      }
    }
    throw rejection;
  }

  function legacyKeyMissing(cause, payload, version, conversationType) {
    if (cause.code === 'local_key_missing' && Number.isSafeInteger(version) && version > 0) {
      cause.missing_legacy_key_version = version;
      cause.legacy_key_context = {
        conversation_type: conversationType, conversation_id: payload.conversation_id ?? payload.group_id,
        message_id: payload.message_id ?? payload.id, sender_id: payload.sender_id, receiver_id: payload.receiver_id
      };
    }
    return cause;
  }

  window.iChatAuthenticatedE2EE = {
    algorithm, seal, open, verifyFingerprint, localPublicKey, messageInfo, fileKeyInfo,
    isHistoricalIdentity, senderAuthWarning,
    v3Algorithm, capabilityHeaders, bodyAAD, bodyCommitment, bodySignaturePayload, mekInfo, fileMetadataDigest,
    fileKeyInfoV3, lookupDevices, encryptConversationV3, verifyMessageSenderAuthority, decryptV3Message,
    wrapV3FileKeys, openV3FileKey, confirmMessageUpgrade, canRetrySend, retrySend, legacyKeyMissing,
    messageAuthority: message => messageAuthority.get(message)
  };
})();
