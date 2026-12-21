'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '../../..');
const SOURCE = fs.readFileSync(path.join(ROOT, 'static/js/liquid-glass.js'), 'utf8');

class ClassList {
  constructor() { this.s = new Set(); }
  add(...v) { v.forEach((x) => this.s.add(x)); }
  remove(...v) { v.forEach((x) => this.s.delete(x)); }
  contains(v) { return this.s.has(v); }
  toggle(v, force) { if (force === undefined) force = !this.s.has(v); force ? this.s.add(v) : this.s.delete(v); return force; }
}
class Node {
  constructor() {
    this.children = []; this.parentNode = null; this.dataset = {}; this.attrs = {};
    this.style = { setProperty() {}, removeProperty() {} }; this.classList = new ClassList();
    Object.defineProperty(this, 'className', { get: () => [...this.classList.s].join(' '), set: (v) => { this.classList = new ClassList(); String(v).split(/\s+/).forEach((x) => x && this.classList.add(x)); } });
    this.listeners = {}; this.offsetWidth = 352; this.offsetHeight = 60;
    this.clientWidth = 344; this.clientHeight = 52; this.textContent = '';
  }
  appendChild(n) { this.children.push(n); n.parentNode = this; return n; }
  removeChild(n) { this.children = this.children.filter((x) => x !== n); n.parentNode = null; }
  setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'class') String(v).split(/\s+/).forEach((x) => x && this.classList.add(x)); }
  getAttribute(k) { return this.attrs[k]; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  getBoundingClientRect() { return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight }; }
  setPointerCapture() {}
  releasePointerCapture() {}
  querySelectorAll(selector) {
    const out = [];
    const walk = (n) => { n.children.forEach((c) => { if (selector.startsWith('.') && c.classList.contains(selector.slice(1))) out.push(c); walk(c); }); };
    walk(this); return out;
  }
}
function makeHarness() {
  const nav = new Node(); nav.id = 'mobile-liquid-dock-nav';
  const html = new Node(); const body = new Node();
  const document = {
    readyState: 'loading', documentElement: html, body,
    getElementById: (id) => id === nav.id ? nav : null,
    createElement: () => new Node(), createElementNS: () => new Node(),
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }, listeners: {},
  };
  let resizeObserves = 0, mutationObserves = 0, rafs = 0;
  class RO { observe() { resizeObserves++; } }
  class MO { observe() { mutationObserves++; } }
  const window = {
    currentLanguage: 'zh', addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    listeners: {}, requestAnimationFrame() { rafs++; return rafs; }, i18n: null,
  };
  const context = { window, document, ResizeObserver: RO, MutationObserver: MO,
    requestAnimationFrame: window.requestAnimationFrame, setTimeout, console, URL };
  window.window = window;
  vm.runInNewContext(SOURCE, context, { filename: 'liquid-glass.js' });
  document.readyState = 'complete';
  return { nav, window, document, counts: () => ({ resizeObserves, mutationObserves, rafs }) };
}

test('mobile liquid dock remains a single instance with stable observers and four-item order', () => {
  const h = makeHarness();
  const domReady = h.document.listeners.DOMContentLoaded[0];
  domReady();
  const first = h.window.iChatMobileDock;
  const afterFirst = h.counts();
  const childCount = h.nav.children.length;
  domReady();
  const second = h.window.iChatMobileDock;
  assert.strictEqual(second, first);
  assert.equal(h.nav.dataset.lgMounted, '1');
  assert.equal(h.nav.children.length, childCount);
  assert.deepEqual(h.nav.querySelectorAll('.mobile-dock-cell').map((n) => n.dataset.dockId),
    ['chat', 'contacts', 'groups', 'settings-home', 'chat', 'contacts', 'groups', 'settings-home']);
  assert.deepEqual(h.counts(), afterFirst);
  assert.equal((h.nav.listeners.pointerdown || []).length, 0);
  const bars = h.nav.querySelectorAll('.mobile-dock-bar');
  assert.equal(bars.length, 1);
  assert.equal((bars[0].listeners.pointerdown || []).length, 1);
  assert.equal((bars[0].listeners.pointermove || []).length, 1);
  assert.equal((bars[0].listeners.pointerup || []).length, 1);
  assert.equal((bars[0].listeners.pointercancel || []).length, 1);
  assert.equal((h.document.listeners.pointermove || []).length, 1);
});
