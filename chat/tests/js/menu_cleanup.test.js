'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const source = fs.readFileSync(
  path.join(__dirname, '../../../static/js/chat.js'), 'utf8',
);

test('main menu more cleanup clears re-parented geometry and button state', () => {
  const submenu = {
    classList: {
      hidden: false,
      add(name) { if (name === 'hidden') this.hidden = true; },
    },
    style: { left: '320px', top: '40px' },
  };
  const button = {
    open: true,
    classList: { remove(name) { if (name === 'is-open') button.open = false; } },
  };
  const context = vm.createContext({
    document: {
      getElementById: id => id === 'main-menu-more-submenu' ? submenu
        : id === 'menu-more-btn' ? button : null,
    },
  });
  const helper = source.match(/function closeMainMenuMoreSubmenu\(\) \{[\s\S]*?\n\}/);
  assert.ok(helper, 'cleanup helper exists');
  vm.runInContext(helper[0], context);
  context.closeMainMenuMoreSubmenu();
  assert.equal(submenu.classList.hidden, true);
  assert.equal(submenu.style.left, '');
  assert.equal(submenu.style.top, '');
  assert.equal(button.open, false);
});

test('menu action handlers route through the shared cleanup helper', () => {
  for (const name of [
    'showLogoutConfirmModal', 'triggerMyProfileFromInfo', 'showAboutInfo',
    'showHelpFeedback', 'checkForUpdates',
  ]) {
    const start = source.indexOf(`window.${name} = function`);
    assert.ok(start >= 0, `${name} exists`);
    const end = source.indexOf('\n};', start);
    assert.ok(end > start, `${name} body exists`);
    assert.match(source.slice(start, end), /closeMainMenuMoreSubmenu\(\)/,
      `${name} cleans the re-parented submenu`);
  }
});
