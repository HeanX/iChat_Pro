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
        const original = apiFetch;
        document.getElementById('group-create-name-input').value = 'Example';
        let fail;
        apiFetch = () => new Promise((_, reject) => { fail = reject; });
        try {
            const task = submitCreateGroupForm();
            if (!button.disabled) throw Error('submit unlocked');
            for (const type of ['pagehide', 'pageshow'])
                dispatchEvent(new PageTransitionEvent(type, {persisted:true}));
            fail(new Error('simulated failure'));
            await task;
            if (button.disabled) throw Error('failed submit stuck after restore');
        } finally {
            apiFetch = original;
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



def check_page(page, image, output, mode):
    page.evaluate("""() => {
        backToSidebar();
        navigateSidebar('settings-profile');
        const group = document.querySelector('#group-avatar-preview').parentElement;
        window.groupNodes = [...group.children];
        window.groupChanges = [];
        const observer = new MutationObserver(records => groupChanges.push(...records));
        observer.observe(group, {childList:true, attributes:true});
        for (const node of groupNodes.filter(n => n.id)) {
            observer.observe(node, {subtree:true, attributes:true, childList:true, characterData:true});
        }
        window.ownerSample = {
            user_id: myUserId, display_name:'Sample', initials:'S', avatar_color:'#007788',
            username: 'sample_user', avatar:'', birthday:'2001-01-01', first_name:'', last_name:'',
            nickname:'Sample', bio:'', location:'', phone_number:''
        };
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
        with page.expect_response('**/api/profile/me/') as request:
            page.locator('#profile-edit-form .profile-edit-save').click()
        assert request.value.status == 200
        page.wait_for_function("!document.querySelector('#profile-edit-form .profile-edit-save').disabled")
        with page.expect_response('**/api/profile/me/') as birthday:
            page.evaluate("""async () => {
                openProfileBirthdayPicker();
                for (const [part, value] of [['day','1'],['month','1'],['year','2001']])
                    document.getElementById('birthday-' + part).value = value;
                await saveBirthdayFromModal();
            }""")
        assert birthday.value.status == 200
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
        print(mode, 'protected draft', selected, flush=True)
    check_retry(page)
    page.set_input_files('#profile-avatar-input', image)
    assert page.evaluate("!document.querySelector('#profile-avatar-input').files.length")
    check_draft(page, image, output, mode)
    assert page.evaluate("""!selectedGroupAvatarBase64 &&
        !document.querySelector('#group-avatar-file-input').files.length""")
    page.evaluate("navigateSidebar('settings-profile')")
    page.set_input_files('#profile-avatar-input', image)
    page.wait_for_url('**/profile/avatar/edit/')
    page.wait_for_function("document.querySelector('img#ae-image')?.naturalWidth > 0")
    with page.expect_response('**/api/profile/me/') as refresh:
        page.click('#ae-confirm-btn')
    assert refresh.value.status == 200
    page.wait_for_function("""document.querySelectorAll('[data-profile-slot] > img').length === 4 &&
        document.querySelector('#profile-username-input').value &&
        document.querySelector('.settings-template-name').textContent.trim()""")
    print(mode, 'crop refresh OK', flush=True)


def run(url, passwords, output, temp, check, **kwargs):
    image = temp / 'sample.png'
    image.write_bytes(demo_stage.make_png(320, 320, (60, 160, 90), (20, 120, 70)))
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.getenv("CHROMIUM_EXECUTABLE"))
        print('Chromium', browser.version, flush=True)
        for i, (mode, width, height) in enumerate([('desk', 1280, 800), ('touch', 390, 844)]):
            page = browser.new_page(locale='zh-CN', viewport=dict(width=width, height=height),
                                    is_mobile=bool(i), has_touch=bool(i))
            page.route('**/*', lambda route: route.continue_() if route.request.url.startswith(url + '/')
                       else route.abort())
            page.route('**/api/ai/**', lambda route: route.fulfill(json={'enabled': False}))
            page.set_default_timeout(12000)
            demo_stage.login(page, url, ('demo_wanqing', 'demo_zhiyuan')[i], passwords[i], True)
            check_page(page, image, output, mode)
            page.close()
        browser.close()


if __name__ == '__main__':
    demo_stage.run = run
    demo_stage.main()
