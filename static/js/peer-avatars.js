// Peer images are obtained only through the live viewer's authorized read.
// Renderers contribute a numeric subject and fallback text, never an image URL.
(() => {
  'use strict';
  const selector = '[data-peer-avatar]';
  const peers = new Map();
  const slots = new WeakMap();
  const maxReads = 6;
  let running = 0;
  let connected = false;
  let suspended = false;
  let ended = false;
  let viewer = 0;
  let checkpoint = null;
  const available = () => !!checkpoint && connected && !suspended && !ended &&
    viewer === Number(myUserId) && window.profileLoginCurrent?.();
  const subject = node => Number(node.getAttribute('data-peer-avatar'));

  function fallback(node, slot) {
    if (!slot.image) return;
    const image = slot.image;
    slot.image = null;
    image.onerror = null;
    image.removeAttribute('src');
    if (image.parentNode === node) node.replaceChildren(slot.text);
  }

  function paint(node, peer) {
    const slot = slots.get(node);
    if (!slot || slot.peer !== peer || subject(node) !== peer.id || !node.isConnected) return;
    if (!available() || !peer.url) return fallback(node, slot);
    if (slot.image?.parentNode === node && slot.image.getAttribute('src') === peer.url) return;
    fallback(node, slot);
    const img = document.createElement('img');
    img.alt = '';
    img.className = 'w-full h-full object-cover rounded-full';
    img.referrerPolicy = 'no-referrer';
    const version = peer.version;
    img.onerror = () => {
      if (slots.get(node) === slot && slot.image === img && version === peer.version)
        fallback(node, slot);
    };
    slot.image = img;
    img.src = peer.url;
    node.replaceChildren(img);
  }

  function invalidate(peer) {
    peer.version++;
    peer.url = '';
    peer.dirty = true;
    for (const node of peer.nodes) paint(node, peer);
  }

  function unmount(node) {
    const slot = slots.get(node);
    if (!slot) return;
    fallback(node, slot);
    slots.delete(node);
    slot.peer.nodes.delete(node);
    if (!slot.peer.nodes.size) {
      peers.delete(slot.peer.id);
      slot.peer.controller?.abort();
    }
  }

  function mount(node) {
    const id = subject(node);
    const previous = slots.get(node);
    if (!node.isConnected || !Number.isSafeInteger(id) || id <= 0) return unmount(node);
    if (previous?.peer.id === id && (!previous.image || previous.image.parentNode === node)) return;
    unmount(node);
    let peer = peers.get(id);
    if (!peer) {
      peer = {id, nodes:new Set(), version:0, dirty:true, url:'', revision:0};
      peers.set(id, peer);
    }
    peer.nodes.add(node);
    slots.set(node, {peer, text:node.textContent.trim() || '?'});
    paint(node, peer);
  }

  async function read(peer) {
    const version = peer.version;
    const controller = new AbortController();
    peer.controller = controller;
    peer.dirty = false;
    running++;
    try {
      const response = await fetch('/api/profile/peers/' + peer.id + '/avatar/', {
        headers:{'X-Avatar-Refresh':profileCommands.proof(), 'X-iChat-E2EE-Cap':'v3'},
        cache:'no-store', redirect:'error', credentials:'same-origin',
        signal:AbortSignal.any([controller.signal, AbortSignal.timeout(15000)])
      });
      if (!response.ok) return;
      const data = await response.json();
      if (!available() || peers.get(peer.id) !== peer || peer.version !== version ||
          data.viewer_id !== viewer || data.user_id !== peer.id ||
          !Number.isSafeInteger(data.avatar_revision) || data.avatar_revision < peer.revision ||
          typeof data.avatar_url !== 'string') return;
      peer.revision = data.avatar_revision;
      peer.url = data.avatar_url;
      for (const node of peer.nodes) paint(node, peer);
    } catch { /* Fail closed until the next authorized refresh. */ }
    finally {
      peer.controller = null;
      running--;
      drain();
    }
  }

  function drain() {
    if (!available()) return;
    for (const peer of peers.values()) {
      if (running >= maxReads) break;
      if (peer.dirty && !peer.controller) void read(peer);
    }
  }

  function clear() {
    for (const peer of peers.values()) {
      invalidate(peer);
      peer.controller?.abort();
    }
  }

  function visit(root, fn) {
    if (root.nodeType !== 1) return;
    if (root.matches(selector)) fn(root);
    root.querySelectorAll(selector).forEach(fn);
  }

  const observer = new MutationObserver(records => {
    const changed = new Set();
    for (const r of records) {
      if (r.type === 'attributes' || slots.has(r.target)) changed.add(r.target);
      for (const root of r.removedNodes) visit(root, node => changed.add(node));
      for (const root of r.addedNodes) visit(root, node => changed.add(node));
    }
    if (!changed.size) return;
    changed.forEach(mount);
    drain();
  });
  observer.observe(document.body, {subtree:true, childList:true, attributes:true, attributeFilter:['data-peer-avatar']});
  document.querySelectorAll(selector).forEach(mount);

  function disconnect() {
    connected = false;
    clear();
  }
  window.peerAvatars = {
    // Push invalidations are the primary path. Heartbeats repair missed
    // events, including a failed delivery while the socket stayed online.
    checkpoint(token) {
      const next = typeof token === 'string' && token ? token : null;
      const changed = checkpoint !== next;
      checkpoint = next;
      if (changed) {
        clear();
        drain();
      }

    },
    ready(id) {
      if (ended || !Number.isSafeInteger(Number(id)) || !Number(id)) return;
      viewer = Number(id);
      connected = true;
      drain();
    },
    disconnect,
    invalidate(event) {
      if (event.invalidate_all_peer_avatars) clear();
      else {
        const peer = peers.get(Number(event.user_id));
        if (!peer) return;
        if (Number.isSafeInteger(event.avatar_revision))
          peer.revision = Math.max(peer.revision, event.avatar_revision);
        invalidate(peer);
      }
      drain();
    }
  };
  window.addEventListener('offline', disconnect);
  window.addEventListener('ichat:vault-locked', disconnect);
  window.addEventListener('pagehide', () => { suspended = true; clear(); });
  window.addEventListener('ichat:profile-restored', () => { suspended = false; drain(); });
  window.addEventListener('ichat:session-leaving', () => { suspended = true; clear(); });
  window.addEventListener('ichat:session-kept', () => { suspended = false; drain(); });
  window.addEventListener('ichat:session-ended', () => { ended = true; disconnect(); });
  window.addEventListener('focus', () => {
    if (!available()) clear();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      suspended = true;
      clear();
    } else if (!ended && !document.documentElement.hasAttribute('data-avatar-frozen')) {
      suspended = false;
      drain();
    }
  });
})();
