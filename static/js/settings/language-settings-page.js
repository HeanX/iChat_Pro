// Extracted from templates/pages/language_settings.html (M5 template modularization)
(function() {
  // ── Supported languages (all 4 fully supported) ────────────────
  var LANG_LOCALE_MAP = {
    'zh':    { appLang: 'zh', label: '简体中文' },
    'zh-TW': { appLang: 'zh-TW', label: '繁體中文' },
    'en':    { appLang: 'en', label: 'English' },
    'ja':    { appLang: 'ja', label: '日本語' }
  };

  // ── Determine current selection from localStorage ────────────
  function getCurrentLang() {
    // Prefer ichat_lang (set by toggleLanguage) over ichat_sessions
    var langFromToggle = localStorage.getItem('ichat_lang');
    if (langFromToggle && LANG_LOCALE_MAP[langFromToggle]) return langFromToggle;
    var saved = {};
    try { saved = JSON.parse(localStorage.getItem('ichat_sessions') || '{}'); } catch(e) {}
    return saved.uiLang || (typeof currentLanguage !== 'undefined' ? currentLanguage : 'en');
  }

  // ── Render radio buttons ─────────────────────────────────────
  function renderRadios(selected) {
    document.querySelectorAll('#language-settings-root .lang-radio-circle').forEach(function(el) {
      var lang = el.getAttribute('data-radio');
      if (lang === selected) {
        el.classList.add('is-selected');
      } else {
        el.classList.remove('is-selected');
      }
    });
  }

  // ── Handle radio row click ───────────────────────────────────
  document.querySelectorAll('#language-settings-root .lang-radio-row').forEach(function(row) {
    row.addEventListener('click', function() {
      var lang = row.getAttribute('data-lang');
      if (!lang) return;

      // Persist selection to both storage keys
      localStorage.setItem('ichat_lang', lang);
      var saved = {};
      try { saved = JSON.parse(localStorage.getItem('ichat_sessions') || '{}'); } catch(e) {}
      saved.uiLang = lang;
      localStorage.setItem('ichat_sessions', JSON.stringify(saved));

      renderRadios(lang);

      // Apply language via toggleLanguage with specific target
      var meta = LANG_LOCALE_MAP[lang];
      if (meta && typeof toggleLanguage === 'function') {
        toggleLanguage(meta.appLang);
      }

      // Update lang display in settings home row
      var displayEl = document.getElementById('lang-display-val');
      if (displayEl && meta) displayEl.textContent = meta.label;

      var toasts = {
        'zh': '语言已切换为简体中文',
        'zh-TW': '語言已切換為繁體中文',
        'en': 'Language set to English',
        'ja': '言語を日本語に設定しました'
      };
      if (window.showToast) window.showToast(toasts[lang] || 'Language updated');
    });
  });

  // ── Translate toggle ─────────────────────────────────────────
  var translateToggle = document.getElementById('lang-show-translate');
  if (translateToggle) {
    var s = {};
    try { s = JSON.parse(localStorage.getItem('ichat_sessions') || '{}'); } catch(e) {}
    translateToggle.checked = s.show_translate !== false;
    translateToggle.addEventListener('change', function() {
      var settings = {};
      try { settings = JSON.parse(localStorage.getItem('ichat_sessions') || '{}'); } catch(e) {}
      settings.show_translate = translateToggle.checked;
      localStorage.setItem('ichat_sessions', JSON.stringify(settings));
    });
  }

  // ── Initial render ───────────────────────────────────────────
  renderRadios(getCurrentLang());
})();
