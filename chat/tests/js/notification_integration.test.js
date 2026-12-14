// Run production notification wiring and message handlers, including the
// inline settings page that shares the chat page's JavaScript global scope.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test: nodeTest } = require('node:test');
const test = (name, run) => nodeTest(name, { timeout: 5000 }, run);
const root = path.resolve(__dirname, '../../..');
const source = fs.readFileSync(path.join(root, 'static/js/chat.js'), 'utf8').replace(/\r\n/g, '\n');
const settingsSource = fs.readFileSync(path.join(root, 'templates/pages/notifications.html'), 'utf8')
  .match(/<script[^>]*>([\s\S]*?)<\/script>/)[1];
const ChatNotifications = require('../../../static/js/chat-notifications');
const ChatConnection = require('../../../static/js/chat-connection');
const SETTINGS = {
  user_id: 1, display_notifications: true, private_chat_notifications: true,
  group_chat_notifications: true, message_preview_private: true, message_preview_group: true,
};

function functionSource(name) {
  const match = new RegExp('(?:async )?function ' + name + '\\(').exec(source);
  assert.ok(match, 'production function exists: ' + name);
  const tail = source.slice(match.index);
  const next = tail.search(/\n(?:async )?function /);
  return next < 0 ? tail : tail.slice(0, next);
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function fixture(options = {}) {
  const shown = [], selected = [], errors = [], listeners = new Map(), elements = new Map();
  const row = { classList: { add() {}, remove() {} } };
  for (const id of ['notif-display', 'notif-private', 'notif-groups', 'notif-private-preview', 'notif-groups-preview']) {
    elements.set(id, { checked: true, closest: () => row });
  }
  let click;
  const state = {
    console: { error: (...args) => errors.push(args), warn() {}, log() {} },
    Promise, Date, Number, ChatNotifications, ChatConnection,
    currentLanguage: 'en', myUserId: 1, conversations: [],
    conversationsById: options.conversations || { 7: { id: 7, name: 'Peer', type: 'private', unread: 0 } },
    keyPreview: false, activeChatId: options.activeChatId || 99, chatSelectionVersion: 0, messages: [], wsClient: null,
    document: {
      hidden: false, hasFocus: () => false,
      querySelectorAll: selector => options.checkboxes && selector.includes('checkbox') ? options.checkboxes : [], getElementById: id => elements.get(id) || null,
    },
    Notification: { permission: options.permission || 'granted', requestPermission: async () => 'denied' },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init.detail; } },
    setTimeout, clearTimeout,
    apiFetch: options.apiFetch || (async () => SETTINGS),
    fetch: async () => ({ ok: true, json: options.fetchSettings || options.apiFetch || (async () => SETTINGS) }),
    selectChat: options.selectChat || (async id => selected.push(id)),
    fetchConversations: options.refresh || (async () => {}),
    formatClockTime: () => '12:00', canDecryptMessagePayload: () => true,
    decryptFailureLabel: () => 'Encrypted message', getGroupMemberInfo: () => ({}),
    updateSidebarPreview() {}, appendMessageElement() {}, tagLastMessageRow() {},
    patchMessageRowInPlace() {}, scrollToBottom() {},
    backgroundSeen: () => false, backgroundMark() {},
    iChatPrivateE2EE: { decryptPrivateMessage: options.decrypt || (async () => 'private secret') },
    iChatGroupE2EE: { decryptGroupMessage: options.decrypt || (async () => 'group secret') },
    iChatDesktop: { notifications: {
      show: options.show || (payload => { shown.push(payload); return Promise.resolve(true); }),
      onClicked: callback => { click = callback; },
    } },
    addEventListener(type, callback) { listeners.set(type, callback); },
    dispatchEvent(event) { if (listeners.has(event.type)) listeners.get(event.type)(event); },
  };
  state.window = state;
  const context = vm.createContext(state);
  // Same order as chat.html: the settings page is included in the sidebar
  // before chat.js is loaded. Its initial request resolves asynchronously.
  vm.runInContext(settingsSource, context, { filename: 'notifications.html' });
  vm.runInContext(source.match(/^function _t4\([^\n]+/m)[0], context);
  const start = source.indexOf('// T18: incoming-message notification gating');
  const end = source.indexOf('\nlet isSelectingMessages', start);
  vm.runInContext(source.slice(start, end), context, { filename: 'chat.js:notifications' });
  for (const name of [
    'isLegacyMessageEnvelope', 'isPlainSystemMessage', 'messageSenderAuthWarning',
    'isPositiveIntegerValue', 'isVisibleChatSelection',
    'sendReadReceipts', 'applyDecryptedPlaceholder', 'handlePrivateMessageReceived', 'handleGroupMessageReceived',
  ]) {
    vm.runInContext(functionSource(name), context, { filename: 'chat.js:' + name });
  }
  return {
    state, context, shown, selected, errors, elements,
    load: () => vm.runInContext('typeof loadChatNotificationSettings === "function" ? loadChatNotificationSettings() : loadNotificationSettings()', context),
    settings: data => context.applyNotificationSettings(data),
    click: data => click(data), setup: () => context.setupDesktopNotificationBridge(),
    private: (meta) => context.handlePrivateMessageReceived({ conversation_id: 7, message_id: 101, sender_id: 2 }, meta),
    group: (meta) => context.handleGroupMessageReceived({ group_id: 7, message_id: 102, sender_id: 2, sender_name: 'Alice' }, meta),
  };
}

test('Android routes clicks and applies foreground, muted and catch-up suppression', async () => {
  const h = fixture();
  const notices = [];
  let clicked;
  h.state.iChatDesktop = null;
  h.state.document.hasFocus = () => true;
  h.state.iChatAndroid = {
    permission() {},
    notify: id => notices.push(id),
    listen(account, callback) { assert.equal(account, 1); clicked = callback; },
  };
  h.setup();
  await h.load();
  await h.private();
  assert.deepEqual(notices, [7]);
  await clicked({ conversationId: 7 });
  assert.deepEqual(h.selected, [7]);
  h.state.activeChatId = 7;
  await h.private();
  h.state.activeChatId = 99;
  await h.private({ source: 'sync' });
  h.state.conversationsById[7].muted_until = new Date(Date.now() + 60000).toISOString();
  await h.private();
  assert.deepEqual(notices, [7]);
});

test('Android settings use native permission even without the Web Notification API', async () => {
  for (const granted of [true, false]) {
    let change;
    const input = { id: 'notif-display', checked: true, addEventListener: (_, fn) => { change = fn; } };
    const h = fixture({ permission: 'denied', checkboxes: [input] });
    const calls = [];
    h.state.iChatDesktop = null;
    h.state.iChatAndroid = { permission: async manual => { calls.push(manual); return { ok: true, value: granted }; } };
    h.elements.get('notif-display').checked = true;
    h.context.syncBrowserNotificationState();
    assert.equal(h.elements.get('notif-display').checked, true);
    delete h.state.Notification;
    h.state.queueNotificationSave = () => {};
    await change();
    assert.equal(input.checked, granted);
    assert.equal(calls.filter(Boolean).length, 1);
  }
});

test('pending or failed settings requests cannot enable notifications or previews', async () => {
  const request = deferred();
  const h = fixture({ apiFetch: () => request.promise });
  const loading = h.load();
  await h.private();
  assert.equal(h.shown.length, 0, 'pending settings are not permission to preview');
  request.reject(new Error('offline'));
  await loading;
  await h.private();
  assert.equal(h.shown.length, 0, 'failed settings stay quiet');
});

test('embedded settings controls update mute and preview gates without reloading chat', async () => {
  const h = fixture();
  await h.load();
  await h.private();
  assert.equal(h.shown.at(-1).body, 'private secret');
  h.settings({ ...SETTINGS, display_notifications: false });
  const count = h.shown.length;
  await h.private();
  assert.equal(h.shown.length, count, 'master switch applies in the current chat document');
  h.settings({ ...SETTINGS, message_preview_private: false });
  await h.private();
  assert.equal(h.shown.at(-1).body, 'New message');
  h.settings({ ...SETTINGS, user_id: 9 });
  await h.private();
  assert.equal(h.shown.at(-1).body, 'New message', 'another account cannot turn this account preview on');
});

test('a late initial settings response cannot overwrite a more recent saved switch', async () => {
  const request = deferred();
  const h = fixture({ apiFetch: () => request.promise, fetchSettings: async () => SETTINGS });
  await new Promise(setImmediate);
  const loading = h.load();
  h.settings({ ...SETTINGS, display_notifications: false });
  request.resolve(SETTINGS);
  await loading;
  await h.private();
  assert.equal(h.shown.length, 0);
});

test('desktop settings do not request or depend on browser notification permission', async () => {
  const h = fixture({ permission: 'denied' });
  await h.load();
  assert.equal(h.elements.get('notif-display').checked, true, 'browser denial does not disable the Electron switch');
  assert.equal(await h.context.requestNotificationPermissionIfNeeded(), true);
});

for (const channel of ['private', 'group']) {
  test(channel + ' message application survives synchronous and asynchronous notification failures', async () => {
    for (const show of [() => { throw new Error('bridge stopped'); }, () => Promise.reject(new Error('IPC denied'))]) {
      const h = fixture({ show, activeChatId: 7 });
      await h.load();
      assert.equal(await h[channel](), true);
      await Promise.resolve();
      assert.equal(h.state.messages.length, 1, 'received message is applied exactly once');
      assert.equal(h.state.messages[0].text, channel + ' secret');
    }
  });
}

test('group decryption failure sends a generic realtime notification but never reports successful sync application', async () => {
  const h = fixture({ decrypt: async () => { throw new Error('missing_key_material'); } });
  await h.load();
  assert.equal(await h.group(), false);
  assert.equal(h.shown.length, 1);
  assert.equal(h.shown[0].body, 'New group message');
  assert.equal(await h.group({ source: 'sync' }), false);
  assert.equal(h.shown.length, 1, 'sync remains silent even on decrypt failure');
  h.settings({ ...SETTINGS, group_chat_notifications: false });
  await h.group();
  assert.equal(h.shown.length, 1, 'failure does not bypass group switch');
});

test('a private authenticated attachment that fails authentication cannot advance sync', async () => {
  const h = fixture({ activeChatId: 7, decrypt: async () => { throw new Error('sender_auth_failed'); } });
  const algorithm = 'HPKE-Auth-P256-HKDF-SHA256-AES256GCM';
  h.state.iChatAuthenticatedE2EE = { algorithm };
  const applied = await h.context.handlePrivateMessageReceived({
    algorithm, conversation_id: 7, message_id: 103, sender_id: 2, file_id: 42, message_type: 'file',
  }, { source: 'sync' });
  assert.equal(applied, false);
  assert.equal(h.state.messages.at(-1).decryptError, true);
  assert.equal(h.shown.length, 0);
});

test('a failed background authentication remains eligible for sync retries', async () => {
  let canDecrypt = false;
  const h = fixture({ decrypt: async () => {
    if (!canDecrypt) throw new Error('sender_auth_failed');
    return 'authenticated file';
  } });
  const seen = new Set();
  h.state.backgroundMark = (_conversationId, messageId) => seen.add(messageId);
  h.state.backgroundSeen = (_conversationId, messageId) => seen.has(messageId);
  const algorithm = 'HPKE-Auth-P256-HKDF-SHA256-AES256GCM';
  h.state.iChatAuthenticatedE2EE = { algorithm, senderAuthWarning: () => null };
  const message = { algorithm, conversation_id: 7, message_id: 104, sender_id: 2, file_id: 43 };
  assert.equal(await h.context.handlePrivateMessageReceived(message), false);
  assert.equal(await h.context.handlePrivateMessageReceived(message, { source: 'sync' }), false);
  assert.equal(seen.size, 0);
  canDecrypt = true;
  assert.equal(await h.context.handlePrivateMessageReceived(message, { source: 'sync' }), true);
  assert.equal(seen.has(message.message_id), true);
});

test('a malformed authenticated attachment is not presented as a normal sidebar preview', async () => {
  const algorithm = 'HPKE-Auth-P256-HKDF-SHA256-AES256GCM';
  const conversation = {
    id: 7, type: 'single',
    last_message_data: { algorithm, sender_id: 1, message_type: 'file', file_id: 44 },
  };
  const h = fixture({ apiFetch: async () => ({ conversations: [conversation] }) });
  h.state.iChatAuthenticatedE2EE = { algorithm, senderAuthWarning: () => null };
  h.state.canDecryptMessagePayload = () => false;
  h.state.renderChatList = () => {};
  vm.runInContext(functionSource('fetchConversations'), h.context);
  await h.context.fetchConversations();
  assert.equal(conversation.last_message_preview, 'Encrypted message');
  assert.equal(conversation.last_message_sender_id, null);
});

test('an in-flight private decrypt remains scoped to its conversation after switching chats', async () => {
  const keyReady = deferred();
  const h = fixture({ activeChatId: 7, decrypt: () => keyReady.promise });
  const previous = h.private();
  h.state.activeChatId = 8;
  h.state.messages = [{ id: 200, text: 'different conversation' }];
  keyReady.resolve('private conversation 7');
  assert.equal(await previous, true);
  assert.deepEqual(h.state.messages, [{ id: 200, text: 'different conversation' }]);
});

test('a group realtime redelivery replaces the failed card and retains its authenticated wrap requirement', async () => {
  const h = fixture({ activeChatId: 7 });
  const algorithm = 'HPKE-Auth-P256-HKDF-SHA256-AES256GCM';
  h.state.iChatAuthenticatedE2EE = { algorithm, senderAuthWarning: () => null };
  const placeholder = { id: 102, text: 'Encrypted message', decryptError: true };
  h.state.messages.push(placeholder);
  const applied = await h.context.handleGroupMessageReceived({
    algorithm, group_id: 7, message_id: 102, sender_id: 2, file_id: 46, message_type: 'file',
  });
  assert.equal(applied, true);
  assert.equal(h.state.messages.length, 1);
  assert.equal(placeholder.text, 'group secret');
  assert.equal(placeholder.decryptError, false);
  assert.equal(placeholder.fileKeyAlgorithm, algorithm);
});

test('stale message history cannot change another conversation’s decrypted messages', async () => {
  const keyReady = deferred();
  const h = fixture({
    activeChatId: 7, decrypt: () => keyReady.promise,
    apiFetch: async () => ({ messages: [{ id: 101, sender_id: 2 }], has_next: true, page: 1 }),
  });
  vm.runInContext(functionSource('fetchMessages'), h.context);
  const loading = h.context.fetchMessages(7);
  await Promise.resolve();
  h.state.activeChatId = 8;
  h.state.chatSelectionVersion++;
  h.state.messages = [{ id: 200 }];
  keyReady.resolve('conversation 7 history');
  assert.equal(await loading, false);
  assert.deepEqual(h.state.messages, [{ id: 200 }]);
});

test('switching conversations clears the old message DOM before asynchronous history work', async () => {
  const keyReady = deferred();
  const h = fixture({ activeChatId: 6 });
  const timeline = ['previous conversation'];
  h.state.document.getElementById = id => id === 'message-history-container'
    ? { replaceChildren: () => timeline.splice(0) } : null;
  h.state.chatSelectionVersion = 1;
  h.state.saveActiveConversationDraftFromInput = () => {};
  h.state.closeChatSearch = () => {};
  h.state.deriveActiveSessionKey = () => keyReady.promise;
  vm.runInContext(functionSource('selectChat'), h.context);

  const loading = h.context.selectChat('7');
  assert.equal(h.state.activeChatId, 7);
  assert.deepEqual(timeline, []);
  h.state.activeChatId = 8;
  keyReady.resolve();
  await loading;
});

test('history coming back after realtime delivery preserves applied and recovered messages', async () => {
  const historyReady = deferred();
  const h = fixture({
    activeChatId: 7,
    apiFetch: () => historyReady.promise,
    decrypt: async () => { throw new Error('missing_key_material'); },
  });
  vm.runInContext(functionSource('fetchMessages'), h.context);
  const loading = h.context.fetchMessages(7);
  h.state.messages = [
    { id: 101, text: 'recovered card', created_at: '2026-12-01T00:00:00Z' },
    { id: 102, text: 'realtime message', created_at: '2026-12-01T00:01:00Z' },
  ];
  historyReady.resolve({
    page: 1, has_next: false, messages: [{ id: 101, created_at: '2026-12-01T00:00:00Z' }],
  });
  assert.equal((await loading).newestId, 101);
  assert.deepEqual(Array.from(h.state.messages, message => message.text), [
    'recovered card', 'realtime message',
  ]);
});

test('a stale read request refreshes the visible history once before acknowledging the new snapshot', async () => {
  const h = fixture({ activeChatId: 7 });
  const conv = { id: 7, unread: 2 };
  h.state.messages = [{ id: 101 }, { id: 102 }, { id: 103, isDeleted: true, decryptError: true }];
  const ids = [];
  h.state.fetch = async (_url, options) => {
    ids.push(JSON.parse(options.body).through_message_id);
    return ids.length === 1 ? { status: 409, ok: false } : { status: 200, ok: true };
  };
  h.state.fetchMessages = async () => ({ newestId: 102 });
  h.state.getCookie = () => '';
  h.state.renderMessages = () => {};
  vm.runInContext(functionSource('markRenderedConversationRead'), h.context);
  await h.context.markRenderedConversationRead(conv, h.state.chatSelectionVersion, { newestId: 101 });
  assert.deepEqual(ids, [101, 102]);
  assert.equal(conv.unread, 0);
});

test('closing the mobile chat while a read request is pending cancels its refresh', async () => {
  for (const departure of ['hash change', 'hidden pane']) {
    const h = fixture({ activeChatId: 7 });
    const conv = { id: 7, unread: 2 };
    const response = deferred();
    h.state.messages = [{ id: 101 }];
    h.state.innerWidth = 390;
    h.state.location = { hash: '#chat-open' };
    h.state.fetch = () => response.promise;
    h.state.getCookie = () => '';
    let hidden = false;
    let refreshed = false;
    h.state.document.getElementById = id => id === 'chat-window-container'
      ? { classList: { contains: () => hidden } } : null;
    h.state.fetchMessages = async () => { refreshed = true; };
    vm.runInContext(functionSource('markRenderedConversationRead'), h.context);
    const reading = h.context.markRenderedConversationRead(conv, h.state.chatSelectionVersion, { newestId: 101 });
    if (departure === 'hash change') h.state.location.hash = '';
    else hidden = true;
    response.resolve({ status: 409, ok: false });
    await reading;
    assert.equal(refreshed, false, departure);
    assert.equal(conv.unread, 2, departure);
  }
});

test('a receipt from another conversation cannot update a bubble with the same message ID', () => {
  const h = fixture({ activeChatId: 7 });
  const message = { id: 10, status: 'sent' };
  h.state.messages = [message];
  h.state.chatOutbox = null;
  h.state.patchMessageStatusInPlace = () => {};
  vm.runInContext(functionSource('handleMessageStatusUpdate'), h.context);
  h.context.handleMessageStatusUpdate({ message_id: 10, conversation_id: 8, status: 'read' });
  assert.equal(message.status, 'sent');
  h.context.handleMessageStatusUpdate({ message_id: 10, conversation_id: 7, status: 'read' });
  assert.equal(message.status, 'read');
});

test('undecryptable messages do not send read receipts', () => {
  const h = fixture();
  vm.runInContext(functionSource('sendReadReceipts'), h.context);
  const seen = [];
  h.state.wsClient = { sendPayload: event => seen.push([event.data.message_id, event.data.message_only]) };
  h.state.messages = [
    { id: 10, status: 'sent', decryptError: true },
    { id: 11, status: 'sent', decryptError: false },
  ];
  h.context.sendReadReceipts({ type: 'single' });
  assert.deepEqual(seen, [[11, true]]);
});

test('an authenticated attachment without the authentication script does not enter legacy compatibility', async () => {
  const h = fixture({ decrypt: async () => { throw new Error('unsupported_algorithm'); } });
  let marked = false;
  h.state.backgroundMark = () => { marked = true; };
  h.state.canDecryptMessagePayload = () => false;
  const applied = await h.context.handlePrivateMessageReceived({
    algorithm: 'HPKE-Auth-P256-HKDF-SHA256-AES256GCM',
    conversation_id: 7, message_id: 105, sender_id: 2, file_id: 47, message_type: 'file',
  }, { source: 'sync' });
  assert.equal(applied, false);
  assert.equal(marked, false);
});

test('the system-message type does not skip authentication of an encrypted history entry', async () => {
  const algorithm = 'HPKE-Auth-P256-HKDF-SHA256-AES256GCM';
  const h = fixture({
    activeChatId: 7,
    apiFetch: async () => ({
      messages: [{ id: 106, algorithm, sender_id: 2, message_type: 'system', ciphertext: 'opaque' }],
      has_next: false, page: 1,
    }),
    decrypt: async () => { throw new Error('sender_auth_failed'); },
  });
  h.state.iChatAuthenticatedE2EE = { algorithm };
  vm.runInContext(functionSource('fetchMessages'), h.context);
  assert.equal((await h.context.fetchMessages(7)).newestId, 106);
  assert.equal(h.state.messages[0].text, 'Encrypted message');
  assert.equal(h.state.messages[0].decryptError, true);
  assert.equal(h.state.messages[0].isSystem, undefined);
});

test('missing E2EE modules also use a generic body and cannot advance sync as decrypted messages', async () => {
  for (const channel of ['private', 'group']) {
    const h = fixture();
    await h.load();
    h.state[channel === 'private' ? 'iChatPrivateE2EE' : 'iChatGroupE2EE'] = undefined;
    assert.equal(await h[channel](), false);
    assert.equal(h.shown.at(-1).body, channel === 'private' ? 'New message' : 'New group message');
  }
});

test('unknown conversation is refreshed before deciding whether it is muted', async () => {
  const request = deferred();
  const h = fixture({ conversations: {}, refresh: () => request.promise });
  await h.load();
  const applied = h.private();
  await new Promise(setImmediate);
  assert.equal(h.shown.length, 0, 'missing mute information is not permission to notify');
  h.state.conversationsById[7] = { name: 'Peer', muted_until: new Date(Date.now() + 3600000).toISOString() };
  request.resolve();
  await applied;
  await new Promise(setImmediate);
  assert.equal(h.shown.length, 0, 'newly discovered mute is respected');
});

test('notification conversation refresh does not hold up message application', async () => {
  const request = deferred();
  const h = fixture({ conversations: {}, activeChatId: 7, refresh: () => request.promise });
  await h.load();
  assert.equal(await h.private(), true, 'applying the decrypted message does not wait for optional toast metadata');
  assert.equal(h.state.messages.length, 1);
  request.resolve();
});

test('click on a newly created conversation refreshes the list then selects it', async () => {
  const request = deferred();
  const h = fixture({ conversations: {}, refresh: () => request.promise });
  h.setup();
  const clicked = h.click({ conversationId: 7, conversationType: 'single' });
  await Promise.resolve();
  assert.deepEqual(h.selected, []);
  h.state.conversationsById[7] = { id: 7, type: 'private' };
  request.resolve();
  await clicked;
  assert.deepEqual(h.selected, [7]);
});

test('notification click contains refresh/selection failures instead of rejecting the preload listener', async () => {
  const h = fixture({ selectChat: async () => { throw new Error('history unavailable'); } });
  h.setup();
  await assert.doesNotReject(async () => h.click({ conversationId: 7, conversationType: 'single' }));
});

test('read timer removes only the incoming message in its original conversation', () => {
  const h = fixture({ activeChatId: 7 });
  const tasks = [];
  h.state.setTimeout = fn => tasks.push(fn);
  h.state.clearTimeout = () => {};
  h.state.fetchConversations = () => {};
  h.state.renderMessages = () => {};
  h.state.messages = [{ id: 10 }, { id: 11, isSelf: true }];
  h.state.readTimers = new Map();
  h.state.readPreviewRefresh = null;
  vm.runInContext(functionSource('trackReadExpiry'), h.context);
  const deadline = new Date(Date.now() + 60000).toISOString();
  for (const id of [10, 10, 11]) h.context.trackReadExpiry(7, id, deadline);
  assert.equal(tasks.length, 2);
  tasks.shift()();
  tasks.shift()();
  assert.deepEqual(h.state.messages, [{ id: 11, isSelf: true }]);
  h.context.trackReadExpiry(7, 12, deadline);
  h.state.activeChatId = 8;
  h.state.messages = [{ id: 12 }];
  tasks.pop()();
  assert.equal(h.state.messages.length, 1);
});

for (const channel of ['private', 'group']) {
  test(channel + ' live messages start the timer only in a visible chat', async () => {
    for (const hidden of [true, false]) {
      const h = fixture({ activeChatId: 7 });
      await h.load();
      const sent = [];
      h.state.document.hidden = hidden;
      h.state.conversationsById[7].type = channel;
      h.state.wsClient = { sendPayload: event => sent.push(event.data.status) };
      await h[channel]();
      assert.equal(sent.includes('read'), !hidden);
    }
  });
}
