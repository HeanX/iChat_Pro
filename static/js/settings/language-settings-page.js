// Language settings controller wired directly to window.iChatI18n reactive runtime
(function () {
  'use strict';

  function getI18n() {
    return window.iChatI18n || null;
  }

  function getCurrentLang() {
    const i18n = getI18n();
    if (i18n) return i18n.getLocale();
    return localStorage.getItem('ichat_lang') || 'en';
  }

  function renderRadios(selected) {
    document.querySelectorAll('#language-settings-root .lang-radio-circle').forEach(function (el) {
      el.classList.toggle('is-selected', el.getAttribute('data-radio') === selected);
    });
    const noTransVal = document.getElementById('lang-no-translate-val');
    const i18n = getI18n();
    if (noTransVal && i18n) {
      noTransVal.textContent = i18n.getDisplayName(selected);
    }
  }

  document.querySelectorAll('#language-settings-root .lang-radio-row').forEach(function (row) {
    row.addEventListener('click', function () {
      const lang = row.getAttribute('data-lang');
      if (!lang) return;

      const i18n = getI18n();
      if (i18n) {
        i18n.setLocale(lang);
      } else if (typeof window.toggleLanguage === 'function') {
        window.toggleLanguage(lang);
      }

      renderRadios(lang);

      if (window.showToast) {
        const msg = i18n ? i18n.t('lang_switched_toast', 'Language updated') : 'Language updated';
        window.showToast(msg);
      }
    });
  });

  const translateToggle = document.getElementById('lang-show-translate');
  if (translateToggle) {
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem('ichat_sessions') || '{}'); } catch (_) {}
    translateToggle.checked = saved.show_translate !== false;
    translateToggle.addEventListener('change', function () {
      let current = {};
      try { current = JSON.parse(localStorage.getItem('ichat_sessions') || '{}'); } catch (_) {}
      current.show_translate = translateToggle.checked;
      localStorage.setItem('ichat_sessions', JSON.stringify(current));
    });
  }

  let subscribed = false;
  function bootLanguageSettings() {
    const i18n = getI18n();
    if (!subscribed && i18n && typeof i18n.subscribe === 'function') {
      subscribed = true;
      i18n.subscribe(function (nextLocale) {
        renderRadios(nextLocale);
      });
    }
    renderRadios(getCurrentLang());
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootLanguageSettings, { once: true });
  } else {
    bootLanguageSettings();
  }
})();
