"""Isolated Chromium acceptance for encrypted search and persistent file transfers."""
import hashlib
import sys

import demo_stage as stage


def restore(page):
    page.reload(wait_until="domcontentloaded")
    page.wait_for_function("!!window.iChatKeyVault?.current() && !!conversationsById[1]")
    page.evaluate("selectChat(1)")
    page.wait_for_selector("#chat-input-textarea")


def run(url, passwords, output, temp, check, first_client=None):
    from playwright.sync_api import sync_playwright
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        a, b = [browser.new_page() for _ in range(2)]
        errors = []
        for page in (a, b):
            page.on("pageerror", lambda error: errors.append(str(error)[:160]))
        stage.login(a, url, "demo_wanqing", passwords[0], True)
        stage.login(b, url, "demo_zhiyuan", passwords[1], True)
        create = """() => new File([new Uint8Array(2*1024*1024 + 17).fill(9)], 'resume.bin',
            {type:'application/octet-stream',lastModified:111})"""
        await_first = """async () => {
            const session = new iChatFileTransfer.UploadSession(makeFile(), 1, 'single', 'file');
            await session.init();
            await session._uploadChunk(0);
            return session.fileId;
        }"""
        a.evaluate("() => { window.makeFile = " + create + "; }")
        fid = a.evaluate(await_first)
        restore(a)
        a.evaluate("() => { window.makeFile = " + create + "; }")
        puts = []
        a.on("request", lambda req: puts.append(req.url.split("/")[-2])
             if req.method == "PUT" and "/chunks/" in req.url else None)
        with a.expect_file_chooser(timeout=8000) as picker:
            a.locator('[data-i18n-title="attach_document"]').click()
        picker.value.set_files({"name": "resume.bin", "mimeType": "application/octet-stream",
                                "buffer": bytes([9]) * (2*1024*1024 + 17)})
        button = b.locator(f'.file-download-btn[data-file-id="{fid}"]')
        button.wait_for(timeout=15000)
        assert sorted(puts) == ["1", "2"], puts
        print("upload restored after reload: only missing chunks sent")
        b.route("**/api/files/*/chunks/1/", lambda route: route.abort())
        button.click()
        button.filter(has_text="继续下载").wait_for(timeout=12000)
        b.unroute("**/api/files/*/chunks/1/")
        restore(b)
        gets = []
        b.on("request", lambda req: gets.append(req.url.split("/")[-2])
             if "/chunks/" in req.url and req.method == "GET" else None)
        with b.expect_download(timeout=15000) as download:
            button.click()
        digest = hashlib.sha256(download.value.path().read_bytes()).hexdigest()
        assert digest == hashlib.sha256(bytes([9]) * (2*1024*1024 + 17)).hexdigest()
        assert 0 < len(gets) < 3, gets
        print("download restored after reload, byte digest OK", gets)
        stage.chat(a, "deep-needle-417")
        stage.seen(b, "deep-needle-417")
        for i in range(31):
            text = f"page-boundary-{i}-end"
            stage.chat(a, text)
            stage.seen(b, text)
        restore(b)
        stage.seen(b, "page-boundary-30-end")
        for scope in ["current", "all"]:
            summary = b.evaluate("scope => HistorySearch.search({scope,query:'deep-needle-417'})", scope)
            print(scope, summary["stats"])
            assert len(summary["results"]) == 1
            assert summary["stats"]["pagesFetched"] >= 2
        b.locator("#chat-header-search-btn").click()
        b.locator(".hs-input").wait_for(timeout=5000)
        b.locator(".hs-close").click()
        b.evaluate("navigateSidebar('search')")
        b.locator("#history-global-btn").click()
        b.locator(".hs-input").fill("deep-needle-417")
        b.locator(".hs-go").click()
        b.locator(".hs-result").click(timeout=15000)
        stage.seen(b, "deep-needle-417")
        b.evaluate("navigateSidebar('privacy-security')")
        b.locator('[data-detail="who_can_add_me_to_groups"]').click()
        with b.expect_response(lambda r: '/api/privacy/settings/' in r.url and r.request.method == 'POST') as saved:
            b.locator('#privacy-detail-view [data-option="nobody"]').click()
        assert saved.value.json()['settings']['who_can_add_me_to_groups'] == 'nobody'
        restore(b)
        b.evaluate("navigateSidebar('privacy-security')")
        b.locator('[data-detail="who_can_add_me_to_groups"]').click()
        b.locator('#privacy-detail-view [data-option="nobody"].is-selected').wait_for(timeout=5000)
        restore(b)
        b.evaluate("navigateSidebar('privacy-security')")
        b.locator('a[href="/settings/login-step/"]').click()
        b.wait_for_url("**/settings/login-step/")
        assert not errors, errors
        print("UI: search, privacy persistence and login step OK")
        browser.close()


if __name__ == "__main__":
    sys.argv = [sys.argv[0], "--check"]
    stage.run = run
    stage.main()
