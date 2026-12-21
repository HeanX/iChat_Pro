const assert = require('node:assert/strict');
const { test } = require('node:test');

const details = require('../../../static/js/e2ee-details.js');

const V3 = details.V3_ALGORITHM;
const HPKE = details.HPKE_ALGORITHM;
const LEGACY = details.LEGACY_ALGORITHM;

// 64-char base64 blob (432 bytes when decoded) - never shown in full.
const LONG_CIPHER = ('ABCDEFGHIJ' + 'abcdefghijklmnopqrst' + 'QRSTUVWXYZ123456').repeat(2);
const CONV = { id: 1, type: 'single' };

function v3Message(overrides = {}) {
  return {
    id: 42,
    algorithm: V3,
    rawPayload: {
      algorithm: V3,
      body_ciphertext: LONG_CIPHER,
      body_nonce: 'AAAAAAAAAAAAAAAAAAAAAA==',
      body_auth_tag: 'BBBBBBBBBBBBBBBBBBBBBB==',
    },
    isSelf: false,
    senderAuthWarning: null,
    ...overrides,
  };
}

test('truncatedFragment only ever exposes a bounded prefix', () => {
  const view = details.truncatedFragment(LONG_CIPHER);
  assert.equal(view.fragment.length, details.MAX_FRAGMENT_CHARS);
  assert.ok(view.fragment.length < LONG_CIPHER.length);
  assert.equal(view.chars, LONG_CIPHER.length);
  assert.equal(view.truncated, true);
  assert.equal(view.fragment, LONG_CIPHER.slice(0, details.MAX_FRAGMENT_CHARS));
});

test('buildModel shows algorithm, number and bounded fragment without leaking ciphertext', () => {
  const model = details.buildModel({ msg: v3Message(), conv: CONV, language: 'zh' });
  assert.equal(model.ok, true);
  assert.equal(model.algorithm, V3);
  assert.equal(model.numberText, '42');
  assert.ok(model.fragment.length <= details.MAX_FRAGMENT_CHARS);
  const dumped = JSON.stringify(model);
  assert.equal(dumped.includes(LONG_CIPHER), false, 'full ciphertext must never appear in the model');
  assert.equal(dumped.includes('机密消息正文'), false, 'no plaintext content is ever attached to the model');
  assert.match(model.fragmentText, /共 92 个字符/);
});

test('buildModel keeps the whole ciphertext out even for short envelopes', () => {
  const short = 'aGVsbG8gd29ybGQh'; // 16 chars, valid base64
  const msg = v3Message({ rawPayload: { algorithm: V3, body_ciphertext: short } });
  const model = details.buildModel({ msg, conv: CONV, language: 'zh' });
  // Short ciphertexts are never shown in full either: at most half is exposed.
  assert.equal(model.fragment, short.slice(0, 8));
  assert.equal(model.fragment.length, 8);
  assert.equal(model.fragmentTruncated, true);
  assert.equal(model.fragmentChars, 16);
  assert.match(model.fragmentText, /开头 8 个字符/);
  assert.match(model.fragmentText, /共 16 个字符/);
  const dumped = JSON.stringify(model);
  assert.equal(dumped.includes(short), false, 'short ciphertext must never appear in full either');
});

test('truncatedFragment caps short ciphers at half their length, long ones at 16', () => {
  // 4-char base64: only half (2 chars) is ever exposed, marked truncated.
  const tiny = details.truncatedFragment('QUJD');
  assert.equal(tiny.fragment, 'QU');
  assert.equal(tiny.chars, 4);
  assert.equal(tiny.truncated, true);
  // 8-char base64: half (4 chars).
  const small = details.truncatedFragment('QUJDRA==');
  assert.equal(small.fragment, 'QUJD');
  assert.equal(small.chars, 8);
  assert.equal(small.truncated, true);
  // 23 chars: half (11) is shown, under the 16-char cap.
  const edge = details.truncatedFragment('A'.repeat(23));
  assert.equal(edge.fragment.length, 11);
  assert.equal(edge.chars, 23);
  assert.equal(edge.truncated, true);
  // 24 chars: exactly half (12), still under the cap.
  const at24 = details.truncatedFragment('A'.repeat(24));
  assert.equal(at24.fragment.length, 12);
  assert.equal(at24.chars, 24);
  assert.equal(at24.truncated, true);
  // Invariant across sizes: the exposed prefix is at most min(half, 16)
  // characters and is always strictly shorter than the ciphertext itself.
  for (let len = 1; len <= 96; len++) {
    const view = details.truncatedFragment('x'.repeat(len));
    assert.equal(view.fragment.length, Math.min(16, Math.floor(len / 2)), `len=${len}`);
    assert.ok(view.fragment.length < len, `full ciphertext leaked for len=${len}`);
    assert.equal(view.chars, len);
    assert.equal(view.truncated, true, `len=${len}`);
  }
});

test('non-base64 or missing ciphertext renders the no-ciphertext state', () => {
  const model = details.buildModel({
    msg: v3Message({ rawPayload: { algorithm: V3, body_ciphertext: 'not base64!!' } }),
    conv: CONV,
    language: 'zh',
  });
  assert.equal(model.fragment, null);
  assert.equal(model.fragmentText, '该消息没有可展示的密文。');
});

test('blocked messages are refused with a concrete reason', () => {
  const cases = [
    [v3Message({ isDeleted: true }), 'deleted'],
    [v3Message({ isRecalled: true }), 'recalled'],
    [v3Message({ status: 'recalled' }), 'recalled'],
    [v3Message({ isSystem: true }), 'system'],
    [v3Message({ decryptError: true }), 'undecryptable'],
    [v3Message({ read_expires_at: new Date(Date.now() - 1000).toISOString() }), 'expired'],
    [v3Message({ conversation_id: 7 }), 'cross_conversation'],
    [v3Message({ rawPayload: { algorithm: V3, body_ciphertext: LONG_CIPHER, group_id: 9 } }), 'cross_conversation'],
    [null, 'no_message'],
  ];
  for (const [msg, expected] of cases) {
    assert.equal(details.blockedReason(msg, CONV), expected, expected);
    const model = details.buildModel({ msg, conv: CONV, language: 'zh' });
    assert.equal(model.ok, false);
    assert.equal(model.reason, expected);
    assert.ok(model.reasonText && model.reasonText.length > 0);
  }
});

test('matching conversation envelope passes the guard', () => {
  const msg = v3Message();
  msg.rawPayload.conversation_id = 1;
  assert.equal(details.blockedReason(msg, CONV), null);
  assert.equal(details.blockedReason(v3Message(), { id: 1, type: 'group' }), null);
});

test('mismatched conversation envelopes are refused in every variant', () => {
  // Top-level conversation_id mismatch.
  assert.equal(details.blockedReason(v3Message({ conversation_id: 99 }), CONV), 'cross_conversation');
  // Envelope-declared conversation mismatch.
  assert.equal(
    details.blockedReason(v3Message({ rawPayload: { algorithm: V3, body_ciphertext: LONG_CIPHER, conversation_id: 99 } }), CONV),
    'cross_conversation'
  );
  // Group envelope mismatch.
  assert.equal(
    details.blockedReason(v3Message({ rawPayload: { algorithm: V3, body_ciphertext: LONG_CIPHER, group_id: 99 } }), CONV),
    'cross_conversation'
  );
  // Conversation-type mismatch.
  assert.equal(
    details.blockedReason(v3Message({ rawPayload: { algorithm: V3, body_ciphertext: LONG_CIPHER, conversation_id: 1, conversation_type: 'group' } }), CONV),
    'cross_conversation'
  );

  // The rendered model shows the mismatch reason and leaks no ciphertext.
  const model = details.buildModel({ msg: v3Message({ conversation_id: 99 }), conv: CONV, language: 'zh' });
  assert.equal(model.ok, false);
  assert.equal(model.reason, 'cross_conversation');
  assert.equal(model.reasonText, '消息不属于当前会话');
  const dumped = JSON.stringify(model);
  assert.equal(dumped.includes(LONG_CIPHER), false, 'refused models must not carry the ciphertext');
});

test('R3: inner/outer identifier and algorithm conflicts are refused', () => {
  // Inner message_id conflicts with the outer message id.
  assert.equal(details.blockedReason(
    v3Message({ rawPayload: { algorithm: V3, message_id: 99, body_ciphertext: LONG_CIPHER } }),
    CONV), 'envelope_conflict');
  // Outer and inner algorithm disagree.
  assert.equal(details.blockedReason(
    v3Message({ rawPayload: { algorithm: HPKE, body_ciphertext: LONG_CIPHER } }),
    CONV), 'envelope_conflict');
  // conversation_id and group_id inside one envelope disagree.
  assert.equal(details.blockedReason(
    v3Message({ rawPayload: { algorithm: V3, conversation_id: 1, group_id: 2, body_ciphertext: LONG_CIPHER } }),
    CONV), 'envelope_conflict');
  // Top-level and envelope conversation_type disagree.
  assert.equal(details.blockedReason(
    v3Message({ conversation_type: 'group', rawPayload: { algorithm: V3, conversation_type: 'single', body_ciphertext: LONG_CIPHER } }),
    CONV), 'envelope_conflict');
  // A consistent envelope passes.
  assert.equal(details.blockedReason(
    v3Message({ rawPayload: { algorithm: V3, message_id: 42, conversation_id: 1, conversation_type: 'single', body_ciphertext: LONG_CIPHER } }),
    CONV), null);
  // The rendered model carries the conflict reason and no ciphertext.
  const model = details.buildModel({
    msg: v3Message({ rawPayload: { algorithm: V3, message_id: 99, body_ciphertext: LONG_CIPHER } }),
    conv: CONV, language: 'zh',
  });
  assert.equal(model.ok, false);
  assert.equal(model.reason, 'envelope_conflict');
  assert.equal(JSON.stringify(model).includes(LONG_CIPHER), false);
});

test('R1: unknown algorithm gets no-evidence verdict, no flow and no legacy fallback', () => {
  const unknown = 'MADE-UP-ALGO-9';
  const model = details.buildModel({
    msg: { id: 9, algorithm: unknown, rawPayload: { algorithm: unknown, ciphertext: LONG_CIPHER }, isSelf: false },
    conv: CONV,
    language: 'zh',
  });
  assert.equal(model.ok, true);
  assert.equal(model.algorithmKnown, false);
  assert.notEqual(model.verdict.state, 'legacy', 'unknown algorithms must not fall back to the legacy verdict');
  assert.equal(model.verdict.state, 'unknown');
  assert.equal(model.verdictText, '无法判定');
  assert.equal(model.verdictDesc, '当前信息不足，不能给出安全结论。');
  assert.equal(model.flow, null, 'unknown algorithms have no flow diagram');
  // A direct authVerdict call agrees, with and without an envelope.
  assert.equal(details.authVerdict({ algorithm: unknown, rawPayload: { algorithm: unknown } }).state, 'unknown');
  assert.equal(details.authVerdict({ algorithm: unknown }).state, 'unknown');
  // And without any algorithm at all nothing can claim authentication.
  const noAlgo = details.authVerdict({ id: 10, senderAuthWarning: 'historical_master' });
  assert.notEqual(noAlgo.state, 'historical');
  assert.equal(noAlgo.state, 'unknown');
});

test('v3 verdict follows the authenticated-e2ee authority record', () => {
  const verified = details.buildModel({
    msg: v3Message(),
    conv: CONV,
    language: 'zh',
    authenticatedE2EE: { messageAuthority: () => ({ status: 'normal', warnings: [] }) },
  });
  assert.equal(verified.verdict.state, 'verified');
  assert.equal(verified.verdictText, '已通过认证');

  const historical = details.buildModel({
    msg: v3Message(),
    conv: CONV,
    language: 'zh',
    authenticatedE2EE: { messageAuthority: () => ({ status: 'warning', warnings: ['historical_master'] }) },
  });
  assert.equal(historical.verdict.state, 'historical');
  assert.equal(historical.verdictText, '已认证 · 历史密钥');

  const unknown = details.buildModel({ msg: v3Message(), conv: CONV, language: 'zh' });
  assert.equal(unknown.verdict.state, 'unknown');
  assert.equal(unknown.verdictText, '无法判定');
});

test('v3 verdict: verified requires explicit normal status and no warnings', () => {
  // normal status but any warning present disqualifies "verified".
  const warned = details.buildModel({
    msg: v3Message(),
    conv: CONV,
    language: 'zh',
    authenticatedE2EE: { messageAuthority: () => ({ status: 'normal', warnings: ['revoked_device_history'] }) },
  });
  assert.notEqual(warned.verdict.state, 'verified');
  assert.equal(warned.verdict.state, 'historical');

  const downgraded = details.buildModel({
    msg: v3Message(),
    conv: CONV,
    language: 'zh',
    authenticatedE2EE: { messageAuthority: () => ({ status: 'normal', warnings: ['legacy'] }) },
  });
  assert.notEqual(downgraded.verdict.state, 'verified');
  assert.equal(downgraded.verdict.state, 'legacy');

  // A non-normal status can never yield verified either.
  const statusWarn = details.buildModel({
    msg: v3Message(),
    conv: CONV,
    language: 'zh',
    authenticatedE2EE: { messageAuthority: () => ({ status: 'warning', warnings: [] }) },
  });
  assert.notEqual(statusWarn.verdict.state, 'verified');
  assert.equal(statusWarn.verdict.state, 'unverified');

  // No authority record at all (even with the auth module present) stays unknown.
  const noRecord = details.buildModel({
    msg: v3Message(),
    conv: CONV,
    language: 'zh',
    authenticatedE2EE: { messageAuthority: () => null },
  });
  assert.equal(noRecord.verdict.state, 'unknown');
  assert.equal(noRecord.verdictText, '无法判定');

  // Explicit normal with an empty warning list is the only verified path.
  const verified = details.buildModel({
    msg: v3Message(),
    conv: CONV,
    language: 'zh',
    authenticatedE2EE: { messageAuthority: () => ({ status: 'normal', warnings: [] }) },
  });
  assert.equal(verified.verdict.state, 'verified');
});

test('v2 HPKE verdict: no evidence is always unknown, never verified', () => {
  // No per-message signature exists on v2: even our own messages with an
  // explicit null warning stay unknown.
  const own = details.buildModel({
    msg: { id: 1, algorithm: HPKE, rawPayload: { algorithm: HPKE, ciphertext: LONG_CIPHER }, isSelf: true, senderAuthWarning: null },
    conv: CONV,
    language: 'zh',
  });
  assert.equal(own.verdict.state, 'unknown');
  assert.notEqual(own.verdict.state, 'verified', 'v2 without evidence must never be verified');
  assert.equal(own.verdictText, '无法判定');

  // Same when the senderAuthWarning field is absent entirely.
  const silent = details.buildModel({
    msg: { id: 2, algorithm: HPKE, rawPayload: { algorithm: HPKE, ciphertext: LONG_CIPHER }, isSelf: true },
    conv: CONV,
    language: 'zh',
  });
  assert.equal(silent.verdict.state, 'unknown');

  // A direct authVerdict call agrees with the model.
  assert.equal(details.authVerdict({ algorithm: HPKE, rawPayload: { algorithm: HPKE } }).state, 'unknown');

  // R1 regression: v2 `historical_key` only means the sender key version did
  // not match the local trust records. It must NEVER be shown as an
  // authenticated message nor claim any signature is valid.
  const historical = details.buildModel({
    msg: { id: 3, algorithm: HPKE, rawPayload: { algorithm: HPKE, ciphertext: LONG_CIPHER }, isSelf: false, senderAuthWarning: 'historical_key' },
    conv: CONV,
    language: 'zh',
  });
  assert.equal(historical.verdict.state, 'trustMismatch');
  assert.notEqual(historical.verdict.state, 'historical');
  assert.notEqual(historical.verdict.state, 'verified');
  assert.equal(historical.verdictText, '信任记录未匹配');
  assert.equal(historical.verdictDesc, '发送方密钥版本未与当前信任记录匹配，客户端没有可确认发送方签名真实性的证据。');
  assert.match(historical.verdictDesc, /信任记录/);
  assert.equal(/签名有效|已认证|历史签名/.test(historical.verdictDesc), false,
    'the copy must not claim any historical signature validity');

  // Same signal without a raw envelope (algorithm still known) agrees.
  const direct = details.authVerdict({ algorithm: HPKE, rawPayload: { algorithm: HPKE }, senderAuthWarning: 'historical_key' });
  assert.equal(direct.state, 'trustMismatch');
});

test('legacy messages are never reported as authenticated', () => {
  const model = details.buildModel({
    msg: { id: 3, algorithm: LEGACY, rawPayload: { algorithm: LEGACY, ciphertext: LONG_CIPHER, nonce: 'A==', auth_tag: 'B==' }, isSelf: false },
    conv: CONV,
    language: 'zh',
  });
  assert.equal(model.verdict.state, 'legacy');
  assert.equal(model.verdictText, '未认证（旧版格式）');
  assert.equal(model.flow[1], '旧版 AES-GCM');
});

test('flow diagram differs per algorithm and ends at decryption', () => {
  const v3 = details.buildModel({ msg: v3Message(), conv: CONV, language: 'zh' });
  assert.deepEqual(v3.flow, ['明文', 'AES-256-GCM 加密', '服务端只存密文', '接收方解密']);
  const hpke = details.buildModel({
    msg: { id: 1, algorithm: HPKE, rawPayload: { algorithm: HPKE, ciphertext: LONG_CIPHER }, isSelf: false, senderAuthWarning: null },
    conv: CONV,
    language: 'zh',
  });
  assert.deepEqual(hpke.flow, ['明文', 'HPKE 加密', '服务端只存密文', '接收方解密']);
});

test('english labels switch correctly', () => {
  const model = details.buildModel({
    msg: v3Message(),
    conv: CONV,
    language: 'en',
    authenticatedE2EE: { messageAuthority: () => ({ status: 'normal', warnings: [] }) },
  });
  assert.equal(model.title, 'Encryption details');
  assert.equal(model.verdictText, 'Verified');
  assert.equal(model.labels.close, 'Close');
});

// ── controller / entry smoke tests with a minimal DOM stub ────────────────

function makeElement(id) {
  const classes = new Set();
  const el = {
    id: id || '',
    children: [],
    listeners: {},
    attrs: {},
    style: {},
    innerHTML: '',
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      contains: (c) => classes.has(c),
    },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return this.attrs[k] !== undefined ? this.attrs[k] : null; },
    addEventListener(name, fn) { (this.listeners[name] = this.listeners[name] || []).push(fn); },
    appendChild(child) { this.children.push(child); },
    focus() {},
    querySelector: () => null,
    querySelectorAll(selector) {
      // Minimal support for the picker buttons: parse them out of the
      // rendered innerHTML so click handlers can be exercised in tests.
      if (selector === '[data-e2ee-id]') {
        if (this._pickerHtml === this.innerHTML) return this._pickerButtons; const buttons = [];
        const re = /data-e2ee-id="([^"]+)"/g;
        let match;
        while ((match = re.exec(String(this.innerHTML))) !== null) {
          const btn = makeElement();
          btn.attrs['data-e2ee-id'] = match[1];
          buttons.push(btn);
        }
        this._pickerHtml = this.innerHTML; this._pickerButtons = buttons; return buttons;
      }
      return [];
    },
    fire(name, event) { (this.listeners[name] || []).forEach(fn => fn(event || { preventDefault() {} })); },
  };
  return el;
}

function fakeDoc() {
  const created = [];
  const registered = new Map();
  const docListeners = {};
  const body = makeElement('body');
  const doc = {
    body,
    createElement() { const el = makeElement(); created.push(el); return el; },
    getElementById(id) {
      if (registered.has(id)) return registered.get(id);
      return created.find(el => el.id === id) || null;
    },
    addEventListener(name, fn) { (docListeners[name] = docListeners[name] || []).push(fn); },
    readyState: 'complete',
    fireDoc(name, event) { (docListeners[name] || []).forEach(fn => fn(event)); },
    register(id, el) { registered.set(id, el); },
  };
  doc.__created = created;
  return doc;
}

function fakeWindow(state, doc) {
  return {
    activeChatId: state.conv ? state.conv.id : null,
    conversationsById: state.conv ? { [state.conv.id]: state.conv } : {},
    messages: state.messages || [],
    currentLanguage: 'zh',
    visualViewport: { height: 700, addEventListener() {} },
    document: doc,
  };
}

test('controller opens, re-renders and closes', () => {
  const doc = fakeDoc();
  const state = { conv: CONV, messages: [v3Message()] };
  const win = fakeWindow(state, doc);
  const controller = details.createController({
    document: doc,
    window: win,
    getState: () => state,
  });
  assert.equal(controller.isOpen(), false);
  assert.equal(controller.open(), true);
  assert.equal(controller.isOpen(), true);
  const sheet = doc.getElementById('e2ee-details-sheet');
  assert.ok(sheet);
  assert.ok(sheet.innerHTML.includes('加密详情'));
  assert.ok(sheet.innerHTML.includes('HPKE-Auth-P256-MEK-v3'));
  assert.ok(sheet.innerHTML.includes('#42'));
  controller.close();
  assert.equal(controller.isOpen(), false);
});

test('controller filters recalled/deleted messages out of the picker', () => {
  const doc = fakeDoc();
  const state = { conv: CONV, messages: [v3Message({ isRecalled: true, id: 41 }), v3Message({ id: 42 })] };
  const controller = details.createController({
    document: doc,
    window: fakeWindow(state, doc),
    getState: () => state,
  });
  assert.equal(controller.open(41), false);
  assert.equal(controller.isOpen(), false);
  // #41 is recalled, so opening it explicitly is refused; open #42 directly instead.
  assert.equal(controller.open(42), true);
  const sheet = doc.getElementById('e2ee-details-sheet');
  assert.ok(sheet.innerHTML.includes('#42'));
  assert.equal(sheet.innerHTML.includes('#41'), false);
  // And a conversation with only a recalled message shows the empty state.
  const doc2 = fakeDoc();
  const state2 = { conv: CONV, messages: [v3Message({ isRecalled: true })] };
  const controller2 = details.createController({
    document: doc2,
    window: fakeWindow(state2, doc2),
    getState: () => state2,
  });
  controller2.open();
  assert.ok(doc2.getElementById('e2ee-details-sheet').innerHTML.includes('当前会话还没有可查看的消息。'));
});

test('controller refuses messages from a different conversation', () => {
  const doc = fakeDoc();
  // #50 declares conversation_id 7, so it is filtered out of the candidates
  // of conversation #1 and must never be openable, directly or by fallback.
  const state = { conv: CONV, messages: [v3Message({ id: 50, conversation_id: 7 }), v3Message({ id: 42 })] };
  const controller = details.createController({
    document: doc,
    window: fakeWindow(state, doc),
    getState: () => state,
  });
  assert.equal(controller.open(50), false);
  assert.equal(controller.isOpen(), false);
  // The refusal happens before any render: either no sheet exists yet, or
  // the sheet stays closed and shows nothing for the foreign message #50.
  const sheetAfterRefusal = doc.getElementById('e2ee-details-sheet');
  assert.ok(
    sheetAfterRefusal === null ||
      (!controller.isOpen() && !sheetAfterRefusal.innerHTML.includes('#50')),
    'refused open must not render #50'
  );

  // Without an explicit id, the fallback also skips the foreign message.
  assert.equal(controller.open(), true);
  assert.ok(doc.getElementById('e2ee-details-sheet').innerHTML.includes('#42'));
  assert.equal(doc.getElementById('e2ee-details-sheet').innerHTML.includes('#50'), false);
});

test('controller falls back to the empty state without candidates', () => {
  const doc = fakeDoc();
  const state = { conv: CONV, messages: [] };
  const controller = details.createController({
    document: doc,
    window: fakeWindow(state, doc),
    getState: () => state,
  });
  controller.open();
  const sheet = doc.getElementById('e2ee-details-sheet');
  assert.ok(sheet.innerHTML.includes('当前会话还没有可查看的消息。'));
});

test('bootstrap wires the composer banner as the entry point', () => {
  const doc = fakeDoc();
  const banner = makeElement('chat-input-security-banner');
  doc.register('chat-input-security-banner', banner);
  const state = { conv: CONV, messages: [v3Message()] };
  const win = fakeWindow(state, doc);
  const controller = details.bootstrap({ document: doc, window: win });
  assert.ok(controller);
  assert.equal(banner.getAttribute('role'), 'button');

  banner.fire('click');
  assert.equal(controller.isOpen(), true);
  banner.fire('click');
  assert.equal(controller.isOpen(), false);

  banner.fire('click');
  doc.fireDoc('keydown', { key: 'Escape', preventDefault() {} });
  assert.equal(controller.isOpen(), false);
});

test('bootstrap entry refuses to open without an active conversation', () => {
  const doc = fakeDoc();
  const banner = makeElement('chat-input-security-banner');
  doc.register('chat-input-security-banner', banner);
  const win = fakeWindow({ conv: null, messages: [] }, doc);
  const controller = details.bootstrap({ document: doc, window: win });
  banner.fire('click');
  assert.equal(controller.isOpen(), false);
});

test('R3: expired messages are excluded from candidates and cannot be opened', () => {
  const doc = fakeDoc();
  const expired = v3Message({ id: 7, read_expires_at: new Date(Date.now() - 1000).toISOString() });
  const state = { conv: CONV, messages: [expired, v3Message({ id: 42 })] };
  const controller = details.createController({
    document: doc,
    window: fakeWindow(state, doc),
    getState: () => state,
  });
  assert.equal(controller.open(7), false, 'an expired message can never be opened');
  assert.equal(controller.isOpen(), false);
  // The fallback skips the expired message and lands on the valid one.
  assert.equal(controller.open(), true);
  const sheet = doc.getElementById('e2ee-details-sheet');
  assert.ok(sheet.innerHTML.includes('#42'));
  assert.equal(sheet.innerHTML.includes('#7"'), false);
});

test('R3: a conversation with exactly one valid message is still viewable', () => {
  const doc = fakeDoc();
  const state = { conv: CONV, messages: [v3Message({ id: 42 })] };
  const controller = details.createController({
    document: doc,
    window: fakeWindow(state, doc),
    getState: () => state,
  });
  assert.equal(controller.open(), true);
  const sheet = doc.getElementById('e2ee-details-sheet');
  assert.ok(sheet.innerHTML.includes('#42'));
  assert.ok(sheet.innerHTML.includes('HPKE-Auth-P256-MEK-v3'));
  // A single candidate needs no picker row, but the detail itself is shown.
  assert.equal(sheet.innerHTML.includes('e2ee-pick-row'), false);
});

test('R3: an invalidated selection never falls back to another message', () => {
  const doc = fakeDoc();
  const state = { conv: CONV, messages: [v3Message({ id: 42 }), v3Message({ id: 43 })] };
  const controller = details.createController({
    document: doc,
    window: fakeWindow(state, doc),
    getState: () => state,
  });
  assert.equal(controller.open(42), true);
  // The selected message becomes invalid while the sheet is open.
  state.messages[0].isDeleted = true;
  controller.render();
  const sheet = doc.getElementById('e2ee-details-sheet');
  const html = sheet.innerHTML;
  assert.ok(html.includes('没有选中消息'), 'the invalidated selection is reported, not replaced');
  assert.equal(html.includes('#43'), false, 'no silent fallback to another message');
  assert.equal(html.includes('#42'), false, 'the invalid message is not rendered either');
});

test('R5: picker clicks re-query the current state by id', () => {
  const doc = fakeDoc();
  const state = { conv: CONV, messages: [v3Message({ id: 42 }), v3Message({ id: 43 })] };
  const controller = details.createController({
    document: doc,
    window: fakeWindow(state, doc),
    getState: () => state,
  });
  assert.equal(controller.open(), true);
  const sheet = doc.getElementById('e2ee-details-sheet');
  const buttons = sheet.querySelectorAll('[data-e2ee-id]');
  assert.equal(buttons.length, 2, 'both valid messages appear in the picker');
  // Pick #42 through its own button: the click is bound to that id.
  const btn42 = buttons.find(b => b.getAttribute('data-e2ee-id') === '42');
  assert.ok(btn42);
  btn42.fire('click');
  assert.ok(sheet.innerHTML.includes('#42'));
  // Now remove #42 from the current state and click the SAME stale button:
  // the handler must re-query the current state and refuse the dead id.
  state.messages = state.messages.filter(m => m.id !== 42);
  btn42.fire('click');
  assert.ok(sheet.innerHTML.includes('#43'), 'the previous selection stays consistent');
  // And clicking the still-valid #43 works.
  const btn43 = sheet.querySelectorAll('[data-e2ee-id]').find(b => b.getAttribute('data-e2ee-id') === '43');
  btn43.fire('click');
  assert.ok(sheet.innerHTML.includes('#43'));
});

test('R5: recall while open closes immediately and clears the sheet', async () => {
  const doc = fakeDoc();
  const state = { conv: CONV, messages: [v3Message({ id: 42 })] };
  const controller = details.createController({
    document: doc,
    window: fakeWindow(state, doc),
    getState: () => state,
  });
  assert.equal(controller.open(), true);
  assert.equal(controller.isOpen(), true);
  const sheet = doc.getElementById('e2ee-details-sheet');
  assert.ok(sheet.innerHTML.includes('#42'));
  // The message is recalled behind the open sheet: the watcher must close
  // the sheet and wipe its content on its next tick (300 ms interval).
  state.messages[0].isRecalled = true;
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.equal(controller.isOpen(), false, 'a recalled message closes the sheet');
  assert.equal(sheet.innerHTML, '', 'closing clears the rendered content');
});

test('R5: switching conversations while open closes and clears the sheet', async () => {
  const doc = fakeDoc();
  const state = { conv: CONV, messages: [v3Message({ id: 42 })] };
  const controller = details.createController({
    document: doc,
    window: fakeWindow(state, doc),
    getState: () => state,
  });
  assert.equal(controller.open(), true);
  const sheet = doc.getElementById('e2ee-details-sheet');
  // The user switches to another conversation.
  state.conv = { id: 2, type: 'single' };
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.equal(controller.isOpen(), false);
  assert.equal(sheet.innerHTML, '');
});

// ── R6: v2 (HPKE) envelope consistency, verdict honesty, candidate pick ───

function v2Message(rawOverrides = {}, msgOverrides = {}) {
  const msg = {
    id: 5,
    conversation_id: 1,
    algorithm: HPKE,
    rawPayload: {
      id: 5,
      conversation_id: 1,
      algorithm: HPKE,
      ciphertext: LONG_CIPHER,
    },
    isSelf: false,
    senderAuthWarning: null,
    ...msgOverrides,
  };
  msg.rawPayload = { ...msg.rawPayload, ...rawOverrides };
  return msg;
}

test('R6: consistent v2 HPKE envelope with a valid ciphertext builds ok', () => {
  const msg = v2Message();
  assert.equal(details.blockedReason(msg, CONV), null, 'a matching v2 envelope passes the guard');
  const model = details.buildModel({ msg, conv: CONV, language: 'zh' });
  assert.equal(model.ok, true);
  assert.equal(model.algorithm, HPKE);
});

test('R6: a single drifted envelope field refuses the v2 message', () => {
  const cases = [
    ['inner id drifted to 6', v2Message({ id: 6 })],
    ['inner conversation_id drifted to 2', v2Message({ conversation_id: 2 })],
    ['outer message id drifted to 6', v2Message({}, { id: 6 })],
  ];
  for (const [label, msg] of cases) {
    const model = details.buildModel({ msg, conv: CONV, language: 'zh' });
    assert.equal(model.ok, false, `${label}: buildModel must refuse`);
    assert.ok(model.reason, `${label}: a concrete reason is reported`);
    assert.equal(JSON.stringify(model).includes(LONG_CIPHER), false, `${label}: no ciphertext leak`);
  }
});

test('R6: v2 warnings never claim an authenticated message', () => {
  for (const warning of ['normal', 'historical_master', 'revoked_device_history']) {
    const model = details.buildModel({
      msg: v2Message({}, { senderAuthWarning: warning }),
      conv: CONV,
      language: 'zh',
    });
    assert.equal(model.ok, true, warning);
    assert.notEqual(model.verdict.state, 'verified', `${warning} must never be verified on v2`);
    assert.notEqual(model.verdict.state, 'historical', `${warning} must never read as authenticated on v2`);
    const text = `${model.verdictText || ''}\n${model.verdictDesc || ''}`;
    assert.equal(/已认证|签名有效/.test(text), false,
      `${warning}: the copy must not claim the v2 message is authenticated`);
  }
});

test('R6: default open lands on the previous message when the last has no metadata', () => {
  const doc = fakeDoc();
  const state = {
    conv: CONV,
    messages: [
      v3Message({ id: 42 }),
      { id: 43, isSelf: false }, // trailing candidate carries no encryption metadata at all
    ],
  };
  const controller = details.createController({
    document: doc,
    window: fakeWindow(state, doc),
    getState: () => state,
  });
  assert.equal(controller.open(), true, 'the default open still succeeds');
  const sheet = doc.getElementById('e2ee-details-sheet');
  assert.ok(sheet.innerHTML.includes('#42'), 'the previous fully described message is opened');
  assert.equal(sheet.innerHTML.includes('#43'), false, 'the metadata-less trailing message is not rendered');
});

// ── R2: watcher-driven refresh after a history backfill ───────────────────

const TICK_WAIT_MS = 400; // > WATCH_INTERVAL_MS (300 ms)

function openController(doc, state, extraDeps = {}) {
  const controller = details.createController({
    document: doc,
    window: fakeWindow(state, doc),
    getState: () => state,
    ...extraDeps,
  });
  controller.open();
  return controller;
}

test('R2: the first backfilled message fills an open empty sheet automatically', async () => {
  const doc = fakeDoc();
  const state = { conv: CONV, messages: [] };
  const controller = openController(doc, state);
  const sheet = doc.getElementById('e2ee-details-sheet');
  assert.ok(sheet.innerHTML.includes('当前会话还没有可查看的消息。'), 'starts as the empty state');

  // The ~350 ms backfill lands while the sheet stays open.
  state.messages.push(v3Message({ id: 42 }));
  await new Promise(r => setTimeout(r, TICK_WAIT_MS));

  assert.equal(controller.isOpen(), true, 'the empty sheet is not closed by the backfill');
  assert.ok(sheet.innerHTML.includes('#42'), 'the backfilled message appears automatically');
  assert.equal(sheet.innerHTML.includes('当前会话还没有可查看的消息。'), false, 'the empty state is gone');
});

test('R2: a backfilled message number appears in the picker without touching the selection', async () => {
  const doc = fakeDoc();
  const state = { conv: CONV, messages: [v3Message({ id: 42 }), v3Message({ id: 43 })] };
  openController(doc, state);
  const sheet = doc.getElementById('e2ee-details-sheet');
  // User manually picks #42 in the picker.
  const btn42 = sheet.querySelectorAll('[data-e2ee-id]').find(b => b.getAttribute('data-e2ee-id') === '42');
  btn42.fire('click');
  assert.ok(sheet.innerHTML.includes('#42'));
  assert.equal(sheet.innerHTML.includes('#44'), false, 'no #44 before the backfill');

  // Backfill adds #44 behind the open sheet.
  state.messages.push(v3Message({ id: 44 }));
  await new Promise(r => setTimeout(r, TICK_WAIT_MS));

  assert.ok(sheet.innerHTML.includes('#44'), 'the new message number appears in the picker');
  assert.ok(
    sheet.innerHTML.includes('class="e2ee-pick-row is-active" data-e2ee-id="42"'),
    'the user’s manual selection stays highlighted'
  );
  assert.ok(sheet.innerHTML.includes('>#42<'), 'the detail still shows the manually picked message');
});

test('R2: an auth verdict change on the selected message re-renders the sheet', async () => {
  const doc = fakeDoc();
  const auth = { record: null, messageAuthority() { return this.record; } };
  const state = { conv: CONV, messages: [v3Message({ id: 42 })] };
  openController(doc, state, { authenticatedE2EE: auth });
  const sheet = doc.getElementById('e2ee-details-sheet');
  assert.ok(sheet.innerHTML.includes('无法判定'), 'starts with the unknown verdict');

  // The authority record arrives asynchronously after the sheet was opened.
  auth.record = { status: 'normal', warnings: [] };
  await new Promise(r => setTimeout(r, TICK_WAIT_MS));

  assert.ok(sheet.innerHTML.includes('已通过认证'), 'the verdict refreshes without user interaction');
});

test('R2: the selected message expiring while open still closes the sheet', async () => {
  const doc = fakeDoc();
  const state = { conv: CONV, messages: [v3Message({ id: 42 })] };
  const controller = openController(doc, state);
  const sheet = doc.getElementById('e2ee-details-sheet');
  assert.ok(sheet.innerHTML.includes('#42'));

  // The read timer expires behind the open sheet.
  state.messages[0].read_expires_at = new Date(Date.now() - 1000).toISOString();
  await new Promise(r => setTimeout(r, TICK_WAIT_MS));

  assert.equal(controller.isOpen(), false, 'an expired selection closes the sheet');
  assert.equal(sheet.innerHTML, '', 'closing clears the rendered content');
});

test('R2: a backfill that changes nothing does not disturb an open sheet', async () => {
  const doc = fakeDoc();
  const state = { conv: CONV, messages: [v3Message({ id: 42 })] };
  const controller = openController(doc, state);
  const sheet = doc.getElementById('e2ee-details-sheet');
  const before = sheet.innerHTML;
  await new Promise(r => setTimeout(r, TICK_WAIT_MS * 2));
  assert.equal(controller.isOpen(), true);
  assert.equal(sheet.innerHTML, before, 'no snapshot change means no redraw');
});


// ── R3: cipherSource selects the correct column, never falls back ─────────

test('R3: cipherSource picks body_ciphertext for v3 and ciphertext otherwise', () => {
  // v3 with both columns present: the algorithm decides — body_ciphertext.
  const both = details.pickCipherField({ algorithm: V3, body_ciphertext: 'QUJD', ciphertext: 'RA==' });
  assert.equal(both.field, 'body_ciphertext');
  assert.equal(both.value, 'QUJD');
  // v2/legacy with both columns present: ciphertext is the correct column.
  const legacyBoth = details.pickCipherField({ algorithm: HPKE, body_ciphertext: 'QUJD', ciphertext: 'RA==' });
  assert.equal(legacyBoth.field, 'ciphertext');
  assert.equal(legacyBoth.value, 'RA==');
  // No algorithm at all is treated as non-v3: the ciphertext column.
  const untyped = details.pickCipherField({ body_ciphertext: 'QUJD', ciphertext: 'RA==' });
  assert.equal(untyped.field, 'ciphertext');
  assert.equal(untyped.value, 'RA==');
});

test('R3: no cross-field fallback in either direction', () => {
  // v3 envelope without body_ciphertext must NOT fall back to ciphertext.
  const v3Missing = { algorithm: V3, ciphertext: LONG_CIPHER };
  assert.equal(details.pickCipherField(v3Missing).value, undefined);
  assert.equal(details.pickable({ id: 1, algorithm: V3, rawPayload: v3Missing }), false,
    'a v3 message whose body_ciphertext is missing is not pickable');
  const modelV3 = details.buildModel({
    msg: { id: 1, algorithm: V3, rawPayload: v3Missing, isSelf: false },
    conv: CONV, language: 'zh',
  });
  assert.equal(modelV3.ok, true);
  assert.equal(modelV3.fragment, null, 'no fragment may be shown from the wrong column');
  assert.equal(modelV3.fragmentText, '该消息没有可展示的密文。');

  // v2/legacy envelope without ciphertext must NOT fall back to body_ciphertext.
  const legacyMissing = { algorithm: HPKE, body_ciphertext: LONG_CIPHER };
  assert.equal(details.pickCipherField(legacyMissing).value, undefined);
  assert.equal(details.pickable({ id: 2, algorithm: HPKE, rawPayload: legacyMissing }), false,
    'a v2 message whose ciphertext is missing is not pickable');
  const modelLegacy = details.buildModel({
    msg: { id: 2, algorithm: HPKE, rawPayload: legacyMissing, isSelf: false },
    conv: CONV, language: 'zh',
  });
  assert.equal(modelLegacy.ok, true);
  assert.equal(modelLegacy.fragment, null, 'no fragment may be shown from the wrong column');
  assert.equal(modelLegacy.fragmentText, '该消息没有可展示的密文。');

  // Neither field present: still empty, no crash.
  assert.equal(details.pickable({ id: 3, algorithm: V3, rawPayload: { algorithm: V3 } }), false);
  assert.equal(details.pickable({ id: 3, algorithm: V3, rawPayload: null }), false);
});

// ── R3: outer conversation_type must match conv.type, conflict first ──────

test('R3: outer conversation_type mismatch is refused even without a raw type', () => {
  const rawNoType = { algorithm: V3, conversation_id: 1, body_ciphertext: LONG_CIPHER };
  assert.equal(
    details.blockedReason(v3Message({ conversation_type: 'group', rawPayload: rawNoType }), CONV),
    'cross_conversation',
    'outer type group does not match the single conversation'
  );
  // Same check for a v2 envelope without a conversation_type.
  const v2RawNoType = { id: 5, conversation_id: 1, algorithm: HPKE, ciphertext: LONG_CIPHER };
  const v2WithType = v2Message(v2RawNoType, { conversation_type: 'group' });
  assert.equal(details.blockedReason(v2WithType, CONV), 'cross_conversation');

  // A matching outer type passes when the envelope carries no type at all.
  assert.equal(
    details.blockedReason(v3Message({ conversation_type: 'single', rawPayload: rawNoType }), CONV),
    null
  );
  // The rendered model reports the mismatch and leaks no ciphertext.
  const model = details.buildModel({
    msg: v3Message({ conversation_type: 'group', rawPayload: rawNoType }),
    conv: CONV, language: 'zh',
  });
  assert.equal(model.ok, false);
  assert.equal(model.reason, 'cross_conversation');
  assert.equal(JSON.stringify(model).includes(LONG_CIPHER), false);
});

test('R3: conflict priority is kept when the outer type disagrees with the envelope', () => {
  // Outer type conflicts with the envelope type: envelope_conflict wins over
  // the plain cross-conversation verdict even though the outer type also
  // mismatches conv.type.
  assert.equal(
    details.blockedReason(
      v3Message({
        conversation_type: 'group',
        rawPayload: { algorithm: V3, conversation_id: 1, conversation_type: 'single', body_ciphertext: LONG_CIPHER },
      }),
      CONV),
    'envelope_conflict'
  );
  // Same precedence when the envelope ids disagree with each other.
  assert.equal(
    details.blockedReason(
      v3Message({
        conversation_type: 'group',
        rawPayload: { algorithm: V3, conversation_id: 1, group_id: 2, body_ciphertext: LONG_CIPHER },
      }),
      CONV),
    'envelope_conflict'
  );
  // And the raw type check still applies on its own (no outer type present).
  assert.equal(
    details.blockedReason(
      v3Message({ rawPayload: { algorithm: V3, conversation_id: 1, conversation_type: 'group', body_ciphertext: LONG_CIPHER } }),
      CONV),
    'cross_conversation'
  );
});

test('public open/toggle/close helpers bind the header badge opener and restore focus', () => {
  const doc = fakeDoc();
  const state = { conv: CONV, messages: [v3Message()], language: 'zh' };
  const win = fakeWindow(state, doc);
  const opener = makeElement();
  opener.id = 'chat-header-e2ee-badge';
  let focused = 0;
  opener.focus = () => { focused += 1; };

  const controller = details.bootstrap({
    document: doc,
    window: win,
    getState: () => state,
  });

  assert.equal(controller.isOpen(), false);
  details.toggle(opener);
  const sheet = doc.getElementById('e2ee-details-sheet');
  assert.ok(sheet);
  assert.equal(controller.isOpen(), true);
  assert.equal(sheet.classList.contains('is-open'), true);

  details.toggle(opener);
  assert.equal(controller.isOpen(), false);
  assert.equal(sheet.classList.contains('is-open'), false);
  assert.equal(focused, 1, 'closing via toggle restores focus to opener');

  details.open(opener);
  assert.equal(controller.isOpen(), true);
  details.close();
  assert.equal(controller.isOpen(), false);
  assert.equal(focused, 2, 'closing via close() restores focus to opener');
});

test('chat-sync header E2EE badge attribute dispatches cleanly through event-dispatcher.js', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');

  const chatSyncSrc = fs.readFileSync(
    path.resolve(__dirname, '../../../static/js/services/chat-sync.js'),
    'utf8'
  );
  const match = chatSyncSrc.match(/id="chat-header-e2ee-badge"[^>]*data-ichat-onclick="([^"]+)"/);
  assert.ok(match, 'expected data-ichat-onclick on #chat-header-e2ee-badge');
  const handlerExpr = match[1];

  const dispatcherSrc = fs.readFileSync(
    path.resolve(__dirname, '../../../static/js/event-dispatcher.js'),
    'utf8'
  );
  let calledWith = null;
  let stopped = false;
  let clickListener = null;
  const badge = {
    getAttribute(name) { return name === 'data-ichat-onclick' ? handlerExpr : null; },
    closest(sel) { return sel === '[data-ichat-onclick]' ? badge : null; },
  };
  const sandbox = {
    document: {
      addEventListener(name, fn) { if (name === 'click') clickListener = fn; },
      querySelectorAll() { return []; },
    },
    window: {
      openHeaderE2eeDetails(el) { calledWith = el; },
    },
    console,
    Event: function() {},
  };
  sandbox.window.window = sandbox.window;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(dispatcherSrc, sandbox);
  assert.equal(typeof clickListener, 'function');

  clickListener({
    target: badge,
    stopPropagation() { stopped = true; },
    preventDefault() {},
  });
  assert.equal(stopped, true);
  assert.equal(calledWith, badge, 'header badge click must invoke window.openHeaderE2eeDetails(this)');
});
