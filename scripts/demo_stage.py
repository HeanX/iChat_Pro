"""本地双人中文加密聊天演示。临时 SQLite + 单端口 Daphne + 两个独立 Chromium。

默认:有界面运行,演示完成后保持打开,直到按 Ctrl+C 结束并清理。
--check:无头自动验收,并保存两张截图到 --output 指定目录。

R6 --check 增补:两位用户必须按已知消息正文定位到消息编号,打开加密详情
页,并对照真实历史接口返回的服务器信封核验算法、编号、密文片段与认证
文案;详情模块缺失、字段不符或截图缺失都会报错,而不是"页面里有数字"
就算通过。核验逻辑拆成纯函数(detail_failures 等),由
scripts/test_demo_stage.py 做负向回归。
"""
import argparse
import asyncio
import contextlib
import hashlib
import os
import secrets
import socket
import struct
import subprocess
import sys
import tempfile
import time
import zlib
from pathlib import Path

# 注意:playwright 一律延迟导入(见 run/locate_message/extract_detail),
# 纯函数单测环境无需安装 playwright 也能导入本模块。


# ── R6 加密详情验收:常量与纯函数(不触网、不依赖浏览器,可单测) ─────────

# 与 static/js/e2ee-details.js 保持一致的算法标识与展示规则。
V3_ALGORITHM = "HPKE-Auth-P256-MEK-v3"
V2_HPKE_ALGORITHM = "HPKE-Auth-P256-HKDF-SHA256-AES256GCM"
LEGACY_ALGORITHM = "AES-256-GCM"
MAX_FRAGMENT_CHARS = 16
# 详情页允许出现的认证文案(zh)。只有 v3 携带逐条发送设备签名,才允许
# "已通过认证";v2 HPKE 与旧版无逐条签名,只允许中性文案,禁止
# "已认证 · 历史密钥"等声称签名有效的说法。
AUTH_VERIFIED_TEXT = "已通过认证"
AUTH_LEGACY_TEXT = "未认证（旧版格式）"
AUTH_UNSIGNED_CHIP_TEXTS = frozenset({"无法判定", "信任记录未匹配"})
AUTH_SIGNED_CHIP_TEXTS = frozenset({AUTH_VERIFIED_TEXT})
AUTH_LEGACY_CHIP_TEXTS = AUTH_UNSIGNED_CHIP_TEXTS | {AUTH_LEGACY_TEXT}
AUTH_ALLOWED_TEXTS = AUTH_SIGNED_CHIP_TEXTS | AUTH_LEGACY_CHIP_TEXTS
# v2 徽章对应的说明文本(zh),详情页渲染在 .e2ee-verdict-desc 里。
# 中性徽章不得配上声称"签名已验证"之类的文字。
AUTH_CHIP_DESC_TEXTS = {
    "无法判定": frozenset({
        "消息已解密，当前记录未提供独立的发送设备签名验证结果。",
        "当前信息不足，不能给出安全结论。",
    }),
    "信任记录未匹配": frozenset({
        "发送方密钥版本未与当前信任记录匹配，客户端没有可确认发送方签名真实性的证据。",
    }),
}


class DemoCheckError(RuntimeError):
    """--check 验收失败。用 RuntimeError 而非 assert,python -O 下依然生效。"""


def require(condition, message):
    """验收断言:抛 DemoCheckError,不会被 python -O 跳过。"""
    if not condition:
        raise DemoCheckError(message)


def expected_fragment(ciphertext):
    """复刻前端截取规则:只展示密文前一半(上限 16 字符)并标注截断。"""
    chars = list(str(ciphertext or ""))
    shown = min(len(chars) // 2, MAX_FRAGMENT_CHARS)
    return "".join(chars[:shown]), len(chars), shown < len(chars)


def server_cipher_text(record):
    """按算法严格取服务器信封里本次消息实际使用的密文列。

    v3 只读 body_ciphertext 列,其余算法只读 ciphertext 列;两列互相
    独立,不合并、不借用,避免把 v3 的密文放进错误的列。
    """
    if not isinstance(record, dict):
        return None
    key = "body_ciphertext" if record.get("algorithm") == V3_ALGORITHM else "ciphertext"
    value = record.get(key)
    return value if isinstance(value, str) and value else None


def expected_detail(record, message_id):
    """按真实历史接口返回的服务器信封,构造详情页"应该"显示的内容。"""
    require(isinstance(record, dict), f"历史接口未返回 {message_id} 号消息的信封")
    algorithm = record.get("algorithm")
    require(isinstance(algorithm, str) and algorithm,
            f"{message_id} 号消息缺少算法字段,无法核验")
    ciphertext = server_cipher_text(record)
    if algorithm == V3_ALGORITHM and ciphertext is None:
        # v3 的密文只应存在于 body_ciphertext 列;若该列缺失,即使
        # ciphertext 列有值也不许借用,必须报错而不是将就核验。
        require(False,
                f"{message_id} 号 v3 消息缺少 body_ciphertext 字段,不能借用 ciphertext 列")
    require(ciphertext is not None, f"{message_id} 号消息缺少可查的密文字段")
    fragment, total, truncated = expected_fragment(ciphertext)
    require(bool(fragment), f"{message_id} 号消息密文为空,无法核验片段")
    if algorithm == V3_ALGORITHM:
        allowed_chips = AUTH_SIGNED_CHIP_TEXTS
        no_sender_signature = False
    elif algorithm == LEGACY_ALGORITHM:
        allowed_chips = AUTH_LEGACY_CHIP_TEXTS
        no_sender_signature = True
    else:
        allowed_chips = AUTH_UNSIGNED_CHIP_TEXTS
        no_sender_signature = True
    return {
        "algorithm": algorithm,
        "number": int(message_id),
        "ciphertext": ciphertext,
        "fragment": fragment,
        "fragment_chars": total,
        "fragment_shown": len(fragment),
        "truncated": truncated,
        # 只有 v3 携带发送设备签名;其余算法不得声称"已通过认证"。
        "no_sender_signature": no_sender_signature,
        # 该算法在详情页允许出现的认证文案集合。
        "allowed_chips": allowed_chips,
    }


def detail_failures(detail, expected, plaintext=""):
    """把详情页实际渲染内容与服务器信封逐项对照,返回全部不符点。

    detail 字段:algorithm/number/fragment/hint/auth_chip/active_id/sheet_text。
    明文与完整密文都不允许出现在详情页上。
    """
    if not isinstance(detail, dict):
        return ["详情页未能渲染出可检查的状态"]
    failures = []
    if detail.get("algorithm") != expected["algorithm"]:
        failures.append("算法与历史接口返回的服务器信封不一致")
    if str(detail.get("number") or "") != "#" + str(expected["number"]):
        failures.append("消息编号与按正文定位到的消息不一致")
    fragment = detail.get("fragment")
    if not isinstance(fragment, str) or fragment != expected["fragment"]:
        failures.append("密文片段与服务端信封不一致")
    elif len(fragment) > MAX_FRAGMENT_CHARS:
        failures.append("密文片段超出展示上限")
    hint = detail.get("hint") or ""
    if ("开头 %d 个字符" % expected["fragment_shown"]) not in hint or \
            ("共 %d 个字符" % expected["fragment_chars"]) not in hint:
        failures.append("片段提示文案与实际截取长度不一致")
    sheet_text = detail.get("sheet_text") or ""
    if expected["truncated"] and expected["ciphertext"] in sheet_text:
        failures.append("详情页展示了完整密文")
    if plaintext and plaintext in sheet_text:
        failures.append("详情页展示了消息明文")
    chip = str(detail.get("auth_chip") or "").strip()
    if chip not in AUTH_ALLOWED_TEXTS:
        failures.append("认证文案不在已知文案集合内")
    elif chip not in expected["allowed_chips"]:
        failures.append("无逐条签名的消息不得声称已通过认证"
                        if expected["no_sender_signature"]
                        else "带逐条签名的消息认证文案应为「已通过认证」")
    desc = str(detail.get("verdict_desc") or "").strip()
    allowed_descs = AUTH_CHIP_DESC_TEXTS.get(chip)
    if allowed_descs is not None and \
            expected["algorithm"] not in (V3_ALGORITHM, LEGACY_ALGORITHM) and \
            desc not in allowed_descs:
        # v2 的中性徽章必须配上对应的中性说明文本,不许借 v3 的"已验证"文案。
        failures.append("认证说明文本与所选认证徽章不匹配")
    if str(detail.get("active_id") or "") != str(expected["number"]):
        failures.append("选择器高亮编号与所选消息不一致")
    return failures


# ── 页面内执行的核验脚本(只回传状态与长度,不回传明文/完整密文) ──────────

LOCATE_MESSAGE_JS = """body => {
    const list = (typeof messages !== 'undefined' ? messages : []).filter(
        m => m && typeof m.text === 'string' && m.text.includes(body));
    const target = list.length ? list[list.length - 1] : null;
    return target ? { id: target.id, isSelf: target.isSelf === true } : null;
}"""

NUMBER_MATCH_JS = """id => {
    const sheet = document.querySelector('#e2ee-details-sheet');
    const values = sheet ? sheet.querySelectorAll('.e2ee-detail-value') : [];
    return values.length >= 2 && values[1].textContent.trim() === '#' + id;
}"""

DETAIL_STATE_JS = """() => {
    const sheet = document.querySelector('#e2ee-details-sheet');
    if (!sheet) return null;
    const values = sheet.querySelectorAll('.e2ee-detail-value');
    const fragment = sheet.querySelector('.e2ee-detail-fragment');
    const hint = sheet.querySelector('.e2ee-detail-hint');
    const chip = sheet.querySelector('.e2ee-verdict-chip');
    const desc = sheet.querySelector('.e2ee-verdict-desc');
    const active = sheet.querySelector('.e2ee-pick-row.is-active');
    return {
        algorithm: values.length > 0 ? values[0].textContent.trim() : null,
        number: values.length > 1 ? values[1].textContent.trim() : null,
        fragment: fragment ? fragment.textContent.replace(/…\\s*$/, '') : null,
        hint: hint ? hint.textContent.trim() : null,
        auth_chip: chip ? chip.textContent.trim() : null,
        verdict_desc: desc ? desc.textContent.trim() : null,
        active_id: active ? active.getAttribute('data-e2ee-id') : null,
        sheet_text: sheet.innerText,
    };
}"""

HISTORY_JS = """async cid => {
    const data = await apiFetch('/api/conversations/' + cid + '/messages/?page=1&per_page=50');
    const map = {};
    for (const m of (data.messages || [])) {
        // body_ciphertext 与 ciphertext 是两列独立字段,各自原样保留,
        // 不做合并回退,避免把 v3 的密文写进错误的列。
        map[m.id] = {
            algorithm: m.algorithm || null,
            body_ciphertext: (typeof m.body_ciphertext === 'string' && m.body_ciphertext)
                ? m.body_ciphertext : null,
            ciphertext: (typeof m.ciphertext === 'string' && m.ciphertext)
                ? m.ciphertext : null,
        };
    }
    return map;
}"""

# 演示最后两条文本:晚晴自发的最新一条、晚晴收到(志远自发)的最新一条。
SELF_SENT_BODY = "晚上演示加油"
RECEIVED_BODY = "晚上见"


def fetch_history_map(page):
    """在页面内调用真实历史接口,取回服务器信封(算法 + 密文)。"""
    cid = page.evaluate("Number(activeChatId)")
    require(cid == cid and cid > 0, "未能确定当前会话编号")
    records = page.evaluate(HISTORY_JS, cid)
    require(isinstance(records, dict) and records, "历史接口未返回消息信封")
    return {int(k): v for k, v in records.items()}


def locate_message(page, body):
    """按已知消息正文在页面消息列表里定位消息编号(异步补齐有界等待)。"""
    from playwright.sync_api import TimeoutError as PlaywrightTimeoutError
    try:
        info = page.wait_for_function(LOCATE_MESSAGE_JS, arg=body, timeout=15000)
    except PlaywrightTimeoutError:
        raise DemoCheckError("未能按已知正文在消息列表中定位到消息编号")
    return info.json_value()


def _open_e2ee_details(page):
    """打开当前会话的加密详情弹层:等待可见入口并点击(顶栏锁形徽章或旧版底栏横幅)。"""
    from playwright.sync_api import TimeoutError as PlaywrightTimeoutError
    combined = page.locator("#chat-header-e2ee-badge, #chat-input-security-banner").first
    try:
        combined.wait_for(state="visible", timeout=15000)
    except PlaywrightTimeoutError:
        raise DemoCheckError("未找到可见的端到端加密详情入口（顶栏徽章或底栏横幅）")
    combined.click(timeout=15000)


def _capture_failure_artifacts(output, pages, errors, exc):
    """失败时尽力留存双端截图与错误日志,便于 CI/排障复核(#184/#196)。"""
    try:
        output.mkdir(parents=True, exist_ok=True)
        for idx, page in enumerate(pages):
            name = "failure-wanqing.png" if idx == 0 else f"failure-client-{idx + 1}.png"
            try:
                page.screenshot(path=str(output / name), animations="disabled")
            except Exception:
                pass
        log_lines = [f"Exception: {type(exc).__name__}: {exc}"]
        if errors:
            log_lines.append("Page/API errors:")
            log_lines.extend(f"  - {e}" for e in errors)
        (output / "failure-errors.log").write_text("\n".join(log_lines) + "\n", encoding="utf8")
    except Exception:
        pass


def extract_detail(page, mid, label):
    """打开详情页,经选择器切换到指定编号并回传实际渲染内容。"""
    from playwright.sync_api import TimeoutError as PlaywrightTimeoutError
    _open_e2ee_details(page)
    page.wait_for_selector("#e2ee-details-sheet", state="visible", timeout=15000)
    button = f'#e2ee-details-sheet [data-e2ee-id="{mid}"]'
    try:
        page.wait_for_selector(button, timeout=15000)
    except PlaywrightTimeoutError:
        raise DemoCheckError(f"{label}: {mid} 号消息未列入详情选择器(只有可查消息才应列入)")
    page.click(button)
    try:
        page.wait_for_function(NUMBER_MATCH_JS, arg=str(mid), timeout=15000)
    except PlaywrightTimeoutError:
        raise DemoCheckError(f"{label}: 选择器切换后编号未变为 {mid} 号消息")
    detail = page.evaluate(DETAIL_STATE_JS)
    page.keyboard.press("Escape")
    page.wait_for_selector("#e2ee-details-sheet", state="hidden", timeout=15000)
    return detail


def verify_e2ee_details(wanqing, zhiyuan):
    """两人各自核验自己发送与收到的最新文本详情,并对照历史接口。"""
    found = {}
    for label, page in (("晚晴", wanqing), ("志远", zhiyuan)):
        history = fetch_history_map(page)
        per_user = {}
        for body, expect_self in ((SELF_SENT_BODY, page is wanqing), (RECEIVED_BODY, page is zhiyuan)):
            info = locate_message(page, body)
            require(info, f"{label}: 按已知正文未能定位到消息")
            require(info.get("isSelf") == expect_self,
                    f"{label}: 按正文定位到的消息发送方向不符")
            mid = int(info["id"])
            per_user[body] = mid
            expected = expected_detail(history.get(mid), mid)
            detail = extract_detail(page, mid, label)
            failures = detail_failures(detail, expected, plaintext=body)
            require(not failures,
                    f"{label}: {mid} 号消息详情核验失败: " + "; ".join(failures))
            print(f"  {label} 核验{'自发' if expect_self else '收到'}的"
                  f" {mid} 号文本消息详情 OK")
        found[label] = per_user
    for body in (SELF_SENT_BODY, RECEIVED_BODY):
        require(found["晚晴"][body] == found["志远"][body],
                "两位用户对同一正文核到的消息编号不一致")


# ── #184:Electron(first_client 非 None)在 --check 详情核验后的增补验收 ────

def verify_electron_logged_in(wanqing, zhiyuan):
    """登录态刷新后历史复现、去重收发,以及私聊/群聊通知预览开关往返核验。"""
    for page in (wanqing, zhiyuan):
        page.reload(wait_until="domcontentloaded")
        page.wait_for_function("!!window.iChatKeyVault?.current()")
        page.evaluate("selectChat(1)")
        seen(page, SELF_SENT_BODY)
        seen(page, RECEIVED_BODY)
    print("Electron: 登录态刷新后密钥库与最后两条消息复现 OK")
    bodies = ("刷新后核验·晚晴新消息", "刷新后核验·志远新消息")
    chat(wanqing, bodies[0])
    seen(zhiyuan, bodies[0])
    chat(zhiyuan, bodies[1])
    seen(wanqing, bodies[1])
    for page in (wanqing, zhiyuan):
        for body in bodies:
            count = page.evaluate(
                "t => (typeof messages !== 'undefined' ? messages : [])"
                ".filter(m => m && m.text === t).length", body)
            require(count == 1, f"刷新后新消息「{body}」出现 {count} 次,应恰好一次")
    print("Electron: 刷新后双向新消息在两位用户处均恰好一次 OK")
    page = wanqing
    page.evaluate("navigateSidebar('notifications')")
    page.wait_for_function("!!window.notifSettingsLoaded")
    for ident in ("notif-private-preview", "notif-groups-preview"):
        require(page.locator("#" + ident).is_checked(), f"{ident} 初始应为开启")
        for expected in (False, True):
            with page.expect_response(
                    lambda r: r.request.method == "PUT"
                    and "/api/settings/notifications/update/" in r.url) as response:
                page.locator("#" + ident + " + *").click()
            require(response.value.status == 200, f"{ident} 更新接口未返回 200")
            page.wait_for_function(
                "([id, v]) => document.getElementById(id).checked === v",
                arg=[ident, expected])
    page.wait_for_function(
        "() => { const el = document.querySelector('#sidebar-container');"
        " return el && el.scrollTop === 0; }")
    page.evaluate("navigateSidebar('chat')")
    page.wait_for_selector("#chat-header-normal", state="visible")
    print("Electron: 私聊/群聊预览开关关-开各一次 PUT 200,侧栏回顶并返回聊天 OK")


# ── 演示主体 ─────────────────────────────────────────────────────────────

def make_png(width, height, top, bottom):
    """无第三方依赖地生成一张演示主题的渐变配色样张。"""
    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(
            ">I", zlib.crc32(tag + data) & 0xffffffff)
    rows = b"".join(
        b"\x00" + b"".join(bytes(
            int(top[i] + (bottom[i] - top[i])
                * ((x / (width - 1) + y / (height - 1)) / 2))
            for i in range(3))
            for x in range(width))
        for y in range(height))
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr)
            + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b""))


def login(page, url, name, password, first):
    page.add_init_script("localStorage.setItem('ichat_lang', 'zh')")
    page.goto(url + "/login/?mode=password", wait_until="domcontentloaded")
    page.fill('[name=username]', name)
    page.fill('[name=password]', password)
    page.click("#submit-btn")
    page.wait_for_url(url + "/", wait_until="domcontentloaded")
    if first:
        page.wait_for_selector('[data-vault-view=backup] output:visible')
        page.click('[data-vault-action=saved]')
    page.wait_for_function("!!window.iChatKeyVault?.current()")
    page.wait_for_function("typeof conversationsById !== 'undefined' && !!conversationsById[1]")
    page.evaluate("selectChat(1)")
    return page


def chat(page, text):
    page.fill("#chat-input-textarea", text)
    page.evaluate("sendMessage()")


def seen(page, text):
    page.wait_for_function("text => document.body.innerText.includes(text)", arg=text)


def sha_hex(page, file_id):
    """接收端真实拉取、解密文件并计算摘要,用于核验字节一致。"""
    return page.evaluate("""async fid => {
        const result = await iChatFileTransfer.fetchAndDecryptFile(parseInt(fid), 'single');
        const digest = await crypto.subtle.digest('SHA-256', await result.blob.arrayBuffer());
        return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
    }""", file_id)


def transfer(sender, receiver, path, kind, expect_size, index, total):
    """通过真实文件选择器发送图片/文件,并在接收端核验解密结果。"""
    known_ids = sender.evaluate("""() => [...document.querySelectorAll(
        '.message-bubble-custom[data-file-id]')]
        .map(b => b.getAttribute('data-file-id')).filter(Boolean)""")
    with sender.expect_file_chooser() as chooser:
        sender.evaluate("([cid, kind]) => iChatFileTransfer.showFilePicker(cid, 'single', kind)",
                        [sender.evaluate("Number(activeChatId)"), kind])
    chooser.value.set_files(str(path))
    if kind == "image":
        sender.click("#image-upload-modal .image-upload-send")
    file_id = sender.wait_for_function("""ids => {
        const bubbles = document.querySelectorAll('.message-bubble-custom[data-file-id]');
        const values = [...bubbles].map(b => b.getAttribute('data-file-id')).filter(Boolean);
        return values.find(id => !ids.includes(id)) || null;
    }""", arg=known_ids).json_value()
    selector = f'.message-bubble-custom[data-file-id="{file_id}"]'
    if kind == "image":
        receiver.wait_for_selector(selector + ' .file-image-frame.is-loaded img')
        width = receiver.evaluate(
            f"document.querySelector('{selector} img').naturalWidth")
        require(width == expect_size, f"图片宽度 {width} 与预期 {expect_size} 不符")
    else:
        receiver.wait_for_selector(selector + ' .file-download-btn')
    digest = sha_hex(receiver, file_id)
    require(digest == hashlib.sha256(path.read_bytes()).hexdigest(),
            "解密结果与原始文件不一致")
    print(f"  [{index}/{total}] {'图片' if kind == 'image' else '文件'}"
          f"「{path.name}」发送并端到端解密核验 OK")


# ── 截图新鲜度:输出目录可能残留上一次运行的旧截图 ────────────────────────

SCREENSHOT_NAMES = ("wanqing.png", "zhiyuan.png", "encryption.png")


def clear_stale_screenshots(output, names=SCREENSHOT_NAMES):
    """删除输出目录中上次运行残留的同名截图,避免旧图冒充本次产物。"""
    removed = []
    for name in names:
        shot = Path(output) / name
        if shot.is_file():
            shot.unlink()
            removed.append(name)
    return removed


def stale_screenshot_failures(output, started_at, names=SCREENSHOT_NAMES):
    """逐张核对截图:存在、非空,且修改时间不早于本次运行开始时刻。"""
    failures = []
    for name in names:
        shot = Path(output) / name
        if not shot.is_file() or shot.stat().st_size == 0:
            failures.append("截图缺失或为空: " + name)
        elif shot.stat().st_mtime < started_at:
            failures.append("截图不是本次运行生成(残留旧文件): " + name)
    return failures


def run(url, passwords, output, temp, check, first_client=None):
    """first_client(pw, url) 为可选的上下文管理器工厂,让出外部浏览器
    (如打包 Electron)的现有第一个页面;缺省时与原先一致,本地启动两个
    Chromium(--check 下无头)。"""
    from playwright.sync_api import sync_playwright

    errors = []
    # 容忍 1 秒的文件系统时间戳精度误差。
    started_at = time.time() - 1.0
    with sync_playwright() as pw, contextlib.ExitStack() as stack:
        if first_client is None:
            first = pw.chromium.launch(headless=check)
            stack.callback(first.close)
            pages = [first.new_page(locale='zh-CN',
                                    viewport={'width': 1440, 'height': 960})]
        else:
            pages = [stack.enter_context(first_client(pw, url))]
        second = pw.chromium.launch(headless=check)
        stack.callback(second.close)
        pages.append(second.new_page(locale='zh-CN',
                                     viewport={'width': 1440, 'height': 960}))
        for page in pages:
            # 错误监听必须在登录之前挂上,覆盖登录阶段本身。
            page.set_default_timeout(30000)
            page.on("pageerror", lambda e: errors.append("pageerror: " + str(e)[:300]))
            page.on("response", lambda r: errors.append(f"{r.status} {r.url[:200]}")
                    if r.status >= 500 and "/api/" in r.url else None)
        try:
            wanqing = login(pages[0], url, "demo_wanqing", passwords[0], first=True)
            zhiyuan = login(pages[1], url, "demo_zhiyuan", passwords[1], first=True)
            print("两位用户登录并完成端到端密钥库初始化 OK")

            chat(wanqing, "早上好,志远!今晚的项目演示材料准备好了吗?")
            seen(zhiyuan, "演示材料准备好了吗")
            chat(zhiyuan, "早上好,晚晴!刚整理完,我先把我这套演示主题的配色样张发给你看看。")
            seen(wanqing, "配色样张发给你看看")
            print("中文加密文本消息双向收发 OK")

            assets = temp / "assets"
            assets.mkdir(exist_ok=True)
            sunset = assets / "配色样张·晚霞橙.png"
            sunset.write_bytes(make_png(320, 180, (255, 176, 96), (196, 64, 122)))
            azure = assets / "配色样张·青蓝.png"
            azure.write_bytes(make_png(320, 180, (88, 190, 214), (24, 62, 140)))
            note_zhiyuan = assets / "项目说明·陈志远.txt"
            note_zhiyuan.write_text("项目说明(陈志远):\n"
                                    "1. 演示主视觉采用晚霞橙渐变配色样张,传递温暖醒目的第一印象。\n"
                                    "2. 消息与附件在发送端加密,服务端仅见密文。\n"
                                    "3. 接收端本地解密后渲染配色样张与文件预览。\n", encoding="utf8")
            note_wanqing = assets / "项目说明·林晚晴.txt"
            note_wanqing.write_text("项目说明(林晚晴):\n"
                                    "1. 演示对照配色采用青蓝渐变样张,与晚霞橙形成冷暖互补。\n"
                                    "2. 密钥经密钥库安全分发,新设备扫码配对。\n"
                                    "3. 两种色调的样张均经端到端加密传输并逐字节核验。\n", encoding="utf8")

            transfer(zhiyuan, wanqing, sunset, "image", 320, 1, 4)
            chat(wanqing, "收到!晚霞橙这套很舒服,加密标识也显示了,效果不错。")
            seen(zhiyuan, "效果不错")
            transfer(zhiyuan, wanqing, note_zhiyuan, "file", None, 2, 4)
            transfer(wanqing, zhiyuan, azure, "image", 320, 3, 4)
            chat(zhiyuan, "青蓝这套也很好看!那把你的项目说明也发给我对照一下。")
            seen(wanqing, "对照一下")
            transfer(wanqing, zhiyuan, note_wanqing, "file", None, 4, 4)

            chat(wanqing, "好的,两边样张和说明都核对无误,晚上演示加油!🎉")
            seen(zhiyuan, "晚上演示加油")
            chat(zhiyuan, "加油!晚上见!🚀")
            seen(wanqing, "晚上见")
            print("双向图片与文件收发并逐字节核验 OK")

            output.mkdir(parents=True, exist_ok=True)
            clear_stale_screenshots(output)
            details_available = all(
                page.evaluate("!!window.iChatE2EEDetails") for page in (wanqing, zhiyuan))
            if check:
                require(details_available, "加密详情模块缺失,--check 无法核验消息详情")
            for page in (wanqing, zhiyuan):
                page.wait_for_function(
                    "document.querySelectorAll('#toast-container > *').length === 0")
            wanqing.screenshot(path=str(output / "wanqing.png"))
            zhiyuan.screenshot(path=str(output / "zhiyuan.png"))
            saved = ["wanqing.png", "zhiyuan.png"]
            if details_available:
                _open_e2ee_details(wanqing)
                wanqing.wait_for_selector("#e2ee-details-sheet", state="visible")
                # R6:不能"有数字"就算过,必须等到算法与编号卡片真正渲染。
                wanqing.wait_for_function("""() => {
                    const sheet = document.querySelector('#e2ee-details-sheet');
                    const values = sheet ? sheet.querySelectorAll('.e2ee-detail-value') : [];
                    return values.length >= 2
                        && values[0].textContent.trim().length > 0
                        && /^#\\d+$/.test(values[1].textContent.trim());
                }""", timeout=15000)
                wanqing.screenshot(path=str(output / "encryption.png"), animations="disabled")
                saved.append("encryption.png")
                wanqing.keyboard.press("Escape")
                wanqing.wait_for_selector("#e2ee-details-sheet", state="hidden")
            failures = stale_screenshot_failures(output, started_at, tuple(saved))
            require(not failures, "; ".join(failures))
            print(f"截图已保存到 {output}")
            if check:
                verify_e2ee_details(wanqing, zhiyuan)
                if first_client is not None:
                    verify_electron_logged_in(wanqing, zhiyuan)
                require(not errors, "页面运行期间出现错误: " + "; ".join(errors))
                print("无头自动验收通过")
                return
        except Exception as exc:
            _capture_failure_artifacts(output, pages, errors, exc)
            raise
        print("演示就绪,浏览器保持打开;按 Ctrl+C 结束并清理。")
        try:
            while True:
                time.sleep(3600)
        except KeyboardInterrupt:
            pass


def main(first_client=None):
    """first_client(pw, url) 为可选的上下文管理器工厂,让出第一个浏览器的
    现有页面;缺省时 demo_stage 自己启动两个本地 Chromium。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="无头自动验收并保存截图后退出")
    parser.add_argument("--output", type=Path, default=Path("demo_screenshots"),
                        help="截图输出目录(默认 ./demo_screenshots)")
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[1]
    os.chdir(root)
    sys.path.insert(0, str(root))
    with tempfile.TemporaryDirectory(prefix="ichat-demo-") as temp:
        temp = Path(temp)
        os.environ.update(DJANGO_SETTINGS_MODULE="ichat_pro.settings", DJANGO_DEBUG="True",
                          DATABASE_URL="sqlite:///" + (temp / "demo.sqlite3").as_posix(),
                          DJANGO_MEDIA_ROOT=(temp / "media").as_posix(),
                          REDIS_URL="", E2EE_ONLINE_SYNC="true", DJANGO_TAILWIND_CDN="False")
        import django
        django.setup()
        from django.core.management import call_command
        from django.contrib.auth import get_user_model
        from django.db import connections
        from accounts.models import Contact, UserProfile
        from chat.models import Conversation, ConversationMember
        call_command("migrate", interactive=False, verbosity=0)
        passwords = [secrets.token_urlsafe(24), secrets.token_urlsafe(24)]
        wanqing, zhiyuan = [
            get_user_model().objects.create_user(name, password=password)
            for name, password in zip(("demo_wanqing", "demo_zhiyuan"), passwords)]
        for user, nickname in ((wanqing, "林晚晴"), (zhiyuan, "陈志远")):
            UserProfile.objects.update_or_create(user=user, defaults={"nickname": nickname})
        Contact.objects.create(user=wanqing, contact=zhiyuan)
        Contact.objects.create(user=zhiyuan, contact=wanqing)
        chat_conv = Conversation.objects.create(type="single", created_by=wanqing)
        for user in (wanqing, zhiyuan):
            ConversationMember.objects.create(conversation=chat_conv, user=user)
        connections.close_all()
        # 文件 SQLite 的延迟读升级在并发已读回执下会立即失败,仅在本临时
        # 演示服务器中把事务序列化,不影响生产与测试配置。
        (temp / "demo_fixture_settings.py").write_text(
            "from ichat_pro.settings import *\n"
            "DATABASES['default']['OPTIONS']['transaction_mode'] = 'IMMEDIATE'\n", encoding="utf8")
        (temp / "demo_entry.py").write_text(
            "from ichat_pro.asgi import application as app\n"
            "from django.contrib.staticfiles.handlers import ASGIStaticFilesHandler\n"
            "application = ASGIStaticFilesHandler(app)\n", encoding="utf8")
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        env = dict(os.environ, DJANGO_SETTINGS_MODULE="demo_fixture_settings",
                   DJANGO_MEDIA_ROOT=(temp / "media").as_posix(),
                   PYTHONPATH=str(temp) + os.pathsep + os.environ.get("PYTHONPATH", ""))
        server = subprocess.Popen([
            sys.executable, "-m", "daphne", "-e", f"tcp:port={port}:interface=127.0.0.1",
            "demo_entry:application",
        ], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            for _ in range(100):
                with socket.socket() as sock:
                    if sock.connect_ex(("127.0.0.1", port)) == 0:
                        break
                if server.poll() is not None:
                    raise RuntimeError("演示服务器启动失败")
                time.sleep(.1)
            if sys.platform == "win32":
                asyncio.set_event_loop_policy(asyncio.WindowsProactorEventLoopPolicy())
            url = "http://127.0.0.1:%d" % port
            run(url, passwords, args.output, temp, args.check,
                first_client=first_client)
        finally:
            server.terminate()
            server.wait(timeout=10)
            time.sleep(.3)


# 运行说明:
#   python demo_stage.py            有界面演示,完成后浏览器保持打开,按 Ctrl+C 结束并清理临时环境。
#   python demo_stage.py --check    无头自动验收,截图保存到 demo_screenshots 目录后退出。
#   python scripts/test_demo_stage.py  详情核验逻辑的负向回归(unittest)。

if __name__ == "__main__":
    main()
