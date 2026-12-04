const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

function bytesToBase64(bytes) {
  return Buffer.from(bytes).toString('base64');
}

async function identityRecord(userId, keyVersion = 1) {
  const pair = await webcrypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits']
  );
  const publicSpki = await webcrypto.subtle.exportKey('spki', pair.publicKey);
  const fingerprint = Buffer.from(await webcrypto.subtle.digest('SHA-256', publicSpki)).toString('hex').toUpperCase();
  return {
    local: {
      user_id: String(userId),
      key_version: keyVersion,
      identity_public_key: bytesToBase64(publicSpki),
      private_key: await webcrypto.subtle.exportKey('jwk', pair.privateKey)
    },
    server: {
      user_id: userId,
      identity_public_key: bytesToBase64(publicSpki),
      key_fingerprint: fingerprint,
      algorithm: 'ECDH-P256',
      key_version: keyVersion
    }
  };
}

function groupPayload(encrypted, recipient) {
  return {
    algorithm: encrypted.algorithm,
    group_id: 77,
    membership_version: encrypted.membership_version,
    sender_id: 1,
    receiver_id: recipient.receiver_id,
    sender_key_version: encrypted.sender_key_version,
    receiver_key_version: recipient.receiver_key_version,
    ciphertext: recipient.ciphertext,
    nonce: recipient.nonce,
    auth_tag: recipient.auth_tag,
    sender_ephemeral_public_key: recipient.sender_ephemeral_public_key
  };
}

function loadGroupModule(localRecord, serverKeys, privateKeys) {
  const storage = new Map();
  async function importPrivateKey(privateKeyJwk) {
    return webcrypto.subtle.importKey(
      'jwk',
      privateKeyJwk,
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
    atob: value => Buffer.from(value, 'base64').toString('binary'),
    btoa: value => Buffer.from(value, 'binary').toString('base64'),
    encodeURIComponent,
    fetch: async (url, options = {}) => {
      const batch = url.match(/\/api\/keys\/batch\//);
      if (batch) {
        const body = JSON.parse(options.body || '{}');
        const ids = body.user_ids || [];
        const keys = ids
          .map(userId => {
            const userKeys = serverKeys.get(Number(userId)) || [];
            return userKeys[userKeys.length - 1] || null;
          })
          .filter(Boolean);
        return { ok: true, status: 200, json: async () => ({ keys }) };
      }
      const [, userIdText, keyVersionText] = url.match(/\/api\/keys\/(\d+)\/(?:(\d+)\/)?/);
      const userId = Number(userIdText);
      const requestedVersion = keyVersionText ? Number(keyVersionText) : null;
      const keys = serverKeys.get(userId) || [];
      const key = requestedVersion === null
        ? keys[keys.length - 1]
        : keys.find(k => k.key_version === requestedVersion);
      return key
        ? { ok: true, status: 200, json: async () => ({ key }) }
        : { ok: false, status: 404, json: async () => ({ error: 'public_key_not_found' }) };
    },
    localStorage: {
      getItem: key => storage.get(key) || null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key)
    },
    document: { cookie: '' },
    crypto: webcrypto,
    dispatchEvent: () => true
  };
  context.window = context;
  context.iChatKeyManager = {
    loadCurrentRecord: () => localRecord.value,
    getCurrentPrivateKey: async keyVersion => {
      if (keyVersion && privateKeys.has(Number(keyVersion))) {
        return importPrivateKey(privateKeys.get(Number(keyVersion)));
      }
      if (!keyVersion && privateKeys && localRecord.value && privateKeys.has(Number(localRecord.value.key_version))) {
        return importPrivateKey(privateKeys.get(Number(localRecord.value.key_version)));
      }
      return null;
    }
  };
  const source = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'static', 'js', 'group-chat-e2ee.js'), 'utf8');
  vm.runInNewContext(fs.readFileSync(
    path.join(__dirname, '..', '..', '..', 'static', 'js', 'authenticated-e2ee.js'), 'utf8'
  ), context);
  vm.runInContext(source, context);
  return context;
}

async function run() {
  const alice = await identityRecord(1);
  const bob = await identityRecord(2);
  const serverKeys = new Map([[1, [alice.server]], [2, [bob.server]]]);
  const aliceRecord = { value: alice.local };
  const bobRecord = { value: bob.local };
  const alicePrivateKeys = new Map([[1, alice.local.private_key]]);
  const bobPrivateKeys = new Map([[1, bob.local.private_key]]);
  const aliceBrowser = loadGroupModule(aliceRecord, serverKeys, alicePrivateKeys);
  const bobBrowser = loadGroupModule(bobRecord, serverKeys, bobPrivateKeys);

  const encrypted = await aliceBrowser.iChatGroupE2EE.encryptGroupMessage({
    plaintext: 'group hello',
    groupId: 77,
    membershipVersion: 1,
    memberIds: [1, 2]
  });
  const bobCopy = encrypted.recipients.find(r => r.receiver_id === 2);
  const aliceCopy = encrypted.recipients.find(r => r.receiver_id === 1);
  assert.equal(await bobBrowser.iChatGroupE2EE.decryptGroupMessage(groupPayload(encrypted, bobCopy)), 'group hello');
  assert.equal(await aliceBrowser.iChatGroupE2EE.decryptGroupMessage(groupPayload(encrypted, aliceCopy)), 'group hello');

  await assert.rejects(
    () => bobBrowser.iChatGroupE2EE.decryptGroupMessage({
      ...groupPayload(encrypted, bobCopy),
      sender_ephemeral_public_key: null
    }),
    error => error.code === 'sender_auth_failed'
  );

  const rotatedBob = await identityRecord(2, 2);
  bobPrivateKeys.set(2, rotatedBob.local.private_key);
  serverKeys.get(2).push(rotatedBob.server);
  bobRecord.value = rotatedBob.local;
  // A contact verification in the private module updates shared trust but leaves the group cache at v1.
  aliceBrowser.localStorage.setItem('u:1:ichat_peer_identity:2', JSON.stringify({
    user_id: 2,
    versions: { 1: bob.server.key_fingerprint, 2: rotatedBob.server.key_fingerprint },
  }));

  const encryptedAfterBobReset = await aliceBrowser.iChatGroupE2EE.encryptGroupMessage({
    plaintext: 'group hello after bob reset',
    groupId: 77,
    membershipVersion: 1,
    memberIds: [1, 2]
  });
  const rotatedBobCopy = encryptedAfterBobReset.recipients.find(r => r.receiver_id === 2);
  assert.equal(rotatedBobCopy.receiver_key_version, 2);
  assert.equal(
    await bobBrowser.iChatGroupE2EE.decryptGroupMessage(groupPayload(encryptedAfterBobReset, rotatedBobCopy)),
    'group hello after bob reset'
  );

  const fileKey = webcrypto.getRandomValues(new Uint8Array(32));
  const wrapped = await aliceBrowser.iChatGroupE2EE.wrapFileKey(fileKey, 403, 2, {
    receiver_key_version: rotatedBobCopy.receiver_key_version,
    sender_key_version: encryptedAfterBobReset.sender_key_version,
    membership_version: encryptedAfterBobReset.membership_version,
  });
  assert.equal(wrapped.receiver_key_version, 2);
  assert.deepEqual(
    Buffer.from(await bobBrowser.iChatGroupE2EE.unwrapFileKey(wrapped, 403, 2, 1)),
    Buffer.from(fileKey)
  );

  const rotatedAlice = await identityRecord(1, 2);
  serverKeys.get(1).push(rotatedAlice.server);
  const afterOwnReset = await aliceBrowser.iChatGroupE2EE.encryptGroupMessage({
    plaintext: 'still using the original device',
    groupId: 77,
    membershipVersion: 1,
    memberIds: [1, 2],
  });
  const activeCopy = afterOwnReset.recipients.find(r => r.receiver_id === 1);
  assert.equal(activeCopy.receiver_key_version, 2);
  const projected = {
    ...groupPayload(afterOwnReset, activeCopy),
    ...afterOwnReset.sender_copy,
    receiver_key_version: 1,
    recipient_copy: activeCopy,
  };
  assert.equal(await aliceBrowser.iChatGroupE2EE.decryptGroupMessage(projected), 'still using the original device');
  const newAlice = loadGroupModule({ value: rotatedAlice.local }, serverKeys, new Map([[2, rotatedAlice.local.private_key]]));
  assert.equal(await newAlice.iChatGroupE2EE.decryptGroupMessage(projected), 'still using the original device');
  const alternateFileKey = await aliceBrowser.iChatGroupE2EE.wrapFileKey(fileKey, 404, 1, {
    sender_key_version: 1, receiver_key_version: 2, membership_version: 1,
  });
  assert.equal(alternateFileKey.receiver_key_version, 2);
  assert.deepEqual(
    Buffer.from(await newAlice.iChatGroupE2EE.unwrapFileKey(alternateFileKey, 404, 1, 1)),
    Buffer.from(fileKey)
  );

  const group = { membership_version: 1 };
  aliceBrowser.myUserId = 1;
  aliceBrowser.conversationsById = { 77: group };
  aliceBrowser.fetchGroupMemberIds = async () => {
    group.membership_version = 2;
    return [1, 2];
  };
  aliceBrowser.apiFetch = async (_url, request) => JSON.parse(request.body);
  vm.runInContext(fs.readFileSync(
    path.join(__dirname, '..', '..', '..', 'static', 'js', 'file-transfer.js'), 'utf8'
  ), aliceBrowser);
  const updatedMembershipFile = await aliceBrowser.iChatFileTransfer.sendFileMessage({
    conversationId: 77, fileId: 405, fileKeyBytes: fileKey, messageKind: 'file',
  }, 'group');
  assert.equal(updatedMembershipFile.membership_version, 2);
  assert.ok(updatedMembershipFile.file_keys.every(wrap => wrap.membership_version === 2));

  console.log('group-chat-e2ee: all tests passed');
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
