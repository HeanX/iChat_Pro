'use strict';
/**
 * P4 T19 (issue #146): native file selection / save / open.
 *
 * Four layers are exercised against the shipped code, not copies:
 *  1. desktop/file-io.js    - the access policy, with real bytes in a temp dir
 *  2. desktop/main.js       - the real entry point under a vm harness, so the
 *                             IPC contract (trust check, dialog-before-grant,
 *                             sequential writes, token-addressed open) is the
 *                             one that actually ships
 *  3. desktop/preload.js + static/js/file-transfer.js - the bridge and the
 *                             renderer streaming path (chunking, offsets,
 *                             failure messages)
 *  4. static/js/chat.js     - the save/save-failed/save-canceled button states,
 *                             which round 1 found completely uncovered
 *
 * Native acceptance that needs an installed build and a human at the dialog is
 * NOT covered here and is listed as unverified in docs/phase4/windows-files.md.
 */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { after, test: nodeTest } = require('node:test');

const test = (name, callback) => nodeTest(name, { timeout: 15000 }, callback);

// Objects created inside the vm realm have a different Object.prototype, so
// deepStrictEqual would fail on the prototype. Compare the data itself.
const sameShape = (actual, expected, message) => {
  assert.deepEqual(JSON.parse(JSON.stringify(actual)), expected, message);
};

const desktopRoot = path.resolve(__dirname, '../../../desktop');
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ichat-file-io-test-'));
let tempCounter = 0;
const tempPath = name => path.join(tempRoot, `${String(++tempCounter).padStart(3, '0')}-${name}`);

after(() => {
  assert.equal(path.dirname(tempRoot), path.resolve(os.tmpdir()));
  assert.ok(path.basename(tempRoot).startsWith('ichat-file-io-test-'));
  fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

const io = require(path.join(desktopRoot, 'file-io.js'));
const fileTransferSource = fs.readFileSync(
  path.resolve(desktopRoot, '../static/js/file-transfer.js'), 'utf8');

// ── Layer 1: access policy ────────────────────────────────────────────────

test('peer-supplied names cannot escape the chosen directory or shadow devices', () => {
  assert.equal(io.sanitizeFileName('..\\..\\windows\\system32\\evil.txt'), 'evil.txt');
  assert.equal(io.sanitizeFileName('a/b/c/report.pdf'), 'report.pdf');
  assert.equal(io.sanitizeFileName('C:\\Users\\me\\Desktop\\doc.docx'), 'doc.docx');
  assert.equal(io.sanitizeFileName('CON.txt'), '_CON.txt');
  assert.equal(io.sanitizeFileName('lpt1'), '_lpt1');
  assert.equal(io.sanitizeFileName('invoice.exe '), 'invoice.exe');
  assert.equal(io.sanitizeFileName('report.2026.pdf...'), 'report.2026.pdf');
  assert.equal(io.sanitizeFileName('a<b>c|d?e*f.txt'), 'a_b_c_d_e_f.txt');
  assert.equal(io.sanitizeFileName(''), null);
  assert.equal(io.sanitizeFileName('   '), null);
  assert.equal(io.sanitizeFileName('..'), null);
  assert.equal(io.sanitizeFileName('.hidden'), '.hidden');
  const clamped = io.sanitizeFileName('x'.repeat(400) + '.pdf');
  assert.equal(clamped.length, 180);
  assert.ok(clamped.endsWith('.pdf'), 'the extension survives clamping: ' + clamped);
});

test('byte counts are parsed strictly instead of coerced', () => {
  assert.equal(io.toByteCount(0), 0);
  assert.equal(io.toByteCount('10'), 10);
  assert.equal(io.toByteCount(''), null, "Number('') === 0 must not become a free pass");
  assert.equal(io.toByteCount('12abc'), null);
  assert.equal(io.toByteCount(-1), null);
  assert.equal(io.toByteCount(1.5), null);
  assert.equal(io.toByteCount(Number.MAX_SAFE_INTEGER + 2), null);
  assert.equal(io.toByteCount(null), null);
  assert.equal(io.toByteCount({}), null);
});

test('save requests are validated before any dialog is shown', () => {
  const api = io.createFileIo();
  assert.deepEqual(
    api.validateSaveRequest({ fileName: 'a.txt', totalBytes: 3 }),
    { fileName: 'a.txt', totalBytes: 3 },
  );
  for (const bad of [null, [], 'x', {}, { fileName: '', totalBytes: 1 },
    { fileName: 'a.txt', totalBytes: -1 }, { fileName: 'a.txt' }]) {
    assert.throws(() => api.validateSaveRequest(bad), /invalid_payload/, JSON.stringify(bad));
  }
  assert.throws(
    () => api.validateSaveRequest({ fileName: 'a.bin', totalBytes: io.MAX_FILE_BYTES + 1 }),
    /too_large/,
  );
  // A directory is not a file target even though the dialog returned a path.
  const directory = path.join(tempRoot, 'a-directory');
  fs.mkdirSync(directory, { recursive: true });
  assert.throws(() => api.createSaveGrant({
    fileName: 'x.txt', totalBytes: 1, senderId: 1, filePath: directory,
  }), /invalid_target/);
  assert.throws(() => api.createSaveGrant({
    fileName: 'x.txt', totalBytes: 1, senderId: 1, filePath: 'relative.txt',
  }), /invalid_target/);
  assert.throws(() => api.createSaveGrant({
    fileName: 'x.txt', totalBytes: 1, senderId: 0, filePath: tempPath('x.txt'),
  }), /untrusted sender/);
});

test('chunks are appended in order and the declared total is enforced', () => {
  const api = io.createFileIo();
  const target = tempPath('ordered.bin');
  const grant = api.createSaveGrant({ fileName: 'ordered.bin', totalBytes: 5, senderId: 1, filePath: target });

  assert.deepEqual(api.writeChunk({ token: grant.token, senderId: 1, offset: 0, dataBase64: 'AAAA' }),
    { written: 3, total: 5 });
  // Skipping ahead is refused: the renderer cannot make the file sparse.
  assert.throws(() => api.writeChunk({ token: grant.token, senderId: 1, offset: 5, dataBase64: 'AAA=' }),
    /offset_mismatch/);
  // Replaying an accepted offset would duplicate bytes.
  assert.throws(() => api.writeChunk({ token: grant.token, senderId: 1, offset: 0, dataBase64: 'AAA=' }),
    /offset_mismatch/);
  assert.throws(() => api.writeChunk({ token: grant.token, senderId: 1, offset: 3, dataBase64: 'AAAAAAAAAA==' }),
    /too_large/, 'declared_total');
  assert.deepEqual(api.writeChunk({ token: grant.token, senderId: 1, offset: 3, dataBase64: 'AAA=' }),
    { written: 5, total: 5 });
  assert.throws(() => api.writeChunk({ token: grant.token, senderId: 1, offset: 5, dataBase64: 'AA==' }),
    /too_large/, 'declared_total');
  assert.deepEqual(fs.readFileSync(target), Buffer.from([0, 0, 0, 0, 0]));

  // Round 5 (F5): the reported name is the file the user actually chose.
  assert.deepEqual(api.sealGrant({ token: grant.token, senderId: 1 }),
    { fileName: path.basename(target), bytes: 5 });
  assert.throws(() => api.writeChunk({ token: grant.token, senderId: 1, offset: 5, dataBase64: 'AA==' }),
    /already_sealed/);
});

test('a grant is bound to one sender and can expire', () => {
  let clock = 1_000;
  const api = io.createFileIo({ now: () => clock, grantTtlMs: 500 });
  const target = tempPath('bound.txt');
  const grant = api.createSaveGrant({ fileName: 'bound.txt', totalBytes: 2, senderId: 7, filePath: target });

  assert.throws(() => api.writeChunk({ token: grant.token, senderId: 8, offset: 0, dataBase64: 'AAA=' }),
    /wrong_sender/);
  assert.throws(() => api.writeChunk({ token: 'not-a-token', senderId: 7, offset: 0, dataBase64: 'AAA=' }),
    /not_found/);
  clock += 500;
  assert.throws(() => api.writeChunk({ token: grant.token, senderId: 7, offset: 0, dataBase64: 'AAA=' }),
    /expired/);
  assert.equal(api.activeGrants(), 0, 'an expired grant is dropped, not revived');
});

test('grants are capped and malformed payloads never write', () => {
  // Two separate instances: the cap test fills the table on purpose, while the
  // payload test needs a live grant of its own.
  const capped = io.createFileIo({ maxGrants: 2 });
  for (const name of ['cap1', 'cap2']) {
    capped.createSaveGrant({ fileName: 'c.txt', totalBytes: 1, senderId: 1, filePath: tempPath(name) });
  }
  assert.throws(() => capped.createSaveGrant({
    fileName: 'g.txt', totalBytes: 1, senderId: 1, filePath: tempPath('cap3'),
  }), /too_many_grants/);

  const api = io.createFileIo();
  const grant = api.createSaveGrant({ fileName: 'd.txt', totalBytes: 4, senderId: 1, filePath: tempPath('d.txt') });
  for (const dataBase64 of ['', 'not base64!!', 'AAA', 42, null]) {
    assert.throws(
      () => api.writeChunk({ token: grant.token, senderId: 1, offset: 0, dataBase64 }),
      /invalid_payload/, JSON.stringify(dataBase64),
    );
  }
  const oversized = Buffer.alloc(io.MAX_CHUNK_BYTES + 1).toString('base64');
  assert.throws(
    () => api.writeChunk({ token: grant.token, senderId: 1, offset: 0, dataBase64: oversized }),
    /too_large/, 'chunk',
  );
});

test('a failed write does not advance the offset, so a retry lands on the same byte', () => {
  const target = tempPath('retry.bin');
  let failuresLeft = 1;
  const flaky = Object.create(fs);
  // Production writes positionally (writeSync), so the fault is injected there.
  flaky.writeSync = (...args) => {
    if (failuresLeft > 0) {
      failuresLeft -= 1;
      const error = new Error('no space left on device');
      error.code = 'ENOSPC';
      throw error;
    }
    return fs.writeSync(...args);
  };
  const api = io.createFileIo({ fs: flaky });
  const grant = api.createSaveGrant({ fileName: 'retry.bin', totalBytes: 3, senderId: 1, filePath: target });

  assert.throws(() => api.writeChunk({ token: grant.token, senderId: 1, offset: 0, dataBase64: 'AAAA' }),
    (error) => error.code === 'write_failed' && error.detail === 'ENOSPC');
  assert.deepEqual(api.writeChunk({ token: grant.token, senderId: 1, offset: 0, dataBase64: 'AAAA' }),
    { written: 3, total: 3 }, 'the retry is accepted at the same offset');
  assert.deepEqual(fs.readFileSync(target), Buffer.from([0, 0, 0]));
});

test('a chunk that fails partway is repaired by the retry, not appended twice', () => {
  // Review round 1 (MAJOR): the naive append path would duplicate the bytes
  // that reached the disk before the error. The second chunk (offset 3) is the
  // one that matters - a retry must overwrite those bytes, so the file ends up
  // exactly 6 bytes no matter how many times the write is repeated.
  const target = tempPath('partial.bin');
  let failSecondChunk = true;
  const partial = Object.create(fs);
  partial.writeSync = (...args) => {
    const position = args[4];
    const result = fs.writeSync(...args);
    if (position === 3 && failSecondChunk) {
      failSecondChunk = false;
      const error = new Error('no space left on device');
      error.code = 'ENOSPC';
      throw error;
    }
    return result;
  };
  const api = io.createFileIo({ fs: partial });
  const grant = api.createSaveGrant({ fileName: 'partial.bin', totalBytes: 6, senderId: 1, filePath: target });

  assert.deepEqual(api.writeChunk({ token: grant.token, senderId: 1, offset: 0, dataBase64: 'QUJD' }),
    { written: 3, total: 6 });
  assert.throws(() => api.writeChunk({ token: grant.token, senderId: 1, offset: 3, dataBase64: 'REVG' }),
    (error) => error.code === 'write_failed');
  // The failed chunk still reached the disk, but the offset did not advance.
  assert.equal(fs.statSync(target).size, 6);

  assert.deepEqual(api.writeChunk({ token: grant.token, senderId: 1, offset: 3, dataBase64: 'REVG' }),
    { written: 6, total: 6 });
  assert.equal(fs.statSync(target).size, 6, 'the retry overwrote instead of appending');
  assert.equal(fs.readFileSync(target, 'utf8'), 'ABCDEF');
});

test('replacing a longer file trims it to the declared size', () => {
  const target = tempPath('replaced.txt');
  fs.writeFileSync(target, 'a much longer previous file that must not survive');
  const api = io.createFileIo();
  const grant = api.createSaveGrant({ fileName: 'replaced.txt', totalBytes: 3, senderId: 1, filePath: target });
  api.writeChunk({ token: grant.token, senderId: 1, offset: 0, dataBase64: 'QUJD' });
  api.sealGrant({ token: grant.token, senderId: 1 });
  assert.equal(fs.readFileSync(target, 'utf8'), 'ABC', 'no tail from the overwritten file');
});

test('sealing refuses a short file and opening requires a finished download', () => {
  const api = io.createFileIo();
  const grant = api.createSaveGrant({ fileName: 'short.txt', totalBytes: 4, senderId: 1, filePath: tempPath('short.txt') });
  api.writeChunk({ token: grant.token, senderId: 1, offset: 0, dataBase64: 'AAA=' });
  assert.throws(() => api.sealGrant({ token: grant.token, senderId: 1 }), /incomplete/);
  assert.throws(() => api.openTarget({ token: grant.token, senderId: 1 }), /not_sealed/);

  // An empty file is legitimate, and seal still creates it.
  const emptyPath = tempPath('empty.txt');
  const empty = api.createSaveGrant({ fileName: 'empty.txt', totalBytes: 0, senderId: 1, filePath: emptyPath });
  assert.throws(() => api.writeChunk({ token: empty.token, senderId: 1, offset: 0, dataBase64: 'AAA=' }),
    /too_large/, 'declared_total');
  assert.deepEqual(api.sealGrant({ token: empty.token, senderId: 1 }),
    { fileName: path.basename(emptyPath), bytes: 0 });
  assert.equal(fs.statSync(emptyPath).size, 0);
});

test('executables and scripts are savable but never auto-opened', () => {
  // Every save keeps its grant (the "open" affordance needs one), so this test
  // needs headroom above the per-instance cap.
  const api = io.createFileIo({ maxGrants: 32 });
  const save = (name) => {
    const filePath = tempPath(name);
    const grant = api.createSaveGrant({ fileName: name, totalBytes: 2, senderId: 1, filePath });
    api.writeChunk({ token: grant.token, senderId: 1, offset: 0, dataBase64: 'AAA=' });
    api.sealGrant({ token: grant.token, senderId: 1 });
    return { token: grant.token, filePath };
  };
  const opened = [];
  for (const name of ['setup.exe', 'run.BAT', 'payload.msi', 'x.ps1', 'link.lnk']) {
    const saved = save(name);
    assert.ok(fs.existsSync(saved.filePath), name + ' is still written to disk');
    assert.throws(() => api.openTarget({ token: saved.token, senderId: 1 }), /blocked_type/, name);
    opened.push(name);
  }
  const text = save('notes.txt');
  assert.equal(api.openTarget({ token: text.token, senderId: 1 }).filePath, text.filePath);
  const vanished = save('gone.txt');
  fs.rmSync(vanished.filePath);
  assert.throws(() => api.openTarget({ token: vanished.token, senderId: 1 }), /not_found/);
  assert.equal(opened.length, 5);
});

// ── Layer 2: the real main.js IPC surface ─────────────────────────────────

const DOWNLOADS = path.join(tempRoot, 'downloads');
fs.mkdirSync(DOWNLOADS, { recursive: true });

/**
 * Same boundary as the tray/notification suites: only the OS surface, network
 * and timers are replaced. Everything below `registerFileIpc` is the shipped
 * code path, with real fs writes into the temp directory.
 */
function launch(options = {}) {
  const windows = [];
  const notifications = [];
  const handlers = new Map();
  const requests = [];
  const errors = [];
  const dialogs = [];
  const opened = [];
  let quit = false;
  let startup;
  const app = new EventEmitter();
  Object.assign(app, {
    isPackaged: false,
    quitCalls: 0,
    getPath: (key) => (key === 'downloads' ? DOWNLOADS : `/profiles/ichat-pro-desktop/${key}`),
    setPath() {},
    setName() {},
    getVersion: () => '1.0.0',
    setAboutPanelOptions() {},
    requestSingleInstanceLock: () => true,
    setAppUserModelId(id) { app.aumid = id; },
    whenReady() {
      return { then: (callback) => { startup = Promise.resolve().then(callback); return startup; } };
    },
    quit() {
      if (quit) return;
      quit = true;
      app.quitCalls += 1;
      app.emit('before-quit');
      for (const window of windows) window.close();
    },
  });
  class Window extends EventEmitter {
    constructor(config) {
      super();
      windows.push(this);
      this.config = config;
      this.visible = true;
      this.destroyed = false;
      this.urls = [];
      this.sent = [];
      this.webContents = new EventEmitter();
      this.webContents.send = (channel, data) => this.sent.push([channel, data]);
      this.webContents.setWindowOpenHandler = () => {};
      this.webContents.executeJavaScript = () => Promise.resolve();
      this.webContents.openDevTools = () => {};
    }
    loadURL(url) { this.urls.push(url); return Promise.resolve(); }
    loadFile() { return Promise.resolve(); }
    isDestroyed() { return this.destroyed; }
    isMinimized() { return false; }
    hide() { this.visible = false; }
    show() { this.visible = true; }
    focus() {}
    restore() {}
    close() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.emit('closed');
      if (windows.every((window) => window.destroyed)) app.emit('window-all-closed');
    }
    static getAllWindows() { return windows.filter((window) => !window.destroyed); }
  }
  class Notification extends EventEmitter {
    constructor(config) { super(); this.config = config; notifications.push(this); }
    show() {}
  }
  const network = {
    get(url, arg2, arg3) {
      const callback = typeof arg2 === 'function' ? arg2 : arg3;
      const request = new EventEmitter();
      request.setTimeout = () => {};
      request.destroy = () => {};
      request.respond = (status) => callback({ statusCode: status, resume() {} });
      requests.push(request);
      queueMicrotask(() => request.respond(200));
      return request;
    },
  };
  const electron = {
    app,
    BrowserWindow: Window,
    Notification,
    ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) },
    safeStorage: options.safeStorage || {},
    shell: {
      openExternal() {},
      openPath: async (target) => {
        opened.push(target);
        if (options.openPathError) return options.openPathError;
        return '';
      },
    },
    dialog: {
      showSaveDialog: async (first, second) => {
        const dialogOptions = second || first;
        dialogs.push(dialogOptions);
        if (options.holdDialog) {
          await new Promise((resolve) => { options.releaseDialog = resolve; });
        }
        if (options.dialogCancel) return { canceled: true };
        const filePath = typeof options.dialogPath === 'function'
          ? options.dialogPath(dialogOptions)
          : options.dialogPath;
        return { canceled: false, filePath };
      },
    },
    Menu: { buildFromTemplate: (value) => value, setApplicationMenu() {} },
  };
  const context = vm.createContext({
    Buffer, URL,
    console: { log() {}, error: (...args) => errors.push(args.join(' ')) },
    process: { platform: 'win32', argv: [], env: options.env || {}, resourcesPath: path.join(desktopRoot, 'build') },
    setInterval() { return 1; },
    clearInterval() {},
    setTimeout,
    clearTimeout,
  });
  const modules = new Map();
  function load(file) {
    if (modules.has(file)) return modules.get(file);
    if (file.endsWith('.json')) return JSON.parse(fs.readFileSync(path.join(desktopRoot, file), 'utf8'));
    const module = { exports: {} };
    const run = vm.runInContext(
      `(function(require, module, exports, __filename, __dirname) {\n${fs.readFileSync(path.join(desktopRoot, file), 'utf8')}\n})`,
      context, { filename: file },
    );
    run((dependency) => {
      if (dependency === 'electron') return electron;
      if (dependency.startsWith('./')) {
        const relative = dependency.slice(2);
        return load(relative.includes('.') ? relative : `${relative}.js`);
      }
      if (dependency === 'http' || dependency === 'https') return network;
      return require(dependency);
    }, module, module.exports, path.join(desktopRoot, file), desktopRoot);
    modules.set(file, module.exports);
    return module.exports;
  }
  load('main.js');
  return {
    app, windows, notifications, handlers, requests, errors, dialogs, opened,
    started: () => startup || Promise.resolve(),
    origin: () => (windows[0] ? new URL(windows[0].urls[0]).origin : ''),
  };
}

const frameAt = (origin, senderId = 1) => ({
  senderFrame: { url: origin + '/login/' },
  sender: { id: senderId },
});

/** Real ipcMain.handle turns synchronous throws into rejections. */
const invoke = (handler, event, payload) => Promise.resolve().then(() => handler(event, payload));

test('desktop VMK IPC follows safeStorage availability and rejects foreign origins', async () => {
  let available = true;
  let encryptedCount = 0;
  const nativeCiphertext = Buffer.from('native VMK wrapper');
  const storage = {
    isEncryptionAvailable: () => available,
    encryptString(value) {
      assert.equal(value, 'synthetic VMK record');
      ++encryptedCount;
      return nativeCiphertext;
    },
    decryptString(value) {
      assert.deepEqual(value, nativeCiphertext);
      return 'synthetic VMK record';
    },
  };
  const desktop = launch({ safeStorage: storage });
  await desktop.started();
  const trusted = frameAt(desktop.origin());
  const foreign = frameAt('https://foreign.invalid');
  const isAvailable = desktop.handlers.get('ichat:secure-storage:is-available');
  const encrypt = desktop.handlers.get('ichat:secure-storage:encrypt');
  const decrypt = desktop.handlers.get('ichat:secure-storage:decrypt');
  assert.equal(await invoke(isAvailable, trusted), true);
  const wrapped = await invoke(encrypt, trusted, 'synthetic VMK record');
  assert.equal(wrapped, 'enc:' + nativeCiphertext.toString('base64'));
  assert.equal(await invoke(decrypt, trusted, wrapped), 'synthetic VMK record');
  await assert.rejects(invoke(isAvailable, foreign), /untrusted sender/);
  await assert.rejects(invoke(encrypt, foreign, 'synthetic VMK record'), /untrusted sender/);
  await assert.rejects(invoke(decrypt, foreign, wrapped), /untrusted sender/);
  available = false;
  assert.equal(await invoke(isAvailable, trusted), false);
  await assert.rejects(invoke(encrypt, trusted, 'synthetic VMK record'), /safeStorage unavailable/);
  await assert.rejects(invoke(decrypt, trusted, wrapped), /safeStorage unavailable/);
  assert.equal(encryptedCount, 1);
});

test('the file channels are registered with the narrow preload surface', async () => {
  const h = launch();
  await h.started();
  // Round 3 (MAJOR): `release` was missing here, so deleting its registration
  // left the suite green.
  const channels = ['ichat:files:pick-save-target', 'ichat:files:write-chunk', 'ichat:files:seal',
    'ichat:files:release', 'ichat:files:open-downloaded'];
  for (const channel of channels) assert.ok(h.handlers.get(channel), 'missing handler: ' + channel);
  // The bridge must expose exactly these and nothing path-shaped.
  const preloadSource = fs.readFileSync(path.join(desktopRoot, 'preload.js'), 'utf8');
  for (const channel of channels) assert.ok(preloadSource.includes(channel), 'preload omits ' + channel);
  for (const forbidden of ['readFile', 'readdir', 'unlink', 'rmSync', 'fs.writeFile', 'readPath']) {
    assert.ok(!preloadSource.includes(forbidden), 'preload must not expose ' + forbidden);
  }
  h.app.quit();
});

test('a trusted save request reaches the dialog with the sanitised default name', async () => {
  const target = tempPath('saved-from-dialog.txt');
  const h = launch({ dialogPath: target });
  await h.started();
  const handler = h.handlers.get('ichat:files:pick-save-target');
  const result = (await invoke(handler, frameAt(h.origin()), {
    fileName: '..\\..\\invoice.pdf', totalBytes: 5,
  })).value;
  assert.equal(result.canceled, false);
  // Round 5 (F5): the dialog default was invoice.pdf, the user confirmed a
  // different path - the reported name follows what is actually on disk.
  assert.equal(result.fileName, path.basename(target));
  assert.equal(typeof result.token, 'string');
  assert.equal(h.dialogs.length, 1);
  assert.equal(path.dirname(h.dialogs[0].defaultPath).toLowerCase(), DOWNLOADS.toLowerCase(),
    'the dialog defaults into the user downloads folder');
  assert.equal(path.basename(h.dialogs[0].defaultPath), 'invoice.pdf');
  assert.ok(!h.dialogs[0].filters, 'no filter that would silently append an extension');
  h.app.quit();
});

test('untrusted frames, bad payloads and oversized files never open a dialog', async () => {
  const h = launch({ dialogPath: tempPath('never.txt') });
  await h.started();
  const handler = h.handlers.get('ichat:files:pick-save-target');
  await assert.rejects(
    () => invoke(handler, { senderFrame: { url: 'https://evil.example/x' }, sender: { id: 1 } },
      { fileName: 'a.txt', totalBytes: 1 }),
    /untrusted sender/,
  );
  // Expected failures come back as a typed envelope, not as a rejection. The
  // `detail` field names the offending field, so only the code is fixed here.
  for (const payload of [null, { fileName: '', totalBytes: 1 }, { fileName: 'a.txt', totalBytes: -1 }]) {
    const envelope = await invoke(handler, frameAt(h.origin()), payload);
    assert.equal(envelope.ok, false, JSON.stringify(payload));
    assert.equal(envelope.code, 'invalid_payload', JSON.stringify(payload));
  }
  sameShape(await invoke(handler, frameAt(h.origin()), { fileName: 'huge.bin', totalBytes: io.MAX_FILE_BYTES + 1 }),
    { ok: false, code: 'too_large', detail: 'totalBytes' });
  // A frame without a sender id cannot own a grant. This is a FileIoError, so
  // it is reported through the same envelope rather than as a throw.
  sameShape(await invoke(handler, { senderFrame: { url: h.origin() + '/login/' } },
    { fileName: 'a.txt', totalBytes: 1 }), failed('untrusted sender'));
  assert.equal(h.dialogs.length, 0, 'validation must happen before the modal dialog');
  h.app.quit();
});

test('cancelling the dialog creates no grant and writes nothing', async () => {
  const h = launch({ dialogCancel: true });
  await h.started();
  const handler = h.handlers.get('ichat:files:pick-save-target');
  sameShape(await invoke(handler, frameAt(h.origin()), { fileName: 'a.txt', totalBytes: 4 }),
    ok({ canceled: true }));
  assert.equal(h.dialogs.length, 1);
  h.app.quit();
});

test('a second dialog for the same frame is refused while the first is open', async () => {
  const options = { dialogPath: tempPath('concurrent.txt'), holdDialog: true };
  const h = launch(options);
  await h.started();
  const handler = h.handlers.get('ichat:files:pick-save-target');
  const first = invoke(handler, frameAt(h.origin()), { fileName: 'a.txt', totalBytes: 1 });
  // The first request is parked inside showSaveDialog at this point.
  while (!options.releaseDialog) await new Promise((resolve) => setImmediate(resolve));
  sameShape(await invoke(handler, frameAt(h.origin()), { fileName: 'b.txt', totalBytes: 1 }),
    failed('dialog_in_progress'));
  options.releaseDialog();
  assert.equal((await first).value.canceled, false);
  assert.equal(h.dialogs.length, 1);

  // After that dialog closed, another save is allowed again.
  const second = invoke(handler, frameAt(h.origin()), { fileName: 'c.txt', totalBytes: 1 });
  while (!options.releaseDialog || h.dialogs.length < 2) await new Promise((resolve) => setImmediate(resolve));
  options.dialogPath = tempPath('concurrent-two.txt');
  options.releaseDialog();
  assert.equal((await second).value.canceled, false);
  assert.equal(h.dialogs.length, 2);
  h.app.quit();
});

test('end to end: dialog, two chunks, seal, then open the exact saved file', async () => {
  const target = tempPath('e2e-report.pdf');
  const h = launch({ dialogPath: target });
  await h.started();
  const pick = (await invoke(h.handlers.get('ichat:files:pick-save-target'), frameAt(h.origin()),
    { fileName: 'e2e-report.pdf', totalBytes: 6 })).value;
  const write = (offset, dataBase64) => invoke(h.handlers.get('ichat:files:write-chunk'),
    frameAt(h.origin()), { token: pick.token, offset, dataBase64 });

  sameShape(await write(0, 'QUJD'), ok({ written: 3, total: 6 }));
  sameShape(await write(3, 'REVG'), ok({ written: 6, total: 6 }));
  sameShape(await invoke(h.handlers.get('ichat:files:seal'), frameAt(h.origin()),
    { token: pick.token }), ok({ fileName: path.basename(target), bytes: 6 }));

  assert.equal(fs.readFileSync(target, 'utf8'), 'ABCDEF');
  sameShape(await invoke(h.handlers.get('ichat:files:open-downloaded'), frameAt(h.origin()),
    { token: pick.token }), ok({ opened: true, fileName: path.basename(target) }));
  assert.deepEqual(h.opened, [target], 'openPath receives the dialog path, never a renderer path');
  h.app.quit();
});

test('writes and opens are refused for other senders and for executables', async () => {
  const textTarget = tempPath('shared.txt');
  const h = launch({ dialogPath: textTarget });
  await h.started();
  const pick = (await invoke(h.handlers.get('ichat:files:pick-save-target'), frameAt(h.origin(), 1),
    { fileName: 'shared.txt', totalBytes: 3 })).value;
  // Another webContents in the same app instance cannot use the token.
  sameShape(await invoke(h.handlers.get('ichat:files:write-chunk'), frameAt(h.origin(), 2),
    { token: pick.token, offset: 0, dataBase64: 'QUJD' }), failed('wrong_sender'));
  await invoke(h.handlers.get('ichat:files:write-chunk'), frameAt(h.origin(), 1),
    { token: pick.token, offset: 0, dataBase64: 'QUJD' });
  await invoke(h.handlers.get('ichat:files:seal'), frameAt(h.origin(), 1), { token: pick.token });

  // Same app, second save: an .exe is written but must not be executed.
  const exeTarget = tempPath('received-setup.exe');
  const h2 = launch({ dialogPath: exeTarget });
  await h2.started();
  const exe = (await invoke(h2.handlers.get('ichat:files:pick-save-target'), frameAt(h2.origin()),
    { fileName: 'received-setup.exe', totalBytes: 2 })).value;
  await invoke(h2.handlers.get('ichat:files:write-chunk'), frameAt(h2.origin()),
    { token: exe.token, offset: 0, dataBase64: 'TVo=' });
  await invoke(h2.handlers.get('ichat:files:seal'), frameAt(h2.origin()), { token: exe.token });
  assert.equal(fs.readFileSync(exeTarget, 'utf8'), 'MZ');
  sameShape(await invoke(h2.handlers.get('ichat:files:open-downloaded'), frameAt(h2.origin()),
    { token: exe.token }), failed('blocked_type', '.exe'));
  assert.deepEqual(h2.opened, [], 'openPath is never called for an executable');
  h.app.quit();
  h2.app.quit();
});

test('an OS-level open failure is reported instead of swallowed', async () => {
  const target = tempPath('no-association.txt');
  const h = launch({ dialogPath: target, openPathError: 'No application is associated with this file' });
  await h.started();
  const pick = (await invoke(h.handlers.get('ichat:files:pick-save-target'), frameAt(h.origin()),
    { fileName: 'no-association.dat', totalBytes: 2 })).value;
  await invoke(h.handlers.get('ichat:files:write-chunk'), frameAt(h.origin()),
    { token: pick.token, offset: 0, dataBase64: 'QUI=' });
  await invoke(h.handlers.get('ichat:files:seal'), frameAt(h.origin()), { token: pick.token });
  sameShape(await invoke(h.handlers.get('ichat:files:open-downloaded'), frameAt(h.origin()),
    { token: pick.token }), { ok: false, code: 'open_failed', detail: 'No application is associated with this file' });
  h.app.quit();
});

// ── Layer 3: bridge and renderer streaming ────────────────────────────────

function loadFileTransfer(bridge) {
  const exposed = {};
  const calls = [];
  const context = vm.createContext({
    Blob, Uint8Array, Promise, Object, String, Number, Math, JSON, Error, console,
    URL,
    atob: (value) => Buffer.from(value, 'base64').toString('binary'),
    btoa: (value) => Buffer.from(value, 'binary').toString('base64'),
    setTimeout,
    clearTimeout,
    window: {
      iChatDesktop: bridge,
      apiFetch: async () => ({}),
      myUserId: 1,
    },
  });
  context.window.window = context.window;
  // The module only reads window.* at call time; loading it defines the API.
  vm.runInContext(fileTransferSource, context, { filename: 'file-transfer.js' });
  const ft = context.window.iChatFileTransfer;
  return { ft, exposed, calls, context };
}

// Mirrors what main.js actually resolves: the `{ok, value|code}` envelope.
// Test round 1 finding: a fake bridge that *threw* a coded error made the
// renderer suite pass while real Electron dropped the code entirely.
const ok = (value) => ({ ok: true, value });
// main.js omits `detail` when the policy did not supply one.
const failed = (code, detail) => (detail === undefined
  ? { ok: false, code }
  : { ok: false, code, detail });

function fakeBridge(overrides = {}) {
  const calls = { pick: [], write: [], seal: [], open: [] };
  const files = {
    pickSaveTarget: async (payload) => { calls.pick.push(payload); return ok({ canceled: false, token: 'tok-1', fileName: payload.fileName }); },
    writeChunk: async (payload) => { calls.write.push(payload); return ok({ written: payload.offset + Buffer.from(payload.dataBase64, 'base64').length, total: 0 }); },
    seal: async (payload) => { calls.seal.push(payload); return ok({ fileName: 'x', bytes: 0 }); },
    openDownloaded: async (payload) => { calls.open.push(payload); return ok({ opened: true, fileName: 'x' }); },
    ...overrides,
  };
  return { bridge: { isElectron: true, files }, calls };
}

test('the browser build keeps the old path: no bridge means no native save', async () => {
  const { ft } = loadFileTransfer(undefined);
  assert.equal(ft.nativeSaveAvailable(), false);
  sameShape(await ft.saveBlobToDisk(new Blob(['abc']), { original_name: 'a.txt' }),
    { status: 'canceled', canceled: true });
  sameShape(await ft.openSavedFile('tok'), { status: 'unsupported' });
});

test('a 5 MiB blob is streamed as 2 MiB chunks with exact offsets and bytes', async () => {
  const { bridge, calls } = fakeBridge();
  const { ft } = loadFileTransfer(bridge);
  const bytes = crypto.randomBytes(5 * 1024 * 1024);
  const blob = new Blob([bytes]);
  const result = await ft.saveBlobToDisk(blob, { original_name: 'big.bin' });

  sameShape(result, { status: 'saved', token: 'tok-1', fileName: 'big.bin' });
  assert.deepEqual(JSON.parse(JSON.stringify(calls.pick)), [{ fileName: 'big.bin', totalBytes: bytes.length }]);
  assert.equal(calls.write.length, 3);
  assert.deepEqual(Array.from(calls.write, (call) => call.offset), [0, 2 * 1024 * 1024, 4 * 1024 * 1024]);
  const reassembled = Buffer.concat(calls.write.map((call) => Buffer.from(call.dataBase64, 'base64')));
  assert.equal(reassembled.length, bytes.length, 'the renderer must not drop or duplicate a byte');
  assert.ok(reassembled.equals(bytes), 'chunk bytes must round-trip unchanged');
  assert.ok(calls.write.every((call) => Buffer.from(call.dataBase64, 'base64').length <= 2 * 1024 * 1024));
  sameShape(calls.seal, [{ token: 'tok-1' }]);
});

test('cancelling the native dialog writes nothing and reports canceled', async () => {
  const { bridge, calls } = fakeBridge({ pickSaveTarget: async (payload) => { calls.pick.push(payload); return ok({ canceled: true }); } });
  const { ft } = loadFileTransfer(bridge);
  sameShape(await ft.saveBlobToDisk(new Blob(['abc']), { original_name: 'a.txt' }),
    { status: 'canceled', canceled: true });
  assert.equal(calls.write.length, 0);
  assert.equal(calls.seal.length, 0);
});

test('main-process failures surface as messages a user can act on', async () => {
  // Review round 1: the bridge RESOLVES a coded envelope, exactly like the real
  // ipcMain.handle path does now. Throwing here would hide the very bug this
  // covers (Electron drops `code` from rejected errors).
  const failure = (code, detail) => fakeBridge({ writeChunk: async () => failed(code, detail) });
  const cases = [
    ['write_failed', 'ENOSPC', /磁盘已满|被占用/],
    ['offset_mismatch', undefined, /写入位置不一致/],
    ['expired', undefined, /超时/],
    ['not_found', undefined, /凭证已失效/],
    ['incomplete', undefined, /没有接收完整/],
    ['too_many_grants', undefined, /同时进行的下载过多/],
    ['too_large', 'chunk', /超过允许的大小上限/],
    ['invalid_target', undefined, /所选位置不可用/],
  ];
  for (const [code, detail, expected] of cases) {
    const { ft } = loadFileTransfer(failure(code, detail).bridge);
    await assert.rejects(() => ft.saveBlobToDisk(new Blob(['abc']), { original_name: 'a.txt' }),
      (error) => expected.test(error.message) && error.nativeCode === code, code);
  }

  const blocked = fakeBridge({ openDownloaded: async () => failed('blocked_type', '.exe') });
  const { ft } = loadFileTransfer(blocked.bridge);
  const refused = await ft.openSavedFile('tok-1');
  assert.equal(refused.status, 'failed');
  assert.match(refused.reason, /安装包和脚本/);

  const missing = fakeBridge({ openDownloaded: async () => failed('not_found') });
  const { ft: ft2 } = loadFileTransfer(missing.bridge);
  assert.match((await ft2.openSavedFile('tok-1')).reason, /凭证已失效/);
});

test('a truncated write is rejected instead of reported as saved', async () => {
  const { bridge } = fakeBridge({
    writeChunk: async () => ok({ written: 0, total: 4 }), // main never advanced
  });
  const { ft } = loadFileTransfer(bridge);
  await assert.rejects(() => ft.saveBlobToDisk(new Blob(['abcd']), { original_name: 'a.bin' }),
    /写入位置不一致/);
});

test('a 0-byte file still goes through the native save dialog', async () => {
  // Review round 1 (MAJOR): file-io.js seals empty files, so the renderer must
  // not bounce them back into the invisible browser download.
  const { bridge, calls } = fakeBridge();
  const { ft } = loadFileTransfer(bridge);
  sameShape(await ft.saveBlobToDisk(new Blob([]), { original_name: 'empty.txt' }),
    { status: 'saved', token: 'tok-1', fileName: 'empty.txt' });
  sameShape(calls.pick, [{ fileName: 'empty.txt', totalBytes: 0 }]);
  assert.equal(calls.write.length, 0, 'no chunks for an empty file');
  sameShape(calls.seal, [{ token: 'tok-1' }]);
});

// ── Layer 4: the button state machine in chat.js ──────────────────────────
//
// Review round 1 (BLOCKER): offerOpenSavedFile showed a green "Done" for a
// failed save, and nothing covered this function at all. These tests run the
// real functions out of chat.js against a minimal DOM stub.

const chatSource = fs.readFileSync(
  path.resolve(desktopRoot, '../static/js/chat.js'), 'utf8')
  + '\n' + fs.readFileSync(path.resolve(desktopRoot, '../static/js/components/chat-bubbles.js'), 'utf8');

/** Extract a top-level function by brace matching (no DOM/JSX surprises). */
function extractFunction(source, name) {
  const start = source.indexOf('function ' + name + '(');
  assert.ok(start >= 0, 'chat.js must define ' + name);
  let depth = 0;
  let index = source.indexOf('{', start);
  const bodyStart = index;
  for (; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  throw new Error('unbalanced braces in ' + name + ' (from ' + bodyStart + ')');
}

function makeButton() {
  const classes = new Set(['file-download-btn']);
  const children = [];
  const button = {
    innerHTML: '',
    parentNode: {
      querySelector: () => children.find((child) => child.__open) || null,
      appendChild: (child) => { children.push(child); return child; },
    },
    classList: {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      contains: (name) => classes.has(name),
    },
    children,
  };
  return button;
}

/**
 * Load `offerOpenSavedFile` plus its two collaborators from the real chat.js.
 * `saveOrDownloadBlob` is stubbed with an injectable outcome so the test drives
 * the state machine rather than the network.
 */
function loadOfferOpenSavedFile(saveOutcome) {
  const created = [];
  const context = vm.createContext({
    console, Promise, Object, String, Number, JSON, Error,
    document: {
      createElement: (tag) => {
        const element = {
          tagName: tag.toUpperCase(),
          type: '',
          className: '',
          innerHTML: '',
          disabled: false,
          attributes: {},
          listeners: {},
          setAttribute(name, value) { this.attributes[name] = value; },
          addEventListener(name, handler) { this.listeners[name] = handler; },
          remove() {},
        };
        created.push(element);
        return element;
      },
    },
    lucide: { createIcons() {} },
    window: { showToast() {} },
    saveOrDownloadBlob: () => Promise.resolve(saveOutcome),
  });
  context.window.iChatFileTransfer = {
    openSavedFile: async () => ({ status: 'opened' }),
  };
  vm.runInContext(
    extractFunction(chatSource, 'offerOpenSavedFile'),
    context, { filename: 'chat.js:offerOpenSavedFile' },
  );
  vm.runInContext('this.offerOpenSavedFile = offerOpenSavedFile;', context);
  return { offer: context.offerOpenSavedFile, created, context };
}

test('a saved file shows Done plus an opener bound to its token', () => {
  const { offer, created, context } = loadOfferOpenSavedFile({ status: 'saved' });
  const button = makeButton();
  offer(button, { status: 'saved', token: 'tok-1', fileName: 'a.txt' });
  assert.ok(button.classList.contains('downloaded'), 'saved is the only Done state');
  assert.match(button.innerHTML, /Done/);
  const opener = created.find((element) => element.attributes && element.attributes['data-file-open'] !== undefined);
  assert.ok(opener, 'an open button is appended');
  assert.match(opener.innerHTML, /打开/);
  // Clicking it opens the saved file by token, never by path.
  opener.listeners.click({ preventDefault() {}, stopPropagation() {} });
  assert.equal(opener.disabled, true, 'the opener is disabled while in flight');
  assert.ok(context.window.iChatFileTransfer, 'bridge still reachable');
});

test('a failed save is retryable and never claims success', () => {
  const { offer, created } = loadOfferOpenSavedFile({ status: 'failed' });
  const button = makeButton();
  button.classList.add('downloaded'); // stale state from an earlier success
  offer(button, { status: 'failed' });
  assert.equal(button.classList.contains('downloaded'), false, 'must not keep the Done style');
  assert.match(button.innerHTML, /Retry/);
  assert.equal(created.length, 0, 'no opener for a file that is not on disk');
});

test('a cancelled save returns the button to Download', () => {
  const { offer, created } = loadOfferOpenSavedFile({ status: 'canceled' });
  const button = makeButton();
  button.classList.add('downloaded');
  offer(button, { status: 'canceled' });
  assert.equal(button.classList.contains('downloaded'), false);
  assert.match(button.innerHTML, /Download/);
  assert.equal(created.length, 0);
});

test('a repeated download does not stack openers', () => {
  const children = [];
  const button = makeButton();
  button.parentNode.querySelector = () => children.find((child) => child.attributes
    && child.attributes['data-file-open'] !== undefined) || null;
  button.parentNode.appendChild = (child) => { children.push(child); child.__open = true; return child; };
  const { offer } = loadOfferOpenSavedFile({ status: 'saved' });

  offer(button, { status: 'saved', token: 'tok-1', fileName: 'a.txt' });
  const first = children.filter((child) => child.attributes && child.attributes['data-file-open'] !== undefined);
  assert.equal(first.length, 1);
  first[0].remove = function remove() { children.splice(children.indexOf(this), 1); };

  offer(button, { status: 'saved', token: 'tok-2', fileName: 'a.txt' });
  const second = children.filter((child) => child.attributes && child.attributes['data-file-open'] !== undefined);
  assert.equal(second.length, 1, 'exactly one opener remains');
});

// ── Round 2 review: the gaps its mutation testing exposed ─────────────────

test('only known document types are auto-opened, everything else is refused', () => {
  // Round 2 (BLOCKER): a blocklist cannot enumerate what Windows Shell will
  // execute. The decision is an allowlist, so these must all be refused even
  // though the file itself is saved normally.
  const api = io.createFileIo({ maxGrants: 64 });
  const execute = [
    'payload.scf', 'payload.url', 'payload.py', 'payload.pyw', 'payload.sh',
    'payload.pl', 'payload.rb', 'payload.exe', 'payload.bat', 'payload.cmd',
    'payload.msi', 'payload.ps1', 'payload.vbs', 'payload.js', 'payload.jse',
    'payload.wsf', 'payload.hta', 'payload.jar', 'payload.lnk', 'payload.pif',
    'payload.cpl', 'payload.reg', 'payload.msix', 'payload.appx',
    'no-extension', 'archive.tar.gz.exe', 'payload.SCF', 'payload.PyW',
  ];
  for (const name of execute) {
    const filePath = tempPath('open-' + name.replace(/[^a-z0-9.]/gi, '_'));
    const grant = api.createSaveGrant({ fileName: name, totalBytes: 2, senderId: 1, filePath });
    api.writeChunk({ token: grant.token, senderId: 1, offset: 0, dataBase64: 'TVo=' });
    api.sealGrant({ token: grant.token, senderId: 1 });
    assert.ok(fs.existsSync(filePath), name + ' is still saved to disk');
    assert.throws(() => api.openTarget({ token: grant.token, senderId: 1 }), /blocked_type/, name);
  }
  for (const name of ['report.pdf', 'notes.txt', 'photo.PNG', 'sheet.xlsx', 'clip.mp4', 'bundle.zip']) {
    const filePath = tempPath('ok-' + name);
    const grant = api.createSaveGrant({ fileName: name, totalBytes: 2, senderId: 1, filePath });
    api.writeChunk({ token: grant.token, senderId: 1, offset: 0, dataBase64: 'TVo=' });
    api.sealGrant({ token: grant.token, senderId: 1 });
    assert.equal(api.openTarget({ token: grant.token, senderId: 1 }).filePath, filePath, name);
  }
});

test('a sealed grant does not consume the create quota', () => {
  // Round 2 (MAJOR): mutation C showed nothing protected this. Saving more
  // files than the cap allows must keep working as long as each one finishes.
  const api = io.createFileIo({ maxGrants: 2 });
  for (let index = 0; index < 6; index += 1) {
    const filePath = tempPath('quota-' + index + '.txt');
    const grant = api.createSaveGrant({ fileName: 'q.txt', totalBytes: 2, senderId: 1, filePath });
    api.writeChunk({ token: grant.token, senderId: 1, offset: 0, dataBase64: 'QUI=' });
    api.sealGrant({ token: grant.token, senderId: 1 });
  }
  assert.ok(api.activeGrants() >= 2, 'sealed grants stay resolvable for "open"');
  // Two *unfinished* grants still hit the cap.
  const a = api.createSaveGrant({ fileName: 'a.txt', totalBytes: 9, senderId: 1, filePath: tempPath('a.txt') });
  api.createSaveGrant({ fileName: 'b.txt', totalBytes: 9, senderId: 1, filePath: tempPath('b.txt') });
  assert.throws(() => api.createSaveGrant({
    fileName: 'c.txt', totalBytes: 9, senderId: 1, filePath: tempPath('c.txt'),
  }), /too_many_grants/);
  // Releasing one frees the slot again.
  api.releaseGrant({ token: a.token, senderId: 1 });
  assert.equal(api.createSaveGrant({
    fileName: 'c.txt', totalBytes: 9, senderId: 1, filePath: tempPath('c.txt'),
  }).totalBytes, 9);
});

test('releasing a failed download frees its slot and invalidates the token', () => {
  const api = io.createFileIo({ maxGrants: 1 });
  const firstGrantPath = tempPath('f.txt');
  const first = api.createSaveGrant({ fileName: 'f.txt', totalBytes: 4, senderId: 1, filePath: firstGrantPath });
  api.writeChunk({ token: first.token, senderId: 1, offset: 0, dataBase64: 'QUI=' });
  assert.throws(() => api.createSaveGrant({
    fileName: 'g.txt', totalBytes: 4, senderId: 1, filePath: tempPath('g.txt'),
  }), /too_many_grants/);

  assert.deepEqual(api.releaseGrant({ token: first.token, senderId: 1 }),
    { released: true, fileName: path.basename(firstGrantPath), discardedBytes: 2 });
  assert.throws(() => api.writeChunk({ token: first.token, senderId: 1, offset: 2, dataBase64: 'QUI=' }),
    /not_found/, 'a released token must stop working');
  // The slot is available again.
  const second = api.createSaveGrant({ fileName: 'g.txt', totalBytes: 4, senderId: 1, filePath: tempPath('g.txt') });
  assert.equal(typeof second.token, 'string');
  // Other senders cannot release someone else's grant.
  assert.throws(() => api.releaseGrant({ token: second.token, senderId: 2 }), /wrong_sender/);
});

test('a trailing dot or space in the dialog path cannot smuggle an executable', () => {
  // Round 2 (MAJOR): mutation D showed the previous case was unreachable,
  // because sanitizeFileName already strips the trailing space from the
  // suggested name. The path that actually reaches openTarget is the one the
  // user confirmed in the dialog, so mutate *that*.
  const api = io.createFileIo({ maxGrants: 8 });
  for (const dialogName of ['payload.exe.', 'payload.exe ', 'payload.scf.', 'payload.bat  ']) {
    const filePath = tempPath('smuggled-' + dialogName.replace(/[^a-z.]/gi, '_'));
    const grant = api.createSaveGrant({ fileName: 'innocent.txt', totalBytes: 2, senderId: 1, filePath });
    api.writeChunk({ token: grant.token, senderId: 1, offset: 0, dataBase64: 'TVo=' });
    api.sealGrant({ token: grant.token, senderId: 1 });
    assert.throws(() => api.openTarget({ token: grant.token, senderId: 1 }), /blocked_type/, dialogName);
  }
  // The normalisation is what makes the *legitimate* trailing-dot case still
  // work: Windows strips "report.pdf." to "report.pdf", so it must be openable.
  const legitPath = tempPath('legit.pdf.');
  const legit = api.createSaveGrant({ fileName: 'legit.pdf', totalBytes: 2, senderId: 1, filePath: legitPath });
  api.writeChunk({ token: legit.token, senderId: 1, offset: 0, dataBase64: 'TVo=' });
  api.sealGrant({ token: legit.token, senderId: 1 });
  assert.equal(api.openTarget({ token: legit.token, senderId: 1 }).filePath, legitPath,
    'a trailing dot must not turn a document into an unopenable file');
});

test('a failed native save releases its grant so retries are not quota-blocked', async () => {
  // Round 2 (MAJOR): mutation H showed nothing covered the release call.
  const released = [];
  const { bridge } = fakeBridge({
    writeChunk: async () => failed('write_failed', 'ENOSPC'),
    release: async (payload) => { released.push(payload.token); return ok({ released: true }); },
  });
  const { ft } = loadFileTransfer(bridge);
  await assert.rejects(() => ft.saveBlobToDisk(new Blob(['abc']), { original_name: 'a.txt' }),
    (error) => error.nativeCode === 'write_failed');
  sameShape(released, ['tok-1'], 'the failed grant must be handed back');
});

test('a release that itself fails does not mask the original error', async () => {
  const { bridge } = fakeBridge({
    writeChunk: async () => failed('write_failed'),
    release: async () => failed('not_found'),
  });
  const { ft } = loadFileTransfer(bridge);
  await assert.rejects(() => ft.saveBlobToDisk(new Blob(['abc']), { original_name: 'a.txt' }),
    (error) => error.nativeCode === 'write_failed',
    'the user must still see why the save failed');
});

test('the browser fallback keeps its Done state instead of reverting to Download', () => {
  // Round 3 (MAJOR): this branch was inline in renderFileMessageBubble, so
  // turning it off left the suite green. applySaveResultToDownloadButton is
  // now a named function and this test pins the browser behaviour.
  const context = vm.createContext({
    console, Promise, Object, String, Number, JSON, Error,
    lucide: { createIcons() {} },
    window: { showToast() {} },
  });
  context.applySaveResultToDownloadButton = undefined;
  vm.runInContext(extractFunction(chatSource, 'applySaveResultToDownloadButton'), context,
    { filename: 'chat.js:applySaveResultToDownloadButton' });
  vm.runInContext('this.apply = applySaveResultToDownloadButton;', context);

  const button = makeButton();
  button.classList.add('downloading');
  context.apply(button, { status: 'unsupported' });
  assert.ok(button.classList.contains('downloaded'), 'the browser build must keep Done');
  assert.equal(button.classList.contains('downloading'), false);
  assert.match(button.innerHTML, /Done/);
});

test('the main process registers the release channel', async () => {
  const releaseTarget = tempPath('release-channel.txt');
  const h = launch({ dialogPath: releaseTarget });
  await h.started();
  assert.ok(h.handlers.get('ichat:files:release'), 'ichat:files:release must be registered');
  const pick = (await invoke(h.handlers.get('ichat:files:pick-save-target'), frameAt(h.origin()),
    { fileName: 'release-channel.txt', totalBytes: 4 })).value;
  sameShape(await invoke(h.handlers.get('ichat:files:release'), frameAt(h.origin()),
    { token: pick.token }),
  ok({ released: true, fileName: path.basename(releaseTarget), discardedBytes: 0 }));
  // After release the token is dead, so a retry cannot silently append.
  sameShape(await invoke(h.handlers.get('ichat:files:write-chunk'), frameAt(h.origin()),
    { token: pick.token, offset: 0, dataBase64: 'QUJD' }), failed('not_found'));
  h.app.quit();
});

test('SVG is not auto-opened even though it looks like an image', () => {
  // Round 3 (MAJOR): a shell-opened local SVG runs its own script in a file://
  // origin (verified on Electron 39.8.10). It stays saved but must not be
  // launched by the app; the in-app preview still renders it.
  const api = io.createFileIo();
  const filePath = tempPath('chart.svg');
  const grant = api.createSaveGrant({ fileName: 'chart.svg', totalBytes: 6, senderId: 1, filePath });
  api.writeChunk({ token: grant.token, senderId: 1, offset: 0, dataBase64: 'PHN2Zy8+' });
  api.sealGrant({ token: grant.token, senderId: 1 });
  assert.ok(fs.existsSync(filePath), 'the file is still saved');
  assert.throws(() => api.openTarget({ token: grant.token, senderId: 1 }), /blocked_type/);
});

test('the file bubble routes its save result through the tested button helper', () => {
  // Round 4 review: the helper itself was covered, but wiring it up was not -
  // deleting the call site (or reverting it to offerOpenSavedFile) left the
  // suite green, because renderFileMessageBubble cannot be loaded in this
  // harness. A source-level assertion is coarse but it does catch the
  // regression that matters: the prod path must go through the helper.
  // Counting occurrences, not just `includes`: the *definition*
  // (`function applySaveResultToDownloadButton(btn, save)`) also matches the
  // call text, so an `includes` check stayed green when the call was deleted.
  const callSites = chatSource.split('applySaveResultToDownloadButton(btn, save)').length - 1;
  assert.equal(callSites, 2,
    'one definition plus exactly one call site; deleting the call must fail this');
  assert.ok(
    !/\.then\(function \(save\) \{\s*offerOpenSavedFile\(btn, save\);/.test(chatSource),
    'the bubble must not bypass the helper and call offerOpenSavedFile directly',
  );
});

// ── Round 5 review (2026-10-24): the five findings, as regressions ────────

test('two downloads cannot interleave into the same file', () => {
  // F1/P1: reproduced before the fix as "A head + B head + A tail" on disk
  // while both grants sealed successfully. An active grant must block a second
  // grant for the same target, so the second download never starts writing.
  const api = io.createFileIo();
  const target = tempPath('shared-target.bin');
  const head = Buffer.alloc(2 * 1024 * 1024, 'A');
  const tail = Buffer.alloc(1024 * 1024, 'C');
  const other = Buffer.alloc(2 * 1024 * 1024, 'B');

  const a = api.createSaveGrant({
    fileName: 'A.txt', totalBytes: head.length + tail.length, senderId: 1, filePath: target,
  });
  api.writeChunk({ token: a.token, senderId: 1, offset: 0, dataBase64: head.toString('base64') });

  // The second download picks the same path while A is still streaming.
  assert.throws(() => api.createSaveGrant({
    fileName: 'B.txt', totalBytes: other.length, senderId: 1, filePath: target,
  }), /target_in_use/, 'a second active download on the same path must be refused');

  // A finishes normally and the file holds exactly A's bytes.
  api.writeChunk({
    token: a.token, senderId: 1, offset: head.length, dataBase64: tail.toString('base64'),
  });
  assert.deepEqual(api.sealGrant({ token: a.token, senderId: 1 }).bytes, head.length + tail.length);
  const onDisk = fs.readFileSync(target);
  assert.equal(onDisk.length, head.length + tail.length);
  assert.ok(onDisk.subarray(0, 16).equals(Buffer.alloc(16, 'A')), 'head is A, not B');
  assert.ok(onDisk.subarray(head.length).equals(tail), 'tail is A, not another download');
});

test('target ownership is compared case-insensitively and ignores trailing separators', () => {
  // F1: "C:\Dir\a.txt" and "c:\dir\A.TXT" are one file on Windows; the guard
  // must not be fooled by casing or a trailing backslash.
  const api = io.createFileIo();
  const dir = tempPath('case-dir');
  fs.mkdirSync(dir, { recursive: true });
  const lower = path.join(dir, 'report.txt');
  const upper = path.join(dir, 'REPORT.TXT');

  const first = api.createSaveGrant({
    fileName: 'report.txt', totalBytes: 4, senderId: 1, filePath: lower,
  });
  const variant = process.platform === 'win32' ? upper : lower + path.sep;
  assert.throws(() => api.createSaveGrant({
    fileName: 'report.txt', totalBytes: 4, senderId: 1, filePath: variant,
  }), /target_in_use/, 'a differently-cased path is the same target');

  // A different file in the same directory is still allowed.
  const sibling = api.createSaveGrant({
    fileName: 'other.txt', totalBytes: 4, senderId: 1, filePath: path.join(dir, 'other.txt'),
  });
  assert.equal(typeof sibling.token, 'string');
  api.releaseGrant({ token: first.token, senderId: 1 });
});

test('a new save to the same path retires the previous open token', () => {
  // F1: replacing a finished download must invalidate the old grant, otherwise
  // its "open" affordance points at bytes the new download wrote.
  const api = io.createFileIo();
  const target = tempPath('replaced-token.txt');
  const first = api.createSaveGrant({ fileName: 'a.txt', totalBytes: 2, senderId: 1, filePath: target });
  api.writeChunk({ token: first.token, senderId: 1, offset: 0, dataBase64: 'QUI=' });
  api.sealGrant({ token: first.token, senderId: 1 });
  assert.equal(api.openTarget({ token: first.token, senderId: 1 }).filePath, target);

  const second = api.createSaveGrant({ fileName: 'a.txt', totalBytes: 2, senderId: 1, filePath: target });
  assert.throws(() => api.openTarget({ token: first.token, senderId: 1 }), /not_found/,
    'the stale token must not open the replaced file');
  api.writeChunk({ token: second.token, senderId: 1, offset: 0, dataBase64: 'Q0Q=' });
  api.sealGrant({ token: second.token, senderId: 1 });
  assert.equal(fs.readFileSync(target, 'utf8'), 'CD');
  assert.equal(api.openTarget({ token: second.token, senderId: 1 }).filePath, target);
});

test('a refused same-path save leaves the active download untouched', () => {
  // F1: the guard must not disturb the download it protects.
  const api = io.createFileIo();
  const target = tempPath('untouched.bin');
  const grant = api.createSaveGrant({ fileName: 'x.bin', totalBytes: 6, senderId: 1, filePath: target });
  api.writeChunk({ token: grant.token, senderId: 1, offset: 0, dataBase64: 'QUJD' });
  assert.throws(() => api.createSaveGrant({
    fileName: 'x.bin', totalBytes: 6, senderId: 1, filePath: target,
  }), /target_in_use/);
  // The original grant still works on its own offset sequence.
  assert.deepEqual(api.writeChunk({ token: grant.token, senderId: 1, offset: 3, dataBase64: 'REVG' }),
    { written: 6, total: 6 });
  api.sealGrant({ token: grant.token, senderId: 1 });
  assert.equal(fs.readFileSync(target, 'utf8'), 'ABCDEF');
});

test('XML is not auto-opened because it can carry active HTML', () => {
  // F4/P2: an XHTML-namespace <script> inside .xml runs when the system
  // association is a browser. Same rule that removed .svg in round 3.
  const api = io.createFileIo({ maxGrants: 8 });
  for (const name of ['active-document.xml', 'active.XML', 'xhtml.xml']) {
    const filePath = tempPath('xml-' + name.replace(/[^a-z0-9.]/gi, '_'));
    const grant = api.createSaveGrant({ fileName: name, totalBytes: 4, senderId: 1, filePath });
    api.writeChunk({ token: grant.token, senderId: 1, offset: 0, dataBase64: 'PGgvPg==' });
    api.sealGrant({ token: grant.token, senderId: 1 });
    assert.throws(() => api.openTarget({ token: grant.token, senderId: 1 }), /blocked_type/, name);
  }
  // Plain text stays openable.
  const textPath = tempPath('notes.txt');
  const text = api.createSaveGrant({ fileName: 'notes.txt', totalBytes: 2, senderId: 1, filePath: textPath });
  api.writeChunk({ token: text.token, senderId: 1, offset: 0, dataBase64: 'aGk=' });
  api.sealGrant({ token: text.token, senderId: 1 });
  assert.equal(api.openTarget({ token: text.token, senderId: 1 }).filePath, textPath);
});

test('the reported file name is the one the user chose in the dialog', () => {
  // F5/P3: the peer suggested "peer-name.txt", the user typed "chosen-name.txt".
  // Reporting the suggestion while the disk holds the other name is a lie.
  const api = io.createFileIo();
  const chosen = tempPath('chosen-name.txt');
  const grant = api.createSaveGrant({
    fileName: 'peer-name.txt', totalBytes: 2, senderId: 1, filePath: chosen,
  });
  assert.equal(grant.fileName, path.basename(chosen));
  api.writeChunk({ token: grant.token, senderId: 1, offset: 0, dataBase64: 'aGk=' });
  assert.equal(api.sealGrant({ token: grant.token, senderId: 1 }).fileName, path.basename(chosen));
  assert.equal(api.openTarget({ token: grant.token, senderId: 1 }).fileName, path.basename(chosen));
});

test('a download above the image preview limit still saves the file', async () => {
  // F2/P2: images over AUTO_IMAGE_PREVIEW_LIMIT_BYTES render the plain bubble.
  // Before the fix their Download button showed Done with nativeCalls 0 - the
  // bytes were fetched and previewed but never written to disk. This drives the
  // real runFileDownload with an 11 MiB image blob.
  const created = [];
  const toasts = [];
  let nativeCalls = 0;
  let downloadCalls = 0;
  let mimeType = 'image/png';
  let denied = false;
  const objectUrls = [], revokedUrls = [];
  const makeNode = () => {
    const node = {
      className: '', innerHTML: '', children: [], listeners: {}, attributes: {},
      classList: {
        _set: new Set(),
        add(c) { this._set.add(c); },
        remove(c) { this._set.delete(c); },
        contains(c) { return this._set.has(c); },
      },
      appendChild(child) { this.children.push(child); return child; },
      removeChild(child) { const i = this.children.indexOf(child); if (i >= 0) this.children.splice(i, 1); return child; },
      querySelector(selector) {
        const className = selector.startsWith('.') ? selector.slice(1) : null;
        if (!className) return null;
        const stack = [...this.children];
        while (stack.length) {
          const current = stack.shift();
          if ((current.className || '').split(/\s+/).includes(className)) return current;
          stack.push(...(current.children || []));
        }
        return null;
      },
      setAttribute(name, value) { this.attributes[name] = String(value); },
      getAttribute(name) { return this.attributes[name] === undefined ? null : this.attributes[name]; },
      addEventListener(name, fn) { this.listeners[name] = fn; },
    };
    return node;
  };
  const context = vm.createContext({
    console, Promise, Object, String, Number, Math, JSON, Error, Array, Boolean,
    setTimeout, clearTimeout, URL: {
      createObjectURL() { const url = 'blob:probe-' + objectUrls.length; objectUrls.push(url); return url; },
      revokeObjectURL(url) { revokedUrls.push(url); },
    },
    Blob, Uint8Array,
    document: {
      createElement: (tag) => {
        const node = makeNode();
        node.tagName = String(tag).toUpperCase();
        created.push(node);
        return node;
      },
    },
    lucide: { createIcons() {} },
    window: {
      showToast: (message) => toasts.push(message),
      iChatFileTransfer: {
        nativeSaveAvailable: () => true,
        saveBlobToDisk: async () => { nativeCalls += 1; return { status: 'saved', token: 'tok', fileName: 'large.png' }; },
        fetchAndDecryptFile: async () => {
          downloadCalls += 1;
          if (denied) throw Object.assign(new Error('forbidden'), { status: 403, code: 'download_chunk_http_403' });
          return {
            blob: new Blob([new Uint8Array(11 * 1024 * 1024)], { type: mimeType }),
            metadata: { original_name: 'large.png' },
          };
        },
      },
    },
  });
  context.window.window = context.window;
  const names = ['saveOrDownloadBlob', 'offerOpenSavedFile', 'applySaveResultToDownloadButton', 'runFileDownload'];
  vm.runInContext(names.map((name) => extractFunction(chatSource, name)).join('\n'), context,
    { filename: 'chat.js:runFileDownload' });
  vm.runInContext('this.__run = runFileDownload;', context);

  const container = makeNode();
  const preview = makeNode();
  preview.className = 'file-bubble-preview hidden';
  container.appendChild(preview);
  const button = makeNode();
  button.className = 'file-download-btn';
  button.setAttribute('data-file-id', '42');

  const save = await context.__run(button, container, { type: 'single' }, 42);
  assert.equal(downloadCalls, 1, 'the click fetches the file once');
  assert.equal(nativeCalls, 1, 'an 11 MiB image must reach the native save path');
  sameShape(save, { status: 'saved', token: 'tok', fileName: 'large.png' });
  assert.match(button.innerHTML, /Done/, 'and only then reports Done');
  assert.equal(button.classList.contains('downloaded'), true);
  // The preview is still shown for images - presentation did not regress.
  assert.equal(preview.classList.contains('hidden'), false);
  assert.equal(created.filter((node) => node.tagName === 'IMG').length, 1,
    'exactly one <img> is appended for the preview');
  created.find(node => node.tagName === 'IMG').listeners.load();
  assert.deepEqual(revokedUrls, objectUrls);
  mimeType = 'application/pdf';
  await context.__run(button, container, { type: 'single' }, 42);
  assert.equal(nativeCalls, 2);
  assert.equal(objectUrls.length, 1, 'an Android-like native save needs no object URL for a plain file');
  denied = true;
  await context.__run(button, container, { type: 'single' }, 42);
  assert.equal(nativeCalls, 2);
  assert.equal(button.textContent, '附件不可用');
  assert.match(toasts.at(-1), /无权下载/);
});

test('every changed asset carries a fresh cache-busting version', () => {
  // F3/P2: nginx serves /static/ with expires 7d and there are no hashed
  // asset names, so an unchanged ?v= keeps old clients on old JS for a week.
  const template = fs.readFileSync(
    path.resolve(desktopRoot, '../templates/pages/chat.html'), 'utf8');
  const expected = [
    ['js/file-transfer.js', /js\/file-transfer\.js' %\}\?v=([^"<]+)/],
    ['js/chat.js', /js\/chat\.js' %\}\?v=([^"<]+)/],
    ['css/chat.css', /css\/chat\.css' %\}\?v=([^"<]+)/],
  ];
  for (const [asset, pattern] of expected) {
    const match = template.match(pattern);
    assert.ok(match, asset + ' must be referenced with a version parameter');
    assert.match(match[1], /^2026\d{4}-t19/, asset + ' version must be bumped for T19: ' + match[1]);
    // Any later change to these assets must bump the tag again; the date prefix
    // alone is not enough (review F-4: chat.js changed 312 lines after the
    // previous tag and this test still passed).
  }
  // chat.css is the same asset in two templates; the avatar editor does not
  // load chat.js and is left alone on purpose.
  const cssVersions = template.match(/css\/chat\.css' %\}\?v=([^"<]+)/);
  assert.equal(cssVersions[1], template.match(/js\/chat\.js' %\}\?v=([^"<]+)/)[1],
    'the modified JS and CSS share one T19 version tag');
});

test('an abandoned download stops holding its path after the idle timeout', () => {
  // Round 6 review (P3): a renderer that dies without calling release used to
  // keep the path locked for the whole 30-minute TTL. Silence is now treated
  // as death after a much shorter idle window.
  let clock = 10_000;
  const api = io.createFileIo({
    now: () => clock,
    grantTtlMs: 30 * 60 * 1000,
    staleActiveGrantMs: 60 * 1000,
  });
  const target = tempPath('abandoned.bin');
  const abandoned = api.createSaveGrant({
    fileName: 'abandoned.bin', totalBytes: 10, senderId: 1, filePath: target,
  });
  api.writeChunk({ token: abandoned.token, senderId: 1, offset: 0, dataBase64: 'QUJD' });

  // Still within the idle window: the path stays locked.
  clock += 30 * 1000;
  assert.throws(() => api.createSaveGrant({
    fileName: 'other.bin', totalBytes: 10, senderId: 1, filePath: target,
  }), /target_in_use/);

  // Silence beyond the idle window: the dead grant is reclaimed.
  clock += 31 * 1000;
  const retake = api.createSaveGrant({
    fileName: 'abandoned.bin', totalBytes: 3, senderId: 1, filePath: target,
  });
  assert.equal(typeof retake.token, 'string', 'the path must be reusable again');
  assert.throws(() => api.writeChunk({ token: abandoned.token, senderId: 1, offset: 3, dataBase64: 'REVG' }),
    /not_found/, 'the abandoned token must be gone');
});

test('a download that keeps streaming is never reclaimed as stale', () => {
  // The idle timeout must not punish a slow but live transfer.
  let clock = 5_000;
  const api = io.createFileIo({ now: () => clock, staleActiveGrantMs: 60 * 1000 });
  const target = tempPath('slow.bin');
  const grant = api.createSaveGrant({ fileName: 'slow.bin', totalBytes: 9, senderId: 1, filePath: target });
  for (const offset of [0, 3, 6]) {
    clock += 50 * 1000; // just under the idle window, every time
    // prune() runs lazily; force it the way a real request would, otherwise
    // "never refresh lastActivityAt" would go unnoticed (round 6 mutation).
    api.prune();
    api.writeChunk({ token: grant.token, senderId: 1, offset, dataBase64: 'QUJD' });
  }
  assert.deepEqual(api.sealGrant({ token: grant.token, senderId: 1 }),
    { fileName: path.basename(target), bytes: 9 });
  assert.equal(fs.readFileSync(target, 'utf8'), 'ABCABCABC');
});

// ── QA-03 (review MINOR-1): the real button entry point ─────────────────────
//
// The 11 MiB case above extracts four helpers and calls runFileDownload
// directly, so it stayed green when renderFileMessageBubble's
// `return runFileDownload(this, div, conv, fileId);` was replaced with
// `return null;` -- the bubble's click binding is the actual product
// behaviour, and nothing pinned it.
//
// This case starts where a user starts: render the bubble through the real
// renderFileMessageBubble, take the Download button it rendered, and fire the
// click listener *that render bound*. It then follows the bytes all the way to
// disk through the real file-transfer.js and the real desktop/file-io.js.

/** Minimal DOM node good enough for the bubble render and the button states. */
function bubbleNode(tagName = 'div') {
  const classes = new Set();
  const node = {
    tagName: String(tagName).toUpperCase(),
    className: '',
    innerHTML: '',
    type: '',
    disabled: false,
    children: [],
    attributes: {},
    listeners: {},
    parentNode: null,
    classList: {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      contains: (name) => classes.has(name),
    },
    setAttribute(name, value) { this.attributes[name] = String(value); },
    getAttribute(name) { return this.attributes[name] === undefined ? null : this.attributes[name]; },
    addEventListener(name, fn) { this.listeners[name] = fn; },
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    removeChild(child) {
      const index = this.children.indexOf(child);
      if (index >= 0) this.children.splice(index, 1);
      return child;
    },
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    },
    querySelector() { return null; },
  };
  return node;
}

test('the rendered file bubble download button really saves a large image', async () => {
  // The whole point: no helper is called from the test except through the
  // click listener renderFileMessageBubble attached itself.
  const target = tempPath('chosen-from-bubble.png');
  const bytes = Buffer.alloc(11 * 1024 * 1024, 0x5a); // > AUTO_IMAGE_PREVIEW_LIMIT_BYTES
  const api = io.createFileIo();
  const calls = { fetch: 0, pick: 0, seal: 0, offsets: [], writes: 0 };
  let fetchConversationType = null;
  let fetchFileId = null;

  const envelope = (operation) => {
    try {
      return { ok: true, value: operation() };
    } catch (error) {
      return { ok: false, code: error.code || error.message };
    }
  };

  // The desktop bridge, with desktop/file-io.js behind it -- the same policy
  // the shipped main process enforces.
  const files = {
    pickSaveTarget: (payload) => envelope(() => {
      calls.pick += 1;
      return { canceled: false, ...api.createSaveGrant({ ...payload, senderId: 1, filePath: target }) };
    }),
    writeChunk: (payload) => envelope(() => {
      calls.writes += 1;
      calls.offsets.push(payload.offset);
      return api.writeChunk({ ...payload, senderId: 1 });
    }),
    seal: (payload) => envelope(() => {
      calls.seal += 1;
      return api.sealGrant({ ...payload, senderId: 1 });
    }),
    release: (payload) => envelope(() => api.releaseGrant({ ...payload, senderId: 1 })),
    openDownloaded: (payload) => envelope(() => api.openTarget({ ...payload, senderId: 1 })),
  };

  const toasts = [];
  const documentBody = bubbleNode('body');
  const context = vm.createContext({
    console, Blob, Uint8Array, Promise, Object, String, Number, Math, JSON, Error,
    Array, Boolean, parseInt, isNaN,
    btoa: (value) => Buffer.from(value, 'binary').toString('base64'),
    atob: (value) => Buffer.from(value, 'base64').toString('binary'),
    URL: { createObjectURL: () => 'blob:qa03-bubble' },
    setTimeout: () => 0,
    clearTimeout() {},
    lucide: { createIcons() {} },
    // The bubble creates the preview <img> and, on the browser fallback, an
    // <a download>. Both are real element lookups; everything else about the
    // download path is the shipped code.
    document: {
      body: documentBody,
      createElement: (tagName) => bubbleNode(tagName),
    },
    isSelectingMessages: false,
    selectedMessageIds: [],
    AUTO_IMAGE_PREVIEW_LIMIT_BYTES: 10 * 1024 * 1024,
    escapeHtml: (value) => String(value == null ? '' : value)
      .replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch])),
    renderStatusIconHtml: () => '',
    getMessageSenderName: () => 'Peer',
    getSenderAvatarInfo: () => ({ avatarUrl: '', colorClass: '', initials: 'P', safeStyle: '' }),
    // renderInlineReplyQuote is deliberately absent: the real function guards
    // it with `typeof ... === 'function'`, so this exercises that branch the
    // way a page without the module would.
    window: {
      showToast: (message) => toasts.push(message),
      iChatDesktop: { files },
      iChatFileTransfer: {},
    },
  });
  context.window.window = context.window;

  // Real renderer streaming code, then the real bubble renderer and the real
  // helpers it calls. Nothing is re-implemented here.
  vm.runInContext(fileTransferSource, context, { filename: 'file-transfer.js' });
  context.window.iChatFileTransfer.fetchAndDecryptFile = async (fileId, conversationType) => {
    calls.fetch += 1;
    fetchFileId = fileId;
    fetchConversationType = conversationType;
    return {
      blob: new Blob([bytes], { type: 'image/png' }),
      metadata: { original_name: 'peer-suggested.png' },
    };
  };
  const rendererNames = [
    'renderFileMessageBubble', 'runFileDownload', 'saveOrDownloadBlob',
    'offerOpenSavedFile', 'applySaveResultToDownloadButton', 'formatFileSize',
  ];
  vm.runInContext(
    rendererNames.map((name) => extractFunction(chatSource, name)).join('\n'),
    context, { filename: 'chat.js:file-bubble' },
  );

  // ── render the bubble the way the message list does ──
  const row = bubbleNode('div');
  const button = bubbleNode('button');
  const preview = bubbleNode('div');
  preview.className = 'file-bubble-preview hidden';
  // The bubble's own querySelector resolves the two elements it looks for.
  row.querySelector = (selector) => {
    if (selector === '.file-download-btn') return button;
    if (selector === '.file-bubble-preview') return preview;
    if (selector === '[data-lucide]') return null; // skip the icon refresh
    return null;
  };

  context.renderFileMessageBubble(row, {
    id: 77,
    isSelf: true,
    message_type: 'image', // image *over* the preview limit -> plain bubble
    file_id: 42,
    file: { total_size_bytes: bytes.length },
    time: '12:00',
  }, { type: 'single' }, {});

  assert.ok(row.innerHTML.includes('file-download-btn'),
    'an 11 MiB image must render the plain bubble with a Download button');
  assert.ok(row.innerHTML.includes('Download'),
    'the button must start in its Download state');
  assert.equal(typeof button.listeners.click, 'function',
    'renderFileMessageBubble must bind the download click on the rendered button');

  // ── click it, exactly as a user would ──
  const clickResult = button.listeners.click.call(button, {
    preventDefault() {},
    stopPropagation() {},
  });
  assert.ok(clickResult && typeof clickResult.then === 'function',
    'the bound click must return the download promise (a `return null` binding would not)');
  const saved = await clickResult;

  // fetch -> pick -> seal, each at least once, through the real helpers.
  assert.equal(calls.fetch, 1, 'the click must fetch the file exactly once');
  assert.equal(calls.pick, 1, 'and ask the shell where to save it exactly once');
  assert.equal(calls.seal, 1, 'and seal the completed download exactly once');
  assert.equal(fetchFileId, 42, "the button's data-file-id drives the fetch");
  assert.equal(fetchConversationType, 'single', 'the conversation type is passed through');
  sameShape(saved, {
    status: 'saved',
    token: saved && saved.token,
    fileName: path.basename(target),
  });

  // The bytes on disk are the decrypted blob, all of them, in order.
  assert.ok(fs.existsSync(target), 'the click must have written the file');
  const onDisk = fs.readFileSync(target);
  assert.equal(onDisk.length, bytes.length, 'every byte must land on disk');
  assert.ok(onDisk.equals(bytes), 'and the contents must be unchanged');
  assert.equal(crypto.createHash('sha256').update(onDisk).digest('hex'),
    crypto.createHash('sha256').update(bytes).digest('hex'),
    'the sha256 of the saved file must match the source blob');
  // 11 MiB at the renderer's 2 MiB chunk size, in ascending offsets.
  assert.deepEqual(calls.offsets,
    [0, 2 * 1024 * 1024, 4 * 1024 * 1024, 6 * 1024 * 1024, 8 * 1024 * 1024, 10 * 1024 * 1024],
    'the renderer must stream in ascending 2 MiB chunks');

  // Success is reported on the very button that was clicked.
  assert.match(button.innerHTML, /Done/, 'a saved download reports Done');
  assert.equal(button.classList.contains('downloaded'), true);
  assert.equal(button.classList.contains('downloading'), false);
  // The user-chosen name wins over the peer's suggestion.
  assert.ok(toasts.some((message) => message.includes(path.basename(target))),
    'the saved-to toast must name the file the user chose');
  // The preview is presentation only; it must still have been filled.
  assert.equal(preview.classList.contains('hidden'), false);
  assert.ok(preview.children.length >= 1, 'an image blob still renders its preview');
});
