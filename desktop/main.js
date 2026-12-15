/**
 * iChat Pro desktop shell (P4 T14/T15).
 *
 * Two modes:
 * - CLOUD (production): ICHAT_SERVER_URL holds the full HTTPS origin of the
 *   public service (e.g. https://sub.example.com:8443). Django is NEVER
 *   spawned; an offline page with automatic recovery is shown when the
 *   service is unreachable.
 * - DEV (developer machines only): no ICHAT_SERVER_URL - a local Django
 *   runserver is spawned on ICHAT_HOST/ICHAT_PORT (default 127.0.0.1:8000).
 *   This branch is intentionally the only one that spawns Python.
 */
const { app, BrowserWindow, dialog, ipcMain, safeStorage, shell, Menu, Tray, Notification } = require('electron');
const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');
const { spawn } = require('child_process');

const { normalizeOrigin, resolveAppConfig } = require('./app-config');
const { configureBranding, getBrandIconPath } = require('./app-branding');
const { createFileIo, FileIoError } = require('./file-io');

// T21 review: the installer carries a DEFAULT cloud address - no env var
// needed for the normal user. ICHAT_SERVER_URL still overrides.
let DEFAULT_SERVER_URL = '';
try { DEFAULT_SERVER_URL = require('./defaults.json').serverUrl || ''; } catch (e) {}

// T21 review: an explicit dev request takes precedence over the baked-in
// default URL - --dev/ICHAT_DEV=1 must keep working without it.
const wantsDev = process.argv.includes('--dev') || process.env.ICHAT_DEV === '1';
const APP_CONFIG = resolveAppConfig(
  !wantsDev && DEFAULT_SERVER_URL
    ? { ...process.env, ICHAT_SERVER_URL: process.env.ICHAT_SERVER_URL || DEFAULT_SERVER_URL }
    : process.env,
  process.argv,
);
const CLOUD_MODE = APP_CONFIG.mode === 'cloud';
const DEV_MODE = APP_CONFIG.mode === 'dev';
const APP_ORIGIN = APP_CONFIG.origin || '';
const APP_URL = APP_ORIGIN + '/login/';
const PROJECT_ROOT = path.resolve(__dirname, '..');

let djangoProcess = null;
let mainWindow = null;
let offlinePollTimer = null;
let tray = null;
let isQuitting = false;

// T21: safeStorage bridge - encrypt/decrypt short secrets (key material)
// with OS-level protection (DPAPI on Windows). Only the app's own frames
// may invoke; payloads are size-capped.
function senderIsTrusted(event) {
  const frameUrl = (event.senderFrame && event.senderFrame.url) || '';
  return isAppOrigin(frameUrl) || frameUrl.startsWith('file://');
}

function registerSecureStorageIpc() {
  ipcMain.handle('ichat:secure-storage:is-available', (event) => {
    if (!senderIsTrusted(event)) throw new Error('untrusted sender');
    return safeStorage.isEncryptionAvailable();
  });
  ipcMain.handle('ichat:secure-storage:encrypt', (event, plainText) => {
    if (!senderIsTrusted(event)) throw new Error('untrusted sender');
    if (typeof plainText !== 'string' || Buffer.byteLength(plainText, 'utf8') > 2097152) {
      throw new Error('invalid payload');
    }
    if (!safeStorage.isEncryptionAvailable()) throw new Error('safeStorage unavailable');
    return 'enc:' + safeStorage.encryptString(plainText).toString('base64');
  });
  ipcMain.handle('ichat:secure-storage:decrypt', (event, cipherB64) => {
    if (!senderIsTrusted(event)) throw new Error('untrusted sender');
    if (typeof cipherB64 !== 'string' || !cipherB64.startsWith('enc:') || cipherB64.length > 2900000) {
      throw new Error('invalid payload');
    }
    if (!safeStorage.isEncryptionAvailable()) throw new Error('safeStorage unavailable');
    const payload = cipherB64.slice(4);
    const decoded = Buffer.from(payload, 'base64');
    // Buffer.from('base64') silently ignores non-base64 characters, so a
    // packaged run turned 'enc:!!!!' into a zero-length buffer and decrypt
    // returned '' instead of failing. Reject empty decodes and require a
    // canonical encoding (re-encoding must reproduce the payload exactly).
    if (decoded.length === 0 || decoded.toString('base64') !== payload) {
      throw new Error('invalid payload');
    }
    // 1MB plaintext -> ~1.4MB ciphertext; the decoded cap leaves headroom
    // for the DPAPI wrapper so a full-size round-trip cannot be rejected.
    if (decoded.length > 2162688) throw new Error('invalid payload');
    return safeStorage.decryptString(decoded);
  });
}

// T18: system notifications for incoming messages. The renderer decrypts and
// decides whether a notification is due (conversation mute, user settings,
// window focus); this handler re-validates the payload, shows the toast and
// routes clicks back so the same window is restored and navigated.
const NOTIFICATION_TITLE_MAX = 80;
const NOTIFICATION_BODY_MAX = 200;

function sanitizeNotificationPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const conversationId = Number(payload.conversationId);
  if (!Number.isInteger(conversationId) || conversationId <= 0) return null;
  if (payload.conversationType !== 'single' && payload.conversationType !== 'group') return null;
  const title = typeof payload.title === 'string' ? payload.title.trim().slice(0, NOTIFICATION_TITLE_MAX) : '';
  const body = typeof payload.body === 'string' ? payload.body.trim().slice(0, NOTIFICATION_BODY_MAX) : '';
  if (!title || !body) return null;
  return { conversationId, conversationType: payload.conversationType, title, body };
}

function registerNotificationIpc() {
  ipcMain.handle('ichat:notifications:show', (event, payload) => {
    if (!senderIsTrusted(event)) throw new Error('untrusted sender');
    const clean = sanitizeNotificationPayload(payload);
    if (!clean) throw new Error('invalid payload');
    if (isQuitting || !mainWindow || mainWindow.isDestroyed()) return false;
    const notification = new Notification({
      title: clean.title,
      body: clean.body,
      icon: getBrandIconPath(app),
    });
    notification.on('click', () => {
      showMainWindow();
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('ichat:notifications:clicked', {
          conversationId: clean.conversationId,
          conversationType: clean.conversationType,
        });
      }
    });
    notification.show();
    return true;
  });
}

// T19: native file save/open. Deliberately NOT a general filesystem bridge:
// the renderer never supplies a path. A save target exists only after the user
// picked it in the OS dialog; writes are append-only and sequential; opening a
// finished download is addressed by grant token, not by path. The policy lives
// in file-io.js so it is testable without Electron.
let fileIo = null;

function fileSenderId(event) {
  const id = event && event.sender && event.sender.id;
  if (!Number.isSafeInteger(id) || id <= 0) throw new FileIoError('untrusted sender');
  return id;
}

// T19 review round 1 (BLOCKER): `ipcMain.handle` only carries `message` across
// the process boundary - a thrown error arrives at the renderer as
// "Error invoking remote method 'x': Error: write_failed" with `code` gone.
// Verified against Electron 39.8.10. Every expected failure is therefore
// RESOLVED as a typed envelope instead of thrown; only a programmer error or
// an untrusted sender still rejects, and those are not user-facing paths.
function fileEnvelope(operation) {
  try {
    return { ok: true, value: operation() };
  } catch (error) {
    if (error instanceof FileIoError) {
      return { ok: false, code: error.code, detail: error.detail };
    }
    throw error;
  }
}

async function fileEnvelopeAsync(operation) {
  try {
    return { ok: true, value: await operation() };
  } catch (error) {
    if (error instanceof FileIoError) {
      return { ok: false, code: error.code, detail: error.detail };
    }
    throw error;
  }
}

function registerFileIpc() {
  const pending = new Map(); // webContents id -> number of open save dialogs

  ipcMain.handle('ichat:files:pick-save-target', (event, payload) => fileEnvelopeAsync(async () => {
    if (!senderIsTrusted(event)) throw new Error('untrusted sender');
    const senderId = fileSenderId(event);
    // Validate before the dialog: an oversized or nameless request must not
    // put a modal window in front of the user.
    const request = fileIo.validateSaveRequest(payload);
    const openDialogs = pending.get(senderId) || 0;
    if (openDialogs >= 1) throw new FileIoError('dialog_in_progress');
    pending.set(senderId, openDialogs + 1);
    try {
      const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
      const options = {
        title: '保存接收的文件',
        defaultPath: path.join(app.getPath('downloads'), request.fileName),
        buttonLabel: '保存',
        // No filter: a filter with an empty extension would silently append
        // one, and the name the user sees is the name we report back.
      };
      const result = parent
        ? await dialog.showSaveDialog(parent, options)
        : await dialog.showSaveDialog(options);
      if (!result || result.canceled || !result.filePath) {
        return { canceled: true };
      }
      const grant = fileIo.createSaveGrant({
        fileName: request.fileName,
        totalBytes: request.totalBytes,
        senderId,
        filePath: result.filePath,
      });
      return { canceled: false, token: grant.token, fileName: grant.fileName };
    } finally {
      const remaining = (pending.get(senderId) || 1) - 1;
      if (remaining <= 0) pending.delete(senderId);
      else pending.set(senderId, remaining);
    }
  }));

  ipcMain.handle('ichat:files:write-chunk', (event, payload) => fileEnvelope(() => {
    if (!senderIsTrusted(event)) throw new Error('untrusted sender');
    return fileIo.writeChunk({ ...(payload || {}), senderId: fileSenderId(event) });
  }));

  ipcMain.handle('ichat:files:seal', (event, payload) => fileEnvelope(() => {
    if (!senderIsTrusted(event)) throw new Error('untrusted sender');
    return fileIo.sealGrant({ ...(payload || {}), senderId: fileSenderId(event) });
  }));

  // Round 2 review (MAJOR): lets a failed download hand its quota slot back
  // instead of blocking every later save until the TTL expires.
  ipcMain.handle('ichat:files:release', (event, payload) => fileEnvelope(() => {
    if (!senderIsTrusted(event)) throw new Error('untrusted sender');
    return fileIo.releaseGrant({ ...(payload || {}), senderId: fileSenderId(event) });
  }));

  ipcMain.handle('ichat:files:open-downloaded', (event, payload) => fileEnvelopeAsync(async () => {
    if (!senderIsTrusted(event)) throw new Error('untrusted sender');
    const target = fileIo.openTarget({ ...(payload || {}), senderId: fileSenderId(event) });
    // shell.openPath resolves with an error string (empty on success); it does
    // not throw for "no association", so the failure has to be read back.
    const failure = await shell.openPath(target.filePath);
    if (failure) throw new FileIoError('open_failed', failure);
    return { opened: true, fileName: target.fileName };
  }));
}

function localPythonCandidates() {
  const candidates = [];
  if (process.env.ICHAT_PYTHON) candidates.push(process.env.ICHAT_PYTHON);
  if (process.platform === 'win32') {
    candidates.push(path.join(PROJECT_ROOT, '.venv', 'Scripts', 'python.exe'));
    candidates.push('python');
  } else {
    candidates.push(path.join(PROJECT_ROOT, '.venv', 'bin', 'python'));
    candidates.push('python3');
    candidates.push('python');
  }
  return candidates;
}

function resolvePythonExecutable() {
  for (const candidate of localPythonCandidates()) {
    if (path.isAbsolute(candidate) && fs.existsSync(candidate)) return candidate;
    if (!path.isAbsolute(candidate)) return candidate;
  }
  return 'python';
}

function startDjangoServer() {
  if (CLOUD_MODE || !DEV_MODE) return; // T14: Django only in explicit dev mode.
  const pythonExecutable = resolvePythonExecutable();
  djangoProcess = spawn(
    pythonExecutable,
    ['manage.py', 'runserver', APP_ORIGIN.replace('http://', '')],
    {
      cwd: PROJECT_ROOT,
      env: { ...process.env, PYTHONUNBUFFERED: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );
  djangoProcess.stdout.on('data', (data) => console.log(`[Django] ${data.toString().trim()}`));
  djangoProcess.stderr.on('data', (data) => console.error(`[Django] ${data.toString().trim()}`));
  djangoProcess.on('error', (error) => {
    // e.g. Python not installed in dev mode - surface via offline page.
    console.error(`[Django] Failed to start: ${error.message}`);
    djangoProcess = null;
    if (mainWindow) mainWindow.webContents.loadURL(APP_URL).catch(() => {});
  });
  djangoProcess.on('exit', (code) => {
    console.log(`[Django] Server exited with code ${code}`);
    djangoProcess = null;
  });
}

function stopDjangoServer() {
  if (!djangoProcess) return;
  const processToStop = djangoProcess;
  djangoProcess = null;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(processToStop.pid), '/f', '/t'], {
      windowsHide: true,
      stdio: 'ignore',
    });
  } else {
    processToStop.kill('SIGTERM');
  }
}

function waitForDjangoReady(url, attempts = 40, delayMs = 500) {
  return new Promise((resolve, reject) => {
    let remaining = attempts;
    const tryRequest = () => {
      const request = http.get(url, (response) => {
        response.resume();
        if (response.statusCode >= 200 && response.statusCode < 500) return resolve();
        retry();
      });
      request.on('error', retry);
      request.setTimeout(2000, () => {
        request.destroy();
        retry();
      });
    };
    const retry = () => {
      remaining -= 1;
      if (remaining <= 0) {
        reject(new Error(`Django did not become ready at ${url}`));
        return;
      }
      setTimeout(tryRequest, delayMs);
    };
    tryRequest();
  });
}

function probeAppOrigin(timeoutMs = 4000) {
  return new Promise((resolve) => {
    const url = new URL(APP_ORIGIN + '/health/live/');
    const transport = url.protocol === 'https:' ? https : http;
    const request = transport.get(
      url,
      { rejectUnauthorized: false, timeout: timeoutMs },
      (response) => {
        response.resume();
        resolve(response.statusCode >= 200 && response.statusCode < 500);
      },
    );
    request.on('error', () => resolve(false));
    request.on('timeout', () => {
      request.destroy();
      resolve(false);
    });
  });
}

// T14: poll the cloud origin while the offline page is shown; reload the
// app automatically once the service answers again.
function startOfflinePolling() {
  if (isQuitting || offlinePollTimer || !APP_ORIGIN) return;
  offlinePollTimer = setInterval(async () => {
    if (isQuitting) return;
    if (await probeAppOrigin(3000) && !isQuitting) {
      clearInterval(offlinePollTimer);
      offlinePollTimer = null;
      if (mainWindow) mainWindow.loadURL(APP_URL).catch(() => startOfflinePolling());
    }
  }, 5000);
}

let connectivityWatchTimer = null;
let runtimeOffline = false;
// T14 review: runtime request failures do not trigger did-fail-load - a
// periodic watch flips an overlay banner on/off WITHOUT navigating away.
function startConnectivityWatch() {
  if (isQuitting || !CLOUD_MODE || connectivityWatchTimer) return;
  connectivityWatchTimer = setInterval(async () => {
    if (isQuitting || offlinePollTimer || !mainWindow) return;
    const reachable = await probeAppOrigin(3000);
    if (isQuitting) return;
    if (!reachable && !runtimeOffline) {
      runtimeOffline = true;
      injectOfflineBanner();
    } else if (reachable && runtimeOffline) {
      runtimeOffline = false;
      removeOfflineBanner();
    }
  }, 30000);
}

function isAllowedExternalUrl(rawUrl) {
  try {
    return ['https:', 'http:', 'mailto:'].includes(new URL(rawUrl).protocol);
  } catch {
    return false;
  }
}

function isAppOrigin(rawUrl) {
  return normalizeOrigin(rawUrl) === APP_ORIGIN;
}

function showOfflinePage() {
  if (!mainWindow) return;
  mainWindow.loadFile(path.join(__dirname, 'offline.html'), {
    query: { origin: APP_ORIGIN || '', message: APP_CONFIG.message || '' },
  });
  startOfflinePolling();
}

// Runtime connectivity loss must NOT navigate away: the chat page holds the
// M2 outbox in memory, and a reload would drop pending messages (review
// round 2). Instead an overlay banner is injected over the live page; the
// M2 connection module keeps retrying its socket underneath.
function injectOfflineBanner() {
  if (!mainWindow || !CLOUD_MODE) return;
  mainWindow.webContents
    .executeJavaScript(
      `(() => {
        if (document.getElementById('ichat-offline-banner')) return;
        const bar = document.createElement('div');
        bar.id = 'ichat-offline-banner';
        bar.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:2147483647;' +
          'background:#b3261e;color:#fff;padding:8px 16px;font:14px sans-serif;text-align:center;';
        bar.textContent = '与服务的连接已断开，正在自动重试…未发送的消息会保留并稍后自动重发。';
        document.body.appendChild(bar);
      })()`,
    )
    .catch(() => {});
}

function removeOfflineBanner() {
  if (!mainWindow) return;
  mainWindow.webContents
    .executeJavaScript(
      `(() => {
        const bar = document.getElementById('ichat-offline-banner');
        if (bar) bar.remove();
      })()`,
    )
    .catch(() => {});
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    title: 'iChat Pro',
    icon: getBrandIconPath(app),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: path.join(__dirname, 'preload.js'),
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  const guardNavigation = (event, url) => {
    if (!isAppOrigin(url)) {
      event.preventDefault();
      if (isAllowedExternalUrl(url)) shell.openExternal(url);
    }
  };
  mainWindow.webContents.on('will-navigate', guardNavigation);
  // T14 review: server redirects (302) bypass will-navigate - guard them too.
  mainWindow.webContents.on('will-redirect', guardNavigation);

  // T14: network failures while loading the cloud origin show the offline
  // page (with automatic recovery) instead of a dead window.
  mainWindow.webContents.on('did-fail-load', (event, code, desc, url, isMainFrame) => {
    if (isMainFrame && CLOUD_MODE && url.startsWith(APP_ORIGIN)) {
      showOfflinePage();
    }
  });

  mainWindow.loadURL(APP_URL).catch(() => {
    if (CLOUD_MODE) showOfflinePage();
  });
  startConnectivityWatch();

  if (APP_CONFIG.mode === 'dev') mainWindow.webContents.openDevTools();

  // T17: minimize hides to tray (same window restored later - no reload,
  // connection and outbox preserved). Without a tray minimize is normal.
  mainWindow.on('minimize', (event) => {
    if (tray) {
      event.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// T17: tray - icon reuses the T16 ICO (getBrandIconPath). Creation failure
// keeps the window visible (minimize behaves normally, no tray features).
function createTray() {
  if (tray) return true;
  try {
    const iconPath = getBrandIconPath(app);
    if (!iconPath || !fs.existsSync(iconPath)) throw new Error('icon missing');
    tray = new Tray(iconPath);
    tray.setToolTip('iChat Pro');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '打开主窗口', click: () => showMainWindow() },
      { type: 'separator' },
      { label: '退出', click: () => app.quit() },
    ]));
    tray.on('click', () => showMainWindow());
    tray.on('double-click', () => showMainWindow());
    return true;
  } catch (err) {
    console.error('[Tray] creation failed, window stays interactive:', err.message);
    if (tray) tray.destroy();
    tray = null;
    return false;
  }
}

function showMainWindow() {
  if (isQuitting) return;
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  // Same BrowserWindow restored: no reload - connection and outbox survive.
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

app.on('before-quit', () => {
  isQuitting = true;
  if (tray) {
    tray.destroy();
    tray = null;
  }
  if (offlinePollTimer) clearInterval(offlinePollTimer);
  offlinePollTimer = null;
  if (connectivityWatchTimer) clearInterval(connectivityWatchTimer);
  connectivityWatchTimer = null;
  stopDjangoServer();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// Acquire before ready, network probes or spawning Django. Offline and
// unconfigured launches obey the same ownership rule as online launches.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  // T18: the runtime AppUserModelID must equal the NSIS shortcut's
  // (electron-builder build.appId) or Windows shows the toast but never
  // routes its click activation. Must be set before any Notification.
  app.setAppUserModelId('pro.ichat.desktop');

  app.on('second-instance', () => {
    // If startup is still probing, its one window will appear when ready.
    if (mainWindow) showMainWindow();
  });

  app.whenReady().then(async () => {
    configureBranding(app, Menu);
    registerSecureStorageIpc();
    registerNotificationIpc();
    // T19: created here so tests can inject a fake fs/dialog surface and so
    // grants (and their expiry clock) belong to this app run only.
    fileIo = createFileIo();
    registerFileIpc();
    startDjangoServer(); // dev mode only

    let initiallyOffline = APP_CONFIG.mode === 'unconfigured';
    if (DEV_MODE) {
      try {
        await waitForDjangoReady(`${APP_ORIGIN}/login/`);
      } catch (error) {
        initiallyOffline = true;
      }
    } else if (CLOUD_MODE) {
      initiallyOffline = !(await probeAppOrigin());
    }
    if (isQuitting) return;

    createWindow();
    createTray(); // Failure leaves normal taskbar minimize available.
    if (initiallyOffline) showOfflinePage();

    app.on('activate', () => {
      if (!isQuitting && BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
}
