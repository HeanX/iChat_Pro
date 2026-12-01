/**
 * P4 T24 Android shell bootstrap & offline recovery.
 *
 * Reads the build-time injected `window.ICHAT_MOBILE_ENV` through the reviewed
 * contract in `mobile-config.js`. When configured, navigates directly to
 * `<origin>/login/` (which redirects authenticated sessions to `/`).
 * When MainActivity intercepts a main-frame transport/gateway/TLS failure, it
 * returns here with `?offline=1&reason=...` so the user gets an explicit retry
 * action and automatic reconnection when network connectivity transitions back
 * online.
 */
(function () {
  'use strict';

  var PROTOCOL_VERSION = '1.0';
  var MAX_REASON_LEN = 240;

  function $(id) {
    return document.getElementById(id);
  }

  function setState(text, state) {
    var badge = $('shell-state');
    if (!badge) return;
    badge.textContent = text;
    badge.setAttribute('data-state', state);
  }

  function parseQuery(search) {
    var params = { offline: false, reason: '', code: '' };
    if (!search || typeof URLSearchParams === 'undefined') return params;
    try {
      var sp = new URLSearchParams(search);
      params.offline = sp.get('offline') === '1';
      var reason = (sp.get('reason') || '').trim();
      if (reason.length > MAX_REASON_LEN) {
        reason = reason.slice(0, MAX_REASON_LEN);
      }
      params.reason = reason;
      params.code = (sp.get('code') || '').trim().slice(0, 32);
    } catch (e) {
      // Ignore malformed query strings.
    }
    return params;
  }

  function formatOfflineReason(query) {
    if (query.reason) {
      return query.code ? query.reason + '（' + query.code + '）' : query.reason;
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return '当前设备未连接到网络，请检查 Wi-Fi 或移动数据后重试。';
    }
    return '连接服务器超时或暂时不可达，请稍后重试。';
  }

  function navigateToApp(loginUrl) {
    if (!loginUrl) return;
    setState('连接中', 'connecting');
    var retryBtn = $('btn-retry');
    if (retryBtn) {
      retryBtn.disabled = true;
      retryBtn.textContent = '正在连接…';
    }
    var openBtn = $('btn-open');
    if (openBtn) {
      openBtn.disabled = true;
      openBtn.textContent = '正在进入…';
    }
    window.location.replace(loginUrl);
  }

  function watchNetworkRecovery(loginUrl, allowAutoReconnect) {
    var statusEl = $('offline-network');
    var retrying = false;
    var openedAt = Date.now();
    var lastConnected = typeof navigator === 'undefined' ? true : navigator.onLine !== false;

    function updateLabel(connected) {
      if (!statusEl) return;
      statusEl.textContent = connected ? '已联网（等待服务器响应）' : '无网络连接';
    }

    function handleConnectivityChange(connected) {
      var wasOffline = lastConnected === false;
      lastConnected = connected;
      updateLabel(connected);
      // Only auto-retry on a genuine offline -> online transition, never on
      // repeated capability updates (e.g., RSSI changes) or TLS failures.
      if (!allowAutoReconnect || !connected || !wasOffline || retrying) return;
      var elapsed = Date.now() - openedAt;
      var delay = elapsed >= 2500 ? 600 : 2500 - elapsed;
      retrying = true;
      window.setTimeout(function () {
        navigateToApp(loginUrl);
      }, delay);
    }

    updateLabel(lastConnected);

    window.addEventListener('online', function () {
      handleConnectivityChange(true);
    });
    window.addEventListener('offline', function () {
      handleConnectivityChange(false);
    });

    var cap = window.Capacitor;
    var networkPlugin = cap && cap.Plugins && cap.Plugins.Network;
    if (networkPlugin) {
      if (typeof networkPlugin.getStatus === 'function') {
        networkPlugin.getStatus().then(function (status) {
          if (status && typeof status.connected === 'boolean') {
            lastConnected = status.connected;
            updateLabel(status.connected);
          }
        }).catch(function () {});
      }
      if (typeof networkPlugin.addListener === 'function') {
        networkPlugin.addListener('networkStatusChange', function (status) {
          if (status && typeof status.connected === 'boolean') {
            handleConnectivityChange(status.connected);
          }
        });
      }
    }
  }

  function render() {
    var env = window.ICHAT_MOBILE_ENV || {};
    var api = window.iChatMobileConfig;
    if (!api) {
      setState('配置模块缺失', 'error');
      return;
    }

    var resolved = api.resolveMobileConfig(env);

    if (resolved.mode !== 'configured') {
      setState('未配置', 'unconfigured');
      $('shell-unconfigured').hidden = false;
      $('shell-message').textContent = resolved.message || '';
      if (resolved.insecure) {
        document.body.setAttribute('data-insecure', 'true');
      }
      return;
    }

    var loginUrl = typeof api.buildLoginUrl === 'function'
      ? api.buildLoginUrl(resolved.origin)
      : resolved.origin + '/login/';
    var query = parseQuery(window.location ? window.location.search : '');

    if (query.offline) {
      setState('连接失败', 'offline');
      $('shell-offline').hidden = false;
      $('offline-origin').textContent = resolved.origin;
      $('offline-reason').textContent = formatOfflineReason(query);
      var retryBtn = $('btn-retry');
      if (retryBtn) {
        retryBtn.addEventListener('click', function () {
          navigateToApp(loginUrl);
        });
      }
      watchNetworkRecovery(loginUrl, query.code !== 'TLS');
      return;
    }

    setState('连接中', 'connecting');
    $('shell-ready').hidden = false;
    $('fact-origin').textContent = resolved.origin;
    $('fact-ws').textContent = resolved.wsUrl;
    $('fact-protocol').textContent = PROTOCOL_VERSION;

    var openBtn = $('btn-open');
    if (openBtn) {
      openBtn.addEventListener('click', function () {
        navigateToApp(loginUrl);
      });
    }

    // Keep desktop file:// previews inspectable without auto-jumping away.
    var isFilePreview = window.location && window.location.protocol === 'file:';
    if (!isFilePreview) {
      window.setTimeout(function () {
        navigateToApp(loginUrl);
      }, 120);
    } else {
      setState('就绪', 'ready');
      var readyTitle = $('ready-title');
      if (readyTitle) readyTitle.textContent = '已解析服务地址';
    }
  }

  document.addEventListener('DOMContentLoaded', render);
})();
