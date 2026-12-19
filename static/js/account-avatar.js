/* V011 account-menu avatar adapter. Disabled unless the mounted root opts in. */
(function () {
  'use strict';

  const state = {
    root: null,
    lease: 0,
    version: -1,
    profile: null,
    image: null,
    destroyed: false,
    suspended: false,
    ended: false,
    generation: -1,
  };

  function rootForMenu() {
    const roots = document.querySelectorAll('#main-menu-dropdown .main-menu-account-area [data-profile-slot="menu"]');
    return roots.length === 1 ? roots[0] : null;
  }

  function enabled(root) {
    return root?.dataset.avatarComponent === 'v011';
  }

  function currentOwner(root) {
    const owner = root?.dataset.profileOwner;
    const current = typeof myUserId !== 'undefined' ? myUserId : null;
    return owner && current != null && String(owner) === String(current);
  }

  function initials(profile) {
    return typeof profile?.initials === 'string' && profile.initials ? profile.initials : '?';
  }

  function color(profile) {
    return /^#[0-9a-fA-F]{6}$/.test(profile?.avatar_color || '')
      ? profile.avatar_color : '#5c6bc0';
  }

  function cancelImage() {
    if (state.image) {
      state.image.onload = null;
      state.image.onerror = null;
      state.image = null;
    }
  }

  function contents(root) {
    return root ? [...root.querySelectorAll(':scope > [data-profile-content]')] : [];
  }

  function clearContent(root, profile) {
    if (!root) return;
    cancelImage();
    for (const node of contents(root).slice(1)) node.remove();
    const previous = contents(root)[0];
    const fallback = previous?.localName === 'span' ? previous : document.createElement('span');
    fallback.setAttribute('data-profile-content', '');
    fallback.className = 'settings-template-avatar-fallback';
    fallback.textContent = initials(profile);
    if (previous !== fallback) previous?.replaceWith(fallback);
    if (!previous) root.prepend(fallback);
    root.style.backgroundColor = color(profile);
    root.dataset.avatarRevision = String(Number.isSafeInteger(profile?.avatar_revision)
      ? profile.avatar_revision : 0);
  }

  function commitImage(root, profile, url, token, imageNode) {
    if (state.destroyed || token !== state.lease || state.root !== root || !currentOwner(root)) return;
    const previous = contents(root)[0];
    const image = imageNode || (previous?.localName === 'img' ? previous : document.createElement('img'));
    image.setAttribute('data-profile-content', '');
    image.className = 'w-full h-full object-cover';
    image.alt = profile.display_name;
    image.src = url;
    if (previous !== image) previous?.replaceWith(image);
    if (!previous || image.parentNode !== root) root.prepend(image);
    root.style.backgroundColor = 'transparent';
    root.dataset.avatarRevision = String(profile.avatar_revision);
  }

  function render(profile) {
    const root = state.root;
    if (!root || !enabled(root) || !currentOwner(root)) return false;
    const url = typeof profile.avatar === 'string' ? profile.avatar : '';
    const token = ++state.lease;
    state.profile = profile;
    state.version = profile.avatar_revision;
    clearContent(root, { ...profile, avatar: '' });
    if (!url) return true;
    const image = new Image();
    state.image = image;
    image.onload = () => {
      if (state.image === image) state.image = null;
      commitImage(root, profile, url, token);
    };
    image.onerror = () => {
      if (state.image === image) state.image = null;
      if (token === state.lease) clearContent(root, profile);
    };
    image.src = url;
    // Keep the existing synchronous update contract. The node is already
    // lease-bound, and onerror still replaces it with the safe fallback.
    commitImage(root, profile, url, token, image);
    return true;
  }

  function mount() {
    const root = rootForMenu();
    if (!root || !enabled(root)) {
      if (state.root) neutralize();
      return false;
    }
    if (state.root !== root) {
      state.lease++;
      cancelImage();
      state.root = root;
      state.destroyed = false;
      state.version = Number(root.dataset.avatarRevision || -1);
    }
    if (!currentOwner(root)) {
      neutralize();
      return false;
    }
    return true;
  }

  function apply(profile, generation) {
    if (!mount() || !profile || typeof profile !== 'object') return false;
    if (state.destroyed || state.suspended || state.ended) return false;
    if (!currentOwner(state.root)) {
      neutralize();
      return false;
    }
    if (generation != null && (!Number.isFinite(Number(generation))
        || (state.generation >= 0 && Number(generation) < state.generation))) return false;
    if (generation != null) state.generation = Number(generation);
    if (String(profile.user_id) !== String(state.root.dataset.profileOwner)
        || !Number.isSafeInteger(profile.avatar_revision)
        || typeof profile.display_name !== 'string'
        || typeof profile.initials !== 'string'
        || typeof profile.avatar_color !== 'string'
        || typeof profile.avatar !== 'string') {
      neutralize();
      return false;
    }
    if (profile.avatar_revision < state.version) return false;
    if (profile.avatar_revision === state.version && state.profile
        && state.profile.avatar === profile.avatar
        && state.profile.display_name === profile.display_name) return true;
    return render(profile);
  }

  function destroy(permanent = false) {
    state.lease++;
    cancelImage();
    if (state.root) clearContent(state.root, state.profile || {});
    state.root = null;
    state.profile = null;
    state.version = -1;
    state.destroyed = true;
    state.suspended = true;
    state.ended = permanent;
  }

  function neutralize() {
    state.lease++;
    cancelImage();
    if (state.root) clearContent(state.root, state.profile || {});
    state.profile = null;
    state.version = -1;
    state.suspended = true;
  }

  function resume() {
    if (state.ended) return false;
    state.suspended = false;
    state.destroyed = false;
    return mount();
  }

  window.iChatAccountAvatar = Object.freeze({ mount, apply, destroy, neutralize, state });
  window.addEventListener('pagehide', () => destroy(false), { capture: true });
  window.addEventListener('ichat:session-leaving', neutralize);
  window.addEventListener('ichat:session-ended', () => destroy(true));
  window.addEventListener('ichat:account-switching', neutralize);
  window.addEventListener('ichat:session-kept', resume);
  window.addEventListener('pageshow', event => {
    if (event.persisted) resume();
  });
  window.addEventListener('ichat:profile-restored', () => {
    if (typeof window.profileLoginCurrent === 'function' && !window.profileLoginCurrent()) return;
    if (!currentOwner(rootForMenu())) return;
    state.ended = false;
    resume();
  });
}());
