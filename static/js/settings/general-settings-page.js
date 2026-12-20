// Extracted from templates/pages/general_settings.html (M5 template modularization)
  (function() {
    const GENERAL_SETTINGS_URL = '/api/settings/general/';
    const DEFAULTS = {
      theme: 'system',
      accent_color: 'blue',
      wallpaper: 'default',
      message_font_size: '16',
      time_format: '24h',
      power_saving: false,
      reduce_motion: false
    };
    const WALLPAPER_COLORS = {
      default: '#9ab886',
      blue: '#a9d6ef',
      green: '#9ab886',
      pink: '#fce7f3',
      purple: '#ebdcf9',
      orange: '#ffedd5',
      cyan: '#e0f7fa',
      yellow: '#fef9c3'
    };
    const ACCENT_COLORS = {
      blue: '#3390ec',
      green: '#22c55e',
      purple: '#8b5cf6',
      red: '#ef4444',
      orange: '#f97316'
    };
    let toastTimer = null;

    function csrfToken() {
      if (typeof getCookie === 'function') return getCookie('csrftoken') || '';
      const match = document.cookie.match(/(?:^|; )csrftoken=([^;]+)/);
      return match ? decodeURIComponent(match[1]) : '';
    }

    function toast(text) {
      if (window.showToast) {
        window.showToast(text);
        return;
      }
      const el = document.getElementById('general-toast');
      if (!el) return;
      el.textContent = text;
      el.classList.add('is-visible');
      clearTimeout(toastTimer);
      toastTimer = setTimeout(function() { el.classList.remove('is-visible'); }, 1800);
    }

    function loadGeneralSettings() {
      let saved = {};
      try { saved = JSON.parse(localStorage.getItem('ichat_general') || '{}'); } catch (error) {}
      return Object.assign({}, DEFAULTS, saved);
    }

    function saveGeneralSettings(partial) {
      const settings = Object.assign({}, loadGeneralSettings(), partial || {});
      localStorage.setItem('ichat_general', JSON.stringify(settings));
      applyGeneralSettingsUI(settings);
      fetch(GENERAL_SETTINGS_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRFToken': csrfToken(),
          'X-Requested-With': 'XMLHttpRequest'
        },
        body: JSON.stringify(partial || settings)
      }).then(function(response) {
        if (!response.ok) throw new Error('save_failed');
        return response.json();
      }).then(function(data) {
        if (data.settings) {
          localStorage.setItem('ichat_general', JSON.stringify(data.settings));
          applyGeneralSettingsUI(data.settings);
        }
      }).catch(function() {
        toast('保存失败');
      });
      return settings;
    }

    async function loadGeneralSettingsFromServer() {
      const response = await fetch(GENERAL_SETTINGS_URL, {
        headers: { 'X-Requested-With': 'XMLHttpRequest' }
      });
      if (!response.ok) throw new Error('load_failed');
      const data = await response.json();
      const settings = Object.assign({}, DEFAULTS, data.settings || {});
      localStorage.setItem('ichat_general', JSON.stringify(settings));
      applyGeneralSettingsUI(settings);
      return settings;
    }

    function effectiveTheme(theme) {
      if (theme === 'dark' || theme === 'night') return 'dark';
      if (theme === 'system') {
        return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
      }
      return 'light';
    }

    function applyThemeGlobally(theme) {
      const applied = effectiveTheme(theme);
      document.documentElement.setAttribute('data-theme', applied);
      document.documentElement.classList.toggle('dark', applied === 'dark');
      localStorage.setItem('ichat-theme', applied);
    }

    function hexToRgba(hex, alpha) {
      if (!hex || hex.indexOf('#') !== 0) return '';
      const clean = hex.replace('#', '');
      const r = parseInt(clean.slice(0, 2), 16);
      const g = parseInt(clean.slice(2, 4), 16);
      const b = parseInt(clean.slice(4, 6), 16);
      return 'rgba(' + r + ', ' + g + ', ' + b + ', ' + alpha + ')';
    }

    function applyWallpaper(settings) {
      const wallpaper = settings.wallpaper || 'default';
      document.documentElement.setAttribute('data-wallpaper', wallpaper);
      
      let color = WALLPAPER_COLORS[wallpaper] || '';
      const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
      
      if (isDark && color) {
        const darkWallpapers = {
          '#deecf9': '#0f1218', // Default
          '#d7ebff': '#1c2536', // Blue
          '#d4e6c9': '#1b2a1c', // Green
          '#fce7f3': '#2d1c25', // Pink
          '#ebdcf9': '#231c2d', // Purple
          '#ffedd5': '#2d221c', // Orange
          '#e0f7fa': '#1c2d2f', // Cyan
          '#fef9c3': '#2a281c'  // Yellow
        };
        color = darkWallpapers[color] || color;
      }

      const layout = document.querySelector('.chat-layout');
      if (layout) layout.style.backgroundColor = color;
      if (color) {
        document.documentElement.style.setProperty('--chat-layout-bg', color);
        document.documentElement.style.setProperty('--chat-footer-bg', color);
        document.documentElement.style.setProperty('--chat-footer-bg-rgba', hexToRgba(color, .88));
      } else {
        document.documentElement.style.removeProperty('--chat-layout-bg');
        document.documentElement.style.removeProperty('--chat-footer-bg');
        document.documentElement.style.removeProperty('--chat-footer-bg-rgba');
      }
    }

    function applyGeneralSettingsUI(settings) {
      const sizeRange = document.getElementById('general-font-size-range');
      const sizeLabel = document.getElementById('general-font-size-label');
      if (sizeRange) sizeRange.value = settings.message_font_size;
      if (sizeLabel) sizeLabel.textContent = settings.message_font_size;

      document.querySelectorAll('#general-settings-root [data-theme]').forEach(function(button) {
        button.classList.toggle('is-selected', button.dataset.theme === settings.theme);
      });
      document.querySelectorAll('#general-settings-root [data-time-format]').forEach(function(button) {
        button.classList.toggle('is-selected', button.dataset.timeFormat === settings.time_format);
      });
      document.querySelectorAll('#general-settings-root [data-wallpaper]').forEach(function(button) {
        button.classList.toggle('is-selected', button.dataset.wallpaper === settings.wallpaper);
      });

      const powerLabel = document.getElementById('general-power-label');
      if (powerLabel) powerLabel.textContent = settings.power_saving ? '已启用' : '已停用';

      document.documentElement.style.setProperty('--color-primary', ACCENT_COLORS[settings.accent_color] || '#3390ec');
      document.documentElement.style.setProperty('--message-font-size', settings.message_font_size + 'px');
      applyThemeGlobally(settings.theme);
      applyWallpaper(settings);
      if (window.lucide) window.lucide.createIcons();
    }

    function bindGeneralSettings() {
      const root = document.getElementById('general-settings-root');
      if (!root || root.dataset.bound === 'true') return;
      root.dataset.bound = 'true';

      document.getElementById('general-font-size-range')?.addEventListener('input', function(event) {
        saveGeneralSettings({ message_font_size: String(event.target.value) });
      });

      root.addEventListener('click', function(event) {
        const themeButton = event.target.closest('button[data-theme]');
        if (themeButton) {
          saveGeneralSettings({ theme: themeButton.dataset.theme });
          toast('主题已更新');
          return;
        }
        const timeButton = event.target.closest('button[data-time-format]');
        if (timeButton) {
          saveGeneralSettings({ time_format: timeButton.dataset.timeFormat });
          toast(timeButton.dataset.timeFormat === '12h' ? '12小时制' : '24小时制');
          if (window.refreshAllTimeFormats) window.refreshAllTimeFormats();
          if (window.renderChatList) window.renderChatList();
          if (window.renderMessages) window.renderMessages();
          if (typeof window.renderAiMessages === 'function') window.renderAiMessages();
          if (window.activeChatId && window.conversationsById && window.conversationsById[window.activeChatId] && window.updateHeaderPresence) {
            window.updateHeaderPresence(window.conversationsById[window.activeChatId]);
          }
          return;
        }
        const wallpaperButton = event.target.closest('button[data-wallpaper]');
        if (wallpaperButton) {
          saveGeneralSettings({ wallpaper: wallpaperButton.dataset.wallpaper });
          toast('聊天壁纸已更新');
          return;
        }
        const action = event.target.closest('button[data-action]')?.dataset.action;
        if (action === 'power-saving') {
          const current = loadGeneralSettings();
          saveGeneralSettings({ power_saving: !current.power_saving, reduce_motion: !current.power_saving });
          toast(!current.power_saving ? '省电模式已启用' : '省电模式已停用');
        }
        if (action === 'wallpaper') {
          const strip = root.querySelector('.wallpaper-strip');
          if (strip) {
            strip.scrollIntoView({ behavior: 'smooth', block: 'center' });
            strip.style.outline = '2px solid var(--tg-blue, #3390ec)';
            strip.style.outlineOffset = '4px';
            strip.style.borderRadius = '16px';
            setTimeout(function() { strip.style.outline = ''; }, 900);
          }
          toast('请在下方选择聊天壁纸');
        }
      });
    }

    window.refreshGeneralSettings = function() {
      bindGeneralSettings();
      applyGeneralSettingsUI(loadGeneralSettings());
      loadGeneralSettingsFromServer().catch(function() {});
    };

    bindGeneralSettings();
    applyGeneralSettingsUI(loadGeneralSettings());
    loadGeneralSettingsFromServer().catch(function() {});
  })();
