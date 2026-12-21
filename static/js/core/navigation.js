// ── Core Navigation & Overlay Stack (inspired by Telegram Web K AppNavigationController) ──
// Provides a single LIFO registry for popups, sheets, and temporary overlays so
// Escape and mobile/Android back actions consume exactly one top-most layer.

(function (global) {
  'use strict';

  const stack = [];

  function registerOverlay(entry) {
    if (!entry || !entry.id || typeof entry.close !== 'function') return () => {};
    unregisterOverlay(entry.id);
    stack.push({
      id: String(entry.id),
      isOpen: typeof entry.isOpen === 'function' ? entry.isOpen : () => true,
      close: entry.close,
      focusTarget: entry.focusTarget || null,
    });
    return () => unregisterOverlay(entry.id);
  }

  function unregisterOverlay(id) {
    const key = String(id || '');
    for (let i = stack.length - 1; i >= 0; i--) {
      if (stack[i].id === key) {
        stack.splice(i, 1);
      }
    }
  }

  function hasOpenOverlay() {
    for (let i = stack.length - 1; i >= 0; i--) {
      try {
        if (stack[i].isOpen()) return true;
      } catch (_) {}
    }
    return false;
  }

  function handleBack() {
    for (let i = stack.length - 1; i >= 0; i--) {
      const item = stack[i];
      let open = false;
      try {
        open = Boolean(item.isOpen());
      } catch (_) {
        open = false;
      }
      if (!open) {
        stack.splice(i, 1);
        continue;
      }
      const focusTarget = item.focusTarget;
      stack.splice(i, 1);
      item.close();
      if (focusTarget && typeof focusTarget.focus === 'function') {
        try { focusTarget.focus(); } catch (_) {}
      }
      return 'handled';
    }
    return 'unhandled';
  }

  global.iChatNav = {
    registerOverlay,
    unregisterOverlay,
    hasOpenOverlay,
    handleBack,
    _stackSize: () => stack.length,
  };
})(typeof window !== 'undefined' ? window : globalThis);
