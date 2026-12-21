const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function host(handle) {
  const callbacks = {};
  const root = {
    document: { getElementById: () => null }, Blob, File: require('node:buffer').File, AbortController,
    btoa, atob, setTimeout, clearTimeout,
    addEventListener(name, callback) { callbacks[name] = callback; },
    IChatNative: {
      postMessage(raw) {
        const request = JSON.parse(raw);
        const value = handle(request);
        this.onmessage({ data: JSON.stringify({ id: request.id, ok: true, value }) });
      }
    }
  };
  root.window = root;
  for (const name of ['android-chat', 'file-transfer']) {
    vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../../../static/js/' + name + '.js'), 'utf8'), root);
  }
  return { root, callbacks };
}

test('a late picker result releases its orphaned stream before the next save', async () => {
  const sent = [];
  const { root } = host(() => {});
  let timeout;
  root.setTimeout = fn => { timeout = fn; };
  root.IChatNative.postMessage = raw => sent.push(JSON.parse(raw));
  const pending = root.iChatAndroid.files.pickSaveTarget({ fileName: 'late', totalBytes: 1 });
  timeout();
  assert.equal((await pending).code, 'expired');
  root.IChatNative.onmessage({ data: JSON.stringify({ id: sent[0].id, ok: true, value: { token: 'late' } }) });
  assert.equal(sent[1].op, 'release');
  assert.equal(sent[1].token, 'late');
});

test('Android save preserves chunk offsets, cancellation, and zero-byte files', async () => {
  const bytes = [];
  let cancel = true, seals = 0;
  const { root } = host(req => {
    switch (req.op) {
      case 'pickSaveTarget': return cancel ? { canceled: true } : { token: 'picker' };
      case 'writeChunk':
        assert.equal(req.offset, Buffer.concat(bytes).length);
        bytes.push(Buffer.from(req.dataBase64, 'base64'));
        return { written: Buffer.concat(bytes).length };
      case 'seal': seals++; return true;
      default: throw Error(req.op);
    }
  });
  const save = root.iChatFileTransfer.saveBlobToDisk;
  assert.equal((await save(new Blob())).status, 'canceled');
  cancel = false;
  assert.equal((await save(new Blob())).status, 'saved');
  const input = Buffer.alloc(262145, 193);
  const result = await save(new Blob([input]), { original_name: 'photo.png' });
  assert.equal(result.status, 'saved');
  assert.equal(result.token, undefined);
  assert.equal(seals, 2);
  assert.equal(bytes.length, 3);
  assert.deepEqual(Buffer.concat(bytes), input);
});

test('Android notification transmits only a conversation ID and consumes the click once', async () => {
  const requests = [], clicks = [];
  let target = 0;
  const { root, callbacks } = host(req => {
    requests.push(req);
    if (req.op === 'ready') { const value = target; target = 0; return value; }
    return true;
  });
  root.iChatAndroid.listen(9, payload => clicks.push(payload.conversationId));
  await root.iChatAndroid.notify(11);
  assert.deepEqual(Object.keys(requests.find(r => r.op === 'notify')).sort(), ['conversation', 'id', 'op']);
  target = 11;
  await callbacks['ichat:notification-click']();
  await callbacks['ichat:notification-click']();
  assert.deepEqual(clicks, [11]);
});

test('Android picker reads to EOF without trusting provider size and respects cancel and errors', async () => {
  let mode = 'cancel', closes = 0, chosen;
  const messages = [];
  const { root } = host(req => {
    if (req.op === 'pickSource') return mode === 'cancel' ? { canceled: true }
      : { sourceToken: 's', name: 'qa.txt', size: 0, type: 'text/plain' };
    if (req.op === 'closeSource') { closes++; return true; }
    if (req.op === 'readChunk') {
      if (mode === 'denied') return null;
      if (mode === 'large') return { tooLarge: true };
      if (mode === 'empty' || req.offset === 4) return { done: true };
      return { data: btoa(req.offset === 0 ? 'abc' : 'd') };
    }
  });
  root.iChatAndroid.files.supportsOpen = true;
  root.showToast = text => messages.push(text);
  root.console = { error() {} };
  root.iChatUploadResume = { planUpload(file) { chosen = file; throw new Error('stop after selection'); } };
  const pick = () => root.iChatFileTransfer.showFilePicker(1, 'single', 'file');
  await pick();
  assert.equal(messages.length, 0);
  mode = 'denied'; await pick(); assert.match(messages.pop(), /读取文件失败/);
  mode = 'large'; await pick(); assert.match(messages.pop(), /100 MiB/);
  mode = 'empty'; await pick(); assert.match(messages.pop(), /文件为空/);
  assert.equal(chosen, undefined);
  assert.equal(closes, 2);
  mode = 'ok'; await pick();
  assert.equal(chosen.name, 'qa.txt');
  assert.equal(await chosen.text(), 'abcd');
});

test('Android attachment keeps its original reply and serializes document selection until reading ends', async () => {
  const { root } = host(() => {});
  const files = root.iChatAndroid.files;
  const replyA = { id: 11 }, replyB = { id: 22 };
  const toasts = [], sessions = [];
  let pickCount = 0, finishRead;
  root.activeChatId = 1;
  root.replyToMessage = replyA;
  root.showToast = text => toasts.push(text);
  root.console = { error() {} };
  root.crypto = require('node:crypto').webcrypto;
  root.document.createElement = () => ({ dataset: {}, appendChild() {} });
  root.document.body = { appendChild() {} };
  root.apiFetch = async () => { throw Error('stop at upload initialization'); };
  root.iChatUploadResume = {
    planUpload: async () => ({ resume: false }),
    failureGuidance(session) { sessions.push([session.conversationId, session.replyToMessageId]); }
  };
  files.supportsOpen = true;
  files.pickSource = async () => {
    pickCount++;
    return { ok: true, value: { sourceToken: String(pickCount) } };
  };
  files.readChunk = async ({ sourceToken, offset }) => {
    if (offset) return { ok: true, value: { done: true } };
    if (sourceToken === '1') await new Promise(resolve => { finishRead = resolve; });
    return { ok: true, value: { data: btoa('abc') } };
  };

  const pick = id => root.iChatFileTransfer.showFilePicker(id, 'single', 'file');
  const original = pick(1);
  await new Promise(setImmediate);
  root.activeChatId = 2;
  root.replyToMessage = replyB;
  await pick(2);
  assert.equal(pickCount, 1);
  assert.match(toasts[0], /正在读取/);
  finishRead();
  await original;
  assert.deepEqual(sessions, [[1, 11]]);
  assert.equal(root.replyToMessage, replyB);
  await pick(2);
  assert.equal(pickCount, 2);
  assert.deepEqual(sessions, [[1, 11], [2, 22]]);
  assert.equal(root.replyToMessage, null);
});

test('Android reports a busy document provider and allows a later selection', async () => {
  const { root } = host(() => {});
  const files = root.iChatAndroid.files;
  const messages = [];
  let attempts = 0;
  root.showToast = message => messages.push(message);
  files.supportsOpen = true;
  files.pickSource = async () => ++attempts === 1
    ? { ok: false, code: 'source_busy' }
    : { ok: true, value: { canceled: true } };
  const pick = () => root.iChatFileTransfer.showFilePicker(1, 'single', 'file');
  await pick();
  assert.match(messages[0], /文件提供方仍在处理/);
  await pick();
  assert.equal(attempts, 2);
  assert.equal(messages.length, 1);
});

test('Android rejects oversized images during the native read', async () => {
  const messages = [];
  let reads = 0, closed = 0;
  const chunk = Buffer.alloc(128 * 1024).toString('base64');
  const { root } = host(request => {
    if (request.op === 'pickSource') return { sourceToken: 'image', type: 'image/jpeg' };
    if (request.op === 'readChunk') {
      reads++;
      return request.offset < 21 * 1024 * 1024 ? { data: chunk } : { done: true };
    }
    if (request.op === 'closeSource') { closed++; return true; }
  });
  root.iChatAndroid.files.supportsOpen = true;
  root.showToast = message => messages.push(message);
  await root.iChatFileTransfer.showFilePicker(1, 'single', 'file');
  assert.equal(reads, 161, 'stops on the first chunk exceeding 20 MiB');
  assert.equal(closed, 1);
  assert.match(messages[0], /20 MiB/);
});

test('Android stops a slow read at the overall deadline and exposes a manual cancel button', async () => {
  const { root } = host(() => {});
  const sent = [], timers = new Map(), messages = [];
  let next = 0, cancel;
  const composer = { prepend() {} };
  root.document.getElementById = id => id === 'chat-input-normal-wrapper' ? composer : null;
  root.document.createElement = () => ({
    addEventListener(_event, callback) { cancel = callback; },
    remove() { cancel = undefined; },
  });
  root.showToast = message => messages.push(message);
  root.setTimeout = (callback, delay) => { timers.set(++next, { callback, delay }); return next; };
  root.clearTimeout = id => timers.delete(id);
  const reply = (request, value) => root.IChatNative.onmessage({
    data: JSON.stringify({ id: request.id, ok: true, value }),
  });
  root.IChatNative.postMessage = raw => {
    const request = JSON.parse(raw);
    sent.push(request);
    if (request.op === 'pickSource') reply(request, { sourceToken: 'slow' });
    if (request.op === 'closeSource') reply(request, true);
  };
  root.iChatAndroid.files.supportsOpen = true;
  const pick = () => root.iChatFileTransfer.showFilePicker(1, 'single', 'file');
  const slow = pick();
  await new Promise(setImmediate);
  const deadline = [...timers.values()].find(timer => timer.delay === 120000);
  reply(sent.at(-1), { data: btoa('a') });
  await new Promise(setImmediate);
  assert.equal(sent.at(-1).offset, 1);
  assert.equal([...timers.values()].find(timer => timer.delay === 120000), deadline);
  deadline.callback();
  await slow;
  assert.equal(sent.at(-1).op, 'closeSource');
  assert.match(messages[0], /读取附件超时/);
  assert.equal(timers.size, 0);

  const manual = pick();
  await new Promise(setImmediate);
  cancel();
  await manual;
  assert.equal(sent.at(-1).op, 'closeSource');
  assert.equal(messages.length, 1);
  assert.equal(timers.size, 0);
  assert.equal(cancel, undefined);
});

test('Android sends cancellation for timed-out selection and releases a timed-out read before retrying', async () => {
  const { root } = host(() => {});
  const requests = [], timers = new Map();
  let timerId = 0;
  root.setTimeout = (callback, delay) => { timers.set(++timerId, { callback, delay }); return timerId; };
  root.clearTimeout = id => timers.delete(id);
  root.showToast = () => {};
  root.iChatAndroid.files.supportsOpen = true;
  const reply = (request, value) => root.IChatNative.onmessage({
    data: JSON.stringify({ id: request.id, ok: true, value })
  });
  root.IChatNative.postMessage = raw => {
    const request = JSON.parse(raw);
    requests.push(request);
    if (['cancelSourcePick', 'closeSource'].includes(request.op)) reply(request, true);
  };
  const pick = () => root.iChatFileTransfer.showFilePicker(1, 'single', 'file');
  const expire = delay => [...timers.values()].find(timer => timer.delay === delay).callback();

  const timedOutPick = pick();
  expire(300000);
  await timedOutPick;
  assert.equal(requests.at(-1).op, 'cancelSourcePick');
  assert.equal(requests.at(-1).requestId, requests[0].id);
  reply(requests[0], { sourceToken: 'late' });
  assert.equal(requests.at(-1).op, 'closeSource');
  assert.equal(requests.at(-1).sourceToken, 'late');

  const timedOutRead = pick();
  reply(requests.at(-1), { sourceToken: 'slow' });
  await new Promise(setImmediate);
  assert.equal(requests.at(-1).op, 'readChunk');
  expire(60000);
  await timedOutRead;
  assert.equal(requests.at(-1).op, 'closeSource');
  assert.equal(requests.at(-1).sourceToken, 'slow');
  const retry = pick();
  assert.equal(requests.at(-1).op, 'pickSource');
  reply(requests.at(-1), { canceled: true });
  await retry;
  assert.equal(timers.size, 0);
});

test('Android timeline follows rotation at the bottom but preserves a reader’s scroll position', () => {
  const js = fs.readFileSync(path.resolve(__dirname, '../../../static/js/chat.js'), 'utf8');
  let resize, scroll;
  const timeline = { clientHeight: 500, scrollHeight: 500, scrollTop: 0,
    addEventListener(event, fn) { if (event === 'scroll') scroll = fn; } };
  const context = { timeline, window: { ResizeObserver: class {
    constructor(fn) { resize = fn; }
    observe() {}
  } } };
  vm.runInNewContext(js.slice(js.indexOf('function followAndroidTimeline('),
    js.indexOf('function setupMobileViewportHandler(')) + 'followAndroidTimeline(timeline);', context);
  timeline.clientHeight = 200;
  resize();
  assert.equal(timeline.scrollTop, 500);
  timeline.scrollTop = 90;
  scroll();
  timeline.clientHeight = 160;
  resize();
  assert.equal(timeline.scrollTop, 90);
});

test('Android timeline reserves the expanded composer height while keeping its scroll policy', () => {
  const js = fs.readFileSync(path.resolve(__dirname, '../../../static/js/chat.js'), 'utf8');
  const observed = [], properties = new Map();
  let resize, scroll, height = 84;
  const composer = { getBoundingClientRect: () => ({ height }) };
  const timeline = {
    clientHeight: 500, scrollHeight: 1000, scrollTop: 500,
    parentElement: { querySelector: selector => selector === '.chat-footer' ? composer : null },
    style: { setProperty: (name, value) => properties.set(name, value) },
    addEventListener: (event, callback) => { if (event === 'scroll') scroll = callback; },
  };
  vm.runInNewContext(js.slice(js.indexOf('function followAndroidTimeline('),
    js.indexOf('function setupMobileViewportHandler(')) + 'followAndroidTimeline(timeline);', {
    timeline, window: { ResizeObserver: class {
      constructor(callback) { resize = callback; }
      observe(target) { observed.push(target); }
    } },
  });
  assert.deepEqual(observed, [timeline, composer]);
  resize();
  assert.equal(properties.get('--chat-composer-height'), '84px');
  timeline.scrollHeight = 1136;
  height = 220;
  resize();
  assert.equal(properties.get('--chat-composer-height'), '220px');
  assert.equal(timeline.scrollTop, 1136);
  timeline.scrollTop = 180;
  scroll();
  height = 172;
  resize();
  assert.equal(properties.get('--chat-composer-height'), '172px');
  assert.equal(timeline.scrollTop, 180);
  const css = fs.readFileSync(path.resolve(__dirname, '../../../static/css/chat.css'), 'utf8');
  assert.match(css, /#message-history-container,\s*#ai-history-container\s*\{\s*padding:[^;]*var\(--chat-composer-height, 0px\)/);
});

test('Android recovers a clamped history position and follows a late image only at the bottom', () => {
  const js = fs.readFileSync(path.resolve(__dirname, '../../../static/js/chat.js'), 'utf8');
  const events = {};
  let resize, offset = 80;
  const timeline = {
    clientHeight: 360, scrollHeight: 560,
    get scrollTop() { return Math.min(offset, Math.max(0, this.scrollHeight - this.clientHeight)); },
    set scrollTop(value) { offset = Math.min(value, Math.max(0, this.scrollHeight - this.clientHeight)); },
    addEventListener(type, callback) { events[type] = callback; },
  };
  vm.runInNewContext(js.slice(js.indexOf('function followAndroidTimeline('),
    js.indexOf('function setupMobileViewportHandler(')) + 'followAndroidTimeline(timeline);', {
    timeline, window: { ResizeObserver: class {
      constructor(callback) { resize = callback; }
      observe() {}
    } },
  });
  timeline.clientHeight = 620;
  timeline.scrollTop = timeline.scrollTop;
  events.scroll();
  resize();
  events.scroll();
  timeline.clientHeight = 320;
  resize();
  assert.equal(timeline.scrollTop, 80);
  timeline.scrollHeight = 710;
  events.load({ target: { matches: () => true } });
  assert.equal(timeline.scrollTop, 80);
  timeline.scrollTop = 390;
  events.scroll();
  timeline.scrollHeight = 860;
  events.load({ target: { matches: () => true } });
  assert.equal(timeline.scrollTop, 540);
});

test('Android rotation and keyboard resize use the same bottom-follow decision', () => {
  const js = fs.readFileSync(path.resolve(__dirname, '../../../static/js/chat.js'), 'utf8');
  for (const readingHistory of [true, false]) {
    let resize, scroll, observeResize;
    const timers = [];
    let scrollTop = readingHistory ? 240 : 500;
    const timeline = { clientHeight: 500, scrollHeight: 1000,
      get scrollTop() { return scrollTop; },
      set scrollTop(value) { scrollTop = Math.min(value, this.scrollHeight - this.clientHeight); },
      addEventListener(event, callback) { if (event === 'scroll') scroll = callback; } };
    const classes = new Set();
    const classList = {
      contains: name => classes.has(name),
      toggle: (name, force) => force ? classes.add(name) : classes.delete(name),
      remove: name => classes.delete(name),
    };
    const window = {
      iChatAndroid: {}, innerWidth: 840, innerHeight: 800, visualViewport: { height: 800, addEventListener() {} },
      addEventListener(event, callback) { if (event === 'resize') resize = callback; },
      ResizeObserver: class { constructor(callback) { observeResize = callback; } observe() {} },
    };
    const document = {
      activeElement: { tagName: 'TEXTAREA' },
      body: { classList },
      documentElement: { style: { removeProperty() {}, setProperty() {} } },
      getElementById: id => id === 'message-history-container' ? timeline : { classList },
      querySelector: () => ({ classList: { contains: () => true } }),
      addEventListener() {},
    };
    vm.runInNewContext(js.slice(js.indexOf('function followAndroidTimeline('), js.indexOf('\nwindow.handleMobileBack ='))
      + 'setupMobileViewportHandler();', {
      window, document, chatSelectionVersion: 1, syncMobileDockState() {}, setTimeout: callback => timers.push(callback),
      scrollToBottom() { timeline.scrollTop = timeline.scrollHeight; },
    });
    window.innerWidth = 390;
    window.visualViewport.height = 450;
    timeline.clientHeight = 300;
    resize();
    observeResize();
    assert.equal(timers.length, 1, 'keyboard callback was scheduled');
    scroll();
    timers.shift()();
    assert.equal(timeline.scrollTop, readingHistory ? 240 : 700);
  }
});

test('backgrounding releases the camera, foreground restarts once, cancel prevents resume', async () => {
  const events = {};
  let starts = 0, stops = 0;
  const track = { readyState: 'live', stop() { stops++; }, addEventListener() {} };
  const root = {
    setTimeout, clearTimeout, addEventListener(name, callback) { events[name] = callback; },
    document: {
      createElement: () => ({ getContext: () => ({}) }),
      addEventListener(name, callback) { events[name] = callback; }
    },
    navigator: { mediaDevices: { async getUserMedia() {
      starts++;
      return { getTracks: () => [track], getVideoTracks: () => [track] };
    } } }
  };
  root.window = root;
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, '../../../static/js/binding-qr.js'), 'utf8'), root);
  const qr = root.iChatBindingQR;
  const visible = flag => { root.document.hidden = !flag; events.visibilitychange(); };
  await qr.scan({ play: async () => {} }, assert.fail, assert.fail);
  visible(false);
  assert.equal(stops, 1);
  visible(true);
  await new Promise(resolve => setImmediate(resolve));
  visible(false);
  qr.stop();
  visible(true);
  assert.equal(starts, 2);
  assert.equal(stops, 2);
  await qr.scan({ play: async () => {} }, assert.fail, assert.fail);
  events.pagehide({ persisted: true });
  visible(false);
  visible(true);
  events.pageshow({ persisted: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(starts, 4, 'one restart after BFCache and visibility events');
  events.pagehide({ persisted: true });
  qr.stop();
  events.pageshow({ persisted: true });
  assert.equal(starts, 4, 'cancellation prevents a later pageshow restart');
});
