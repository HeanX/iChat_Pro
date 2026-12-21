(function (root) {
  'use strict';

  const C = root.iChatCrossSigning || (typeof require === 'function' && require('./cross-signing'));
  const { utf8, canonical, bytes, b64, from64, digest, payload, sign } = C;
  const PIN = 'passphrase_pin';
  const RECOVERY = 'recovery_key';
  const EC = { name: 'ECDH', namedCurve: 'P-256' };
  const SIGN = { name: 'ECDSA', namedCurve: 'P-256' };
  const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  const EMOJI = Object.freeze('🐶 🐱 🦁 🐎 🦄 🐷 🐘 🐰 🐼 🐓 🐧 🐢 🐟 🐙 🦋 🌷 🌳 🌵 🍄 🌏 🌙 ☁️ 🔥 🍌 🍎 🍓 🌽 🍕 🎂 ❤️ 😀 🤖 🎩 👓 🔧 🎅 👍 ☂️ ⌛ ⏰ 🎁 💡 📕 ✏️ 📎 ✂️ 🔒 🔑 🔨 ☎️ 🏁 🚂 🚲 ✈️ 🚀 🏆 ⚽ 🎸 🎺 🔔 ⚓ 🎧 📁 📌'.split(' '));
  // The three clients load this same module, so their blacklist cannot drift.
  const WEAK_PINS = new Set([
    '01234567', '12345678', '23456789', '98765432', '87654321', '76543210',
    '12344321', '12121212', '11223344', '12341234', '00001111', '11112222',
    '12345600', '10203040', '13572468', '24681357', '11221122', '00000001'
  ]);
  const PENDING = ['pending_device', 'pending_device_enc', 'pending_device_sign'];
  const DEVICE = ['device', 'device_enc', 'device_sign'];
  const CLEAR_PENDING = [...PENDING, 'pending_registration'];
  const clients = new Map();
  const subtle = () => root.crypto.subtle;
  const random = length => root.crypto.getRandomValues(new Uint8Array(length));
  const text = value => new TextDecoder('utf-8', { fatal: true }).decode(value);
  const requireValue = (condition, code = 'invalid_vault_payload') => {
    if (!condition) throw new VaultError(code);
  };

  class VaultError extends Error {
    constructor(code, status = 0) {
      super(code);
      this.name = 'VaultError';
      this.code = code;
      this.status = status;
    }
  }

  function concat(left, right) {
    const result = new Uint8Array(left.length + right.length);
    result.set(left);
    result.set(right, left.length);
    return result;
  }

  function encodeRecovery(value) {
    requireValue(value.length === 32, 'invalid_recovery_key');
    let buffer = 0;
    let bits = 0;
    let encoded = '';
    for (const byte of value) {
      buffer = (buffer << 8) | byte;
      bits += 8;
      while (bits >= 5) {
        bits -= 5;
        encoded += CROCKFORD[(buffer >> bits) & 31];
      }
    }
    encoded += CROCKFORD[(buffer & 1) << 4];
    return encoded.match(/.{4}/g).join('-');
  }

  function decodeRecovery(value) {
    requireValue(typeof value === 'string' && /^[\x00-\x7f]+$/.test(value), 'invalid_recovery_key');
    const clean = value.replace(/[ -]/g, '').toUpperCase().replace(/O/g, '0').replace(/[IL]/g, '1');
    requireValue(clean.length === 52 && /^[0-9A-HJKMNP-TV-Z]+$/.test(clean) &&
      (CROCKFORD.indexOf(clean[51]) & 15) === 0, 'invalid_recovery_key');
    const decoded = new Uint8Array(32);
    let offset = 0;
    let buffer = 0;
    let bits = 0;
    for (const char of clean) {
      buffer = (buffer << 5) | CROCKFORD.indexOf(char);
      bits += 5;
      if (bits >= 8) {
        bits -= 8;
        decoded[offset++] = (buffer >> bits) & 255;
      }
    }
    return decoded;
  }

  function validatePin(pin, creating = true) {
    requireValue(typeof pin === 'string' && pin.length === 8 && /^\d{8}$/.test(pin), 'invalid_pin_format');
    if (creating) {
      requireValue(!/^(\d)\1{7}$/.test(pin) && !WEAK_PINS.has(pin), 'weak_pin');
    }
  }

  async function hkdf(secret, salt, label, length) {
    const key = await subtle().importKey('raw', secret, 'HKDF', false, ['deriveBits']);
    return bytes(await subtle().deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: utf8(label) }, key, 8 * length));
  }

  let pinInFlight = false;
  async function deriveCredential(type, value, salt) {
    requireValue(salt.length === 16 && [PIN, RECOVERY].includes(type));
    let secret;
    const pin = type === PIN;
    if (pin) {
      validatePin(value, false);
      requireValue(!pinInFlight, 'pin_operation_in_progress');
      pinInFlight = true;
    }
    try {
      if (pin) {
        const input = utf8(value);
        try {
          const key = await subtle().importKey('raw', input, 'PBKDF2', false, ['deriveBits']);
          secret = bytes(await subtle().deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 600000 }, key, 256));
        } finally {
          input.fill(0);
        }
      } else {
        secret = decodeRecovery(value);
      }
      const prefix = pin ? 'pin' : 'rk';
      const [auth, vmk, rootWrap] = await Promise.all(['auth', 'vmk-wrap', 'root-wrap'].map(label =>
        hkdf(secret, salt, ['ichat', prefix, label, 'v1'].join('-'), 32)
      ));
      return { auth, vmk, rootWrap, clear() { auth.fill(0); vmk.fill(0); rootWrap.fill(0); } };
    } finally {
      if (secret) secret.fill(0);
      if (pin) pinInFlight = false;
    }
  }

  const slotAAD = (uid, type, version, rootKey = false) =>
    ['ichat-' + (rootKey ? 'root' : 'vmk') + '-wrap-v1', Number(uid), type, version].join(':');
  const vaultAAD = (uid, epoch, version) => ['ichat-vault-v2', Number(uid), epoch, version].join(':');
  const rootAAD = (uid, version, wrapVersion) => ['ichat-root-msk-v1', Number(uid), version, wrapVersion].join(':');
  const asAAD = aad => typeof aad === 'string' ? utf8(aad) : aad;
  const aesKey = (key, usage) => key instanceof Uint8Array
    ? subtle().importKey('raw', key, 'AES-GCM', false, [usage]) : key;

  async function encrypt(key, plaintext, aad, nonce = random(12)) {
    return bytes(await subtle().encrypt({
      name: 'AES-GCM', iv: nonce, additionalData: asAAD(aad)
    }, await aesKey(key, 'encrypt'), plaintext));
  }

  async function decrypt(key, ciphertext, aad, nonce) {
    return bytes(await subtle().decrypt({
      name: 'AES-GCM', iv: nonce, additionalData: asAAD(aad)
    }, await aesKey(key, 'decrypt'), ciphertext));
  }

  async function seal(key, plaintext, aad) {
    const nonce = random(12);
    return b64(concat(nonce, await encrypt(key, plaintext, aad, nonce)));
  }

  function unseal(key, ciphertext, aad) {
    const packed = from64(ciphertext);
    requireValue(packed.length >= 28);
    return decrypt(key, packed.subarray(12), aad, packed.subarray(0, 12));
  }

  async function sealJSON(key, value, aad) {
    const raw = canonical(value);
    try {
      return await seal(key, raw, aad);
    } finally {
      raw.fill(0);
    }
  }

  async function unsealJSON(key, value, aad) {
    const raw = await unseal(key, value, aad);
    try {
      return JSON.parse(text(raw));
    } finally {
      raw.fill(0);
    }
  }

  async function sealVault(uid, vmk, vault, vmk_epoch, vault_version) {
    requireValue(!('msk' in vault) && !('root_wrap_key' in vault));
    return { vmk_epoch, vault_version, ciphertext: await sealJSON(vmk, vault, vaultAAD(uid, vmk_epoch, vault_version)) };
  }

  async function openVault(uid, vmk, vault) {
    const result = await unsealJSON(vmk, vault.ciphertext, vaultAAD(uid, vault.vmk_epoch, vault.vault_version));
    requireValue(result?.ssk && result.usk && result.backup_keys && result.legacy_identity_keys &&
      result.trusted_peers && result.master && !('msk' in result) && !('root_wrap_key' in result));
    return result;
  }

  function checkMaster(master, previous) {
    if (previous) {
      requireValue(master.key_version === previous.key_version && master.public_spki === previous.public_spki,
        'vault_master_changed');
    }
  }

  async function sealRoot(uid, wrapKey, privateKey, root_version, root_wrap_version) {
    return {
      root_version, root_wrap_version,
      ciphertext: await sealJSON(wrapKey, { root_version, private_key: privateKey }, rootAAD(uid, root_version, root_wrap_version))
    };
  }

  async function openRoot(uid, wrapKey, envelope) {
    const { root_version, root_wrap_version, ciphertext } = envelope;
    const result = await unsealJSON(wrapKey, ciphertext, rootAAD(uid, root_version, root_wrap_version));
    requireValue(result.root_version === root_version && result.private_key?.d);
    return result.private_key;
  }

  async function makeSlot(uid, type, credential, slot_version, vmk, rootKey) {
    if (type === PIN) validatePin(credential);
    const salt = random(16);
    const keys = await deriveCredential(type, credential, salt);
    try {
      return {
        slot_version, kdf_salt: b64(salt), auth_verifier: b64(keys.auth),
        wrapped_vmk: await seal(keys.vmk, vmk, slotAAD(uid, type, slot_version)),
        wrapped_root_wrap_key: await seal(keys.rootWrap, rootKey, slotAAD(uid, type, slot_version, true))
      };
    } finally {
      keys.clear();
    }
  }

  const startPayload = (sid, uid, device, pk) => [
    'ichat-sas-start-v2', sid, Number(uid), device.device_id,
    device.device_enc_public_spki, device.device_sign_public_spki, pk
  ];
  const transcript = (start, approver, pkOld) => canonical([
    'ichat-sas-v2', start[1], start[2], approver, ...start.slice(3), pkOld
  ]);

  async function importPoint(pk) {
    const raw = from64(pk, 65);
    requireValue(raw[0] === 4, 'invalid_sas_point');
    return subtle().importKey('raw', raw, EC, false, []);
  }

  async function sasSharedSecret(privateKey, peerPoint) {
    const publicKey = await importPoint(peerPoint);
    return bytes(await subtle().deriveBits({ name: 'ECDH', public: publicKey }, privateKey, 256));
  }

  async function commitment(pkOld, start) {
    await importPoint(pkOld);
    return b64(await digest(concat(from64(pkOld), canonical(start))));
  }

  async function hmac(key, value) {
    const handle = await subtle().importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return b64(await subtle().sign('HMAC', handle, value));
  }

  async function verifyMac(key, value, mac) {
    const handle = await subtle().importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    return subtle().verify('HMAC', handle, from64(mac, 32), value);
  }

  async function sasMaterial(secret, exchange) {
    const salt = await digest(exchange);
    const [digits, emoji, newMac, oldMac, wrap] = await Promise.all([
      ['digits', 4], ['emoji', 3], ['mac-new', 32], ['mac-old', 32], ['wrap', 32]
    ].map(([label, length]) => hkdf(secret, salt, ['ichat-sas', label, 'v2'].join('-'), length)));
    const digitCode = String(new DataView(digits.buffer).getUint32(0) % 1000000).padStart(6, '0');
    const indices = [emoji[0] >> 2, ((emoji[0] & 3) << 4) | (emoji[1] >> 4),
      ((emoji[1] & 15) << 2) | (emoji[2] >> 6), emoji[2] & 63];
    return {
      digits, emoji, digitCode, indices, symbols: indices.map(index => EMOJI[index]),
      newMac, oldMac, wrap, aad: concat(utf8('ichat-sas-deliver-v2:'), exchange),
      clear() { newMac.fill(0); oldMac.fill(0); wrap.fill(0); }
    };
  }

  async function sasDelivery(material, vmk, epoch, nonce = random(12)) {
    const plaintext = canonical({ vmk_b64: b64(vmk), vmk_epoch: epoch });
    try {
      return { nonce: b64(nonce), ciphertext: b64(await encrypt(material.wrap, plaintext, material.aad, nonce)) };
    } finally {
      plaintext.fill(0);
    }
  }

  async function openDelivery(material, delivery) {
    const raw = await decrypt(material.wrap, from64(delivery.ciphertext), material.aad, from64(delivery.nonce, 12));
    try {
      const data = JSON.parse(text(raw));
      requireValue(data.vmk_epoch === delivery.vmk_epoch && Object.keys(data).length === 2);
      return from64(data.vmk_b64, 32);
    } finally {
      raw.fill(0);
    }
  }

  async function request(path, data) {
    const headers = { 'X-iChat-E2EE-Cap': 'v3', Accept: 'application/json' };
    const options = { headers, cache: 'no-store', credentials: 'same-origin', redirect: 'error' };
    if (data !== undefined) {
      const csrf = /(?:^|;\s*)csrftoken=([^;]+)/.exec(document.cookie);
      headers['X-CSRFToken'] = csrf ? decodeURIComponent(csrf[1]) :
        document.querySelector('#key-vault-dialog input[name="csrfmiddlewaretoken"]')?.value || '';
      headers['Content-Type'] = 'application/json';
      options.method = 'POST';
      options.body = JSON.stringify(data);
    }
    // Bound both headers and body reads. Leave unrelated writes such as
    // vault reset and rotation on their existing completion path.
    const bounded = data === undefined || path.startsWith('pairing/') || path === 'devices/' ||
      path.endsWith('/attach-session/') || path.endsWith('/confirm-unlock/') ||
      path === 'vault/challenge/' || path === 'vault/ack-vmk-epoch/';
    if (!bounded) return fetchKeys(path, options);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      return await fetchKeys(path, { ...options, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchKeys(path, options) {
    const response = await fetch('/api/keys/' + path, options);
    let body;
    try {
      body = await response.json();
    } catch (error) {
      if (response.ok) throw error;
      body = {};
    }
    if (!response.ok) throw new VaultError(body.code || body.error_code || body.error?.code || body.error || 'vault_request_failed', response.status);
    return body;
  }

  async function exportSpki(key) {
    return b64(await subtle().exportKey('spki', key));
  }

  function importSpki(spki) {
    return subtle().importKey('spki', from64(spki), EC, true, []);
  }

  function androidBridge() {
    const bridge = root.iChatVmkKeystore;
    if (root.iChatAndroidKeyStore || !bridge || typeof bridge.postMessage !== 'function') return;
    const pending = new Map();
    bridge.onmessage = event => {
      const response = JSON.parse(event.data);
      pending.get(response.id)?.(response);
    };
    function call(action, uid, aad, value) {
      return new Promise((resolve, reject) => {
        const id = b64(random(18));
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new VaultError('android_keystore_unavailable'));
        }, 10000);
        pending.set(id, response => {
          clearTimeout(timer);
          pending.delete(id);
          if (response.error) reject(new VaultError('android_keystore_unavailable'));
          else resolve(response.value);
        });
        bridge.postMessage(JSON.stringify({ id, action, uid: String(uid), aad, value }));
      });
    }
    root.iChatAndroidKeyStore = {
      encrypt: (uid, aad, value) => call('encrypt', uid, aad, value),
      decrypt: (uid, aad, value) => call('decrypt', uid, aad, value),
      remove: uid => call('remove', uid, '', '')
    };
  }

  async function exportPair(curve, usages) {
    const pair = await subtle().generateKey(curve, true, usages);
    return { public_spki: await exportSpki(pair.publicKey), private_key: await subtle().exportKey('jwk', pair.privateKey) };
  }

  function deviceFields(device) {
    return {
      pending_device_id: device.device_id, pending_device_enc_spki: device.device_enc_public_spki,
      pending_device_sign_spki: device.device_sign_public_spki
    };
  }

  const sameDevice = (a, b) => a?.device_id === b?.device_id && a?.device_enc_public_spki === b?.device_enc_public_spki &&
    a?.device_sign_public_spki === b?.device_sign_public_spki && a?.vmk_storage_mode === b?.vmk_storage_mode;
  const localAAD = (uid, dev, epoch, master) => JSON.stringify([
    'ichat-local-vmk-v1', Number(uid), dev.device_id, epoch, master?.key_version ?? null, master?.public_spki ?? null
  ]);

  function isAndroidHost() {
    return /\biChatAndroid\/1\b/.test(root.navigator?.userAgent || '') ||
      root.Capacitor?.getPlatform?.() === 'android' || !!root.iChatAndroidKeyStore;
  }

  function androidKeystore() {
    if (/\biChatVmkKeystore\/unavailable\b/.test(root.navigator?.userAgent || '')) return null;
    const bridge = root.iChatAndroidKeyStore;
    return typeof bridge?.encrypt === 'function' && typeof bridge?.decrypt === 'function' ? bridge : null;
  }

  function requireAndroidKeystore() {
    requireValue(!isAndroidHost() || androidKeystore(), 'android_keystore_unavailable');
  }

  // The native bridge accepts exactly 32 bytes. Wrap a fresh data key, never
  // send the variable-length compatibility backup through the VMK interface.
  async function sealPendingBackup(uid, record) {
    requireAndroidKeystore();
    const key = random(32);
    const aad = 'ichat-pending-backup-v1:' + uid;
    try {
      const wrapped = await androidKeystore().encrypt(uid, aad, b64(key));
      return { wrapped, ciphertext: await sealJSON(key, record, aad) };
    } finally {
      key.fill(0);
    }
  }

  async function openPendingBackup(uid, envelope) {
    requireAndroidKeystore();
    const aad = 'ichat-pending-backup-v1:' + uid;
    const key = from64(await androidKeystore().decrypt(uid, aad, envelope.wrapped), 32);
    try {
      const record = await unsealJSON(key, envelope.ciphertext, aad);
      requireValue(String(record.user_id) === String(uid));
      return record;
    } finally {
      key.fill(0);
    }
  }

  async function storageMode() {
    requireAndroidKeystore();
    if (root.iChatDesktop && !await root.iChatDesktop.secureStorage?.isAvailable()) return 'memory_only';
    return 'persistent';
  }

  async function protectVMK(store, uid, device, vmk, epoch, master = null) {
    if (device.vmk_storage_mode === 'memory_only') return null;
    const aad = localAAD(uid, device, epoch, master);
    const generation = { device_id: device.device_id, epoch, master };
    if (root.iChatDesktop) {
      const bridge = root.iChatDesktop.secureStorage;
      requireValue(await bridge?.isAvailable(), 'safe_storage_unavailable');
      return { method: 'electron', ...generation, ciphertext: await bridge.encrypt(JSON.stringify([aad, b64(vmk)])) };
    }
    if (isAndroidHost()) {
      const bridge = androidKeystore();
      requireValue(bridge, 'android_keystore_unavailable');
      return { method: 'android', ...generation, ciphertext: await bridge.encrypt(uid, aad, b64(vmk)) };
    }
    let { local_kek: kek } = await store.readSlots(uid, ['local_kek']);
    if (!kek) {
      const candidate = await subtle().generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      kek = await store.installSlot(uid, 'local_kek', candidate);
    }
    return { method: 'web', ...generation, ciphertext: await seal(kek, vmk, aad) };
  }

  async function localVMK(store, uid, device, sealed) {
    if (!sealed || device.vmk_storage_mode !== 'persistent') return null;
    const aad = localAAD(uid, device, sealed.epoch, sealed.master);
    if (sealed.method === 'electron' && await root.iChatDesktop?.secureStorage?.isAvailable()) {
      const [bound, raw] = JSON.parse(await root.iChatDesktop.secureStorage.decrypt(sealed.ciphertext));
      requireValue(bound === aad);
      return from64(raw, 32);
    }
    if (isAndroidHost()) {
      const bridge = androidKeystore();
      if (!bridge || sealed.method !== 'android') return null;
      return from64(await bridge.decrypt(uid, aad, sealed.ciphertext), 32);
    }
    if (sealed.method === 'web') {
      const { local_kek: kek } = await store.readSlots(uid, ['local_kek']);
      if (kek) return unseal(kek, sealed.ciphertext, aad);
    }
    return null;
  }

  // The service stores an opaque canonical-Base64 blob. Reuse the v2 HPKE
  // implementation in Auth mode with device ECDH keys and the v12 info label.
  async function sealDeviceWrap(uid, epoch, sender, receiver, senderPrivate, vmk) {
    const envelope = await root.iChatAuthenticatedE2EE.seal({
      plaintext: vmk, info: canonical(payload.deviceWrap(uid, epoch, sender.device_id, receiver.device_id)),
      senderPrivate, senderPublic: sender.device_enc_public_spki, receiverPublic: receiver.device_enc_public_spki
    });
    return b64(canonical(envelope));
  }

  async function openDeviceWrap(uid, wrap, expectedEpoch, localEpoch, device, encKey, trustedMaster) {
    requireValue(wrap && wrap.previous_vmk_epoch === localEpoch && wrap.vmk_epoch === expectedEpoch &&
      expectedEpoch === localEpoch + 1 && Date.parse(wrap.expires_at) > Date.now(), 'vmk_wrap_unavailable');
    const sender = wrap.sender_device;
    requireValue(await C.verifyDevice(uid, sender, wrap.sender_certificate, trustedMaster), 'invalid_vmk_wrap_certificate');
    const plaintext = await root.iChatAuthenticatedE2EE.open({
      envelope: JSON.parse(text(from64(wrap.wrapped_vmk))),
      info: canonical(payload.deviceWrap(uid, expectedEpoch, sender.device_id, device.device_id)),
      receiverPrivate: encKey, receiverPublic: device.device_enc_public_spki,
      senderPublic: sender.device_enc_public_spki
    });
    const vmk = bytes(plaintext);
    if (vmk.length !== 32) {
      vmk.fill(0);
      throw new VaultError('invalid_vmk_wrap');
    }
    return vmk;
  }

  class Client {
    #revoked = false;
    #sessionScope = null;
    #vmk = null;
    #vault = null;
    #epoch = null;
    #version = null;
    #device = null;
    #operation = null;
    #pairing = null;
    #activeCompatVersion = null;
    #missingVersions = [];
    #hasActiveRoamingCompat = false;

    constructor(uid, store = root.iChatKeyManager, transport = request) {
      this.uid = String(uid);
      this.store = store;
      this.request = transport;
      this.state = 'unbound';
      this.accountMode = null;
    }

    async run(operation) {
      requireValue(!this.#revoked, 'device_revoked');
      requireValue(!this.#operation, 'vault_operation_in_progress');
      // Web Locks also serialize registration, logout and rotation across tabs.
      this.#operation = root.navigator?.locks
        ? root.navigator.locks.request('ichat-vault:' + this.uid, operation)
        : Promise.resolve().then(operation);
      try {
        return await this.#operation;
      } finally {
        this.#operation = null;
      }
    }

    async history() {
      const history = await this.request('fingerprints/');
      requireValue(history.user_id != null && Array.isArray(history.keys));
      requireValue(String(history.user_id) === this.uid, 'vault_session_changed');
      return history.keys;
    }

    #keys(slots) {
      const [device, enc, signing] = slots;
      return this.store.readSlots(this.uid, slots).then(values => values[device] && {
        ...values[device], encKey: values[enc], signKey: values[signing]
      });
    }

    async #pendingDevice(fresh = false) {
      const current = fresh ? null : await this.#keys(PENDING);
      if (current) {
        requireAndroidKeystore();
        requireValue(!isAndroidHost() || current.vmk_storage_mode === 'persistent', 'android_keystore_unavailable');
        return current;
      }
      const mode = await storageMode();
      const [enc, signing] = await Promise.all([
        subtle().generateKey(EC, false, ['deriveBits']), subtle().generateKey(SIGN, false, ['sign'])
      ]);
      const device = {
        device_name: this.#deviceName(),
        device_id: Array.from(random(24), n => n.toString(16).padStart(2, '0')).join(''),
        device_enc_public_spki: await exportSpki(enc.publicKey),
        device_sign_public_spki: await exportSpki(signing.publicKey),
        vmk_storage_mode: mode
      };
      await this.store.writeSlots(this.uid, {
        pending_device: device, pending_device_enc: enc.privateKey, pending_device_sign: signing.privateKey
      });
      return { ...device, encKey: enc.privateKey, signKey: signing.privateKey };
    }

    #deviceName() {
      const ua = root.navigator?.userAgent || '';
      const browser = ['Electron', 'Edg', 'Firefox', 'Chrome', 'Safari'].find(name => ua.includes(name + '/'));
      const platform = ['Android', 'iPhone', 'iPad', 'Windows', 'Macintosh', 'Linux'].find(name => ua.includes(name));
      return [browser === 'Edg' ? 'Edge' : browser, platform].filter(Boolean).join(' / ');
    }

    #publicDevice({ encKey, signKey, ...device }) {
      return device;
    }

    async #promote(device, sealed) {
      const entries = {
        device: this.#publicDevice(device), device_enc: device.encKey, device_sign: device.signKey
      };
      if (sealed) entries.vmk_sealed = sealed;
      await this.store.writeSlots(this.uid, entries, [...CLEAR_PENDING, 'vmk_sealed']);
      this.#device = device;
    }

    #clearMemory() {
      if (this.#vmk) this.#vmk.fill(0);
      this.#vmk = this.#vault = this.#epoch = this.#version = null;
      this.#activeCompatVersion = null;
      this.#missingVersions = [];
      this.#hasActiveRoamingCompat = false;
    }

    async #setOpen(vmk, envelope, vault) {
      requireValue(vmk.length === 32 && vmk.some(byte => byte !== 0), 'invalid_vault_proof');
      const history = await this.history();
      const records = Object.values(vault.legacy_identity_keys);
      const roaming = {};
      for (const key of history) {
        const match = records.find(entry => entry.identity_public_key === key.identity_public_key &&
          entry.key_fingerprint === key.key_fingerprint);
        if (match) roaming[key.key_version] = { ...match, key_version: key.key_version };
      }
      const active = history.find(key => key.is_active) || null;
      await this.store.installCompatibility(this.uid, active, roaming);
      this.#clearMemory();
      requireValue(!this.#revoked, 'device_revoked');
      this.#vmk = vmk.slice();
      this.#vault = { ...vault, legacy_identity_keys: roaming };
      this.#epoch = envelope.vmk_epoch;
      this.#version = envelope.vault_version;
      this.#activeCompatVersion = active?.key_version ?? null;
      this.#missingVersions = history.filter(key => !roaming[key.key_version]?.private_key)
        .map(key => key.key_version);
      this.#hasActiveRoamingCompat = !!(active && roaming[active.key_version]?.private_key);
      this.state = 'unlocked';
      return this.state;
    }

    get missingVersions() { return [...this.#missingVersions]; }

    compatSyncStatus() {
      return {
        activeKeyVersion: this.#activeCompatVersion,
        hasActiveRoamingKey: this.#hasActiveRoamingCompat,
        roamingVersions: this.#vault
          ? Object.keys(this.#vault.legacy_identity_keys || {}).map(Number).filter(Boolean).sort((a, b) => a - b)
          : []
      };
    }

    async #attach(device, forceLocked = false) {
      const { challenge_nonce } = await this.request('vault/challenge/', { purpose: 'attach-session' });
      return this.request('devices/' + encodeURIComponent(device.device_id) + '/attach-session/', {
        challenge_nonce, device_signature: await sign(device.signKey, payload.attach(this.uid, device.device_id, challenge_nonce)),
        ...(forceLocked ? { require_vmk_unlock: true } : {})
      });
    }

    async #clearRevokedLocalDevice(device, pending = false) {
      if (typeof this.store.clearRevokedDeviceSlots === 'function') {
        await this.store.clearRevokedDeviceSlots(this.uid, device.device_id, { pending });
      } else if (pending) {
        const current = await this.store.readSlots(this.uid, ['pending_device', 'pending_registration']);
        const remove = [];
        if (current.pending_device?.device_id === device.device_id) remove.push(...PENDING);
        if (current.pending_registration?.device_id === device.device_id) remove.push('pending_registration');
        if (remove.length) await this.store.writeSlots(this.uid, {}, remove);
      } else {
        const current = await this.store.readSlots(this.uid, ['device', 'vmk_sealed']);
        const remove = [];
        if (current.device?.device_id === device.device_id) remove.push(...DEVICE);
        if ((current.vmk_sealed?.device_id ?? current.device?.device_id) === device.device_id) remove.push('vmk_sealed');
        if (remove.length) await this.store.writeSlots(this.uid, {}, remove);
      }
      if (!pending && this.#device?.device_id === device.device_id) this.#device = null;
    }

    async #findAttachment(device, { pending = false } = {}) {
      try {
        return await this.#attach(device);
      } catch (error) {
        if (error.status === 404 && error.code === 'device_not_found') return null;
        if (error.status === 409 && error.code === 'device_already_revoked') {
          await this.#clearRevokedLocalDevice(device, pending);
          return { revoked: true };
        }
        throw error;
      }
    }

    async #lock(device, attached, pending) {
      this.#clearMemory();
      const binding = attached.requires_vmk_unlock ? attached : await this.#attach(device, true);
      requireValue(binding.requires_vmk_unlock === true && sameDevice(binding.device, device));
      if (pending) await this.#promote(device, null);
      else await this.store.writeSlots(this.uid, {}, ['vmk_sealed']);
      this.#device = device;
      this.state = 'attached_locked';
      return this.state;
    }

    async #ack(device, envelope) {
      const { vmk_epoch, vault_version } = envelope;
      try {
        await this.request('vault/ack-vmk-epoch/', {
          vmk_epoch, vault_version,
          device_signature: await sign(device.signKey, payload.ack(this.uid, device.device_id, vmk_epoch, vault_version))
        });
      } catch (error) {
        // Lost ACK response: a previously committed deletion leaves no wrap.
        if (error.code !== 'vmk_wrap_not_found') throw error;
        const latest = (await this.request('vault/')).vault;
        requireValue(latest.vmk_epoch === vmk_epoch && latest.vault_version === vault_version, 'vault_version_conflict');
      }
    }

    async #resumeAttached(device, attached, sealed, pending = null, refreshResponse = null) {
      requireValue(sameDevice(attached.device, device) && typeof attached.requires_vmk_unlock === 'boolean');
      const lock = () => {
        requireValue(!refreshResponse, 'vault_refresh_requires_unlock');
        return this.#lock(device, attached, pending);
      };
      if (attached.requires_vmk_unlock || !sealed) return lock();
      let vmk;
      try {
        try {
          vmk = await localVMK(this.store, this.uid, device, sealed);
        } catch (_) {
          return lock();
        }
        if (!vmk || sealed.epoch > attached.current_vmk_epoch) return lock();
        const response = refreshResponse || await this.request('vault/?local_vmk_epoch=' + sealed.epoch);
        const envelope = response.vault;
        let ack = !!sealed.needsAck;
        let vault;
        try {
          if (sealed.epoch < envelope.vmk_epoch) {
            const replacement = await openDeviceWrap(this.uid, response.vmk_wrap,
              envelope.vmk_epoch, sealed.epoch, device, device.encKey, sealed.master);
            vmk.fill(0);
            vmk = replacement;
            ack = true;
          }
          vault = await openVault(this.uid, vmk, envelope);
          checkMaster(vault.master, sealed.master);
        } catch (_) {
          return lock();
        }
        requireValue(envelope.vmk_epoch >= attached.current_vmk_epoch && envelope.vault_version >= attached.vault_version);
        const next = await protectVMK(this.store, this.uid, device, vmk, envelope.vmk_epoch, vault.master);
        if (ack) {
          next.needsAck = true;
          const entries = pending
            ? { pending_registration: { ...pending, sealed: next, vmk_epoch: envelope.vmk_epoch } } : { vmk_sealed: next };
          await this.store.writeSlots(this.uid, entries);
          await this.#ack(device, envelope);
          delete next.needsAck;
        }
        if (pending) await this.#promote(device, next);
        else await this.store.writeSlots(this.uid, { vmk_sealed: next });
        this.#device = device;
        return await this.#setOpen(vmk, envelope, vault);
      } finally {
        if (vmk) vmk.fill(0);
      }
    }

    async #register(device, token, certificate) {
      requireAndroidKeystore();
      requireValue(!isAndroidHost() || device.vmk_storage_mode === 'persistent', 'android_keystore_unavailable');
      const device_signature = await sign(device.signKey, await payload.register(this.uid, device, token));
      const { ssk_version, ssk_signature } = certificate;
      return this.request('devices/', {
        ...this.#publicDevice(device), ssk_version, ssk_signature, unlock_token: token, device_signature
      });
    }

    #pairRequest(sid, action, data) {
      requireValue(typeof sid === 'string' && /^[A-Za-z0-9_-]{1,96}$/.test(sid), 'invalid_pairing_id');
      return this.request('pairing/' + sid + '/' + action + '/', data);
    }

    async #finalPairingGate(device, pending) {
      const attached = await this.#findAttachment(device, { pending: true });
      if (attached?.revoked) return 'unbound';
      if (attached) return this.#resumeAttached(device, attached, pending.sealed, pending);
      let state;
      try {
        state = await this.#pairRequest(pending.sid, 'status');
      } catch (error) {
        if (error.status === 404) return 'registration_pending';
        throw error;
      }
      if (['expired', 'cancelled'].includes(state.status)) {
        await this.store.writeSlots(this.uid, {}, CLEAR_PENDING);
        return 'unbound';
      }
      if (state.status === 'consumed') {
        const last = await this.#findAttachment(device, { pending: true });
        if (last?.revoked) return 'unbound';
        if (last) return this.#resumeAttached(device, last, pending.sealed, pending);
      }
      return 'registration_pending';
    }

    async #recover(device, pending) {
      const attached = await this.#findAttachment(device, { pending: true });
      if (attached?.revoked) return 'unbound';
      if (attached) return this.#resumeAttached(device, attached, pending.sealed, pending);
      if (!pending.sid) {
        // Credential grants may still be in flight. A fresh credential retry
        // reuses these exact keys. No server response here proves deletion safe.
        return 'registration_pending';
      }
      if (pending.vmk_storage_mode === 'memory_only') {
        try {
          await this.#pairRequest(pending.sid, 'cancel', {});
        } catch (error) {
          if ([404, 410].includes(error.status)) return 'registration_pending';
          if (error.status !== 409 || error.code !== 'already_consumed') throw error;
          const committed = await this.#findAttachment(device, { pending: true });
          if (committed?.revoked) return 'unbound';
          return committed ? this.#resumeAttached(device, committed, pending.sealed, pending) : 'registration_pending';
        }
        await this.store.writeSlots(this.uid, {}, CLEAR_PENDING);
        return 'unbound';
      }
      let result;
      try {
        const delivery = await this.#pairRequest(pending.sid, 'secret');
        if (!pending.sealed || pending.vmk_epoch !== delivery.vmk_epoch ||
            pending.ssk_version !== delivery.ssk_version || pending.ssk_signature !== delivery.ssk_signature) {
          return this.#finalPairingGate(device, pending);
        }
        result = await this.#register(device, delivery.unlock_token, pending);
      } catch (error) {
        if (![404, 409, 410].includes(error.status) && error.code !== 'unlock_token_invalidated') throw error;
        return this.#finalPairingGate(device, pending);
      }
      requireValue(sameDevice(result.device, device));
      // This is a new successful response. Read and validate the current Vault
      // through the same path as a lost-registration-response recovery.
      return this.#resumeAttached(device, {
        device: result.device, current_vmk_epoch: pending.vmk_epoch, vault_version: 0, requires_vmk_unlock: false
      }, pending.sealed, pending);
    }

    async #beforeNewAuthorization() {
      const { pending_registration: pending } = await this.store.readSlots(this.uid, ['pending_registration']);
      if (!pending) return;
      const device = await this.#keys(PENDING);
      requireValue(device?.encKey && device.signKey && device.device_id === pending.device_id);
      let attached = await this.#findAttachment(device, { pending: true });
      if (attached?.revoked) {
        this.state = 'unbound';
        return;
      }
      if (attached) {
        await this.#resumeAttached(device, attached, pending.sealed, pending);
        return;
      }
      if (!pending.sid) return;
      try {
        await this.#pairRequest(pending.sid, 'cancel', {});
      } catch (error) {
        // An old Django session may no longer own the pairing. Reuse the
        // device keys for new authorization and retain the pending record.
        if ([404, 410].includes(error.status)) return;
        if (error.status !== 409 || error.code !== 'already_consumed') throw error;
        attached = await this.#findAttachment(device, { pending: true });
        if (attached?.revoked) {
          this.state = 'unbound';
          return;
        }
        requireValue(attached, 'registration_pending');
        await this.#resumeAttached(device, attached, pending.sealed, pending);
        return;
      }
      await this.store.writeSlots(this.uid, {}, CLEAR_PENDING);
      this.state = 'unbound';
    }

    async status({ rotation = false } = {}) {
      const status = await this.request(rotation ? 'vault/status/?rotation=1' : 'vault/status/');
      this.accountMode = status.account_mode;
      this.onlineEligible = status.online_sync === true;
      this.enabledSlots = status.enabled_slots;
      return status;
    }

    listDevices() {
      return this.request('devices/').then(result => result.devices);
    }

    async migrationPreview() {
      return (await this.store.migrateCompatibility(this.uid, await this.history(), { preview: true })).path;
    }

    async migrationBackups(files) {
      const history = await this.history();
      const records = await Promise.all(files.map(async file => {
        const { record } = await this.store.readCompatibilityBackup(file, this.uid);
        return record;
      }));
      this.#matchBackups(records, history);
      return records;
    }

    connect() {
      return this.run(async () => {
        if (this.state === 'unlocked') return this.state;
        let status;
        try {
          status = await this.status();
        } catch (error) {
          if (error.status !== 404 || error.code !== 'vault_request_failed') throw error;
          status = { account_mode: 'legacy_v2', enabled_slots: [] };
        }
        this.accountMode = status.account_mode;
        this.enabledSlots = status.enabled_slots;
        if (status.account_mode === 'legacy_v2') return (this.state = 'legacy_v2');
        const { pending_registration, vmk_sealed } = await this.store.readSlots(this.uid, ['pending_registration', 'vmk_sealed']);
        if (pending_registration) {
          const device = await this.#keys(PENDING);
          requireValue(device?.encKey && device.signKey && device.device_id === pending_registration.device_id);
          return (this.state = await this.#recover(device, pending_registration));
        }
        const device = await this.#keys(DEVICE);
        if (!device) return (this.state = 'unbound');
        const attached = await this.#findAttachment(device);
        if (!attached || attached.revoked) return (this.state = 'unbound');
        return this.#resumeAttached(device, attached, vmk_sealed);
      });
    }

    async #credential(type, credential, device, includeRoot, use) {
      const status = await this.request('vault/status/');
      const slot = status.slots[type];
      requireValue(slot, 'slot_unavailable');
      const keys = await deriveCredential(type, credential, from64(slot.kdf_salt, 16));
      let vmk;
      let rootKey;
      let msk;
      try {
        const auth_verifier = b64(keys.auth);
        const result = await this.request('vault/unlock/', {
          slot_type: type, auth_verifier, include_root: includeRoot, ...(device ? deviceFields(device) : {})
        });
        vmk = await unseal(keys.vmk, result.wrapped_vmk, slotAAD(this.uid, type, slot.slot_version));
        requireValue(vmk.length === 32);
        const vault = await openVault(this.uid, vmk, result.vault);
        if (includeRoot) {
          rootKey = await unseal(keys.rootWrap, result.wrapped_root_wrap_key, slotAAD(this.uid, type, slot.slot_version, true));
          requireValue(rootKey.length === 32);
          msk = await openRoot(this.uid, rootKey, result.root_envelope);
        }
        return await use({ status, result, vmk, vault, rootKey, msk, auth_verifier });
      } finally {
        if (msk) msk.d = '';
        if (rootKey) rootKey.fill(0);
        if (vmk) vmk.fill(0);
        keys.clear();
      }
    }

    async #certificate(device, ssk) {
      return {
        ssk_version: ssk.key_version,
        ssk_signature: await sign(await C.signingKey(ssk.private_key), payload.device(this.uid, ssk.key_version, device))
      };
    }

    async #finishCredential(device, vmk, envelope, sealed, pending = null) {
      const latest = await this.request('vault/?local_vmk_epoch=' + envelope.vmk_epoch);
      if (latest.vault.vmk_epoch !== envelope.vmk_epoch) {
        return this.#resumeAttached(device, {
          device, current_vmk_epoch: latest.vault.vmk_epoch, vault_version: latest.vault.vault_version,
          requires_vmk_unlock: false
        }, sealed, pending);
      }
      const vault = await openVault(this.uid, vmk, latest.vault);
      checkMaster(vault.master, sealed?.master);
      if (pending) await this.#promote(device, sealed);
      return this.#setOpen(vmk, latest.vault, vault);
    }

    unlock(type, credential) {
      return this.run(async () => {
        requireValue(this.state !== 'unlocked' && this.state !== 'legacy_v2', 'vault_already_unlocked');
        await this.#beforeNewAuthorization();
        if (this.state === 'unlocked') return this.state;
        const existing = this.state === 'attached_locked';
        const device = existing ? this.#device : await this.#pendingDevice();
        return this.#credential(type, credential, device, false, async ({ result, vmk, vault }) => {
          const envelope = result.vault;
          const sealed = await protectVMK(this.store, this.uid, device, vmk, envelope.vmk_epoch, vault.master);
          if (existing) {
            const path = 'devices/' + encodeURIComponent(device.device_id) + '/confirm-unlock/';
            await this.store.writeSlots(this.uid, sealed ? { vmk_sealed: sealed } : {});
            await this.request(path, { unlock_token: result.unlock_token });
            return this.#finishCredential(device, vmk, envelope, sealed);
          }
          const certificate = await this.#certificate(device, vault.ssk);
          const pending = {
            device_id: device.device_id, vmk_storage_mode: device.vmk_storage_mode, sealed,
            vmk_epoch: envelope.vmk_epoch, ...certificate
          };
          await this.store.writeSlots(this.uid, { pending_registration: pending });
          const registered = await this.#register(device, result.unlock_token, certificate);
          requireValue(sameDevice(registered.device, device));
          return this.#finishCredential(device, vmk, envelope, sealed, pending);
        });
      });
    }

    initialize(recovery, pin = null, backups = [], { keepLocalOnlyCompat = false } = {}) {
      return this.run(async () => {
        decodeRecovery(recovery).fill(0);
        if (pin !== null) validatePin(pin);
        const status = await this.status();
        requireValue(status.account_mode === 'legacy_v2', 'vault_already_initialized');
        const history = await this.history();
        const migration = await this.store.migrateCompatibility(this.uid, history);
        Object.assign(migration.roaming, this.#matchBackups(backups, history));
        return this.#installRoot(status, history, recovery, pin, migration, null, { keepLocalOnlyCompat });
      });
    }

    resetRoot(password, recovery, pin = null) {
      return this.run(async () => {
        decodeRecovery(recovery).fill(0);
        if (pin !== null) validatePin(pin);
        const status = await this.status({ rotation: true });
        requireValue(status.account_mode !== 'legacy_v2', 'vault_not_found');
        return this.#installRoot(status, null, recovery, pin, null, password);
      });
    }

    async #subordinate(kind, master, masterKey, version) {
      const key = await exportPair(SIGN, ['sign', 'verify']);
      key.key_version = version;
      key.master_signature = await sign(masterKey, payload.subordinate(
        kind, this.uid, master.fingerprint, version, key.public_spki
      ));
      return key;
    }

    async #backup(ssk, epoch) {
      const backup = await exportPair(EC, ['deriveBits']);
      backup.backup_epoch = epoch;
      backup.ssk_version = ssk.key_version;
      backup.ssk_signature = await sign(await C.signingKey(ssk.private_key),
        payload.backup(this.uid, ssk.key_version, epoch, backup.public_spki));
      return backup;
    }

    async #newCompatibility(history) {
      return { ...await this.store.generateCompatibility(this.uid),
        key_version: Math.max(0, ...history.map(key => key.key_version)) + 1 };
    }

    async #installRoot(status, history, recovery, pin, migration, password = null, { keepLocalOnlyCompat = false } = {}) {
      const reset = password !== null;
      const versions = status.next_versions || { msk: 1, ssk: 1, usk: 1, backup: 1 };
      const rootVersion = reset ? status.root_version + 1 : 1;
      const wrapVersion = reset ? status.root_wrap_version + 1 : 1;
      const epoch = reset ? status.vmk_epoch + 1 : 1;
      const version = reset ? status.vault_version + 1 : 1;
      const device = await this.#pendingDevice(reset);
      const vmk = random(32);
      const rootKey = random(32);
      let msk;
      try {
        msk = await exportPair(SIGN, ['sign', 'verify']);
        const master = { public_spki: msk.public_spki, key_version: versions.msk,
          fingerprint: await C.fingerprint(msk.public_spki) };
        const masterKey = await C.signingKey(msk.private_key);
        const [ssk, usk] = await Promise.all([
          this.#subordinate('ssk', master, masterKey, versions.ssk),
          this.#subordinate('usk', master, masterKey, versions.usk)
        ]);
        const backup = await this.#backup(ssk, versions.backup);
        const activeMigrated = migration?.active || null;
        const activeHasRoaming = !!(activeMigrated && migration?.roaming?.[activeMigrated.key_version]?.private_key);
        const compat = (!reset && activeMigrated && (activeHasRoaming || keepLocalOnlyCompat))
          ? activeMigrated
          : (reset
            ? { ...await this.store.generateCompatibility(this.uid), key_version: versions.compat }
            : await this.#newCompatibility(history));
        const legacy = migration?.roaming || {};
        if (compat.private_key) legacy[compat.key_version] = compat;
        const vault = { master, ssk, usk, backup_keys: { [backup.backup_epoch]: backup },
          legacy_identity_keys: legacy, trusted_peers: {} };
        const envelope = await sealVault(this.uid, vmk, vault, epoch, version);
        const rootEnvelope = await sealRoot(this.uid, rootKey, msk.private_key, rootVersion, wrapVersion);
        const recoveryVersion = reset ? status.slots[RECOVERY].slot_version + 1 : 1;
        const slots = { [RECOVERY]: await makeSlot(this.uid, RECOVERY, recovery, recoveryVersion, vmk, rootKey) };
        if (pin !== null) slots[PIN] = await makeSlot(this.uid, PIN, pin,
          reset ? status.pin_slot_version + 1 : 1, vmk, rootKey);
        const sealed = await protectVMK(this.store, this.uid, device, vmk, epoch, master);
        const pending = { device_id: device.device_id, vmk_storage_mode: device.vmk_storage_mode, sealed, vmk_epoch: epoch };
        await this.store.writeSlots(this.uid, { pending_registration: pending });
        const registered = await this.request(reset ? 'vault/reset/' : 'vault/init/', {
          ...(reset ? { tier: 'compromised_root', password, expected_vault_version: status.vault_version } : {}),
          msk: master, ssk: this.#publicKey(ssk), usk: this.#publicKey(usk), backup_key: this.#publicKey(backup),
          device: { ...this.#publicDevice(device), ...await this.#certificate(device, ssk) },
          vault: await this.#withCompatSync(envelope, vault, compat),
          root_envelope: rootEnvelope, slots, compat_key: this.#publicKey(compat)
        });
        requireValue(sameDevice(registered.device, device));
        this.accountMode = reset ? status.account_mode : 'v3_enrolled_compat';
        this.enabledSlots = Object.keys(slots);
        this.#forgetPairing();
        return await this.#finishCredential(device, vmk, envelope, sealed, pending);
      } finally {
        if (msk) msk.private_key.d = '';
        vmk.fill(0);
        rootKey.fill(0);
      }
    }

    #publicKey({ private_key, ...publicKey }) {
      return publicKey;
    }

    #forgetPairing() {
      this.#pairing?.receiverProof?.fill(0);
      this.#pairing?.material?.clear();
      this.#pairing = null;
    }

    async #ephemeral() {
      const pair = await subtle().generateKey(EC, false, ['deriveBits']);
      return { secret: pair.privateKey, public: b64(await subtle().exportKey('raw', pair.publicKey)) };
    }

    async onlineOffers() {
      this.#requireUnlocked();
      const { offers, vault_version } = await this.request('pairing/online/');
      return { offers, stale: vault_version > this.#version };
    }

    async acceptManualRequest() {
      this.#requireUnlocked();
      const { offers } = await this.request('pairing/online/?manual=1');
      if (!offers?.length) return null;
      return this.acceptPairing(offers[0], false, true);
    }

    startPairing(online = false, shortCode = false) {
      return this.run(async () => {
        requireValue(!this.#pairing, 'pairing_already_started');
        await this.#beforeNewAuthorization();
        if (this.state === 'unlocked') return null;
        requireValue(['unbound', 'registration_pending', 'attached_locked'].includes(this.state), 'pairing_state_conflict');
        const existing = this.state === 'attached_locked';
        const device = existing ? this.#device : await this.#pendingDevice();
        const ephemeral = await this.#ephemeral();
        const result = await this.request('pairing/start/', { ...deviceFields(device), pk_new_b64: ephemeral.public,
          ...(online ? { online } : {}), ...(shortCode ? { short_code: true, binding_v1: true } : {}) });
        const start = startPayload(result.session_id, this.uid, device, ephemeral.public);
        requireValue(JSON.stringify(start) === JSON.stringify(result.start_payload), 'invalid_sas_start');
        this.#pairing = { sid: result.session_id, start, ephemeral, device, existing, online, shortCode, side: 'new' };
        return result.session_id;
      });
    }

    acceptPairing(sid, online = false, shortCode = false) {
      return this.run(async () => {
        this.#requireUnlocked();
        requireValue(!this.#pairing, 'pairing_already_started');
        const state = await this.#pairRequest(sid, 'status');
        requireValue((state.exchange?.online === true) === online, 'pairing_state_conflict');
        if (shortCode) requireValue(state.exchange.binding_v1 === true, 'pairing_state_conflict');
        const start = state.exchange?.start_payload;
        requireValue(state.status === 'started' && start?.length === 7 && start[0] === 'ichat-sas-start-v2' &&
          state.session_id === sid && start[1] === sid && start[2] === Number(this.uid) &&
          start[3] !== this.#device.device_id, 'invalid_sas_start');
        const device = { device_id: start[3], device_enc_public_spki: start[4], device_sign_public_spki: start[5] };
        await Promise.all([importSpki(start[4]), importSpki(start[5]), importPoint(start[6])]);
        const ephemeral = await this.#ephemeral();
        const committed = await commitment(ephemeral.public, start);
        await this.#pairRequest(sid, 'accept', { commitment: committed, ...(online ? { online } : {}) });
        this.#pairing = { sid, start, ephemeral, device, online, shortCode, side: 'old', committed };
        try {
          await this.#pairRequest(sid, 'key', { pk_old_b64: ephemeral.public });
        } catch (error) {
          // The manual offer loop has no sid until this method returns.
          if (shortCode) {
            await this.#pairRequest(sid, 'cancel', {}).catch(() => {});
            this.#forgetPairing();
          }
          throw error;
        }
        return sid;
      });
    }

    async #pairState() {
      const pair = this.#pairing;
      requireValue(pair, 'pairing_not_started');
      const state = await this.#pairRequest(pair.sid, 'status');
      if (['expired', 'cancelled'].includes(state.status)) {
        this.#forgetPairing();
        throw new VaultError('pairing_' + state.status);
      }
      requireValue((state.exchange?.online === true) === pair.online, 'pairing_state_conflict');
      // A provider reload loses its ephemeral key. Measure lack of progress
      // only after acceptance, never while waiting for a device to come online.
      if (pair.online && pair.side === 'new' && state.approver_device_id &&
          !['complete', 'consumed'].includes(state.status)) {
        const { mac_old, mac_new, verified_old, verified_new } = state.exchange;
        const stage = [state.status, !!mac_old, !!mac_new, !!verified_old, !!verified_new].join('/');
        if (stage !== pair.stage) {
          pair.stage = stage;
          pair.progressAt = Date.now();
        } else if (Date.now() - pair.progressAt >= 8000) {
          throw new VaultError('online_provider_stalled');
        }
      }
      return state;
    }

    // Only a server-authorized online exchange may progress without human SAS comparison.
    async progressOnline() {
      const pair = this.#pairing;
      requireValue(pair?.online, 'pairing_state_conflict');
      // Order the two writers even when both tabs are woken by the same push.
      // The source commits its MAC first, the receiver then verifies it before
      // the source verifies the response and publishes the wrapped secret.
      if (pair.side === 'new' && !pair.confirmed && !(await this.#pairState()).exchange.mac_old) {
        return 'waiting_for_peer';
      }
      if (!pair.confirmed) {
        if (!await this.sasDisplay()) return 'waiting_for_peer';
        requireValue(this.#pairing === pair, 'pairing_state_conflict');
        await this.confirmSas();
      }
      if (pair.side === 'old' && !(await this.#pairState()).exchange.verified_new) {
        return 'waiting_for_peer';
      }
      return this.advancePairing();
    }

    get onlinePairing() { return this.#pairing?.online === true; }

    sasDisplay() {
      return this.run(async () => {
        const state = await this.#pairState();
        if (['started', 'accepted'].includes(state.status)) return null;
        const pair = this.#pairing;
        if (!pair.material) {
          const exchanged = state.exchange;
          const pkOld = exchanged.pk_old_b64;
          requireValue(JSON.stringify(pair.start) === JSON.stringify(exchanged.start_payload) &&
            exchanged.pk_new_b64 === pair.start[6] && state.approver_device_id &&
            state.approver_device_id !== pair.device.device_id &&
            (pair.side === 'new' || (state.approver_device_id === this.#device.device_id &&
              pkOld === pair.ephemeral.public && exchanged.commitment === pair.committed)) &&
            await commitment(pkOld, pair.start) === exchanged.commitment, 'invalid_sas_commitment');
          pair.exchange = transcript(pair.start, state.approver_device_id, pkOld);
          const secret = await sasSharedSecret(pair.ephemeral.secret, pair.side === 'new' ? pkOld : pair.start[6]);
          try {
            pair.material = await sasMaterial(secret, pair.exchange);
          } finally {
            secret.fill(0);
          }
          pair.ephemeral = null;
        }
        return { digits: pair.material.digitCode, emoji: pair.material.symbols.slice() };
      });
    }

    confirmSas(code) {
      return this.run(async () => {
        const pair = this.#pairing;
        requireValue(pair?.material, 'sas_comparison_required');
        // Only the receiver proves knowledge of the provider's one-time code.
        // Never send a code-dependent verifier from the provider.
        if (pair.shortCode) {
          requireValue(typeof code === 'string' && /^[0-9]{6}$/.test(code), 'sas_comparison_required');
          pair.receiverProof = new Uint8Array([...pair.exchange, ...new TextEncoder().encode('bind-v1:' + code)]);
        }
        const ownMac = pair.side === 'new' ? pair.material.newMac : pair.material.oldMac;
        await this.#pairRequest(pair.sid, 'mac', { mac: await hmac(ownMac, pair.side === 'new' && pair.shortCode ? pair.receiverProof : pair.exchange) });
        pair.confirmed = true;
      });
    }

    advancePairing(beforeCommit = () => true) {
      return this.run(async () => {
        let state = await this.#pairState();
        const pair = this.#pairing;
        requireValue(pair.confirmed && pair.material, 'sas_comparison_required');
        const old = pair.side === 'old';
        if (!old && state.status === 'consumed') {
          this.#forgetPairing();
          const { pending_registration: pending, vmk_sealed: sealed } =
            await this.store.readSlots(this.uid, ['pending_registration', 'vmk_sealed']);
          const attached = await this.#attach(pair.device);
          return this.#resumeAttached(pair.device, attached, pair.existing ? sealed : pending?.sealed, pending);
        }
        const peerMac = state.exchange[old ? 'mac_new' : 'mac_old'];
        if (!peerMac) return 'waiting_for_peer';
        const peerKey = old ? pair.material.newMac : pair.material.oldMac;
        const binding = old && pair.shortCode;
        requireValue(await verifyMac(peerKey, binding ? pair.receiverProof : pair.exchange, peerMac),
          binding ? 'pair_wrong' : 'invalid_sas_mac');
        const ownFlag = old ? 'verified_old' : 'verified_new';
        if (!state.exchange[ownFlag]) {
          await this.#pairRequest(pair.sid, 'mac', { verified_peer_mac: peerMac });
          state = await this.#pairState();
        }
        if (!state.exchange.verified_new || !state.exchange.verified_old) return 'waiting_for_peer';
        if (old) {
          if (state.status !== 'complete' && state.status !== 'consumed') {
            await this.#refresh();
            this.#requireUnlocked();
            const delivery = {
              ...await sasDelivery(pair.material, this.#vmk, this.#epoch),
              ...await this.#certificate(pair.device, this.#vault.ssk)
            };
            if (!beforeCommit()) return 'cancelled';
            await this.#pairRequest(pair.sid, 'complete', delivery);
          }
          this.#forgetPairing();
          return 'delivered';
        }
        if (state.status !== 'complete') return 'waiting_for_delivery';
        const delivery = await this.#pairRequest(pair.sid, 'secret');
        const vmk = await openDelivery(pair.material, delivery);
        try {
          requireValue(vmk.length === 32 && vmk.some(byte => byte !== 0), 'invalid_vault_proof');
          const { device, existing } = pair;
          const sealed = await protectVMK(this.store, this.uid, device, vmk, delivery.vmk_epoch);
          if (!beforeCommit()) return 'cancelled';
          if (existing) {
            if (sealed) await this.store.writeSlots(this.uid, { vmk_sealed: sealed });
            await this.request('devices/' + encodeURIComponent(device.device_id) + '/confirm-unlock/', {
              unlock_token: delivery.unlock_token
            });
          } else {
            await this.store.writeSlots(this.uid, { pending_registration: {
              sid: pair.sid, vmk_storage_mode: device.vmk_storage_mode, device_id: device.device_id, sealed,
              vmk_epoch: delivery.vmk_epoch, ssk_version: delivery.ssk_version, ssk_signature: delivery.ssk_signature
            } });
            // Registration now owns recovery via pending_registration. A lost
            // response must not block reconnect on a redundant pairing cancel.
            if (pair.online) this.#forgetPairing();
            const result = await this.#register(device, delivery.unlock_token, delivery);
            requireValue(sameDevice(result.device, device));
          }
          this.#forgetPairing();
          const { vault: envelope } = await this.request('vault/?local_vmk_epoch=' + delivery.vmk_epoch);
          if (envelope.vmk_epoch !== delivery.vmk_epoch) {
            const pending = existing ? null : (await this.store.readSlots(this.uid, ['pending_registration'])).pending_registration;
            return this.#resumeAttached(device, {
              device, current_vmk_epoch: envelope.vmk_epoch, vault_version: envelope.vault_version, requires_vmk_unlock: false
            }, sealed, pending);
          }
          const vault = await openVault(this.uid, vmk, envelope);
          requireValue(vault.ssk.key_version === delivery.ssk_version && await C.verify(
            vault.ssk.public_spki, payload.device(this.uid, delivery.ssk_version, device), delivery.ssk_signature
          ), 'invalid_device_certificate');
          const bound = await protectVMK(this.store, this.uid, device, vmk, envelope.vmk_epoch, vault.master);
          if (!existing) await this.#promote(device, bound);
          else if (bound) await this.store.writeSlots(this.uid, { vmk_sealed: bound });
          // #setOpen awaits storage before copying vmk. Keep it alive until the copy is complete.
          return await this.#setOpen(vmk, envelope, vault);
        } finally {
          vmk.fill(0);
        }
      });
    }

    cancelPairing() {
      return this.run(async () => {
        const pair = this.#pairing;
        if (!pair) return;
        try {
          await this.#pairRequest(pair.sid, 'cancel', {});
        } catch (error) {
          if (error.code !== 'already_consumed') throw error;
        } finally {
          this.#forgetPairing();
        }
      });
    }

    #requireUnlocked() {
      requireValue(this.state === 'unlocked' && this.#vmk, 'device_vmk_locked');
    }

    async #refresh(scope) {
      this.#requireUnlocked();
      const response = await this.request('vault/?local_vmk_epoch=' + this.#epoch);
      if (scope) {
        requireValue(this.matchesRefreshScope(scope) && this.matchesRevokedSession(response.session_scope),
          'vault_session_changed');
      }
      if (response.vault.vmk_epoch === this.#epoch && response.vault.vault_version === this.#version) return;
      const local = (await this.store.readSlots(this.uid, ['vmk_sealed'])).vmk_sealed;
      const sameEpoch = response.vault.vmk_epoch === this.#epoch;
      if (sameEpoch) {
        const vmk = this.#vmk.slice();
        try {
          const vault = await openVault(this.uid, vmk, response.vault);
          checkMaster(vault.master, this.#vault.master);
          return await this.#setOpen(vmk, response.vault, vault);
        } finally {
          vmk.fill(0);
        }
      }
      if (scope) {
        // An interrupted refresh can already have sealed the new epoch.
        requireValue(local?.device_id === scope.device_id &&
          (local.epoch === scope.epoch || local.epoch === response.vault.vmk_epoch), 'vault_refresh_requires_unlock');
      }
      await this.#resumeAttached(this.#device, {
        device: this.#device, requires_vmk_unlock: false,
        current_vmk_epoch: response.vault.vmk_epoch, vault_version: response.vault.vault_version
      }, local, null, scope ? response : null);
      this.#requireUnlocked();
    }

    captureRefreshScope() {
      if (this.state !== 'unlocked' || !this.#sessionScope || !this.#device) return null;
      if (this.#sessionScope.device_id !== this.#device.device_id) return null;
      return { ...this.#sessionScope, epoch: this.#epoch };
    }

    matchesRefreshScope(scope) {
      return !!scope && this.matchesRevokedSession(scope) && this.#epoch === scope.epoch;
    }

    async refresh(scope) {
      // A vault.updated push can arrive before the HTTP response for our write.
      while (this.#operation) await this.#operation.catch(() => {});
      if (scope && !this.matchesRefreshScope(scope)) return false;
      return this.run(async () => {
        if (scope && !this.matchesRefreshScope(scope)) return false;
        await this.#refresh(scope);
        return true;
      });
    }

    messageTrust(peerId) {
      this.#requireUnlocked();
      if (String(peerId) === this.uid) return { current_master: { ...this.#vault.master } };
      const peer = this.#vault.trusted_peers[String(peerId)];
      return peer && structuredClone(peer);
    }

    messageDevice() {
      this.#requireUnlocked();
      return this.#device && { ...this.#device };
    }

    async messageRecipient(kind, ref) {
      this.#requireUnlocked();
      if (kind === 'device') {
        if (ref !== this.#device?.device_id) return null;
        return { privateKey: this.#device.encKey, publicSpki: this.#device.device_enc_public_spki };
      }
      const key = this.#vault.backup_keys[String(ref)];
      if (!key) return null;
      return {
        privateKey: await subtle().importKey('jwk', key.private_key, EC, false, ['deriveBits']),
        publicSpki: key.public_spki
      };
    }

    pinMessageMaster(peerId, master) {
      return this.run(async () => {
        const id = String(peerId);
        requireValue(id !== this.uid && master.is_active && Number.isSafeInteger(master.key_version) &&
          master.key_version > 0 && await C.fingerprint(master.public_spki) === master.fingerprint, 'sender_auth_failed');
        for (let attempt = 0; attempt < 2; attempt += 1) {
          await this.#refresh();
          const peer = this.#vault.trusted_peers[id] || {};
          const current = peer.current_master;
          if (current?.key_version === master.key_version) {
            requireValue(current.public_spki === master.public_spki && current.fingerprint === master.fingerprint,
              'sender_auth_failed');
            return;
          }
          requireValue(!current || current.key_version < master.key_version, 'sender_auth_failed');
          const history = { ...peer.historical_masters };
          if (current) history[String(current.key_version)] = current;
          const pinned = { key_version: master.key_version, public_spki: master.public_spki, fingerprint: master.fingerprint };
          const next = { ...this.#vault, trusted_peers: {
            ...this.#vault.trusted_peers, [id]: { ...peer, current_master: pinned, historical_masters: history }
          } };
          const envelope = await sealVault(this.uid, this.#vmk, next, this.#epoch, this.#version + 1);
          let result;
          try {
            result = await this.request('vault/', {
              expected_vault_version: this.#version, vault: await this.#withCompatSync(envelope, next)
            });
          } catch (cause) {
            if (attempt || cause.code !== 'vault_version_conflict') throw cause;
            continue;
          }
          requireValue(result.vault_version === envelope.vault_version);
          this.#vault = next;
          this.#version = envelope.vault_version;
          return;
        }
      });
    }

    #matchBackups(backups, history) {
      const imported = {};
      for (const record of backups) {
        const matches = this.store.compatibilityMatches(record, history);
        requireValue(matches.length, 'invalid_legacy_backup');
        for (const key of matches) imported[key.key_version] = { ...record, key_version: key.key_version };
      }
      return imported;
    }

    async #withCompatSync(envelope, vault, active) {
      if (active === undefined) active = (await this.history()).find(key => key.is_active) || null;
      const record = active && vault.legacy_identity_keys[active.key_version];
      if (!record?.private_key || record.identity_public_key !== active.identity_public_key ||
          record.key_fingerprint !== active.key_fingerprint) return envelope;
      const proof = [
        'ichat-vault-compat-sync-v1', Number(this.uid), active.key_version, active.identity_public_key,
        envelope.vault_version, envelope.vmk_epoch, await C.hexDigest(from64(envelope.ciphertext))
      ];
      return { ...envelope, compat_key_sync: await sign(await C.signingKey(vault.ssk.private_key), proof) };
    }

    async #installRotation(envelope, vault, vmk) {
      if (this.#device.vmk_storage_mode === 'persistent') {
        await this.#refresh();
        return;
      }
      await this.#setOpen(vmk, envelope, vault);
    }

    revokeDevice(deviceId, credentials = null) {
      return this.run(async () => {
        await this.#refresh();
        const status = await this.status({ rotation: true });
        requireValue(status.vault_version === this.#version, 'vault_version_conflict');
        if (!credentials) {
          const vault = this.#vault;
          const backup = await this.#backup(vault.ssk, status.next_versions.backup);
          const next = { ...vault, backup_keys: { ...vault.backup_keys, [backup.backup_epoch]: backup } };
          const envelope = await sealVault(this.uid, this.#vmk, next, this.#epoch, this.#version + 1);
          await this.request('vault/reset/', {
            tier: 'standard', device_id: deviceId, expected_vault_version: this.#version,
            vault: await this.#withCompatSync(envelope, next), backup_key: this.#publicKey(backup)
          });
          if (deviceId !== this.#device.device_id) await this.#refresh();
          return;
        }
        requireValue(deviceId !== this.#device.device_id, 'requires_other_device');
        const { existing, replacements } = credentials;
        const types = status.enabled_slots;
        const authenticators = types.filter(type => existing[type]);
        requireValue(authenticators.length && types.every(type => existing[type] || replacements[type]),
          'invalid_vault_proof');
        const primary = authenticators.includes(RECOVERY) ? RECOVERY : PIN;
        const other = authenticators.find(type => type !== primary);
        return this.#credential(primary, existing[primary], null, true, async context => {
          const verifiers = { [primary]: context.auth_verifier };
          if (other) {
            await this.#credential(other, existing[other], null, true, ({ auth_verifier }) => {
              verifiers[other] = auth_verifier;
            });
          }
          return this.#revokeCompromised(deviceId, status, context, primary, existing, replacements, verifiers);
        });
      });
    }

    async #revokeCompromised(deviceId, status, context, primary, existing, replacements, verifiers) {
      const { vault, msk, rootKey, result } = context;
      requireValue(result.vault.vault_version === this.#version, 'vault_version_conflict');
      const vmk = random(32);
      try {
        const { master } = vault;
        const masterKey = await C.signingKey(msk);
        const versions = status.next_versions;
        const [ssk, usk, compat] = await Promise.all([
          this.#subordinate('ssk', master, masterKey, versions.ssk),
          this.#subordinate('usk', master, masterKey, versions.usk),
          this.#newCompatibility(await this.history())
        ]);
        const backup = await this.#backup(ssk, versions.backup);
        const epoch = this.#epoch + 1;
        const next = { ...vault, ssk, usk, backup_keys: { ...vault.backup_keys, [backup.backup_epoch]: backup },
          legacy_identity_keys: { ...vault.legacy_identity_keys, [compat.key_version]: compat } };
        const envelope = await sealVault(this.uid, vmk, next, epoch, this.#version + 1);
        const devices = await this.#verifiedDevices(vault);
        requireValue(devices.some(device => device.device_id === deviceId), 'device_list_changed');
        const keep = devices.filter(device => device.device_id !== deviceId);
        const certificates = Object.fromEntries(await Promise.all(keep.map(async device =>
          [device.device_id, (await this.#certificate(device, ssk)).ssk_signature])));
        const wrappedSlots = Object.fromEntries(await Promise.all(status.enabled_slots.map(async type =>
          [type, await makeSlot(this.uid, type, existing[type] || replacements[type],
            status.slots[type].slot_version + 1, vmk, rootKey)])));
        const wrapped = {
          slots: wrappedSlots, vault: await this.#withCompatSync(envelope, next, compat),
          ssk: this.#publicKey(ssk), usk: this.#publicKey(usk),
          backup_key: this.#publicKey(backup), compat_key: this.#publicKey(compat), certificates,
          vmk_wraps: await this.#wrapForDevices(keep, epoch, vmk), revoke_device_id: deviceId
        };
        const slots = {};
        for (const type of status.enabled_slots) {
          const authType = existing[type] ? type : primary;
          const action = existing[type] ? 'update' : 'replace';
          const { proof } = await this.#slotProof(type, action, status.slots[type].slot_version, wrapped,
            authType, verifiers[authType], msk, master.key_version, wrappedSlots[type].auth_verifier);
          slots[type] = { action, proof, wrapped_payload: wrappedSlots[type] };
        }
        await this.request('vault/reset/', {
          ...wrapped, slots, tier: 'compromised_device', device_id: deviceId, expected_vault_version: this.#version
        });
        await this.#installRotation(envelope, next, vmk);
      } finally {
        vmk.fill(0);
      }
    }

    async #verifiedDevices(vault) {
      const { users } = await this.request('devices/lookup/?user_id=' + this.uid);
      const account = users.find(user => String(user.user_id) === this.uid);
      requireValue(account);
      const devices = (await this.listDevices()).filter(device => !device.is_revoked);
      for (const device of devices) {
        const known = account.devices.find(candidate => sameDevice({ ...candidate, vmk_storage_mode: device.vmk_storage_mode },
          device) && !candidate.is_revoked);
        const cert = known?.certificates.find(candidate => candidate.ssk_version === vault.ssk.key_version);
        requireValue(await C.verifyDevice(this.uid, device, cert, vault.master), 'invalid_device_certificate');
      }
      return devices;
    }

    async #wrapForDevices(devices, epoch, vmk) {
      const eligible = devices.filter(device => device.vmk_storage_mode === 'persistent' && !device.requires_fresh_unlock);
      return Object.fromEntries(await Promise.all(eligible.map(async device =>
        [device.device_id, await sealDeviceWrap(this.uid, epoch, this.#device, device, this.#device.encKey, vmk)])));
    }

    importCompatibilityBackup(record) {
      return this.run(async () => {
        await this.#refresh();
        const history = await this.history();
        const imported = this.#matchBackups([record], history);
        const next = { ...this.#vault, legacy_identity_keys: { ...this.#vault.legacy_identity_keys, ...imported } };
        const envelope = await sealVault(this.uid, this.#vmk, next, this.#epoch, this.#version + 1);
        const result = await this.request('vault/', {
          expected_vault_version: this.#version,
          vault: await this.#withCompatSync(envelope, next, history.find(key => key.is_active) || null)
        });
        requireValue(result.vault_version === envelope.vault_version);
        const vmk = this.#vmk.slice();
        try {
          await this.#setOpen(vmk, envelope, next);
        } finally {
          vmk.fill(0);
        }
      });
    }

    async #rotateCompatKeyUnlocked(imported = {}) {
      await this.#refresh();
      const history = await this.history();
      const version = Math.max(0, ...history.map(key => key.key_version)) + 1;
      const record = { ...await this.store.generateCompatibility(this.uid), key_version: version };
      const vault = { ...this.#vault, legacy_identity_keys: { ...this.#vault.legacy_identity_keys, ...imported, [version]: record } };
      const envelope = await sealVault(this.uid, this.#vmk, vault, this.#epoch, this.#version + 1);
      const result = await this.request('vault/rotate-compat-key/', {
        expected_vault_version: this.#version, vault: await this.#withCompatSync(envelope, vault, record),
        compat_key: this.#publicKey(record)
      });
      requireValue(result.key.key_version === version && result.vault_version === envelope.vault_version);
      const vmk = this.#vmk.slice();
      try {
        await this.#setOpen(vmk, envelope, vault);
      } finally {
        vmk.fill(0);
      }
      return result.key;
    }

    rotateCompatKey(imported = {}) {
      return this.run(() => this.#rotateCompatKeyUnlocked(imported));
    }

    ensureRoamingCompatKey() {
      return this.run(async () => {
        this.#requireUnlocked();
        if (this.#hasActiveRoamingCompat) {
          return { rotated: false, activeKeyVersion: this.#activeCompatVersion };
        }
        await this.#refresh();
        if (this.#hasActiveRoamingCompat) {
          return { rotated: false, activeKeyVersion: this.#activeCompatVersion };
        }
        try {
          const key = await this.#rotateCompatKeyUnlocked();
          return { rotated: true, activeKeyVersion: key.key_version };
        } catch (error) {
          if (error.code !== 'vault_version_conflict') throw error;
          await this.#refresh();
          if (this.#hasActiveRoamingCompat) {
            return { rotated: false, activeKeyVersion: this.#activeCompatVersion };
          }
          throw error;
        }
      });
    }

    async #slotProof(type, action, current, wrapped, authType, authVerifier, msk, masterVersion,
      verifier = action === 'disable' ? wrapped.recovery_key.auth_verifier : wrapped.auth_verifier) {
      const { challenge_nonce } = await this.request('vault/challenge/', { purpose: 'slot-update' });
      const proof = {
        auth_slot_type: authType, auth_verifier: authVerifier, challenge_nonce,
        msk_signature: await sign(await C.signingKey(msk), await payload.slot(
          this.uid, masterVersion, type, action, current, current + 1, verifier, wrapped, challenge_nonce
        ))
      };
      return {
        expected_vault_version: this.#version, slot_type: type, action, current_slot_version: current,
        new_slot_version: current + 1, proof, wrapped_payload: wrapped
      };
    }

    changeSlot(type, credential, authType, authCredential) {
      return this.run(async () => {
        await this.#refresh();
        return this.#credential(authType, authCredential, null, true, async (
          { status, result, vmk, vault, rootKey, msk, auth_verifier }
        ) => {
          requireValue(result.vault.vault_version === this.#version, 'vault_version_conflict');
          const existing = status.slots[type];
          const action = existing ? 'update' : 'add';
          const version = existing?.slot_version ?? status.pin_slot_version;
          const wrapped = await makeSlot(this.uid, type, credential, version + 1, vmk, rootKey);
          return this.request('vault/slots/', await this.#slotProof(
            type, action, version, wrapped, authType, auth_verifier, msk, vault.master.key_version
          ));
        });
      });
    }

    disablePin(recovery) {
      return this.run(async () => {
        await this.#refresh();
        return this.#credential(RECOVERY, recovery, null, true, async (
          { status, result, vault, msk, auth_verifier }
        ) => {
          requireValue(status.slots[PIN], 'slot_unavailable');
          requireValue(result.vault.vault_version === this.#version, 'vault_version_conflict');
          const vmk = random(32);
          const rootKey = random(32);
          try {
            const epoch = result.vault.vmk_epoch + 1;
            const backup = await this.#backup(vault.ssk, Math.max(0, ...Object.keys(vault.backup_keys).map(Number)) + 1);
            const nextVault = { ...vault, backup_keys: { ...vault.backup_keys, [backup.backup_epoch]: backup } };
            const wraps = await this.#wrapForDevices(await this.#verifiedDevices(vault), epoch, vmk);
            const envelope = await sealVault(this.uid, vmk, nextVault, epoch, this.#version + 1);
            const wrapped = {
              recovery_key: await makeSlot(this.uid, RECOVERY, recovery, status.slots[RECOVERY].slot_version + 1, vmk, rootKey),
              root_envelope: await sealRoot(this.uid, rootKey, msk, result.root_envelope.root_version, result.root_envelope.root_wrap_version + 1),
              backup_key: this.#publicKey(backup), vault: await this.#withCompatSync(envelope, nextVault), vmk_wraps: wraps
            };
            const sealed = await protectVMK(this.store, this.uid, this.#device, vmk, epoch, vault.master);
            const changed = await this.request('vault/slots/', await this.#slotProof(
              PIN, 'disable', status.slots[PIN].slot_version, wrapped, RECOVERY, auth_verifier, msk, vault.master.key_version
            ));
            requireValue(changed.vmk_epoch === epoch && changed.vault_version === envelope.vault_version);
            if (sealed) {
              sealed.needsAck = true;
              await this.store.writeSlots(this.uid, { vmk_sealed: sealed });
              await this.#ack(this.#device, envelope);
              delete sealed.needsAck;
              await this.store.writeSlots(this.uid, { vmk_sealed: sealed });
            }
            await this.#setOpen(vmk, envelope, nextVault);
            return changed;
          } finally {
            vmk.fill(0);
            rootKey.fill(0);
          }
        });
      });
    }

    async signPeerTrust(peerId, peerFingerprint) {
      this.#requireUnlocked();
      requireValue(/^[0-9A-F]{64}$/.test(peerFingerprint), 'invalid_master_fingerprint');
      const { usk } = this.#vault;
      return {
        usk_version: usk.key_version, peer_user_id: Number(peerId), peer_msk_fingerprint: peerFingerprint,
        signature: await sign(await C.signingKey(usk.private_key), payload.trust(this.uid, usk.key_version, peerId, peerFingerprint))
      };
    }

    bindSessionScope(scope) {
      if (String(scope?.user_id) === this.uid && /^[a-f0-9]{64}$/.test(scope.session_digest)) {
        this.#sessionScope = scope;
      }
    }

    matchesRevokedSession(scope) {
      return String(scope?.user_id) === this.uid && scope.session_digest === this.#sessionScope?.session_digest &&
        scope.device_id === this.#sessionScope?.device_id &&
        (!this.#device || scope.device_id === this.#device.device_id);
    }

    async discardRevokedSession(scope) {
      if (scope && !this.matchesRevokedSession(scope)) return;
      this.#revoked = true;
      this.state = 'unbound';
      while (this.#operation) await this.#operation.catch(() => {});
      this.#clearMemory();
      this.#forgetPairing();
      this.#device = null;
      this.#sessionScope = null;
      this.state = 'unbound';
      if (scope?.device_invalidated && scope.device_id) {
        await this.store.discardRevokedDevice(this.uid, scope.device_id);
      }
    }

    async logout(mode = 'normal') {
      while (this.#operation) await this.#operation.catch(() => {});
      return this.run(async () => {
        await this.store.clearAccountKeys(this.uid, mode);
        if (mode === 'public' && root.iChatAndroidKeyStore?.remove) await root.iChatAndroidKeyStore.remove(this.uid);
        this.#forgetPairing();
        this.#clearMemory();
        this.#device = null;
        this.state = 'unbound';
      });
    }
  }

  root.iChatKeyVault = {};
  const api = root.iChatKeyVault;
  androidBridge();
  function current() {
    const client = clients.get(root.iChatKeyManager?.accountId());
    return client?.state === 'unlocked' ? client : null;
  }

  function forAccount(uid) {
    const key = String(uid);
    if (!clients.has(key)) clients.set(key, new Client(key));
    return clients.get(key);
  }

  Object.assign(api, {
    PIN, RECOVERY, EMOJI, VaultError, encodeRecovery, decodeRecovery, validatePin, deriveCredential,
    slotAAD, vaultAAD, rootAAD, sealVault, openVault, sealRoot, openRoot, startPayload, transcript,
    commitment, sasSharedSecret, sasMaterial, sasDelivery, openDelivery, hmac, verifyMac, storageMode, sealDeviceWrap, openDeviceWrap,
    Client, current, forAccount, isAndroidHost, sealPendingBackup, openPendingBackup,
    managed: uid => ['v3_enrolled_compat', 'v3_enforced'].includes(clients.get(String(uid))?.accountMode),
    generateRecovery: () => {
      const entropy = random(32);
      try {
        return encodeRecovery(entropy);
      } finally {
        entropy.fill(0);
      }
    }
  });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window === 'undefined' ? globalThis : window);
