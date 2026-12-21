"""Two real browser sessions against demo_stage's disposable local database."""
import os

from playwright.sync_api import sync_playwright

import demo_stage


def privacy(page, visibility):
    assert page.evaluate("""async value => {
        const response = await fetch('/api/privacy/settings/', {
            method:'POST', headers:{'Content-Type':'application/json',
                'X-iChat-E2EE-Cap':'v3', 'X-CSRFToken':getProfileCsrfToken()},
            body:JSON.stringify({profile_photo_visibility:value})
        });
        return response.ok && (await response.json()).settings.profile_photo_visibility === value;
    }""", visibility)


def run(url, passwords, output, temp, check, **kwargs):
    image = temp / 'sample.png'
    image.write_bytes(demo_stage.make_png(320, 320, (60, 160, 90), (20, 120, 70)))
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.getenv('CHROMIUM_EXECUTABLE'))
        owner = browser.new_page(locale='zh-CN', viewport=dict(width=1280, height=800))
        viewer = browser.new_page(locale='zh-CN', viewport=dict(width=390, height=844),
                                  is_mobile=True, has_touch=True)
        for page, name, password in zip((owner, viewer), ('demo_wanqing','demo_zhiyuan'), passwords):
            page.route('**/*', lambda r: r.continue_() if r.request.url.startswith(url + '/') else r.abort())
            page.route('**/api/ai/**', lambda r: r.fulfill(json={'enabled':False}))
            page.set_default_timeout(15000)
            demo_stage.login(page, url, name, password, True)
            page.wait_for_function('vaultSocket?.canChat() && chatStartupComplete')
        privacy(owner, 'everyone')
        owner.evaluate("navigateSidebar('settings-profile')")
        owner.set_input_files('#profile-avatar-input', image)
        owner.click('#ae-confirm-btn')
        owner.wait_for_function('!profileSaving && confirmedAvatarRevision === 1')
        viewer.evaluate('updateDetailsPanelRich(conversationsById[1])')
        viewer.wait_for_function("""['#chat-header-avatar','#details-avatar','#chat-item-1 .telegram-chat-avatar']
            .every(sel => document.querySelector(sel + ' img')?.naturalWidth > 0)""")
        viewer.evaluate("""() => {
            const send = window.fetch;
            window.avatarReads = 0;
            window.fetch = async (...args) => {
                if (!String(args[0]).endsWith('/peers/1/avatar/')) return send(...args);
                avatarReads++;
                const result = await send(...args);
                if (avatarReads === 1) {
                    if (!(await result.clone().json()).avatar_url) throw Error('missing authorized control');
                    await new Promise(resolve => { window.releasePeer = resolve; });
                }
                return result;
            };
            peerAvatars.invalidate({user_id:1});
        }""")
        viewer.wait_for_function('!!window.releasePeer')
        privacy(owner, 'nobody')
        viewer.wait_for_timeout(250)
        viewer.evaluate('releasePeer()')
        viewer.wait_for_function('avatarReads >= 2')
        viewer.wait_for_timeout(300)
        assert viewer.locator('[data-peer-avatar="1"] img').count() == 0
        privacy(owner, 'contacts')
        viewer.wait_for_function("document.querySelector('#details-avatar img')?.naturalWidth > 0")
        privacy(owner, 'nobody')
        viewer.wait_for_function("""!document.querySelector('[data-peer-avatar="1"] img')""")
        requests = []
        viewer.on('request', lambda r: requests.append(1) if '/media/avatars/' in r.url else None)
        viewer.evaluate("""() => {
            const old = {...conversationsById[1], avatar_url:'/media/avatars/stale.png'};
            updateDetailsPanelRich(old);
            window.dispatchEvent(new Event('offline'));
            peerAvatars.ready(myUserId);
        }""")
        viewer.wait_for_timeout(400)
        assert not requests and not viewer.locator('[data-peer-avatar="1"] img').count()
        print('WebSocket allow, delayed read, revoke, regrant, stale render and reconnect OK', flush=True)
        browser.close()


if __name__ == '__main__':
    demo_stage.run = run
    demo_stage.main()
