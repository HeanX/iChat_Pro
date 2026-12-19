const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const source = fs.readFileSync(
  path.join(__dirname, '../../../static/js/account-avatar.js'), 'utf8',
);

function makeNode(localName, dataset = {}) {
  const node = {
    localName, dataset, children: [], style: {}, className: '', textContent: '',
    parentNode: null, attrs: {}, onload: null, onerror: null,
    setAttribute(name, value) { this.attrs[name] = String(value); },
    getAttribute(name) { return this.attrs[name] ?? null; },
    remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(x => x !== this); },
    replaceWith(next) {
      if (!this.parentNode) return;
      const i = this.parentNode.children.indexOf(this);
      if (i >= 0) { this.parentNode.children[i] = next; next.parentNode = this.parentNode; }
    },
    prepend(child) { child.parentNode = this; this.children.unshift(child); },
    querySelectorAll(selector) {
      if (selector === ':scope > [data-profile-content]')
        return this.children.filter(x => x.attrs['data-profile-content'] !== undefined);
      return [];
    },
  };
  return node;
}

function fixture(enabled = true) {
  const root = makeNode('div', {
    profileOwner: '7', avatarComponent: enabled ? 'v011' : 'legacy', avatarRevision: '0',
  });
  const fallback = makeNode('span');
  fallback.setAttribute('data-profile-content', '');
  fallback.textContent = 'A';
  root.prepend(fallback);
  const events = {};
  const context = vm.createContext({
    myUserId: 7,
    Image: class {
      constructor() { this.src = ''; this.attrs = {}; this.localName = 'img'; this.parentNode = null; context.images.push(this); }
      setAttribute(name, value) { this.attrs[name] = String(value); }
      getAttribute(name) { return this.attrs[name] ?? null; }
      replaceWith(next) {
        if (!this.parentNode) return;
        const i = this.parentNode.children.indexOf(this);
        if (i >= 0) { this.parentNode.children[i] = next; next.parentNode = this.parentNode; }
      }
    },
    images: [],
    document: { querySelectorAll: () => [root], createElement: tag => makeNode(tag) },
    window: {
      addEventListener(name, handler) { events[name] = handler; },
      iChatAccountAvatar: undefined,
    },
  });
  vm.runInContext(source, context, { filename: 'account-avatar.js' });
  return { context, root, events };
}

test('V011 remains disabled by legacy root', () => {
  const { context } = fixture(false);
  assert.equal(context.window.iChatAccountAvatar.mount(), false);
});

test('V011 writes only the menu root and fences session/generation races', () => {
  const { context, root, events } = fixture(true);
  const profile = {
    user_id: '7', avatar_revision: 1, avatar: '/media/a.png', display_name: 'Alice',
    initials: 'A', avatar_color: '#123456',
  };
  assert.equal(context.window.iChatAccountAvatar.apply(profile, 1), true);
  assert.equal(context.images.length, 1);
  context.images[0].onload();
  assert.equal(root.children[0].localName, 'img');
  events['ichat:session-leaving']();
  assert.equal(root.children[0].localName, 'span');
  assert.equal(context.window.iChatAccountAvatar.apply({ ...profile, avatar_revision: 2 }, 2), false);
  events['ichat:session-kept']();
  assert.equal(context.window.iChatAccountAvatar.apply({ ...profile, avatar_revision: 2 }, 2), true);
  assert.equal(context.window.iChatAccountAvatar.apply({ ...profile, avatar_revision: 1 }, 1), false);
  events['ichat:session-ended']();
  assert.equal(context.window.iChatAccountAvatar.apply({ ...profile, avatar_revision: 3 }, 3), false);
});

test('V011 clears the menu when the mounted owner changes before a session event', () => {
  const { context, root } = fixture(true);
  const profile = {
    user_id: '7', avatar_revision: 1, avatar: '', display_name: 'Alice',
    initials: 'A', avatar_color: '#123456',
  };
  assert.equal(context.window.iChatAccountAvatar.apply(profile, 1), true);
  context.myUserId = 8;
  assert.equal(context.window.iChatAccountAvatar.apply({ ...profile, user_id: '8', avatar_revision: 2 }, 2), false);
  assert.equal(root.children[0].textContent, 'A');
});

test('V011 resumes a persisted page with a safe mounted root', () => {
  const { context, root, events } = fixture(true);
  const profile = {
    user_id: '7', avatar_revision: 1, avatar: '', display_name: 'Alice',
    initials: 'A', avatar_color: '#123456',
  };
  assert.equal(context.window.iChatAccountAvatar.apply(profile, 1), true);
  events.pagehide();
  assert.equal(context.window.iChatAccountAvatar.apply({ ...profile, avatar_revision: 2 }, 2), false);
  events.pageshow({ persisted: true });
  assert.equal(context.window.iChatAccountAvatar.apply({ ...profile, avatar_revision: 2 }, 2), true);
  assert.equal(root.children[0].textContent, 'A');
});
