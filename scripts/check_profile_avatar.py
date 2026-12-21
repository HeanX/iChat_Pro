"""Exercise legacy profile writes in demo_stage's disposable database and Chromium.

Run python scripts/check_profile_avatar.py --check. No real accounts or remote services.
"""
import os

from playwright.sync_api import sync_playwright

import demo_stage


def check_retry(page):
    """Fail the birthday shortcut, then retry through the normal save button."""
    page.route('**/api/profile/me/', lambda r: r.fulfill(status=400, json={'error': 'sample'}), times=1)
    page.evaluate("""async () => {
        openProfileBirthdayPicker();
        document.querySelector('#birthday-year').value = '2002';
        await saveBirthdayFromModal();
    }""")
    assert page.locator('#profile-birthday-label').inner_text() == '2001-01-01'
    assert page.locator('#profile-birthday-input').input_value() == '2002-01-01'
    page.locator('.profile-edit-save').click()
    page.wait_for_function("document.querySelector('#profile-birthday-label').textContent === '2002-01-01'")


def check_draft(page, image, output, mode):
    page.wait_for_selector('#sidebar-view-group-add-members', state='visible')
    assert page.evaluate('valueBefore === selectedGroupAvatarBase64 && !!valueBefore')
    page.locator('.group-add-member-item:visible').last.click()
    page.locator('#group-add-next-btn').click()
    page.wait_for_selector('#sidebar-view-group-create-final', state='visible')
    page.wait_for_function("document.getElementById('group-avatar-preview').naturalWidth > 0")
    output.mkdir(parents=True, exist_ok=True)
    page.locator('#group-avatar-preview').locator('..').screenshot(path=output / f'{mode}-group.png')
    page.evaluate("""async () => {
        const button = document.getElementById('group-create-submit-btn');
        document.getElementById('group-create-name-input').value = 'Example';
        const original = groupRequest;
        let fail;
        groupRequest = (snapshot, action) => action ? original(snapshot, action)
            : new Promise((_, reject) => { fail = reject; });
        try {
            await groupDraftReady;
            const task = submitCreateGroupForm();
            if (!button.disabled) throw Error('submit unlocked');
            await Promise.resolve();
            if (!fail) throw Error('missing submit');
            for (const type of ['pagehide', 'pageshow'])
                dispatchEvent(new PageTransitionEvent(type, {persisted:true}));
            fail(new Error('simulated failure'));
            await task;
            if (button.disabled || !groupSubmitUnknown) throw Error('missing status check');
            await submitCreateGroupForm();
            if (groupSubmitUnknown || button.disabled) throw Error('cancel did not settle');
        } finally {
            groupRequest = original;
        }
    }""")
    page.evaluate("""() => {
        window.realReader = window.FileReader;
        window.reads = [];
        window.FileReader = class {
            readAsDataURL() { reads.push(this); }
            abort() { this.onabort(); }
        };
    }""")
    field = '#group-avatar-file-input'
    other = image.with_name('other.png')
    other.write_bytes(demo_stage.make_png(160, 160, (80, 120, 240), (60, 70, 180)))
    page.set_input_files(field, other)
    page.locator('#sidebar-view-group-create-final .settings-view-header button').first.click()
    page.locator('#group-add-next-btn').click()
    assert page.evaluate("!!document.getElementById('group-avatar-file-input').files.length")
    page.set_input_files(field, image)
    page.evaluate("""() => {
        reads[1].result = valueBefore;
        reads[1].onload();
        reads[0].result = 'stale';
        reads[0].onload();
        reads[0].onerror();
    }""")
    assert page.evaluate("selectedGroupAvatarBase64 === valueBefore")
    page.set_input_files(field, other)
    page.evaluate('reads[2].onerror()')
    assert page.evaluate("""!selectedGroupAvatarBase64 && groupAvatarFailed &&
        !document.getElementById('group-avatar-file-input').files.length &&
        !document.getElementById('group-avatar-preview').hasAttribute('src')""")
    page.set_input_files(field, image)
    # A fresh group explicitly discards the previous draft.
    page.evaluate("navigateSidebar('groups')")
    page.locator('.groups-sidebar-body [data-ichat-onclick="startGroupCreationFromGroups()"]').click()
    page.evaluate("""() => {
        reads[3].result = 'late';
        reads[3].onload();
        window.FileReader = realReader;
    }""")



def check_ownership(page):
    """Reject ambiguous or replaced roots without interrupting the last valid target."""
    page.evaluate("""() => {
        const menu = document.querySelector('[data-profile-slot=menu]');
        const drawer = document.querySelector('[data-profile-slot=drawer]');
        const clone = menu.cloneNode(true);
        const initial = menu.innerHTML;
        const sample = {...ownerSample, initials: 'Z', avatar: ''};
        const rejected = profileWriteStats.rejected;
        menu.after(clone);
        syncProfileUi(sample);
        if (menu.innerHTML !== initial || clone.innerHTML !== initial ||
            drawer.textContent.trim() !== 'Z') throw Error('ambiguous target');
        menu.remove();
        syncProfileUi(sample);
        if (clone.innerHTML !== initial) throw Error('unregistered replacement');
        clone.replaceWith(menu);
        const owner = menu.dataset.profileOwner;
        menu.dataset.profileOwner = 'other';
        syncProfileUi(sample);
        menu.dataset.profileOwner = owner;
        if (menu.innerHTML !== initial || profileWriteStats.rejected !== rejected + 3)
            throw Error('invalid target not rejected');
        const errors = profileWriteStats.errors;
        const bad = menu.firstElementChild.cloneNode(true);
        menu.append(bad);
        syncProfileUi({...sample, initials: 'Y'});
        bad.remove();
        if (drawer.textContent.trim() !== 'Y' || profileWriteStats.errors !== errors + 1)
            throw Error('failure was not isolated');
        syncProfileUi(ownerSample);
    }""")


def check_v011_ownership(page):
    """V011 menu ownership checks with adapter-safe neutralization."""
    page.evaluate("""() => {
        const menu = document.querySelector('[data-profile-slot=menu]');
        const drawer = document.querySelector('[data-profile-slot=drawer]');
        const initial = menu.innerHTML;
        const sample = {...ownerSample, initials: 'Z', avatar: ''};
        const clone = menu.cloneNode(true);
        menu.after(clone);
        syncProfileUi(sample);
        if (menu.innerHTML === initial || clone.innerHTML !== initial ||
            drawer.textContent.trim() !== 'Z') throw Error('V011 duplicate root was not isolated');
        clone.remove();
        menu.dataset.profileOwner = 'other';
        syncProfileUi(sample);
        if (menu.querySelector('img') || menu.innerHTML === initial)
            throw Error('V011 owner mismatch was not neutralized');
        menu.dataset.profileOwner = String(ownerSample.user_id);
        syncProfileUi(ownerSample);
        if (menu.querySelectorAll(':scope > [data-profile-content]').length !== 1)
            throw Error('V011 menu did not recover to one content node');
    }""")


def check_conflicts(page):
    page.evaluate("""() => {
        const form = document.querySelector('#profile-edit-form');
        const original = profileToast;
        const notices = [];
        profileToast = message => notices.push(message);
        try {
            for (const key of ['birthday', 'first_name', 'last_name', 'username', 'bio']) {
                const input = form.elements.namedItem(key);
                const draft = key === 'birthday' ? '2003-02-03' : 'local_draft';
                const newer = key === 'birthday' ? '2004-02-03' : 'remote_update';
                input.value = draft;
                notices.length = 0;
                syncProfileUi({...ownerSample, [key]: newer});
                if (input.value !== draft || input.defaultValue !== newer || notices.length !== 1)
                    throw Error('unreported conflict: ' + key);
                input.value = newer;
                syncProfileUi(ownerSample);
            }
        } finally {
            profileToast = original;
        }
    }""")


def check_page(page, image, output, mode, with_avatar):
    page.evaluate("""() => {
        backToSidebar();
        navigateSidebar('settings-profile');
        const group = document.querySelector('#group-avatar-preview').parentElement;
        window.groupNodes = [...group.children];
        window.groupChanges = [];
        // The translator can reapply the same title during startup. Ignore only no-op writes.
        const observer = new MutationObserver(records => groupChanges.push(...records.filter(
            r => !(r.target === group && r.attributeName === 'title' && r.oldValue === group.title)
        )));
        observer.observe(group, {childList:true, attributes:true, attributeOldValue:true});
        for (const node of groupNodes.filter(n => n.id)) {
            observer.observe(node, {subtree:true, attributes:true, childList:true, characterData:true});
        }
    }""")
    page.wait_for_selector('#profile-edit-form', state='visible')
    for selected in (False, True):
        if selected:
            page.set_input_files('#group-avatar-file-input', image)
            page.wait_for_function('!!selectedGroupAvatarBase64')
        page.evaluate("""() => {
            groupChanges.length = 0;
            window.fileBefore = document.querySelector('#group-avatar-file-input').files[0];
            window.valueBefore = selectedGroupAvatarBase64;
        }""")
        page.fill('#profile-edit-form [name=bio]', f'sample-{with_avatar}-{selected}')
        with page.expect_response('**/api/profile/me/') as request:
            page.locator('#profile-edit-form .profile-edit-save').click()
        assert request.value.status == 200
        assert bool(request.value.json()['profile']['avatar']) == with_avatar
        page.wait_for_function("!document.querySelector('#profile-edit-form .profile-edit-save').disabled")
        with page.expect_response('**/api/profile/me/') as birthday:
            page.evaluate("""async () => {
                openProfileBirthdayPicker();
                for (const [part, value] of [['day','1'],['month','1'],['year','2001']])
                    document.getElementById('birthday-' + part).value = value;
                await saveBirthdayFromModal();
            }""")
        assert birthday.value.status == 200
        payload = birthday.value.json()['profile']
        assert bool(payload['avatar']) == with_avatar
        assert payload['birthday'] == '2001-01-01'
        page.evaluate("profile => window.ownerSample = {...profile, initials:'S'}", payload)
        page.evaluate("""() => {
            const image = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
            const icon = document.querySelector('#profile-edit-form .profile-edit-avatar-icon');
            const username = document.querySelector('#profile-username-input');
            username.value = 'unsaved_draft';
            for (const avatar of [image, '', image, image, '']) {
                if (!syncProfileUi({...ownerSample, avatar})) throw Error('valid owner rejected');
                const slots = document.querySelectorAll('[data-profile-slot]');
                if (slots.length !== 4 || !icon.isConnected || !icon.children.length)
                    throw Error('overlay or target lost');
                for (const slot of slots) {
                    const nodes = slot.querySelectorAll(':scope > [data-profile-content]');
                    if (nodes.length !== 1 || (avatar ? nodes[0].src !== image : nodes[0].textContent !== 'S'))
                        throw Error('wrong avatar in ' + slot.dataset.profileSlot);
                }
            }
            if (username.value !== 'unsaved_draft') throw Error('draft username changed');
            username.value = username.defaultValue;
            if (syncProfileUi({avatar:image}) || syncProfileUi({...ownerSample,user_id:-1,avatar:image}))
                throw Error('partial or foreign profile accepted');
        }""")
        assert page.evaluate("""() => !groupChanges.length &&
            groupNodes.every(n => n.isConnected) &&
            fileBefore === document.querySelector('#group-avatar-file-input').files[0] &&
            valueBefore === selectedGroupAvatarBase64 && !profileWriteStats.errors""")
        print(mode, 'owner image', with_avatar, 'group image', selected, flush=True)
    if with_avatar:
        check_conflicts(page)
        if os.environ.get('ICHAT_V011_ACCOUNT_AVATAR', '').lower() in {'1', 'true', 'yes', 'on'}:
            check_v011_ownership(page)
        else:
            check_ownership(page)
        return
    check_retry(page)
    page.fill('#profile-edit-form [name=bio]', 'Keep this draft')
    page.evaluate("window.groupFile = document.querySelector('#group-avatar-file-input').files[0]")

    def open_crop():
        page.set_input_files('#profile-avatar-input', image)
        page.wait_for_selector('#ae-confirm-btn:enabled')
        assert page.evaluate("""!document.querySelector('#profile-avatar-input').files.length &&
            !sessionStorage.getItem('ae_pending_image') && location.pathname === '/profile/avatar/edit/' &&
            Object.keys(history.state).join() === 'avatarEdit' && document.querySelector('#avatar-editor:modal') !== null""")

    def returned():
        page.wait_for_function("!profileSaving && !document.querySelector('#avatar-editor') && location.pathname === '/'")
        assert page.evaluate("""document.activeElement === document.querySelector('[data-profile-slot=editor]') &&
            groupFile && groupFile === document.querySelector('#group-avatar-file-input').files[0] &&
            valueBefore === selectedGroupAvatarBase64""")
        assert page.input_value('#profile-edit-form [name=bio]') == 'Keep this draft'

    for action in ('begin', 'status'):
        page.evaluate('''action => {
            const send = window.fetch;
            window.releasePending = null;
            window.fetch = async (url, opts) => {
                const result = await send(url, opts);
                if (String(url).endsWith('/api/profile/commands/') && opts.body.get('action') === action) {
                    window.fetch = send;
                    await new Promise(resolve => { window.releasePending = resolve; });
                }
                return result;
            };
        }''', action)
        page.set_input_files('#profile-avatar-input', image)
        page.wait_for_function('!!window.releasePending')
        assert page.evaluate('''location.pathname === '/' && history.state?.avatarEdit &&
            document.querySelector('#avatar-editor:modal') && !document.querySelector('#ae-image').src''')
        page.go_back()
        page.evaluate('releasePending()')
        returned()
    open_crop()
    output.mkdir(parents=True, exist_ok=True)
    page.screenshot(path=output / f'{mode}-crop.png')
    assert page.evaluate('''() => {
        const box = document.querySelector('#ae-cropbox').getBoundingClientRect();
        return box.width > 0 && box.height > 0 && document.querySelector('#ae-image').naturalWidth > 0;
    }''')
    clone = page.context.new_page()
    try:
        clone.route('**/*', lambda r: r.continue_() if r.request.url.startswith(page.url.split('/profile/')[0] + '/') else r.abort())
        clone.goto(page.url)
        assert clone.url.endswith('/profile/edit/') and not clone.locator('#ae-image').count()
    finally:
        clone.close()
    page.bring_to_front()
    assert page.evaluate('''['ae-flip-v','ae-flip-h','ae-rotate-reset','ae-confirm-btn'].every(id => {
        const el = document.getElementById(id), r = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(r.x + r.width/2, r.y + r.height/2));
    })''')
    page.evaluate('''() => {
        const vault = document.getElementById('key-vault-dialog');
        const close = vault.querySelector('[data-vault-action=close]');
        const hidden = close.hidden;
        close.hidden = true;
        vault.showModal();
        try {
            if (handleMobileBack() !== 'handled' || !vault.open || !document.querySelector('#avatar-editor:modal'))
                throw Error('mandatory dialog lost priority');
        } finally { vault.close(); close.hidden = hidden; }
    }''')
    page.go_back()
    returned()
    page.go_forward()
    page.wait_for_function("location.pathname === '/' && !document.querySelector('#ae-image')")
    open_crop()
    assert page.evaluate("handleMobileBack()") == 'handled'
    returned()
    open_crop()
    page.click('#ae-close-btn')
    returned()
    open_crop()
    page.evaluate('''() => {
        const now = Date.now;
        try {
            Date.now = () => now() + 601000;
            document.querySelector('#ae-confirm-btn').click();
            if (document.querySelector('#ae-image')) throw Error('expired image retained');
        } finally { Date.now = now; }
    }''')
    returned()
    open_crop()
    page.evaluate('''() => {
        window.dispatchEvent(new PageTransitionEvent('pageshow', {persisted:true}));
        if (document.querySelector('#avatar-restore') || !document.querySelector('#avatar-editor:modal') ||
            location.pathname !== '/profile/avatar/edit/') throw Error('unpaired restore');
    }''')
    page.keyboard.press('Escape')
    returned()
    open_crop()
    page.route('**/api/profile/commands/', lambda r: r.fulfill(status=403, json={'error':'sample'})
               if 'action=restore' in r.request.post_data else r.fallback())
    page.evaluate('''() => {
        window.dispatchEvent(new PageTransitionEvent('pagehide', {persisted:true}));
        if (document.querySelector('#ae-image')) throw Error('restorable temporary image');
        window.dispatchEvent(new PageTransitionEvent('pageshow', {persisted:true}));
        if (!document.querySelector('#avatar-restore:modal') ||
            document.querySelector('#profile-edit-form').getClientRects().length)
            throw Error('restored before authentication');
    }''')
    page.wait_for_selector('#avatar-restore button:visible')
    assert not page.locator('#profile-edit-form').is_visible()
    page.unroute('**/api/profile/commands/')
    page.locator('#avatar-restore button').first.click()
    page.wait_for_function("!profileSaving && !document.querySelector('#avatar-restore') && location.pathname === '/'")
    assert not page.locator('#ae-image').count()
    open_crop()
    page.route('**/api/profile/avatar/crop/', lambda r: r.fulfill(status=400, json={'error':'sample'}), times=1)
    page.click('#ae-confirm-btn')
    page.wait_for_function("document.querySelector('#avatar-editor output')?.textContent.includes('重试')")
    assert page.is_enabled('#ae-confirm-btn')
    # Lose the failure status to a concurrent close. Neither may strand the next ticket.
    page.evaluate('''() => {
        const send = window.fetch;
        let pending = false;
        window.fetch = async (url, opts) => {
            if (String(url).endsWith('/avatar/crop/')) {
                pending = true;
                opts.body.set('cropped_data', 'invalid');
            }
            const result = await send(url, opts);
            if (pending && opts?.body?.get?.('action') === 'status') {
                await new Promise(resolve => { window.releaseFailed = resolve; });
            }
            if (pending && opts?.body?.get?.('action') === 'cancel') {
                pending = false;
                window.fetch = send;
                window.releaseFailed();
                await new Promise(resolve => setTimeout(resolve, 40));
            }
            return result;
        };
    }''')
    page.click('#ae-confirm-btn')
    page.wait_for_function('!!window.releaseFailed')
    page.click('#ae-close-btn')
    returned()
    open_crop()
    if mode == 'desk':
        page.click('#ratio-square')
    page.evaluate('''() => {
        const send = window.fetch;
        window.realCropSend = send;
        window.cropPosts = 0;
        window.fetch = async (...args) => {
            const result = await send(...args);
            if (String(args[0]).endsWith('/api/profile/avatar/crop/')) {
                cropPosts++;
                throw Error('lost response');
            }
            return result;
        };
    }''')
    with page.expect_response('**/api/profile/avatar/crop/') as saved:
        page.evaluate('''() => {
            const button = document.querySelector('#ae-confirm-btn');
            button.click();
            button.click();
            document.querySelector('#avatar-editor').dispatchEvent(
                new KeyboardEvent('keydown', {key:'Enter', bubbles:true}));
            if (!button.disabled) throw Error('confirmation not locked');
        }''')
    assert saved.value.status == 200
    assert ('is_circle=' + ('0' if mode == 'desk' else '1')) in saved.value.request.post_data
    returned()
    assert page.evaluate('cropPosts') == 1
    assert page.input_value('#profile-username-input') == page.evaluate('ownerSample.username')
    assert page.evaluate("document.querySelector('.settings-template-name').textContent.trim() === ownerSample.display_name")
    assert page.evaluate("document.querySelectorAll('[data-profile-slot] > img').length === 4")
    # An ordinary successful upload with a malformed first read must stay
    # in the editor. Retry only the authorized GET, never the crop.
    open_crop()
    page.evaluate('''() => {
        const send = window.fetch;
        window.readAttempts = 0;
        window.fetch = async (...args) => {
            const url = String(args[0]);
            if (url.endsWith('/avatar/crop/')) {
                cropPosts++;
                return realCropSend(...args);
            }
            if (args[1]?.headers?.['X-Avatar-Receipt']) {
                const response = await send(...args);
                if (++readAttempts === 1) {
                    const data = await response.json();
                    return Response.json({...data, id:'wrong-command'});
                }
                return response;
            }
            return send(...args);
        };
    }''')
    page.click('#ae-confirm-btn')
    page.wait_for_function("document.querySelector('#avatar-editor output')?.textContent.includes('查询')")
    assert page.evaluate('cropPosts === 2 && readAttempts === 1 && confirmedAvatarRevision === 1')
    page.click('#ae-confirm-btn')
    returned()
    assert page.evaluate('cropPosts === 2 && readAttempts === 2 && confirmedAvatarRevision === 2')
    page.evaluate('''() => {
        window.fetch = async (...args) => {
            const reply = await realCropSend(...args);
            if (String(args[0]).endsWith('/avatar/crop/')) throw Error('lost response');
            return reply;
        };
    }''')
    # Block a committed POST in the browser, close, then reuse the same form.
    open_crop()
    page.evaluate('''() => {
        const send = window.fetch;
        window.fetch = async (...args) => {
            if (!String(args[0]).endsWith('/api/profile/avatar/crop/')) return send(...args);
            try { await send(...args); } catch {
                await new Promise(resolve => { window.releaseAvatar = resolve; });
                throw Error('delayed');
            }
        };
    }''')
    page.click('#ae-confirm-btn')
    page.wait_for_function('!!window.releaseAvatar')
    page.route('**/api/profile/me/', lambda r: r.abort(), times=1)
    page.click('#ae-close-btn')
    returned()
    page.evaluate('releaseAvatar()')
    with page.expect_response(lambda r: r.url.endswith('/api/profile/me/') and r.request.method == 'POST') as continued:
        page.locator('.profile-edit-save').click()
    assert continued.value.status == 200
    assert continued.value.json()['profile']['bio'] == 'Keep this draft'
    page.evaluate("navigateSidebar('group-add-members')")
    check_draft(page, image, output, mode)
    assert page.evaluate("""!selectedGroupAvatarBase64 &&
        !document.querySelector('#group-avatar-file-input').files.length""")
    page.evaluate("sessionStorage.setItem('ae_updated_avatar', 'legacy-placeholder')")
    with page.expect_response('**/api/profile/me/') as refresh:
        page.reload()
    assert refresh.value.status == 200
    page.wait_for_function("!!window.iChatKeyVault?.current()")
    page.wait_for_function("""document.querySelectorAll('[data-profile-slot] > img').length === 4 &&
        document.querySelector('#profile-username-input').value &&
        document.querySelector('.settings-template-name').textContent.trim()""")
    page.evaluate('''async () => {
        const send = window.fetch, sync = syncProfileUi;
        let gets = 0, writes = 0, fail = false, storageDenied = false;
        const remove = Storage.prototype.removeItem;
        const show = () => window.dispatchEvent(new PageTransitionEvent('pageshow'));
        const idle = async () => {
            for (let i = 0; i < 100 && (window.pendingReads || !gets); ++i)
                await new Promise(r => setTimeout(r, 20));
            await new Promise(r => setTimeout(r, 50));
        };
        const view = lastSidebarView;
        window.pendingReads = 0;
        try {
            syncProfileUi = (...args) => { writes++; return sync(...args); };
            window.fetch = async (url, opts) => {
                if (String(url) !== '/api/profile/me/') return send(url, opts);
                gets++;
                window.pendingReads++;
                try {
                    if (fail) throw Error('offline');
                    const response = await send(url, opts);
                    if (!response.ok) throw Error('read denied');
                    return response;
                } finally { window.pendingReads--; }
            };
            sessionStorage.setItem('ae_pending_image', 'unused');
            sessionStorage.setItem('ae_updated_avatar', 'untrusted?legacy=1');
            show(); show(); show();
            await idle();
            if (gets !== 1 || writes || lastSidebarView !== view ||
                sessionStorage.getItem('ae_updated_avatar') || sessionStorage.getItem('ae_pending_image'))
                throw Error('legacy signal replayed');
            Storage.prototype.removeItem = function(key) {
                if (key.startsWith('ae_')) { storageDenied = true; throw Error('denied'); }
                return remove.call(this, key);
            };
            fail = true;
            show(); show();
            await idle();
            if (!storageDenied || gets !== 2 || writes) throw Error('unsafe storage fallback');
            fail = false;
            window.dispatchEvent(new Event('online'));
            await idle();
            if (gets !== 3 || writes || lastSidebarView !== view) throw Error('retry changed UI');
        } finally {
            window.fetch = send;
            syncProfileUi = sync;
            Storage.prototype.removeItem = remove;
        }
    }''')
    print(mode, 'legacy replay, denied storage and read-only recovery OK', flush=True)
    # Hold a real birthday reply across a simulated login rotation. No old
    # renderer, proof replacement or success path may run in the old document.
    page.evaluate('''() => {
        const send = window.fetch;
        const original = syncProfileUi;
        const proof = profileCommands.proof();
        window.lateWrites = 0;
        syncProfileUi = (...args) => { lateWrites++; return original(...args); };
        window.fetch = async (...args) => {
            const response = await send(...args);
            if (String(args[0]).endsWith('/api/profile/me/') && args[1]?.method === 'POST') {
                if (!response.ok) throw Error('expected birthday commit');
                await new Promise(resolve => { window.releaseBirthday = resolve; });
            }
            return response;
        };
        document.querySelector('#profile-birthday-input').value = '2000-02-02';
        window.lateBirthday = postProfileForm(document.querySelector('#profile-edit-form'), 'birthday')
            .then(() => false, () => lateWrites === 0 && proof === profileCommands.proof());
    }''')
    page.wait_for_function('!!window.releaseBirthday')
    csrf = next(c for c in page.context.cookies() if c['name'] == 'csrftoken')
    try:
        page.context.add_cookies([dict(csrf, value='z' * 32)])
        assert page.evaluate('''async () => { releaseBirthday(); return await lateBirthday; }''')
    finally:
        page.context.add_cookies([csrf])
    page.reload()
    page.wait_for_function('!!window.iChatKeyVault?.current()')
    assert page.input_value('#profile-birthday-input') == '2000-02-02'
    print(mode, 'late birthday response suppressed and reloaded OK', flush=True)


def check_group_publication(page, image, mode):
    # Commit locally but discard both the POST response and first status read.
    page.route('**/api/groups/commands/', lambda r: r.abort(), times=1)
    page.evaluate("backToSidebar(); startGroupCreationFromGroups()")
    page.locator('.group-add-member-item:visible').last.click()
    page.locator('#group-add-next-btn').click()
    page.fill('#group-create-name-input', 'Local test ' + mode)
    page.set_input_files('#group-avatar-file-input', image)
    page.wait_for_function('!!selectedGroupAvatarBase64 && !groupAvatarReader')
    page.evaluate("""async () => {
        const original = groupRequest;
        const calls = [];
        await groupDraftReady;
        groupRequest = async (snapshot, action) => {
            calls.push(action || 'submit');
            const reply = await original(snapshot, action);
            if (action !== 'begin' && reply.state !== 'committed') throw Error('not committed');
            if (action === 'begin') return reply;
            if (calls.length <= 3) throw Error('lost reply');
            return reply;
        };
        try {
            const previous = fetchConversations.latest = Symbol();
            await Promise.all([submitCreateGroupForm(), submitCreateGroupForm()]);
            if (!groupSubmitUnknown || !document.querySelector('#group-create-name-input').disabled)
                throw Error('unresolved draft unlocked');
            const vault = window.iChatKeyVault, pending = groupSubmitSnapshot;
            try {
                window.iChatKeyVault = {switchAccount: async () => { throw Error('offline'); }};
                await switchGroupSession('/logout/');
                window.iChatKeyVault.switchAccount = async () => {};
                await switchGroupSession('/logout/');
                if (!groupSubmitUnknown || groupSubmitSnapshot !== pending || groupSwitchPending)
                    throw Error('lost command during failed switch');
            } finally { window.iChatKeyVault = vault; }
            await submitCreateGroupForm();
            if (fetchConversations.latest === previous || calls.join() !== 'begin,submit,status,status' || groupSubmitUnknown ||
                !activeChatId || lastSidebarView !== 'chat' || hasActiveGroupDraft())
                throw Error('unexpected group result: ' + calls.join());
        } finally { groupRequest = original; }
    }""")
    assert page.evaluate('''async () => {
        const url = conversationsById[activeChatId].avatar_url;
        if (!url || !url.startsWith('/groups/image/')) return false;
        const response = await fetch(url);
        return response.ok && response.headers.get('Content-Type').startsWith('image/');
    }''')
    print(mode, 'local group upload, lost response and status recovery OK', flush=True)


def run(url, passwords, output, temp, check, **kwargs):
    image = temp / 'sample.png'
    image.write_bytes(demo_stage.make_png(320, 320, (60, 160, 90), (20, 120, 70)))
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.getenv("CHROMIUM_EXECUTABLE"))
        print('Chromium', browser.version, flush=True)
        for i, (mode, width, height) in enumerate([('desk', 1280, 800), ('touch', 390, 844)]):
            context = browser.new_context(locale='zh-CN', viewport=dict(width=width, height=height),
                                    is_mobile=bool(i), has_touch=bool(i))
            page = context.new_page()
            page.route('**/*', lambda route: route.continue_() if route.request.url.startswith(url + '/')
                       else route.abort())
            page.route('**/api/ai/**', lambda route: route.fulfill(json={'enabled': False}))
            page.set_default_timeout(12000)
            demo_stage.login(page, url, ('demo_wanqing', 'demo_zhiyuan')[i], passwords[i], True)
            expected_avatar_component = 'v011' if os.environ.get('ICHAT_V011_ACCOUNT_AVATAR', '').lower() in {'1', 'true', 'yes', 'on'} else 'legacy'
            assert page.locator('[data-profile-slot="menu"]').get_attribute('data-avatar-component') == expected_avatar_component
            for with_avatar in (False, True):
                check_page(page, image, output, mode, with_avatar)
            check_group_publication(page, image, mode)
            # Normal standalone form, then confirm the sidebar and initial revision agree.
            page.evaluate('''() => {
                document.querySelector('#group-create-name-input').value = 'Pending';
                groupSubmitUnknown = true;
                window.dispatchEvent(new Event('ichat:session-ended'));
                if (groupSubmitUnknown || hasActiveGroupDraft() ||
                    !window.dispatchEvent(new Event('beforeunload', {cancelable:true})))
                    throw Error('stale logout warning');
            }''')
            page.goto(url + '/profile/edit/')
            page.fill('#profile-edit-form [name=bio]', 'retained biography')
            with page.expect_response(lambda r: r.url == url + '/profile/edit/' and
                                      r.request.method == 'POST') as saved:
                page.click('#profile-edit-form [type=submit]')
            assert saved.value.status == 200
            page.wait_for_url(url + '/')
            page.wait_for_function("!!window.iChatKeyVault?.current()")
            assert page.locator('#profile-edit-form [name=bio]').input_value() == 'retained biography'
            assert page.locator('[data-profile-slot=menu]').get_attribute('data-avatar-revision') == '3'
            print(mode, 'standalone and first paint OK', flush=True)
            page.evaluate("navigateSidebar('settings-profile')")
            page.set_input_files('#profile-avatar-input', image)
            page.wait_for_selector('#ae-confirm-btn:enabled')
            page.reload()
            page.wait_for_url(url + '/profile/edit/')
            assert not page.locator('#ae-image').count()
            print(mode, 'reload discarded editor OK', flush=True)
            page.goto(url + '/groups/create/')
            page.fill('#group-name', 'Standalone ' + mode)
            page.fill('#group-desc', 'Local sample')
            page.evaluate('''() => {
                const send = window.fetch;
                window.groupPosts = 0;
                window.fetch = async (target, options) => {
                    const reply = await send(target, options);
                    if (String(target).endsWith('/groups/create/') && !options.body.has('action')) {
                        groupPosts++;
                        if (reply.status !== 201) throw Error('unexpected status');
                        throw Error('lost response');
                    }
                    return reply;
                };
            }''')
            submit = page.locator('#standalone-create-group button[type=submit]')
            submit.click()
            page.wait_for_function("window.groupPosts === 1 && document.querySelector('#standalone-create-group output').textContent.length")
            cancel = page.locator('#standalone-create-group a[data-i18n=cancel_btn]')
            assert cancel.get_attribute('href') is None
            cancel.click()
            assert page.url == url + '/groups/create/' and page.evaluate('groupPosts') == 1
            # Simulate Django login cookie rotation after the server answered status.
            page.evaluate('''() => {
                window.holdGroupStatus = () => {
                    const send = window.fetch;
                    window.releaseStatus = null;
                    window.fetch = async (...args) => {
                        const reply = await send(...args);
                        if (!String(args[0]).endsWith('/groups/create/') ||
                            args[1].body.get('action') !== 'status') return reply;
                        window.fetch = send;
                        await new Promise(resolve => { window.releaseStatus = resolve; });
                        return reply;
                    };
                };
                holdGroupStatus();
            }''')
            submit.click()
            page.wait_for_function('!!window.releaseStatus')
            cookie = next(item for item in page.context.cookies(url) if item['name'] == 'csrftoken')
            try:
                page.context.add_cookies([dict(cookie, value='x' * 32)])
                page.evaluate('releaseStatus()')
                page.wait_for_function("!document.querySelector('#standalone-create-group button[type=submit]').disabled")
                assert page.url == url + '/groups/create/' and page.evaluate('groupPosts') == 1
            finally:
                page.context.add_cookies([cookie])
            page.evaluate('holdGroupStatus()')
            submit.click()
            page.wait_for_function('!!window.releaseStatus')
            page.evaluate('''() => {
                window.dispatchEvent(new Event('ichat:session-leaving'));
                window.dispatchEvent(new Event('ichat:session-kept'));
                releaseStatus();
            }''')
            page.wait_for_function("!document.querySelector('#standalone-create-group button[type=submit]').disabled")
            assert page.url == url + '/groups/create/' and page.evaluate('groupPosts') == 1
            with page.expect_response(lambda r: r.url == url + '/groups/create/' and
                                      r.request.method == 'POST') as checked:
                submit.click()
            assert checked.value.status == 200 and b'status' in checked.value.request.post_data_buffer
            page.wait_for_url(lambda target: target.startswith(url + '/groups/') and
                              target.rstrip('/').split('/')[-1].isdigit())
            print(mode, 'standalone group status recovery OK', flush=True)
            page.goto(url + '/groups/create/')
            page.fill('#group-name', 'Logout race ' + mode)
            page.evaluate('''() => {
                const send = window.fetch;
                window.fetch = async (...args) => {
                    const reply = await send(...args);
                    if (!String(args[0]).endsWith('/groups/create/') ||
                        args[1].body.get('action') !== 'status') return reply;
                    const read = reply.json.bind(reply);
                    reply.json = async () => {
                        const data = await read();
                        if (data.state !== 'committed') throw Error('expected committed');
                        window.dispatchEvent(new Event('ichat:session-ended'));
                        window.endedStatus = true;
                        return data;
                    };
                    return reply;
                };
            }''')
            submit.click()
            page.wait_for_function('!!window.endedStatus')
            assert submit.is_disabled() and not page.input_value('#group-name')
            assert page.url == url + '/groups/create/'
            print(mode, 'ended session ignored committed response OK', flush=True)
            context.close()
        browser.close()


if __name__ == '__main__':
    demo_stage.run = run
    demo_stage.main()
