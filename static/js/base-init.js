(function () {
  const WALLPAPER_LIGHT_COLORS = {
    default: '#deecf9',
    green: '#d4e6c9',
    blue: '#d7ebff',
    purple: '#ebdcf9',
    pink: '#fce7f3',
    orange: '#ffedd5',
    cyan: '#e0f7fa',
    yellow: '#fef9c3'
  };

  const WALLPAPER_DARK_COLORS = {
    default: '#0f1218',
    green: '#1b2a1c',
    blue: '#1c2536',
    purple: '#231c2d',
    pink: '#2d1c25',
    orange: '#2d221c',
    cyan: '#1c2d2f',
    yellow: '#2a281c'
  };

  function resolveWallpaperColor(wallpaper, isDark) {
    const palette = isDark ? WALLPAPER_DARK_COLORS : WALLPAPER_LIGHT_COLORS;
    return palette[wallpaper] || '';
  }

  window.syncChatWallpaperWithTheme = function (themeOverride) {
    const root = document.documentElement;
    if (!root) return '';
    let activeTheme = themeOverride || root.getAttribute('data-theme') || '';
    if (!activeTheme) {
      try {
        activeTheme = localStorage.getItem('ichat-theme') || 'light';
      } catch (e) {
        activeTheme = 'light';
      }
    }
    const isDark = activeTheme === 'dark';

    let wallpaper = root.getAttribute('data-wallpaper') || '';
    if (!wallpaper) {
      try {
        const saved = JSON.parse(localStorage.getItem('ichat_general') || '{}');
        wallpaper = saved.wallpaper || 'default';
      } catch (e) {
        wallpaper = 'default';
      }
    }
    root.setAttribute('data-wallpaper', wallpaper);

    const color = resolveWallpaperColor(wallpaper, isDark);
    const layout = typeof document.querySelector === 'function' ? document.querySelector('.chat-layout') : null;
    if (color) {
      root.style.setProperty('--chat-layout-bg', color);
      root.style.setProperty('--chat-footer-bg', color);
      const clean = color.replace('#', '');
      const r = parseInt(clean.slice(0, 2), 16);
      const g = parseInt(clean.slice(2, 4), 16);
      const b = parseInt(clean.slice(4, 6), 16);
      root.style.setProperty('--chat-footer-bg-rgba', 'rgba(' + r + ', ' + g + ', ' + b + ', 0.88)');
      if (layout) {
        layout.style.backgroundColor = color;
      }
    } else {
      root.style.removeProperty('--chat-layout-bg');
      root.style.removeProperty('--chat-footer-bg');
      root.style.removeProperty('--chat-footer-bg-rgba');
      if (layout) {
        layout.style.backgroundColor = '';
      }
    }
    return color;
  };

  let savedTheme = 'light';
  try {
    savedTheme = localStorage.getItem('ichat-theme') || 'light';
  } catch (e) {}
  document.documentElement.setAttribute('data-theme', savedTheme);
  if (savedTheme === 'dark' && document.body) {
    document.body.classList.add('dark');
  }
  window.syncChatWallpaperWithTheme(savedTheme);

  if (typeof window.addEventListener === 'function') {
    window.addEventListener('themeChanged', (e) => {
      const nextTheme = e && e.detail && e.detail.theme ? e.detail.theme : undefined;
      window.syncChatWallpaperWithTheme(nextTheme);
    });
  }

  document.addEventListener('DOMContentLoaded', () => {
    window.syncChatWallpaperWithTheme();
    if (window.applyLanguage) {
      window.applyLanguage();
    }
    if (window.lucide) {
      window.lucide.createIcons();
    }
    setTimeout(() => {
      document.body.classList.remove('preload');
    }, 100);
  });
})();
