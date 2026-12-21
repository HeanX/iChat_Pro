"""Local Chromium smoke test. Uses a temporary SQLite database and loopback Daphne.

--weak-network --reliability-soak adds a bounded reliability regression that
exits and restarts the real test browser process on one persistent profile and
measures exactly-once recovery of pending encrypted outbox envelopes.
"""
import json
import os
import secrets
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from playwright.sync_api import sync_playwright


def exercise_outbox_tabs(browser):
    """Use real shared storage and Web Locks, with a counted transport."""
    context = browser.new_context()
    try:
        context.route("https://ichat.test/**", lambda route: route.fulfill(
            status=200, content_type="text/html", body="<title>Outbox</title>"))
        tabs = [context.new_page() for _ in range(6)]
        for tab in tabs:
            tab.goto("https://ichat.test/")
            tab.add_script_tag(path=str(Path(__file__).resolve().parents[1] / "static/js/chat-connection.js"))
            tab.evaluate("""() => {
                if (!navigator.locks) throw Error('Web Locks unavailable');
                window.sent = [];
                window.box = ChatConnection.createOutbox({
                    scope: 'fixture', storage: localStorage, locks: navigator.locks,
                    onDeliver: envelope => !!sent.push(envelope.request_id),
                });
            }""")
        origin = tabs.pop()
        origin.evaluate("""() => {
            box.track('pending', {event: 'message.single.send', request_id: 'pending',
                data: {client_message_id: 'pending', algorithm: 'AES-256-GCM', ciphertext: 'fixture'}});
        }""")
        origin.close()
        # Hold the lock until all five tabs have requested a resend.
        tabs[0].evaluate("""() => new Promise(ready => {
            navigator.locks.request('ichat:outgoing:fixture:', () => new Promise(release => {
                window.unlock = release;
                ready();
            }));
        })""")
        for tab in tabs:
            tab.evaluate("() => { window.delivery = box.resendPending(); }")
        tabs[0].evaluate("unlock()")
        for tab in tabs:
            tab.evaluate("delivery.then(() => true)")
        winners = [tab for tab in tabs if tab.evaluate("sent.length")]
        assert len(winners) == 1
        assert winners[0].evaluate("sent") == ["pending"]
        winners[0].evaluate("box.accepted('pending'); box.failed('pending', 'late', true)")
        for tab in tabs:
            assert tab.evaluate("box.resendPending().then(rows => rows.length)") == 0
            assert tab.evaluate("localStorage.length") == 0
        print("Five pre-opened tabs share one resend and respect late ACK OK")
    finally:
        context.close()


def soak_round_count(argv=None):
    """Opt-in soak size: disabled unless --reliability-soak, bounded to 1..20.

    Repeatable by design: --soak-rounds=N picks any bounded loop count and
    every run starts from a disposable profile directory.
    """
    argv = list(sys.argv if argv is None else argv)
    if "--reliability-soak" not in argv:
        return 0
    rounds = 3
    for flag in argv:
        if flag.startswith("--soak-rounds="):
            try:
                rounds = int(flag.partition("=")[2])
            except ValueError:
                raise SystemExit(f"--soak-rounds needs an integer, got {flag!r}")
    return max(1, min(rounds, 20))


def soak_summary(stats):
    """Validate the measured soak counters and return the one-line report."""
    fields = ("rounds", "deliveries", "duplicates", "pending_recovered",
              "injected_losses", "session_boundaries")
    missing = [field for field in fields if field not in stats]
    if missing:
        raise ValueError(f"Soak stats missing measurements: {', '.join(missing)}")
    rounds = stats["rounds"]
    if rounds < 1:
        raise ValueError("Soak ran zero rounds")
    if stats["injected_losses"] < 1:
        raise ValueError("Soak recorded no injected transport errors")
    if stats["deliveries"] != rounds or stats["pending_recovered"] != rounds:
        raise ValueError(f"Soak lost or duplicated deliveries: {stats}")
    if stats["duplicates"]:
        raise ValueError(f"Soak delivered {stats['duplicates']} duplicates: {stats}")
    if stats["session_boundaries"] != rounds:
        raise ValueError(f"Soak missed document session boundaries: {stats}")
    return (f"Reliability soak: {rounds} rounds, {stats['deliveries']} exactly-once deliveries, "
            f"{stats['pending_recovered']} pending envelopes recovered after real browser exit, "
            f"{stats['duplicates']} duplicates, {stats['injected_losses']} injected transport losses, "
            f"{stats['session_boundaries']} fresh document sessions on one profile OK")


def exercise_reliability_soak(pw, url, password, credential, peer, rounds):
    """Opt-in soak: real Chromium exit and restart on one persistent profile.

    Every bounded round drops one encrypted outbox send behind a fake ACK,
    exits the browser process, relaunches the same profile and measures
    exactly-once recovery of the persisted envelope from the live peer page.
    Only Playwright-managed test browsers are started and stopped.
    """
    rounds = max(1, min(int(rounds), 20))
    stats = {"rounds": rounds, "deliveries": 0, "duplicates": 0,
             "pending_recovered": 0, "injected_losses": 0, "session_boundaries": 0}
    soak_errors = []
    # Runs before the app's own scripts: captures the outbox exactly as the
    # previous browser process persisted it, plus the fresh session boundary.
    snapshot_js = (
        "window.__soakOutbox = {};"
        "window.__soakSessionEntries = sessionStorage.length;"
        "for (const [key, value] of Object.entries(localStorage))"
        " if (key.startsWith('ichat:outgoing:')) window.__soakOutbox[key] = value;"
    )
    with tempfile.TemporaryDirectory(prefix="soak-profile-") as profile:

        def launch():
            context = pw.chromium.launch_persistent_context(profile)
            context.add_init_script(snapshot_js)
            page = context.new_page()
            page.set_default_timeout(28000)
            page.on("response", lambda response: soak_errors.append((response.status, response.url))
                    if response.status >= 500 and "/api/" in response.url else None)
            return context, page

        def open_sender(page, first):
            page.goto(url + "/", wait_until="domcontentloaded")
            if "/login" in page.url:
                assert first, "browser did not retain the authenticated session"
                page.goto(url + "/login/?mode=password", wait_until="domcontentloaded")
                page.fill('[name=username]', "syncAlice")
                page.fill('[name=password]', password)
                page.click("#submit-btn")
                page.wait_for_url(url + "/", wait_until="domcontentloaded")
            if first:
                # One recovery per profile: later rounds restore the unlocked
                # vault from the same IndexedDB without any user action.
                page.wait_for_selector('#sidebar-chat-view [data-key-preview]')
                page.wait_for_function("typeof conversationsById !== 'undefined' && !!conversationsById[1]")
                page.evaluate("selectChat(1)")
                page.click('#sidebar-chat-view [data-key-restore]')
                page.click('[data-vault-action=recover]')
                page.wait_for_selector('#key-vault-dialog:not([aria-busy]) [data-vault-view=unlock]:visible')
                page.fill('[data-vault-view=unlock] [name=credential]', credential)
                page.click('[data-vault-view=unlock] [type=submit]')
            page.wait_for_function("!!window.iChatKeyVault?.current() && typeof conversationsById !== 'undefined' && !!conversationsById[1]")
            page.wait_for_function("typeof chatStartupComplete !== 'undefined' && chatStartupComplete")
            page.evaluate("selectChat(1)")

        def verify_recovery(page, pending):
            # Same profile, new browser process and document session: the
            # persisted envelope must match byte for byte before the app runs.
            assert page.evaluate("() => window.__soakSessionEntries") == 0, \
                "sessionStorage survived the browser process exit"
            snapshot = page.evaluate("() => window.__soakOutbox")
            if pending["key"] in snapshot or "--crash-profile" not in sys.argv:
                assert pending["key"] in snapshot, "pending record missing after browser restart"
                assert json.loads(snapshot[pending["key"]])["envelope"] == pending["envelope"]
            else:
                # The durable journal must restore the identical transport packet
                # even if the process died before localStorage reached disk.
                page.wait_for_function("id => !!chatOutbox.get(id)", arg=pending["id"])
                assert page.evaluate("id => chatOutbox.get(id)?.envelope", pending["id"]) == pending["envelope"]
                stats["journal_only"] += 1
            assert pending["text"] not in pending["payload"], "outbox stored plaintext"
            for stale in set(snapshot) - {pending["key"]}:
                assert not page.evaluate("id => !!chatOutbox.get(id)", json.loads(snapshot[stale])["envelope"]["request_id"]), "settled packet resurrected"
            stats["session_boundaries"] += 1
            stats["pending_recovered"] += 1
            peer.wait_for_function(
                "t => messages.some(m => m.text === t && typeof m.id === 'number')",
                arg=pending["text"], timeout=30000)
            seen = peer.evaluate("t => messages.filter(m => m.text === t).length", pending["text"])
            stats["deliveries"] += seen
            stats["duplicates"] += seen - 1
            page.wait_for_function("!Object.keys(localStorage).some(k => k.startsWith('ichat:outgoing:'))",
                                   timeout=30000)
            page.wait_for_function("t => messages.filter(m => m.text === t).length === 1",
                                   arg=pending["text"], timeout=30000)

        # Start with an established login. A crash immediately after signing
        # in can drop the browser cookie before its first disk checkpoint.
        context, page = launch()
        try:
            open_sender(page, first=True)
        finally:
            context.close()
        stats["journal_only"] = 0
        pending = None
        for index in range(1, rounds + 1):
            text = f"soak-r{index}"
            context, page = launch()
            try:
                open_sender(page, first=False)
                if pending:
                    verify_recovery(page, pending)
                # Drop one send after encryption but before any ACK: a fake
                # success leaves the encrypted envelope pending in localStorage.
                page.evaluate("wsClient.sendPayload = () => true")
                page.fill("#chat-input-textarea", text)
                page.evaluate("sendMessage()")
                page.wait_for_function("Object.keys(localStorage).some(k => k.startsWith('ichat:outgoing:'))")
                keys = page.evaluate("Object.keys(localStorage).filter(k => k.startsWith('ichat:outgoing:'))")
                assert len(keys) == 1, keys
                payload = page.evaluate("key => localStorage[key]", keys[0])
                assert text not in payload, 'plaintext in pending envelope'
                pending = {"key": keys[0], "payload": payload, "text": text}
                pending["envelope"] = json.loads(payload)["envelope"]
                pending["id"] = pending["envelope"]["request_id"]
                stats["injected_losses"] += 1
                if "--crash-profile" in sys.argv:
                    # Crash before the usual localStorage disk checkpoint.
                    # Only the disposable Playwright browser receives this command.
                    from playwright.sync_api import Error
                    page.wait_for_function("id => chatOutbox.get(id)?.attempts > 0", arg=pending["id"])
                    page.evaluate("id => chatOutbox.flush(id)", pending["id"])
                    # Force a missing mirror on alternate rounds, regardless of
                    # platform flush timing. Keep IndexedDB untouched.
                    if index % 2 == 1:
                        page.evaluate("key => localStorage.removeItem(key)", pending["key"])
                    browser = context.browser
                    assert browser and browser.is_connected()
                    cdp = browser.new_browser_cdp_session()
                    try:
                        cdp.send("Browser.crash")
                    except Error:
                        if browser.is_connected():
                            raise
                    assert not browser.is_connected(), "browser did not exit"
                    print(f"Disposable Chromium crashed after enqueue, round {index}")
            finally:
                # Real browser process exit: Playwright tears down the Chromium
                # instance it launched; only the profile directory persists.
                if context.browser and context.browser.is_connected():
                    context.close()
        # A final relaunch recovers the last round's pending envelope.
        context, page = launch()
        try:
            open_sender(page, first=False)
            verify_recovery(page, pending)
        finally:
            context.close()
    assert not soak_errors, soak_errors
    print(soak_summary(stats), "journal-only recoveries:", stats["journal_only"])


def exercise(url, password, secondary_url, restart=None):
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
                page.wait_for_function("typeof conversationsById !== 'undefined' && !!conversationsById[1]")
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

        if "--single-device" in sys.argv:
            page = browser.new_page(viewport={"width": 360, "height": 736})
            page.set_default_timeout(15000)

            def password_login():
                page.goto(url + "/login/?mode=password", wait_until="domcontentloaded")
                page.fill("[name=username]", "syncAlice")
                page.fill("[name=password]", password)
                page.click("#submit-btn")
                page.wait_for_url(url + "/", wait_until="domcontentloaded")

            password_login()
            secret = page.locator("[data-vault-view=backup] output:visible")
            key = secret.inner_text()
            assert key and not page.evaluate("k => JSON.stringify(localStorage).includes(k)", key)
            page.reload(wait_until="domcontentloaded")
            page.wait_for_selector("[data-vault-view=reminder]:visible")
            assert not secret.count()
            page.click("[data-vault-action=backup-confirmed]")
            page.reload(wait_until="domcontentloaded")
            page.wait_for_function("!!iChatKeyVault.current()")
            assert not page.locator("[data-vault-view=reminder]").is_visible()
            print("Unconfirmed backup reminder survives reload and clears on confirmation OK")

            page.evaluate("addNewAccount()")
            page.wait_for_url("**/login/**")
            password_login()
            page.wait_for_function("!!iChatKeyVault.current()")
            logout = "document.querySelector('#key-vault-dialog [data-key-vault-logout=normal]').click()"
            with page.expect_event("dialog") as warning:
                page.once("dialog", lambda dialog: dialog.dismiss())
                page.evaluate(logout)
            assert warning.value.message == page.evaluate("t('vault_logout_single')")
            page.wait_for_selector("#key-vault-dialog[aria-busy]", state="detached")
            assert page.evaluate("!!iChatKeyVault.current()")
            page.once("dialog", lambda dialog: dialog.accept())
            page.evaluate(logout)
            page.wait_for_url("**/login/**")
            password_login()
            page.wait_for_selector("#sidebar-chat-view [data-key-preview]")
            page.evaluate("refreshKeyUI()")
            assert page.locator("#key-status-text").text_content() == page.evaluate("t('vault_locked_device')")
            assert page.locator("#key-info-card").evaluate("el => el.hidden")
            print("Switch, cancelled logout, normal logout and locked status OK")
            page.click("#sidebar-chat-view [data-key-backup]")
            page.wait_for_selector("[data-vault-view=unlock]:visible")
            page.fill("#vault-unlock-credential", key)
            page.click("[data-vault-view=unlock] [type=submit]")
            page.wait_for_function("!!iChatKeyVault.current()")
            page.wait_for_selector("#sidebar-chat-view [data-key-preview]", state="hidden")
            assert not errors, errors
            print("Direct backup recovery on the only device OK")
            browser.close()
            return

        a = login("syncAlice", True, page=browser.new_context().new_page())
        peer = login("syncBob", True)
        send(peer, "before-join")
        received(a, "before-join")
        print("First contact OK")
        weak_network = "--weak-network" in sys.argv
        if "--offline-mutations" in sys.argv or weak_network:
            exercise_outbox_tabs(browser)
            # Drop transport delivery after encryption but before the ACK.
            a.evaluate("wsClient.sendPayload = () => true")
            send(a, "restart-outbox")
            a.wait_for_function("Object.keys(localStorage).some(k => k.startsWith('ichat:outgoing:'))")
            assert not a.evaluate("""Object.keys(localStorage).some(k =>
                k.startsWith('ichat:outgoing:') && localStorage[k].includes('restart-outbox'))""")
            a.reload(wait_until="domcontentloaded")
            received(peer, "restart-outbox")
            a.wait_for_function("!Object.keys(localStorage).some(k => k.startsWith('ichat:outgoing:'))")
            a.wait_for_function("typeof chatStartupComplete !== 'undefined' && chatStartupComplete")
            a.evaluate("selectChat(1)")
            received(a, "restart-outbox")
            received(a, "before-join")
            a.evaluate("syncCatchUp()")
            mid = a.evaluate("messages.find(m => m.text === 'before-join').id")
            a.evaluate("chatConn.disconnect()")
            peer.evaluate("""id => apiFetch('/api/conversations/1/messages/' + id + '/recall/',
                { method: 'POST' })""", mid)
            assert not a.evaluate("id => !!messages.find(m => m.id === id)?.isRecalled", mid)
            a.evaluate("chatConn.networkUp()")
            a.wait_for_function("id => messages.some(m => m.id === id && m.isRecalled)", arg=mid)
            a.reload(wait_until="domcontentloaded")
            a.wait_for_function("typeof chatStartupComplete !== 'undefined' && chatStartupComplete")
            a.evaluate("selectChat(1)")
            a.wait_for_function("id => messages.some(m => m.id === id && m.isRecalled)", arg=mid)
            assert not a.evaluate("messages.some(m => m.text === 'before-join')")
            assert peer.evaluate("messages.filter(m => m.text === 'restart-outbox').length") == 1
            print("Reloaded encrypted outbox, single delivery and offline recall OK")
            # Hold the actual ACK until the sender has read its committed echo.
            a.wait_for_function("vaultSocket.canChat() && !chatSyncInFlight[1]")
            a.evaluate("""() => {
                const original = handleMessageAccepted;
                window.releaseAck = () => { handleMessageAccepted = original; original(window.heldAck); };
                handleMessageAccepted = data => {
                    if (!window.heldAck) { window.heldAck = data; handleMessageAccepted = original; }
                    else original(data);
                };
            }""")
            send(a, "sync-before-ack")
            a.wait_for_function("!!window.heldAck")
            received(peer, "sync-before-ack")
            a.evaluate("syncCatchUp()")
            a.wait_for_function("messages.some(m => m.text === 'sync-before-ack' && typeof m.id === 'number')")
            a.evaluate("releaseAck()")
            assert a.evaluate("messages.filter(m => m.text === 'sync-before-ack').length") == 1
            print("Committed sender echo before delayed ACK OK")
            a.evaluate("""() => {
                window.heldAck = null;
                const original = handleMessageAccepted;
                handleMessageAccepted = data => {
                    window.heldAck = data;
                    handleMessageAccepted = original;
                };
            }""")
            send(a, "history-before-ack")
            a.wait_for_function("!!window.heldAck")
            assert a.evaluate("fetchMessages(1)")
            assert a.evaluate("messages.filter(m => m.text === 'history-before-ack').map(m => typeof m.id)") == ["number"]
            a.evaluate("releaseAck()")
            assert a.evaluate("messages.filter(m => m.text === 'history-before-ack').length") == 1
            print("History before delayed ACK OK")
            a.evaluate("""() => {
                window.heldAck = null;
                const original = handleMessageAccepted;
                handleMessageAccepted = data => {
                    window.heldAck = data;
                    handleMessageAccepted = original;
                };
            }""")
            send(a, "recall-before-ack")
            a.wait_for_function("!!window.heldAck")
            recalled_id = a.evaluate("(heldAck.data || heldAck).message_id")
            a.evaluate("""id => apiFetch('/api/conversations/1/messages/' + id + '/recall/',
                { method: 'POST' })""", recalled_id)
            assert a.evaluate("fetchMessages(1)")
            assert a.evaluate("id => messages.filter(m => m.id === id && m.isRecalled).length", recalled_id) == 1
            assert not a.evaluate("messages.some(m => m.text === 'recall-before-ack')")
            assert not a.evaluate("document.querySelector('#message-history-container').innerText.includes('recall-before-ack')")
            assert a.evaluate("conversationsById[1].last_message_preview !== 'recall-before-ack'")
            a.evaluate("releaseAck()")
            assert a.evaluate("id => messages.filter(m => m.id === id).length", recalled_id) == 1
            print("Recalled history retires optimistic text before delayed ACK OK")
            # Stay in another conversation while the private preview changes offline.
            send(peer, "remove-preview")
            a.wait_for_function("conversationsById[1].last_message_preview === 'remove-preview'")
            peer.wait_for_function("messages.some(m => m.text === 'remove-preview' && typeof m.id === 'number')")
            latest = peer.evaluate("messages.find(m => m.text === 'remove-preview').id")
            a.evaluate("selectChat(2)")
            a.wait_for_function("Number(activeChatId) === 2")
            a.evaluate("chatConn.disconnect()")
            peer.evaluate("""id => apiFetch('/api/conversations/1/messages/' + id + '/recall/',
                { method: 'POST' })""", latest)
            a.evaluate("chatConn.networkUp()")
            a.wait_for_function("conversationsById[1].last_message_data?.recalled_at && "
                                "conversationsById[1].last_message_preview !== 'remove-preview'")
            assert a.evaluate("Number(activeChatId)") == 2
            print("Offline recall refreshes inactive sidebar without switching chats OK")
            if weak_network:
                # Deterministic loss and latency on the catch-up API ONLY:
                # every /sync/ attempt is aborted while broken, then a fixed
                # in-handler latency (dispatcher-friendly wait_for_timeout,
                # never a blocking sleep) precedes the one healed request.
                latency_ms = 400
                hits = {"lost": 0, "throttled": 0}
                broken = [True]

                def throttled_sync(route):
                    if broken[0]:
                        hits["lost"] += 1
                        route.abort("connectionclosed")
                        return
                    hits["throttled"] += 1
                    a.wait_for_timeout(latency_ms)
                    route.continue_()

                a.route("**/api/conversations/*/sync/**", throttled_sync)
                try:
                    # Reload into the loss window; the route survives the
                    # navigation and the startup walk aborts against it.
                    a.reload(wait_until="domcontentloaded")
                    a.wait_for_function("typeof chatStartupComplete !== 'undefined' && chatStartupComplete")
                    a.evaluate("selectChat(1)")
                    received(a, "restart-outbox")  # history fully rendered
                    a.wait_for_function(
                        "typeof chatSyncInFlight === 'object' && !chatSyncInFlight[1] && vaultSocket.canChat()")
                    # Stay disconnected until finally: a reconnect would replay
                    # the missed message through other channels and race the
                    # delayed catch-up route.
                    a.evaluate("chatConn.disconnect()")
                    baseline = hits["lost"]
                    send(peer, "weak-network")
                    peer.wait_for_function("messages.some(m => m.text === 'weak-network' && typeof m.id === 'number')")
                    # Only the failing catch-up API can deliver the missed
                    # message: no realtime replay after a disconnected send.
                    # Drive the catch-up explicitly while the route is broken.
                    a.evaluate("syncCatchUp()")
                    a.wait_for_function("typeof chatSyncInFlight === 'object' && !chatSyncInFlight[1]")
                    assert hits["lost"] > baseline and not hits["throttled"], hits
                    assert not a.evaluate("messages.some(m => m.text === 'weak-network')")
                    # Heal the route and recover through an explicit delayed
                    # catch-up while still disconnected.
                    broken[0] = False
                    started = time.monotonic()
                    a.evaluate("syncCatchUp()")
                    a.wait_for_function("typeof chatSyncInFlight === 'object' && !chatSyncInFlight[1]")
                    recovery_seconds = time.monotonic() - started
                    assert hits["throttled"] >= 1 and recovery_seconds >= latency_ms / 1000, (hits, recovery_seconds)
                    a.wait_for_function("messages.some(m => m.text === 'weak-network')")
                    healed = hits["throttled"]
                    # A healed cursor walk must not re-apply anything.
                    a.evaluate("syncCatchUp()")
                    a.wait_for_function("typeof chatSyncInFlight === 'object' && !chatSyncInFlight[1]")
                    assert hits["throttled"] > healed, hits
                    assert a.evaluate("messages.filter(m => m.text === 'weak-network').length") == 1
                    assert peer.evaluate("messages.filter(m => m.text === 'weak-network').length") == 1
                    print(f"Weak network: {hits['lost']} hits lost, recovery on throttled catch-up "
                          f"in {recovery_seconds:.1f}s, no duplicates OK")
                finally:
                    broken[0] = False
                    a.unroute("**/api/conversations/*/sync/**", throttled_sync)
                    a.evaluate("chatConn.networkUp()")
            if weak_network and restart:
                # Real local Daphne restart: both clients must auto-reconnect
                # and deliver exactly once, with no manual networkUp here.
                restart()
                for page in (peer, a):
                    page.wait_for_function("vaultSocket.canChat()", timeout=30000)
                send(peer, "after-server-restart")
                received(peer, "after-server-restart")
                received(a, "after-server-restart")
                assert peer.evaluate("messages.filter(m => m.text === 'after-server-restart').length") == 1
                assert a.evaluate("messages.filter(m => m.text === 'after-server-restart').length") == 1
                print("Server restart auto-reconnect and single delivery OK")
            soak_rounds = soak_round_count(sys.argv)
            if soak_rounds:
                exercise_reliability_soak(pw, url, password, recovery["syncAlice"], peer, soak_rounds)
            browser.close()
            return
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
        second.once("dialog", lambda dialog: dialog.accept())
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
        b.once("dialog", lambda dialog: dialog.accept())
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
    if "--crash-profile" in sys.argv and "--reliability-soak" not in sys.argv:
        raise SystemExit("--crash-profile requires --reliability-soak")
    if "--weak-network" in sys.argv and not __debug__:
        raise SystemExit("--weak-network needs unoptimized Python: -O would strip its assertions")
    if "--reliability-soak" in sys.argv and "--weak-network" not in sys.argv:
        raise SystemExit("--reliability-soak runs inside the --weak-network regression")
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
        daphne_cmd = [
            sys.executable, "-m", "daphne",
            "-e", f"tcp:port={port}:interface=127.0.0.1",
            "-e", f"tcp:port={secondary.split(':')[1]}:interface=127.0.0.1",
            "dual_entry:application",
        ]
        server = subprocess.Popen(
            daphne_cmd, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

        def restart_server():
            # Stop and relaunch only this temporary Daphne instance, then wait
            # until both loopback listeners accept connections again.
            nonlocal server
            server.terminate()
            server.wait(timeout=10)
            time.sleep(.3)
            server = subprocess.Popen(
                daphne_cmd, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            for _ in range(100):
                with socket.socket() as first, socket.socket() as other:
                    if (first.connect_ex(("127.0.0.1", port)) == 0
                            and other.connect_ex(("127.0.0.1", int(secondary.split(':')[1]))) == 0):
                        break
                if server.poll() is not None:
                    raise RuntimeError("Restarted test server failed to start")
                time.sleep(.1)
            else:
                raise RuntimeError('Restarted Daphne listeners did not become ready')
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
            exercise("http://" + address, password, "http://" + secondary, restart_server)
        finally:
            server.terminate()
            server.wait(timeout=10)
            time.sleep(.3)


if __name__ == "__main__":
    main()
