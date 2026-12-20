const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const { webcrypto } = require('node:crypto');
const vectors = require('../../../docs/phase4/e2ee-key-vault-vectors.json');
const source = name => fs.readFileSync(path.join(__dirname, '../../../static/js', name + '.js'), 'utf8');
const ec = { name: 'ECDH', namedCurve: 'P-256' };
const signing = { name: 'ECDSA', namedCurve: 'P-256' };
const decode = value => new TextDecoder().decode(value);
const plain = '你好 · M4';
const e2eeCap = 'X-iChat-E2EE-Cap';
const serializable = value => JSON.parse(JSON.stringify(value));
const errorCode = code => error => error.code === code;
const chatSource = source('chat') + '\n' + source('services/chat-sync') + '\n' + source('services/chat-send');

function loadChatFunctions(root, names) {
    for (const name of names) {
        const start = chatSource.search(new RegExp(`^(?:async )?function ${name}\\(`, 'm'));
        assert.notEqual(start, -1, name);
        vm.runInContext(chatSource.slice(start, chatSource.indexOf('\n}', start) + 2), root);
    }
}

function browser() {
    const values = new Map();
    const sandbox = vm.createContext({
        crypto: webcrypto, TextEncoder, TextDecoder, Uint8Array, Blob, File, FormData, atob, btoa,
        structuredClone, console: { log() {}, warn() {}, error() {} },
        document: { cookie: 'csrftoken=fixture', readyState: 'loading', addEventListener() {}, getElementById() {} },
        localStorage: {
            getItem: key => values.get(key) ?? null,
            setItem: (key, value) => values.set(key, value),
            removeItem: key => values.delete(key),
        },
        getCookie: () => 'fixture', showToast() {},
    });
    sandbox.window = sandbox;
    for (const script of ['authenticated-e2ee', 'cross-signing', 'private-chat-e2ee', 'group-chat-e2ee', 'file-transfer']) {
        vm.runInContext(source(script), sandbox, { filename: script + '.js' });
    }
    vm.runInContext(source('chat-message-actions').replace(
        'window.MessageActions = {', 'window.MessageActions = { doForward,'
    ), sandbox, { filename: 'chat-message-actions.js' });
    return sandbox;
}

async function keyPair(curve, usages) {
    const pair = await webcrypto.subtle.generateKey(curve, true, usages);
    return { ...pair, spki: Buffer.from(await webcrypto.subtle.exportKey('spki', pair.publicKey)).toString('base64') };
}

async function owner(cross, uid, deviceCount = 1) {
    const master = await keyPair(signing, ['sign', 'verify']);
    const ssk = await keyPair(signing, ['sign', 'verify']);
    const backup = await keyPair(ec, ['deriveBits']);
    const anchor = { key_version: 1, fingerprint: await cross.fingerprint(master.spki), public_spki: master.spki };
    const masterSignature = await cross.sign(master.privateKey,
        cross.payload.subordinate('ssk', uid, anchor.fingerprint, 1, ssk.spki));
    const keys = new Map();
    const devices = [];
    for (let i = 0; i < deviceCount; i += 1) {
        const enc = await keyPair(ec, ['deriveBits']);
        const sign = await keyPair(signing, ['sign', 'verify']);
        const device = {
            device_id: `device-${uid}-${i}`, device_enc_public_spki: enc.spki,
            device_sign_public_spki: sign.spki, is_revoked: false,
        };
        device.certificates = [{
            sender_msk_version: 1, sender_ssk_version: 1, master_key_version: 1, ssk_version: 1,
            master_public_spki: master.spki, master_fingerprint: anchor.fingerprint,
            ssk_public_spki: ssk.spki, master_signature: masterSignature,
            ssk_signature: await cross.sign(ssk.privateKey, cross.payload.device(uid, 1, device)),
        }];
        keys.set(device.device_id, { ...device, encKey: enc.privateKey, signKey: sign.privateKey });
        devices.push(device);
    }
    const backupSignature = await cross.sign(ssk.privateKey, cross.payload.backup(uid, 1, 1, backup.spki));
    const directory = {
        user_id: uid, account_mode: 'v3_enforced',
        master_keys: [{ ...anchor, root_version: 1, is_active: true }],
        self_signing_keys: [{ key_version: 1, root_version: 1, public_spki: ssk.spki,
            master_signature: masterSignature, is_active: true }],
        backup_keys: [{ backup_epoch: 1, ssk_version: 1, public_spki: backup.spki, is_active: true,
            ssk_signature: backupSignature }],
        devices,
    };
    return { uid, master, ssk, backup, anchor, keys, directory, trust: {} };
}

async function fixture() {
    const root = browser();
    const auth = root.iChatAuthenticatedE2EE;
    const cross = root.iChatCrossSigning;
    const alice = await owner(cross, 42, 2);
    const bob = await owner(cross, 43, 2);
    const carol = await owner(cross, 44);
    const owners = [alice, bob, carol];
    for (const holder of owners) {
        for (const peer of owners) holder.trust[peer.uid] = { current_master: peer.anchor, historical_masters: {} };
    }
    const calls = [];
    let client;
    function use(account, deviceIndex = 0) {
        const device = account.directory.devices[deviceIndex];
        client = {
            uid: String(account.uid),
            messageTrust: id => account.trust[id],
            messageDevice: () => account.keys.get(device.device_id),
            messageRecipient: (kind, ref) => {
                if (kind === 'device' && ref === device.device_id) {
                    return { publicSpki: device.device_enc_public_spki, privateKey: account.keys.get(ref).encKey };
                }
                if (kind === 'backup' && ref === 1) {
                    return { publicSpki: account.backup.spki, privateKey: account.backup.privateKey };
                }
                return null;
            },
            pinMessageMaster: async (id, master) => {
                const old = account.trust[id];
                account.trust[id] = { current_master: master, historical_masters: old ? {
                    ...old.historical_masters, [old.current_master.key_version]: old.current_master,
                } : {} };
            },
            request: async (endpoint, { user_ids: ids }) => {
                assert.equal(endpoint, 'devices/lookup/');
                calls.push(ids);
                return { users: owners.filter(account => ids.includes(account.uid)).map(account => structuredClone(account.directory)) };
            },
            refresh: async () => {},
        };
        root.iChatKeyManager = { accountId: () => account.uid, loadCurrentRecord: () => null };
        root.myUserId = account.uid;
        return client;
    }
    root.iChatKeyVault = { current: () => client, forAccount: () => client };
    use(alice);
    const single = options => root.iChatPrivateE2EE.encryptPrivateMessage({
        plaintext: plain, conversationId: 61, receiverId: bob.uid,
        clientMessageId: webcrypto.randomUUID(), replyToMessageId: null, ...options,
    });
    const group = options => root.iChatGroupE2EE.encryptGroupMessage({
        plaintext: plain, groupId: 62, membershipVersion: 3, memberIds: [alice.uid, bob.uid],
        clientMessageId: webcrypto.randomUUID(), replyToMessageId: null, ...options,
    });
    return { root, auth, cross, alice, bob, carol, use, single, group, calls };
}

function project(message, owner, index = 0, messageId = 15) {
    return {
        ...message, message_id: messageId, id: messageId, created_at: '2026-12-03T10:00:00Z',
        key_wraps: message.key_wraps.filter(wrap => wrap.target_user_id === owner.uid &&
            (wrap.target_kind === 'backup' || wrap.target_device_id === owner.directory.devices[index].device_id)),
    };
}

function deactivate(record, single = 15, group = 15) {
    Object.assign(record, {
        is_active: false, last_valid_single_message_id: single, last_valid_group_message_id: group,
    });
}

test('M4 production byte encoders match both frozen v12 body and file vectors', async () => {
    const { iChatAuthenticatedE2EE: auth, iChatCrossSigning: cross } = browser();
    for (const vector of vectors.body) {
        const commitment = await auth.bodyCommitment(vector.input);
        assert.equal(commitment, vector.body_commitment_hex);
        assert.equal(decode(auth.bodyAAD(vector.input)), vector.aad_utf8);
        assert.deepEqual(serializable(auth.bodySignaturePayload(commitment)), vector.signing_array);
        assert.equal(cross.from64(vector.body_signature_b64, 64).byteLength, 64);
        assert.equal(await cross.verify(vectors.p1363.public_spki_b64,
            auth.bodySignaturePayload(commitment), vector.body_signature_b64), true);
        assert.equal(decode(auth.mekInfo(vector.input,
            { target_user_id: 43, target_kind: 'device', target_device_id: 'fixture-target' }, commitment)),
        vector.mek_info_utf8.device);
        assert.equal(decode(auth.mekInfo(vector.input,
            { target_user_id: 43, target_kind: 'backup', backup_epoch: 5 }, commitment)),
        vector.mek_info_utf8.backup);
    }
    const v = vectors.file_metadata;
    const [client_file_id, ciphertext_sha256, encrypted_metadata, metadata_nonce, metadata_auth_tag] = v.input;
    assert.equal(await cross.hexDigest(cross.from64(v.ciphertext_b64)), ciphertext_sha256);
    const digest = await auth.fileMetadataDigest({
        client_file_id, ciphertext_sha256, encrypted_metadata, metadata_nonce, metadata_auth_tag,
    });
    assert.equal(digest, v.digest_hex);
    assert.equal(decode(auth.fileKeyInfoV3({
        file_id: 17, sender_id: 42, sender_device_id: 'fixture-new', target_user_id: 43,
        target_kind: 'backup', backup_epoch: 5, membership_version: 0,
        ciphertext_sha256, file_metadata_digest: digest,
    })), v.file_key_info_utf8);
});

test('one signed MEK reaches all active devices and BackupKeys and rejects forged fields, wraps and chains', async () => {
    const f = await fixture();
    const sent = await f.single({ replyToMessageId: 9 });
    const grouped = await f.group();
    assert.equal(sent.algorithm, 'HPKE-Auth-P256-MEK-v3');
    assert.equal(sent.key_wraps.length, 5);
    assert.equal(sent.key_wraps.some(w => w.target_device_id === sent.sender_device_id), false);
    assert.equal(sent.key_wraps.filter(w => w.target_kind === 'backup').length, 2);
    assert.equal(f.cross.from64(sent.body_signature, 64).byteLength, 64);
    f.use(f.bob);
    const inbound = project(sent, f.bob);
    const deviceWrap = inbound.key_wraps.find(w => w.target_kind === 'device');
    const backupWrap = inbound.key_wraps.find(w => w.target_kind === 'backup');
    const [a, b] = await Promise.all([deviceWrap, backupWrap].map(wrap =>
        f.auth.verifyMessageSenderAuthority({ ...inbound, key_wraps: [wrap] }, f.alice.directory)));
    assert.equal(a.status, 'normal');
    assert.equal(a.mek.length, 32);
    assert.deepEqual(a.mek, b.mek);
    assert.equal(await f.root.iChatPrivateE2EE.decryptPrivateMessage(inbound), plain);
    assert.equal(await f.root.iChatGroupE2EE.decryptGroupMessage(project(grouped, f.bob)), plain);
    const forgedSig = f.cross.b64(new Uint8Array(64));
    for (const forged of [
        { ...inbound, reply_to_message_id: null },
        { ...inbound, body_signature: forgedSig },
        { ...inbound, body_auth_tag: f.cross.b64(new Uint8Array(16)) },
        { ...inbound, file_id: 17 },
        { ...inbound, key_wraps: [{ ...deviceWrap, ciphertext: f.cross.b64(new Uint8Array(32)) }] },
        { ...inbound, key_wraps: [{ ...deviceWrap, target_kind: 'backup', target_device_id: null, backup_epoch: 1 }] },
    ]) {
        await assert.rejects(f.root.iChatPrivateE2EE.decryptPrivateMessage(forged), errorCode('sender_auth_failed'));
    }
    const changed = { ...inbound, reply_to_message_id: 10 };
    changed.body_commitment_hex = await f.auth.bodyCommitment(changed);
    changed.body_signature = await f.cross.sign(f.alice.keys.get(sent.sender_device_id).signKey,
        f.auth.bodySignaturePayload(changed.body_commitment_hex));
    await assert.rejects(f.auth.decryptV3Message(changed), errorCode('sender_auth_failed'));
    f.alice.directory.devices[0].certificates[0].ssk_signature = forgedSig;
    await assert.rejects(f.auth.decryptV3Message(inbound), errorCode('sender_auth_failed'));
    f.use(f.alice, 1);
    // The sender's other device receives its own projectable copy.
    f.alice.directory.devices[0].certificates[0].ssk_signature = await f.cross.sign(
        f.alice.ssk.privateKey, f.cross.payload.device(f.alice.uid, 1, f.alice.directory.devices[0]));
    assert.equal(await f.auth.decryptV3Message(project(sent, f.alice, 1)), plain);
});

test('the three historical cutoffs are independent, monotonic, and keyed by message ID space', async t => {
    for (const kind of ['msk', 'ssk', 'device']) {
        await t.test(kind, async () => {
            const f = await fixture();
            const old = await f.single();
            const group = await f.group();
            f.use(f.bob);
            const device = f.alice.directory.devices[0];
            const records = { msk: f.alice.directory.master_keys[0], ssk: f.alice.directory.self_signing_keys[0], device };
            deactivate(records[kind], 15, 21);
            if (kind === 'device') device.is_revoked = true;
            const inbound = project(old, f.bob, 0, 15);
            const labels = { msk: 'historical_master', ssk: 'normal', device: 'revoked_device_history' };
            await f.auth.decryptV3Message(inbound);
            assert.equal(f.auth.messageAuthority(inbound).status, labels[kind]);
            await assert.rejects(f.auth.decryptV3Message(project(old, f.bob, 0, 16)), errorCode('sender_auth_failed'));
            assert.equal(await f.auth.decryptV3Message(project(group, f.bob, 0, 21)), plain);
            await assert.rejects(f.auth.decryptV3Message(project(group, f.bob, 0, 22)), errorCode('sender_auth_failed'));
            records[kind].last_valid_single_message_id = 999;
            await assert.rejects(f.auth.decryptV3Message(project(old, f.bob, 0, 16)), errorCode('sender_auth_failed'));
            records[kind].last_valid_single_message_id = 14;
            await assert.rejects(f.auth.decryptV3Message(inbound), errorCode('sender_auth_failed'));
        });
    }
});

test('device lookup pins both ID spaces before processing any historical message', async () => {
    const f = await fixture();
    const archived = await f.single();
    f.use(f.bob);
    const { directory } = f.alice;
    const [master] = directory.master_keys;
    const [ssk] = directory.self_signing_keys;
    const [device] = directory.devices;
    for (const [record, single, group] of [[master, 15, 16], [ssk, 17, 18], [device, 19, 20]]) {
        deactivate(record, single, group);
    }
    device.is_revoked = true;
    const retained = [['msk', master.key_version, 15, 16], ['ssk', ssk.key_version, 17, 18],
        ['device', device.device_id, 19, 20]];
    const key = (uid, kind, ref, type) => [
        'u', uid, 'ichat_v3_boundary', f.alice.uid, kind, ref, 'observed_' + type + '_seq',
    ].join(':');

    // The send path observes the directory even when the recipient needs compatibility mode.
    directory.account_mode = 'v3_enrolled_compat';
    assert.equal(await f.auth.encryptConversationV3({
        conversationType: 'single', conversationId: 61, memberIds: [f.alice.uid],
        clientMessageId: 'first-observation', plaintext: 'new',
    }), null);
    directory.account_mode = 'v3_enforced';
    for (const [kind, ref, single, group] of retained) {
        assert.equal(f.root.localStorage.getItem(key(f.bob.uid, kind, ref, 'single')), String(single));
        assert.equal(f.root.localStorage.getItem(key(f.bob.uid, kind, ref, 'group')), String(group));
        assert.equal(f.root.localStorage.getItem(key(f.carol.uid, kind, ref, 'single')), null);
    }
    master.last_valid_single_message_id = 999;
    assert.equal(await f.auth.decryptV3Message(project(archived, f.bob)), plain);
    await assert.rejects(f.auth.decryptV3Message(project(archived, f.bob, 0, 16)), errorCode('sender_auth_failed'));
    ssk.last_valid_group_message_id = 10;
    await f.auth.lookupDevices([f.alice.uid]);
    assert.equal(f.root.localStorage.getItem(key(f.bob.uid, 'ssk', ssk.key_version, 'group')), '10');
});

test('same-version directory substitutions cannot create or lower any local history cutoff', async () => {
    const f = await fixture();
    const archived = await f.single();
    const { directory } = f.alice;
    f.use(f.bob);
    const originals = [directory.master_keys[0], directory.self_signing_keys[0], directory.devices[0]];
    // Pin a newer root while retaining the genuine old master in local trust.
    f.bob.trust[f.alice.uid] = { current_master: { ...f.carol.anchor, key_version: 2 },
        historical_masters: { 1: f.alice.anchor } };
    originals.forEach(record => deactivate(record, 15, 18));
    originals[2].is_revoked = true;
    const impostorMaster = { ...originals[0], public_spki: f.carol.anchor.public_spki,
        fingerprint: f.carol.anchor.fingerprint };
    const impostorSSK = { ...originals[1], public_spki: f.carol.ssk.spki };
    const impostorDevice = { ...originals[2], device_sign_public_spki: f.carol.directory.devices[0].device_sign_public_spki };
    const repos = [directory.master_keys, directory.self_signing_keys, directory.devices];
    const storageKey = (type, i) =>
        `u:${f.bob.uid}:ichat_v3_boundary:${f.alice.uid}:${['msk:1', 'ssk:1', 'device:' + originals[2].device_id][i]}:observed_${type}_seq`;
    const replacements = [impostorMaster, impostorSSK, impostorDevice];
    const assertWatermarks = (i, expected) => {
        assert.equal(f.root.localStorage.getItem(storageKey('single', i)), expected);
        assert.equal(f.root.localStorage.getItem(storageKey('group', i)), expected === null ? null : '18');
    };
    for (const [i, record] of replacements.entries()) {
        deactivate(record, 0, 0);
        repos[i][0] = record;
    }
    await f.auth.lookupDevices([f.alice.uid]);
    originals.forEach((record, i) => { assertWatermarks(i, null); repos[i][0] = record; });
    await f.auth.lookupDevices([f.alice.uid]);
    originals.forEach((_, i) => assertWatermarks(i, '15'));
    for (const [i, impostor] of replacements.entries()) {
        repos[i][0] = impostor;
        await f.auth.lookupDevices([f.alice.uid]);
        assertWatermarks(i, '15');
        repos[i][0] = originals[i];
    }
    assert.equal(await f.auth.decryptV3Message(project(archived, f.bob)), plain);
});

test('Tier 2 keeps a retained device’s SSK-v1 history and Tier 3 uses only previously pinned old roots', async () => {
    const f = await fixture();
    f.use(f.alice, 1);
    const retained = await f.single();
    f.use(f.bob);
    deactivate(f.alice.directory.self_signing_keys[0]);
    deactivate(f.alice.directory.devices[0]);
    f.alice.directory.devices[0].is_revoked = true;
    const ssk2 = await keyPair(signing, ['sign', 'verify']);
    const device = f.alice.directory.devices[1];
    const masterSignature = await f.cross.sign(f.alice.master.privateKey, f.cross.payload.subordinate(
        'ssk', f.alice.uid, f.alice.anchor.fingerprint, 2, ssk2.spki
    ));
    f.alice.directory.self_signing_keys.push({
        key_version: 2, root_version: 1, public_spki: ssk2.spki, is_active: true, master_signature: masterSignature,
    });
    device.certificates.push({
        ...device.certificates[0], sender_ssk_version: 2, ssk_version: 2, ssk_public_spki: ssk2.spki,
        master_signature: masterSignature,
        ssk_signature: await f.cross.sign(ssk2.privateKey, f.cross.payload.device(f.alice.uid, 2, device)),
    });
    const message = project(retained, f.bob);
    assert.equal(await f.auth.decryptV3Message(message), plain);
    assert.equal(f.auth.messageAuthority(message).status, 'normal');

    const root2 = await keyPair(signing, ['sign', 'verify']);
    const next = {
        public_spki: root2.spki, fingerprint: await f.cross.fingerprint(root2.spki),
        key_version: 2, root_version: 2, is_active: true,
    };
    const previous = f.alice.directory.master_keys[0];
    deactivate(previous);
    f.alice.directory.master_keys.push(next);
    deactivate(f.alice.directory.devices[1]);
    f.alice.directory.devices[1].is_revoked = true;
    await f.auth.confirmMessageUpgrade(f.alice.uid, next).catch(error => assert.equal(error.code, 'unverified_upgrade'));
    f.root.confirmE2EEUpgrade = ({ code, master }) => code === 'unverified_upgrade' && master.fingerprint === next.fingerprint;
    await f.auth.confirmMessageUpgrade(f.alice.uid, next);
    assert.equal(await f.auth.decryptV3Message(message), plain);
    assert.equal(f.auth.senderAuthWarning(message), 'historical_master+revoked_device_history');
    delete f.bob.trust[f.alice.uid].historical_masters['1'];
    await assert.rejects(f.auth.decryptV3Message(message), errorCode('sender_auth_failed'));
});

test('first v3 send waits for confirmation and conflict retries use refreshed authority without a silent downgrade', async () => {
    const f = await fixture();
    delete f.alice.trust[f.bob.uid];
    let prompts = 0;
    f.root.confirmE2EEUpgrade = () => { prompts += 1; return false; };
    await assert.rejects(f.single(), errorCode('unverified_upgrade'));
    assert.equal(f.alice.trust[f.bob.uid], undefined);
    f.root.confirmE2EEUpgrade = () => { prompts += 1; return true; };
    await f.single();
    await f.single();
    assert.equal(prompts, 2);
    const client = f.use(f.alice);
    let refreshes = 0;
    let compatibilityRefreshes = 0;
    client.refresh = async () => { refreshes += 1; };
    f.root.iChatKeyManager.refreshCompatibilitySender = async () => { compatibilityRefreshes += 1; };
    for (const code of ['device_list_changed', 'sender_key_changed', 'protocol_upgrade_required', 'recipient_protocol_unsupported']) {
        let attempts = 0;
        const clientMessageId = webcrypto.randomUUID();
        const before = f.calls.length;
        const result = await f.auth.retrySend(async ({ requireV3 }) => {
            const envelope = await f.single({ clientMessageId, requireV3 });
            if (++attempts === 1) throw Object.assign(new Error(code), { status: 409, code });
            assert.equal(requireV3, code === 'protocol_upgrade_required');
            return envelope;
        });
        assert.equal(attempts, 2);
        assert.equal(result.client_message_id, clientMessageId);
        assert.equal(f.calls.length, before + 2);
    }
    assert.equal(refreshes, 3);
    assert.equal(compatibilityRefreshes, 1);
    f.bob.directory.account_mode = 'v3_enrolled_compat';
    await assert.rejects(f.auth.retrySend(flags => f.single(flags),
        { code: 'protocol_upgrade_required', status: 409 }), errorCode('protocol_upgrade_required'));
    assert.equal(await f.auth.encryptConversationV3({
        clientMessageId: 'mixed', memberIds: [f.bob.uid],
    }), null);
    let pausedAttempts = 0;
    await assert.rejects(f.auth.retrySend(async () => {
        pausedAttempts += 1;
        throw Object.assign(new Error('paused'), { code: 'v3_send_paused', status: 503 });
    }), errorCode('v3_send_paused'));
    assert.equal(pausedAttempts, 1);
});

test('Path B reports the exact historical compatibility version for private and group messages', async () => {
    const f = await fixture();
    f.use(f.bob, 1);
    const base = { algorithm: f.auth.algorithm, message_id: 8, sender_id: 42, receiver_id: 43,
        sender_key_version: 7, receiver_key_version: 1, membership_version: 2 };
    for (const [type, api, method, scope] of [
        ['single', f.root.iChatPrivateE2EE, 'decryptPrivateMessage', { conversation_id: 61 }],
        ['group', f.root.iChatGroupE2EE, 'decryptGroupMessage', { group_id: 62 }],
    ]) {
        await assert.rejects(api[method]({ ...base, ...scope }), error => {
            assert.equal(error.code, 'local_key_missing');
            assert.equal(error.missing_legacy_key_version, 1);
            assert.equal(error.legacy_key_context.conversation_type, type);
            assert.equal(error.legacy_key_context.message_id, 8);
            assert.equal(error.legacy_key_context.conversation_id, scope.conversation_id ?? scope.group_id);
            return true;
        });
    }
});

test('realtime, history and the sync walker apply the same authenticated v3 message boundary', async () => {
    const f = await fixture();
    const original = await f.group();
    f.use(f.bob);
    deactivate(f.alice.directory.self_signing_keys[0], 0, 15);
    deactivate(f.alice.directory.devices[0], 0, 15);
    f.alice.directory.devices[0].is_revoked = true;
    const web = f.root;
    const group = { id: 62, type: 'group', name: 'fixture group' };
    let syncMessage;
    Object.assign(web, {
        keyPreview: false, activeChatId: group.id, conversationsById: { [group.id]: group }, messages: [], chatSelectionVersion: 1,
        chatSyncInFlight: {}, msgApplyQueue: null, currentLanguage: 'en', pendingOutgoingMessages: {}, readTimers: new Map(), messageMutations: new Map(),
        formatClockTime: () => '12:00', wsClient: null,
        tagLastMessageRow() {}, patchMessageRowInPlace() {}, appendMessageElement() {}, scrollToBottom() {},
        notifyIncomingChatMessage() {}, getGroupMemberInfo() {}, updateSidebarPreview() {},
        senderAuthWarningLabel: warning => warning,
        apiFetch: async (url) => {
            if (url.includes('/sync/')) return { items: [{ message: syncMessage }], next_cursor: 'after', has_more: false };
            return { messages: [project(original, f.bob)], page: 1, has_next: false };
        },
    });
    vm.runInContext(source('chat-connection'), web);
    loadChatFunctions(web, [
        'fetchMessages', 'decryptConversationPayload', 'decryptFailureLabel', 'isPlainSystemMessage',
        'isLegacyMessageEnvelope', 'isPositiveIntegerValue', 'canDecryptMessagePayload', 'messageSenderAuthWarning',
        'readExpired', 'consumeTerminalMessage', 'mergeOutgoingEcho', 'handleGroupMessageReceived', 'retryFailedDecrypt', 'applyDecryptedPlaceholder', 'syncCatchUp', 'sendReadReceipts',
    ]);
    assert.equal(await web.handleGroupMessageReceived(project(original, f.bob)), true);
    assert.equal(web.messages[0].text, plain);
    assert.equal(web.messages[0].senderAuthWarning, 'revoked_device_history');
    web.messages = [];
    assert.equal((await web.fetchMessages(group.id)).newestId, 15);
    assert.equal(web.messages[0].text, plain);
    assert.equal(web.messages[0].senderAuthWarning, 'revoked_device_history');
    web.messages = [];
    syncMessage = project(original, f.bob);
    web.sessionStorage = web.localStorage;
    await web.syncCatchUp();
    assert.equal(web.messages[0].text, plain);
    assert.equal(web.messages[0].senderAuthWarning, 'revoked_device_history');
    const cursor = 'ichat:syncCursor:43:62';
    assert.equal(web.localStorage.getItem(cursor), 'after');
    web.messages = [];
    web.localStorage.removeItem(cursor);
    syncMessage = project(original, f.bob, 0, 16);
    await web.syncCatchUp();
    assert.equal(web.messages[0].decryptErrorCode, 'sender_auth_failed');
    assert.equal(web.localStorage.getItem(cursor), null);
});

test('the chat send entry retries a definitive WebSocket 409 over HTTP with the same signed reference and client ID', async () => {
    const f = await fixture();
    const web = f.root;
    const conv = { id: 61, type: 'single', peer_id: f.bob.uid };
    const input = { value: plain, draftOwner: conv.id };
    const sent = [];
    const http = [];
    vm.runInContext(source('chat-connection'), web);
    const timers = { set: () => 1, clear() {} };
    Object.assign(web, {
        activeChatId: conv.id, conversationsById: { [conv.id]: conv }, messages: [], replyToMessage: { id: '9' },
        e2eeKeyReady: true, pendingOutgoingMessages: {}, chatOutbox: web.ChatConnection.createOutbox({ timers }),
        wsClient: { sendPayload: envelope => { sent.push(envelope); return true; } },
        handleMessageAccepted(event) {
            web.chatOutbox.accepted(event.data.client_message_id);
            delete web.pendingOutgoingMessages[event.data.client_message_id];
        },
        logToCryptoConsole() {}, patchMessageStatusInPlace() {}, scrollToBottom() {}, appendMessageElement() {},
        clearConversationDraft() {}, updateSidebarPreview() {}, adjustTextareaHeight() {}, updateMarkdownPreview() {},
        formatClockTime: () => '12:00',
        fetch: async (url, options) => {
            assert.equal(url, '/api/conversations/61/messages/send/');
            assert.equal(options.headers[e2eeCap], 'v3');
            const body = JSON.parse(options.body);
            http.push(body);
            return { ok: true, json: async () => ({ client_message_id: body.client_message_id, message_id: 20 }) };
        },
    });
    web.MessageActions.cancelReply = () => {};
    web.document.getElementById = () => input;
    loadChatFunctions(web, ['sendMessage', 'encryptPrivateMessageWithTrustRetry', 'handleWebSocketError', 'apiFetch']);
    await web.sendMessage();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].event, 'message.single.send');
    const initial = sent[0].data;
    assert.equal(initial.reply_to_message_id, 9);
    const removed = f.bob.directory.devices[1];
    assert.ok(initial.key_wraps.some(wrap => wrap.target_device_id === removed.device_id));
    deactivate(removed);
    removed.is_revoked = true;
    await web.handleWebSocketError({ request_id: sent[0].request_id, data: { code: 'device_list_changed' } });
    assert.equal(http.length, 1);
    const replay = http[0];
    assert.equal(replay.client_message_id, initial.client_message_id);
    assert.equal(replay.reply_to_message_id, 9);
    assert.equal(replay.key_wraps.some(wrap => wrap.target_device_id === removed.device_id), false);
    assert.notEqual(replay.body_commitment_hex, initial.body_commitment_hex);
    assert.equal(web.chatOutbox.get(initial.client_message_id).status, 'sent');
    f.use(f.bob);
    assert.equal(await f.auth.decryptV3Message(project(replay, f.bob)), plain);
});

function fileApi(f) {
    let upload;
    let contents;
    let metadata;
    const messages = [];
    const chunks = [];
    let visibleEnvelopes;
    f.root.apiFetch = async (url, options = {}) => {
        if (url === '/api/files/uploads/') {
            upload = JSON.parse(options.body);
            return { file_id: 17, upload_id: 'upload-17' };
        }
        if (url.endsWith('/complete/')) {
            contents = Buffer.concat(chunks.map(chunk => chunk.bytes));
            const ciphertext_sha256 = await f.cross.hexDigest(contents);
            assert.equal(JSON.parse(options.body).ciphertext_sha256, ciphertext_sha256);
            let offset = 0;
            metadata = { ...upload, file_id: 17, ciphertext_sha256,
                chunks: chunks.map(({ bytes, ...fields }) => {
                    const chunk = { ...fields, offset_bytes: offset, size_bytes: bytes.length };
                    offset += bytes.length;
                    return chunk;
                }) };
            return { file_id: 17 };
        }
        if (url.endsWith('/messages/')) {
            const body = JSON.parse(options.body);
            messages.push(body);
            return { file_id: 17, message_id: 9 };
        }
        if (url === '/api/files/17/') return { ...structuredClone(metadata), encrypted_file_key: visibleEnvelopes };
        assert.fail(url);
    };
    f.root.fetch = async (url, options = {}) => {
        assert.equal(options.headers[e2eeCap], 'v3');
        if (url.includes('/chunks/')) {
            const index = Number(url.split('/').at(-2));
            chunks[index] = {
                chunk_index: index, nonce: options.body.get('nonce'), auth_tag: options.body.get('auth_tag'),
                bytes: Buffer.from(await options.body.get('chunk').arrayBuffer()),
            };
            return { ok: true };
        }
        if (url.endsWith('/download/')) {
            return { ok: true, arrayBuffer: () => new Blob([contents]).arrayBuffer() };
        }
        if (url.endsWith('/forward/')) {
            messages.push(JSON.parse(options.body));
            return { ok: true, json: async () => ({ created: true }) };
        }
        assert.fail(url);
    };
    return {
        messages,
        metadata: () => metadata,
        mutate: (meta, bytes = contents) => { metadata = meta; contents = bytes; },
        ciphertext: () => contents,
        expose: async (message, owner, index = 0) => {
            const envelopes = message.file_keys.filter(w => w.target_user_id === owner.uid &&
                (w.target_kind === 'backup' || w.target_device_id === owner.directory.devices[index].device_id));
            const copies = [];
            for (const fields of envelopes) {
                copies.push({
                    ...fields, algorithm: message.algorithm, file_id: 17, sender_id: message.sender_id,
                    sender_device_id: message.sender_device_id, sender_msk_version: message.sender_msk_version,
                    sender_ssk_version: message.sender_ssk_version, membership_version: message.membership_version,
                    ciphertext_sha256: metadata.ciphertext_sha256,
                    file_metadata_digest: await f.auth.fileMetadataDigest(metadata),
                });
            }
            assert.ok(copies.length);
            visibleEnvelopes = { ...copies[0], recipient_copies: copies.slice(1) };
            return visibleEnvelopes;
        },
    };
}

test('doForward signs the final same/cross-conversation reply ID for text, attachments and AI', async () => {
    const f = await fixture();
    const server = fileApi(f);
    const original = { id: 61, type: 'single', peer_id: f.bob.uid };
    const group = { id: 62, type: 'group', membership_version: 3 };
    f.root.conversationsById = { 61: original, 62: group };
    f.root.fetchGroupMemberIds = async () => [f.bob.uid, f.carol.uid];
    const files = f.root.iChatFileTransfer;
    const uploaded = new files.UploadSession(new File(['abcdefghi'], 'valid.txt', { type: 'text/plain' }), 61, 'single', 'file', {
        caption: 'original attachment', replyToMessageId: 7,
    });
    uploaded.chunkSize = 3;
    uploaded.chunkCount = 3;
    await uploaded.init();
    await uploaded.uploadAll();
    await uploaded.complete();
    await files.sendFileMessage(uploaded, 'single');
    const originalBody = server.messages.at(-1);
    assert.equal(originalBody.reply_to_message_id, 7);
    assert.equal(originalBody.file_id, 17);
    assert.equal(originalBody.file_keys.length, originalBody.key_wraps.length + 1);
    const originalSlot = await server.expose(originalBody, f.bob);
    const originalMeta = structuredClone(server.metadata());
    const originalBytes = Buffer.from(server.ciphertext());
    f.use(f.bob);
    assert.equal(await f.auth.decryptV3Message(project(originalBody, f.bob)), 'original attachment');
    const originalDownload = await files.fetchAndDecryptFile(17, 'single', f.auth.v3Algorithm);
    assert.equal(await originalDownload.blob.text(), 'abcdefghi');
    assert.equal(originalDownload.metadata.original_name, 'valid.txt');
    assert.equal(originalDownload.metadata.chunk_count, 3);
    assert.equal(originalDownload.metadata.chunk_size_bytes, 3);

    const targets = [{ ...original, peer_id: f.alice.uid }, group];
    for (const target of targets) {
        for (const attachment of [false, true]) {
            f.use(f.bob);
            f.root.activeChatId = '61';
            const item = { id: '9', text: plain, ...(attachment ? {
                file_id: 17, message_type: 'file', fileKeyAlgorithm: f.auth.v3Algorithm,
            } : {}) };
            assert.equal(await f.root.MessageActions.doForward(item, target, { silent: true }), true);
            const forwarded = server.messages.at(-1);
            assert.equal(forwarded.original_message_id, 9);
            assert.equal(forwarded.original_conversation_id, 61);
            assert.equal(forwarded.reply_to_message_id, target.id === 61 ? null : 9);
            assert.equal(forwarded.file_id, attachment ? 17 : 0);
            const recipient = target.type === 'group' ? f.carol : f.alice;
            f.use(recipient);
            assert.equal(await f.auth.decryptV3Message(project(forwarded, recipient)), plain);
            if (attachment) {
                const forwardedSlot = await server.expose(forwarded, recipient);
                assert.equal(forwardedSlot.sender_id, f.bob.uid);
                assert.equal(forwardedSlot.membership_version, target.id === 61 ? 0 : 3);
                assert.equal(forwardedSlot.file_metadata_digest, originalSlot.file_metadata_digest);
                assert.equal(await (await files.fetchAndDecryptFile(17, target.type, f.auth.v3Algorithm)).blob.text(), 'abcdefghi');
                const [a, b, c] = originalMeta.chunks;
                const corruptions = [
                    [{ ...originalMeta, chunks: [a, c] }, originalBytes],
                    [{ ...originalMeta, chunks: [b, a, c] }, originalBytes],
                    [{ ...originalMeta, chunks: [{ ...a, offset_bytes: 1 }, b, c] }, originalBytes],
                    [{ ...originalMeta, chunks: [a, { ...b, offset_bytes: 2 }, c] }, originalBytes],
                    [{ ...originalMeta, chunks: [a, b, { ...c, size_bytes: 2 }] }, originalBytes],
                    [originalMeta, originalBytes.subarray(0, -1)],
                    [{ ...originalMeta, metadata_auth_tag: f.cross.b64(new Uint8Array(16)) }, originalBytes],
                ];
                for (const [changed, bytes] of corruptions) {
                    server.mutate(changed, bytes);
                    await assert.rejects(files.fetchAndDecryptFile(17, target.type, f.auth.v3Algorithm),
                        errorCode('file_integrity_failed'));
                }
                server.mutate(originalMeta, originalBytes);
                await server.expose(originalBody, f.bob);
            }
        }
    }
    f.use(f.bob);
    await f.root.MessageActions.doForward({ isAiAssistant: true, id: 'ai-local-2', aiRole: 'user', text: plain },
        group, { silent: true });
    const ai = server.messages.at(-1);
    assert.equal(ai.original_message_id, null);
    assert.equal(ai.original_conversation_id, null);
    assert.equal(ai.reply_to_message_id, null);
    f.use(f.carol);
    assert.equal(await f.auth.decryptV3Message(project(ai, f.carol)), plain);

    f.use(f.bob);
    const slot = await server.expose(originalBody, f.bob);
    for (const [meta, bytes] of [
        [{ ...originalMeta, chunks: originalMeta.chunks.slice(1) }, originalBytes],
        [{ ...originalMeta, chunks: [...originalMeta.chunks].reverse() }, originalBytes],
        [originalMeta, originalBytes.subarray(0, -1)],
    ]) {
        server.mutate(meta, bytes);
        await assert.rejects(files.fetchAndDecryptFile(17, 'single', f.auth.v3Algorithm), errorCode('file_integrity_failed'));
    }
    server.mutate(originalMeta, originalBytes);
    slot.sender_device_id = 'forged-device';
    slot.recipient_copies = [];
    await assert.rejects(files.fetchAndDecryptFile(17, 'single', f.auth.v3Algorithm), errorCode('file_integrity_failed'));

    f.use(f.alice);
    const falseLength = await files.encryptFileMetadata({
        ...originalDownload.metadata, plain_size_bytes: 8,
    }, uploaded.fileKey, uploaded.clientFileId);
    const wrongMeta = { ...originalMeta, ...falseLength };
    const body = await f.single({ fileId: 17, messageType: 'file' });
    body.file_keys = await files.wrapMessageFileKeys(uploaded.fileKeyBytes, 17, 'single', body, wrongMeta);
    server.mutate(wrongMeta, originalBytes);
    await server.expose(body, f.bob);
    f.use(f.bob);
    await assert.rejects(files.fetchAndDecryptFile(17, 'single', f.auth.v3Algorithm), errorCode('file_integrity_failed'));
});

async function attachmentFallbackFixture(wrongKey = null) {
    const f = await fixture();
    const server = fileApi(f);
    const files = f.root.iChatFileTransfer;
    const { fileKey, fileKeyBytes } = await files.generateFileKey();
    const client_file_id = 'fallback-attachment';
    const plaintext = Buffer.from('abcde');
    const parts = [plaintext.subarray(0, 3), plaintext.subarray(3)];
    const chunks = [];
    const ciphertext = [];
    let offset = 0;
    for (const [chunk_index, part] of parts.entries()) {
        const encrypted = await files.encryptFileChunk(part, fileKey, client_file_id, chunk_index);
        const bytes = Buffer.from(encrypted.ciphertext);
        chunks.push({ chunk_index, offset_bytes: offset, size_bytes: bytes.length,
            nonce: f.cross.b64(encrypted.nonce), auth_tag: f.cross.b64(encrypted.authTag) });
        ciphertext.push(bytes);
        offset += bytes.length;
    }
    const bytes = Buffer.concat(ciphertext);
    const metadata = await files.encryptFileMetadata({
        original_name: 'original.txt', mime_type: 'text/plain', plain_size_bytes: plaintext.length,
        chunk_count: parts.length, chunk_size_bytes: 3,
    }, fileKey, client_file_id);
    const meta = { ...metadata, client_file_id, file_id: 17, chunks, ciphertext_sha256: await f.cross.hexDigest(bytes) };
    server.mutate(meta, bytes);
    const original = await f.single({ fileId: 17, messageType: 'file' });
    original.file_keys = await f.auth.wrapV3FileKeys(fileKeyBytes, 17, original, meta);
    const originalCopy = await server.expose(original, f.alice);
    f.use(f.bob);
    const forwarded = await f.auth.encryptConversationV3({
        conversationType: 'single', conversationId: 61, memberIds: [f.alice.uid],
        clientMessageId: 'forward-v3', plaintext: 'forward', fileId: 17, messageType: 'file', membershipVersion: 0,
    });
    forwarded.file_keys = await f.auth.wrapV3FileKeys(wrongKey || fileKeyBytes, 17, forwarded, meta);
    const forwardCopy = await server.expose(forwarded, f.alice);
    return { f, server, files, meta, chunks, bytes, originalCopy, forwardCopy };
}

test('download falls back from the unpinned old root of a forwarder to an authenticated original wrap', async () => {
    const { f, server, files, meta, chunks, bytes, originalCopy, forwardCopy } = await attachmentFallbackFixture();
    deactivate(f.bob.directory.master_keys[0]);
    const replacement = await keyPair(signing, ['sign', 'verify']);
    const newRoot = { public_spki: replacement.spki, key_version: 2, root_version: 2, is_active: true,
        fingerprint: await f.cross.fingerprint(replacement.spki) };
    f.bob.directory.master_keys.push(newRoot);
    f.alice.trust[f.bob.uid] = { current_master: newRoot, historical_masters: {} };
    f.use(f.alice);
    await assert.rejects(f.auth.openV3FileKey(forwardCopy, meta), errorCode('sender_auth_failed'));
    forwardCopy.recipient_copies.push(originalCopy, ...originalCopy.recipient_copies);
    const result = await files.fetchAndDecryptFile(17, 'single', f.auth.v3Algorithm);
    assert.equal(await result.blob.text(), 'abcde');
    assert.equal(result.metadata.original_name, 'original.txt');
    for (const [changed, badBytes] of [
        [meta, bytes.subarray(0, -1)],
        [{ ...meta, chunks: [chunks[1], chunks[0]] }, bytes],
        [{ ...meta, chunks: [{ ...chunks[0], offset_bytes: 1 }, chunks[1]] }, bytes]
    ]) {
        server.mutate(changed, badBytes);
        await assert.rejects(files.fetchAndDecryptFile(17, 'single', f.auth.v3Algorithm), errorCode('file_integrity_failed'));
    }
});

test('download authenticates metadata for each HPKE FileKey candidate before selecting the original', async () => {
    const wrongKey = webcrypto.getRandomValues(new Uint8Array(32));
    const { f, server, files, meta, chunks, bytes, originalCopy, forwardCopy } = await attachmentFallbackFixture(wrongKey);
    f.use(f.alice);
    // The newer issuer's certificate chain and HPKE are both valid.
    assert.deepEqual(Buffer.from(await f.auth.openV3FileKey(forwardCopy, meta)), Buffer.from(wrongKey));
    await assert.rejects(files.fetchAndDecryptFile(17, 'single', f.auth.v3Algorithm), errorCode('file_integrity_failed'));
    forwardCopy.recipient_copies.push(originalCopy, ...originalCopy.recipient_copies);
    const result = await files.fetchAndDecryptFile(17, 'single', f.auth.v3Algorithm);
    assert.equal(await result.blob.text(), 'abcde');
    assert.equal(result.metadata.original_name, 'original.txt');
    assert.equal(result.metadata.chunk_count, 2);
    for (const [changed, badBytes] of [
        [meta, bytes.subarray(0, -1)],
        [{ ...meta, chunks: [...chunks].reverse() }, bytes],
        [{ ...meta, chunks: [chunks[0], { ...chunks[1], offset_bytes: 2 }] }, bytes],
        [{ ...meta, chunks: [{ ...chunks[0], auth_tag: f.cross.b64(new Uint8Array(16)) }, chunks[1]] }, bytes],
    ]) {
        server.mutate(changed, badBytes);
        await assert.rejects(files.fetchAndDecryptFile(17, 'single', f.auth.v3Algorithm), errorCode('file_integrity_failed'));
    }
});

test('a pre-M4 attachment gets fresh authenticated chunk metadata when forwarded into v3', async () => {
    const f = await fixture();
    const files = f.root.iChatFileTransfer;
    const { fileKey, fileKeyBytes } = await files.generateFileKey();
    const client_file_id = 'historical-attachment';
    const raw = new TextEncoder().encode('old attachment');
    const chunk = await files.encryptFileChunk(raw, fileKey, client_file_id, 0);
    const encrypted = await files.encryptFileMetadata({
        original_name: 'old.txt', mime_type: 'text/plain', plain_size_bytes: raw.length,
    }, fileKey, client_file_id);
    const legacy = {
        fileKeyBytes,
        fileMeta: { file_id: 8, client_file_id, ...encrypted, chunks: [{
            chunk_index: 0, offset_bytes: 0, size_bytes: raw.length,
            nonce: f.cross.b64(chunk.nonce), auth_tag: f.cross.b64(chunk.authTag),
        }] },
    };
    const server = fileApi(f);
    const uploadFetch = f.root.fetch;
    f.root.fetch = async (url, options) => url === '/api/files/8/download/'
        ? { ok: true, arrayBuffer: () => new Blob([chunk.ciphertext]).arrayBuffer() } : uploadFetch(url, options);
    assert.equal(await (await files.downloadAndDecryptFile(8, fileKey, legacy.fileMeta)).text(), 'old attachment');
    const converted = await files.prepareV3Forward(legacy, { id: 61, type: 'single' }, 'file');
    assert.equal(converted.fileMeta.file_id, 17);
    assert.equal(legacy.fileMeta.file_id, 8);
    assert.notEqual(converted.fileMeta.client_file_id, client_file_id);
    const body = await f.single({ fileId: 17, messageType: 'file', replyToMessageId: 8 });
    body.file_keys = await files.wrapMessageFileKeys(converted.fileKeyBytes, 17, 'single', body, converted.fileMeta);
    await server.expose(body, f.bob);
    f.use(f.bob);
    const recovered = await files.fetchAndDecryptFile(17, 'single', f.auth.v3Algorithm);
    assert.equal(await recovered.blob.text(), 'old attachment');
    assert.equal(recovered.metadata.chunk_count, 1);
});
