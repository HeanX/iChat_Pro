"""Local Chromium smoke test. Uses a temporary SQLite database and loopback Daphne."""
import os
import secrets
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from playwright.sync_api import sync_playwright


def exercise(url, password, secondary_url):
    with sync_playwright() as pw:
        browser = pw.chromium.launch()

        recovery = {}
        errors = []

        def submit_during_poll(page, *, keyboard):
            # Hold a real status poll across pointer release or Enter. A
            # normal Playwright click can silently wait out a disabled button.
            match = page.locator('[data-vault-action=pair-match]')
            page.wait_for_selector('#key-vault-dialog:not([aria-busy]) [data-vault-action=pair-match]:enabled')
            if not keyboard:
                match.hover()
                page.mouse.down()
            held = []
            page.route("**/api/keys/pairing/*/status/", lambda route: held.append(route), times=1)
            try:
                deadline = time.monotonic() + 10
                while not held and time.monotonic() < deadline:
                    page.wait_for_timeout(25)
                assert held and page.locator('#key-vault-dialog').get_attribute('aria-busy')
                if keyboard:
                    page.press('[data-vault-code]', 'Enter')
                else:
                    page.mouse.up()
                assert page.locator('[data-vault-code]').evaluate("input => input.readOnly")
                assert match.is_disabled()
                print("Submitted during status poll OK", "Enter" if keyboard else "pointer")
            finally:
                if held:
                    held[0].continue_()

        def scan_race(page, provider, case):
            def click(name):
                page.click(f'[data-vault-action="{name}"]')

            def open_receiver():
                page.click('#sidebar-chat-view [data-key-restore]')
                page.wait_for_selector('[data-vault-code]:visible')

            def scan():
                click("scan")
                page.wait_for_function("window.cameraPending")

            def start_video():
                scan()
                page.evaluate("deliverCamera()")
                page.wait_for_selector("[data-bind-camera]:visible")

            def lose_accept(route):
                assert route.fetch().ok
                route.abort("connectionclosed")

            if case == "lost-accept":
                provider.route("**/api/keys/pairing/*/accept/", lose_accept, times=1)
            image = provider.evaluate("document.querySelector('[data-bind-qr]').toDataURL()")
            page.evaluate("""async src => {
                const img = new Image();
                img.src = src;
                await img.decode();
                navigator.mediaDevices.getUserMedia = () => new Promise(resolve => {
                    window.cameraPending = true;
                    window.deliverCamera = () => {
                        window.cameraPending = false;
                        const canvas = document.createElement('canvas');
                        canvas.width = canvas.height = img.width;
                        const stream = canvas.captureStream(10);
                        window.track = stream.getVideoTracks()[0];
                        const ctx = canvas.getContext('2d');
                        ctx.fillRect(0, 0, canvas.width, canvas.height);
                        window.presentQR = () => {
                            ctx.drawImage(img, 0, 0);
                            const timer = setInterval(() => {
                                if (stream.active) ctx.drawImage(img, 0, 0);
                                else clearInterval(timer);
                            }, 80);
                        };
                        resolve(stream);
                    };
                });
            }""", image)
            if case in ("reload", "lost-accept"):
                if case == "reload":
                    with provider.expect_response("**/api/keys/pairing/*/key/") as keyed:
                        open_receiver()
                    assert keyed.value.ok
                    provider.reload(wait_until="domcontentloaded")
                else:
                    with provider.expect_request("**/api/keys/pairing/*/accept/"):
                        open_receiver()
                start_video()
                page.evaluate("presentQR()")
                page.wait_for_function("document.querySelector('[data-vault-code]').readOnly")
                page.wait_for_selector('[data-vault-view=pair-error]:visible', timeout=25000)
                assert not page.evaluate("!!iChatKeyVault.current()")
                provider.goto(url, wait_until="domcontentloaded")
                provider.wait_for_function("!!iChatKeyVault.current()")
                provider.evaluate("document.querySelector('[data-open-key-vault]').click()")
                provider.click('[data-vault-view=manage] button[type=submit]')
                code = provider.locator('[data-vault-sas-digits]:visible').inner_text()
                click("bind-retry")
                page.fill("[data-vault-code]", code)
                click("pair-match")
                page.wait_for_function("!!iChatKeyVault.current()")
                received(page, "before-join")
                print(case, "stalled pairing recovered with fresh code and history OK")
                return

            def press_during_poll(target):
                if target != "escape":
                    page.hover(f'[data-vault-action="{target}"]')
                    page.mouse.down()
                held = []
                page.route("**/api/keys/pairing/*/status/", lambda route: held.append(route), times=1)
                try:
                    deadline = time.monotonic() + 10
                    while not held and time.monotonic() < deadline:
                        page.wait_for_timeout(25)
                    assert held and page.locator('#key-vault-dialog').get_attribute('aria-busy')
                    if target == "escape":
                        page.keyboard.press("Escape")
                    else:
                        page.mouse.up()
                    if target == "scan":
                        page.wait_for_function("window.cameraPending", timeout=1500)
                        print("Switch to scanner during poll OK")
                        return
                    page.evaluate("presentQR()")
                    page.wait_for_function("track.readyState === 'ended'", timeout=1500)
                finally:
                    if held:
                        held[0].continue_()

            open_receiver()
            if case == "camera":
                press_during_poll("scan")
                click("pair-cancel")
                page.wait_for_selector("#key-vault-dialog", state="hidden")
                open_receiver()
                page.evaluate("deliverCamera(); presentQR()")
                page.wait_for_function("track.readyState === 'ended'")
                assert not page.locator("[data-vault-code]").input_value()
                start_video()
                page.evaluate("track.stop()")
                page.wait_for_selector('[data-vault-code]:visible', timeout=3000)
                assert page.locator("[data-vault-code]").is_editable()
                print("Late camera discarded and ended camera returned to digits OK")
            start_video()
            target = "digits" if case == "camera" else "pair-cancel"
            press_during_poll("escape" if case == "escape" else target)
            if case == "camera":
                page.wait_for_selector('[data-vault-code]:visible')
                assert not page.locator("[data-vault-code]").input_value()
                click("pair-cancel")
            page.wait_for_selector("#key-vault-dialog", state="hidden")
            assert not page.evaluate("!!iChatKeyVault.current()")
            print(case, "scanner stopped during poll, no unlock OK")

        def login(name, first=False, page=None, recover=False, resume=None, manual=None, entry=url, scan_case=None):
            page = page or browser.new_page()
            page.set_default_timeout(28000)
            page.on("console", lambda msg: print(msg.text[:120]) if "OnlineSync" in msg.text else None)
            page.on("pageerror", lambda error: print("page error", error.message[:120]))
            page.on("response", lambda r: errors.append((r.status, r.url.split("/")[-2]))
                    if r.status >= 500 and "/api/" in r.url else None)
            page.goto(entry + "/login/?mode=password", wait_until="domcontentloaded")
            page.fill('[name=username]', name)
            page.fill('[name=password]', password)
            page.click("#submit-btn")
            page.wait_for_url(entry + "/", wait_until="domcontentloaded")
            if first:
                page.wait_for_selector('[data-vault-view=backup] output:visible')
                recovery[name] = page.locator('[data-vault-view=backup] output').text_content()
                assert recovery[name]
                page.click('[data-vault-action=saved]')
            if manual or recover or resume:
                page.wait_for_selector("#sidebar-chat-view [data-key-preview]")
                # PostgreSQL and SQLite order empty conversations differently.
                page.wait_for_function("!!conversationsById[1]")
                page.evaluate("selectChat(1)")
                page.wait_for_selector(".key-sync-placeholder")
                assert not page.locator("#key-vault-dialog").is_visible()
                assert not page.locator("#chat-input-textarea").is_visible()
                assert "before-join" not in page.locator("body").inner_text()
                print("Keyless chat preview OK")
            if manual or resume:
                provider = manual or resume
                provider.goto(url, wait_until="domcontentloaded")
                provider.wait_for_function("!!window.iChatKeyVault?.current()")
                provider.evaluate("document.querySelector('[data-open-key-vault]').click()")
                provider.click('[data-vault-view=manage] button[type=submit]')
                digits = provider.locator('[data-vault-sas-digits]:visible').inner_text()
                assert len(digits) == 6 and digits.isdigit()
                if scan_case:
                    scan_race(page, provider, scan_case)
                    page.close()
                    return
                page.click('#sidebar-chat-view [data-key-restore]')
                page.wait_for_selector('[data-vault-code]:visible')
                assert not page.locator('[data-vault-view=unlock]').is_visible()
                if resume:
                    # Feed the real generated QR image as a synthetic camera stream.
                    image = provider.evaluate("document.querySelector('[data-bind-qr]').toDataURL()")
                    page.evaluate("""async src => {
                        const img = new Image();
                        img.src = src;
                        await img.decode();
                        navigator.mediaDevices.getUserMedia = async () => {
                            const c = document.createElement('canvas');
                            c.width = c.height = img.width;
                            const stream = c.captureStream(10);
                            c.getContext('2d').drawImage(img, 0, 0);
                            return stream;
                        };
                    }""", image)
                    page.click('[data-vault-action=scan]')
                else:
                    if entry == secondary_url:
                        wrong = str((int(digits) + 1) % 1000000).zfill(6)
                        page.fill('[data-vault-code]', wrong)
                        submit_during_poll(page, keyboard=False)
                        page.wait_for_selector('[data-vault-view=pair-error]')
                        assert not page.evaluate("!!iChatKeyVault.current()")
                        assert "before-join" not in page.locator("body").inner_text()
                        provider.click('[data-vault-view=manage] button[type=submit]')
                        digits = provider.locator('[data-vault-sas-digits]:visible').inner_text()
                        page.click('[data-vault-action=bind-retry]')
                        print("Wrong binding code rejected, retry started OK")
                    page.fill('[data-vault-code]', digits)
                    submit_during_poll(page, keyboard=entry == secondary_url)
            if recover:
                page.click('#sidebar-chat-view [data-key-restore]')
                page.click('[data-vault-action=recover]')
                page.wait_for_selector('#key-vault-dialog:not([aria-busy]) [data-vault-view=unlock]:visible')
                page.fill('[data-vault-view=unlock] [name=credential]', recovery[name])
                page.click('[data-vault-view=unlock] [type=submit]')
            try:
                page.wait_for_function("!!window.iChatKeyVault?.current()")
                page.wait_for_function("typeof conversationsById !== 'undefined' && !!conversationsById[1]")
            except Exception:
                print("Vault status", page.locator("#key-vault-status").text_content())
                raise
            if resume:
                received(page, "before-join")
            else:
                page.evaluate("selectChat(1)")
            return page

        def send(page, text):
            page.fill("#chat-input-textarea", text)
            page.evaluate("sendMessage()")

        def received(page, text):
            page.wait_for_function("text => document.body.innerText.includes(text)", arg=text)

        a = login("syncAlice", True, page=browser.new_context().new_page())
        peer = login("syncBob", True)
        send(peer, "before-join")
        received(a, "before-join")
        print("First contact OK")
        if "--scan-races" in sys.argv:
            for case in ("mouse", "escape", "camera", "reload", "lost-accept"):
                login("syncAlice", manual=a, scan_case=case)
            # A QR login can still request automatic enrollment. Interrupt
            # that first attempt so the user can switch to manual and cancel.
            qr = browser.new_page()
            with qr.expect_response(secondary_url + "/login/qr/start/") as challenge:
                qr.goto(secondary_url + "/login/", wait_until="domcontentloaded")
            a.goto(url + "/login/qr/confirm/" + challenge.value.json()["token"] + "/",
                   wait_until="domcontentloaded")
            starts = []

            def handle_start(route):
                online = route.request.post_data_json.get("online", False)
                starts.append(online)
                if online and len(starts) == 1:
                    route.abort("internetdisconnected")
                else:
                    route.continue_()

            qr.route("**/api/keys/pairing/start/", handle_start)
            with qr.expect_request("**/api/keys/pairing/start/"):
                a.click("#qr-confirm-submit")
            qr.click("#sidebar-chat-view [data-key-restore]")
            qr.click("[data-vault-action=pair-cancel]")
            qr.wait_for_selector("#key-vault-dialog", state="hidden")
            assert starts[0] and not starts[-1]
            count = len(starts)
            qr.evaluate("window.dispatchEvent(new Event('online'))")
            qr.wait_for_timeout(2500)
            assert len(starts) == count and not qr.evaluate("!!iChatKeyVault.current()")
            print("QR login manual cancellation survived network wake OK")
            assert not errors, errors
            browser.close()
            return
        # Same browser and hostname, distinct ports. IndexedDB differs, cookies do not.
        second = a.context.new_page()
        second.goto(secondary_url + "/", wait_until="domcontentloaded")
        second.wait_for_url("**/login/**")
        second = login("syncAlice", page=second, manual=a, entry=secondary_url)
        received(second, "before-join")
        assert a.evaluate("iChatKeyVault.current().messageDevice().device_id") != second.evaluate(
            "iChatKeyVault.current().messageDevice().device_id")
        second.reload(wait_until="domcontentloaded")
        second.wait_for_function("!!window.iChatKeyVault?.current() && !!conversationsById[1]")
        second.evaluate("selectChat(1)")
        received(second, "before-join")
        second.evaluate("document.querySelector('#key-vault-dialog [data-key-vault-logout=normal]').click()")
        second.wait_for_url("**/login/**")
        second.close()
        a.reload(wait_until="domcontentloaded")
        a.wait_for_function("!!window.iChatKeyVault?.current() && !!conversationsById[1]")
        print("Same browser, separate port login, pairing, reload and independent logout OK")
        b = login("syncAlice", manual=a)
        received(b, "before-join")
        print("Provider code and history OK")
        send(b, "after-join")
        received(peer, "after-join")
        received(a, "after-join")
        print("Live messages OK")
        b.reload(wait_until="domcontentloaded")
        b.wait_for_function("!!window.iChatKeyVault?.current() && !!conversationsById[1]")
        b.evaluate("selectChat(1)")
        received(b, "before-join")
        received(b, "after-join")
        print("Reload OK")
        for page in (peer, a, b):
            page.evaluate("selectChat(2)")
        send(peer, "group-incoming")
        received(a, "group-incoming")
        received(b, "group-incoming")
        send(b, "group-outgoing")
        received(peer, "group-outgoing")
        received(a, "group-outgoing")
        print("Group messages OK")
        original_id = b.evaluate("iChatKeyVault.current().messageDevice().device_id")
        b.evaluate("document.querySelector('#key-vault-dialog [data-key-vault-logout=normal]').click()")
        b.wait_for_url("**/login/**", wait_until="domcontentloaded")
        a.goto("about:blank")
        b = login("syncAlice", page=b, resume=a)
        assert original_id == b.evaluate("iChatKeyVault.current().messageDevice().device_id")
        received(b, "after-join")
        print("Same device re-login via camera QR OK")
        a.close()
        b.close()
        fallback = login("syncAlice", recover=True)
        received(fallback, "after-join")
        fallback.evaluate("selectChat(2)")
        received(fallback, "group-incoming")
        received(fallback, "group-outgoing")
        print("Recovery without online peers OK")
        desktop = browser.new_context()
        qr = desktop.new_page()
        with qr.expect_response(secondary_url + "/login/qr/start/") as challenge:
            qr.goto(secondary_url + "/login/", wait_until="domcontentloaded")
        # Simulate the scanner opening the fixture QR on the unlocked device.
        fallback.goto(url + "/login/qr/confirm/" + challenge.value.json()["token"] + "/",
                      wait_until="domcontentloaded")
        if "--interrupt-sync" in sys.argv:
            # Fail three starts, then let the provider accept but lose its
            # ephemeral key. The receiver must recover without a user action.
            failures = []
            startup = []
            stalled = []

            def offline_at_start(route):
                startup.append(1)
                print("Interrupting initial vault status")
                route.abort("internetdisconnected")

            def hang_then_fail(route):
                if not stalled:
                    # Never answer this request. The browser must abort it.
                    stalled.append((route, time.monotonic()))
                    print("Holding first pairing request open")
                    return
                if not failures:
                    elapsed = time.monotonic() - stalled[0][1]
                    print(f"Hung request retried after {elapsed:.1f}s")
                    assert 12 <= elapsed < 25
                failures.append(1)
                route.abort("internetdisconnected")

            qr.route("**/api/keys/vault/status/", offline_at_start, times=1)
            qr.route("**/api/keys/pairing/start/", hang_then_fail, times=4)
            registrations = []
            recovery = []

            def lose_registration_reply(route):
                registrations.append(route.fetch().status)
                route.abort("connectionclosed")

            def interrupt_recovery(route):
                if registrations and not recovery:
                    recovery.append(1)
                    route.abort("internetdisconnected")
                else:
                    route.continue_()

            qr.route("**/api/keys/devices/", lose_registration_reply, times=1)
            qr.route("**/api/keys/vault/?*", interrupt_recovery)
            with fallback.expect_response("**/api/keys/pairing/*/key/", timeout=85000) as accepted:
                fallback.click("#qr-confirm-submit")
            assert startup == [1] and stalled
            stalled[0][0].abort()  # release the unused Playwright route
            print("Automatic startup retry and hung pairing request recovery OK")
            assert accepted.value.ok and len(failures) == 3
            print("Automatic retry after three network errors OK")
            fallback.goto("about:blank")
            fallback.goto(url, wait_until="domcontentloaded")
            fallback.wait_for_function("!!window.iChatKeyVault?.current()")
            started = time.monotonic()
            qr.wait_for_function("!!window.iChatKeyVault?.current() && !!conversationsById[1]", timeout=35000)
            assert registrations == [201] and recovery == [1]
            print(f"Automatic recovery after provider reload, lost registration reply and second outage OK ({time.monotonic() - started:.1f}s)")
        else:
            fallback.click("#qr-confirm-submit")
            fallback.wait_for_url(url + "/", wait_until="domcontentloaded")
            qr.wait_for_url(secondary_url + "/", wait_until="domcontentloaded")
        follower = desktop.new_page()
        follower.goto(secondary_url + "/", wait_until="domcontentloaded")
        for tab in (qr, follower):
            tab.wait_for_function("!!window.iChatKeyVault?.current() && !!conversationsById[1]")
            tab.evaluate("selectChat(1)")
            received(tab, "before-join")
        assert qr.evaluate("iChatKeyVault.current().messageDevice().device_id") == follower.evaluate(
            "iChatKeyVault.current().messageDevice().device_id")
        peer.evaluate("selectChat(1)")
        send(qr, "two-port-qr")
        received(peer, "two-port-qr")
        send(peer, "reply-across-ports")
        received(follower, "reply-across-ports")
        received(qr, "reply-across-ports")
        print("Cross-port QR authorization, two tabs and bidirectional chat OK")
        qr.close()
        follower.goto("about:blank")
        fallback.goto("about:blank")
        sender = login("syncAlice", manual=fallback)
        received(sender, "before-join")
        await_version = "iChatKeyVault.current()?.compatSyncStatus().activeKeyVersion"
        version = sender.evaluate(await_version)
        sender.evaluate("iChatKeyVault.current().rotateCompatKey()")
        fallback.wait_for_function(await_version + " > " + str(version))
        print("Manual six digits and post-pairing rotation OK")
        follower.goto(secondary_url, wait_until="domcontentloaded")
        follower.wait_for_function("!!iChatKeyVault.current() && !!conversationsById[1]")
        follower.wait_for_function(await_version + " > " + str(version))
        for tab in (follower, fallback, sender):
            tab.evaluate("selectChat(1)")
            received(tab, "before-join")
            received(tab, "after-join")
        peer.evaluate("selectChat(1)")
        send(sender, "after-rotation")
        for tab in (fallback, follower):
            received(tab, "after-rotation")
        # Verify the rotation before the next reset, so an older fingerprint
        # prompt cannot be mistaken for the new identity after reset.
        peer.locator(".ichat-verify-peer-key-btn:visible").last.click()
        peer.click('#ichat-peer-key-verify-modal [data-action="confirm"]')
        received(peer, "after-rotation")
        send(peer, "rotation-reply")
        for tab in (sender, fallback, follower):
            received(tab, "rotation-reply")
        print("Offline rotation catch-up, old history and new messages on three devices OK")
        follower.close()
        sender.close()
        fallback.close()
        clean = browser.new_page()
        clean.goto(url + "/login/?mode=password", wait_until="domcontentloaded")
        clean.fill("[name=username]", "syncAlice")
        clean.fill("[name=password]", password)
        clean.click("#submit-btn")
        clean.wait_for_selector("#sidebar-chat-view [data-key-preview]")
        clean.click("#sidebar-chat-view [data-key-restore]")
        clean.click("[data-vault-action=recover]")
        clean.click("[data-vault-view=unlock] [data-vault-action=root-warning]")
        clean.click("[data-vault-action=root-confirm]")
        clean.check("[data-vault-view=root] [name=saved]")
        clean.fill("[data-vault-view=root] [name=password]", password)
        with clean.expect_navigation(wait_until="domcontentloaded"):
            clean.click("[data-vault-view=root] button[type=submit]")
        clean.wait_for_function("!!window.iChatKeyVault?.current() && !!conversationsById[1]")
        clean.evaluate("selectChat(1)")
        peer.evaluate("selectChat(1)")
        send(clean, "fresh-start")
        peer.locator(".ichat-verify-peer-key-btn:visible").last.click()
        peer.click('#ichat-peer-key-verify-modal [data-action="confirm"]')
        received(peer, "fresh-start")
        send(peer, "fresh-reply")
        received(clean, "fresh-reply")
        print("Password-confirmed recovery without old credentials OK")
        browser.close()
        assert not errors, errors


def main():
    root = Path(__file__).resolve().parents[1]
    os.chdir(root)
    sys.path.insert(0, str(root))
    with tempfile.TemporaryDirectory() as temp:
        os.environ.update(DJANGO_SETTINGS_MODULE="ichat_pro.settings", DJANGO_DEBUG="True",
                          DATABASE_URL="sqlite:///" + (Path(temp) / "sync.sqlite3").as_posix(),
                          REDIS_URL="", E2EE_ONLINE_SYNC="true", DJANGO_TAILWIND_CDN="False")
        import django
        django.setup()
        from django.core.management import call_command
        from django.contrib.auth import get_user_model
        from django.db import connections
        from accounts.models import Contact
        from chat.models import Conversation, ConversationMember
        call_command("migrate", interactive=False, verbosity=0)
        password = secrets.token_urlsafe(24)
        a, b = [get_user_model().objects.create_user(name, password=password)
                for name in ("syncAlice", "syncBob")]
        Contact.objects.create(user=a, contact=b)
        chat = Conversation.objects.create(type="single", created_by=a)
        for user in (a, b):
            ConversationMember.objects.create(conversation=chat, user=user)
        group = Conversation.objects.create(type="group", created_by=a, name="Sync Group")
        ConversationMember.objects.create(conversation=group, user=a, role="owner")
        ConversationMember.objects.create(conversation=group, user=b)
        connections.close_all()
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        address = f"127.0.0.1:{port}"
        # The browser fixture uses file SQLite, whose deferred read-to-write
        # upgrades fail immediately under concurrent read receipts. Serialize
        # transactions only in this temporary server, not in production/tests.
        (Path(temp) / "sync_fixture_settings.py").write_text(
            "from ichat_pro.settings import *\n"
            "DATABASES['default']['OPTIONS']['transaction_mode'] = 'IMMEDIATE'\n", encoding="utf8")
        env = dict(os.environ, DJANGO_SETTINGS_MODULE="sync_fixture_settings",
                   PYTHONPATH=temp + os.pathsep + os.environ.get("PYTHONPATH", ""))
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            secondary = f"127.0.0.1:{sock.getsockname()[1]}"
        # Both origins must share the QR approval cache and the channel layer.
        # Model the proxy on two listeners of a single local Daphne process.
        (Path(temp) / "dual_entry.py").write_text(
            "from ichat_pro.asgi import application as app\n"
            "from django.contrib.staticfiles.handlers import ASGIStaticFilesHandler\n"
            "static_app = ASGIStaticFilesHandler(app)\n"
            "async def application(scope, receive, send):\n"
            f"    if dict(scope['headers']).get(b'host') == b'{secondary}':\n"
            "        scope['headers'].append((b'x-ichat-entry', b'secondary'))\n"
            "    await static_app(scope, receive, send)\n", encoding="utf8")
        server = subprocess.Popen([
            sys.executable, "-m", "daphne",
            "-e", f"tcp:port={port}:interface=127.0.0.1",
            "-e", f"tcp:port={secondary.split(':')[1]}:interface=127.0.0.1",
            "dual_entry:application",
        ], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            for _ in range(100):
                with socket.socket() as sock:
                    if sock.connect_ex(("127.0.0.1", port)) == 0:
                        break
                if server.poll() is not None:
                    raise RuntimeError("Test server failed to start")
                time.sleep(.1)
            if sys.platform == "win32":
                import asyncio
                asyncio.set_event_loop_policy(asyncio.WindowsProactorEventLoopPolicy())
            exercise("http://" + address, password, "http://" + secondary)
        finally:
            server.terminate()
            server.wait(timeout=10)
            time.sleep(.3)


if __name__ == "__main__":
    main()
