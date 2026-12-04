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

function loadModule(localRecord, serverKeys, privateKeys = null) {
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
    atob: value => Buffer.from(value, 'base64').toString('binary'),
    btoa: value => Buffer.from(value, 'binary').toString('base64'),
    encodeURIComponent,
    fetch: async url => {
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
      setItem: (key, value) => storage.set(key, value)
    },
    crypto: webcrypto
  };
  context.window = context;
  context.iChatKeyManager = {
    loadCurrentRecord: () => localRecord.value,
    getCurrentPrivateKey: async keyVersion => {
      if (privateKeys && keyVersion && privateKeys.has(Number(keyVersion))) {
        return importPrivateKey(privateKeys.get(Number(keyVersion)));
      }
      if (!keyVersion && privateKeys && localRecord.value && privateKeys.has(Number(localRecord.value.key_version))) {
        return importPrivateKey(privateKeys.get(Number(localRecord.value.key_version)));
      }
      return null;
    }
  };
  const source = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'static', 'js', 'private-chat-e2ee.js'), 'utf8');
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
  const aliceBrowser = loadModule(aliceRecord, serverKeys, alicePrivateKeys);
  const bobBrowser = loadModule(bobRecord, serverKeys, bobPrivateKeys);

  // Alice sends a message to Bob
  const encrypted = await aliceBrowser.iChatPrivateE2EE.encryptPrivateMessage({
    plaintext: 'secret hello',
    conversationId: 42,
    receiverId: 2
  });
  assert.equal(encrypted.algorithm, aliceBrowser.iChatAuthenticatedE2EE.algorithm);
  assert.equal(encrypted.sender_id, 1);
  assert.equal(encrypted.receiver_id, 2);
  assert.equal(JSON.stringify(encrypted).includes('secret hello'), false);
  assert.equal(await bobBrowser.iChatPrivateE2EE.decryptPrivateMessage(encrypted), 'secret hello');
  assert.equal(await aliceBrowser.iChatPrivateE2EE.decryptPrivateMessage({ ...encrypted, ...encrypted.sender_copy }), 'secret hello');

  // Bob sends a message to Alice (v1)
  const encryptedFromBob = await bobBrowser.iChatPrivateE2EE.encryptPrivateMessage({
    plaintext: 'hello from bob v1',
    conversationId: 42,
    receiverId: 1
  });
  assert.equal(await aliceBrowser.iChatPrivateE2EE.decryptPrivateMessage(encryptedFromBob), 'hello from bob v1');
  assert.equal(await bobBrowser.iChatPrivateE2EE.decryptPrivateMessage({ ...encryptedFromBob, ...encryptedFromBob.sender_copy }), 'hello from bob v1');

  const tampered = { ...encrypted, ciphertext: bytesToBase64(Buffer.from('tampered')) };
  await assert.rejects(
    () => bobBrowser.iChatPrivateE2EE.decryptPrivateMessage(tampered),
    error => error.code === 'sender_auth_failed'
  );

  const rotatedBob = await identityRecord(2, 2);
  bobPrivateKeys.set(2, rotatedBob.local.private_key);
  serverKeys.get(2).push(rotatedBob.server);

  const originalBobRecord = bobRecord.value;
  bobRecord.value = rotatedBob.local;
  const encryptedFromRotatedBob = await bobBrowser.iChatPrivateE2EE.encryptPrivateMessage({
    plaintext: 'hello from bob v2',
    conversationId: 42,
    receiverId: 1
  });
  assert.equal(encryptedFromRotatedBob.sender_key_version, 2);
  await assert.rejects(
    () => aliceBrowser.iChatPrivateE2EE.decryptPrivateMessage(encryptedFromRotatedBob),
    error => error.code === 'peer_key_changed'
  );
  bobRecord.value = originalBobRecord;

  await assert.rejects(
    () => aliceBrowser.iChatPrivateE2EE.encryptPrivateMessage({
      plaintext: 'blocked until verified',
      conversationId: 42,
      receiverId: 2
    }),
    error => error.code === 'peer_key_changed'
  );

  // Alice explicitly trusts Bob's new rotated key version 2
  aliceBrowser.iChatPrivateE2EE.trustPeerKey(rotatedBob.server);
  assert.equal(await aliceBrowser.iChatPrivateE2EE.decryptPrivateMessage(encryptedFromRotatedBob), 'hello from bob v2');

  // Alice can now encrypt message under version 2
  const encrypted2 = await aliceBrowser.iChatPrivateE2EE.encryptPrivateMessage({
    plaintext: 'new message under v2 key',
    conversationId: 42,
    receiverId: 2
  });
  assert.equal(encrypted2.receiver_key_version, 2);

  // Bob can decrypt the new message using his v2 key
  bobRecord.value = rotatedBob.local;
  assert.equal(await bobBrowser.iChatPrivateE2EE.decryptPrivateMessage(encrypted2), 'new message under v2 key');

  // Alice can still decrypt the old message from Bob (version 1)
  assert.equal(await aliceBrowser.iChatPrivateE2EE.decryptPrivateMessage(encryptedFromBob), 'hello from bob v1');

  // Alice rotates her own key but keeps versioned private keys locally.
  const rotatedAlice = await identityRecord(1, 2);
  alicePrivateKeys.set(2, rotatedAlice.local.private_key);
  serverKeys.get(1).push(rotatedAlice.server);
  aliceRecord.value = rotatedAlice.local;

  // Historical messages still decrypt with Alice's old v1 private key.
  assert.equal(await aliceBrowser.iChatPrivateE2EE.decryptPrivateMessage({ ...encrypted, ...encrypted.sender_copy }), 'secret hello');

  const legacySessionKey = await aliceBrowser.iChatPrivateE2EE.derivePrivateSessionKey(
    await aliceBrowser.iChatKeyManager.getCurrentPrivateKey(1), bob.server.identity_public_key, encrypted
  );
  const legacy = await aliceBrowser.iChatPrivateE2EE.encryptText('compatible history', legacySessionKey);
  const bobAuth = bobBrowser.iChatAuthenticatedE2EE;
  bobBrowser.iChatAuthenticatedE2EE = undefined;
  assert.equal(await bobBrowser.iChatPrivateE2EE.decryptPrivateMessage({
    ...encrypted, ...legacy, sender_ephemeral_public_key: null,
  }), 'compatible history');
  await assert.rejects(
    () => bobBrowser.iChatPrivateE2EE.decryptPrivateMessage(encrypted),
    error => error.code === 'unsupported_algorithm'
  );
  bobBrowser.iChatAuthenticatedE2EE = bobAuth;
  assert.equal(await aliceBrowser.iChatPrivateE2EE.decryptPrivateMessage(encryptedFromBob), 'hello from bob v1');

  // Bob trusts Alice's new key and both sides can continue with new messages.
  bobBrowser.iChatPrivateE2EE.trustPeerKey(rotatedAlice.server);
  bobRecord.value = rotatedBob.local;
  const encryptedAfterBothRotated = await bobBrowser.iChatPrivateE2EE.encryptPrivateMessage({
    plaintext: 'new message after both rotations',
    conversationId: 42,
    receiverId: 1
  });
  assert.equal(encryptedAfterBothRotated.receiver_key_version, 2);
  assert.equal(await aliceBrowser.iChatPrivateE2EE.decryptPrivateMessage(encryptedAfterBothRotated), 'new message after both rotations');

  const restoredAlice = loadModule(aliceRecord, serverKeys, alicePrivateKeys);
  assert.equal(await restoredAlice.iChatPrivateE2EE.decryptPrivateMessage(encryptedAfterBothRotated), 'new message after both rotations');
  assert.equal(await restoredAlice.iChatPrivateE2EE.decryptPrivateMessage(encryptedFromBob), 'hello from bob v1');
  assert.equal(restoredAlice.iChatAuthenticatedE2EE.senderAuthWarning(encryptedFromBob, 1), 'historical_key');
  assert.equal(restoredAlice.iChatAuthenticatedE2EE.senderAuthWarning(encryptedAfterBothRotated, 1), null);

  // Restore Bob's local key state
  bobRecord.value = originalBobRecord;

  aliceBrowser.localStorage.setItem('u:1:ichat_peer_identity:2', '{');
  await assert.rejects(
    () => aliceBrowser.iChatPrivateE2EE.encryptPrivateMessage({
      plaintext: 'damaged trust record',
      conversationId: 42,
      receiverId: 2
    }),
    error => error.code === 'peer_trust_invalid'
  );

  aliceRecord.value = null;
  await assert.rejects(
    () => aliceBrowser.iChatPrivateE2EE.encryptPrivateMessage({
      plaintext: 'missing key',
      conversationId: 42,
      receiverId: 2
    }),
    error => error.code === 'local_key_missing'
  );

  console.log('private-chat-e2ee: all tests passed');
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
