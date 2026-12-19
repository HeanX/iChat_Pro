// The selecting chat document owns the file and the R1-D ticket. History only
// describes a transition. A restored URL cannot recreate either capability.
(() => {
  'use strict';
  let active;
  let unresolved;
  async function reconcile(ticket) {
    const result = await profileCommands.inspect(ticket, true);
    if (result.state === 'committed') await readCommitted(active, ticket);
    else profileCommands.retireAvatar(ticket, result);
    unresolved = null;
  }

  window.recoverAvatarReceipt = async () => {
    if (!unresolved) return;
    try {
      await reconcile(unresolved);
    } catch {
      throw Error('暂时无法核对上次头像保存结果，请稍后重试');
    }
  };
  let leaving = false;
  let returnUrl = location.href;
  let returnState = history.state;
  const login = document.cookie.split(';').map(s => s.trim()).find(s => s.startsWith('csrftoken='));
  const vaultOpen = () => document.getElementById('key-vault-dialog')?.open;
  const owned = edit => active === edit && !edit.closed && !leaving && isProfileOwnerCurrent() &&
    edit.generation === profileGeneration && !!login && document.cookie.split(';').some(s => s.trim() === login);
  const editorPath = '/profile/avatar/edit/';

  // A POST body is never display authority. Closing and normal completion
  // share one read, including the race where cancellation loses to commit.
  function readCommitted(edit, ticket) {
    if (!edit) edit = {generation:profileGeneration, recovery:true};
    if (!edit.read) edit.read = (async () => {
      const response = await fetch('/api/profile/me/', {
        cache:'no-store', redirect:'error', signal:AbortSignal.timeout(30000),
        headers:{'X-Avatar-Receipt':ticket, 'X-Profile-Document':profileCommands.proof(),
          'X-iChat-E2EE-Cap':'v3'}
      });
      if (!response.ok) throw Error();
      const data = await response.json();
      if ((edit.recovery ? !!active : active !== edit) || leaving || !document.cookie.split(';').some(s => s.trim() === login) ||
          !data.document || data.operation !== 'avatar' || data.state !== 'committed' ||
          !syncProfileUi(data.profile, edit.generation)) throw Error();
      profileCommands.complete(data.document);
      edit.done = true;
    })().catch(error => {
      edit.read = null;
      throw error;
    });
    return edit.read;
  }

  function release(edit) {
    if (active !== edit) return;
    active = null;
    profileSaving = false;
  }

  function finish(edit, message = '', popped = false, departing = false) {
    if (edit.closed) return;
    edit.closed = true;
    clearTimeout(edit.timer);
    edit.listeners.abort();
    if (edit.source) URL.revokeObjectURL(edit.source);
    edit.dialog.close();
    edit.dialog.remove();
    if (!departing && !vaultOpen()) {
      edit.focus?.focus({preventScroll:true});
      window.scrollTo(edit.x, edit.y);
    }
    if (!popped && !departing && history.state?.avatarEdit && edit.pushed) {
      history.back();
    }
    if (message && !departing) profileToast(message);
    if (edit.done) return release(edit);
    // Closing during begin must also retire the late ticket. Never cancel a
    // later edit through the shared profile command holder.
    edit.settled = edit.ready.then(async ticket => {
      unresolved = ticket;
      if (edit.read) {
        await edit.read;
        unresolved = null;
      } else if (departing) {
        const result = await profileCommands.inspect(ticket, true);
        if (result.state !== 'committed') {
          profileCommands.retireAvatar(ticket, result);
          unresolved = null;
        }
      } else {
        await reconcile(ticket);
      }
    }).catch(() => {
      if (!departing && edit.sent) profileToast('暂时无法确认头像，请核对登录状态后再试');
    }).finally(() => release(edit));
  }

  async function save(edit, image, circle) {
    if (vaultOpen() || edit.saving) return;
    if (!owned(edit)) return finish(edit, '登录状态已变化，请重新登录');
    edit.saving = true;
    const button = edit.dialog.querySelector('#ae-confirm-btn');
    button.disabled = true;
    button.classList.add('is-loading');
    const report = edit.dialog.querySelector('output');
    report.textContent = '正在确认头像';
    try {
      const ticket = await edit.ready;
      if (!owned(edit)) return;
      if (!edit.sent) {
        edit.sent = true;
        try {
          await fetch('/api/profile/avatar/crop/', {
            method:'POST', redirect:'error', cache:'no-store', signal:AbortSignal.any([edit.listeners.signal, AbortSignal.timeout(30000)]),
            headers:{'X-CSRFToken':getProfileCsrfToken(), 'X-Profile-Command':ticket,
              'X-Profile-Document':profileCommands.proof(), 'X-iChat-E2EE-Cap':'v3'},
            body:new URLSearchParams({cropped_data:image, is_circle:circle ? '1' : '0'})
          });
        } catch { /* Resolve an unknown outcome with the same command. */ }
      }
      if (!owned(edit)) return;
      let status = await profileCommands.inspect(ticket);
      if (!owned(edit)) return;
      if (status.state === 'pending') status = await profileCommands.inspect(ticket, true);
      if (!owned(edit)) return;
      if (status.state === 'processing') throw Error();
      if (status.state !== 'committed') {
        profileCommands.retireAvatar(ticket, status);
        edit.done = true;
        return finish(edit, '头像未保存，请重新选择图片');
      }
      await readCommitted(edit, ticket);
      finish(edit, '头像已更新');
    } catch {
      if (!owned(edit)) return;
      report.textContent = '结果待确认，再次点击仅查询状态';
      button.disabled = false;
      button.classList.remove('is-loading');
      edit.saving = false;
    }
  }

  window.openAvatarEditor = async input => {
    const file = input.files?.[0];
    input.value = '';
    if (!file || history.state?.avatarEdit || gate || active || profileSaving || leaving || vaultOpen() || !isProfileOwnerCurrent()) return;
    if (unresolved) {
      profileSaving = true;
      try {
        await window.recoverAvatarReceipt();
      } catch (error) {
        profileToast(error.message);
        return;
      } finally {
        profileSaving = false;
      }
      if (leaving || vaultOpen() || !isProfileOwnerCurrent()) return;
    }
    const dialog = document.getElementById('avatar-editor-template').content.firstElementChild.cloneNode(true);
    const edit = {
      dialog, listeners:new AbortController(), generation:++profileGeneration,
      focus:document.querySelector('[data-profile-slot="editor"]'),
      x:scrollX, y:scrollY
    };
    active = edit;
    profileSaving = true;
    edit.ready = profileCommands.begin('avatar');
    edit.timer = setTimeout(() => finish(edit, '编辑已超时，请重新选择图片'), 600000);
    try {
      document.body.append(dialog);
      dialog.addEventListener('cancel', event => {
        event.preventDefault();
        if (!vaultOpen()) finish(edit);
      });
      dialog.querySelector('#ae-close-btn').onclick = () => {
        if (!vaultOpen()) finish(edit);
      };
      // Reserve Back before the first visible frame, even while begin or
      // status is pending. The crop URL itself requires a verified ticket.
      returnUrl = location.href;
      returnState = history.state;
      history.pushState({avatarEdit:true}, '', returnUrl);
      edit.pushed = true;
      dialog.showModal();
      lucide.createIcons();
      const ticket = await edit.ready;
      if (edit.closed) return;
      const status = await profileCommands.inspect(ticket);
      if (status.state !== 'pending') return finish(edit, '本次编辑已过期');
      if (!owned(edit) || vaultOpen()) return finish(edit, '请重新确认登录状态');
      history.replaceState({avatarEdit:true}, '', editorPath);
      edit.source = URL.createObjectURL(file);
      mountAvatarCropper(dialog, edit.source, edit.listeners.signal,
        message => finish(edit, message), (image, circle) => save(edit, image, circle));
    } catch {
      finish(edit, '无法开始编辑，请核对登录状态并重试');
    }
  };

  window.closeActiveAvatarEditor = () => {
    if (!active || active.closed) return !!history.state?.avatarEdit;
    if (!vaultOpen()) finish(active);
    return true;
  };
  window.addEventListener('keydown', event => {
    if (!active || active.closed || vaultOpen()) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopImmediatePropagation();
      finish(active);
    } else if (event.key === 'Enter' && event.target === active.dialog) {
      event.preventDefault();
      active.dialog.querySelector('#ae-confirm-btn').click();
    }
  }, true);
  window.addEventListener('popstate', () => {
    if (active && !active.closed) {
      if (vaultOpen()) {
        history.pushState({avatarEdit:true}, '', active.source ? editorPath : returnUrl);
        return;
      }
      finish(active, '', true);
    } else if (history.state?.avatarEdit) {
      history.replaceState(returnState, '', returnUrl);
    }
  });
  window.addEventListener('focus', () => {
    if (active && !owned(active)) finish(active, '登录状态已变化，请重新登录');
  });
  let gate, suspended, epoch = 0;
  function freeze() {
    if (gate) return;
    document.documentElement.setAttribute('data-avatar-frozen', '');
    gate = document.createElement('dialog');
    gate.id = 'avatar-restore';
    gate.innerHTML = '<p role="status">正在核对登录状态</p><button hidden>重试</button><button hidden>重新加载</button>';
    gate.addEventListener('cancel', event => event.preventDefault());
    const [retry, reload] = gate.querySelectorAll('button');
    retry.onclick = restore;
    reload.onclick = () => location.reload();
    document.body.append(gate);
    gate.showModal();
  }

  async function restore() {
    const attempt = ++epoch;
    const [retry, reload] = gate.querySelectorAll('button');
    retry.hidden = reload.hidden = true;
    try {
      await suspended;
      if (attempt !== epoch) return;
      if (profileSaving || leaving || !isProfileOwnerCurrent()) throw Error();
      await window.recoverAvatarReceipt();
      const result = await profileCommands.restore();
      if (attempt !== epoch) return;
      if (!result.restored || leaving || !isProfileOwnerCurrent() ||
          !document.cookie.split(';').some(s => s.trim() === login)) throw Error();
      document.documentElement.removeAttribute('data-avatar-frozen');
      gate.close();
      gate.remove();
      gate = null;
      window.dispatchEvent(new Event('ichat:profile-restored'));
    } catch {
      if (attempt !== epoch) return;
      gate.querySelector('p').textContent = '登录状态或资料待确认。重新加载会丢失未保存的输入。';
      retry.hidden = reload.hidden = false;
      retry.focus();
    }
  }

  window.addEventListener('pagehide', event => {
    epoch++;
    if (event.persisted) freeze();
    const edit = active;
    if (edit) finish(edit, '', true, true);
    suspended = edit?.settled;
  });
  window.addEventListener('pageshow', event => {
    if (!event.persisted) return;
    freeze();
    if (history.state?.avatarEdit) history.replaceState(returnState, '', returnUrl);
    restore();
  });
  window.addEventListener('ichat:session-leaving', () => {
    leaving = true;
    if (active) finish(active);
  });
  window.addEventListener('ichat:session-kept', () => { leaving = false; });
  window.addEventListener('ichat:session-ended', () => {
    leaving = true;
    if (active) finish(active, '', true, true);
  });
})();
