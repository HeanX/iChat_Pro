const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const { webcrypto } = require('node:crypto');

const root = path.resolve(__dirname, '../../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const uiSource = read('static/js/key-vault-ui.js');
const chatSource = read('static/js/chat.js')
  + '\n' + read('static/js/services/drafts.js')
  + '\n' + read('static/js/services/chat-sync.js')
  + '\n' + read('static/js/services/chat-send.js')
  + '\n' + read('static/js/components/chat-bubbles.js');
const markup = read('templates/components/key_vault_dialog.html');
const translations = read('static/js/translations_data.js');
const PIN = 'passphrase_pin';
const RECOVERY = 'recovery_key';
const flush = () => new Promise(resolve => setImmediate(resolve));
const defer = () => {
  let resolve;
  const promise = new Promise(ok => { resolve = ok; });
  return { promise, resolve };
};

class Element {
  constructor(tag, attributes = {}) {
    this.tagName = tag.toUpperCase();
    this.attributes = { ...attributes };
    this.dataset = Object.fromEntries(Object.entries(attributes).filter(([key]) => key.startsWith('data-'))
      .map(([key, value]) => [key.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), value]));
    this.children = [];
    this.listeners = new Map();
    this.hidden = 'hidden' in attributes;
    this.disabled = 'disabled' in attributes;
    this.type = attributes.type || '';
    this.name = attributes.name;
    this.value = attributes.value || '';
    this.href = attributes.href;
    this.textContent = '';
  }

  matches(selector) {
    if (selector.startsWith('#')) return this.attributes.id === selector.slice(1);
    const parts = /^(\w+)?(?:\[([\w-]+)(?:="([^"]+)")?\])?$/.exec(selector);
    return !!parts && (!parts[1] || parts[1].toUpperCase() === this.tagName) &&
      (!parts[2] || (parts[2] in this.attributes && (parts[3] === undefined || this.attributes[parts[2]] === parts[3])));
  }

  querySelectorAll(selectors) {
    const all = this.children.flatMap(child => [child, ...child.querySelectorAll('*')]);
    if (selectors === '*') return all;
    return all.filter(el => selectors.split(',').some(selector => {
      const trimmed = selector.trim();
      if (trimmed === 'button:not(:disabled)') return el.tagName === 'BUTTON' && !el.disabled;
      if (trimmed.startsWith('footer ')) return el.matches(trimmed.slice(7)) && el.parent?.tagName === 'FOOTER';
      return el.matches(trimmed);
    }));
  }

  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  closest(selector) { return this.matches(selector) ? this : this.parent?.closest(selector); }
  append(...children) { for (const child of children) { child.parent = this; this.children.push(child); } }
  replaceChildren(...children) { this.children = []; this.append(...children); }
  showModal() { this.open = true; }
  close() { this.open = false; }
  setAttribute(key, value) { this.attributes[key] = value; }
  removeAttribute(key) { delete this.attributes[key]; }
  addEventListener(name, callback) {
    const list = this.listeners.get(name) || [];
    list.push(callback);
    this.listeners.set(name, list);
  }
  emit(name, target = this) {
    const event = { target, preventDefault() { this.defaultPrevented = true; } };
    for (const listener of this.listeners.get(name) || []) listener(event);
    return event;
  }
  get elements() {
    return Object.fromEntries(this.querySelectorAll('input, select').filter(el => el.name).map(el => [el.name, el]));
  }
  get options() { return this.querySelectorAll('option'); }
  get selectedOptions() { return this.options.filter(el => el.value === this.value); }
  reset() { for (const el of Object.values(this.elements)) el.value = el.options[0]?.value || el.attributes.value || ''; }
}

function makeTemplate() {
  const tree = new Element('document');
  let element = tree;
  const html = markup.replaceAll("{% url 'logout' %}", '/logout/').replaceAll("{% url 'login' %}", '/login/');
  for (const token of html.matchAll(/<\/?[a-z][^>]*>|[^<]+/gi)) {
    const [value] = token;
    const tag = /^<(\/?)(\w+)/.exec(value);
    if (!tag) { element.textContent += value; continue; }
    const [, closing, name] = tag;
    if (closing) { element = element.parent; continue; }
    const attributes = Object.fromEntries([...value.slice(tag[0].length, -1)
      .matchAll(/([\w-]+)(?:="([^"]*)")?/g)].map(([, key, val]) => [key, val ?? '']));
    const child = new Element(name, attributes);
    element.append(child);
    if (!['input', 'link'].includes(name)) element = child;
  }
  for (const select of tree.querySelectorAll('select')) select.value = select.options[0].value;
  return tree;
}

function uiFixture({ state = 'legacy_v2', mandatory = true, enabled = [PIN, RECOVERY], lang = 'en',
  liveClient = null, liveVault = {}, accountId = '42', sessionDigest = 'a'.repeat(64), timers = {} } = {}) {
  const document = makeTemplate();
  const panel = document.querySelector('#key-vault-dialog');
  const form = name => panel.querySelector('[data-vault-view="' + name + '"]');
  const button = name => panel.querySelector('[data-vault-action="' + name + '"]');
  document.getElementById = id => document.querySelector('#' + id);
  document.createElement = name => new Element(name);
  document.cookie = 'csrftoken=current-cookie';
  panel.dataset.mandatory = String(mandatory);
  panel.dataset.sessionDigest = sessionDigest;
  const calls = [];
  const dispatched = [];
  const location = {
    href: 'https://chat.test/settings/',
    assign: url => calls.push(['navigate', url]),
    replace: url => calls.push(['replace', url]),
    reload: () => calls.push(['reload'])
  };
  const unlockStatus = { attempts_remaining: 10, locked_until: null, frozen: false };
  const devices = [
    { device_id: 'laptop', device_name: 'Laptop', vmk_storage_mode: 'persistent', is_current: true, is_active: true },
    { device_id: 'phone', device_name: 'Phone', vmk_storage_mode: 'memory_only', is_active: false }
  ];
  const client = liveClient || {
    state,
    enabledSlots: enabled,
    connect: async () => client.state,
    status: async () => ({ enabled_slots: client.enabledSlots, slots: { [PIN]: unlockStatus } }),
    listDevices: async () => devices,
    migrationPreview: async () => 'b',
    initialize: async (...parameters) => { calls.push(['initialize', ...parameters]); client.state = 'unlocked'; },
    unlock: async (...parameters) => { calls.push(['unlock', ...parameters]); client.state = 'unlocked'; },
    startPairing: async () => 'pair-id',
    acceptManualRequest: async () => { calls.push(['approve']); return 'pair-id'; },
    sasDisplay: async () => ({ digits: '023416', emoji: ['🐶', '🐱', '🐘', '🌙'] }),
    confirmSas: async () => { calls.push(['sas-match']); },
    advancePairing: async () => client.state === 'unlocked' ? 'delivered' : (client.state = 'unlocked'),
    cancelPairing: async () => { calls.push(['cancel-pairing']); },
    revokeDevice: async (...args) => { calls.push(['revoke', ...args]); },
    resetRoot: async (...args) => { calls.push(['root', ...args]); },
    changeSlot: async (...args) => { calls.push(['change', ...args]); },
    disablePin: async (...args) => { calls.push(['disable', ...args]); },
    refresh: async () => { calls.push(['refresh']); return true; },
    logout: async mode => { calls.push(['logout', mode]); },
    bindSessionScope: scope => { client.scope = scope; },
    matchesRevokedSession: scope => ['user_id', 'device_id', 'session_digest'].every(key => scope[key] === client.scope?.[key]),
    captureRefreshScope: () => client.scope,
    matchesRefreshScope: scope => ['user_id', 'device_id', 'session_digest'].every(key => scope?.[key] === client.scope?.[key]),
    discardRevokedSession: async scope => { calls.push(scope ? ['discard', scope] : ['discard']); }
  };
  class VaultError extends Error {
    constructor(code) { super(code); this.code = code; }
  }
  const window = {
    crypto: { getRandomValues: array => array.fill(23416) },
    iChatKeyManager: { accountId: () => accountId },
    iChatKeyVault: {
      PIN, RECOVERY, VaultError, managed: () => client.state !== 'legacy_v2', forAccount: () => client,
      generateRecovery: () => 'TEST-RECOVERY', decodeRecovery: value => {
        if (value !== 'TEST-RECOVERY') throw new VaultError('invalid_recovery_key');
        return new Uint8Array(32);
      },
      encodeRecovery: () => 'TEST-RECOVERY',
      validatePin: (pin, creating = true) => {
        if (!/^[0-9]{8}$/.test(pin)) throw new VaultError('invalid_pin_format');
        if (creating && pin === '12345678') throw new VaultError('weak_pin');
      }
    },
    dispatchEvent: event => dispatched.push(event.type),
    location,
    fetch: async (url, options) => {
      calls.push(['fetch-logout', url, Object.fromEntries(options.body), options.method]);
      return { ok: true, status: 200, json: async () => ({ redirect_url: '/login/' }) };
    },
    confirm: question => { calls.push(['confirm', question]); return true; }
  };
  Object.assign(window.iChatKeyVault, liveVault, { forAccount: () => client });
  const ctx = vm.createContext({
    window, document, URL, URLSearchParams, localStorage: { getItem: () => lang },
    Event: class { constructor(type) { this.type = type; } },
    FormData: class extends Map {
      constructor(el) {
        super(Object.values(el.elements).filter(input => !input.disabled).map(input => [input.name, input.value]));
        this.get = name => super.get(name) ?? null;
      }
    },
    setTimeout: () => 1, clearTimeout: () => {},
    ...timers,
    fetch: async url => { calls.push(['fetch', url]); }
  });
  vm.runInContext(translations, ctx);
  vm.runInContext(uiSource, ctx);
  const click = async name => { panel.emit('click', button(name)); await flush(); };
  const open = async () => {
    document.emit('click', new Element('button', { 'data-open-key-vault': '' }));
    await flush();
  };
  const submit = async name => { panel.emit('submit', form(name)); await flush(); };
  const change = (name, field, value) => {
    const element = form(name).elements[field];
    element.value = value;
    element.emit('change');
  };
  return {
    window, document, panel, client, calls, dispatched, unlockStatus, form, button, click, submit, open, change,
    status: () => panel.querySelector('#key-vault-status').textContent,
    find: selector => panel.querySelector(selector)
  };
}

test('mandatory setup blocks Escape, validates weak PIN, and locks submissions during Single-Flight', async () => {
  const f = uiFixture({ lang: 'zh' });
  const ready = f.window.iChatKeyVault.beforeChat();
  await flush();
  assert.equal(f.panel.open, true);
  assert.equal(f.form('setup').hidden, false);
  assert.match(f.find('[data-vault-migration]').textContent, /本机兼容密钥/);
  assert.equal(f.button('close').hidden, true);
  f.panel.emit('cancel');
  assert.equal(f.panel.open, true);

  const { pin, recovery } = f.form('setup').elements;
  recovery.value = 'TEST-RECOVERY';
  pin.value = '12345678';
  await f.submit('setup');
  assert.match(f.status(), /不易猜测/);
  recovery.value = 'BAD-BACKUP';
  pin.value = '73490628';
  await f.submit('setup');
  assert.match(f.status(), /核对恢复密钥/);
  assert.equal(f.calls.length, 0);

  const pending = defer();
  const initialize = f.client.initialize;
  f.client.initialize = async (...args) => { await initialize(...args); await pending.promise; };
  recovery.value = 'TEST-RECOVERY';
  f.panel.emit('submit', f.form('setup'));
  f.panel.emit('submit', f.form('setup'));
  assert.equal(f.panel.attributes['aria-busy'], 'true');
  assert.equal(f.form('setup').querySelector('button[type="submit"]').disabled, true);
  assert.equal(f.calls.length, 1);
  pending.resolve();
  assert.equal(await ready, 'unlocked');
  await flush();
  assert.equal(f.panel.open, false);
  assert.equal(f.form('setup').elements.recovery.value, '');
});

test('recovery-only setup sends no PIN and the disabled rollout preserves legacy chat', async () => {
  const legacy = uiFixture({ mandatory: false });
  assert.equal(await legacy.window.iChatKeyVault.beforeChat(), 'legacy_v2');
  assert.equal(legacy.panel.open, undefined);
  const f = uiFixture({ lang: 'ja' });
  const ready = f.window.iChatKeyVault.beforeChat();
  await flush();
  f.change('setup', 'setup_method', 'recovery');
  assert.equal(f.form('setup').elements.pin.disabled, true);
  f.form('setup').elements.recovery.value = 'TEST-RECOVERY';
  await f.submit('setup');
  assert.equal(await ready, 'unlocked');
  assert.equal(f.calls[0][2], null);
  assert.match(f.window.t('vault_recovery_only'), /復旧キーのみ/);
});

test('only the provider displays the six digits, preserving leading zeros', async () => {
  const old = uiFixture({ state: 'unlocked' });
  old.client.advancePairing = async () => 'waiting_for_peer';
  await old.open();
  await old.submit('manage');
  assert.deepEqual(old.calls[0], ['approve']);
  assert.equal(old.find('[data-vault-sas-digits]').textContent, '023416');
  assert.equal(old.button('pair-match').hidden, true);
  for (const state of ['attached_locked', 'unbound']) {
    const f = uiFixture({ state, mandatory: false });
    await flush();
    const ready = f.window.iChatKeyVault.beforeChat();
    await f.click('pair-start');
    assert.equal(f.find('[data-vault-sas-digits]').textContent, '');
    assert.equal(f.button('pair-match').hidden, false);
    f.find('[data-vault-code]').value = '023416';
    await f.click('pair-match');
    assert.equal(await ready, 'unlocked');
  }
});

test('PIN UI renders attempts and both server lock windows, then permits recovery after freeze', async () => {
  const f = uiFixture({ state: 'attached_locked' });
  await flush();
  f.change('unlock', 'credential_type', PIN);
  const status = f.find('[data-vault-pin-status]');
  assert.match(status.textContent, /10/);
  const { credential } = f.form('unlock').elements;
  let failed = false;
  const unlock = f.client.unlock;
  for (const [attempts, seconds] of [[5, 300], [2, 1800], [0, 0]]) {
    // A fresh locked page always reads authoritative slot metadata.
    const fresh = uiFixture({ state: 'unbound' });
    Object.assign(fresh.unlockStatus, {
      attempts_remaining: attempts, frozen: attempts === 0,
      locked_until: seconds ? new Date(Date.now() + seconds * 1000).toISOString() : null
    });
    await flush();
    fresh.change('unlock', 'credential_type', PIN);
    assert.match(fresh.find('[data-vault-pin-status]').textContent, attempts
      ? new RegExp(String(seconds)) : /10 failed attempts/);
    assert.equal(fresh.form('unlock').querySelector('button[type="submit"]').disabled, true);
    fresh.change('unlock', 'credential_type', RECOVERY);
    assert.equal(fresh.form('unlock').querySelector('button[type="submit"]').disabled, false);
  }
  f.client.unlock = async (...args) => {
    if (!failed) {
      failed = true;
      f.unlockStatus.attempts_remaining = 9;
      throw new f.window.iChatKeyVault.VaultError('invalid_vault_proof');
    }
    return unlock(...args);
  };
  credential.value = '73490628';
  await f.submit('unlock');
  assert.match(status.textContent, /9/);
  f.change('unlock', 'credential_type', RECOVERY);
  credential.value = 'TEST-RECOVERY';
  await f.submit('unlock');
  assert.deepEqual(f.calls[0], ['unlock', RECOVERY, 'TEST-RECOVERY']);
});

async function selectPhone(f) {
  await f.open();
  const list = f.find('[data-vault-device-list]');
  assert.equal(list.children.length, 2);
  assert.equal(f.find('[data-device-count]').textContent, '2');
  assert.deepEqual(list.children[0].children[1].children.map(el => el.textContent),
    ['Laptop', 'This device', 'Persistent storage · Active session']);
  assert.deepEqual(list.children[1].children[1].children.map(el => el.textContent),
    ['Phone', 'Memory only · No active session']);
  list.children[1].querySelector('button').emit('click');
  await flush();
}

test('Tier 2 collects each enabled proof or an on-device replacement, including recovery-only accounts', async () => {
  for (const missing of ['', PIN, RECOVERY]) {
    const f = uiFixture({ state: 'unlocked' });
    await selectPhone(f);
    await f.click('tier2');
    f.change('tier2', 'missing', missing);
    const form = f.form('tier2');
    const fields = form.elements;
    assert.notEqual(fields.missing.required, true);
    assert.equal(fields.pin.disabled, missing === PIN);
    assert.equal(fields.recovery.disabled, missing === RECOVERY);
    if (missing === RECOVERY) {
      assert.equal(form.querySelector('[data-vault-recovery]').textContent, 'TEST-RECOVERY');
      fields.new_recovery.value = 'TEST-RECOVERY';
    } else fields.recovery.value = 'OLD-RECOVERY';
    if (missing === PIN) fields.new_pin.value = '73490629';
    else fields.pin.value = '73490628';
    await f.submit('tier2');
    const [, deviceId, proposal] = f.calls.find(([name]) => name === 'revoke');
    assert.equal(deviceId, 'phone');
    assert.deepEqual(JSON.parse(JSON.stringify(proposal)), {
      existing: { ...(missing === PIN ? {} : { [PIN]: '73490628' }),
        ...(missing === RECOVERY ? {} : { [RECOVERY]: 'OLD-RECOVERY' }) },
      replacements: missing === PIN ? { [PIN]: '73490629' } : missing === RECOVERY ? { [RECOVERY]: 'TEST-RECOVERY' } : {}
    });
  }
  const f = uiFixture({ state: 'unlocked', enabled: [RECOVERY] });
  await selectPhone(f);
  await f.click('tier2');
  assert.equal(f.find('[data-vault-two-slots]').hidden, true);
  f.form('tier2').elements.recovery.value = 'OLD-RECOVERY';
  await f.submit('tier2');
  const proposal = f.calls.find(([name]) => name === 'revoke')[2];
  assert.deepEqual(Object.keys(proposal.existing), [RECOVERY]);
});

test('Tier 1 confirms removal; Tier 3 asks for password after warning and reloads without acting on the old socket revocation', async () => {
  const active = uiFixture({ state: 'unlocked' });
  await selectPhone(active);
  await active.click('tier1');
  assert.deepEqual(active.calls[0], ['confirm', 'Remove Phone and end its sessions?']);
  assert.deepEqual(active.calls[1], ['revoke', 'phone']);
  const f = uiFixture({ state: 'unbound' });
  await flush();
  await f.click('root-warning');
  assert.equal(f.form('root-warning').hidden, false);
  await f.click('root-confirm');
  assert.ok('required' in f.form('root').elements.password.attributes);
  f.form('root').elements.password.value = 'account password';
  f.form('root').elements.saved.checked = true;
  const reset = f.client.resetRoot;
  f.client.resetRoot = async (...args) => { await f.window.iChatKeyVault.onDeviceRevoked(); await reset(...args); };
  await f.submit('root');
  assert.deepEqual(f.calls, [['root', 'account password', 'TEST-RECOVERY', null], ['reload']]);
});

test('PIN shutdown confirmation explains the cold-backup time boundary; PIN can be reopened', async () => {
  const f = uiFixture({ state: 'unlocked' });
  await f.open();
  await f.click('pin-disable');
  const warning = f.find('[data-vault-pin-warning]');
  assert.equal(warning.hidden, false);
  assert.match(warning.textContent, /newly rotated.*subsequent new messages only.*offline database and KMS.*before you turn it off/s);
  f.form('pin').elements.recovery.value = 'OLD-RECOVERY';
  await f.submit('pin');
  assert.deepEqual(f.calls[0], ['disable', 'OLD-RECOVERY']);
  f.client.enabledSlots = [RECOVERY];
  await f.open();
  assert.equal(f.button('pin-change').hidden, true);
  assert.equal(f.button('pin-enable').hidden, false);
  await f.click('pin-enable');
  f.form('pin').elements.recovery.value = 'OLD-RECOVERY';
  f.form('pin').elements.pin.value = '73490628';
  await f.submit('pin');
  assert.deepEqual(f.calls[1], ['change', PIN, '73490628', RECOVERY, 'OLD-RECOVERY']);
});

test('switch, normal exit, and independently confirmed public-computer clearing use separate local cleanup modes', async () => {
  for (const mode of ['switch', 'normal', 'public']) {
    const f = uiFixture({ state: 'unlocked' });
    await f.open();
    if (mode === 'public') {
      await f.click('public-clear');
      assert.match(f.calls[0][1], /permanently unreadable/);
    } else {
      f.document.emit('click', f.find('a[data-key-vault-logout="' + mode + '"]'));
      await flush();
    }
    assert.deepEqual(f.calls.find(([name]) => name === 'logout'), ['logout', mode]);
    const [, url, body, method] = f.calls.find(([name]) => name === 'fetch-logout');
    assert.match(url, /\/logout\//);
    assert.deepEqual(body, {
      expected_user_id: '42', expected_session_digest: 'a'.repeat(64), mode, csrfmiddlewaretoken: 'current-cookie'
    });
    assert.equal(method, 'POST');
    assert.deepEqual(f.calls.at(-1), ['navigate', '/login/']);
  }
});

test('a stale tab signs out only its own memory when scoped logout rejects the replacement session', async () => {
  const oldTab = uiFixture({ state: 'unlocked' });
  const newTab = uiFixture({ state: 'unlocked', accountId: '43', sessionDigest: 'b'.repeat(64) });
  oldTab.window.iChatKeyVault.stopChat = () => oldTab.calls.push(['stop']);
  oldTab.window.fetch = async (url, { body, method }) => {
    assert.equal(new URL(url).pathname, '/logout/');
    assert.equal(method, 'POST');
    assert.equal(body.get('expected_user_id'), '42');
    assert.equal(body.get('expected_session_digest'), 'a'.repeat(64));
    return { status: 409, ok: false, json: async () => ({ error: 'session_mismatch' }) };
  };
  oldTab.document.emit('click', oldTab.find('a[data-key-vault-logout="normal"]'));
  await flush();
  assert.deepEqual(oldTab.calls, [['stop'], ['discard'], ['replace', '/login/']]);
  assert.deepEqual(newTab.calls, []);
  assert.equal(newTab.client.state, 'unlocked');
});

function chatExports(context, start, end, exports) {
  const from = chatSource.indexOf(start);
  const until = chatSource.indexOf(end, from + start.length);
  assert(from >= 0 && until > from);
  return vm.runInNewContext(chatSource.slice(from, until) + '\n({' + exports + '})', context);
}

function vaultRetryTimers() {
  const pending = new Map();
  let id = 0;
  return {
    pending,
    setTimeout: (run, delay) => { pending.set(++id, { run, delay }); return id; },
    clearTimeout: timer => pending.delete(timer),
    runNext(delay) {
      assert.equal(pending.size, 1);
      const [[timer, task]] = pending;
      assert.equal(task.delay, delay);
      pending.delete(timer);
      task.run();
    }
  };
}

function vaultChatSocket(f, context) {
  let connection;
  const sent = [];
  f.window.addEventListener = () => {};
  context.activeChatId ??= null;
  Object.assign(context, {
    document: f.document, msgApplyQueue: null, chatOutbox: null, vaultSocket: null, wsClient: null,
    chatConn: null, chatStartupComplete: false, updateConnectionBadge() {}, refreshConversationDraftPreview() {},
    secureKvHydrate: async () => {},
    ChatConnection: {
      createApplyQueue() {}, createOutbox() {},
      createConnection: options => {
        connection = options;
        return {
          connect() { options.onState('connecting'); },
          send(envelope) { sent.push(envelope); return true; },
          disconnect() { options.onState('disconnected'); }
        };
      }
    }
  });
  const { connectWebSocket } = chatExports(context, 'function createVaultSocketState',
    '// T34/T33: catch up', 'connectWebSocket');
  const { handleIncomingMessage } = chatExports(context, 'async function retryCurrentVaultFailures',
    'function e2eeSendErrorLabel', 'handleIncomingMessage');
  connectWebSocket();
  return {
    state: connection.onState,
    event: handleIncomingMessage,
    ready(scope) {
      connection.onState('online');
      handleIncomingMessage({ event: 'connection.ready', data: scope });
    },
    bind(scope, { stale = false } = {}) {
      assert.equal(sent.at(-1)?.event, 'device.session.bind');
      handleIncomingMessage({
        event: 'device.session.bind', request_id: stale ? 'old-bind' : sent.at(-1).request_id,
        data: { ...scope, binding_state: 'bound_active', requires_vmk_unlock: false }
      });
    }
  };
}

test('WS handshake declares v3 and chat access waits for matching device.session.bind across unlock and reconnect', () => {
  assert.match(chatSource, /\/ws\/chat\/\?e2ee_cap=v3/);
  const { createVaultSocketState } = chatExports({}, 'function createVaultSocketState', 'function resumeVaultChat',
    'createVaultSocketState');
  const requests = [];
  let access = 0;
  const state = createVaultSocketState(request => (requests.push(request), true), () => { access++; });
  const bind = (request, binding_state, requires_vmk_unlock = false) => state.bound({
    event: 'device.session.bind', request_id: request.request_id, data: { binding_state, requires_vmk_unlock }
  });
  state.connected({ unlocked: false });
  assert.equal(requests[0].event, 'device.session.bind');
  bind(requests[0], 'unbound_or_locked', true);
  assert.equal(state.canChat(), false);
  state.requestBind({ unlocked: true });
  bind(requests[0], 'bound_active');
  assert.equal(state.canChat(), false);
  bind(requests[1], 'bound_active');
  assert.equal(state.canChat(), true);
  assert.equal(access, 1);
  state.reset();
  assert.equal(state.canChat(), false);
  state.connected({ legacyAllowed: true });
  assert.equal(state.canChat(), true);
  assert.equal(access, 2);
  state.stop();
  state.connected({ legacyAllowed: true });
  assert.equal(state.canChat(), false);
  assert.equal(access, 2);
});

test('vault.updated installs scoped decrypt context before retrying visible failures and presenting rollback', async () => {
  const f = uiFixture({ state: 'unlocked' });
  await flush();
  f.window.iChatKeyVault.bindSessionScope({ user_id: 42, device_id: 'device', session_digest: 'a'.repeat(64) });
  const failed = { decryptError: true, rawPayload: { id: 8 } };
  const context = {
    window: f.window, vaultUpdateQueue: Promise.resolve(), activeChatId: 17,
    chatStartupComplete: true, vaultSocket: { canChat: () => true },
    syncCatchUp: async () => f.calls.push(['catch-up']),
    conversationsById: {}, messages: [failed, { decryptError: false, rawPayload: { id: 9 } }],
    retryFailedDecrypt: async (item, raw) => { assert.equal(item, failed); f.calls.push(['decrypt', raw.id]); },
    logToCryptoConsole: message => assert.fail(message)
  };
  f.window.showE2EECompatibilityNotice = (...args) => f.calls.push(['banner', ...args]);
  const { handleVaultUpdate } = chatExports(context, 'async function retryCurrentVaultFailures',
    'function handleIncomingMessage', 'handleVaultUpdate');
  handleVaultUpdate({ compat_rollback: true });
  await flush();
  assert.deepEqual(f.calls, [['refresh'], ['banner', 17, true], ['decrypt', 8], ['catch-up']]);
  const banner = { classList: { toggle: (name, on) => { banner.hidden = on; } } };
  const bannerContext = { window: {}, activeChatId: 17, document: { getElementById: () => banner },
    vaultText: (_, text) => text };
  chatExports(bannerContext, 'window.showE2EECompatibilityNotice =', 'function showV3SendPausedNotice', '');
  bannerContext.window.showE2EECompatibilityNotice(17, true);
  assert.equal(banner.hidden, false);
  assert.match(banner.textContent, /temporarily returned to compatibility mode/);
  bannerContext.window.showE2EECompatibilityNotice(17, false);
  assert.equal(banner.hidden, true);
});

test('an authenticated WS rebind resumes a failed vault.updated and installs the newer encrypted vault', async () => {
  const browser = vm.createContext({ crypto: webcrypto, TextEncoder, TextDecoder, Uint8Array, atob, btoa, structuredClone });
  browser.window = browser;
  vm.runInContext(read('static/js/cross-signing.js'), browser);
  vm.runInContext(read('static/js/key-vault.js'), browser);
  const vault = browser.iChatKeyVault;
  const cross = browser.iChatCrossSigning;
  const values = new Map();
  const store = {
    readSlots: async (uid, names) => Object.fromEntries(names.map(name => [name, values.get(uid + ':' + name)])),
    writeSlots: async (uid, entries, remove = []) => {
      for (const name of remove) values.delete(uid + ':' + name);
      for (const [name, value] of Object.entries(entries)) values.set(uid + ':' + name, structuredClone(value));
    },
    installSlot: async (uid, name, value) => (values.set(uid + ':' + name, value), value),
    installCompatibility: async () => {},
    migrateCompatibility: async () => ({ roaming: {} }),
    generateCompatibility: async () => {
      const pair = await webcrypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
      const identity_public_key = cross.b64(await webcrypto.subtle.exportKey('spki', pair.publicKey));
      return { identity_public_key, key_fingerprint: await cross.fingerprint(identity_public_key),
        private_key: await webcrypto.subtle.exportKey('jwk', pair.privateKey) };
    }
  };
  let account = 42;
  let installed;
  let staleRequests = 0;
  let refreshRequests = 0;
  const sessionScope = () => ({ user_id: account, device_id: installed.device.device_id, session_digest: 'a'.repeat(64) });
  let refreshError;
  const client = new vault.Client(42, store, async (path, data) => {
    if (path === 'vault/status/') return { account_mode: 'legacy_v2', slots: {} };
    if (path === 'fingerprints/') return { user_id: account, keys: installed
      ? [{ ...installed.compat_key, key_version: 1, is_active: true }] : [] };
    if (path === 'vault/init/') {
      installed = data;
      return { device: data.device };
    }
    assert.equal(path, 'vault/?local_vmk_epoch=1');
    refreshRequests++;
    if (refreshError) throw refreshError;
    if (account !== 42) staleRequests++;
    return { vault: installed.vault, session_scope: sessionScope() };
  });
  assert.equal(await client.initialize(vault.encodeRecovery(new Uint8Array(32))), 'unlocked');
  const sealed = structuredClone(values.get('42:vmk_sealed'));
  assert.equal(sealed.method, 'web');
  client.connect = async () => client.state;
  const timers = vaultRetryTimers();
  const f = uiFixture({ liveClient: client, liveVault: { VaultError: vault.VaultError }, timers });
  const master = client.messageTrust(42);
  const context = {
    window: f.window, vaultUpdateQueue: Promise.resolve(), activeChatId: 17,
    chatStartupComplete: true, vaultSocket: { canChat: () => true },
    syncCatchUp: async () => f.calls.push(['catch-up']), conversationsById: {},
    messages: [], logToCryptoConsole: message => { if (!message.startsWith('[WebSocket]')) assert.fail(message); }
  };
  const socket = vaultChatSocket(f, context);
  socket.ready(sessionScope());
  socket.bind(sessionScope());
  f.window.iChatKeyVault.stopChat = () => f.calls.push(['stop']);
  const packed = Buffer.from(sealed.ciphertext, 'base64');
  const aad = JSON.stringify(['ichat-local-vmk-v1', 42, sealed.device_id, sealed.epoch,
    sealed.master.key_version, sealed.master.public_spki]);
  const vmk = new Uint8Array(await webcrypto.subtle.decrypt({
    name: 'AES-GCM', iv: packed.subarray(0, 12), additionalData: new TextEncoder().encode(aad)
  }, values.get('42:local_kek'), packed.subarray(12)));
  const body = await vault.openVault(42, vmk, installed.vault);
  for (const error of [new TypeError('offline'), new vault.VaultError('vault_request_failed', 503)]) {
    const version = installed.vault.vault_version + 1;
    body.trusted_peers['17'] = { current_master: { key_version: version } };
    installed.vault = await vault.sealVault(42, vmk, body, 1, version);
    refreshError = error;
    const before = refreshRequests;
    socket.event({ event: 'vault.updated' });
    await context.vaultUpdateQueue;
    assert.equal(refreshRequests, before + 1);
    assert.equal(client.state, 'unlocked');
    assert.deepEqual(client.messageTrust(42), master);
    assert.deepEqual(values.get('42:vmk_sealed'), sealed);
    assert.notEqual(client.messageTrust(17)?.current_master?.key_version, version);
    refreshError = undefined;
    assert.equal(timers.pending.size, 1);
    const [scheduled] = timers.pending.values();
    socket.state('reconnecting');
    assert.equal(timers.pending.size, 0);
    scheduled.run();
    socket.ready(sessionScope());
    socket.bind(sessionScope(), { stale: true });
    await context.vaultUpdateQueue;
    assert.equal(refreshRequests, before + 1);
    socket.bind(sessionScope());
    await context.vaultUpdateQueue;
    assert.equal(refreshRequests, before + 2);
    assert.equal(client.messageTrust(17).current_master.key_version, version);
    assert.equal(timers.pending.size, 0);
  }
  vmk.fill(0);
  assert.deepEqual(f.calls, []);
  const wait = defer();
  context.vaultUpdateQueue = wait.promise;
  socket.event({ event: 'vault.updated' });
  account = 43;
  values.set('43:vmk_sealed', { epoch: 8, ciphertext: 'destination-account' });
  wait.resolve();
  await context.vaultUpdateQueue;
  assert.equal(staleRequests, 1);
  assert.equal(client.state, 'unbound');
  assert.deepEqual(f.calls, [['stop'], ['replace', '/login/']]);
  assert.deepEqual(values.get('42:vmk_sealed'), sealed);
  assert.deepEqual(values.get('43:vmk_sealed'), { epoch: 8, ciphertext: 'destination-account' });
  assert.throws(() => client.messageTrust(42), { code: 'device_vmk_locked' });
});

test('vault.updated backs off at most three times and a rebind cannot resume cleared work', async () => {
  for (const cancel of ['limit', 'account', 'session', 'device', 'revoked', 'sign-out']) {
    const timers = vaultRetryTimers();
    const f = uiFixture({ state: 'unlocked', timers });
    const vault = f.window.iChatKeyVault;
    const scope = { user_id: 42, device_id: 'device', session_digest: 'a'.repeat(64) };
    let requests = 0;
    f.client.refresh = async () => {
      requests++;
      throw Object.assign(new Error('unavailable'), { status: 503 });
    };
    const context = { window: f.window, vaultUpdateQueue: Promise.resolve(), logToCryptoConsole() {} };
    const socket = vaultChatSocket(f, context);
    socket.ready(scope);
    socket.bind(scope);
    socket.event({ event: 'vault.updated' });
    await context.vaultUpdateQueue;
    assert.equal(timers.pending.size, 1);
    const [scheduled] = timers.pending.values();
    if (cancel === 'limit') {
      for (const delay of [500, 1000, 2000]) {
        timers.runNext(delay);
        await context.vaultUpdateQueue;
      }
      assert.equal(requests, 4);
    } else {
      socket.state('reconnecting');
      const rebound = { ...scope };
      if (cancel === 'account') rebound.user_id = 43;
      if (cancel === 'session') rebound.session_digest = 'b'.repeat(64);
      if (cancel === 'device') rebound.device_id = 'different-device';
      if (cancel === 'revoked') {
        socket.event({ event: 'device.revoked', data: scope });
        await flush();
      }
      if (cancel === 'sign-out') await vault.switchAccount('/logout/?mode=switch');
      assert.equal(timers.pending.size, 0);
      scheduled.run(); // A timer already dispatched before cancellation is also inert.
      socket.ready(rebound);
      socket.bind(rebound);
      await context.vaultUpdateQueue;
      assert.equal(requests, 1);
    }
    assert.equal(timers.pending.size, 0);
  }
});

test('vault.updated retry cap holds across repeated disconnect/reconnect cycles while requests fail with 503', async () => {
  const timers = vaultRetryTimers();
  const f = uiFixture({ state: 'unlocked', timers });
  const scope = { user_id: 42, device_id: 'device', session_digest: 'a'.repeat(64) };
  let requests = 0;
  let pendingRequest;
  f.client.refresh = async () => {
    requests++;
    pendingRequest = defer();
    await pendingRequest.promise;
    throw Object.assign(new Error('unavailable'), { status: 503 });
  };
  const context = { window: f.window, vaultUpdateQueue: Promise.resolve(), logToCryptoConsole() {} };
  const socket = vaultChatSocket(f, context);
  socket.ready(scope);
  socket.bind(scope);
  socket.event({ event: 'vault.updated' });

  for (let cycle = 0; cycle < 7; cycle++) {
    await flush();
    socket.state('reconnecting');
    if (pendingRequest) {
      const current = pendingRequest;
      pendingRequest = undefined;
      current.resolve();
    }
    await context.vaultUpdateQueue;
    socket.ready(scope);
    socket.bind(scope);
  }
  await flush();
  if (pendingRequest) pendingRequest.resolve();
  await context.vaultUpdateQueue;
  assert.equal(requests, 4);
  assert.equal(timers.pending.size, 0);
});

test('startup with a locally stored revoked device clears stale device slots and stays on page instead of redirecting to login', async () => {
  const browser = vm.createContext({ crypto: webcrypto, TextEncoder, TextDecoder, Uint8Array, atob, btoa, structuredClone });
  browser.window = browser;
  vm.runInContext(read('static/js/cross-signing.js'), browser);
  vm.runInContext(read('static/js/key-vault.js'), browser);
  const vault = browser.iChatKeyVault;
  const cross = browser.iChatCrossSigning;
  const values = new Map();
  const store = {
    readSlots: async (uid, names) => Object.fromEntries(names.map(name => [name, values.get(uid + ':' + name)])),
    writeSlots: async (uid, entries, remove = []) => {
      for (const name of remove) values.delete(uid + ':' + name);
      for (const [name, value] of Object.entries(entries)) values.set(uid + ':' + name, structuredClone(value));
    }
  };
  const [enc, sign] = await Promise.all([
    webcrypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']),
    webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'])
  ]);
  const staleDevice = {
    device_id: 'revoked-local-device-1',
    device_enc_public_spki: cross.b64(await webcrypto.subtle.exportKey('spki', enc.publicKey)),
    device_sign_public_spki: cross.b64(await webcrypto.subtle.exportKey('spki', sign.publicKey)),
    vmk_storage_mode: 'persistent'
  };
  values.set('42:device', staleDevice);
  values.set('42:device_enc', enc.privateKey);
  values.set('42:device_sign', sign.privateKey);
  values.set('42:vmk_sealed', { epoch: 1, ciphertext: 'stale-sealed' });

  let attachCalls = 0;
  const client = new vault.Client(42, store, async path => {
    if (path === 'vault/status/') {
      return { account_mode: 'v3_enrolled_compat', enabled_slots: [RECOVERY], slots: { [RECOVERY]: { slot_version: 1 } } };
    }
    if (path === 'vault/challenge/') return { challenge_nonce: 'nonce-1' };
    if (path === 'devices/' + staleDevice.device_id + '/attach-session/') {
      attachCalls++;
      throw new vault.VaultError('device_already_revoked', 409);
    }
    throw new Error('Unexpected path: ' + path);
  });

  const f = uiFixture({ liveClient: client, liveVault: vault });
  for (let i = 0; i < 40 && (!f.dispatched.includes('ichat:vault-ready') || !f.panel.open); i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(attachCalls, 1);
  assert.equal(client.state, 'unbound');
  assert.equal(values.has('42:device'), false);
  assert.equal(values.has('42:device_enc'), false);
  assert.equal(values.has('42:device_sign'), false);
  assert.equal(values.has('42:vmk_sealed'), false);
  assert.equal(f.panel.open, true);
  assert.equal(f.form('unlock').hidden, false);
  assert.deepEqual(f.calls, []);

  // A concurrent replacement device written by another tab before 409 returns must not be erased.
  const newerDevice = { ...staleDevice, device_id: 'newer-active-device-2' };
  values.set('42:device', staleDevice);
  values.set('42:device_enc', enc.privateKey);
  values.set('42:device_sign', sign.privateKey);
  values.set('42:vmk_sealed', { epoch: 2, ciphertext: 'newer-sealed' });
  const racingClient = new vault.Client(42, store, async path => {
    if (path === 'vault/status/') {
      return { account_mode: 'v3_enrolled_compat', enabled_slots: [RECOVERY], slots: { [RECOVERY]: { slot_version: 1 } } };
    }
    if (path === 'vault/challenge/') return { challenge_nonce: 'nonce-2' };
    if (path === 'devices/' + staleDevice.device_id + '/attach-session/') {
      values.set('42:device', newerDevice);
      throw new vault.VaultError('device_already_revoked', 409);
    }
    throw new Error('Unexpected path: ' + path);
  });
  assert.equal(await racingClient.connect(), 'unbound');
  assert.deepEqual(values.get('42:device'), newerDevice);
  assert.deepEqual(values.get('42:vmk_sealed'), { epoch: 2, ciphertext: 'newer-sealed' });

  // A concurrent replacement of pending_device while pending_registration still points at the revoked device
  // must clear only the revoked pending_registration and preserve the newer pending_device keys.
  values.clear();
  values.set('42:pending_device', staleDevice);
  values.set('42:pending_device_enc', enc.privateKey);
  values.set('42:pending_device_sign', sign.privateKey);
  values.set('42:pending_registration', { device_id: staleDevice.device_id });
  const pendingRacingClient = new vault.Client(42, store, async path => {
    if (path === 'vault/status/') {
      return { account_mode: 'v3_enrolled_compat', enabled_slots: [RECOVERY], slots: { [RECOVERY]: { slot_version: 1 } } };
    }
    if (path === 'vault/challenge/') return { challenge_nonce: 'nonce-3' };
    if (path === 'devices/' + staleDevice.device_id + '/attach-session/') {
      values.set('42:pending_device', newerDevice);
      throw new vault.VaultError('device_already_revoked', 409);
    }
    throw new Error('Unexpected path: ' + path);
  });
  assert.equal(await pendingRacingClient.connect(), 'unbound');
  assert.deepEqual(values.get('42:pending_device'), newerDevice);
  assert.equal(values.has('42:pending_registration'), false);
});

test('background refresh isolates sessions on explicit authentication and device failures', async () => {
  for (const [status, code] of [
    [401, 'vault_request_failed'], [403, 'device_revoked'], [403, 'device_not_bound'], [403, 'device_vmk_locked']
  ]) {
    const f = uiFixture({ state: 'unlocked' });
    const scope = { user_id: 42, device_id: 'device', session_digest: 'a'.repeat(64) };
    f.window.iChatKeyVault.bindSessionScope(scope);
    f.client.refresh = async () => { throw Object.assign(new Error(code), { status, code }); };
    assert.equal(await f.window.iChatKeyVault.onVaultUpdated(scope), false);
    assert.deepEqual(f.calls, [['discard', scope], ['replace', '/login/']]);
  }
});

test('revocation only stops the matching tab and never logs out the browser cookie', async () => {
  const oldTab = uiFixture({ state: 'unlocked' });
  const newTab = uiFixture({ state: 'unlocked' });
  const switchedTab = uiFixture({ state: 'unlocked' });
  const oldScope = { user_id: 42, device_id: 'before-reset', session_digest: 'a'.repeat(64), device_invalidated: true };
  const newScope = { user_id: 42, device_id: 'after-reset', session_digest: 'b'.repeat(64) };
  oldTab.window.iChatKeyVault.bindSessionScope(oldScope);
  newTab.window.iChatKeyVault.bindSessionScope(newScope);
  switchedTab.window.iChatKeyVault.bindSessionScope({ ...oldScope, user_id: 43 });
  await newTab.window.iChatKeyVault.onDeviceRevoked(oldScope);
  await switchedTab.window.iChatKeyVault.onDeviceRevoked(oldScope);
  await oldTab.window.iChatKeyVault.onDeviceRevoked(oldScope);
  assert.deepEqual(newTab.calls, []);
  assert.deepEqual(switchedTab.calls, []);
  assert.deepEqual(oldTab.calls, [['discard', oldScope], ['replace', '/login/']]);
});

test('4401 stops the page and moves to login, 4003 offers reload, and 503 restores the draft without blocking history', async () => {
  const conn = require('../../../static/js/chat-connection');
  const f = uiFixture({ state: 'unlocked' });
  const lifecycle = [];
  const socket = { readyState: 1, send() {}, close() {} };
  const connection = conn.createConnection({
    url: 'ws://test/', socketFactory: () => socket,
    onState: incoming => { lifecycle.push(incoming); if (incoming === 'auth_required') void f.window.iChatKeyVault.onDeviceRevoked(); }
  });
  connection.connect();
  socket.onclose({ code: 4401 });
  await flush();
  assert.equal(lifecycle.at(-1), 'auth_required');
  assert.deepEqual(f.calls, [['discard'], ['replace', '/login/']]);
  socket.onclose({ code: 4003 });
  assert.equal(lifecycle.at(-1), 'unsupported');
  const badge = new Element('div');
  let reloaded = false;
  const badgeContext = {
    window: { location: { reload: () => { reloaded = true; } } },
    document: { getElementById: () => badge, createElement: tag => new Element(tag) },
    connectionStatus: null, vaultText: (_key, fallback) => fallback, _t4: en => en
  };
  const { updateConnectionBadge } = chatExports(badgeContext, 'function updateConnectionBadge',
    '// T14 Helper: handle typing indicator', 'updateConnectionBadge');
  updateConnectionBadge('unsupported');
  assert.match(badge.innerHTML, /Reload this page/);
  badge.querySelector('button').emit('click');
  assert.equal(reloaded, true);

  const message = { id: 'm' };
  const updates = [];
  const state = {
    window: { showToast: text => updates.push(text) }, vaultText: (_, fallback) => fallback,
    recipientKeyChangedLabel: () => 'Changed', logToCryptoConsole() {},
    pendingOutgoingMessages: { m: { conversationId: 41, text: 'draft' } },
    messages: [message], restoreRejectedDraft: (...args) => updates.push(args),
    chatOutbox: { failed: (...args) => (updates.push(args), true) },
    patchMessageStatusInPlace: () => {}, showV3SendPausedNotice: () => updates.push('history remains readable')
  };
  const { handleWebSocketError, e2eeSendErrorLabel } = chatExports(state, 'function e2eeSendErrorLabel',
    'function tagLastMessageRow', 'handleWebSocketError, e2eeSendErrorLabel');
  await handleWebSocketError({ request_id: 'm', data: { code: 'v3_send_paused' } });
  assert.equal(e2eeSendErrorLabel('v3_send_paused'), 'Sending is temporarily paused. You can still read message history.');
  assert.deepEqual(updates[0], [41, 'draft']);
  assert.equal(updates[1][2], false);
  assert.equal(message.status, 'failed');
  assert.equal(updates[2], 'history remains readable');
});

test('Path B renders both genuine actions: import stores an old key and re-decrypts, rotate calls the separate atomic entry point', async () => {
  const actions = [];
  const calls = [];
  const record = { key_version: 4 };
  let input;
  const context = {
    window: {
      iChatKeyManager: { readCompatibilityBackup: async file => (calls.push(['read', file]), { record }) },
      iChatKeyVault: { current: () => ({
        importCompatibilityBackup: async input => calls.push(['import', input]),
        rotateCompatKey: async () => calls.push(['rotate'])
      }) },
      confirm: () => true
    },
    document: { createElement: () => (input = { click() {}, files: ['old.json'] }) },
    addRecoveryButton: (_row, label, action) => actions.push([label, action]),
    vaultText: (_key, fallback) => fallback,
    retryCurrentVaultFailures: async ({ legacyOnly }) => calls.push(['retry', legacyOnly]),
    clearE2EEKeyError() {}
  };
  const { addLegacyKeyRecoveryButtons } = chatExports(context, 'function addLegacyKeyRecoveryButtons',
    'function addRecoveryButton', 'addLegacyKeyRecoveryButtons');
  addLegacyKeyRecoveryButtons({});
  assert.deepEqual(actions.map(([label]) => label), ['Import an old key backup (JSON)', 'Rotate roaming compatibility key']);
  actions[0][1]();
  assert.equal(input.accept, '.json,application/json');
  await input.onchange();
  assert.deepEqual(calls, [['read', 'old.json'], ['import', record], ['retry', true]]);
  await actions[1][1]();
  assert.deepEqual(calls.at(-1), ['rotate']);
});

test('historical identity and revoked-device labels compose; first sending confirmation displays the actual fingerprint', () => {
  const { senderAuthWarningLabel } = chatExports({ vaultText: (_, fallback) => fallback },
    'function senderAuthWarningLabel', 'function renderFileMessageBubble', 'senderAuthWarningLabel');
  assert.equal(senderAuthWarningLabel('historical_master,revoked_device_history'),
    'Sent by this contact’s previously verified identity · Historical message from a removed device');
  let prompt;
  const ctx = {
    window: { confirm: message => { prompt = message; return false; } },
    conversations: [{ peer_id: 6, name: 'Test contact' }],
    vaultText: (_, fallback, replacement) => fallback.replace('%s', replacement)
  };
  chatExports(ctx, 'window.confirmE2EEUpgrade =', 'window.showE2EECompatibilityNotice =', '');
  assert.equal(ctx.window.confirmE2EEUpgrade({ peerId: 6, master: { fingerprint: 'fingerprint-6' } }), false);
  assert.match(prompt, /Test contact.*\n\nfingerprint-6$/s);
});


test('real WebCrypto builds Tier 2 dual proofs, rotates the right epochs, and resets a locked root without reading history first', async () => {
  global.window = {
    crypto: require('node:crypto').webcrypto,
    iChatDesktop: { secureStorage: { isAvailable: async () => false } }
  };
  require('../../../static/js/authenticated-e2ee');
  const C = require('../../../static/js/cross-signing');
  const V = require('../../../static/js/key-vault');
  require('../../../static/js/key-manager');

  const km = window.iChatKeyManager;
  const uid = 42;
  const recovery = V.generateRecovery();
  const replacement = V.generateRecovery();
  const pin = '73490628';
  let installed;
  let keys = [];
  let owner;
  let target;
  let nonce = 0;
  let resetOnly = false;
  let compatibility;

  function localStore() {
    const data = new Map();
    return {
      readSlots: async (_uid, names) => Object.fromEntries(names.map(name => [name, data.get(name)])),
      writeSlots: async (_uid, entries, remove = []) => {
        for (const name of remove) data.delete(name);
        for (const [name, value] of Object.entries(entries)) data.set(name, structuredClone(value));
      },
      generateCompatibility: km.generateCompatibility,
      compatibilityMatches: km.compatibilityMatches,
      migrateCompatibility: async () => ({ path: 'new', roaming: {} }),
      installCompatibility: async (_uid, active, roaming) => {
        assert(active);
        assert(roaming[active.key_version]?.private_key.d);
        compatibility = roaming;
      }
    };
  }

  function register(data) {
    return {
      ...data, is_revoked: false, requires_fresh_unlock: false,
      certificates: [{
        ssk_version: data.ssk_version, ssk_signature: data.ssk_signature,
        ssk_public_spki: installed.ssk.public_spki, master_signature: installed.ssk.master_signature,
        master_key_version: installed.msk.key_version, master_public_spki: installed.msk.public_spki,
        master_fingerprint: installed.msk.fingerprint
      }]
    };
  }

  function install(data) {
    installed = structuredClone(data);
    owner = register(data.device);
    keys = [...keys.map(key => ({ ...key, is_active: false })),
      { ...data.compat_key, user_id: uid, is_active: true, key_version: keys.length + 1 }];
    return { device: owner };
  }

  async function transport(path, data) {
    switch (path) {
      case 'fingerprints/':
        assert.equal(resetOnly, false, 'locked root reset cannot read the key history');
        return { user_id: uid, keys };
      case 'vault/status/':
      case 'vault/status/?rotation=1':
        if (!installed) return { account_mode: 'legacy_v2', slots: {}, enabled_slots: [] };
        return {
          account_mode: 'v3_enrolled_compat', slots: installed.slots, enabled_slots: Object.keys(installed.slots),
          root_version: installed.root_envelope.root_version, root_wrap_version: installed.root_envelope.root_wrap_version,
          vmk_epoch: installed.vault.vmk_epoch, vault_version: installed.vault.vault_version,
          pin_slot_version: installed.slots[PIN]?.slot_version || 0,
          next_versions: { msk: installed.msk.key_version + 1, ssk: installed.ssk.key_version + 1,
            usk: installed.usk.key_version + 1, backup: installed.backup_key.backup_epoch + 1, compat: keys.length + 1 }
        };
      case 'vault/init/':
        return install(data);
      case 'vault/':
        assert.equal(data.expected_vault_version, installed.vault.vault_version);
        assert.equal(data.vault.vmk_epoch, installed.vault.vmk_epoch);
        installed.vault = data.vault;
        return data.vault;
      case 'vault/challenge/':
        return { challenge_nonce: 'test-nonce-' + ++nonce };
      case 'vault/unlock/':
        assert.equal(data.auth_verifier, installed.slots[data.slot_type].auth_verifier);
        return {
          ...installed.slots[data.slot_type], vault: installed.vault, root_envelope: installed.root_envelope,
          unlock_token: 'test-token'
        };
      case 'devices/':
        if (!data) return { devices: [owner, target] };
        target = register(data);
        return { device: target };
      case 'devices/lookup/?user_id=42':
        return { users: [{ user_id: uid, devices: [owner, target] }] };
      case 'vault/reset/': {
        assert.equal(data.expected_vault_version, installed.vault.vault_version);
        assert.equal(data.vault.vault_version, installed.vault.vault_version + 1);
        assert.equal(data.vault.vmk_epoch, installed.vault.vmk_epoch + 1);
        if (data.tier === 'compromised_root') {
          assert.equal(resetOnly, true);
          assert.equal(data.password, 'account password');
          assert.equal(data.root_envelope.root_version, installed.root_envelope.root_version + 1);
          assert.equal(data.root_envelope.root_wrap_version, installed.root_envelope.root_wrap_version + 1);
          assert.equal(data.msk.key_version, installed.msk.key_version + 1);
          assert.notEqual(data.device.device_id, owner.device_id);
          assert.deepEqual(Object.keys(data.slots), [RECOVERY]);
          for (const forbidden of ['private_key', 'encKey', 'signKey']) assert(!(forbidden in data.device));
          resetOnly = false;
          return install(data);
        }
        assert.equal(data.tier, 'compromised_device');
        assert.equal(data.device_id, target.device_id);
        assert.equal(data.backup_key.backup_epoch, installed.backup_key.backup_epoch + 1);
        const wrapped = {
          slots: Object.fromEntries(Object.entries(data.slots).map(([type, slot]) => [type, slot.wrapped_payload])),
          vault: data.vault, ssk: data.ssk, usk: data.usk, backup_key: data.backup_key, compat_key: data.compat_key,
          certificates: data.certificates, vmk_wraps: data.vmk_wraps, revoke_device_id: target.device_id
        };
        for (const [type, proposal] of Object.entries(data.slots)) {
          const { action, proof, wrapped_payload: slot } = proposal;
          assert.equal(action, type === RECOVERY ? 'replace' : 'update');
          assert.equal(proof.auth_slot_type, PIN);
          assert.equal(proof.auth_verifier, installed.slots[PIN].auth_verifier);
          assert.notEqual(slot.kdf_salt, installed.slots[type].kdf_salt);
          const signed = await C.payload.slot(uid, installed.msk.key_version, type, action, installed.slots[type].slot_version,
            slot.slot_version, slot.auth_verifier, wrapped, proof.challenge_nonce);
          assert(await C.verify(installed.msk.public_spki, signed, proof.msk_signature));
        }
        assert.deepEqual(Object.keys(wrapped.certificates), [owner.device_id]);
        assert(await C.verify(data.ssk.public_spki, C.payload.device(uid, data.ssk.key_version, owner),
          wrapped.certificates[owner.device_id]));
        assert.deepEqual(wrapped.vmk_wraps, {});
        const oldMSK = installed.msk;
        installed = { ...installed, ...wrapped, msk: oldMSK };
        target.is_revoked = true;
        keys = [...keys.map(key => ({ ...key, is_active: false })),
          { ...data.compat_key, user_id: uid, is_active: true, key_version: keys.length + 1 }];
        return data.vault;
      }
      default:
        if (path.startsWith('vault/?')) return { vault: installed.vault };
        throw new Error('Unexpected transport: ' + path);
    }
  }

  const primary = new V.Client(uid, localStore(), transport);
  const second = new V.Client(uid, localStore(), transport);
  assert.equal(await primary.connect(), 'legacy_v2');
  await primary.initialize(recovery, pin);
  const originalBackup = compatibility[1];
  const originalActive = keys[0].identity_public_key;
  await primary.importCompatibilityBackup(originalBackup);
  assert.equal(keys[0].identity_public_key, originalActive);
  assert.equal(keys.length, 1, 'import should leave compatibility rotation as its own action');
  assert.equal(await second.connect(), 'unbound');
  await second.unlock(RECOVERY, recovery);
  await primary.revokeDevice(target.device_id, { existing: { [PIN]: pin }, replacements: { [RECOVERY]: replacement } });
  assert.equal(target.is_revoked, true);
  const newDevice = new V.Client(uid, localStore(), transport);
  assert.equal(await newDevice.connect(), 'unbound');
  resetOnly = true;
  await newDevice.resetRoot('account password', V.generateRecovery());
  assert.equal(newDevice.state, 'unlocked');
  assert.equal(keys.at(-1).key_version, 3);
});
