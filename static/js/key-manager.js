(function () {
  const ALGORITHM = 'ECDH-P256';
  const STORAGE_PREFIX = 'ichat_identity_key:';
  const DB_NAME = 'ichat-e2ee-keys';
  const DB_VERSION = 2;
  const KEY_STORE = 'identity_private_keys';
  const PENDING_BACKUP_PREFIX = 'ichat_identity_key_pending_backup:';

  function currentUserId() {
    const script = document.getElementById('ichat-key-manager-script') || document.currentScript;
    return script ? script.dataset.currentUserId : null;
  }

  function storageKey(userId) {
    return `${STORAGE_PREFIX}${userId}`;
  }

  function pendingBackupKey(userId) {
    return `${PENDING_BACKUP_PREFIX}${userId}`;
  }

  function privateKeyStoreKey(userId, keyVersion = null) {
    return keyVersion ? `${userId}:v${keyVersion}` : String(userId);
  }

  // T21: the pending backup carries the PRIVATE KEY JWK. On desktop builds
  // (Electron) it is encrypted with the OS-level safeStorage bridge before
  // it ever touches storage; the web fallback keeps the tab-scoped
  // sessionStorage behaviour and warns loudly (M4 replaces it entirely).
  function desktopSecureStorage() {
    return window.iChatDesktop && window.iChatDesktop.secureStorage ? window.iChatDesktop.secureStorage : null;
  }

  async function rememberPendingBackup(record) {
    if (!record || !record.private_key) return;
    const serialized = JSON.stringify(record);
    const bridge = desktopSecureStorage();
    const isDesktop = !!window.iChatDesktop; // T21: desktop builds NEVER write plaintext keys
    if (bridge && (await bridge.isAvailable())) {
      const cipher = await bridge.encrypt(serialized);
      // Keyed by the CURRENT account (T21 P2 fix): importing another user's
      // backup can never be exported as this user's key.
      sessionStorage.setItem(pendingBackupKey(currentUserId()), 'enc:' + cipher);
      return;
    }
    if (isDesktop) {
      // OS encryption unavailable on a desktop build: do NOT persist the
      // private key AND invalidate any stale pending backup - otherwise a
      // later export would return the WRONG identity after recovery.
      sessionStorage.removeItem(pendingBackupKey(currentUserId()));
      console.warn('[KeyManager] safeStorage unavailable - pending key backup NOT persisted (desktop build).');
      return;
    }
    // Web fallback: tab-scoped session storage (cleared when the tab closes);
    // documented limitation, replaced by the M4 KeyStore contract.
    sessionStorage.setItem(pendingBackupKey(currentUserId()), serialized);
    console.warn('[KeyManager] Pending key backup stored WITHOUT encryption (web mode).');
  }

  async function loadPendingBackup(userId) {
    const raw = sessionStorage.getItem(pendingBackupKey(userId));
    if (!raw) return null;
    if (raw.startsWith('enc:')) {
      const bridge = desktopSecureStorage();
      if (!bridge) return null; // encrypted blob without the bridge cannot be read
      try {
        const plain = await bridge.decrypt(raw.slice(4));
        return JSON.parse(plain);
      } catch (error) {
        console.warn('Ignoring undecryptable pending key backup.', error);
        return null;
      }
    }
    try {
      return JSON.parse(raw); // legacy plaintext (tab-scoped)
    } catch (error) {
      return null;
    }
  }

  function idbRequest(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  function idbTransaction(tx) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  function openKeyDb() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = event => {
        const db = request.result;
        if (!db.objectStoreNames.contains(KEY_STORE)) {
          db.createObjectStore(KEY_STORE);
        } else if (event.oldVersion === 1) {
          const store = request.transaction.objectStore(KEY_STORE);
          const cursorRequest = store.openCursor();
          cursorRequest.onsuccess = () => {
            const cursor = cursorRequest.result;
            if (!cursor) return;
            const match = typeof cursor.key === 'string' && /^(\d+)(?::v([1-9]\d*))?$/.exec(cursor.key);
            if (match) {
              store.put(cursor.value, accountKey(match[1], `legacy:${match[2] ? 'v' + match[2] : 'unversioned'}`));
            }
            cursor.continue();
          };
        }
      };
      request.onsuccess = () => {
        request.result.onversionchange = () => request.result.close();
        resolve(request.result);
      };
      request.onerror = () => reject(request.error);
    });
  }

  const accountKey = (uid, slot) => `u:${uid}:${slot}`;

  async function withStore(mode, callback) {
    const db = await openKeyDb();
    try {
      const tx = db.transaction(KEY_STORE, mode);
      const done = idbTransaction(tx);
      // Observe transaction failures even when the request fails first.
      done.catch(() => {});
      const result = await callback(tx.objectStore(KEY_STORE));
      await done;
      return result;
    } finally {
      db.close();
    }
  }

  const readSlots = (uid, slots) => withStore('readonly', async store => Object.fromEntries(
    await Promise.all(slots.map(async slot => [slot, await idbRequest(store.get(accountKey(uid, slot)))]))
  ));

  function writeSlots(uid, entries, remove = []) {
    return withStore('readwrite', store => {
      for (const slot of remove) store.delete(accountKey(uid, slot));
      for (const [slot, value] of Object.entries(entries)) store.put(value, accountKey(uid, slot));
    });
  }

  function discardRevokedDevice(uid, deviceId) {
    return withStore('readwrite', async store => {
      const [device, pending, sealed] = await Promise.all(['device', 'pending_registration', 'vmk_sealed'].map(
        slot => idbRequest(store.get(accountKey(uid, slot)))
      ));
      if ((sealed?.device_id ?? device?.device_id) === deviceId) {
        store.delete(accountKey(uid, 'vmk_sealed'));
      }
      if (pending?.device_id === deviceId) {
        store.put({ ...pending, sealed: null }, accountKey(uid, 'pending_registration'));
      }
    });
  }

  function clearRevokedDeviceSlots(uid, deviceId, { pending = false } = {}) {
    return withStore('readwrite', async store => {
      if (pending) {
        const [pendingDevice, pendingRegistration] = await Promise.all(
          ['pending_device', 'pending_registration'].map(slot => idbRequest(store.get(accountKey(uid, slot))))
        );
        if (pendingDevice?.device_id === deviceId) {
          for (const slot of ['pending_device', 'pending_device_enc', 'pending_device_sign']) {
            store.delete(accountKey(uid, slot));
          }
        }
        if (pendingRegistration?.device_id === deviceId) {
          store.delete(accountKey(uid, 'pending_registration'));
        }
        return;
      }
      const [device, sealed] = await Promise.all(
        ['device', 'vmk_sealed'].map(slot => idbRequest(store.get(accountKey(uid, slot))))
      );
      if (device?.device_id === deviceId) {
        for (const slot of ['device', 'device_enc', 'device_sign']) {
          store.delete(accountKey(uid, slot));
        }
      }
      if ((sealed?.device_id ?? device?.device_id) === deviceId) {
        store.delete(accountKey(uid, 'vmk_sealed'));
      }
    });
  }

  function installSlot(uid, slot, value) {
    return withStore('readwrite', store => new Promise((resolve, reject) => {
      const key = accountKey(uid, slot);
      const request = store.get(key);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        if (request.result !== undefined) return resolve(request.result);
        store.add(value, key);
        resolve(value);
      };
    }));
  }

  async function savePrivateKey(userId, privateKey, versions = [], makeCurrent = true) {
    const db = await openKeyDb();
    try {
      const tx = db.transaction(KEY_STORE, 'readwrite');
      const store = tx.objectStore(KEY_STORE);
      if (makeCurrent) store.put(privateKey, privateKeyStoreKey(userId));
      for (const version of versions) {
        store.put(privateKey, privateKeyStoreKey(userId, version));
        store.put(privateKey, accountKey(userId, `legacy:v${version}`));
      }
      await idbTransaction(tx);
    } finally {
      db.close();
    }
  }

  async function loadPrivateKey(userId, keyVersion = null) {
    return withStore('readonly', async store => {
      const requests = [store.get(privateKeyStoreKey(userId, keyVersion))];
      if (keyVersion) requests.unshift(store.get(accountKey(userId, `legacy:v${keyVersion}`)));
      const keys = await Promise.all(requests.map(idbRequest));
      return keys.find(Boolean) || null;
    });
  }

  async function importPrivateKey(privateKeyJwk, extractable) {
    return window.crypto.subtle.importKey(
      'jwk',
      privateKeyJwk,
      { name: 'ECDH', namedCurve: 'P-256' },
      !!extractable,
      ['deriveBits']
    );
  }

  function arrayBufferToBase64(buffer) {
    let binary = '';
    for (const byte of new Uint8Array(buffer)) {
      binary += String.fromCharCode(byte);
    }
    return btoa(binary);
  }

  function getCookie(name) {
    for (const rawCookie of document.cookie.split(';')) {
      const cookie = rawCookie.trim();
      if (cookie.startsWith(`${name}=`)) {
        return decodeURIComponent(cookie.slice(name.length + 1));
      }
    }
    return '';
  }

  async function fingerprint(publicKeySpki) {
    const digest = await window.crypto.subtle.digest('SHA-256', publicKeySpki);
    return Array.from(new Uint8Array(digest))
      .map(byte => byte.toString(16).padStart(2, '0'))
      .join('')
      .toUpperCase();
  }

  async function generateRecord(userId) {
    const keyPair = await window.crypto.subtle.generateKey(
      { name: 'ECDH', namedCurve: 'P-256' },
      true,
      ['deriveKey', 'deriveBits']
    );
    const publicKey = await window.crypto.subtle.exportKey('jwk', keyPair.publicKey);
    const privateKeyJwk = await window.crypto.subtle.exportKey('jwk', keyPair.privateKey);
    const publicKeySpki = await window.crypto.subtle.exportKey('spki', keyPair.publicKey);
    await savePrivateKey(userId, await importPrivateKey(privateKeyJwk, false));
    const backupRecord = {
      format_version: 1,
      user_id: String(userId),
      algorithm: ALGORITHM,
      private_key: privateKeyJwk,
      public_key: publicKey,
      identity_public_key: arrayBufferToBase64(publicKeySpki),
      key_fingerprint: await fingerprint(publicKeySpki),
      saved_at: new Date().toISOString()
    };
    await rememberPendingBackup(backupRecord);
    const record = { ...backupRecord };
    delete record.private_key;
    return record;
  }

  function loadRecord(userId) {
    const raw = localStorage.getItem(storageKey(userId));
    if (!raw) return null;
    try {
      const record = JSON.parse(raw);
      return record.user_id === String(userId) ? record : null;
    } catch (error) {
      console.warn('Ignoring invalid local E2EE key record.', error);
      return null;
    }
  }

  function saveRecord(record) {
    const persisted = { ...record };
    delete persisted.private_key;
    localStorage.setItem(storageKey(record.user_id), JSON.stringify(persisted));
    localStorage.removeItem('ichat_ecdh_private_key');
    localStorage.removeItem('ichat_ecdh_public_key');
  }

  async function migrateLegacyPrivateKey(record) {
    if (!record || !record.private_key) return record;
    const privateKey = await importPrivateKey(record.private_key, false);
    await savePrivateKey(record.user_id, privateKey);
    await rememberPendingBackup(record);
    delete record.private_key;
    saveRecord(record);
    return record;
  }

  async function requestPublicKeyRegistration(record, initialOnly) {
    const response = await fetch('/api/keys/upload/', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...window.iChatAuthenticatedE2EE?.capabilityHeaders,
        'X-CSRFToken': getCookie('csrftoken')
      },
      body: JSON.stringify({
        identity_public_key: record.identity_public_key,
        key_fingerprint: record.key_fingerprint,
        algorithm: record.algorithm,
        initial_only: initialOnly
      })
    });
    if (initialOnly && response.status === 409) {
      throw new Error('This account already has an encryption key. Import its matching backup.');
    }
    if (!response.ok) {
      throw new Error(`Public-key registration failed (${response.status}).`);
    }
    const payload = await response.json();
    return payload.key;
  }

  async function uploadPublicKey(record, initialOnly = false) {
    const privateKey = await loadPrivateKey(record.user_id);
    const key = await requestPublicKeyRegistration(record, initialOnly);
    record.key_version = key.key_version;
    if (privateKey) {
      await savePrivateKey(record.user_id, privateKey, [record.key_version]);
    }
    saveRecord(record);
    return record;
  }

  async function fetchServerKey(userId, keyVersion = null) {
    const suffix = keyVersion === null ? '' : `${encodeURIComponent(keyVersion)}/`;
    const response = await fetch(`/api/keys/${encodeURIComponent(userId)}/${suffix}`, {
      cache: 'no-store', headers: window.iChatAuthenticatedE2EE?.capabilityHeaders
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`Unable to check server key (${response.status}).`);
    const payload = await response.json();
    return payload.key || null;
  }

  async function hasServerKey(userId) {
    const response = await fetch(`/api/keys/${encodeURIComponent(userId)}/`, {
      headers: window.iChatAuthenticatedE2EE?.capabilityHeaders
    });
    if (response.status === 404) return false;
    if (!response.ok) throw new Error(`Unable to check server key (${response.status}).`);
    return true;
  }

  async function initialize() {
    const userId = currentUserId();
    if (!userId) throw new Error('Current user ID is unavailable.');

    let record = loadRecord(userId);
    if (!record) {
      const serverHasKey = await hasServerKey(userId);
      if (serverHasKey) {
        window.dispatchEvent(new CustomEvent('ichat:key-missing'));
        throw new Error('Local private key is missing. Import your key backup to decrypt existing messages.');
      }
      record = await generateRecord(userId);
      saveRecord(record);
      return uploadPublicKey(record, true);
    }
    record = await migrateLegacyPrivateKey(record);
    const privateKey = await loadPrivateKey(userId);
    if (!privateKey) {
      window.dispatchEvent(new CustomEvent('ichat:key-missing'));
      throw new Error('Local private key is missing. Import your key backup to decrypt existing messages.');
    }

    const activeKey = await fetchServerKey(userId);
    if (!activeKey) {
      return uploadPublicKey(record, true);
    }

    if (activeKey.identity_public_key === record.identity_public_key) {
      record.key_version = activeKey.key_version;
      await savePrivateKey(userId, privateKey, [record.key_version]);
      saveRecord(record);
      return record;
    }

    if (record.key_version) {
      const historicalKey = await fetchServerKey(userId, record.key_version);
      if (historicalKey && historicalKey.identity_public_key === record.identity_public_key) {
        await savePrivateKey(userId, privateKey, [record.key_version]);
        return record;
      }
    }

    window.dispatchEvent(new CustomEvent('ichat:key-missing'));
    throw new Error('Local private key does not match the server encryption identity. Import the matching key backup or rotate keys explicitly.');
  }

  async function exportBackup() {
    const userId = currentUserId();
    const record = loadRecord(userId);
    const pendingBackup = await loadPendingBackup(userId);
    if (!pendingBackup && (!record || !record.private_key)) {
      throw new Error('This device stores its private key as non-extractable. A JSON backup can only be exported immediately after key creation, import, or legacy migration.');
    }
    const backupRecord = pendingBackup || record;
    const blob = new Blob([JSON.stringify(backupRecord, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `ichat-e2ee-key-backup-${userId}.json`;
    link.click();
    URL.revokeObjectURL(url);
    sessionStorage.removeItem(pendingBackupKey(userId));
  }

  async function readCompatibilityBackup(file, userId = currentUserId()) {
    const record = JSON.parse(await file.text());
    if (
      record.format_version !== 1 ||
      record.user_id !== String(userId) ||
      record.algorithm !== ALGORITHM ||
      !record.private_key ||
      !record.public_key ||
      !record.identity_public_key ||
      !record.key_fingerprint
    ) {
      throw new Error('This backup is invalid or belongs to another account.');
    }
    const privateKey = await importPrivateKey(record.private_key, false);
    const importedPublicKey = await window.crypto.subtle.importKey(
      'jwk',
      record.public_key,
      { name: 'ECDH', namedCurve: 'P-256' },
      true,
      []
    );
    const publicKeySpki = await window.crypto.subtle.exportKey('spki', importedPublicKey);
    const calculatedFingerprint = await fingerprint(publicKeySpki);
    if (
      record.private_key.x !== record.public_key.x ||
      record.private_key.y !== record.public_key.y ||
      record.identity_public_key !== arrayBufferToBase64(publicKeySpki) ||
      record.key_fingerprint !== calculatedFingerprint ||
      !await matchesHandle(privateKey, record)
    ) {
      throw new Error('This backup contains mismatched key material.');
    }
    return { record, privateKey };
  }

  function compatibilityMatches(record, history) {
    return history.filter(key =>
      String(key.user_id) === record.user_id
      && key.algorithm === ALGORITHM
      && Number.isSafeInteger(key.key_version) && key.key_version > 0
      && key.identity_public_key === record.identity_public_key
      && key.key_fingerprint === record.key_fingerprint
    );
  }

  async function importBackup(file) {
    const userId = currentUserId();
    const { record, privateKey } = await readCompatibilityBackup(file, userId);
    const response = await fetch('/api/keys/fingerprints/', {
      cache: 'no-store', headers: window.iChatAuthenticatedE2EE?.capabilityHeaders
    });
    if (!response.ok) throw new Error('Unable to check this account’s key history.');
    const history = await response.json();
    if (String(history.user_id) !== String(userId) || !Array.isArray(history.keys)) {
      throw new Error('Invalid encryption key history.');
    }
    let matches = compatibilityMatches(record, history.keys);
    const vault = window.iChatKeyVault?.current();
    if (vault) {
      if (!matches.length) throw new Error('This backup does not match a registered key for this account.');
      return vault.rotateCompatKey(
        Object.fromEntries(matches.map(key => [key.key_version, { ...record, key_version: key.key_version }]))
      );
    }
    if (window.iChatKeyVault?.managed(userId)) throw new Error('Unlock the key vault before importing a backup.');
    if (!matches.length) {
      if (history.keys.length) throw new Error('This backup does not match a registered key for this account.');
      matches = [await requestPublicKeyRegistration(record, true)];
    }
    const restoredKey = matches.find(key => key.is_active) ||
      matches.reduce((latest, key) => key.key_version > latest.key_version ? key : latest);
    record.key_version = restoredKey.key_version;
    const current = loadRecord(userId);
    const preserveCurrent = !restoredKey.is_active && current && current.key_version
      && current.identity_public_key !== record.identity_public_key
      && await loadPrivateKey(userId, current.key_version);
    await savePrivateKey(userId, privateKey, matches.map(key => key.key_version), !preserveCurrent);
    if (preserveCurrent) return current;

    await rememberPendingBackup(record);
    delete record.private_key;
    saveRecord(record);
    return record;
  }

  // Prove a non-extractable handle matches the exact account history using a
  // fresh ECDH peer. Neither this check nor the schema upgrade exports a key.
  async function matchesHandle(privateKey, record) {
    const crypto = window.iChatCrossSigning;
    const subtle = window.crypto.subtle;
    const curve = { name: 'ECDH', namedCurve: 'P-256' };
    const spki = record.identity_public_key;
    if (await crypto.fingerprint(spki) !== record.key_fingerprint) return false;
    const publicKey = await subtle.importKey('spki', crypto.from64(spki), curve, false, []);
    const probe = await subtle.generateKey(curve, false, ['deriveBits']);
    const [actual, expected] = await Promise.all([
      subtle.deriveBits({ name: 'ECDH', public: probe.publicKey }, privateKey, 256),
      subtle.deriveBits({ name: 'ECDH', public: publicKey }, probe.privateKey, 256)
    ]);
    const left = new Uint8Array(actual);
    const right = new Uint8Array(expected);
    try {
      // ECDH returns X only. The full SPKI match is established by the local
      // public record or the signed-in account's existing version slot.
      return left.every((byte, index) => byte === right[index]);
    } finally {
      left.fill(0);
      right.fill(0);
    }
  }

  async function migrateCompatibility(userId, history, { preview = false } = {}) {
    if (preview && !history.length) return { path: 'new' };
    const localRecord = loadRecord(userId);
    const known = preview ? localRecord : await migrateLegacyPrivateKey(localRecord);
    const inlineBackup = preview && known?.private_key ? known : null;
    const main = inlineBackup ? await importPrivateKey(inlineBackup.private_key, false) : await loadPrivateKey(userId);
    const pending = inlineBackup || await loadPendingBackup(userId);
    const roaming = {};
    const matchedMain = new Set();
    if (main) {
      const retained = preview ? main : await installSlot(userId, 'legacy:unversioned', main);
      for (const key of history) {
        if (known && key.identity_public_key === known.identity_public_key &&
            key.key_fingerprint === known.key_fingerprint && await matchesHandle(main, key)) {
          matchedMain.add(key.key_version);
          if (!preview && !await loadPrivateKey(userId, key.key_version)) {
            await savePrivateKey(userId, main, [key.key_version], false);
          }
        }
      }
      if (!preview && matchedMain.size && await matchesHandle(retained, known)) {
        await installSlot(userId, 'legacy:unversioned_versions', [...matchedMain]);
      }
    }
    if (pending?.private_key) {
      const handle = await importPrivateKey(pending.private_key, false);
      for (const key of history) {
        if (key.identity_public_key === pending.identity_public_key && key.key_fingerprint === pending.key_fingerprint &&
            await matchesHandle(handle, key)) {
          if (!preview && !await loadPrivateKey(userId, key.key_version)) {
            await savePrivateKey(userId, handle, [key.key_version], false);
          }
          roaming[key.key_version] = { ...pending, key_version: key.key_version };
        }
      }
    }
    const active = history.find(key => key.is_active);
    const activeHandle = active && await loadPrivateKey(userId, active.key_version);
    const activeMatchesVersion = !!activeHandle && await matchesHandle(activeHandle, active);
    const activeUsable = !!active && (activeMatchesVersion ||
      (preview && (matchedMain.has(active.key_version) || !!roaming[active.key_version])));
    if (!preview && activeUsable) await installCompatibility(userId, active);
    let path = 'new';
    if (history.length) {
      if (!activeUsable) path = 'c';
      else path = matchedMain.size || roaming[active.key_version] ? 'a' : 'b';
    }
    return { active: activeUsable ? active : null, roaming, path };
  }

  async function generateCompatibility(userId) {
    const subtle = window.crypto.subtle;
    const pair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const spki = await subtle.exportKey('spki', pair.publicKey);
    return {
      format_version: 1, user_id: String(userId), algorithm: ALGORITHM,
      public_key: await subtle.exportKey('jwk', pair.publicKey),
      private_key: await subtle.exportKey('jwk', pair.privateKey),
      identity_public_key: arrayBufferToBase64(spki), key_fingerprint: await fingerprint(spki),
      saved_at: new Date().toISOString()
    };
  }

  async function installCompatibility(userId, active, roaming = {}) {
    const entries = {};
    for (const [version, record] of Object.entries(roaming)) {
      if (!/^[1-9]\d*$/.test(version) || record.user_id !== String(userId) || !record.private_key) continue;
      const privateKey = await importPrivateKey(record.private_key, false);
      if (!await matchesHandle(privateKey, record)) throw new Error('Invalid Vault compatibility key');
      entries[`legacy:v${version}`] = privateKey;
    }
    await writeSlots(userId, entries);
    if (!active) return;
    const privateKey = await loadPrivateKey(userId, active.key_version);
    if (!privateKey || !await matchesHandle(privateKey, active)) return;
    await savePrivateKey(userId, privateKey, [active.key_version]);
    saveRecord({ ...active, user_id: String(userId), algorithm: ALGORITHM });
  }

  async function clearAccountKeys(userId, mode) {
    if (mode === 'switch') return;
    if (mode === 'normal') {
      // Pending registration may still need its device handles after logout.
      const pending = (await readSlots(userId, ['pending_registration'])).pending_registration;
      await writeSlots(userId, pending ? { pending_registration: { ...pending, sealed: null } } : {}, ['vmk_sealed']);
      return;
    }
    if (mode !== 'public') throw new Error('Unknown key cleanup mode');
    await withStore('readwrite', store => {
      const request = store.openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        const key = cursor.key;
        if (typeof key === 'string' && (key === String(userId) ||
            key.startsWith(`${userId}:v`) || key.startsWith(accountKey(userId, '')))) cursor.delete();
        cursor.continue();
      };
    });
    localStorage.removeItem(storageKey(userId));
    sessionStorage.removeItem(pendingBackupKey(userId));
    for (let index = localStorage.length - 1; index >= 0; index--) {
      const key = localStorage.key(index);
      if (key?.startsWith(accountKey(userId, 'ichat_peer_identity:'))) localStorage.removeItem(key);
    }
  }

  window.iChatKeyManager = {
    initialize,
    exportBackup,
    importBackup,
    readCompatibilityBackup,
    compatibilityMatches,
    resetIdentityKey: async () => {
      const userId = currentUserId();
      if (!userId) throw new Error('Current user ID is unavailable.');
      if (window.iChatKeyVault?.current()) return window.iChatKeyVault.current().rotateCompatKey();
      if (window.iChatKeyVault?.managed(userId)) throw new Error('Unlock the key vault before rotating keys.');
      const record = await generateRecord(userId);
      saveRecord(record);
      return uploadPublicKey(record);
    },
    uploadCurrentRecord: () => {
      const record = loadRecord(currentUserId());
      if (!record) throw new Error('No local private key is available to upload.');
      if (window.iChatKeyVault?.managed(record.user_id)) return record;
      return uploadPublicKey(record, true);
    },
    loadCurrentRecord: () => loadRecord(currentUserId()),
    getCurrentPrivateKey: keyVersion => loadPrivateKey(currentUserId(), keyVersion),
    refreshCompatibilitySender: async () => {
      const uid = currentUserId();
      const active = await fetchServerKey(uid);
      if (active) {
        await installCompatibility(uid, active);
        if (loadRecord(uid)?.key_version === active.key_version && await loadPrivateKey(uid, active.key_version)) return;
      }
      throw Object.assign(new Error('The active compatibility key is missing on this device.'), {
        code: 'sender_key_changed', status: 409,
      });
    },
    accountId: currentUserId,
    discardRevokedDevice,
    clearRevokedDeviceSlots,
    getUnversionedFileKey: async () => {
      const slots = await readSlots(currentUserId(), ['legacy:unversioned', 'legacy:unversioned_versions']);
      return { key: slots['legacy:unversioned'], versions: slots['legacy:unversioned_versions'] || [] };
    },
    readSlots, writeSlots, installSlot, migrateCompatibility, generateCompatibility, installCompatibility, clearAccountKeys
  };
})();

