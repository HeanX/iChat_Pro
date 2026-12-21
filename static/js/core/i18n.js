/**
 * static/js/core/i18n.js
 * Modern reactive i18n runtime for iChat Pro (`window.iChatI18n`).
 *
 * Features:
 * - Single source of truth compiled from `static/locales/{en,zh,zh-TW,ja}.json`
 * - BCP-47 locale detection & normalization (`zh-HK` -> `zh-TW`, `zh-CN` -> `zh`, `ja-JP` -> `ja`)
 * - Deterministic fallback chain (`zh-TW` -> `zh` -> `en`)
 * - Named `{param}` & printf `%s`/`%d` interpolation + `Intl.PluralRules` pluralization
 * - Locale-aware `Intl.NumberFormat`, `Intl.DateTimeFormat`, `Intl.RelativeTimeFormat`
 * - Non-destructive, XSS-safe DOM translation (`data-i18n`, `-placeholder`, `-title`, `-aria`)
 * - Reactive pub/sub (`subscribe` + `ichat:locale-changed` CustomEvent)
 */
(function (global) {
  'use strict';

  const SUPPORTED_LOCALES = ['en', 'zh', 'zh-TW', 'ja'];
  const DEFAULT_LOCALE = 'en';

  const LOCALE_META = {
    en: { bcp47: 'en', nativeName: 'English', dir: 'ltr' },
    zh: { bcp47: 'zh-CN', nativeName: '简体中文', dir: 'ltr' },
    'zh-TW': { bcp47: 'zh-TW', nativeName: '繁體中文', dir: 'ltr' },
    ja: { bcp47: 'ja', nativeName: '日本語', dir: 'ltr' },
  };

  const FALLBACK_CHAIN = {
    en: ['en'],
    zh: ['zh', 'en'],
    'zh-TW': ['zh-TW', 'zh', 'en'],
    ja: ['ja', 'en'],
  };

  const catalogs = Object.create(null);
  for (const loc of SUPPORTED_LOCALES) {
    catalogs[loc] = Object.create(null);
  }

  const subscribers = new Set();
  const pluralRulesCache = Object.create(null);

  function normalizeLocale(raw) {
    if (!raw || typeof raw !== 'string') return DEFAULT_LOCALE;
    const trimmed = raw.trim();
    if (!trimmed) return DEFAULT_LOCALE;
    if (SUPPORTED_LOCALES.includes(trimmed)) return trimmed;

    const lower = trimmed.toLowerCase().replace(/_/g, '-');
    if (lower === 'zh-tw' || lower === 'zh-hk' || lower === 'zh-mo' || lower.startsWith('zh-hant')) {
      return 'zh-TW';
    }
    if (lower === 'zh' || lower.startsWith('zh-')) {
      return 'zh';
    }
    if (lower === 'ja' || lower.startsWith('ja-')) {
      return 'ja';
    }
    if (lower === 'en' || lower.startsWith('en-')) {
      return 'en';
    }
    return DEFAULT_LOCALE;
  }

  function detectInitialLocale() {
    try {
      const stored = global.localStorage && global.localStorage.getItem('ichat_lang');
      if (stored) return normalizeLocale(stored);
      const sessionsRaw = global.localStorage && global.localStorage.getItem('ichat_sessions');
      if (sessionsRaw) {
        const parsed = JSON.parse(sessionsRaw);
        if (parsed && parsed.uiLang) return normalizeLocale(parsed.uiLang);
      }
    } catch (_) {
      // Ignore restricted storage in private WebViews or unit-test sandboxes.
    }

    try {
      const nav = global.navigator;
      if (nav) {
        const candidates = Array.isArray(nav.languages) && nav.languages.length
          ? nav.languages
          : nav.language
            ? [nav.language]
            : [];
        for (const candidate of candidates) {
          const normalized = normalizeLocale(candidate);
          if (SUPPORTED_LOCALES.includes(normalized)) return normalized;
        }
      }
    } catch (_) {}

    return DEFAULT_LOCALE;
  }

  let activeLocale = detectInitialLocale();

  function getLocale() {
    try {
      const stored = global.localStorage && global.localStorage.getItem('ichat_lang');
      if (stored) {
        const normalized = normalizeLocale(stored);
        if (normalized !== activeLocale) activeLocale = normalized;
      }
    } catch (_) {}
    return activeLocale;
  }

  function getBcp47(locale) {
    const loc = normalizeLocale(locale || getLocale());
    return (LOCALE_META[loc] && LOCALE_META[loc].bcp47) || 'en';
  }

  function getDisplayName(locale) {
    const loc = normalizeLocale(locale || getLocale());
    return (LOCALE_META[loc] && LOCALE_META[loc].nativeName) || 'English';
  }

  function register(locale, messages) {
    const loc = normalizeLocale(locale);
    if (!catalogs[loc]) catalogs[loc] = Object.create(null);
    if (messages && typeof messages === 'object') {
      Object.assign(catalogs[loc], messages);
    }
    if (global.translations && typeof global.translations === 'object') {
      global.translations[loc] = catalogs[loc];
    }
  }

  function registerAll(map) {
    if (!map || typeof map !== 'object') return;
    for (const [loc, messages] of Object.entries(map)) {
      register(loc, messages);
    }
  }

  function getPluralCategory(count, locale) {
    if (count === 0) return 'zero';
    try {
      const bcp47 = getBcp47(locale);
      if (!pluralRulesCache[bcp47] && typeof Intl !== 'undefined' && typeof Intl.PluralRules === 'function') {
        pluralRulesCache[bcp47] = new Intl.PluralRules(bcp47);
      }
      if (pluralRulesCache[bcp47]) {
        return pluralRulesCache[bcp47].select(count);
      }
    } catch (_) {}
    return count === 1 ? 'one' : 'other';
  }

  function lookupRaw(key, locale) {
    const chain = FALLBACK_CHAIN[locale] || [locale, DEFAULT_LOCALE];
    for (const loc of chain) {
      const dict = catalogs[loc];
      if (dict && Object.prototype.hasOwnProperty.call(dict, key) && typeof dict[key] === 'string') {
        return dict[key];
      }
    }
    return undefined;
  }

  function interpolate(template, params) {
    if (typeof template !== 'string' || !params) return template;

    if (Array.isArray(params)) {
      let idx = 0;
      return template.replace(/%[sd]/g, () => (idx < params.length ? String(params[idx++]) : ''));
    }

    if (typeof params === 'object') {
      let out = template.replace(/\{(\w+)\}/g, (match, name) => (
        Object.prototype.hasOwnProperty.call(params, name) && params[name] !== undefined && params[name] !== null
          ? String(params[name])
          : match
      ));
      if (Object.prototype.hasOwnProperty.call(params, 'value') && /%[sd]/.test(out)) {
        out = out.replace(/%[sd]/, () => String(params.value));
      }
      return out;
    }

    return template;
  }

  /**
   * Translate a key with optional parameters, pluralization, and fallback.
   * Supports both:
   *   t('key', 'fallback text')               // legacy compatible
   *   t('key', { count: 3, name: 'Alice' })   // modern named/plural interpolation
   *   t('key', { count: 3 }, 'fallback')      // modern + explicit fallback
   *   t('key', ['arg1', 'arg2'], 'fallback')  // positional %s/%d args
   */
  function t(key, paramsOrFallback, explicitFallback) {
    if (!key) return typeof paramsOrFallback === 'string' ? paramsOrFallback : (explicitFallback || '');
    const locale = getLocale();

    let params = null;
    let fallback;
    if (paramsOrFallback && typeof paramsOrFallback === 'object') {
      params = paramsOrFallback;
      fallback = explicitFallback;
    } else {
      fallback = paramsOrFallback;
    }

    let raw;
    if (params && !Array.isArray(params) && typeof params.count === 'number') {
      const cat = getPluralCategory(params.count, locale);
      raw = lookupRaw(`${key}_${cat}`, locale);
      if (raw === undefined && cat === 'zero') {
        raw = lookupRaw(`${key}_other`, locale);
      }
    }
    if (raw === undefined) {
      raw = lookupRaw(key, locale);
    }

    if (raw === undefined) {
      if (fallback !== undefined && fallback !== null) return interpolate(String(fallback), params);
      return undefined;
    }
    return interpolate(raw, params);
  }

  function pick(localeMap) {
    if (!localeMap || typeof localeMap !== 'object') return '';
    const locale = getLocale();
    const chain = FALLBACK_CHAIN[locale] || [locale, DEFAULT_LOCALE];
    for (const loc of chain) {
      if (localeMap[loc] !== undefined && localeMap[loc] !== null && localeMap[loc] !== '') {
        return localeMap[loc];
      }
    }
    return '';
  }

  function formatNumber(value, options) {
    try {
      return new Intl.NumberFormat(getBcp47(), options).format(value);
    } catch (_) {
      return String(value);
    }
  }

  function formatDate(date, options) {
    const d = date instanceof Date ? date : new Date(date);
    if (Number.isNaN(d.getTime())) return '';
    try {
      return new Intl.DateTimeFormat(getBcp47(), options).format(d);
    } catch (_) {
      return d.toISOString();
    }
  }

  function formatRelativeTime(value, unit, options) {
    try {
      if (typeof Intl !== 'undefined' && typeof Intl.RelativeTimeFormat === 'function') {
        return new Intl.RelativeTimeFormat(getBcp47(), options || { numeric: 'auto' }).format(value, unit);
      }
    } catch (_) {}
    return `${value} ${unit}`;
  }

  function parseElementParams(el) {
    const rawJson = el.getAttribute('data-i18n-params');
    if (rawJson) {
      try {
        const parsed = JSON.parse(rawJson);
        if (parsed && typeof parsed === 'object') return parsed;
      } catch (_) {}
    }
    const val1 = el.getAttribute('data-i18n-val-1') ?? el.getAttribute('data-i18n-val');
    const val2 = el.getAttribute('data-i18n-val-2');
    if (val1 !== null || val2 !== null) {
      const args = [];
      if (val1 !== null) args.push(val1);
      if (val2 !== null) args.push(val2);
      return args;
    }
    return null;
  }

  function setElementTextPreservingIcons(el, text) {
    const hasIcon = el.querySelector && el.querySelector('i, svg');
    if (!hasIcon) {
      el.textContent = text;
      return;
    }

    // Prefer an existing dedicated label span if present
    let labelSpan = null;
    for (const child of el.children) {
      if (child.tagName === 'SPAN' && !child.querySelector('i, svg')) {
        labelSpan = child;
        break;
      }
    }
    if (labelSpan) {
      labelSpan.textContent = text;
      return;
    }

    // Otherwise update/create a trailing text node without destroying icon DOM or listeners
    let textNode = null;
    for (const node of el.childNodes) {
      if (node.nodeType === 3 && node.nodeValue && node.nodeValue.trim()) {
        textNode = node;
        break;
      }
    }
    if (textNode) {
      textNode.nodeValue = ' ' + text;
    } else if (global.document && global.document.createTextNode) {
      el.appendChild(global.document.createTextNode(' ' + text));
    }
  }

  function syncDocumentLang(locale) {
    try {
      const docEl = global.document && global.document.documentElement;
      if (docEl) {
        const meta = LOCALE_META[locale] || LOCALE_META[DEFAULT_LOCALE];
        docEl.setAttribute('lang', meta.bcp47);
        docEl.setAttribute('dir', meta.dir);
        if (docEl.dataset) docEl.dataset.lang = locale;
      }
    } catch (_) {}
  }

  function apply(root) {
    const targetRoot = root || global.document;
    if (!targetRoot || typeof targetRoot.querySelectorAll !== 'function') return;

    const locale = getLocale();
    if (!root || root === global.document) {
      syncDocumentLang(locale);
      const langDisplay = global.document && global.document.getElementById
        ? global.document.getElementById('lang-display-val')
        : null;
      if (langDisplay) {
        langDisplay.textContent = getDisplayName(locale);
      }
    }

    targetRoot.querySelectorAll('[data-i18n]').forEach((el) => {
      const key = el.getAttribute('data-i18n');
      const params = parseElementParams(el);
      const translated = params ? t(key, params) : t(key);
      if (translated !== undefined) {
        setElementTextPreservingIcons(el, translated);
      }
    });

    targetRoot.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
      const key = el.getAttribute('data-i18n-placeholder');
      const translated = t(key);
      if (translated !== undefined) el.setAttribute('placeholder', translated);
    });

    targetRoot.querySelectorAll('[data-i18n-title]').forEach((el) => {
      const key = el.getAttribute('data-i18n-title');
      const translated = t(key);
      if (translated !== undefined) el.setAttribute('title', translated);
    });

    targetRoot.querySelectorAll('[data-i18n-aria], [data-i18n-aria-label]').forEach((el) => {
      const key = el.getAttribute('data-i18n-aria') || el.getAttribute('data-i18n-aria-label');
      const translated = t(key);
      if (translated !== undefined) el.setAttribute('aria-label', translated);
    });
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    subscribers.add(listener);
    return () => { subscribers.delete(listener); };
  }

  function setLocale(nextLocale, options) {
    const opts = options || {};
    const prevLocale = getLocale();
    const normalized = normalizeLocale(nextLocale);
    activeLocale = normalized;

    try {
      if (global.localStorage) {
        global.localStorage.setItem('ichat_lang', normalized);
        const sessionsRaw = global.localStorage.getItem('ichat_sessions');
        const sessions = sessionsRaw ? JSON.parse(sessionsRaw) : {};
        sessions.uiLang = normalized;
        global.localStorage.setItem('ichat_sessions', JSON.stringify(sessions));
      }
    } catch (_) {}

    if (opts.applyDom !== false) {
      apply(global.document);
    }

    for (const fn of subscribers) {
      try {
        fn(normalized, prevLocale);
      } catch (err) {
        if (global.console && global.console.warn) {
          global.console.warn('[i18n] subscriber error:', err);
        }
      }
    }

    try {
      if (typeof global.dispatchEvent === 'function' && typeof global.CustomEvent === 'function') {
        global.dispatchEvent(new global.CustomEvent('ichat:locale-changed', {
          detail: { locale: normalized, prevLocale },
        }));
      }
    } catch (_) {}

    return normalized;
  }

  const api = {
    SUPPORTED_LOCALES,
    LOCALE_META,
    FALLBACK_CHAIN,
    catalogs,
    normalizeLocale,
    getLocale,
    getBcp47,
    getDisplayName,
    register,
    registerAll,
    t,
    pick,
    formatNumber,
    formatDate,
    formatRelativeTime,
    apply,
    setLocale,
    subscribe,
  };

  global.iChatI18n = api;
  global.translations = catalogs;
  global.t = function (key, paramsOrFallback, explicitFallback) {
    return api.t(key, paramsOrFallback, explicitFallback);
  };
  global.applyLanguage = function (root) {
    api.apply(root);
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
