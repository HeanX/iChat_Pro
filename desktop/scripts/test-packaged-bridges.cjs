'use strict';
/**
 * P4 T18/T19 packaged-bridge smoke test (real NSIS-extracted app, no mocks
 * except the OS seams noted below).
 *
 * Usage: set ICHAT_TEST_EXE (required, nonblank) to iChat Pro.exe inside
 * the unpacked NSIS build and run `node scripts/test-packaged-bridges.cjs`.
 * playwright-core must be resolvable (or point PLAYWRIGHT_CORE at it).
 *
 * Isolation: the app is launched with ICHAT_SERVER_URL pointing at an
 * ephemeral 127.0.0.1 static server, APPDATA/LOCALAPPDATA inside a disposable
 * temp dir and --user-data-dir under the same dir, so no production profile,
 * Django or real download folder is ever touched.
 *
 * Stubs (main process only, via electronApp.evaluate):
 * - Notification.prototype.show captures the instance (no OS toast) and the
 *   test later emits 'click' on it to drive the roundtrip.
 * - dialog.showSaveDialog cancels once, then returns a controlled temp path.
 * - shell.openPath records the resolved open target and succeeds.
 */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');

const PAGE_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>iChat bridge probe</title></head>
<body><div id="probe">ready</div>
<script>
window.__ichatNotifClick = null;
if (window.iChatDesktop && window.iChatDesktop.notifications) {
  window.iChatDesktop.notifications.onClicked(function (data) {
    window.__ichatNotifClick = {
      conversationId: data.conversationId,
      conversationType: data.conversationType,
    };
  });
}
</script></body></html>`;

const EXPECTED_CHANNELS = [
  'ichat:secure-storage:is-available',
  'ichat:secure-storage:encrypt',
  'ichat:secure-storage:decrypt',
  'ichat:notifications:show',
  'ichat:files:pick-save-target',
  'ichat:files:write-chunk',
  'ichat:files:seal',
  'ichat:files:release',
  'ichat:files:open-downloaded',
];

function resolveExecutable() {
  const fromEnv = process.env.ICHAT_TEST_EXE;
  assert.ok(
    typeof fromEnv === 'string' && fromEnv.trim() !== '',
    'Set ICHAT_TEST_EXE to the NSIS-extracted Electron executable (iChat Pro.exe)',
  );
  const resolved = path.resolve(fromEnv);
  assert.ok(fs.statSync(resolved, { throwIfNoEntry: false })?.isFile(), `ICHAT_TEST_EXE is not a file: ${resolved}`);
  return resolved;
}

function isInside(child, parent) {
  const c = path.resolve(String(child)).toLowerCase();
  const p = path.resolve(String(parent)).toLowerCase();
  return c === p || c.startsWith(p + path.sep);
}

async function main() {
  const executablePath = resolveExecutable();
  console.log(`Using executable: ${executablePath}`);
  const tempRoot = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(tempRoot, 'ichat-bridge-test-'));
  const userData = path.join(dir, 'profile');
  const appData = path.join(dir, 'appdata');
  const localAppData = path.join(dir, 'localappdata');
  const saveDir = path.join(dir, 'saved');
  const saveTarget = path.join(saveDir, 'bridge-check.txt');
  for (const d of [userData, appData, localAppData, saveDir]) fs.mkdirSync(d, { recursive: true });

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(PAGE_HTML);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;

  let electronApp = null;
  try {
    electronApp = await _electron.launch({
      executablePath,
      args: [`--user-data-dir=${userData}`],
      env: {
        ...process.env,
        ICHAT_SERVER_URL: origin,
        APPDATA: appData,
        LOCALAPPDATA: localAppData,
        ICHAT_DEV: '0',
      },
      timeout: 60000,
    });
    const win = await electronApp.firstWindow({ timeout: 30000 });
    await win.waitForFunction(
      () => !!(window.iChatDesktop && window.iChatDesktop.notifications),
      null,
      { timeout: 20000 },
    );

    // Cloud mode pointed at the ephemeral server: the rendered page must be
    // our probe page with the context-isolated bridge exposed by preload.
    assert.ok(win.url().startsWith(origin + '/'), `unexpected page URL: ${win.url()}`);
    const bridgeShape = await win.evaluate(() => ({
      isElectron: window.iChatDesktop.isElectron === true,
      channels: window.iChatDesktop.__channels.slice(),
      isolated: typeof window.require === 'undefined' && typeof window.process === 'undefined',
    }));
    assert.equal(bridgeShape.isElectron, true, 'iChatDesktop bridge missing in rendered page');
    assert.equal(bridgeShape.isolated, true, 'bridge must be context-isolated (no require/process)');
    assert.deepEqual(bridgeShape.channels, EXPECTED_CHANNELS);

    // Profile isolation: userData and sessionData must live in the temp dirs.
    const paths = await electronApp.evaluate(({ app }) => ({
      userData: app.getPath('userData'),
      sessionData: app.getPath('sessionData'),
    }));
    assert.ok(isInside(paths.userData, userData), `userData escaped temp dir: ${paths.userData}`);
    assert.ok(isInside(paths.sessionData, userData), `sessionData escaped temp dir: ${paths.sessionData}`);

    // --- T18 notifications: stub ONLY Notification.prototype.show. ---
    await electronApp.evaluate(({ Notification }) => {
      globalThis.__ichatNotification = null;
      Notification.prototype.show = function captureShow() {
        globalThis.__ichatNotification = this;
        globalThis.__ichatNotificationPayload = {
          title: this.title != null ? this.title : (this.getTitle ? this.getTitle() : null),
          body: this.body != null ? this.body : (this.getBody ? this.getBody() : null),
        };
      };
    });
    const shown = await win.evaluate(() => window.iChatDesktop.notifications.show({
      conversationId: 42,
      conversationType: 'single',
      title: 'New message',
      body: 'bridge probe',
    }));
    assert.equal(shown, true, 'notifications.show must resolve true');
    const captured = await electronApp.evaluate(() => globalThis.__ichatNotificationPayload);
    assert.deepEqual(captured, { title: 'New message', body: 'bridge probe' });

    // Minimize (tray hides the window), then click the captured instance:
    // main restores the SAME window and forwards the payload to the renderer.
    const preState = await electronApp.evaluate(({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows()[0];
      w.minimize();
      return { visible: w.isVisible(), minimized: w.isMinimized() };
    });
    assert.ok(!preState.visible || preState.minimized, 'window should be hidden/minimized before click');
    await electronApp.evaluate(() => globalThis.__ichatNotification.emit('click'));
    await win.waitForFunction(() => window.__ichatNotifClick !== null, null, { timeout: 10000 });
    const clickPayload = await win.evaluate(() => window.__ichatNotifClick);
    assert.deepEqual(clickPayload, { conversationId: 42, conversationType: 'single' });
    const postState = await electronApp.evaluate(({ BrowserWindow }) => {
      const w = BrowserWindow.getAllWindows()[0];
      return { visible: w.isVisible(), minimized: w.isMinimized() };
    });
    assert.equal(postState.visible, true, 'notification click must restore the window');
    assert.equal(postState.minimized, false);

    // --- T19 files: stub dialog.showSaveDialog and shell.openPath. ---
    await electronApp.evaluate(({ dialog, shell }, target) => {
      globalThis.__ichatDialogCalls = 0;
      globalThis.__ichatOpenCalls = [];
      dialog.showSaveDialog = async () => {
        globalThis.__ichatDialogCalls += 1;
        if (globalThis.__ichatDialogCalls === 1) return { canceled: true, filePath: undefined };
        return { canceled: false, filePath: target };
      };
      shell.openPath = async (p) => {
        globalThis.__ichatOpenCalls.push(p);
        return '';
      };
    }, saveTarget);

    const totalBytes = 300000;
    const bytes = crypto.randomBytes(totalBytes);
    const chunks = [bytes.subarray(0, 120000), bytes.subarray(120000, 250000), bytes.subarray(250000)];

    // First dialog run: user cancels -> no grant.
    const pick1 = await win.evaluate(
      (req) => window.iChatDesktop.files.pickSaveTarget(req),
      { fileName: 'bridge-check.txt', totalBytes },
    );
    assert.deepEqual(pick1, { ok: true, value: { canceled: true } });
    assert.ok(!('token' in pick1.value), 'canceled pick must not mint a token');

    // Second dialog run: controlled temp path -> grant bound to this sender.
    const pick2 = await win.evaluate(
      (req) => window.iChatDesktop.files.pickSaveTarget(req),
      { fileName: 'bridge-check.txt', totalBytes },
    );
    assert.equal(pick2.ok, true, JSON.stringify(pick2));
    assert.equal(pick2.value.canceled, false);
    assert.equal(pick2.value.fileName, 'bridge-check.txt');
    const token = pick2.value.token;
    assert.equal(typeof token === 'string' && token.length > 0, true);

    // Real bridge chunk writes: sequential offsets, cumulative totals.
    let offset = 0;
    for (const chunk of chunks) {
      const result = await win.evaluate(
        (payload) => window.iChatDesktop.files.writeChunk(payload),
        { token, offset, dataBase64: chunk.toString('base64') },
      );
      assert.equal(result.ok, true, JSON.stringify(result));
      offset += chunk.length;
      assert.equal(result.value.written, offset);
      assert.equal(result.value.total, totalBytes);
    }

    const sealed = await win.evaluate(
      (t) => window.iChatDesktop.files.seal({ token: t }),
      token,
    );
    assert.equal(sealed.ok, true, JSON.stringify(sealed));
    assert.deepEqual(sealed.value, { fileName: 'bridge-check.txt', bytes: totalBytes });

    // Readback: the bytes the renderer sent are exactly what is on disk.
    const onDisk = fs.readFileSync(saveTarget);
    assert.ok(onDisk.equals(bytes), 'sealed file bytes must match the sent chunks');

    // Open: token-resolved target, not a caller path; shell receives it.
    const opened = await win.evaluate(
      (t) => window.iChatDesktop.files.openDownloaded({ token: t }),
      token,
    );
    assert.equal(opened.ok, true, JSON.stringify(opened));
    assert.deepEqual(opened.value, { opened: true, fileName: 'bridge-check.txt' });
    const openCalls = await electronApp.evaluate(() => globalThis.__ichatOpenCalls);
    assert.deepEqual(
      openCalls.map((p) => path.resolve(String(p)).toLowerCase()),
      [path.resolve(saveTarget).toLowerCase()],
      'shell.openPath must receive the grant target path',
    );

    console.log('Packaged desktop bridges: notifications roundtrip and file save/open passed');
  } finally {
    if (electronApp) {
      // app.quit: closing the window alone would just hide it in the tray.
      try { await electronApp.close(); } catch (_) { try { electronApp.process().kill(); } catch (_) {} }
    }
    server.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
