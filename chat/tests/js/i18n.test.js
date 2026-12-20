'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const ROOT = path.resolve(__dirname, '../../..');
const I18N_RUNTIME = fs.readFileSync(path.join(ROOT, 'static/js/core/i18n.js'), 'utf8');
const TRANSLATIONS_BUNDLE = fs.readFileSync(path.join(ROOT, 'static/js/translations_data.js'), 'utf8');
const { LOCALES, loadLocaleJson, validateCatalogs, compileBundle } = require('../../../scripts/build_i18n.js');

function createI18nEnv({ storedLang = null, navigatorLanguages = ['en-US'] } = {}) {
  const storage = new Map();
  if (storedLang) storage.set('ichat_lang', storedLang);

  const attrs = new Map();
  const dispatched = [];
  const docEl = {
    dataset: {},
    setAttribute(k, v) { attrs.set(k, v); },
    getAttribute(k) { return attrs.get(k) || null; },
  };

  const elements = [];
  const document = {
    documentElement: docEl,
    getElementById: () => null,
    createTextNode: (v) => ({ nodeType: 3, nodeValue: v }),
    querySelectorAll(selector) {
      return elements.filter((el) => {
        if (selector === '[data-i18n]') return el.hasAttribute('data-i18n');
        if (selector === '[data-i18n-placeholder]') return el.hasAttribute('data-i18n-placeholder');
        if (selector === '[data-i18n-title]') return el.hasAttribute('data-i18n-title');
        if (selector.includes('data-i18n-aria')) {
          return el.hasAttribute('data-i18n-aria') || el.hasAttribute('data-i18n-aria-label');
        }
        return false;
      });
    },
  };

  const win = {
    document,
    navigator: { languages: navigatorLanguages, language: navigatorLanguages[0] },
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
    },
    CustomEvent: class CustomEvent {
      constructor(type, init) {
        this.type = type;
        this.detail = init && init.detail;
      }
    },
    dispatchEvent(evt) { dispatched.push(evt); },
    console,
  };
  win.window = win;

  const ctx = vm.createContext(win);
  vm.runInContext(I18N_RUNTIME, ctx);
  vm.runInContext(TRANSLATIONS_BUNDLE, ctx);

  return {
    i18n: win.iChatI18n,
    window: win,
    storage,
    docEl,
    elements,
    dispatched,
  };
}

test('locale JSON catalogs pass 100% key and placeholder parity and compiled bundle is up to date', () => {
  const catalogs = {};
  for (const loc of LOCALES) catalogs[loc] = loadLocaleJson(loc);
  const errors = validateCatalogs(catalogs);
  assert.deepEqual(errors, [], `Catalog parity errors:\n${errors.join('\n')}`);

  const expected = compileBundle(catalogs);
  const actual = TRANSLATIONS_BUNDLE.replace(/\r\n/g, '\n');
  assert.equal(actual, expected, 'translations_data.js must stay in sync with static/locales/*.json');
});

test('BCP-47 locale detection normalizes regional tags and falls back cleanly', () => {
  assert.equal(createI18nEnv({ navigatorLanguages: ['zh-HK'] }).i18n.getLocale(), 'zh-TW');
  assert.equal(createI18nEnv({ navigatorLanguages: ['zh-Hant-TW'] }).i18n.getLocale(), 'zh-TW');
  assert.equal(createI18nEnv({ navigatorLanguages: ['zh-CN'] }).i18n.getLocale(), 'zh');
  assert.equal(createI18nEnv({ navigatorLanguages: ['ja-JP'] }).i18n.getLocale(), 'ja');
  assert.equal(createI18nEnv({ navigatorLanguages: ['fr-FR'] }).i18n.getLocale(), 'en');
  assert.equal(createI18nEnv({ storedLang: 'ja', navigatorLanguages: ['zh-CN'] }).i18n.getLocale(), 'ja');
});

test('t() supports fallback chain, named params, printf args, and Intl.PluralRules pluralization', () => {
  const { i18n } = createI18nEnv({ storedLang: 'en' });

  // Named interpolation & pluralization
  assert.equal(i18n.t('members_count', { count: 1 }), '1 member');
  assert.equal(i18n.t('members_count', { count: 5 }), '5 members');
  assert.equal(i18n.t('stickers_pack_count', { count: 1 }), '1 sticker');
  assert.equal(i18n.t('stickers_pack_count', { count: 34 }), '34 stickers');

  // Regional fallback chain: zh-TW -> zh -> en
  i18n.register('en', { only_en_key: 'English only {name}' });
  i18n.register('zh', { zh_shared_key: '简体共享' });
  i18n.setLocale('zh-TW', { applyDom: false });
  assert.equal(i18n.t('zh_shared_key'), '简体共享');
  assert.equal(i18n.t('only_en_key', { name: 'Alice' }), 'English only Alice');

  // Printf positional formatting
  i18n.register('en', { printf_test: 'Hello %s, %d items' });
  i18n.setLocale('en', { applyDom: false });
  assert.equal(i18n.t('missing_key_example', null), undefined, 'null fallback must never coerce to "null"');
  assert.equal(i18n.t('printf_test', ['Bob', 3]), 'Hello Bob, 3 items');
});

test('setLocale() updates <html lang>, persists storage, notifies subscribers, and preserves DOM icons safely', () => {
  const env = createI18nEnv({ storedLang: 'en' });
  const events = [];
  const unsubscribe = env.i18n.subscribe((next, prev) => events.push({ next, prev }));

  const iconEl = { tagName: 'SVG' };
  const labelSpan = { tagName: 'SPAN', textContent: 'Old', querySelector: () => null };
  const buttonWithIcon = {
    attrs: new Map([['data-i18n', 'right_action_search']]),
    children: [iconEl, labelSpan],
    childNodes: [iconEl, labelSpan],
    hasAttribute(k) { return this.attrs.has(k); },
    getAttribute(k) { return this.attrs.get(k) || null; },
    setAttribute(k, v) { this.attrs.set(k, v); },
    querySelector: (sel) => (sel === 'i, svg' ? iconEl : null),
  };

  const pluralEl = {
    attrs: new Map([['data-i18n', 'stickers_pack_count'], ['data-i18n-params', '{"count":28}']]),
    children: [],
    childNodes: [],
    textContent: '',
    hasAttribute(k) { return this.attrs.has(k); },
    getAttribute(k) { return this.attrs.get(k) || null; },
    setAttribute(k, v) { this.attrs.set(k, v); },
    querySelector: () => null,
  };

  const ariaEl = {
    attrs: new Map([['data-i18n-aria', 'send_message']]),
    children: [],
    childNodes: [],
    hasAttribute(k) { return this.attrs.has(k); },
    getAttribute(k) { return this.attrs.get(k) || null; },
    setAttribute(k, v) { this.attrs.set(k, v); },
    querySelector: () => null,
  };

  env.elements.push(buttonWithIcon, pluralEl, ariaEl);

  env.i18n.setLocale('ja');

  assert.equal(env.docEl.getAttribute('lang'), 'ja');
  assert.equal(env.storage.get('ichat_lang'), 'ja');
  assert.equal(labelSpan.textContent, '検索');
  assert.equal(buttonWithIcon.children[0], iconEl, 'icon node must be preserved in place');
  assert.equal(pluralEl.textContent, '28 個のスタンプ');
  assert.equal(ariaEl.getAttribute('aria-label'), 'メッセージを送信');
  assert.deepEqual(events, [{ next: 'ja', prev: 'en' }]);
  assert.equal(env.dispatched.at(-1).type, 'ichat:locale-changed');
  assert.deepEqual({ ...env.dispatched.at(-1).detail }, { locale: 'ja', prevLocale: 'en' });

  unsubscribe();
  env.i18n.setLocale('zh');
  assert.equal(events.length, 1, 'unsubscribed listener should not fire');
  assert.equal(env.docEl.getAttribute('lang'), 'zh-CN');
  assert.equal(pluralEl.textContent, '28 张表情');
});
