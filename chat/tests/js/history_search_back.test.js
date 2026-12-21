const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const chat = fs.readFileSync(path.join(__dirname, '../../../static/js/chat.js'), 'utf8');
const match = chat.match(/function handleMobileBack\(\) \{[\s\S]*?\r?\n\}\r?\n\r?\n\/\/ A phone/);
assert.ok(match, 'handleMobileBack source exists');

function element(id, options = {}) {
  return {
    id,
    open: Boolean(options.open),
    offsetWidth: options.offsetWidth || 0,
    classList: {
      contains: name => name === 'hidden',
      add() {},
      remove() {},
    },
    querySelector: () => null,
  };
}

test('handleMobileBack closes dynamic history search before chat navigation', () => {
  let open = true;
  let closed = 0;
  const nodes = new Map([
    ['key-vault-dialog', element('key-vault-dialog')],
    ['image-preview-viewer', element('image-preview-viewer')],
    ['context-menu', element('context-menu')],
    ['chat-window-container', element('chat-window-container')],
  ]);
  const context = vm.createContext({
    window: {
      innerWidth: 390,
      location: { hash: '#chat-open' },
      HistorySearch: { isOpen: () => open, close: () => { open = false; closed++; } },
      closeActiveAvatarEditor: () => false,
      iChatFileTransfer: { dismissImageUpload: () => false },
    },
    document: {
      documentElement: { hasAttribute: () => false },
      getElementById: id => nodes.get(id) || null,
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    isStandaloneMobilePanel: () => false,
    backToSidebar: () => { throw Error('chat navigation should not run'); },
  });
  vm.runInContext(match[0], context);
  assert.equal(context.handleMobileBack(), 'handled');
  assert.equal(closed, 1);
  assert.equal(open, false);
  assert.equal(context.window.location.hash, '#chat-open');
});

test('handleMobileBack does not swallow an open history search without its closer', () => {
  const context = vm.createContext({
    window: {
      innerWidth: 390,
      location: { hash: '#chat-open' },
      HistorySearch: { isOpen: () => true },
      closeActiveAvatarEditor: () => false,
      iChatFileTransfer: { dismissImageUpload: () => false },
    },
    document: {
      documentElement: { hasAttribute: () => false },
      getElementById: id => id === 'key-vault-dialog'
        ? { open: false, classList: { contains: () => true }, querySelector: () => null }
        : id === 'image-preview-viewer'
          ? { open: false, classList: { contains: name => name === 'hidden' }, querySelector: () => null }
          : null,
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    isStandaloneMobilePanel: () => false,
    backToSidebar: () => { throw Error('chat navigation should not run'); },
  });
  vm.runInContext(match[0], context);
  assert.equal(context.handleMobileBack(), 'unhandled');
});

test('handleMobileBack closes AI search before generic menus', () => {
  let closed = 0;
  const aiSearch = element('ai-search-overlay');
  aiSearch.classList.contains = () => false;
  const menu = element('main-menu-dropdown');
  const context = vm.createContext({
    window: {
      innerWidth: 390,
      location: { hash: '#ai-assistant-open' },
      closeActiveAvatarEditor: () => false,
      iChatFileTransfer: { dismissImageUpload: () => false },
    },
    document: {
      documentElement: { hasAttribute: () => false },
      getElementById: id => id === 'key-vault-dialog'
        ? element(id)
        : id === 'image-preview-viewer'
          ? element(id)
          : id === 'ai-search-overlay'
            ? aiSearch
            : id === 'main-menu-dropdown' ? menu : null,
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    closeAiSearch: () => { closed++; aiSearch.classList.contains = () => true; },
    isStandaloneMobilePanel: () => false,
    backToSidebar: () => { throw Error('chat navigation should not run'); },
  });
  vm.runInContext(match[0], context);
  assert.equal(context.handleMobileBack(), 'handled');
  assert.equal(closed, 1);
});

test('handleMobileBack resets the re-parented main menu more submenu', () => {
  let hidden = false;
  let open = true;
  const more = element('main-menu-more-submenu');
  more.classList.contains = name => name === 'hidden' ? hidden : false;
  more.classList.add = name => { if (name === 'hidden') hidden = true; };
  more.style = { left: '320px', top: '40px' };
  const moreButton = element('menu-more-btn');
  moreButton.classList.remove = name => { if (name === 'is-open') open = false; };
  const context = vm.createContext({
    window: {
      innerWidth: 390,
      location: { hash: '#chat-open' },
      closeActiveAvatarEditor: () => false,
      iChatFileTransfer: { dismissImageUpload: () => false },
    },
    document: {
      documentElement: { hasAttribute: () => false },
      getElementById: id => id === 'key-vault-dialog'
        ? element(id)
        : id === 'image-preview-viewer'
          ? element(id)
          : id === 'main-menu-more-submenu' ? more
            : id === 'menu-more-btn' ? moreButton : null,
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    closeMainMenuMoreSubmenu: () => {
      more.classList.add('hidden');
      more.style.left = '';
      more.style.top = '';
      moreButton.classList.remove('is-open');
    },
    isStandaloneMobilePanel: () => false,
    backToSidebar: () => { throw Error('chat navigation should not run'); },
  });
  vm.runInContext(match[0], context);
  assert.equal(context.handleMobileBack(), 'handled');
  assert.equal(hidden, true);
  assert.equal(more.style.left, '');
  assert.equal(more.style.top, '');
  assert.equal(open, false);
});
