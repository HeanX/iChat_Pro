(function () {
  'use strict';

  const panel = document.getElementById('key-vault-dialog');
  const manager = window.iChatKeyManager;
  const vault = window.iChatKeyVault;
  if (!panel || !manager || !vault) return;

  const client = vault.forAccount(manager.accountId());
  const logoutScope = {
    expected_user_id: String(manager.accountId()), expected_session_digest: panel.dataset.sessionDigest || ''
  };
  const online = panel.dataset.onlineSync === 'true';
  const mandatory = panel.dataset.mandatory === 'true';
  const forms = Object.fromEntries([...panel.querySelectorAll('[data-vault-view]')].map(view => [view.dataset.vaultView, view]));
  const find = selector => panel.querySelector(selector);
  const button = name => find('[data-vault-action="' + name + '"]');
  const status = find('#key-vault-status');
  const t = (key, ...args) => (window.t?.('vault_' + key) || key).replace(/%[sd]/g, () => args.shift() ?? '');
  const locked = () => !['legacy_v2', 'unlocked'].includes(client.state);
  const canPreview = () => online && connected && locked() && !signingOut;
  const blocked = () => locked() || (mandatory && client.state === 'legacy_v2');
  let busy = false;
  let syncTimer;
  let syncing = false;
  let manual = false;
  let since = 0;
  let retries = 0;
  let transientFailures = 0;
  let retryStartup = false;
  let resumeConnect = false;
  function retryDelay(error) {
    return error.status === 429 ? 30000 : Math.min(15000, 1000 * 2 ** Math.min(transientFailures++, 4));
  }
  function transientSyncError(error) {
    return ['TypeError', 'AbortError', 'TimeoutError', 'NetworkError'].includes(error.name) ||
      error.status === 408 || error.status === 429 || error.status >= 500;
  }
  let serving = false;
  let releaseEnrollment;

  // Only one tab can own the ephemeral enrollment key. Followers re-read
  // IndexedDB after the leader finishes, or take over if that tab closes.
  async function claimEnrollment() {
    if (releaseEnrollment || !navigator.locks) return true;
    return new Promise((resolve, reject) => {
      navigator.locks.request('ichat-online:' + client.uid, { ifAvailable: true }, lock => {
        if (!lock) return resolve(false);
        return new Promise(release => {
          releaseEnrollment = () => { releaseEnrollment = undefined; release(); };
          resolve(true);
        });
      }).catch(reject);
    });
  }
  let showing;
  let connection;
  let connected = false;
  let ready;
  let waitForUnlock;
  let pairId;
  let pairConfirmed = false;
  let receivingPair = false;
  let bindingCode = '';
  let pendingCode = '';
  let pollingPair = false;
  let cancelRequested = false;
  let progressDeadline = 0;
  let lastProgress;
  let pairDeadline;
  let countdownTimer;
  const codeInput = find('[data-vault-code]');
  function renderCode() {
    const cells = forms.pair.querySelectorAll('b');
    cells.forEach((cell, i) => {
      cell.textContent = codeInput.value[i] || '';
      cell.dataset.active = String(i === Math.min(codeInput.selectionStart ?? codeInput.value.length, 5));
    });
  }
  codeInput.addEventListener('input', () => {
    codeInput.value = codeInput.value.replace(/[^0-9]/g, '').slice(0, 6);
    renderCode();
  });
  for (const name of ['keyup', 'click', 'focus']) codeInput.addEventListener(name, renderCode);

  function mode(camera) {
    find('[data-bind-keypad]').hidden = camera;
    find('[data-bind-scanner]').hidden = !camera;
    button('digits').setAttribute('aria-pressed', String(!camera));
    button('scan').setAttribute('aria-pressed', String(camera));
    if (!camera) qr?.stop();
  }

  function countdown() {
    const seconds = Math.max(0, Math.ceil((pairDeadline - Date.now()) / 1000));
    const clock = [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, '0')).join(':');
    find('[data-bind-time]').textContent = t('expires_in', clock);
    if (seconds) countdownTimer = setTimeout(countdown, 1000);
    else if (!busy) void action(updatePair);
  }
  const qr = window.iChatBindingQR;
  function clearBinding() {
    progressDeadline = 0;
    lastProgress = undefined;
    qr?.stop();
    clearTimeout(countdownTimer);
    pendingCode = bindingCode = '';
    codeInput.value = '';
    renderCode();
    find('[data-vault-sas-digits]').textContent = '';
    find('[data-bind-qr]').width = 0;
    clearTimeout(pairTimer);
    pairId = null;
  }
  let pairTimer;
  let pinTimer;
  let pinState;
  let recoveryKey;
  let selectedDevice;
  let disablePin;
  let signingOut = false;
  let resetting = false;
  let revokeDeferred;
  let setupBackups = [];
  let pendingVaultUpdate;
  let vaultUpdatePaused = false;
  let compatSyncInFlight;

  const localizedErrors = new Set([
    'invalid_pin_format', 'weak_pin', 'invalid_recovery_key', 'invalid_vault_proof', 'pin_locked', 'pin_frozen',
    'pairing_device_conflict', 'rate_limited', 'pairing_not_found', 'slot_unavailable', 'pairing_expired', 'pairing_cancelled', 'invalid_sas_mac', 'vault_version_conflict',
    'invalid_password', 'invalid_legacy_backup', 'device_list_changed', 'requires_other_device',
    'android_keystore_unavailable'
  ]);

  function setStatus(message = '', tone = '') {
    status.textContent = message;
    if (message && tone) status.dataset.tone = tone;
    else delete status.dataset.tone;
  }

  function resetPasswordToggles() {
    for (const toggle of panel.querySelectorAll('[data-vault-pw-toggle]')) {
      const wrap = toggle.parentElement;
      const input = wrap?.querySelector('input');
      if (input) input.type = 'password';
      toggle.setAttribute('aria-pressed', 'false');
      toggle.textContent = t('show');
    }
  }

  function view(name, message = '', tone = '') {
    if (showing === 'pair' && name !== 'pair') clearBinding();
    panel.dataset.screen = showing = name;
    const title = find('#key-vault-title');
    const titles = {
      manage: 'manage_vault', pin: disablePin ? 'pin_disable' : client.enabledSlots?.includes(vault.PIN) ? 'pin_change' : 'pin_enable',
      reminder: 'backup_pending', backup: 'recovery', revoke: 'manage_device', tier2: 'tier2', root: 'reset_confirm',
      'root-warning': 'reset_confirm', setup: 'create', unlock: 'backup_title'
    };
    const titleKey = titles[name] || 'title';
    title.dataset.i18n = 'vault_' + titleKey;
    title.textContent = t(titleKey);
    const subtitle = find('#key-vault-subtitle');
    if (subtitle) {
      const subs = {
        manage: 'manage_sub',
        pin: disablePin ? 'pin_disable_sub' : client.enabledSlots?.includes(vault.PIN) ? 'pin_change_sub' : 'pin_enable_sub',
        revoke: 'revoke_sub',
        'root-warning': 'root_warning_sub'
      };
      const subKey = subs[name];
      subtitle.hidden = !subKey;
      if (subKey) {
        subtitle.dataset.i18n = 'vault_' + subKey;
        subtitle.textContent = t(subKey);
      } else {
        subtitle.textContent = '';
      }
    }
    const body = find('#key-vault-body');
    if (body) body.scrollTop = 0;
    panel.scrollTop = 0;
    resetPasswordToggles();
    for (const [id, element] of Object.entries(forms)) element.hidden = id !== name;
    setStatus(message, tone);
    button('close').hidden = (blocked() && !canPreview()) || name === 'pair' || name === 'backup';
    if (name !== 'pair') clearTimeout(pairTimer);
    if (name !== 'unlock') clearTimeout(pinTimer);
    if (!panel.open) panel.showModal();
  }

  function setField(form, selector, enabled) {
    const group = form.querySelector(selector);
    group.hidden = !enabled;
    const input = group.querySelector('input, select');
    input.disabled = !enabled;
    if (input.tagName === 'INPUT' && input.type !== 'file') input.required = enabled;
    if (!enabled && input.tagName === 'INPUT') input.value = '';
  }

  function showRecovery(form, forceNew = false) {
    if (forceNew || !recoveryKey) recoveryKey = vault.generateRecovery();
    form.querySelector('[data-vault-recovery]').textContent = recoveryKey;
  }

  function confirmedRecovery(value) {
    const key = vault.decodeRecovery(value);
    try {
      const canonical = vault.encodeRecovery(key);
      if (canonical !== recoveryKey) throw new vault.VaultError('invalid_recovery_key');
      return canonical;
    } finally {
      key.fill(0);
    }
  }

  function updatePinStatus() {
    clearTimeout(pinTimer);
    const fields = forms.unlock.elements;
    const forPin = fields.credential_type.value === vault.PIN;
    const seconds = Math.max(0, Math.ceil((Date.parse(pinState?.locked_until) - Date.now()) / 1000)) || 0;
    const unavailable = !fields.credential_type.value || (forPin && (!pinState || pinState.frozen || seconds));
    find('[data-bind-credential]').textContent = t(forPin ? 'pin' : 'recovery');
    fields.credential.inputMode = forPin ? 'numeric' : 'text';
    fields.credential.pattern = forPin ? '[0-9]{8}' : '';
    if (!forPin) fields.credential.removeAttribute('pattern');
    forms.unlock.querySelector('button[type="submit"]').disabled = busy || !!unavailable;
    forms.unlock.querySelector('[data-vault-pin-status]').textContent = !forPin || !pinState ? '' :
      pinState.frozen ? t('pin_frozen') : seconds ? t('pin_countdown', seconds, pinState.attempts_remaining) :
      t('pin_remaining', pinState.attempts_remaining);
    if (seconds && forPin && showing === 'unlock') pinTimer = setTimeout(updatePinStatus, 1000);
  }

  function configureUnlock(info) {
    const { credential_type: selected, credential } = forms.unlock.elements;
    find('[data-bind-method]').hidden = info.enabled_slots?.length === 1;
    pinState = info.slots?.[vault.PIN];
    for (const option of selected.options) option.disabled = !info.enabled_slots?.includes(option.value);
    if (!selected.value || selected.selectedOptions[0]?.disabled) selected.value = vault.RECOVERY;
    credential.value = '';
    updatePinStatus();
  }

  function deviceLabel(device) {
    return device.device_name || t('device_fallback', device.device_id.slice(-8));
  }

  function updateCompatStatus() {
    const el = find('[data-vault-compat-status]');
    if (!el || typeof client.compatSyncStatus !== 'function') return;
    const info = client.compatSyncStatus();
    el.hidden = !info.activeKeyVersion;
    if (el.hidden) return;
    el.dataset.synced = String(info.hasActiveRoamingKey);
    find('[data-vault-sync-summary]').textContent = info.hasActiveRoamingKey
      ? t('compat_synced')
      : t('compat_unsynced');
    const desc = find('[data-vault-sync-desc]');
    if (desc) {
      desc.textContent = info.hasActiveRoamingKey
        ? t('compat_synced_desc')
        : t('compat_unsynced_desc');
    }
    const gap = find('[data-vault-history-gap]');
    gap.hidden = !client.missingVersions?.length;
    gap.textContent = gap.hidden ? '' : t('history_gap');
  }

  function syncRoamingCompat() {
    if (signingOut || client.state !== 'unlocked' || typeof client.ensureRoamingCompatKey !== 'function') {
      return Promise.resolve(null);
    }
    if (client.compatSyncStatus?.().hasActiveRoamingKey) return Promise.resolve(null);
    if (compatSyncInFlight) return compatSyncInFlight;
    compatSyncInFlight = client.ensureRoamingCompatKey().then(result => {
      updateCompatStatus();
      if (result?.rotated) {
        window.dispatchEvent(new CustomEvent('ichat:vault-compat-synced', { detail: result }));
      }
      return result;
    }).catch(error => {
      console.warn('[KeyVaultUI] Auto-sync roaming compatibility key failed:', error);
      window.showToast?.(t('operation_failed'));
      return null;
    }).finally(() => {
      compatSyncInFlight = undefined;
    });
    return compatSyncInFlight;
  }

  async function manage(message, tone = message ? 'success' : '') {
    await client.status();
    const devices = await client.listDevices();
    const list = find('[data-vault-device-list]');
    list.replaceChildren();
    const visible = devices.filter(item => !item.is_revoked).sort((a, b) => Number(!!b.is_current) - Number(!!a.is_current));
    find('[data-device-count]').textContent = String(visible.length);
    for (const device of visible) {
      const row = document.createElement('li');
      row.dataset.current = String(!!device.is_current);
      const label = deviceLabel(device);
      const mark = document.createElement('span');
      mark.className = 'vault-platform';
      mark.setAttribute('aria-hidden', 'true');
      const icon = /android|iphone|mobile/i.test(label) ? 'Smartphone' : /ipad|tablet/i.test(label) ? 'Tablet' : 'Monitor';
      if (window.lucide?.createElement && window.lucide[icon]) mark.append(window.lucide.createElement(window.lucide[icon]));
      const details = document.createElement('span');
      details.className = 'vault-device-info';
      const name = document.createElement('strong');
      name.textContent = label;
      details.append(name);
      if (device.is_current) {
        const badge = document.createElement('span');
        badge.className = 'vault-current';
        badge.textContent = t('current_device');
        details.append(badge);
      }
      const meta = document.createElement('small');
      meta.dataset.active = String(!!device.is_active);
      meta.textContent = [t(device.vmk_storage_mode), t(device.is_active ? 'active' : 'inactive')].join(' · ');
      details.append(meta);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = t('manage_device');
      remove.setAttribute('aria-label', t('manage_device') + ' ' + label);
      remove.addEventListener('click', () => void action(() => {
        selectedDevice = device;
        for (const heading of panel.querySelectorAll('[data-vault-target]')) heading.textContent = deviceLabel(device);
        button('tier2').disabled = !!device.is_current;
        view('revoke', device.is_current ? t('requires_other_device') : '', device.is_current ? 'info' : '');
      }));
      row.append(mark, details, remove);
      list.append(row);
    }
    const hasPin = client.enabledSlots.includes(vault.PIN);
    button('pin-change').hidden = button('pin-disable').hidden = !hasPin;
    button('pin-enable').hidden = hasPin;
    updateCompatStatus();
    view('manage', message, tone);
  }

  // A single timer drives both sides. WS wakes it early, polling also covers
  // the settings page and changes missed while a WebView was suspended.
  function wake(delay = 0) {
    if (!online || signingOut) return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(syncStep, delay);
  }

  function previewStatus() {
    if (!online) return;
    for (const label of document.querySelectorAll('[data-key-status]')) {
      label.textContent = t(client.onlineEligible && !manual ? 'preview' : 'preview_manual');
    }
  }

  async function syncStep() {
    if (signingOut || syncing) return;
    if (busy || compatSyncInFlight || showing === 'pair') return wake(1000);
    if (!connected) {
      if (retryStartup && !connection) await action(clicks.retry);
      return;
    }
    // A committed registration disables new offers, even if its local
    // recovery was interrupted between status() and opening the vault.
    const receive = canPreview() && (client.onlineEligible || resumeConnect) &&
      !manual && (!showing || showing === 'online');
    if (!receive && client.state !== 'unlocked') return;
    syncing = true;
    let delay = 20000;
    try {
      if (!client.onlinePairing) {
        if (receive) {
          if (!await claimEnrollment()) { delay = 1200; return; }
          // A sibling tab might already have finished enrollment.
          resumeConnect = true;
          await client.connect();
          resumeConnect = false;
          if (client.state === 'unlocked') return finish();
          if (!client.onlineEligible) {
            manual = true;
            previewStatus();
            if (panel.open) await openState();
            return;
          }
          await client.startPairing(true);
          if (client.state === 'unlocked') return finish();
          since = Date.now();
        } else {
          if (showing === 'pair') return;
          const { offers, stale } = await client.onlineOffers();
          if (stale) {
            await client.refresh(client.captureRefreshScope());
            updateCompatStatus();
            window.dispatchEvent(new CustomEvent('ichat:vault-compat-synced', { detail: {} }));
          }
          if (!offers.length || signingOut || busy) return;
          await client.acceptPairing(offers[0], true);
          serving = true;
          since = Date.now();
        }
      }
      if (!client.onlinePairing || signingOut) return;
      if (Date.now() - since > (serving ? 30000 : 90000)) {
        await client.cancelPairing();
        serving = false;
        delay = 1000;
        return;
      }
      const result = await client.progressOnline();
      transientFailures = 0;
      retries = 0;
      if (result === 'unlocked') return finish();
      if (result === 'delivered') {
        serving = false;
        window.showToast?.(t('online_sent'));
        delay = 1000;
        return;
      }
      if (receive && result === 'waiting_for_delivery') setStatus(t('online_busy'), 'info');
      delay = serving || result === 'waiting_for_delivery' ? 550 : 2500;
    } catch (error) {
      if (error.code === 'device_revoked') return void vault.onDeviceRevoked();
      if (error.code === 'vault_refresh_requires_unlock') return window.location.reload();
      console.warn('[OnlineSync]', error.code || error.name);
      if (error.code === 'vault_operation_in_progress') { delay = 750; return; }
      if (client.onlinePairing) await client.cancelPairing().catch(() => {});
      serving = false;
      // Re-enter through connect() to check for a committed registration
      // or expired approval. Network outages never opt a user into manual mode.
      if (transientSyncError(error)) {
        delay = retryDelay(error);
        if (receive) releaseEnrollment?.();
        return;
      }
      if (receive && ['online_provider_stalled', 'pairing_cancelled', 'pairing_expired'].includes(error.code)) {
        delay = 500;
        return;
      }
      delay = 3000;
      if (receive && ++retries >= 3) {
        manual = true;
        previewStatus();
        if (panel.open) {
          await openState().catch(() => view('retry'));
          setStatus(t('operation_failed'), 'error');
        }
      }
    } finally {
      if (manual || signingOut || !locked()) releaseEnrollment?.();
      syncing = false;
      wake(delay);
    }
  }

  async function openState() {
    if (online && locked() && client.onlineEligible && !manual) {
      view('online', t('online_wait'), 'info');
      wake();
      return;
    }
    if (client.state === 'legacy_v2') {
      view('setup');
      showRecovery(forms.setup);
      const path = await client.migrationPreview();
      find('[data-vault-migration]').textContent = t('migration_' + (path || 'new'));
      find('[data-vault-migration-import]').hidden = path === 'new';
      return;
    }
    if (client.state === 'unlocked') return manage();
    const info = await client.status();
    view('unlock');
    configureUnlock(info);
    if (info.enabled_slots?.includes(vault.RECOVERY)) {
      forms.unlock.elements.credential_type.value = vault.RECOVERY;
      updatePinStatus();
    }
    if (online) button('online').hidden = !client.onlineEligible;
  }

  function clearInputs() {
    for (const form of Object.values(forms)) if (form.tagName === 'FORM') form.reset();
    setupBackups = [];
    clearBinding();
    recoveryKey = undefined;
    for (const output of panel.querySelectorAll('[data-vault-recovery], [data-vault-sas-digits]')) {
      output.textContent = '';
    }
    setField(forms.setup, '[data-vault-setup-pin]', true);
  }

  function finish() {
    clearTimeout(pinTimer);
    clearTimeout(pairTimer);
    showing = null;
    releaseEnrollment?.();
    clearInputs();
    panel.close();
    if (!blocked()) {
      ready?.(client.state);
      ready = undefined;
      waitForUnlock = undefined;
      window.dispatchEvent(new Event(client.state === 'unlocked' ? 'ichat:vault-unlocked' : 'ichat:vault-ready'));
      if (client.state === 'unlocked') {
        void syncRoamingCompat();
        wake();
      }
    }
  }

  async function action(work) {
    if (busy || signingOut) return;
    busy = true;
    const controls = [...panel.querySelectorAll('button:not(:disabled)')];
    // Disabling between pointerdown and pointerup suppresses the click.
    for (const control of controls) {
      if (work === updatePair && ['pair-match', 'pair-cancel', 'digits', 'scan'].includes(control.dataset.vaultAction)) continue;
      control.disabled = true;
    }
    panel.setAttribute('aria-busy', 'true');
    try {
      await work();
    } catch (error) {
      if (error.code === 'device_revoked') {
        void vault.onDeviceRevoked();
        return;
      }
      if (!panel.open) view('retry');
      setStatus(t(localizedErrors.has(error.code) ? error.code : 'operation_failed'), 'error');
      if (['invalid_vault_proof', 'pin_locked', 'pin_frozen'].includes(error.code) && showing === 'unlock') {
        try {
          pinState = (await client.status()).slots?.[vault.PIN];
        } catch (refreshError) {
          if (refreshError.code === 'device_revoked') void vault.onDeviceRevoked();
        }
      }
      if (['pair_wrong', 'pairing_expired', 'pairing_cancelled', 'manual_pair_stalled'].includes(error.code) && showing === 'pair') {
        clearTimeout(pairTimer);
        pairId = null;
        const message = error.code === 'pair_wrong' ? t('pair_wrong') : status.textContent;
        await client.cancelPairing().catch(() => {});
        if (receivingPair) {
          clearBinding();
          view('pair-error', ['pairing_cancelled', 'manual_pair_stalled'].includes(error.code) ? t('bind_ended') : message, 'error');
        } else {
          await openState().catch(() => view('retry'));
          setStatus(message, 'error');
        }
      }
    } finally {
      controls.forEach(control => { control.disabled = false; });
      button('tier2').disabled = !!selectedDevice?.is_current;
      button('pair-match').disabled = pairConfirmed || !receivingPair || !!pendingCode;
      button('scan').disabled = !!pendingCode;
      find('[data-vault-code]').readOnly = !!pendingCode;
      panel.removeAttribute('aria-busy');
      busy = false;
      if (showing === 'unlock') updatePinStatus();
    }
  }

  function pairPoll() {
    clearTimeout(pairTimer);
    if (showing === 'pair') pairTimer = setTimeout(() => {
      if (busy) pairPoll();
      else void action(updatePair);
    }, 1400);
  }

  async function showPair(id, isNew) {
    clearBinding();
    pairId = id;
    pairConfirmed = false;
    receivingPair = isNew;
    pairDeadline = Date.now() + 300000;
    find('[data-vault-code-entry]').hidden = !isNew;
    find('[data-bind-provider]').hidden = isNew;
    button('pair-match').hidden = !isNew;
    mode(false);
    view('pair');
    button('pair-cancel').disabled = false;
    if (!isNew) {
      let n;
      do { n = window.crypto.getRandomValues(new Uint32Array(1))[0]; } while (n >= 4294000000);
      bindingCode = String(n % 1000000).padStart(6, '0');
      find('[data-vault-sas-digits]').textContent = bindingCode;
      countdown();
      qr?.draw(find('[data-bind-qr]'), bindingCode);
    } else {
      button('pair-match').disabled = false;
      button('scan').disabled = false;
      button('digits').disabled = false;
      codeInput.readOnly = false;
      codeInput.focus?.();
    }
    await updatePair();
  }

  async function updatePair() {
    pollingPair = true;
    try {
      if (Date.now() >= pairDeadline) throw new vault.VaultError('pairing_expired');
      if (progressDeadline && Date.now() >= progressDeadline) throw new vault.VaultError('manual_pair_stalled');
      if (!receivingPair && !pairId) {
        pairId = await client.acceptManualRequest();
        if (!pairId || cancelRequested) return;
      }
      if (!pairConfirmed) {
        // Poll even before submission to detect cancellation. The code can
        // arrive while the status request is pending.
        if (!await client.sasDisplay() || cancelRequested) return;
        if (receivingPair && !pendingCode) return;
        await client.confirmSas(receivingPair ? pendingCode : bindingCode);
        if (cancelRequested) return;
        pairConfirmed = true;
      }
      const result = await client.advancePairing(() => {
        if (cancelRequested) return false;
        // Registration or delivery is about to commit. It can no longer be cancelled.
        button('pair-cancel').disabled = true;
        return true;
      });
      if (cancelRequested) return;
      if (result === 'unlocked') return finish();
      if (result === 'delivered') {
        forms.manage.reset();
        return manage(t('pair_delivered'));
      }
      if (result === 'attached_locked') return openState();
      if (receivingPair) {
        if (result !== lastProgress) {
          lastProgress = result;
          progressDeadline = Date.now() + 15000;
        }
        setStatus(t('pair_wait_delivery'), 'info');
      }
    } catch (error) {
      if (!cancelRequested || error.code === 'device_revoked') throw error;
    } finally {
      pollingPair = false;
      if (cancelRequested) {
        cancelRequested = false;
        await clicks['pair-cancel']();
      } else if (showing === 'pair') pairPoll();
    }
  }

  function pinSettings(disable) {
    disablePin = disable;
    forms.pin.reset();
    setField(forms.pin, '[data-vault-new-pin]', !disable);
    find('[data-vault-pin-warning]').hidden = !disable;
    view('pin');
  }

  function configureTier2() {
    const form = forms.tier2;
    const hasPin = client.enabledSlots.includes(vault.PIN);
    const missing = hasPin ? form.elements.missing.value : '';
    setField(form, '[data-vault-existing-pin]', hasPin && missing !== vault.PIN);
    setField(form, '[data-vault-existing-recovery]', missing !== vault.RECOVERY);
    setField(form, '[data-vault-replacement-pin]', missing === vault.PIN);
    setField(form, '[data-vault-replacement-recovery]', missing === vault.RECOVERY);
    if (missing === vault.RECOVERY) showRecovery(form, true);
    else {
      recoveryKey = undefined;
      form.querySelector('[data-vault-recovery]').textContent = '';
    }
  }

  // Only a per-account reminder survives reload. Never store the recovery text.
  const pendingKey = 'ichat:backup-pending:' + client.uid;
  function pendingBackup() {
    try { return localStorage.getItem(pendingKey) === '1'; }
    catch { return showing === 'backup'; }
  }
  function markPending(pending) {
    try {
      if (pending) localStorage.setItem(pendingKey, '1');
      else localStorage.removeItem(pendingKey);
    } catch { /* Storage may be unavailable in a private WebView. */ }
  }

  function startConnection() {
    if (!connection) connection = client.connect().catch(error => {
      retryStartup = online && transientSyncError(error);
      if (retryStartup) wake(retryDelay(error));
      throw error;
    }).then(async state => {
      retryStartup = false;
      if (online && state === 'legacy_v2') {
        const recovery = vault.generateRecovery();
        try {
          await client.initialize(recovery);
          markPending(true);
          view('backup');
          forms.backup.querySelector('[data-vault-recovery]').textContent = recovery;
        } catch (error) {
          // Two first logins can race. Only the committed vault is authoritative.
          if (error.code !== 'vault_already_initialized') throw error;
          await client.connect();
        }
        state = client.state;
      }
      connected = true;
      if (state === 'unlocked' && pendingBackup() && !panel.open) view('reminder');
      // beforeChat may reconnect after the eager startup failed, before
      // the retry timer fires. A leftover retry dialog blocks syncStep.
      if (showing === 'retry' && !busy) {
        showing = null;
        panel.close();
      }
      wake();
      return state;
    }).catch(error => {
      connection = undefined;
      throw error;
    });
    return connection;
  }

  async function signOut(mode, url) {
    if (signingOut) return;
    if (showing === 'backup' && !window.confirm(t('leave_backup'))) return;
    if (online && showing !== 'backup' && mode === 'normal' && client.state === 'unlocked') {
      let otherActive = false;
      try {
        const devices = await client.listDevices();
        otherActive = devices.some(d => !d.is_current && !d.is_revoked && d.is_active);
      } catch { /* Fall back to a warning when device status is unavailable. */ }
      if (!window.confirm(t(otherActive ? 'logout_unlock' : 'logout_single'))) return;
    }
    signingOut = true;
    window.dispatchEvent(new Event('ichat:session-leaving'));
    vault.cancelVaultUpdate();
    try {
      const csrf = /(?:^|;\s*)csrftoken=([^;]+)/.exec(document.cookie);
      const response = await window.fetch(url, {
        method: 'POST', credentials: 'same-origin', redirect: 'error',
        body: new URLSearchParams({
          ...logoutScope, mode,
          csrfmiddlewaretoken: csrf ? decodeURIComponent(csrf[1]) :
            find('input[name="csrfmiddlewaretoken"]')?.value || ''
        })
      });
      const result = await response.json();
      if ((response.status === 409 && result.error === 'session_mismatch') ||
          (response.status === 403 && result.error === 'device_revoked')) {
        window.dispatchEvent(new Event('ichat:session-ended'));
        clearInputs();
        vault.stopChat?.();
        await client.discardRevokedSession();
        window.location.replace(panel.dataset.loginUrl);
        return;
      }
      if (!response.ok || !result.redirect_url) throw new vault.VaultError('logout_failed');
      window.dispatchEvent(new Event('ichat:session-ended'));
      try {
        await client.logout(mode);
        if (mode === 'public') markPending(false);
      } finally {
        clearInputs();
        window.location.assign(result.redirect_url);
      }
    } catch (error) {
      signingOut = false;
      window.dispatchEvent(new Event('ichat:session-kept'));
      throw error;
    }
  }

  async function chooseUnlockPath(next) {
    manual = true;
    while (syncing) await new Promise(resolve => setTimeout(resolve, 50));
    resumeConnect = false;
    if (client.state === 'unlocked') return finish();
    if (client.onlinePairing) await client.cancelPairing();
    releaseEnrollment?.();
    await next();
  }

  const clicks = {
    close: () => {
      if (['pair', 'backup'].includes(showing)) return;
      if (canPreview()) {
        clearTimeout(pinTimer);
        clearInputs();
        showing = null;
        panel.close();
        manual = false;
        retries = 0;
        previewStatus();
        wake();
      } else if (!blocked()) finish();
    },
    saved: () => {
      markPending(false);
      finish();
    },
    'backup-confirmed': () => {
      markPending(false);
      finish();
    },
    'secure-device': () => manage(),
    copy: async () => {
      await navigator.clipboard.writeText(forms.backup.querySelector('[data-vault-recovery]').textContent);
      setStatus(t('copied'), 'success');
    },
    manual: () => chooseUnlockPath(clicks['pair-start']),
    online: async () => {
      manual = false;
      retries = 0;
      await openState();
    },
    retry: async () => {
      await startConnection();
      if (showing === 'backup') return;
      if (!blocked()) finish();
      else await openState();
    },
    back: () => {
      if (['pin', 'tier2', 'root'].includes(showing)) {
        const form = forms[showing];
        form.reset();
        const output = form.querySelector('[data-vault-recovery]');
        if (output) output.textContent = '';
        recoveryKey = undefined;
      }
      return openState();
    },
    'pair-start': async () => {
      let sid;
      try {
        sid = await client.startPairing(false, true);
      } catch (error) {
        view('pair-error');
        throw error;
      }
      if (client.state === 'unlocked') return finish();
      return showPair(sid, true);
    },
    digits: () => {
      mode(false);
      if (!pendingCode) setStatus('');
      codeInput.focus?.();
    },
    scan: () => {
      if (pendingCode || pairConfirmed) return;
      if (!find('[data-bind-camera]').hidden) return;
      mode(true);
      setStatus('');
      void qr.scan(find('[data-bind-camera]'), code => {
        if (showing !== 'pair' || !receivingPair || pendingCode) return;
        mode(false);
        codeInput.value = code;
        renderCode();
        submitPairCode();
      }, () => { mode(false); setStatus(t('camera_failed'), 'error'); });
    },
    'recover-retry': () => clicks.recover(),
    'bind-retry': () => clicks['pair-start'](),
    recover: async () => {
      clearBinding();
      await client.cancelPairing().catch(() => {});
      await openState();
    },
    'pair-cancel': async () => {
      clearBinding();
      await client.cancelPairing().catch(() => {});
      if (canPreview()) {
        showing = null;
        panel.close();
        // An explicit cancellation must not start a new automatic offer
        // on the next network wake, even after an eligible QR login.
        manual = true;
        previewStatus();
      } else await openState();
    },
    'pin-change': () => pinSettings(false),
    'pin-enable': () => pinSettings(false),
    'pin-disable': () => pinSettings(true),
    'rotate-compat': async () => {
      if (!window.confirm(t('rotate_compat_confirm'))) return;
      const rotated = await client.rotateCompatKey();
      window.dispatchEvent(new CustomEvent('ichat:vault-compat-synced', {
        detail: { rotated: true, activeKeyVersion: rotated?.key_version }
      }));
      await manage(t('rotate_done'));
    },
    tier1: async () => {
      if (!window.confirm(t('tier1_confirm', deviceLabel(selectedDevice)))) return;
      await client.revokeDevice(selectedDevice.device_id);
      if (selectedDevice.is_current) return vault.onDeviceRevoked();
      await manage(t('device_removed'));
    },
    tier2: async () => {
      if (selectedDevice.is_current) return;
      await client.status();
      forms.tier2.reset();
      setField(forms.tier2, '[data-vault-two-slots]', client.enabledSlots.includes(vault.PIN));
      configureTier2();
      view('tier2');
    },
    'root-warning': () => view('root-warning'),
    'root-confirm': () => {
      forms.root.reset();
      showRecovery(forms.root, true);
      view('root');
    },
    'public-clear': async () => {
      if (window.confirm(t('public_warning'))) await signOut('public', panel.dataset.logoutUrl + '?mode=normal');
    }
  };

  function submitPairCode() {
    if (cancelRequested || !receivingPair || pairConfirmed || pendingCode || showing !== 'pair' || button('pair-match').disabled) return;
    const entered = codeInput.value.trim();
    if (!/^[0-9]{6}$/.test(entered)) {
      setStatus(t('pair_id_entry'), 'error');
      return;
    }
    pendingCode = entered;
    // Allow time to type or scan. Only a submitted code starts the stall clock.
    progressDeadline = Date.now() + 15000;
    codeInput.readOnly = true;
    button('pair-match').disabled = true;
    qr?.stop();
    setStatus(t('pair_wait_peer'), 'info');
    // An active poll will consume pendingCode. Never start a second writer.
    if (!busy) void action(updatePair);
  }

  codeInput.addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      submitPairCode();
    }
  });
  function cancelManualPair() {
    if (button('pair-cancel').disabled || cancelRequested) return;
    if (!pollingPair) return void action(clicks['pair-cancel']);
    // Stop local capture immediately; serialize the server cancel behind the poll.
    cancelRequested = true;
    clearBinding();
    button('pair-cancel').disabled = true;
    button('pair-match').disabled = true;
  }

  panel.addEventListener('click', event => {
    const pwToggle = event.target.closest('[data-vault-pw-toggle]');
    if (pwToggle) {
      const input = pwToggle.parentElement?.querySelector('input');
      if (input) {
        const show = input.type === 'password';
        input.type = show ? 'text' : 'password';
        pwToggle.setAttribute('aria-pressed', String(show));
        pwToggle.textContent = t(show ? 'hide' : 'show');
      }
      return;
    }
    const name = event.target.closest('[data-vault-action]')?.dataset.vaultAction;
    if (name === 'pair-match') return submitPairCode();
    if (name === 'pair-cancel') return cancelManualPair();
    if ((name === 'digits' || name === 'scan') && showing === 'pair' && !cancelRequested && !pendingCode) {
      return clicks[name]();
    }
    if (clicks[name]) void action(clicks[name]);
  });
  panel.addEventListener('cancel', event => {
    event.preventDefault();
    if (showing === 'pair') return cancelManualPair();
    if (!busy) clicks.close();
  });
  forms.setup.elements.setup_method.addEventListener('change', event => {
    setField(forms.setup, '[data-vault-setup-pin]', event.target.value === 'pin');
  });
  forms.setup.elements.backups.addEventListener('change', event => {
    const input = event.target;
    void action(async () => {
      try {
        const backups = await client.migrationBackups([...input.files]);
        setupBackups = [...new Map([...setupBackups, ...backups].map(backup => [backup.key_fingerprint, backup])).values()];
        status.textContent = t('migration_backups', setupBackups.length);
      } finally {
        input.value = '';
      }
    });
  });
  forms.unlock.elements.credential_type.addEventListener('change', () => {
    forms.unlock.elements.credential.value = '';
    status.textContent = '';
    updatePinStatus();
  });
  forms.tier2.elements.missing.addEventListener('change', configureTier2);

  panel.addEventListener('submit', event => {
    event.preventDefault();
    const form = event.target;
    if (busy || form.hidden) return;
    const values = new FormData(form);
    void action(async () => {
      switch (form.dataset.vaultView) {
        case 'setup': {
          const pin = values.get('setup_method') === 'pin' ? values.get('pin') : null;
          if (pin !== null) vault.validatePin(pin);
          await client.initialize(confirmedRecovery(values.get('recovery')), pin, setupBackups);
          finish();
          break;
        }
        case 'unlock': {
          const type = values.get('credential_type');
          if (type === vault.PIN) vault.validatePin(values.get('credential'), false);
          await client.unlock(type, values.get('credential'));
          if (type === vault.RECOVERY && client.state === 'unlocked') markPending(false);
          if (client.state === 'unlocked') finish();
          else await openState();
          break;
        }
        case 'manage':
          await showPair(null, false);
          break;
        case 'pin':
          if (disablePin) await client.disablePin(values.get('recovery'));
          else await client.changeSlot(vault.PIN, values.get('pin'), vault.RECOVERY, values.get('recovery'));
          form.reset();
          await manage(t('pin_saved'));
          break;
        case 'tier2': {
          const existing = {};
          const replacements = {};
          if (values.has('pin')) existing[vault.PIN] = values.get('pin');
          if (values.has('recovery')) existing[vault.RECOVERY] = values.get('recovery');
          if (values.has('new_pin')) {
            vault.validatePin(values.get('new_pin'));
            replacements[vault.PIN] = values.get('new_pin');
          }
          if (values.has('new_recovery')) replacements[vault.RECOVERY] = confirmedRecovery(values.get('new_recovery'));
          await client.revokeDevice(selectedDevice.device_id, { existing, replacements });
          form.reset();
          recoveryKey = undefined;
          form.querySelector('[data-vault-recovery]').textContent = '';
          await manage(t('device_removed'));
          break;
        }
        case 'root':
          resetting = true;
          try {
            if (!form.elements.saved.checked || !recoveryKey) throw new vault.VaultError('invalid_recovery_key');
            await client.resetRoot(values.get('password'), recoveryKey, values.get('pin') || null);
            markPending(false);
            // The reset cycles the Django session. Its old socket must be replaced.
            signingOut = true;
            clearInputs();
            window.location.reload();
          } finally {
            resetting = false;
            if (revokeDeferred && !signingOut) void vault.onDeviceRevoked(revokeDeferred.scope);
          }
          break;
      }
    });
  });

  document.addEventListener('click', event => {
    if (canPreview() && event.target.closest('[data-key-backup], [data-open-key-vault]')) {
      event.preventDefault();
      void action(() => chooseUnlockPath(openState));
      return;
    }
    if (canPreview() && event.target.closest('[data-key-restore]')) {
      event.preventDefault();
      void action(clicks.manual);
      return;
    }
    if (event.target.closest('[data-open-key-vault]')) {
      event.preventDefault();
      void action(async () => { await startConnection(); await openState(); });
      return;
    }
    const logout = event.target.closest('a[data-key-vault-logout]');
    if (!logout || event.defaultPrevented || !logout.href) return;
    event.preventDefault();
    const mode = logout.dataset.keyVaultLogout === 'switch' ? 'switch' : 'normal';
    const url = new URL(logout.href, window.location.href);
    url.searchParams.set('mode', mode);
    void action(() => signOut(mode, url.href));
  });

  vault.renderSyncStatus = (subtitle, label) => {
    if (!online || client.state !== 'unlocked') return;
    const { hasActiveRoamingKey } = client.compatSyncStatus();
    const hasGap = Boolean(client.missingVersions?.length);
    if (subtitle) subtitle.textContent = t('manage_vault');
    if (label) label.textContent = t(hasActiveRoamingKey ? 'compat_synced' : 'compat_unsynced');
    const historyNote = document.getElementById('key-history-note');
    if (historyNote) {
      historyNote.hidden = !hasGap;
      historyNote.textContent = hasGap ? t('history_gap') : '';
    }
    const syncPill = document.getElementById('key-sync-state-display');
    if (syncPill) {
      const stateKey = !hasActiveRoamingKey
        ? 'privacy_sync_pending'
        : hasGap
          ? 'privacy_sync_partial'
          : 'privacy_sync_ok';
      syncPill.textContent = window.t?.(stateKey) || (hasActiveRoamingKey ? 'Synced' : 'Update needed');
      syncPill.dataset.state = !hasActiveRoamingKey ? 'warn' : hasGap ? 'partial' : 'ok';
    }
  };
  vault.sessionState = () => ({
    ready: connected, unlocked: client.state === 'unlocked', managed: vault.managed(manager.accountId()),
    legacyAllowed: connected && client.state === 'legacy_v2' && !mandatory
  });
  vault.beforeChat = async () => {
    try {
      await startConnection();
      if (canPreview()) {
        previewStatus();
        wake();
        return 'preview';
      }
      if (!blocked()) return client.state;
    } catch (error) {
      if (error.code === 'device_revoked') void vault.onDeviceRevoked();
      else view('retry', t('operation_failed'));
    }
    if (!waitForUnlock) waitForUnlock = new Promise(resolve => { ready = resolve; });
    if (!panel.open) void action(openState);
    return waitForUnlock;
  };
  vault.switchAccount = async url => signOut('switch', url);
  vault.bindSessionScope = scope => {
    if (pendingVaultUpdate && !client.matchesRevokedSession(scope)) vault.cancelVaultUpdate();
    client.bindSessionScope(scope);
  };
  vault.captureRefreshScope = () => client.captureRefreshScope();
  vault.onDeviceRevoked = async scope => {
    if (scope && !client.matchesRevokedSession(scope)) return;
    if (resetting) { revokeDeferred = { scope }; return; }
    if (signingOut) return;
    signingOut = true;
    window.dispatchEvent(new Event('ichat:session-ended'));
    vault.cancelVaultUpdate();
    clearInputs();
    view('retry', t('revoked'));
    for (const control of panel.querySelectorAll('footer a, footer button')) control.hidden = true;
    forms.retry.hidden = true;
    vault.stopChat?.();
    try {
      await client.discardRevokedSession(scope);
    } finally {
      window.location.replace(panel.dataset.loginUrl);
    }
  };
  vault.onDevicesUpdated = () => {
    if (showing === 'manage') return action(manage);
  };
  vault.onPairingUpdated = event => {
    if (event.online || client.onlinePairing) wake(100);
    if (showing === 'pair' && event.session_id === pairId) void action(updatePair);
  };
  vault.onVaultUpdated = async (scope, onTransientFailure) => {
    if (signingOut || !client.matchesRefreshScope(scope)) return false;
    try {
      if (!await client.refresh(scope)) return false;
      if (showing === 'manage' && !busy) void action(manage);
      return true;
    } catch (error) {
      if (!client.matchesRefreshScope(scope)) return false;
      if (error.status >= 500 || error.name === 'TypeError') {
        onTransientFailure?.();
        return false;
      }
      if (error.code === 'vault_refresh_requires_unlock') {
        vault.cancelVaultUpdate();
        vault.stopChat?.();
        await client.discardRevokedSession(scope);
        window.location.reload();
      } else if (error.code === 'vault_session_changed' || error.status === 401 ||
                 (error.status === 403 && ['device_revoked', 'device_not_bound', 'device_vmk_locked'].includes(error.code))) {
        await vault.onDeviceRevoked(scope);
      }
      return false;
    }
  };

  vault.cancelVaultUpdate = () => {
    if (!pendingVaultUpdate) return;
    clearTimeout(pendingVaultUpdate.timer);
    pendingVaultUpdate = undefined;
  };

  vault.pauseVaultUpdate = () => {
    vaultUpdatePaused = true;
    if (!pendingVaultUpdate) return;
    clearTimeout(pendingVaultUpdate.timer);
    pendingVaultUpdate.generation++;
  };

  vault.resumeVaultUpdate = scope => {
    if (!vaultUpdatePaused) return;
    vaultUpdatePaused = false;
    if (!pendingVaultUpdate) return;
    if (signingOut || scope?.binding_state !== 'bound_active' || scope.requires_vmk_unlock ||
        !client.matchesRevokedSession(scope) || !client.matchesRefreshScope(pendingVaultUpdate.scope)) {
      vault.cancelVaultUpdate();
      return;
    }
    pendingVaultUpdate.attempt();
  };

  const MAX_VAULT_UPDATE_ATTEMPTS = 4;

  vault.queueVaultUpdate = enqueue => {
    const scope = client.captureRefreshScope();
    if (signingOut || !scope) return;
    vault.cancelVaultUpdate();
    const pending = { scope, timer: undefined, generation: 0, attempts: 0 };
    pendingVaultUpdate = pending;
    pending.attempt = () => {
      if (vaultUpdatePaused || pendingVaultUpdate !== pending) return;
      if (pending.attempts >= MAX_VAULT_UPDATE_ATTEMPTS) {
        vault.cancelVaultUpdate();
        return;
      }
      const generation = ++pending.generation;
      enqueue(async () => {
        if (vaultUpdatePaused || pendingVaultUpdate !== pending || generation !== pending.generation) return false;
        if (pending.attempts >= MAX_VAULT_UPDATE_ATTEMPTS) {
          vault.cancelVaultUpdate();
          return false;
        }
        const retries = pending.attempts++;
        let transient = false;
        const applied = await vault.onVaultUpdated(scope, () => { transient = true; });
        if (pendingVaultUpdate !== pending) return false;
        if (applied) {
          vault.cancelVaultUpdate();
          return true;
        }
        if (!transient || pending.attempts >= MAX_VAULT_UPDATE_ATTEMPTS) {
          vault.cancelVaultUpdate();
          return false;
        }
        if (generation !== pending.generation) return false;
        if (client.matchesRefreshScope(scope)) {
          pending.timer = setTimeout(() => {
            if (generation === pending.generation) pending.attempt();
          }, 500 * 2 ** retries);
        } else {
          vault.cancelVaultUpdate();
        }
        return false;
      });
    };
    pending.attempt();
  };

  if (online) {
    window.addEventListener('online', () => {
      transientFailures = 0;
      wake();
    });
    document.addEventListener('visibilitychange', () => { if (!document.hidden) wake(); });
  }
  startConnection().then(() => {
    if (blocked() && !canPreview() && !panel.open) void action(openState);
    if (client.state === 'unlocked') void syncRoamingCompat();
    window.dispatchEvent(new Event('ichat:vault-ready'));
  }).catch(error => {
    if (error.code === 'device_revoked') void vault.onDeviceRevoked();
    else if (mandatory && !panel.open) view('retry', t('operation_failed'));
  });
})();
