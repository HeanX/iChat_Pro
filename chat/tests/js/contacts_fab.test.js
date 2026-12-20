'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const root = path.resolve(__dirname, '../../..');
const sidebar = fs.readFileSync(path.join(root, 'templates/components/sidebar.html'), 'utf8');
const chat = fs.readFileSync(path.join(root, 'static/js/features/contacts-accounts.js'), 'utf8');

test('contacts header and FAB share one menu and one toggle contract', () => {
  const header = sidebar.match(/mobile-contacts-title-text[\s\S]{0,500}toggleContactsFab\(event\)/);
  assert.ok(header, 'mobile contacts header toggle exists');
  assert.match(sidebar, /id="contacts-fab-btn"[\s\S]{0,500}id="contacts-fab-menu"/);
  assert.equal((sidebar.match(/id="contacts-fab-menu"/g) || []).length, 1);
  assert.match(chat, /function toggleContactsFab\(event\)\s*\{[\s\S]*?contacts-fab-btn/);
});

test('contacts FAB toggle updates the single bottom button state', () => {
  let hidden = true;
  let expanded = false;
  const menu = {
    classList: {
      contains: () => hidden,
      add: name => { if (name === 'hidden') hidden = true; },
      remove: name => { if (name === 'hidden') hidden = false; },
    },
  };
  const button = {
    classList: {
      add: name => { if (name === 'expanded') expanded = true; },
      remove: name => { if (name === 'expanded') expanded = false; },
    },
  };
  const source = chat.match(/function toggleContactsFab\(event\)\s*\{[\s\S]*?\r?\n\}/);
  assert.ok(source, 'toggleContactsFab body exists');
  const context = vm.createContext({
    document: { getElementById: id => id === 'contacts-fab-btn' ? button : menu },
    window: {},
  });
  vm.runInContext(source[0], context);
  context.toggleContactsFab({ stopPropagation() {} });
  assert.equal(hidden, false);
  assert.equal(expanded, true);
  context.toggleContactsFab({ stopPropagation() {} });
  assert.equal(hidden, true);
  assert.equal(expanded, false);
});
