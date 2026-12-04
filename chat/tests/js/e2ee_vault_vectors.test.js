const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');
const { test } = require('node:test');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const vm = require('node:vm');
const v = require('../../../docs/phase4/e2ee-key-vault-vectors.json');

const window = { crypto: webcrypto };
const context = vm.createContext({ window, TextEncoder, TextDecoder, btoa, atob });
for (const script of ['cross-signing.js', 'authenticated-e2ee.js', 'key-vault.js']) {
    vm.runInContext(readFileSync(resolve(__dirname, '../../../static/js', script), 'utf8'), context, { filename: script });
}
const { iChatKeyVault: vault, iChatCrossSigning: cross, iChatAuthenticatedE2EE: auth } = window;
const text = value => Buffer.from(value).toString('utf8');
const list = value => JSON.parse(JSON.stringify(value));

test('v12 production recovery encoding and separated credential keys', async () => {
    for (const vector of v.recovery_key) {
        assert.equal(Buffer.from(vault.decodeRecovery(vector.encoded)).toString('hex'), vector.raw_hex);
        assert.equal(vault.encodeRecovery(Buffer.from(vector.raw_hex, 'hex')), vector.encoded);
    }
    assert.equal(v.recovery_key[1].encoded.slice(0, 4), 'G000');
    assert.throws(() => vault.decodeRecovery(v.recovery_key[0].encoded.slice(0, -1) + '1'));
    for (const [type, fixture] of Object.entries(v.credential_derivations)) {
        const material = await vault.deriveCredential(type, fixture.input, cross.from64(fixture.salt_b64));
        assert.equal(cross.b64(material.auth), fixture.auth_verifier_b64);
        assert.equal(cross.b64(material.vmk), fixture.vmk_wrap_key_b64);
        assert.equal(cross.b64(material.rootWrap), fixture.root_wrap_key_b64);
        assert.equal(vault.slotAAD(42, type, 3), fixture.vmk_wrap_aad_utf8);
        assert.equal(vault.slotAAD(42, type, 3, true), fixture.root_wrap_aad_utf8);
        material.clear();
    }
});

test('v12 production SAS commitment, ECDH, derivation, both MACs, display and delivery', async () => {
    const s = v.sas;
    const [, sid, uid, device_id, device_enc_public_spki, device_sign_public_spki, newPoint] = s.start_payload;
    const start = vault.startPayload(sid, uid, { device_id, device_enc_public_spki, device_sign_public_spki }, newPoint);
    assert.equal(text(cross.canonical(start)), s.start_payload_utf8);
    assert.equal(await vault.commitment(s.pk_old_b64, start), s.commitment_b64);

    const point = Buffer.from(newPoint, 'base64');
    const privateKey = await webcrypto.subtle.importKey('jwk', {
        kty: 'EC', crv: 'P-256', x: point.subarray(1, 33).toString('base64url'),
        y: point.subarray(33).toString('base64url'), d: Buffer.from(s.private_scalar_new_b64, 'base64').toString('base64url'),
    }, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
    const secret = await vault.sasSharedSecret(privateKey, s.pk_old_b64);
    assert.equal(cross.b64(secret), s.shared_secret_b64);
    const exchange = vault.transcript(start, s.transcript[3], s.pk_old_b64);
    assert.equal(text(exchange), s.transcript_utf8);
    assert.equal(cross.b64(await cross.digest(exchange)), s.salt_b64);
    const material = await vault.sasMaterial(secret, exchange);
    assert.equal(cross.b64(material.digits), s.digits_bytes_b64);
    assert.equal(cross.b64(material.emoji), s.emoji_bytes_b64);
    assert.equal(material.digitCode, s.digits);
    assert.deepEqual(list(vault.EMOJI), v.sas_emoji_table);
    assert.deepEqual(list(material.indices), s.emoji_indices);
    assert.deepEqual(list(material.symbols), s.emoji);
    for (const [side, key] of [['new', material.newMac], ['old', material.oldMac]]) {
        assert.equal(cross.b64(key), s['mac_key_' + side + '_b64']);
        assert.equal(await vault.hmac(key, exchange), s['mac_' + side + '_b64']);
        assert(await vault.verifyMac(key, exchange, s['mac_' + side + '_b64']));
    }
    assert.equal(cross.b64(material.wrap), s.pair_wrap_key_b64);
    assert.equal(text(material.aad), s.delivery_aad_utf8);
    const { vmk_b64, vmk_epoch } = s.delivery_plaintext;
    const delivery = await vault.sasDelivery(material, cross.from64(vmk_b64), vmk_epoch, cross.from64(s.delivery_nonce_b64));
    assert.equal(delivery.ciphertext, s.delivery_ciphertext_and_tag_b64);
    assert.equal(cross.b64(await vault.openDelivery(material, { ...delivery, vmk_epoch })), vmk_b64);
    assert.equal(text(cross.canonical(cross.payload.deviceWrap(42, 7, 'fixture-old', 'fixture-new'))),
        v.device_vmk_wrap_info_utf8);
    material.clear();
});

test('v12 production P1363, body commitment and attachment metadata byte inputs', async () => {
    const sig = v.p1363;
    assert.equal(text(cross.canonical(sig.payload)), sig.payload_utf8);
    assert.equal(cross.from64(sig.signature_b64, 64).length, 64);
    assert(await cross.verify(sig.public_spki_b64, sig.payload, sig.signature_b64));

    for (const vector of v.body) {
        const commitment = await auth.bodyCommitment(vector.input);
        assert.equal(commitment, vector.body_commitment_hex);
        assert.equal(text(auth.bodyAAD(vector.input)), vector.aad_utf8);
        assert(await cross.verify(sig.public_spki_b64, auth.bodySignaturePayload(commitment), vector.body_signature_b64));
        assert(!await cross.verify(sig.public_spki_b64, auth.bodySignaturePayload('0'.repeat(64)), vector.body_signature_b64));
        const device = { target_user_id: 43, target_kind: 'device', target_device_id: 'fixture-target' };
        const backup = { target_user_id: 43, target_kind: 'backup', backup_epoch: 5 };
        for (const target of [device, backup]) {
            assert.equal(text(auth.mekInfo(vector.input, target, commitment)), vector.mek_info_utf8[target.target_kind]);
        }
    }

    const f = v.file_metadata;
    const [client_file_id, ciphertext_sha256, encrypted_metadata, metadata_nonce, metadata_auth_tag] = f.input;
    assert.equal(await cross.hexDigest(cross.from64(f.ciphertext_b64)), ciphertext_sha256);
    const digest = await auth.fileMetadataDigest({
        client_file_id, ciphertext_sha256, encrypted_metadata, metadata_nonce, metadata_auth_tag,
    });
    assert.equal(digest, f.digest_hex);
    assert.equal(text(auth.fileKeyInfoV3({
        file_id: 17, sender_id: 42, sender_device_id: 'fixture-new', target_user_id: 43, target_kind: 'backup',
        backup_epoch: 5, membership_version: 0, ciphertext_sha256, file_metadata_digest: digest,
    })), f.file_key_info_utf8);
});
