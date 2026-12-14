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

        def login(name, first=False, page=None, recover=False, resume=None, manual=None, entry=url):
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
                page.wait_for_selector(".key-sync-placeholder")
                assert not page.locator("#key-vault-dialog").is_visible()
                assert not page.locator("#chat-input-textarea").is_visible()
                assert "before-join" not in page.locator("body").inner_text()
                print("Keyless chat preview OK")
            if manual or resume:
                provider = manual or resume
                if resume:
                    page.evaluate("selectChat(1)")
                    page.wait_for_selector(".key-sync-placeholder")
                provider.goto(url, wait_until="domcontentloaded")
                provider.wait_for_function("!!window.iChatKeyVault?.current()")
                provider.evaluate("document.querySelector('[data-open-key-vault]').click()")
                provider.click('[data-vault-view=manage] button[type=submit]')
                digits = provider.locator('[data-vault-sas-digits]:visible').inner_text()
                assert len(digits) == 6 and digits.isdigit()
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
                    page.fill('[data-vault-code]', digits)
                    page.click('[data-vault-action=pair-match]')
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
        with qr.expect_response(url + "/login/qr/start/") as challenge:
            qr.goto(url + "/login/", wait_until="domcontentloaded")
        # Simulate the scanner opening the fixture QR on the unlocked device.
        fallback.goto(url + "/login/qr/confirm/" + challenge.value.json()["token"] + "/",
                      wait_until="domcontentloaded")
        fallback.click("#qr-confirm-submit")
        fallback.wait_for_url(url + "/", wait_until="domcontentloaded")
        qr.wait_for_url(url + "/", wait_until="domcontentloaded")
        follower = desktop.new_page()
        follower.goto(url + "/", wait_until="domcontentloaded")
        for tab in (qr, follower):
            tab.wait_for_function("!!window.iChatKeyVault?.current() && !!conversationsById[1]")
            tab.evaluate("selectChat(1)")
            received(tab, "before-join")
        assert qr.evaluate("iChatKeyVault.current().messageDevice().device_id") == follower.evaluate(
            "iChatKeyVault.current().messageDevice().device_id")
        print("QR authorization and two tabs OK")
        qr.close()
        follower.close()
        fallback.goto("about:blank")
        sender = login("syncAlice", manual=fallback)
        received(sender, "before-join")
        await_version = "iChatKeyVault.current()?.compatSyncStatus().activeKeyVersion"
        version = sender.evaluate(await_version)
        sender.evaluate("iChatKeyVault.current().rotateCompatKey()")
        fallback.wait_for_function(await_version + " > " + str(version))
        print("Manual six digits and post-pairing rotation OK")
        sender.close()
        fallback.close()
        clean = browser.new_page()
        clean.goto(url + "/login/?mode=password", wait_until="domcontentloaded")
        clean.fill("[name=username]", "syncAlice")
        clean.fill("[name=password]", password)
        clean.click("#submit-btn")
        clean.wait_for_selector(".key-sync-placeholder")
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
        # Model the secondary listener's proxy header on both HTTP and WebSocket.
        (Path(temp) / "secondary_settings.py").write_text(
            "from sync_fixture_settings import *\nASGI_APPLICATION='secondary_asgi.application'\n", encoding="utf8")
        (Path(temp) / "secondary_asgi.py").write_text(
            "from ichat_pro.asgi import application as app\n"
            "async def application(scope, receive, send):\n"
            "    scope['headers'].append((b'x-ichat-entry', b'secondary'))\n"
            "    await app(scope, receive, send)\n", encoding="utf8")
        server = subprocess.Popen([sys.executable, "manage.py", "runserver", address, "--noreload"], env=env,
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        alt = subprocess.Popen([sys.executable, "manage.py", "runserver", secondary, "--noreload"],
                               env=dict(env, DJANGO_SETTINGS_MODULE="secondary_settings"),
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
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
            alt.terminate()
            alt.wait(timeout=10)
            server.terminate()
            server.wait(timeout=10)
            time.sleep(.3)


if __name__ == "__main__":
    main()
