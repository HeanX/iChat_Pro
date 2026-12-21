// ── Scroll-to-Bottom Floating Button with Unread Counter (Telegram Web K / iOS) ──
// Shows when the user scrolls up into message history (>180px from bottom),
// displays live unread counter for incoming messages while reading history (#01),
// and smoothly returns to the latest message on click.

(function (global) {
  'use strict';

  const SHOW_THRESHOLD_PX = 180;
  let unreadCount = 0;
  let bound = false;

  function getElements() {
    if (typeof document === 'undefined') return {};
    return {
      timeline: document.getElementById('message-history-container'),
      btn: document.getElementById('chat-scroll-bottom-btn'),
      badge: document.getElementById('chat-scroll-bottom-badge'),
    };
  }

  function distanceFromBottom(timeline) {
    if (!timeline || !timeline.clientHeight) return 0;
    return Math.max(0, timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop);
  }

  function renderBadge() {
    const { badge } = getElements();
    if (!badge) return;
    if (unreadCount > 0) {
      badge.textContent = unreadCount > 99 ? '99+' : String(unreadCount);
      badge.classList.remove('hidden');
    } else {
      badge.textContent = '';
      badge.classList.add('hidden');
    }
  }

  function syncVisibility() {
    const { timeline, btn } = getElements();
    if (!timeline || !btn) return false;
    const dist = distanceFromBottom(timeline);
    const shouldShow = dist > SHOW_THRESHOLD_PX;
    btn.classList.toggle('is-visible', shouldShow);
    btn.setAttribute('aria-hidden', shouldShow ? 'false' : 'true');
    if (!shouldShow && unreadCount > 0) {
      unreadCount = 0;
      renderBadge();
    }
    return shouldShow;
  }

  function notifyIncomingUnread() {
    const { timeline } = getElements();
    if (!timeline || distanceFromBottom(timeline) <= 64) {
      unreadCount = 0;
      renderBadge();
      return;
    }
    unreadCount += 1;
    renderBadge();
    syncVisibility();
  }

  function reset() {
    unreadCount = 0;
    renderBadge();
    const { btn } = getElements();
    if (btn) {
      btn.classList.remove('is-visible');
      btn.setAttribute('aria-hidden', 'true');
    }
  }

  function jumpToBottom() {
    const { timeline } = getElements();
    if (timeline) {
      if (typeof timeline.scrollTo === 'function') {
        timeline.scrollTo({ top: timeline.scrollHeight, behavior: 'smooth' });
      } else {
        timeline.scrollTop = timeline.scrollHeight;
      }
    }
    unreadCount = 0;
    renderBadge();
    syncVisibility();
  }

  function init() {
    if (bound || typeof document === 'undefined') return;
    const { timeline, btn } = getElements();
    if (!timeline || !btn) return;
    bound = true;
    timeline.addEventListener('scroll', syncVisibility, { passive: true });
    btn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      jumpToBottom();
    });
    syncVisibility();
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', init);
    } else {
      init();
    }
  }

  global.iChatScrollToBottom = {
    init,
    sync: syncVisibility,
    notifyIncomingUnread,
    reset,
    jumpToBottom,
    getUnreadCount: () => unreadCount,
  };
})(typeof window !== 'undefined' ? window : globalThis);
