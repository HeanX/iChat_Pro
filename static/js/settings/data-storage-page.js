// Extracted from templates/pages/data_storage.html (M5 template modularization)
  (function() {
    const SETTINGS_URL = '/api/storage/settings/';
    const STATS_URL = '/api/storage/stats/';
    const CLEAR_URL = '/api/storage/clear/';
    const RETENTION_VALUES = [0, 7, 30, 90, 365];
    const RETENTION_LABELS = ['关闭', '1 周', '1个月', '3个月', '1年'];
    const CACHE_LIMIT_VALUES = [0, 50, 100, 200, 500, 1024];
    let storageSettings = null;
    let toastTimer = null;

    function csrfToken() {
      if (typeof getCookie === 'function') return getCookie('csrftoken') || '';
      const match = document.cookie.match(/(?:^|; )csrftoken=([^;]+)/);
      return match ? decodeURIComponent(match[1]) : '';
    }

    function showStorageToast(text) {
      if (window.showToast) {
        window.showToast(text);
        return;
      }
      const toast = document.getElementById('storage-toast');
      if (!toast) return;
      toast.textContent = text;
      toast.classList.add('is-visible');
      clearTimeout(toastTimer);
      toastTimer = setTimeout(function() {
        toast.classList.remove('is-visible');
      }, 1800);
    }

    function formatBytes(bytes) {
      const value = Number(bytes || 0);
      if (value < 1024) return value + ' B';
      if (value < 1024 * 1024) return Math.round(value / 1024) + ' KB';
      if (value < 1024 * 1024 * 1024) return (value / 1024 / 1024).toFixed(value >= 10 * 1024 * 1024 ? 0 : 1) + ' MB';
      return (value / 1024 / 1024 / 1024).toFixed(1) + ' GB';
    }

    function setText(id, text) {
      const el = document.getElementById(id);
      if (el) el.textContent = text;
    }

    function statusFromAuto(settings, type) {
      if (!settings.auto_download_enabled) return '已关闭';
      const networks = Object.values(settings.auto_download || {});
      const enabled = networks.some(function(item) {
        return type === 'files' ? Number(item.files || 0) > 0 : Boolean(item[type]);
      });
      if (!enabled) return '已关闭';
      if (type === 'files') {
        const limit = Number((settings.file_size_limit_mb || {}).files || 3);
        return '在所有对话中不超过 ' + limit.toFixed(1) + ' MB';
      }
      return '在所有对话中开启';
    }

    function syncRangeUi(settings) {
      const retention = Number(settings.cache_retention_days ?? 7);
      const retentionIndex = Math.max(0, RETENTION_VALUES.indexOf(retention));
      const retentionRange = document.getElementById('storage-retention-range');
      if (retentionRange) retentionRange.value = String(retentionIndex);
      setText('storage-retention-label', RETENTION_LABELS[retentionIndex] || '1 周');

      const limit = Number(settings.cache_max_size_mb || 0);
      const limitIndex = Math.max(0, CACHE_LIMIT_VALUES.indexOf(limit));
      const limitRange = document.getElementById('storage-cache-limit-range');
      if (limitRange) limitRange.value = String(limitIndex);
      setText('storage-cache-limit-label', limit === 0 ? 'Auto' : formatBytes(limit * 1024 * 1024));
    }

    function applySettings(settings) {
      storageSettings = settings;
      const toggle = document.getElementById('storage-auto-toggle');
      const check = toggle ? toggle.querySelector('.storage-check') : null;
      const enabled = Boolean(settings.auto_download_enabled);
      if (toggle) toggle.setAttribute('aria-checked', enabled ? 'true' : 'false');
      if (check) check.setAttribute('aria-checked', enabled ? 'true' : 'false');
      setText('storage-photo-status', statusFromAuto(settings, 'photos'));
      setText('storage-video-status', statusFromAuto(settings, 'videos'));
      setText('storage-file-status', statusFromAuto(settings, 'files'));
      syncRangeUi(settings);
    }

    function renderStats(stats) {
      const categories = stats.categories || {};
      setText('storage-total-size', formatBytes(stats.total_bytes || 0));
      setText('storage-images-size', formatBytes((categories.images || {}).size_bytes));
      setText('storage-videos-size', formatBytes((categories.videos || {}).size_bytes));
      setText('storage-stickers-size', formatBytes((categories.stickers || {}).size_bytes));
      setText('storage-other-size', formatBytes((categories.other || {}).size_bytes));
      setText('storage-video-stream-size', formatBytes((categories.video_stream_chunks || {}).size_bytes));
    }

    function settingsPayloadFromUi() {
      const enabled = Boolean(storageSettings && storageSettings.auto_download_enabled);
      const fileLimit = Number(((storageSettings || {}).file_size_limit_mb || {}).files || 3);
      const range = document.getElementById('storage-retention-range');
      const limitRange = document.getElementById('storage-cache-limit-range');
      const retentionDays = RETENTION_VALUES[Number(range ? range.value : 1)] ?? 7;
      const limitMb = CACHE_LIMIT_VALUES[Number(limitRange ? limitRange.value : 0)] ?? 0;
      return {
        auto_download_enabled: enabled,
        auto_download: {
          mobile_data: { photos: enabled, videos: enabled, files: enabled ? fileLimit : 0 },
          wifi: { photos: enabled, videos: enabled, files: enabled ? fileLimit : 0 },
          roaming: { photos: enabled, videos: enabled, files: enabled ? fileLimit : 0 }
        },
        file_size_limit_mb: {
          photos: Number(((storageSettings || {}).file_size_limit_mb || {}).photos || 10),
          videos: Number(((storageSettings || {}).file_size_limit_mb || {}).videos || 50),
          files: fileLimit
        },
        cache_retention_days: retentionDays,
        cache_max_size_mb: limitMb
      };
    }

    function autoDownloadForState(enabled) {
      const fileLimit = Number(((storageSettings || {}).file_size_limit_mb || {}).files || 3);
      return {
        mobile_data: { photos: enabled, videos: enabled, files: enabled ? fileLimit : 0 },
        wifi: { photos: enabled, videos: enabled, files: enabled ? fileLimit : 0 },
        roaming: { photos: enabled, videos: enabled, files: enabled ? fileLimit : 0 }
      };
    }

    async function saveSettings(partial) {
      const next = Object.assign({}, settingsPayloadFromUi(), partial || {});
      const response = await fetch(SETTINGS_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRFToken': csrfToken()
        },
        body: JSON.stringify(next)
      });
      if (!response.ok) throw new Error('Failed to save storage settings');
      const data = await response.json();
      applySettings(data.settings);
      return data.settings;
    }

    async function loadSettingsAndStats() {
      const [settingsResponse, statsResponse] = await Promise.all([
        fetch(SETTINGS_URL, { headers: { 'X-CSRFToken': csrfToken() } }),
        fetch(STATS_URL, { headers: { 'X-CSRFToken': csrfToken() } })
      ]);
      if (settingsResponse.ok) {
        const settingsData = await settingsResponse.json();
        applySettings(settingsData.settings || {});
      }
      if (statsResponse.ok) {
        const statsData = await statsResponse.json();
        renderStats(statsData);
      }
      if (window.lucide) window.lucide.createIcons();
    }

    async function clearStorage(target) {
      const categories = target === 'cached_files'
        ? ['images', 'videos', 'stickers', 'other']
        : [target];
      const response = await fetch(CLEAR_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRFToken': csrfToken()
        },
        body: JSON.stringify({ categories })
      });
      if (!response.ok) throw new Error('Failed to clear storage cache');
      const data = await response.json();
      if (data.stats) renderStats(data.stats);
      showStorageToast(target === 'all' ? '缓存已全部清理' : '缓存已清理');
    }

    async function resetAutoDownload() {
      const defaults = {
        auto_download_enabled: true,
        auto_download: {
          mobile_data: { photos: true, videos: true, files: 3 },
          wifi: { photos: true, videos: true, files: 3 },
          roaming: { photos: true, videos: true, files: 3 }
        },
        file_size_limit_mb: { photos: 10, videos: 50, files: 3 }
      };
      await saveSettings(defaults);
      showStorageToast('自动下载设置已重置');
    }

    function bindStorageEvents() {
      const root = document.getElementById('data-storage-settings');
      if (!root || root.dataset.bound === 'true') return;
      root.dataset.bound = 'true';

      document.getElementById('storage-auto-toggle')?.addEventListener('click', async function() {
        const enabled = !Boolean(storageSettings && storageSettings.auto_download_enabled);
        try {
          await saveSettings({
            auto_download_enabled: enabled,
            auto_download: autoDownloadForState(enabled)
          });
          showStorageToast(enabled ? '已启用自动下载' : '已关闭自动下载');
        } catch (error) {
          showStorageToast('保存失败');
        }
      });

      document.getElementById('storage-reset-auto')?.addEventListener('click', function() {
        resetAutoDownload().catch(function() { showStorageToast('重置失败'); });
      });

      document.getElementById('storage-retention-range')?.addEventListener('input', function(event) {
        setText('storage-retention-label', RETENTION_LABELS[Number(event.target.value)] || '1 周');
      });
      document.getElementById('storage-cache-limit-range')?.addEventListener('input', function(event) {
        const mb = CACHE_LIMIT_VALUES[Number(event.target.value)] || 0;
        setText('storage-cache-limit-label', mb === 0 ? 'Auto' : formatBytes(mb * 1024 * 1024));
      });
      document.getElementById('storage-retention-range')?.addEventListener('change', function() {
        saveSettings().catch(function() { showStorageToast('保存失败'); });
      });
      document.getElementById('storage-cache-limit-range')?.addEventListener('change', function() {
        saveSettings().catch(function() { showStorageToast('保存失败'); });
      });

      root.querySelectorAll('[data-clear]').forEach(function(button) {
        button.addEventListener('click', function() {
          const target = button.dataset.clear;
          clearStorage(target).catch(function() { showStorageToast('清理失败'); });
        });
      });
    }

    window.renderStorageUsage = function() {
      bindStorageEvents();
      return loadSettingsAndStats().catch(function(error) {
        console.warn('[Storage]', error);
        showStorageToast('数据与存储加载失败');
      });
    };

    bindStorageEvents();
    window.renderStorageUsage();
  })();
