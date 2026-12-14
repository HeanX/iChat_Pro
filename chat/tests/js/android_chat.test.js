const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function host(handle) {
  const callbacks = {};
  const root = {
    document: {}, Blob, btoa, setTimeout, clearTimeout,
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
  assert.deepEqual(Object.keys(requests[1]).sort(), ['conversation', 'id', 'op']);
  target = 11;
  await callbacks['ichat:notification-click']();
  await callbacks['ichat:notification-click']();
  assert.deepEqual(clicks, [11]);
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
