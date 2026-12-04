(function (root) {
  'use strict';

  const curve = { name: 'ECDSA', namedCurve: 'P-256' };
  const signatureAlgorithm = { name: 'ECDSA', hash: 'SHA-256' };
  const subtle = () => root.crypto.subtle;
  const utf8 = value => new TextEncoder().encode(value);
  const canonical = value => utf8(JSON.stringify(value));
  const bytes = value => value instanceof Uint8Array ? value : new Uint8Array(value);

  function b64(value) {
    const input = bytes(value);
    let binary = '';
    for (let offset = 0; offset < input.length; offset += 8192) {
      binary += String.fromCharCode(...input.subarray(offset, offset + 8192));
    }
    return btoa(binary);
  }

  function from64(value, length) {
    if (typeof value !== 'string') throw new TypeError('Expected canonical Base64');
    const decoded = Uint8Array.from(atob(value), char => char.charCodeAt(0));
    if (b64(decoded) !== value || (length !== undefined && decoded.length !== length)) {
      throw new Error('Invalid canonical Base64');
    }
    return decoded;
  }

  const digest = async value => bytes(await subtle().digest('SHA-256', value));
  const hexDigest = async value => Array.from(await digest(value), byte => byte.toString(16).padStart(2, '0')).join('');
  const fingerprint = async spki => (await hexDigest(from64(spki))).toUpperCase();

  function number(value) {
    const integer = Number(value);
    if (!Number.isSafeInteger(integer) || integer < 0 || value === null || value === '') {
      throw new TypeError('Invalid integer in signature payload');
    }
    return integer;
  }

  const payload = {
    subordinate: (kind, uid, masterFingerprint, version, spki) => [
      `ichat-cs-${kind}-v1`, number(uid), masterFingerprint, number(version), spki
    ],
    device: (uid, version, device) => [
      'ichat-cs-device-v1', number(uid), number(version), device.device_id,
      device.device_enc_public_spki, device.device_sign_public_spki
    ],
    backup: (uid, version, epoch, spki) => [
      'ichat-cs-backup-v1', number(uid), number(version), number(epoch), spki
    ],
    trust: (uid, version, peerId, peerFingerprint) => [
      'ichat-cs-trust-v1', number(uid), number(version), number(peerId), peerFingerprint
    ],
    attach: (uid, id, nonce) => ['ichat-attach-session-v1', number(uid), id, nonce],
    register: async (uid, device, token) => [
      'ichat-register-device-v1', number(uid), device.device_id, device.device_enc_public_spki,
      device.device_sign_public_spki, await hexDigest(utf8(token))
    ],
    ack: (uid, id, epoch, version) => ['ichat-vmk-ack-v1', number(uid), id, number(epoch), number(version)],
    slot: async (uid, masterVersion, type, action, current, next, verifier, wrapped, nonce) => [
      'ichat-slot-update-v1', number(uid), number(masterVersion), type, action, number(current), number(next),
      await hexDigest(from64(verifier, 32)), await hexDigest(canonical(wrapped)), nonce
    ],
    deviceWrap: (uid, epoch, sender, target) => [
      'ichat-vmk-wrap-device-v1', number(uid), number(epoch), sender, target
    ]
  };

  function signingKey(jwk) {
    return subtle().importKey('jwk', jwk, curve, false, ['sign']);
  }

  async function sign(key, array) {
    const signature = bytes(await subtle().sign(signatureAlgorithm, key, canonical(array)));
    if (signature.length !== 64) throw new Error('Expected an IEEE P1363 signature');
    return b64(signature);
  }

  async function verify(spki, array, signature) {
    try {
      const key = await subtle().importKey('spki', from64(spki), curve, false, ['verify']);
      return await subtle().verify(signatureAlgorithm, key, from64(signature, 64), canonical(array));
    } catch (_) {
      return false;
    }
  }

  async function verifyDevice(uid, device, cert, master) {
    if (!device || device.is_revoked || !cert || !master ||
        master.key_version !== cert.master_key_version || master.public_spki !== cert.master_public_spki ||
        await fingerprint(master.public_spki) !== cert.master_fingerprint) return false;
    return await verify(master.public_spki, payload.subordinate(
      'ssk', uid, cert.master_fingerprint, cert.ssk_version, cert.ssk_public_spki
    ), cert.master_signature) && await verify(
      cert.ssk_public_spki, payload.device(uid, cert.ssk_version, device), cert.ssk_signature
    );
  }

  root.iChatCrossSigning = {
    utf8, canonical, bytes, b64, from64, digest, hexDigest, fingerprint,
    payload, signingKey, sign, verify, verifyDevice
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = root.iChatCrossSigning;
})(typeof window === 'undefined' ? globalThis : window);
