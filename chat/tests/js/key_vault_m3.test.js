const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');
const { test } = require('node:test');
const v = require('../../../docs/phase4/e2ee-key-vault-vectors.json');

global.window = { crypto: webcrypto };
global.document = { getElementById: () => ({ dataset: { currentUserId: '42' } }) };
require('../../../static/js/authenticated-e2ee');
const C = require('../../../static/js/cross-signing');
const V = require('../../../static/js/key-vault');
require('../../../static/js/key-manager');
const KM = window.iChatKeyManager;
const uid = 42;
const { subtle } = webcrypto;
const ec = { name: 'ECDH', namedCurve: 'P-256' };
const ecdsa = { name: 'ECDSA', namedCurve: 'P-256' };
const { PIN, RECOVERY, VaultError } = V;
const recovery = v.recovery_key[4].encoded;
const pin = v.credential_derivations[PIN].input;
const asText = bytes => Buffer.from(bytes).toString('utf8');
const toHex = bytes => Buffer.from(bytes).toString('hex');

test('production recovery codec, PIN validation and Single-Flight, credential derivation and AAD vectors', async () => {
  for (const vector of v.recovery_key) {
    const raw = Buffer.from(vector.raw_hex, 'hex');
    assert.equal(V.encodeRecovery(raw), vector.encoded);
    assert.deepEqual(Buffer.from(V.decodeRecovery(vector.encoded)), raw);
  }
  assert.deepEqual(V.decodeRecovery(v.recovery_key[0].encoded.replace(/0/g, 'o').replace(/-/g, ' ')), new Uint8Array(32));
  for (const invalid of [v.recovery_key[0].encoded.slice(0, -1) + 'Z', 'U' + '0'.repeat(51), 'ß' + '0'.repeat(50)]) {
    assert.throws(() => V.decodeRecovery(invalid), { code: 'invalid_recovery_key' });
  }
  for (const invalid of ['12345678', '00000000', '12121212']) assert.throws(() => V.validatePin(invalid), { code: 'weak_pin' });
  for (const invalid of ['1234567', '12345678\n', '１２３４５６７８', 12345678]) {
    assert.throws(() => V.validatePin(invalid), { code: 'invalid_pin_format' });
  }
  for (const [type, vector] of Object.entries(v.credential_derivations)) {
    const salt = C.from64(vector.salt_b64);
    const deriving = V.deriveCredential(type, vector.input, salt);
    if (type === PIN) await assert.rejects(V.deriveCredential(type, vector.input, salt), { code: 'pin_operation_in_progress' });
    const keys = await deriving;
    assert.equal(C.b64(keys.auth), vector.auth_verifier_b64);
    assert.equal(C.b64(keys.vmk), vector.vmk_wrap_key_b64);
    assert.equal(C.b64(keys.rootWrap), vector.root_wrap_key_b64);
    assert.equal(V.slotAAD(uid, type, 3), vector.vmk_wrap_aad_utf8);
    assert.equal(V.slotAAD(uid, type, 3, true), vector.root_wrap_aad_utf8);
    keys.clear();
    assert(keys.auth.every(byte => byte === 0) && keys.vmk.every(byte => byte === 0) && keys.rootWrap.every(byte => byte === 0));
  }
  assert.equal(V.rootAAD(uid, 2, 3), v.root_aad_utf8);
  assert.equal(V.vaultAAD(uid, 7, 11), v.vault_aad_utf8);
});

test('production SAS exchange, all HKDF outputs, display, dual MAC and AES-GCM delivery match the vectors', async () => {
  const s = v.sas;
  const [, sid, user, id, enc, sign, pkNew] = s.start_payload;
  const start = V.startPayload(sid, String(user), {
    device_id: id, device_enc_public_spki: enc, device_sign_public_spki: sign
  }, pkNew);
  assert.equal(asText(C.canonical(start)), s.start_payload_utf8);
  assert.equal(await V.commitment(s.pk_old_b64, start), s.commitment_b64);
  const transcript = V.transcript(start, s.transcript[3], s.pk_old_b64);
  assert.equal(asText(transcript), s.transcript_utf8);
  assert.equal(C.b64(await C.digest(transcript)), s.salt_b64);
  const point = Buffer.from(pkNew, 'base64');
  const privateKey = await subtle.importKey('jwk', {
    kty: 'EC', crv: 'P-256', x: point.subarray(1, 33).toString('base64url'),
    y: point.subarray(33).toString('base64url'), d: Buffer.from(s.private_scalar_new_b64, 'base64').toString('base64url')
  }, ec, false, ['deriveBits']);
  const secret = await V.sasSharedSecret(privateKey, s.pk_old_b64);
  assert.equal(C.b64(secret), s.shared_secret_b64);
  const material = await V.sasMaterial(secret, transcript);
  assert.deepEqual(V.EMOJI, v.sas_emoji_table);
  assert.equal(material.digitCode, s.digits);
  assert.deepEqual(material.indices, s.emoji_indices);
  assert.deepEqual(material.symbols, s.emoji);
  for (const [key, expected] of Object.entries({
    digits: 'digits_bytes_b64', emoji: 'emoji_bytes_b64', newMac: 'mac_key_new_b64',
    oldMac: 'mac_key_old_b64', wrap: 'pair_wrap_key_b64'
  })) assert.equal(C.b64(material[key]), s[expected]);
  for (const [key, expected] of [['newMac', s.mac_new_b64], ['oldMac', s.mac_old_b64]]) {
    assert.equal(await V.hmac(material[key], transcript), expected);
    assert(await V.verifyMac(material[key], transcript, expected));
    assert(!await V.verifyMac(material[key], C.utf8('changed'), expected));
  }
  assert.equal(asText(material.aad), s.delivery_aad_utf8);
  const vmk = C.from64(s.delivery_plaintext.vmk_b64);
  const delivery = await V.sasDelivery(material, vmk, s.delivery_plaintext.vmk_epoch, C.from64(s.delivery_nonce_b64));
  assert.equal(delivery.ciphertext, s.delivery_ciphertext_and_tag_b64);
  assert.deepEqual(await V.openDelivery(material, { ...delivery, vmk_epoch: s.delivery_plaintext.vmk_epoch }), vmk);
  await assert.rejects(V.openDelivery(material, { ...delivery, vmk_epoch: 8 }));
  material.clear();
  assert(material.wrap.every(byte => byte === 0));
});

async function keyPair(algorithm = ecdsa, extractable = true) {
  const usages = algorithm === ec ? ['deriveBits'] : ['sign', 'verify'];
  const pair = await subtle.generateKey(algorithm, extractable, usages);
  return {
    ...pair,
    public_spki: C.b64(await subtle.exportKey('spki', pair.publicKey)),
    private_key: extractable ? await subtle.exportKey('jwk', pair.privateKey) : undefined
  };
}

test('root and Vault use independent keys and authenticate account and generation fields', async () => {
  const msk = await keyPair();
  const vmk = webcrypto.getRandomValues(new Uint8Array(32));
  const rootKey = webcrypto.getRandomValues(new Uint8Array(32));
  const vault = { master: { public_spki: msk.public_spki }, ssk: {}, usk: {},
    backup_keys: {}, legacy_identity_keys: {}, trusted_peers: {} };
  const ops = await V.sealVault(uid, vmk, vault, 7, 11);
  const root = await V.sealRoot(uid, rootKey, msk.private_key, 2, 3);
  assert.deepEqual(await V.openVault(uid, vmk, ops), vault);
  assert.deepEqual(await V.openRoot(uid, rootKey, root), msk.private_key);
  await assert.rejects(V.openRoot(uid, vmk, root));
  await assert.rejects(V.openVault(uid, rootKey, ops));
  await assert.rejects(V.openRoot(uid + 1, rootKey, root));
  await assert.rejects(V.openRoot(uid, rootKey, { ...root, root_version: 1 }));
  await assert.rejects(V.openRoot(uid, rootKey, { ...root, root_wrap_version: 2 }));
  await assert.rejects(V.openVault(uid, vmk, { ...ops, vault_version: 10 }));
  await assert.rejects(V.openVault(uid, vmk, { ...ops, vmk_epoch: 6 }));
  await assert.rejects(V.sealVault(uid, vmk, { ...vault, msk: msk.private_key }, 7, 11));
});

test('P1363 fixture, all cross-signing and PoP origins, dual proof payload coverage', async () => {
  const s = v.p1363;
  const device = { device_id: s.payload[2], device_enc_public_spki: 'enc', device_sign_public_spki: 'sign' };
  const origins = [
    [C.payload.subordinate('ssk', '42', 'FP', '3', 'SPKI'), ['ichat-cs-ssk-v1', 42, 'FP', 3, 'SPKI']],
    [C.payload.subordinate('usk', '42', 'FP', '3', 'SPKI'), ['ichat-cs-usk-v1', 42, 'FP', 3, 'SPKI']],
    [C.payload.device('42', '3', device), ['ichat-cs-device-v1', 42, 3, device.device_id, 'enc', 'sign']],
    [C.payload.backup('42', '3', '5', 'SPKI'), ['ichat-cs-backup-v1', 42, 3, 5, 'SPKI']],
    [C.payload.trust('42', '3', '53', 'FP'), ['ichat-cs-trust-v1', 42, 3, 53, 'FP']],
    [C.payload.ack('42', device.device_id, '7', '11'), ['ichat-vmk-ack-v1', 42, device.device_id, 7, 11]],
    [await C.payload.register('42', device, 'token'), ['ichat-register-device-v1', 42, device.device_id, 'enc', 'sign',
      '3c469e9d6c5875d37a43f353d4f88e61fcf812c66eee3457465a40b0da4153e0']]
  ];
  const attach = C.payload.attach('42', device.device_id, s.payload[3]);
  assert.equal(asText(C.canonical(attach)), s.payload_utf8);
  assert(await C.verify(s.public_spki_b64, attach, s.signature_b64));
  assert(!await C.verify(s.public_spki_b64, attach, s.signature_b64.replace(/=+$/, '')));
  const pair = await keyPair();
  for (const [actual, expected] of origins) {
    assert.deepEqual(actual, expected);
    const signature = await C.sign(pair.privateKey, actual);
    assert.equal(C.from64(signature).length, 64);
    assert(await C.verify(pair.public_spki, expected, signature));
    assert(!await C.verify(pair.public_spki, [...expected, 1], signature));
  }
  const wrapped = { recovery_key: { slot_version: 4 }, root_envelope: 'root', vault: 'vault' };
  const auth = v.credential_derivations[RECOVERY].auth_verifier_b64;
  const signed = await C.payload.slot(uid, 2, PIN, 'disable', 7, 8, auth, wrapped, 'challenge');
  assert.deepEqual(signed, ['ichat-slot-update-v1', uid, 2, PIN, 'disable', 7, 8,
    await C.hexDigest(C.from64(auth)), await C.hexDigest(C.canonical(wrapped)), 'challenge']);
  const changed = await C.payload.slot(uid, 2, PIN, 'disable', 7, 8, auth, { ...wrapped, vault: 'changed' }, 'challenge');
  assert(!await C.verify(pair.public_spki, changed, await C.sign(pair.privateKey, signed)));
  assert.equal(asText(C.canonical(C.payload.deviceWrap('42', '7', 'fixture-old', 'fixture-new'))), v.device_vmk_wrap_info_utf8);
});

function storeFixture() {
  const slots = new Map();
  return {
    slots,
    readSlots: async (uid, names) => Object.fromEntries(names.map(name => [name, slots.get(name)])),
    writeSlots: async (uid, entries, remove = []) => {
      remove.forEach(name => slots.delete(name));
      Object.entries(entries).forEach(([name, value]) => slots.set(name, structuredClone(value)));
    },
    installSlot: async (uid, name, value) => {
      if (!slots.has(name)) slots.set(name, value);
      return slots.get(name);
    },
    migrateCompatibility: async (uid, keys) => ({ active: keys.find(key => key.is_active), roaming: {} }),
    generateCompatibility: KM.generateCompatibility,
    compatibilityMatches: KM.compatibilityMatches,
    installCompatibility: async (uid, active, roaming) => { slots.set('roaming', { active, roaming }); },
    clearAccountKeys: async (uid, mode) => {
      if (mode === 'public') slots.clear();
      if (mode === 'normal') slots.delete('vmk_sealed');
    }
  };
}

const publicDevice = data => Object.fromEntries([
  'device_id', 'device_enc_public_spki', 'device_sign_public_spki', 'vmk_storage_mode'
].map(field => [field, data[field]]));

// Simulate the HTTP transaction boundary. Each client has its own Django
// session token, while devices, slots and pair deliveries are account-wide.
function serviceFixture(initialKeys = []) {
  let installed;
  let keys = initialKeys;
  const devices = new Map();
  const wraps = new Map();
  const pairing = new Map();
  const calls = [];
  const sessions = new Map();
  let gate;
  let sequence = 0;
  const session = name => {
    if (!sessions.has(name)) sessions.set(name, {});
    return sessions.get(name);
  };
  function response(registered, locked = false) {
    return { device: registered, current_vmk_epoch: installed.vault.vmk_epoch,
      vault_version: installed.vault.vault_version, requires_vmk_unlock: locked };
  }
  async function certificate(device, signing) {
    return {
      ssk_version: signing.ssk_version || 1, ssk_signature: signing.ssk_signature,
      ssk_public_spki: installed.ssk.public_spki, master_signature: installed.ssk.master_signature,
      master_key_version: installed.msk.key_version, master_public_spki: installed.msk.public_spki,
      master_fingerprint: installed.msk.fingerprint
    };
  }
  async function register(device, data) {
    assert(await C.verify(installed.ssk.public_spki, C.payload.device(uid, data.ssk_version || 1, device), data.ssk_signature));
    devices.set(device.device_id, { ...device, requires_fresh_unlock: false, is_revoked: false, certificates: [await certificate(device, data)] });
    return devices.get(device.device_id);
  }
  function authorize(s, data, device) {
    assert(s.token && s.token.value === data.unlock_token);
    assert.deepEqual(s.token.device, [device.device_id, device.device_enc_public_spki, device.device_sign_public_spki]);
    if (s.token.pair) {
      assert.equal(s.token.pair.status, 'complete');
      s.token.pair.status = 'consumed';
      s.token.pair.delivery = null;
    }
    s.token = null;
  }
  async function transport(name, path, data) {
    calls.push({ name, path, data });
    if (gate) {
      const directive = await gate(name, path, data);
      if (directive) return directive;
    }
    const s = session(name);
    if (path === 'fingerprints/') return { user_id: uid, keys };
    if (path === 'vault/status/') {
      if (!installed) return { account_mode: 'legacy_v2', slots: {} };
      return { account_mode: 'v3_enrolled_compat', enabled_slots: Object.keys(installed.slots),
        slots: installed.slots, pin_slot_version: installed.pinVersion };
    }
    if (path === 'vault/init/') {
      assert(!installed);
      installed = structuredClone(data);
      installed.pinVersion = data.slots[PIN]?.slot_version || 0;
      const existing = keys.find(key => key.is_active);
      if (!existing || existing.identity_public_key !== data.compat_key.identity_public_key) {
        const version = Math.max(0, ...keys.map(key => key.key_version)) + 1;
        keys = [
          ...keys.map(key => ({ ...key, is_active: false })),
          { ...data.compat_key, user_id: uid, key_version: version, is_active: true }
        ];
      }
      const device = await register(publicDevice(data.device), data.device);
      s.device = device.device_id;
      return response(device);
    }
    if (path === 'vault/challenge/') {
      s.nonce = 'challenge-' + ++sequence;
      return { challenge_nonce: s.nonce };
    }
    const fields = () => [data.pending_device_id, data.pending_device_enc_spki, data.pending_device_sign_spki];
    const issue = (device, pair = null) => {
      s.token = { device, value: 'token-' + ++sequence, pair };
      return s.token.value;
    };
    if (path === 'vault/unlock/') {
      const slot = installed.slots[data.slot_type];
      assert.equal(data.auth_verifier, slot.auth_verifier);
      return {
        wrapped_vmk: slot.wrapped_vmk, vault: installed.vault,
        ...(data.include_root ? {
          wrapped_root_wrap_key: slot.wrapped_root_wrap_key, root_envelope: installed.root_envelope
        } : {}),
        ...(data.pending_device_id ? { unlock_token: issue(fields()) } : {})
      };
    }
    if (path === 'devices/' && data) {
      const device = publicDevice(data);
      assert(await C.verify(device.device_sign_public_spki, await C.payload.register(uid, device, data.unlock_token), data.device_signature));
      authorize(s, data, device);
      const registered = await register(device, data);
      s.device = device.device_id;
      s.locked = false;
      return { device: registered };
    }
    const devicePath = /^devices\/([^/]+)\/(attach-session|confirm-unlock)\/$/.exec(path);
    if (devicePath) {
      const [, id, action] = devicePath;
      const device = devices.get(id);
      if (!device) throw new VaultError('device_not_found', 404);
      if (action === 'attach-session') {
        assert.equal(s.nonce, data.challenge_nonce);
        assert(await C.verify(device.device_sign_public_spki, C.payload.attach(uid, id, s.nonce), data.device_signature));
        s.device = id;
        s.locked = device.vmk_storage_mode === 'memory_only' || device.requires_fresh_unlock || !!data.require_vmk_unlock;
      } else {
        assert.equal(s.device, id);
        assert(s.locked);
        authorize(s, data, device);
        s.locked = false;
        device.requires_fresh_unlock = false;
      }
      return response(device, s.locked);
    }
    if (path === 'pairing/online/') {
      return { offers: [...pairing].filter(([, p]) => p.status === 'started' && p.exchange.online)
        .map(([id]) => id), vault_version: installed.vault.vault_version };
    }
    if (path === 'pairing/start/') {
      const id = 'pair-' + ++sequence;
      const [device_id, device_enc_public_spki, device_sign_public_spki] = fields();
      const start = V.startPayload(id, uid, { device_id, device_enc_public_spki, device_sign_public_spki }, data.pk_new_b64);
      pairing.set(id, { device: fields(), status: 'started', exchange: { start_payload: start, pk_new_b64: data.pk_new_b64, binding_v1: data.binding_v1, online: !!data.online } });
      return { session_id: id, start_payload: start };
    }
    const pairPath = /^pairing\/([^/]+)\/([^/]+)\/$/.exec(path);
    if (pairPath) {
      const [, sid, action] = pairPath;
      const pair = pairing.get(sid);
      if (!pair) throw new VaultError('pairing_not_found', 404);
      if (action === 'status') return { session_id: sid, status: pair.status,
        exchange: structuredClone(pair.exchange), approver_device_id: pair.approver };
      if (pair.status === 'consumed') throw new VaultError('already_consumed', 409);
      if (action === 'cancel') {
        pair.status = 'cancelled';
        pair.delivery = null;
      }
      if (['expired', 'cancelled'].includes(pair.status) && action !== 'cancel') {
        throw new VaultError('pairing_' + pair.status, 410);
      }
      if (action === 'accept') {
        pair.approver = s.device;
        pair.exchange.commitment = data.commitment;
        pair.status = 'accepted';
      }
      if (action === 'key') {
        assert.equal(await V.commitment(data.pk_old_b64, pair.exchange.start_payload), pair.exchange.commitment);
        pair.exchange.pk_old_b64 = data.pk_old_b64;
        pair.status = 'keyed';
      }
      if (action === 'mac') {
        const side = s.device === pair.approver ? 'old' : 'new';
        const peer = side === 'old' ? 'new' : 'old';
        if (data.mac) pair.exchange['mac_' + side] = data.mac;
        if (data.verified_peer_mac) {
          assert.equal(data.verified_peer_mac, pair.exchange['mac_' + peer]);
          pair.exchange['verified_' + side] = true;
        }
        if (pair.exchange.mac_old && pair.exchange.mac_new) pair.status = 'mac';
      }
      if (action === 'complete') {
        assert(pair.exchange.verified_new && pair.exchange.verified_old);
        pair.status = 'complete';
        pair.delivery = structuredClone(data);
      }
      if (action === 'secret') {
        assert.equal(pair.status, 'complete');
        return { ...pair.delivery, vmk_epoch: installed.vault.vmk_epoch, unlock_token: issue(pair.device, pair) };
      }
      return { session_id: sid, status: pair.status };
    }
    assert(s.device && !s.locked, path);
    if (path.startsWith('vault/?') || path === 'vault/') {
      const continuous = path === 'vault/' || path.endsWith('=' + (installed.vault.vmk_epoch - 1));
      return { vault: installed.vault, ...(continuous ? { vmk_wrap: wraps.get(s.device) } : {}) };
    }
    if (path === 'vault/ack-vmk-epoch/') {
      assert.equal(data.vmk_epoch, installed.vault.vmk_epoch);
      assert.equal(data.vault_version, installed.vault.vault_version);
      assert(await C.verify(devices.get(s.device).device_sign_public_spki,
        C.payload.ack(uid, s.device, data.vmk_epoch, data.vault_version), data.device_signature));
      if (!wraps.delete(s.device)) throw new VaultError('vmk_wrap_not_found', 404);
      return { acknowledged: true };
    }
    if (path === 'devices/') return { devices: [...devices.values()] };
    if (path.startsWith('devices/lookup/')) return { users: [{ user_id: uid, devices: [...devices.values()] }] };
    if (path === 'vault/rotate-compat-key/') {
      assert.equal(data.expected_vault_version, installed.vault.vault_version);
      const key = { ...data.compat_key, user_id: uid, key_version: keys.length + 1, is_active: true };
      keys = [...keys.map(old => ({ ...old, is_active: false })), key];
      installed.vault = data.vault;
      return { key, vault_version: installed.vault.vault_version };
    }
    if (path === 'vault/slots/') {
      const { wrapped_payload: wrapped, proof } = data;
      assert.equal(data.expected_vault_version, installed.vault.vault_version);
      assert.equal(proof.auth_verifier, installed.slots[proof.auth_slot_type].auth_verifier);
      const disable = data.action === 'disable';
      const verifier = disable ? wrapped.recovery_key.auth_verifier : wrapped.auth_verifier;
      assert.equal(s.nonce, proof.challenge_nonce);
      assert(await C.verify(installed.msk.public_spki, await C.payload.slot(uid, installed.msk.key_version, data.slot_type,
        data.action, data.current_slot_version, data.new_slot_version, verifier, wrapped, s.nonce), proof.msk_signature));
      if (disable) {
        assert.equal(wrapped.recovery_key.slot_version, installed.slots[RECOVERY].slot_version + 1);
        assert.equal(wrapped.root_envelope.root_wrap_version, installed.root_envelope.root_wrap_version + 1);
        assert.equal(wrapped.backup_key.backup_epoch, installed.backup_key.backup_epoch + 1);
        assert(await C.verify(installed.ssk.public_spki, C.payload.backup(uid, 1,
          wrapped.backup_key.backup_epoch, wrapped.backup_key.public_spki), wrapped.backup_key.ssk_signature));
        const sender = devices.get(s.device);
        const eligible = [...devices.values()].filter(device =>
          !device.is_revoked && !device.requires_fresh_unlock && device.vmk_storage_mode === 'persistent');
        assert.deepEqual(Object.keys(wrapped.vmk_wraps).sort(), eligible.map(device => device.device_id).sort());
        for (const device of eligible) wraps.set(device.device_id, {
          wrapped_vmk: wrapped.vmk_wraps[device.device_id], vmk_epoch: wrapped.vault.vmk_epoch,
          previous_vmk_epoch: installed.vault.vmk_epoch, expires_at: new Date(Date.now() + 60000).toISOString(),
          sender_device: sender, sender_certificate: sender.certificates[0]
        });
        delete installed.slots[PIN];
        Object.assign(installed, { vault: wrapped.vault, root_envelope: wrapped.root_envelope, backup_key: wrapped.backup_key });
        installed.slots[RECOVERY] = wrapped.recovery_key;
      } else {
        assert.equal(wrapped.slot_version, data.new_slot_version);
        installed.slots[data.slot_type] = wrapped;
      }
      installed.pinVersion = data.new_slot_version;
      return { vmk_epoch: installed.vault.vmk_epoch, vault_version: installed.vault.vault_version };
    }
    throw new Error('Unexpected request ' + path);
  }
  return {
    calls, devices, wraps, pairing, session, get installed() { return installed; },
    intercept: hook => { gate = hook; },
    client: (name, store = storeFixture()) => new V.Client(uid, store, transport.bind(null, name))
  };
}

async function readyServer(pinValue = null) {
  const server = serviceFixture();
  const old = server.client('old');
  assert.equal(await old.connect(), 'legacy_v2');
  assert.equal(await old.initialize(recovery, pinValue), 'unlocked');
  return { old, server };
}

test('M4 verified peer roots survive a Vault refresh and move to history only after a newer pin', async () => {
  const { old, server } = await readyServer();
  const other = server.client('other');
  assert.equal(await other.connect(), 'unbound');
  assert.equal(await other.unlock(RECOVERY, recovery), 'unlocked');
  const roots = [];
  for (let version = 1; version <= 2; version += 1) {
    const { public_spki } = await keyPair();
    roots.push({ key_version: version, public_spki, fingerprint: await C.fingerprint(public_spki), is_active: true });
  }
  let pushRefresh;
  server.intercept((name, path, data) => {
    if (path === 'vault/' && data) {
      assert.equal(name, 'old');
      assert.equal(data.expected_vault_version, server.installed.vault.vault_version);
      assert.equal(data.vault.vmk_epoch, server.installed.vault.vmk_epoch);
      assert.equal(data.vault.vault_version, data.expected_vault_version + 1);
      server.installed.vault = structuredClone(data.vault);
      pushRefresh = old.refresh();
      return { vault_version: data.vault.vault_version };
    }
  });
  for (const root of roots) {
    await old.pinMessageMaster(43, root);
    await pushRefresh;
    await other.refresh();
    assert.equal(other.messageTrust(43).current_master.fingerprint, root.fingerprint);
  }
  assert.equal(other.messageTrust(43).historical_masters['1'].fingerprint, roots[0].fingerprint);
  assert.equal(other.messageTrust(44), undefined);
  await assert.rejects(old.pinMessageMaster(43, roots[0]), { code: 'sender_auth_failed' });
});

async function beginSas(old, pending) {
  const sid = await pending.startPairing();
  assert.equal(await pending.sasDisplay(), null);
  await old.acceptPairing(sid);
  assert.deepEqual(await pending.sasDisplay(), await old.sasDisplay());
  await pending.confirmSas();
  await old.confirmSas();
  assert.equal(await pending.advancePairing(), 'waiting_for_peer');
  assert.equal(await old.advancePairing(), 'delivered');
  return sid;
}

test('credential unlock never requests root, verifies PoP and provisions independent non-extractable keys', async () => {
  const { server } = await readyServer();
  const client = server.client('new');
  assert.equal(await client.connect(), 'unbound');
  assert.equal(await client.unlock(RECOVERY, recovery), 'unlocked');
  const slots = client.store.slots;
  assert.equal(slots.get('local_kek').extractable, false);
  assert.equal(slots.get('device_enc').extractable, false);
  assert.equal(slots.get('device_sign').extractable, false);
  assert.equal(slots.get('device_enc').algorithm.name, 'ECDH');
  assert.equal(slots.get('device_sign').algorithm.name, 'ECDSA');
  assert.notEqual(slots.get('device').device_enc_public_spki, slots.get('device').device_sign_public_spki);
  assert.equal(slots.get('vmk_sealed').method, 'web');
  assert(!slots.has('pending_registration'));
  const request = server.calls.find(call => call.name === 'new' && call.path === 'vault/unlock/').data;
  assert.deepEqual(Object.keys(request).sort(), ['slot_type', 'auth_verifier', 'include_root',
    'pending_device_id', 'pending_device_enc_spki', 'pending_device_sign_spki'].sort());
  assert.equal(request.include_root, false);
  const trust = await client.signPeerTrust(9, 'A'.repeat(64));
  assert(await C.verify(server.installed.usk.public_spki, C.payload.trust(uid, 1, 9, 'A'.repeat(64)), trust.signature));
});

test('binding requires the provider code before delivery, including leading zeros', async () => {
  for (const code of ['002314', '002315']) {
    const { server, old } = await readyServer();
    const fresh = server.client('fresh');
    await fresh.connect();
    const sid = await fresh.startPairing(false, true);
    await old.acceptPairing(sid, false, true);
    await old.sasDisplay();
    await fresh.sasDisplay();
    await old.confirmSas('002314');
    await assert.rejects(fresh.confirmSas(), { code: 'sas_comparison_required' });
    await fresh.confirmSas(code);
    assert.equal(await fresh.advancePairing(), 'waiting_for_peer');
    if (code === '002314') {
      assert.equal(await old.advancePairing(), 'delivered');
      assert.equal(await fresh.advancePairing(), 'unlocked');
    } else {
      await assert.rejects(old.advancePairing(), { code: 'pair_wrong' });
      await old.cancelPairing();
      assert.notEqual(fresh.state, 'unlocked');
    }
  }
});

test('only an accepted, stalled online exchange restarts, and a new provider can finish', async t => {
  const { server, old } = await readyServer();
  const fresh = server.client('fresh');
  await fresh.connect();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const sid = await fresh.startPairing(true);
  assert.equal(await fresh.progressOnline(), 'waiting_for_peer');
  now += 15000;
  assert.equal(await fresh.progressOnline(), 'waiting_for_peer');
  await old.acceptPairing(sid, true);
  assert.equal(await fresh.progressOnline(), 'waiting_for_peer');
  now += 7999;
  assert.equal(await fresh.progressOnline(), 'waiting_for_peer');
  now += 1;
  await assert.rejects(fresh.progressOnline(), { code: 'online_provider_stalled' });
  await fresh.cancelPairing();
  assert.equal(server.pairing.get(sid).status, 'cancelled');
  const next = await fresh.startPairing(true);
  await old.cancelPairing();
  await old.acceptPairing(next, true);
  for (let i = 0; i < 6; i++) {
    if (old.onlinePairing) await old.progressOnline();
    if (fresh.onlinePairing) await fresh.progressOnline();
  }
  assert.equal(fresh.state, 'unlocked');
});

test('online enrollment discovers only automatic offers and cannot silently approve manual pairing', async () => {
  const { server, old } = await readyServer();
  const fresh = server.client('fresh');
  await fresh.connect();
  const manual = await fresh.startPairing();
  assert.deepEqual((await old.onlineOffers()).offers, []);
  await assert.rejects(old.acceptPairing(manual, true), { code: 'pairing_state_conflict' });
  await assert.rejects(fresh.progressOnline(), { code: 'pairing_state_conflict' });
  await fresh.cancelPairing();
  const sid = await fresh.startPairing(true);
  assert.deepEqual((await old.onlineOffers()).offers, [sid]);
  await assert.rejects(old.acceptPairing(sid), { code: 'pairing_state_conflict' });
  await old.acceptPairing(sid, true);
  for (let i = 0; i < 6; i++) {
    if (old.onlinePairing) await old.progressOnline();
    if (fresh.onlinePairing) await fresh.progressOnline();
  }
  assert.equal(fresh.state, 'unlocked');
  assert.equal(server.pairing.get(sid).status, 'consumed');
  assert.deepEqual(fresh.compatSyncStatus(), old.compatSyncStatus());
  assert.equal(fresh.onlinePairing, false);
  assert.equal(old.onlinePairing, false);
  await fresh.rotateCompatKey();
  await old.refresh();
  assert.deepEqual(fresh.compatSyncStatus(), old.compatSyncStatus());
  const recovered = server.client('recovered');
  await recovered.connect();
  assert.equal(await recovered.unlock(RECOVERY, recovery), 'unlocked');
});

test('full six-step SAS registers and re-unlocks a locked device while delivering only VMK and epoch', async () => {
  const { server, old } = await readyServer();
  const pending = server.client('new');
  assert.equal(await pending.connect(), 'unbound');
  const sid = await beginSas(old, pending);
  assert.equal(await pending.advancePairing(), 'unlocked');
  assert.equal(server.pairing.get(sid).status, 'consumed');
  assert.equal(server.pairing.get(sid).delivery, null);
  const device = pending.store.slots.get('device');
  await pending.logout('normal');
  server.devices.get(device.device_id).requires_fresh_unlock = true;
  const locked = server.client('new', pending.store);
  assert.equal(await locked.connect(), 'attached_locked');
  assert.equal(await beginSas(old, locked).then(() => locked.advancePairing()), 'unlocked');
  assert.equal(locked.store.slots.get('device').device_id, device.device_id);
  assert.equal(server.calls.filter(call => call.path === 'devices/' && call.data).length, 1);
  assert.equal(server.calls.filter(call => call.path.endsWith('/confirm-unlock/')).length, 1);
});

test('branch A catches up one epoch using an anchored sender chain and single-use ACK', async () => {
  const { server, old } = await readyServer(pin);
  const pending = server.client('new');
  let lost = true;
  const original = pending.request;
  pending.request = async (path, data) => {
    const result = await original(path, data);
    if (path === 'devices/' && data && lost) {
      lost = false;
      throw new Error('connection lost after commit');
    }
    return result;
  };
  await pending.connect();
  await assert.rejects(pending.unlock(RECOVERY, recovery), /connection lost/);
  const device = pending.store.slots.get('pending_device');
  const originalSeal = pending.store.slots.get('pending_registration').sealed;
  const firstRoot = server.installed.root_envelope.ciphertext;
  await old.disablePin(recovery);
  assert.notEqual(server.installed.root_envelope.ciphertext, firstRoot);
  assert.equal(server.installed.slots[RECOVERY].slot_version, 2);
  assert(!server.installed.slots[PIN]);
  assert(server.wraps.has(device.device_id));
  assert.equal(await server.client('new', pending.store).connect(), 'unlocked');
  assert(!server.wraps.has(device.device_id));
  const newSeal = pending.store.slots.get('vmk_sealed');
  assert.equal(newSeal.epoch, 2);
  assert.notEqual(newSeal.ciphertext, originalSeal.ciphertext);
  assert(!pending.store.slots.has('pending_device'));
  assert.equal(pending.store.slots.get('device').device_id, device.device_id);
  assert.equal(server.calls.filter(call => call.name === 'new' && call.path === 'vault/ack-vmk-epoch/').length, 1);
});

test('background refresh can resume after the wrap ACK or the follow-up key history request fails', async () => {
  const { server, old } = await readyServer(pin);
  const receiver = server.client('new');
  await receiver.connect();
  await receiver.unlock(RECOVERY, recovery);
  const device = receiver.store.slots.get('device');
  const scope = { user_id: uid, device_id: device.device_id, session_digest: 'a'.repeat(64) };
  receiver.bindSessionScope(scope);
  const before = receiver.captureRefreshScope();
  const oldTrust = receiver.messageTrust(uid);
  await old.disablePin(recovery);
  assert(server.wraps.has(device.device_id));

  let unavailablePath = 'vault/ack-vmk-epoch/';
  const request = receiver.request;
  receiver.request = async (path, data) => {
    if (path === unavailablePath) throw new VaultError('vault_request_failed', 503);
    return { ...(await request(path, data)), session_scope: scope };
  };
  await assert.rejects(receiver.refresh(before), { status: 503 });
  assert.equal(receiver.state, 'unlocked');
  assert.deepEqual(receiver.messageTrust(uid), oldTrust);
  assert.equal(receiver.store.slots.get('vmk_sealed').needsAck, true);
  unavailablePath = 'fingerprints/';
  await assert.rejects(receiver.refresh(before), { status: 503 });
  assert.equal(receiver.state, 'unlocked');
  assert(!server.wraps.has(device.device_id));
  assert.equal(receiver.store.slots.get('vmk_sealed').needsAck, undefined);
  assert.deepEqual(receiver.captureRefreshScope(), before);

  unavailablePath = undefined;
  assert.equal(await receiver.refresh(before), true);
  assert.equal(receiver.captureRefreshScope().epoch, before.epoch + 1);
});

test('branch A with a missing wrap falls back to attached_locked and confirms with a credential', async () => {
  const { server, old } = await readyServer(pin);
  const pending = server.client('new');
  await pending.connect();
  await pending.unlock(RECOVERY, recovery);
  await old.disablePin(recovery);
  server.wraps.clear();
  const restarted = server.client('new', pending.store);
  assert.equal(await restarted.connect(), 'attached_locked');
  assert(server.calls.some(call => call.name === 'new' && call.data?.require_vmk_unlock === true));
  assert(!pending.store.slots.has('vmk_sealed'));
  assert.equal(await restarted.unlock(RECOVERY, recovery), 'unlocked');
});

test('invalid sender chain cannot open a device VMK wrap', async () => {
  const { server, old } = await readyServer(pin);
  const pending = server.client('new');
  await pending.connect();
  await pending.unlock(RECOVERY, recovery);
  await old.disablePin(recovery);
  const device = pending.store.slots.get('device');
  const wrap = server.wraps.get(device.device_id);
  wrap.sender_certificate = { ...wrap.sender_certificate, master_signature: C.b64(new Uint8Array(64)) };
  assert.equal(await server.client('new', pending.store).connect(), 'attached_locked');
  assert(server.wraps.has(device.device_id));
});

test('branch B retries live persistent delivery, or preserves the device when attach later finds a commit', async () => {
  for (const committed of [false, true]) {
    const { server, old } = await readyServer();
    const pending = server.client('new');
    await pending.connect();
    await beginSas(old, pending);
    const request = pending.request;
    pending.request = async (path, data) => {
      if (path !== 'devices/' || !data) return request(path, data);
      if (committed) await request(path, data);
      throw new Error('lost registration response');
    };
    await assert.rejects(pending.advancePairing(), /lost registration response/);
    const id = pending.store.slots.get('pending_device').device_id;
    if (committed) {
      let first = true;
      server.intercept((name, path) => {
        if (first && name === 'new' && path.endsWith('/attach-session/')) {
          first = false;
          throw new VaultError('device_not_found', 404);
        }
      });
    }
    assert.equal(await server.client('new', pending.store).connect(), 'unlocked');
    assert.equal(pending.store.slots.get('device').device_id, id);
    assert(!pending.store.slots.has('pending_registration'));
    assert(server.calls.filter(call => call.name === 'new' && call.path.endsWith('/secret/')).length >= 2);
  }
});

test('branch B retains a persistent device on secret failure until status proves terminal', async () => {
  const { server, old } = await readyServer();
  const pending = server.client('new');
  await pending.connect();
  const sid = await beginSas(old, pending);
  const request = pending.request;
  pending.request = (path, data) => {
    if (path === 'devices/' && data) throw new Error('request never sent');
    return request(path, data);
  };
  await assert.rejects(pending.advancePairing(), /request never sent/);
  for (const status of [404, 410, 409]) {
    server.intercept((name, path) => {
      if (path.endsWith('/secret/')) throw new VaultError('injected_secret_failure', status);
    });
    assert.equal(await server.client('new', pending.store).connect(), 'registration_pending');
    assert(pending.store.slots.has('pending_device_sign'));
    assert(pending.store.slots.has('pending_device_enc'));
  }
  server.pairing.get(sid).status = 'expired';
  assert.equal(await server.client('new', pending.store).connect(), 'unbound');
  assert(!pending.store.slots.has('pending_registration'));
  assert(!pending.store.slots.has('pending_device_sign'));
});

test('Electron memory-only cancellation interlocks with a concurrent registration commit', async () => {
  for (const outcome of ['cancelled', 'consumed', 'attached']) {
    const { server, old } = await readyServer();
    window.iChatDesktop = { secureStorage: { isAvailable: async () => false } };
    try {
      const pending = server.client('new');
      await pending.connect();
      const sid = await beginSas(old, pending);
      const request = pending.request;
      pending.request = async (path, data) => {
        if (path !== 'devices/' || !data) return request(path, data);
        if (outcome !== 'cancelled') await request(path, data);
        throw new Error('interrupted registration');
      };
      await assert.rejects(pending.advancePairing(), /interrupted registration/);
      assert.equal(pending.store.slots.get('pending_device').vmk_storage_mode, 'memory_only');
      assert.equal(pending.store.slots.get('pending_registration').sealed, null);
      assert(!pending.store.slots.has('local_kek'));
      if (outcome === 'consumed') {
        let first = true;
        server.intercept((name, path) => {
          if (first && name === 'new' && path.endsWith('/attach-session/')) {
            first = false;
            throw new VaultError('device_not_found', 404);
          }
        });
      }
      const restarted = server.client('new', pending.store);
      assert.equal(await restarted.connect(), outcome === 'cancelled' ? 'unbound' : 'attached_locked');
      assert(!pending.store.slots.has('vmk_sealed'));
      assert.equal(server.calls.some(call => call.path.endsWith('/cancel/')), outcome !== 'attached');
      if (outcome === 'cancelled') {
        assert.equal(server.pairing.get(sid).status, 'cancelled');
        assert(!pending.store.slots.has('pending_device_sign'));
      } else {
        assert(pending.store.slots.has('device_sign'));
        assert.equal(await restarted.unlock(RECOVERY, recovery), 'unlocked');
        assert(!pending.store.slots.has('vmk_sealed'));
      }
    } finally {
      delete window.iChatDesktop;
    }
  }
});

test('Electron safeStorage and Android Keystore take precedence over the Web KEK', async () => {
  for (const method of ['electron', 'android']) {
    const { server } = await readyServer();
    const encrypted = new Map();
    const protect = input => { encrypted.set('opaque', input); return 'opaque'; };
    const desktop = { isAvailable: async () => true, encrypt: async value => protect(value), decrypt: async id => encrypted.get(id) };
    const android = { encrypt: async (uid, aad, value) => protect([uid, aad, value]), decrypt: async (uid, aad, id) => {
      const [owner, bound, value] = encrypted.get(id);
      assert.deepEqual([owner, bound], [uid, aad]);
      return value;
    } };
    if (method === 'electron') window.iChatDesktop = { secureStorage: desktop };
    else window.iChatAndroidKeyStore = android;
    try {
      const client = server.client('native');
      await client.connect();
      await client.unlock(RECOVERY, recovery);
      assert.equal(client.store.slots.get('vmk_sealed').method, method);
      assert(!client.store.slots.has('local_kek'));
      assert.equal(await server.client('native', client.store).connect(), 'unlocked');
    } finally {
      delete window.iChatDesktop;
      delete window.iChatAndroidKeyStore;
    }
  }
});

test('Android shell cannot register a new device until its native Keystore bridge is available', async () => {
  const { server } = await readyServer();
  window.navigator = { userAgent: 'Mozilla/5.0 (Android) iChatAndroid/1 iChatVmkKeystore/unavailable' };
  try {
    const client = server.client('android-unavailable');
    await client.connect();
    await assert.rejects(V.storageMode(), { code: 'android_keystore_unavailable' });
    const devicesBefore = server.devices.size;
    await assert.rejects(client.unlock(RECOVERY, recovery), { code: 'android_keystore_unavailable' });
    await assert.rejects(client.startPairing(), { code: 'android_keystore_unavailable' });
    assert.equal(server.devices.size, devicesBefore);
    assert.deepEqual([...client.store.slots.keys()], []);
    assert.deepEqual(server.calls.filter(call => call.name === 'android-unavailable').map(call => call.path),
      ['vault/status/']);

    const legacy = serviceFixture();
    const setup = legacy.client('android-legacy');
    await setup.connect();
    await assert.rejects(setup.initialize(recovery), { code: 'android_keystore_unavailable' });
    assert.equal(legacy.installed, undefined);
    assert.deepEqual([...setup.store.slots.keys()], []);

    window.navigator.userAgent = 'Mozilla/5.0 (Android) iChatAndroid/1 iChatVmkKeystore/available';
    await assert.rejects(client.unlock(RECOVERY, recovery), { code: 'android_keystore_unavailable' });
    window.iChatAndroidKeyStore = { encrypt: async () => 'native-sealed', decrypt: async () => {} };
    assert.equal(await client.unlock(RECOVERY, recovery), 'unlocked');
    assert.equal(client.store.slots.get('device').vmk_storage_mode, 'persistent');
    assert.equal(client.store.slots.get('vmk_sealed').method, 'android');
    assert(!client.store.slots.has('local_kek'));
  } finally {
    delete window.navigator;
    delete window.iChatAndroidKeyStore;
  }
});

test('slot update adds a fresh-salt PIN and disables it with a new VMK, root wrapping key and backup key', async () => {
  const { server, old } = await readyServer();
  await old.changeSlot(PIN, pin, RECOVERY, recovery);
  const salt = server.installed.slots[PIN].kdf_salt;
  await old.changeSlot(PIN, '75930284', RECOVERY, recovery);
  assert.notEqual(server.installed.slots[PIN].kdf_salt, salt);
  assert.equal(server.installed.slots[PIN].slot_version, 2);
  const initial = server.installed.slots[RECOVERY];
  const before = server.installed.root_envelope;
  await old.disablePin(recovery);
  assert.notEqual(server.installed.slots[RECOVERY].kdf_salt, initial.kdf_salt);
  assert.notEqual(server.installed.slots[RECOVERY].wrapped_root_wrap_key, initial.wrapped_root_wrap_key);
  assert.notEqual(server.installed.root_envelope.ciphertext, before.ciphertext);
  assert.equal(server.installed.root_envelope.root_version, before.root_version);
  assert.equal(server.installed.root_envelope.root_wrap_version, before.root_wrap_version + 1);
  assert.equal(server.installed.backup_key.backup_epoch, 2);
});

test('Path C submits the new public key and its vaulted private key atomically', async () => {
  const { server, old } = await readyServer();
  const previous = old.store.slots.get('roaming').roaming[1];
  const rotated = await old.rotateCompatKey({ 1: previous });
  assert.equal(rotated.key_version, 2);
  const call = server.calls.find(call => call.path === 'vault/rotate-compat-key/');
  assert.equal(call.data.expected_vault_version, 1);
  assert(!call.data.compat_key.private_key);
  assert.equal(call.data.vault.vault_version, 2);
  assert.equal(call.data.vault.vmk_epoch, 1);
  const proposal = call.data.vault;
  assert(await C.verify(server.installed.ssk.public_spki, [
    'ichat-vault-compat-sync-v1', uid, 2, rotated.identity_public_key, 2, 1,
    await C.hexDigest(C.from64(proposal.ciphertext))
  ], proposal.compat_key_sync));
  const other = server.client('new');
  await other.connect();
  await other.unlock(RECOVERY, recovery);
  const { active, roaming } = other.store.slots.get('roaming');
  assert.equal(active.key_version, 2);
  assert.equal(roaming[1].private_key.d, previous.private_key.d);
  assert.equal(roaming[2].identity_public_key, active.identity_public_key);
  assert(roaming[2].private_key.d);
});

test('Path B import attaches a current SSK confirmation to the exact AES-GCM Vault ciphertext', async () => {
  const backup = await KM.generateCompatibility(uid);
  const { private_key, public_key, ...published } = backup;
  const server = serviceFixture([{ ...published, user_id: uid, key_version: 1, is_active: true }]);
  const client = server.client('path-b');
  await client.connect();
  await client.initialize(recovery, null, [], { keepLocalOnlyCompat: true });
  assert.equal(server.installed.vault.compat_key_sync, undefined);
  let written;
  server.intercept(async (_, path, data) => {
    if (path !== 'vault/' || !data) return;
    assert.equal(data.expected_vault_version, 1);
    written = data.vault;
    assert(await C.verify(server.installed.ssk.public_spki, [
      'ichat-vault-compat-sync-v1', uid, 1, published.identity_public_key, 2, 1,
      await C.hexDigest(C.from64(written.ciphertext))
    ], written.compat_key_sync));
    server.installed.vault = written;
    return { vault_version: 2 };
  });
  const { record } = await KM.readCompatibilityBackup(new File([JSON.stringify(backup)], 'backup.json'), uid);
  await client.importCompatibilityBackup(record);
  const { kdf_salt, wrapped_vmk } = server.installed.slots[RECOVERY];
  const keys = await V.deriveCredential(RECOVERY, recovery, C.from64(kdf_salt));
  try {
    const key = await subtle.importKey('raw', keys.vmk, 'AES-GCM', false, ['decrypt']);
    const packed = C.from64(wrapped_vmk);
    const vmk = new Uint8Array(await subtle.decrypt({
      name: 'AES-GCM', iv: packed.subarray(0, 12), additionalData: C.utf8(V.slotAAD(uid, RECOVERY, 1))
    }, key, packed.subarray(12)));
    const plaintext = await V.openVault(uid, vmk, written);
    assert.equal(plaintext.legacy_identity_keys['1'].private_key.d, private_key.d);
    assert.deepEqual(plaintext.legacy_identity_keys['1'].public_key, public_key);
  } finally {
    keys.clear();
  }
});

test('initialize automatically creates a roaming compatibility key when local v1 is non-extractable', async () => {
  const legacyV1 = await KM.generateCompatibility(uid);
  const { private_key: _dropPriv, public_key: _dropPub, ...published } = legacyV1;
  const server = serviceFixture([{ ...published, user_id: uid, key_version: 1, is_active: true }]);
  const primary = server.client('primary-legacy');
  await primary.connect();
  await primary.initialize(recovery);
  assert.ok(server.installed.vault.compat_key_sync);
  assert.equal(server.installed.compat_key.identity_public_key !== published.identity_public_key, true);
  assert.deepEqual(primary.compatSyncStatus(), {
    activeKeyVersion: 2,
    hasActiveRoamingKey: true,
    roamingVersions: [2]
  });

  const android = server.client('android-new');
  await android.connect();
  await android.unlock(RECOVERY, recovery);
  assert.deepEqual(android.compatSyncStatus(), {
    activeKeyVersion: 2,
    hasActiveRoamingKey: true,
    roamingVersions: [2]
  });
  const { active, roaming } = android.store.slots.get('roaming');
  assert.equal(active.key_version, 2);
  assert(roaming[2]?.private_key?.d);
});

test('ensureRoamingCompatKey auto-heals existing vaults missing the active v1 compatibility key', async () => {
  const legacyV1 = await KM.generateCompatibility(uid);
  const { private_key: _dropPriv, public_key: _dropPub, ...published } = legacyV1;
  const server = serviceFixture([{ ...published, user_id: uid, key_version: 1, is_active: true }]);
  const primary = server.client('existing-vault-owner');
  await primary.connect();
  await primary.initialize(recovery, null, [], { keepLocalOnlyCompat: true });
  assert.equal(primary.compatSyncStatus().hasActiveRoamingKey, false);

  const android = server.client('android-unlocked');
  await android.connect();
  await android.unlock(RECOVERY, recovery);
  assert.deepEqual(android.compatSyncStatus(), {
    activeKeyVersion: 1,
    hasActiveRoamingKey: false,
    roamingVersions: []
  });

  const healed = await android.ensureRoamingCompatKey();
  assert.deepEqual(healed, { rotated: true, activeKeyVersion: 2 });
  assert.equal(android.compatSyncStatus().hasActiveRoamingKey, true);
  assert.equal(android.compatSyncStatus().activeKeyVersion, 2);

  // Idempotent on second call
  const noop = await android.ensureRoamingCompatKey();
  assert.deepEqual(noop, { rotated: false, activeKeyVersion: 2 });

  // Primary device catches up to v2 via refresh without rotating again
  const primaryCheck = await primary.ensureRoamingCompatKey();
  assert.deepEqual(primaryCheck, { rotated: false, activeKeyVersion: 2 });
  assert.equal(primary.compatSyncStatus().hasActiveRoamingKey, true);
  assert.equal(primary.store.slots.get('roaming').active.key_version, 2);
  assert(primary.store.slots.get('roaming').roaming[2]?.private_key?.d);
});
