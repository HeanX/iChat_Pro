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
  const owned = edit => active === edit && !edit.closed && !leaving && !gate && isProfileOwnerCurrent() &&
    Date.now() < edit.deadline && edit.generation === profileGeneration && !!login && document.cookie.split(';').some(s => s.trim() === login);
  const editorPath = '/profile/avatar/edit/';

  const sameLogin = () => !leaving && !!login && isProfileOwnerCurrent() &&
    document.cookie.split(';').some(s => s.trim() === login);
  // A still-mounted sidebar can outlive its authenticated browser session.
  window.profileLoginCurrent = () => !gate && sameLogin();
  let legacyPending = false;
  let legacyReading = false;
  let storageUnavailable = false;
  let legacyRetry = false;

  // Both receipts and old invalidations enter through this single receiver.
  // A revision already printed on the first frame needs no DOM writes.
  async function readProfile(edit, ticket) {
    const generation = profileGeneration;
    const proof = profileCommands.proof();
    const response = await fetch('/api/profile/me/', {
      cache:'no-store', redirect:'error', signal:AbortSignal.timeout(30000),
      headers:{...(ticket ? {'X-Avatar-Receipt':ticket, 'X-Profile-Document':proof}
                          : {'X-Avatar-Refresh':proof}),
        'X-iChat-E2EE-Cap':'v3'}
    });
    if (!response.ok) throw Error();
    const data = await response.json();
    const profile = data?.profile;
    if (!sameLogin() || generation !== profileGeneration || proof !== profileCommands.proof() ||
        typeof data?.document !== 'string' || !data.document || String(profile?.user_id) !== profileOwner ||
        !Number.isSafeInteger(profile.profile_revision) || !Number.isSafeInteger(profile.avatar_revision) ||
        profile.profile_revision < confirmedProfileRevision || profile.avatar_revision < confirmedAvatarRevision)
      throw Error();
    if (ticket) {
      if (!edit.recovery && Date.now() >= edit.deadline) throw Error();
      if ((edit.recovery ? !!active : active !== edit) || edit.generation !== generation ||
          !profileCommands.matchesAvatar(ticket, data)) throw Error();
    } else if (gate || active || profileSaving || unresolved) {
      legacyPending = true;
      return;
    }
    if (profile.profile_revision !== confirmedProfileRevision || profile.avatar_revision !== confirmedAvatarRevision) {
      // Do not rebase a local draft across an overlapping remote edit.
      const form = document.getElementById('profile-edit-form');
      for (const key of ['first_name','last_name','username','bio','birthday']) {
        const input = form.elements.namedItem(key);
        const next = profile[key].replace(/\r\n/g, '\n');
        if (input && input.value !== input.defaultValue && next !== input.defaultValue && next !== input.value)
          throw Error('profile_conflict');
      }
      if (!syncProfileUi(profile, generation)) throw Error();
      confirmedProfileRevision = profile.profile_revision;
      confirmedAvatarRevision = profile.avatar_revision;
    }
    if (ticket) {
      profileCommands.complete(data.document);
      edit.done = true;
    } else {
      profileCommands.refresh(data.document);
    }
  }

  function readCommitted(edit, ticket) {
    if (!edit) edit = {generation:profileGeneration, recovery:true};
    // Claim before issuing a GET. Closing joins the in-flight read. A failed
    // read can be retried but never unlocks another upload of this image.
    if (!edit.read) edit.read = Promise.resolve().then(() => readProfile(edit, ticket))
      .catch(error => {
        edit.read = null;
        throw error;
      });
    return edit.read;
  }

  async function drainLegacy() {
    if (!legacyPending || legacyReading || active || profileSaving || unresolved || gate || !sameLogin()) return;
    legacyReading = true;
    legacyPending = false;
    legacyRetry = false;
    try {
      await readProfile(null, null);
    } catch {
      legacyRetry = true;
      if (!gate && sameLogin()) profileToast('无法刷新个人资料，请核对网络或重新加载');
    } finally {
      legacyReading = false;
      if (legacyPending) drainLegacy();
    }
  }

  function collectLegacy() {
    try {
      sessionStorage.removeItem('ae_pending_image');
      if (sessionStorage.getItem('ae_updated_avatar') !== null) {
        sessionStorage.removeItem('ae_updated_avatar');
        legacyPending = true;
      }
      storageUnavailable = false;
    } catch {
      // No usable storage: never trust a value and never loop on pageshow.
      if (!storageUnavailable) legacyPending = true;
      storageUnavailable = true;
    }
    drainLegacy();
  }
  window.addEventListener('online', () => {
    if (legacyRetry) legacyPending = true;
    drainLegacy();
  });
  window.addEventListener('ichat:profile-idle', drainLegacy);
  window.addEventListener('ichat:profile-restored', collectLegacy);

  function release(edit) {
    if (active !== edit) return;
    active = null;
    profileSaving = false;
    drainLegacy();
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

  async function save(edit, crop, circle) {
    if (vaultOpen() || edit.saving) return;
    if (!owned(edit)) return finish(edit, '登录状态已变化，请重新登录');
    edit.saving = true;
    const button = edit.dialog.querySelector('#ae-confirm-btn');
    button.disabled = true;
    button.classList.add('is-loading');
    const report = edit.dialog.querySelector('output');
    report.textContent = '正在确认头像';
    try {
      if (edit.retry) {
        // Only a deliberate new confirmation after a terminal rejection may
        // start another command. A read retry must not encode the image again.
        edit.retry = false;
        edit.done = false;
        edit.sent = false;
        edit.ready = profileCommands.begin('avatar');
      }
      const ticket = await edit.ready;
      if (!owned(edit)) return;
      if (!edit.sent) {
        let image;
        try {
          image = crop();
        } catch {
          return finish(edit, '无法裁剪，请重新选择图片');
        }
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
        if (status.state === 'expired') return finish(edit, '编辑已超时，请重新选择图片');
        edit.retry = true;
        report.textContent = '头像未保存，点击确认重试';
        button.disabled = false;
        button.classList.remove('is-loading');
        edit.saving = false;
        return;
      }
      await readCommitted(edit, ticket);
      finish(edit, '头像已更新');
    } catch {
      if (!owned(edit)) return;
      if (!edit.sent) return finish(edit, '无法重新确认编辑权限，请重新选择图片');
      report.textContent = '结果待确认，再次点击仅查询状态';
      button.disabled = false;
      button.classList.remove('is-loading');
      edit.saving = false;
    } finally {
      if (!edit.closed && !owned(edit)) finish(edit, '编辑已失效，请重新选择图片');
    }
  }

  window.openAvatarEditor = async input => {
    const file = input.files?.[0];
    input.value = '';
    if (!file || history.state?.avatarEdit || gate || active || profileSaving || vaultOpen() || !sameLogin()) return;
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
      if (gate || vaultOpen() || !sameLogin()) return;
    }
    const dialog = document.getElementById('avatar-editor-template').content.firstElementChild.cloneNode(true);
    const edit = {
      dialog, deadline:Date.now() + 600000, listeners:new AbortController(), generation:++profileGeneration,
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
        message => finish(edit, message), (crop, circle) => save(edit, crop, circle), () => owned(edit));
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
    if (event.key === 'Enter' && (active.saving || event.repeat)) {
      event.preventDefault();
      event.stopImmediatePropagation();
    } else if (event.key === 'Escape') {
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
  document.addEventListener('visibilitychange', () => {
    if (active && !owned(active)) finish(active, '编辑已失效，请重新选择图片');
  });
  window.addEventListener('focus', () => {
    if (active && !owned(active)) finish(active, '登录状态已变化，请重新登录');
  });
  let gate, suspended, awaitingRestore = false, epoch = 0;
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
    awaitingRestore = event.persisted;
    if (awaitingRestore) freeze();
    const edit = active;
    if (edit) finish(edit, '', true, true);
    suspended = edit?.settled;
  });
  window.addEventListener('pageshow', event => {
    if (!event.persisted) return collectLegacy();
    // Only a paired pagehide owns a restoration. A replay cannot hijack
    // the active editor or initiate a second restore.
    if (!gate || !awaitingRestore) return;
    awaitingRestore = false;
    if (history.state?.avatarEdit) history.replaceState(returnState, '', returnUrl);
    restore();
  });
  window.addEventListener('ichat:session-leaving', () => {
    leaving = true;
    profileGeneration++;
    if (active) finish(active);
  });
  window.addEventListener('ichat:session-kept', () => {
    leaving = false;
    drainLegacy();
  });
  window.addEventListener('ichat:session-ended', () => {
    leaving = true;
    profileGeneration++;
    if (active) finish(active, '', true, true);
  });
})();
