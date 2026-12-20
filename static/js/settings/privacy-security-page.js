// Extracted from templates/pages/privacy_security.html (M5 template modularization)
  (function() {
    const SETTINGS_URL = '/api/privacy/settings/';
    const BLOCKED_URL = '/api/privacy/blocked/';
    const UNBLOCK_URL = '/api/privacy/unblock/';
    const DELETE_ACCOUNT_URL = '/api/privacy/delete-account/';
    let privacySettings = {};
    let detailField = null;
    let toastTimer = null;

    const DETAIL_CONFIG = {
      last_seen_visibility: {
        title: '最后上线时间',
        question: '谁可以看到您最后上线的时间?',
        help: '注意：如果对方没有和你分享他们的最近在线时间，则你只能看到大致的时间段，如最近，一周内，一个月内等。',
        options: ['everyone', 'contacts', 'nobody'],
        exception: '从不分享给'
      },
      phone_number_visibility: { title: '手机号码', question: '谁可以看见我的手机号码?', options: ['everyone', 'contacts', 'nobody'], exception: '从不分享给' },
      profile_photo_visibility: { title: '头像', question: '谁能看见我的头像?', options: ['everyone', 'contacts', 'nobody'], exception: '从不分享给' },
      bio_visibility: { title: '个人简介', question: '谁可以看到我的个人简介?', options: ['everyone', 'contacts', 'nobody'], exception: '从不分享给' },
      who_can_add_me_to_groups: { title: '邀请', question: '谁可以邀请我?', options: ['everyone', 'contacts', 'nobody'], exception: '始终允许' },
      birthday_visibility: { title: 'Birthday', question: 'Who can see my birthday?', options: ['everyone', 'contacts', 'nobody'], exception: '从不分享给' },
      who_can_send_messages: { title: '消息', question: '谁可以给我发消息?', options: ['everyone', 'contacts'], exception: '始终允许' },
    };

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
      const el = document.getElementById('privacy-toast');
      if (!el) return;
      el.textContent = text;
      el.classList.add('is-visible');
      clearTimeout(toastTimer);
      toastTimer = setTimeout(function() { el.classList.remove('is-visible'); }, 1800);
    }

    function visibilityLabel(value) {
      if (value === 'everyone') return '所有人';
      if (value === 'contacts') return '我的联系人';
      if (value === 'nobody') return '无';
      return '未设置';
    }

    function autoDeleteLabel(days) {
      const value = Number(days || 0);
      if (value === 0) return '关闭';
      if (value === 1) return '1 天';
      if (value === 7) return '7 天';
      if (value === 30) return '30 天';
      return value + ' 天';
    }

    function setText(id, value) {
      const el = document.getElementById(id);
      if (el) el.textContent = value;
    }

    function applyPrivacySettings(settings) {
      privacySettings = settings || {};
      // Only implemented, server-enforced settings are rendered.  The API
      // response lists unimplemented_fields; those options stay hidden.
      Object.keys(DETAIL_CONFIG).forEach(function(field) {
        setText('privacy-summary-' + field, visibilityLabel(privacySettings[field]));
      });
      const readTimer = document.getElementById('privacy-read-timer');
      readTimer.value = String(privacySettings.self_destruct_seconds ?? 0);
      readTimer.disabled = false;
      setText('privacy-summary-auto_delete_messages_days', autoDeleteLabel(privacySettings.auto_delete_messages_days));
    }

    async function loadPrivacySettings() {
      const response = await fetch(SETTINGS_URL, { headers: { 'X-CSRFToken': csrfToken() } });
      if (!response.ok) throw new Error('privacy settings load failed');
      const data = await response.json();
      applyPrivacySettings(data.settings);
    }

    async function savePrivacy(partial) {
      const response = await fetch(SETTINGS_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRFToken': csrfToken() },
        body: JSON.stringify(partial)
      });
      if (!response.ok) throw new Error('privacy settings save failed');
      const data = await response.json();
      applyPrivacySettings(data.settings);
      return data.settings;
    }

    function openDetail(field) {
      detailField = field;
      const config = DETAIL_CONFIG[field];
      if (!config) return;
      document.getElementById('privacy-main-view')?.classList.remove('is-active');
      document.getElementById('privacy-detail-view')?.classList.add('is-active');
      setText('privacy-detail-title', config.title);
      setText('privacy-detail-question', config.question);
      setText('privacy-detail-help', config.help || '这些设置会影响其他用户与您互动时看到的信息。');
      document.querySelectorAll('#privacy-detail-view [data-option]').forEach(function(row) {
        const option = row.dataset.option;
        row.hidden = config.options.indexOf(option) === -1;
        row.classList.toggle('is-selected', privacySettings[field] === option);
      });
      if (window.lucide) window.lucide.createIcons();
    }

    function closeDetail() {
      detailField = null;
      document.getElementById('privacy-detail-view')?.classList.remove('is-active');
      document.getElementById('privacy-main-view')?.classList.add('is-active');
    }

    async function loadBlockedUsers() {
      const response = await fetch(BLOCKED_URL, { headers: { 'X-CSRFToken': csrfToken() } });
      if (!response.ok) return;
      const data = await response.json();
      const users = data.blocked_users || [];
      setText('privacy-blocked-count', users.length ? String(users.length) : '无');
      const list = document.getElementById('privacy-blocked-list');
      if (!list) return;
      if (!users.length) {
        list.innerHTML = '<p class="privacy-subtitle" style="text-align:center;padding:24px 0;">无已拉黑用户</p>';
        return;
      }
      list.innerHTML = users.map(function(user) {
        const name = user.nickname || user.username;
        return '<div class="privacy-row" style="grid-template-columns:1fr auto;">'
          + '<span><span class="privacy-title">' + escapeHtml(name) + '</span><span class="privacy-subtitle">@' + escapeHtml(user.username) + '</span></span>'
          + '<button type="button" class="storage-action" data-unblock="' + user.id + '">解除</button>'
          + '</div>';
      }).join('');
    }

    function escapeHtml(text) {
      return String(text || '').replace(/[&<>"']/g, function(ch) {
        return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch];
      });
    }

    async function unblockUser(userId) {
      const response = await fetch(UNBLOCK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRFToken': csrfToken() },
        body: JSON.stringify({ user_id: Number(userId) })
      });
      if (!response.ok) throw new Error('unblock failed');
      await loadBlockedUsers();
      toast('已解除拉黑');
    }

    function openBlockedModal() {
      const modal = document.getElementById('privacy-blocked-modal');
      if (modal) {
        modal.classList.remove('hidden');
        modal.classList.add('flex');
      }
      loadBlockedUsers().catch(function() { toast('加载黑名单失败'); });
    }

    function closeBlockedModal() {
      const modal = document.getElementById('privacy-blocked-modal');
      if (modal) {
        modal.classList.add('hidden');
        modal.classList.remove('flex');
      }
    }

    async function chooseAutoDelete() {
      const raw = prompt('自动删除消息天数：0=关闭，1、7、30 为常用值', String(privacySettings.auto_delete_messages_days || 0));
      if (raw === null) return;
      const days = Number(raw);
      if (![0, 1, 7, 30].includes(days)) {
        toast('请输入 0、1、7 或 30');
        return;
      }
      await savePrivacy({ auto_delete_messages_days: days });
      toast('自动删除设置已保存');
    }

    async function deleteAccount() {
      if (!confirm('确定要注销当前账号吗？此操作不可撤销。')) return;
      const response = await fetch(DELETE_ACCOUNT_URL, { method: 'POST', headers: { 'X-CSRFToken': csrfToken() } });
      if (!response.ok) throw new Error('delete account failed');
      window.location.href = '/login/';
    }

    function bindPrivacyEvents() {
      const root = document.getElementById('privacy-security-settings');
      if (!root || root.dataset.bound === 'true') return;
      root.dataset.bound = 'true';

      root.querySelector('#privacy-read-timer').addEventListener('change', async function() {
        this.disabled = true;
        try {
          await savePrivacy({ self_destruct_seconds: Number(this.value) });
        } catch (error) {
          this.value = String(privacySettings.self_destruct_seconds ?? 0);
          toast('保存失败');
        } finally {
          this.disabled = false;
        }
      });

      root.addEventListener('click', function(event) {
        const detail = event.target.closest('[data-detail]');
        if (detail) {
          openDetail(detail.dataset.detail);
          return;
        }

        const option = event.target.closest('[data-option]');
        if (option && detailField) {
          const value = option.dataset.option;
          savePrivacy({ [detailField]: value })
            .then(function() {
              openDetail(detailField);
              toast('隐私设置已保存');
            })
            .catch(function() { toast('保存失败'); });
          return;
        }

        const action = event.target.closest('[data-action]')?.dataset.action;
        if (!action) return;
        if (action === 'detail-back') closeDetail();
        if (action === 'blocked') openBlockedModal();
        if (action === 'close-blocked') closeBlockedModal();
        if (action === 'auto-delete') chooseAutoDelete().catch(function() { toast('保存失败'); });
      });

      document.getElementById('privacy-blocked-list')?.addEventListener('click', function(event) {
        const button = event.target.closest('[data-unblock]');
        if (button) unblockUser(button.dataset.unblock).catch(function() { toast('解除失败'); });
      });
    }

    window.refreshPrivacySecurity = function() {
      bindPrivacyEvents();
      return Promise.all([
        loadPrivacySettings(),
        loadBlockedUsers()
      ]).then(function() {
        if (window.lucide) window.lucide.createIcons();
      }).catch(function(error) {
        console.warn('[Privacy]', error);
        toast('隐私设置加载失败');
      });
    };

    bindPrivacyEvents();
    window.refreshPrivacySecurity();
  })();
