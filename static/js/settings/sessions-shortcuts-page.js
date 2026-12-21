// Extracted from templates/pages/sessions_shortcuts.html (M5 template modularization)
  function getSessionLang() {
    if (window.iChatI18n && typeof window.iChatI18n.getLocale === 'function') {
      return window.iChatI18n.getLocale();
    }
    return window.currentLanguage || localStorage.getItem('ichat_lang') || 'en';
  }

  function sessionCsrfToken() {
    if (typeof getCookie === 'function') return getCookie('csrftoken') || '';
    var match = document.cookie.match(/(?:^|; )csrftoken=([^;]+)/);
    return match ? decodeURIComponent(match[1]) : '';
  }

  function loadSessionSettings() {
    var saved = {};
    try { saved = JSON.parse(localStorage.getItem('ichat_sessions') || '{}'); } catch(e) {}
    return Object.assign({ language: getSessionLang(), show_translate: true }, saved);
  }

  function saveSessionSetting(key, value) {
    var settings = loadSessionSettings();
    settings[key] = value;
    localStorage.setItem('ichat_sessions', JSON.stringify(settings));
    applySessionSettingsUI(settings);
  }

  function applySessionSettingsUI(s) {
    // (language UI now handled in language_settings.html)
  }

  function terminateSessionRequest(sessionId) {
    var headers = {
      'Content-Type': 'application/json',
      'X-CSRFToken': sessionCsrfToken()
    };
    var capHeaders = window.iChatAuthenticatedE2EE && window.iChatAuthenticatedE2EE.capabilityHeaders;
    if (capHeaders && typeof capHeaders === 'object') {
      Object.assign(headers, capHeaders);
    }
    return fetch('/api/sessions/terminate/', {
      method: 'POST',
      headers: headers,
      body: JSON.stringify({ session_id: String(sessionId) })
    })
      .then(function(resp) { return resp.json().then(function(data) { return { ok: resp.ok, data: data }; }); })
      .then(function(result) {
        if (!result.ok) throw new Error(result.data && result.data.error ? result.data.error : 'Failed to terminate session');
        return result.data;
      });
  }

  function terminateSession(sessionId) {
    terminateSessionRequest(sessionId)
      .then(function() {
        window.showToast(currentLanguage === 'zh' ? '会话已终止' : 'Session terminated');
        window.location.reload();
      })
      .catch(function(err) {
        window.showToast(err.message || (currentLanguage === 'zh' ? '终止会话失败' : 'Failed to terminate session'));
      });
  }

  function terminateOtherSessions() {
    var buttons = Array.prototype.slice.call(document.querySelectorAll('#sessions-shortcuts-root button[data-session-id]'));
    var ids = buttons.map(function(button) { return button.dataset.sessionId; }).filter(Boolean);
    if (!ids.length) {
      window.showToast(currentLanguage === 'zh' ? '没有其他会话' : 'No other sessions');
      return;
    }
    Promise.all(ids.map(terminateSessionRequest))
      .then(function() {
        window.showToast(currentLanguage === 'zh' ? '其他会话已终止' : 'Other sessions terminated');
        window.location.reload();
      })
      .catch(function(err) {
        window.showToast(err.message || (currentLanguage === 'zh' ? '终止会话失败' : 'Failed to terminate sessions'));
      });
  }

  (function() { applySessionSettingsUI(loadSessionSettings()); })();
