// Official Telegram-iOS AvatarPlaceholderColors satin gradients & CJK initial helper.
// Maps avatar hex/rgb colors (or fallback seed) to Telegram's 7 vertical gradient palettes
// and tags 2-character CJK initials for balanced typography.
(function (global) {
  'use strict';

  const AVATAR_SELECTOR = [
    '#details-avatar',
    '.settings-template-avatar-wrap',
    '.profile-edit-avatar',
    '.telegram-chat-avatar',
    '.groups-sidebar-avatar',
    '.contacts-avatar',
    '.chat-header-avatar',
    '.chat-details-member-avatar',
    '.group-add-member-avatar',
    '.account-card-avatar',
    '.result-avatar',
    '.group-invite-notification-avatar',
    '#group-manage-avatar',
    '#group-invite-avatar',
  ].join(', ');

  function parseAvatarRgb(color) {
    const value = String(color || '').trim();
    const hexMatch = value.match(/^#([0-9a-f]{6})$/i);
    if (hexMatch) {
      const num = parseInt(hexMatch[1], 16);
      return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
    }
    const rgbMatch = value.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
    if (rgbMatch) {
      return [Number(rgbMatch[1]), Number(rgbMatch[2]), Number(rgbMatch[3])];
    }
    return null;
  }

  function getTelegramAvatarGrad(color, seed) {
    const rgb = parseAvatarRgb(color);
    if (rgb) {
      const r = rgb[0] / 255;
      const g = rgb[1] / 255;
      const b = rgb[2] / 255;
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const delta = max - min;
      let h = 0;
      if (delta > 0.0001) {
        if (max === r) h = ((g - b) / delta + (g < b ? 6 : 0)) / 6;
        else if (max === g) h = ((b - r) / delta + 2) / 6;
        else h = ((r - g) / delta + 4) / 6;
      }
      if (h > 0.9 || h < 0.02) return '0';
      if (h < 0.11) return '1';
      if (h < 0.42) return '3';
      if (h < 0.53) return '4';
      if (h < 0.64) return '5';
      if (h < 0.78) return '2';
      return '6';
    }
    const text = String(seed == null ? '' : seed);
    let hash = 0;
    for (let i = 0; i < text.length; i++) {
      hash = ((hash << 5) - hash + text.charCodeAt(i)) | 0;
    }
    return String(Math.abs(hash) % 7);
  }

  function isCjkMultiInitials(text) {
    const value = String(text || '').trim();
    return value.length >= 2 && /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(value);
  }

  function decorateTelegramAvatars(root) {
    const scope = root && typeof root.querySelectorAll === 'function'
      ? root
      : (typeof document !== 'undefined' ? document : null);
    if (!scope || typeof scope.querySelectorAll !== 'function') return;
    scope.querySelectorAll(AVATAR_SELECTOR).forEach(function (el) {
      if (!el || (el.classList && el.classList.contains('ai-model-avatar'))) return;
      if (typeof el.querySelector === 'function' && el.querySelector('img')) {
        if (typeof el.removeAttribute === 'function') el.removeAttribute('data-cjk-2');
        return;
      }
      const bg = (el.style && el.style.backgroundColor) || '';
      const text = (el.textContent || '').trim();
      const currentGrad = typeof el.getAttribute === 'function' ? el.getAttribute('data-tg-grad') : '';
      if (currentGrad !== 'ai') {
        if (bg && bg !== 'transparent' && bg !== 'rgba(0, 0, 0, 0)') {
          el.setAttribute('data-tg-grad', getTelegramAvatarGrad(bg, text || el.id));
        } else if (!currentGrad) {
          el.setAttribute('data-tg-grad', getTelegramAvatarGrad('', text || el.id));
        }
      }
      if (isCjkMultiInitials(text)) {
        el.setAttribute('data-cjk-2', '1');
      } else if (typeof el.removeAttribute === 'function') {
        el.removeAttribute('data-cjk-2');
      }
    });
  }

  global.getTelegramAvatarGrad = getTelegramAvatarGrad;
  global.isCjkMultiInitials = isCjkMultiInitials;
  global.decorateTelegramAvatars = decorateTelegramAvatars;
  global.iChatAvatarGradients = {
    parseAvatarRgb,
    getTelegramAvatarGrad,
    isCjkMultiInitials,
    decorateTelegramAvatars,
  };
})(typeof window !== 'undefined' ? window : globalThis);
