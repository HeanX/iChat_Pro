async (v) => {
    const vault = window.iChatKeyVault, cross = window.iChatCrossSigning,
        auth = window.iChatAuthenticatedE2EE;
    const bad = reason => ({ ok: false, reason });
    const hex = b => [...b].map(x => x.toString(16).padStart(2, '0')).join('');
    const raw = h => new Uint8Array(h.match(/../g).map(x => parseInt(x, 16)));
    const text = b => new TextDecoder('utf-8', { fatal: true }).decode(b);
    // Buffer-free adaptation of the node test harness: everything is a
    // Uint8Array, so WebCrypto (ECDH JWK import) works in both Playwright
    // evaluate and Android WebView evalJs without any Node Buffer.
    const b64url = b => cross.b64(b).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const list = value => JSON.parse(JSON.stringify(value));
    try {
        if (!Array.isArray(v.recovery_key) || !v.recovery_key.length) {
            return bad('recovery_key vector group is empty');
        }
        if (!Object.keys(v.credential_derivations || {}).length) {
            return bad('credential_derivations vector group is empty');
        }
        for (const vector of v.recovery_key) {
            if (hex(vault.decodeRecovery(vector.encoded)) !== vector.raw_hex) {
                return bad('recovery decode mismatch');
            }
            if (vault.encodeRecovery(raw(vector.raw_hex)) !== vector.encoded) {
                return bad('recovery encode mismatch');
            }
        }
        if (v.recovery_key[1].encoded.slice(0, 4) !== 'G000') {
            return bad('non-zero vector prefix is not G000');
        }
        for (const corrupt of [v.recovery_key[0].encoded.slice(0, -1) + '1',
                               v.recovery_key[0].encoded.slice(0, -5)]) {
            let threw = false;
            try { vault.decodeRecovery(corrupt); } catch (e) { threw = true; }
            if (!threw) return bad('corrupted recovery code accepted');
        }
        for (const [type, fixture] of Object.entries(v.credential_derivations)) {
            const material = await vault.deriveCredential(
                type, fixture.input, cross.from64(fixture.salt_b64));
            const ok = cross.b64(material.auth) === fixture.auth_verifier_b64 &&
                cross.b64(material.vmk) === fixture.vmk_wrap_key_b64 &&
                cross.b64(material.rootWrap) === fixture.root_wrap_key_b64 &&
                vault.slotAAD(42, type, 3) === fixture.vmk_wrap_aad_utf8 &&
                vault.slotAAD(42, type, 3, true) === fixture.root_wrap_aad_utf8;
            material.clear();
            if (!ok) return bad('credential derivation mismatch: ' + type);
        }
        const s = v.sas;
        const [, sid, uid, device_id, device_enc_public_spki, device_sign_public_spki, newPoint] =
            s.start_payload;
        const start = vault.startPayload(sid, uid, {
            device_id, device_enc_public_spki, device_sign_public_spki
        }, newPoint);
        if (text(cross.canonical(start)) !== s.start_payload_utf8) {
            return bad('sas start payload mismatch');
        }
        if (await vault.commitment(s.pk_old_b64, start) !== s.commitment_b64) {
            return bad('sas commitment mismatch');
        }
        const point = cross.from64(newPoint);
        const privateKey = await crypto.subtle.importKey('jwk', {
            kty: 'EC', crv: 'P-256', x: b64url(point.subarray(1, 33)),
            y: b64url(point.subarray(33)), d: b64url(cross.from64(s.private_scalar_new_b64)),
        }, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
        const secret = await vault.sasSharedSecret(privateKey, s.pk_old_b64);
        if (cross.b64(secret) !== s.shared_secret_b64) return bad('sas shared secret mismatch');
        const exchange = vault.transcript(start, s.transcript[3], s.pk_old_b64);
        if (text(exchange) !== s.transcript_utf8) return bad('sas transcript mismatch');
        if (cross.b64(await cross.digest(exchange)) !== s.salt_b64) return bad('sas salt mismatch');
        const material = await vault.sasMaterial(secret, exchange);
        try {
            if (cross.b64(material.digits) !== s.digits_bytes_b64) return bad('sas digits mismatch');
            if (cross.b64(material.emoji) !== s.emoji_bytes_b64) return bad('sas emoji bytes mismatch');
            if (material.digitCode !== s.digits) return bad('sas digit code mismatch');
            if (!same(list(vault.EMOJI), v.sas_emoji_table)) return bad('sas emoji table mismatch');
            if (!same(list(material.indices), s.emoji_indices)) return bad('sas emoji indices mismatch');
            if (!same(list(material.symbols), s.emoji)) return bad('sas emoji symbols mismatch');
            for (const [side, key] of [['new', material.newMac], ['old', material.oldMac]]) {
                if (cross.b64(key) !== s['mac_key_' + side + '_b64']) {
                    return bad('sas mac key mismatch: ' + side);
                }
                if (await vault.hmac(key, exchange) !== s['mac_' + side + '_b64']) {
                    return bad('sas mac mismatch: ' + side);
                }
                if (!(await vault.verifyMac(key, exchange, s['mac_' + side + '_b64']))) {
                    return bad('sas mac verify failed: ' + side);
                }
            }
            if (cross.b64(material.wrap) !== s.pair_wrap_key_b64) return bad('sas wrap key mismatch');
            if (text(material.aad) !== s.delivery_aad_utf8) return bad('sas delivery aad mismatch');
            const { vmk_b64, vmk_epoch } = s.delivery_plaintext;
            const delivery = await vault.sasDelivery(
                material, cross.from64(vmk_b64), vmk_epoch, cross.from64(s.delivery_nonce_b64));
            if (delivery.ciphertext !== s.delivery_ciphertext_and_tag_b64) {
                return bad('sas delivery ciphertext mismatch');
            }
            if (cross.b64(await vault.openDelivery(material, { ...delivery, vmk_epoch })) !== vmk_b64) {
                return bad('sas delivery open mismatch');
            }
        } finally {
            material.clear();
        }
        if (text(cross.canonical(cross.payload.deviceWrap(42, 7, 'fixture-old', 'fixture-new'))) !==
            v.device_vmk_wrap_info_utf8) {
            return bad('device wrap payload mismatch');
        }
        const sig = v.p1363;
        if (text(cross.canonical(sig.payload)) !== sig.payload_utf8) return bad('p1363 payload mismatch');
        if (cross.from64(sig.signature_b64, 64).length !== 64) return bad('p1363 signature length mismatch');
        if (!(await cross.verify(sig.public_spki_b64, sig.payload, sig.signature_b64))) {
            return bad('p1363 signature verify failed');
        }
        if (!Array.isArray(v.body) || !v.body.length) return bad('body vector group is empty');
        for (const vector of v.body) {
            const commitment = await auth.bodyCommitment(vector.input);
            if (commitment !== vector.body_commitment_hex) return bad('body commitment mismatch');
            if (text(auth.bodyAAD(vector.input)) !== vector.aad_utf8) return bad('body aad mismatch');
            if (!(await cross.verify(sig.public_spki_b64,
                auth.bodySignaturePayload(commitment), vector.body_signature_b64))) {
                return bad('body signature verify failed');
            }
            if (await cross.verify(sig.public_spki_b64,
                auth.bodySignaturePayload('0'.repeat(64)), vector.body_signature_b64)) {
                return bad('body tampered signature accepted');
            }
            const device = { target_user_id: 43, target_kind: 'device', target_device_id: 'fixture-target' };
            const backup = { target_user_id: 43, target_kind: 'backup', backup_epoch: 5 };
            for (const target of [device, backup]) {
                if (text(auth.mekInfo(vector.input, target, commitment)) !==
                    vector.mek_info_utf8[target.target_kind]) {
                    return bad('mek info mismatch: ' + target.target_kind);
                }
            }
        }
        const f = v.file_metadata;
        const [client_file_id, ciphertext_sha256, encrypted_metadata, metadata_nonce, metadata_auth_tag] =
            f.input;
        if (await cross.hexDigest(cross.from64(f.ciphertext_b64)) !== ciphertext_sha256) {
            return bad('file ciphertext digest mismatch');
        }
        const digest = await auth.fileMetadataDigest({
            client_file_id, ciphertext_sha256, encrypted_metadata, metadata_nonce, metadata_auth_tag,
        });
        if (digest !== f.digest_hex) return bad('file metadata digest mismatch');
        if (text(auth.fileKeyInfoV3({
            file_id: 17, sender_id: 42, sender_device_id: 'fixture-new', target_user_id: 43,
            target_kind: 'backup', backup_epoch: 5, membership_version: 0, ciphertext_sha256,
            file_metadata_digest: digest,
        })) !== f.file_key_info_utf8) {
            return bad('file key info mismatch');
        }
        return { ok: true, reason: null };
    } catch (e) {
        return bad('vector check exception');
    }
}
