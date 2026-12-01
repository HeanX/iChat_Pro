const { test } = require('node:test');
const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// RFC 9180 [TestVectors], mode 2, kem_id 16, kdf_id 1, aead_id 2, sequence 0.
const hex = value => Buffer.from(value, 'hex');
const b64 = bytes => Buffer.from(bytes).toString('base64');
const curve = { name: 'ECDH', namedCurve: 'P-256' };

async function importVectorKey(pub, scalar) {
  const bytes = hex(pub);
  const publicKey = await webcrypto.subtle.importKey('raw', bytes, curve, true, []);
  const publicSpki = b64(await webcrypto.subtle.exportKey('spki', publicKey));
  if (!scalar) return { publicSpki };
  const privateKey = await webcrypto.subtle.importKey('jwk', {
    kty: 'EC', crv: 'P-256',
    x: bytes.subarray(1, 33).toString('base64url'), y: bytes.subarray(33).toString('base64url'),
    d: hex(scalar).toString('base64url'),
  }, curve, false, ['deriveBits']);
  return { publicSpki, privateKey, publicKey };
}

test('HPKE Auth seal and open match the RFC 9180 vector with a non-extractable identity', async () => {
  const sender = await importVectorKey(
    '04ece9b48cc98ee03ba742fe1218a3fbec960cc34b6e1defdcd3285276f39028e95b90f9526607565888766a1101f429dc3ec87364b5c8c613f0a081881950427f',
    '6e7b14befe49443dc501def1cc2f0f293d9c5cfa045a23e9a2e0e7703b42705d'
  );
  const receiver = await importVectorKey(
    '04cd38ef80923e26f157e06c9887f80177c97e1005a41104127271237f946df22eda13d40801bce6184f1a631c44b0807a1a5e8d039975ed0f6079fcbd2dfe6652',
    'd9f10996a02cd6c9dbda1d1f225f18f781ea3c893b8c2a6cb2e266e59f3cd9a9'
  );
  const enc = hex('04a7aeac79fda402674ef247c12d6f5fdfd21498d896b67ff04ec181382d4516b7662be32b4a2ae817c2d57104ecb6fcaa527438939810612d1b3d0af36ffc66ce');
  const ephemeral = await importVectorKey(enc.toString('hex'),
    '7a6cb29fab4e249d1796f95645288a6504d2167c7ff463bc447ab6022462af42'
  );
  const subtle = new Proxy(webcrypto.subtle, {
    get(target, method) {
      if (method === 'generateKey') return async () => ephemeral;
      return target[method].bind(target);
    },
  });
  const window = { crypto: { subtle } };
  vm.runInNewContext(fs.readFileSync(path.join(
    __dirname, '..', '..', '..', 'static', 'js', 'authenticated-e2ee.js'
  ), 'utf8'), { window, TextEncoder, atob, btoa });
  const hpke = window.iChatAuthenticatedE2EE;
  const plaintext = hex('4265617574792069732074727574682c20747275746820626561757479');
  const info = hex('4f6465206f6e2061204772656369616e2055726e');
  const aad = hex('436f756e742d30');
  const expected = hex('59b9890aabf94c1d502c39d8d356989ab0880ed43e984255db7b32a8d7b0ad5beba799a4ec326a0ddca3dd5e5d');
  const envelope = await hpke.seal({
    plaintext, info, aad, senderPrivate: sender.privateKey, senderPublic: sender.publicSpki,
    receiverPublic: receiver.publicSpki,
  });
  assert.equal(envelope.sender_ephemeral_public_key, b64(enc));
  assert.equal(envelope.nonce, b64(hex('29240057274f71e55bfcca28')));
  assert.equal(envelope.ciphertext, b64(expected.subarray(0, -16)));
  assert.equal(envelope.auth_tag, b64(expected.subarray(-16)));

  const openOptions = {
    envelope, info, aad, receiverPrivate: receiver.privateKey,
    receiverPublic: receiver.publicSpki, senderPublic: sender.publicSpki,
  };
  assert.deepEqual(Buffer.from(await hpke.open(openOptions)), plaintext);
  await assert.rejects(hpke.open({ ...openOptions, senderPublic: ephemeral.publicSpki }));
});
