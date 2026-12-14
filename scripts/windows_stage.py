"""Windows 验收舞台:用真实打包的 Electron 走完 demo_stage --check。

前提:ICHAT_TEST_EXE 指向已打包的 iChat 桌面可执行文件(例如
desktop/dist/win-unpacked/iChat Pro.exe)。本脚本不改 demo_stage 的任何
验收逻辑:仍由 demo_stage.main --check 建同一套临时 Django fixture、起
单端口 Daphne 并跑全部原有核验;只把第一个浏览器换成真实 Electron:

- 以 ICHAT_SERVER_URL=<本地 fixture 地址> 启动打包 exe(app-config 对
  回环 HTTP 的 cloud 模式放行);绝不进 DEV 模式,绝不指向生产地址,
  绝不触碰已安装用户配置。
- 全新临时 --user-data-dir + 隔离的临时 APPDATA/LOCALAPPDATA,窗口定位
  在屏幕外 --window-position=-3000,-3000;--remote-debugging-port=0 让
  Chromium 自选临时回环端口并写 DevToolsActivePort(第一行端口、第二行
  浏览器 ws 路径),Python Playwright 直连 ws://127.0.0.1:<端口><路径>,
  不做会被系统代理拦下的 HTTP /json 发现。
- 启动 Playwright 前为本进程放行回环 NO_PROXY;放行登录流程前,先核验
  页面 origin 就是本地 fixture,window.iChatDesktop 桥存在,并经桥做真实
  safeStorage 加密→解密往返(测试串含中文与 emoji)。
- 第二个浏览器仍是常规无头 Chromium,demo_stage 全部检查原样保留。
- Electron 进程树与临时目录由上下文管理器在 finally 中清理,无 atexit、
  无模块级状态;临时目录删除在 Windows 文件锁下最多重试 5 秒,删不掉就
  大声报错。

运行:python scripts/windows_stage.py --check [--output 截图目录]
"""
import argparse
import os
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path

_HERE = Path(__file__).resolve().parent
try:
    from . import demo_stage  # 包式导入优先,复用同一模块实例
except ImportError:
    for _p in (str(_HERE), str(_HERE.parent)):
        if _p not in sys.path:
            sys.path.insert(0, _p)
    import demo_stage

# Electron 窗口定位到屏幕外,避免验收期间抢占真实桌面。
OFFSCREEN_POSITION = "-3000,-3000"
DEVTOOLS_TIMEOUT = 60.0
TEMP_RM_TIMEOUT = 5.0
LOOPBACK_HOSTS = ("127.0.0.1", "localhost")


def _fail(message):
    raise demo_stage.DemoCheckError(message)


def exe_path():
    raw = os.environ.get("ICHAT_TEST_EXE", "").strip()
    if not raw:
        _fail("必须通过 ICHAT_TEST_EXE 指定真实打包的 Electron 可执行文件")
    exe = Path(raw).expanduser().resolve()
    if not exe.is_file():
        _fail(f"ICHAT_TEST_EXE 指向的文件不存在: {exe}")
    return exe


def _wait_devtools(proc, user_data):
    """等 DevToolsActivePort:第一行是自选回环端口,第二行是浏览器 ws 路径。"""
    port_file = Path(user_data) / "DevToolsActivePort"
    deadline = time.monotonic() + DEVTOOLS_TIMEOUT
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            _fail(f"Electron 在开放调试端口前退出(退出码 {proc.returncode})")
        try:
            lines = port_file.read_text(encoding="utf-8").splitlines()
            if len(lines) >= 2 and lines[0].strip().isdigit() and lines[1].strip():
                return int(lines[0].strip()), lines[1].strip()
        except OSError:
            pass
        time.sleep(0.2)
    _fail("等待 DevToolsActivePort 超时")


def _kill_tree(proc):
    if proc.poll() is None:
        # taskkill /T 连 gpu/renderer 子进程一起终止;/F 强制。
        subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                       check=False)
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()


def _remove_tree(root):
    """Windows 临时目录可能被短暂文件锁占用:最多重试 5 秒,删不掉就报错。"""
    deadline = time.monotonic() + TEMP_RM_TIMEOUT
    while True:
        try:
            shutil.rmtree(root)
            return
        except OSError:
            if time.monotonic() >= deadline:
                _fail(f"无法删除临时目录(仍被占用): {root}")
            time.sleep(0.25)


def _assert_local_origin(page, url):
    from playwright.sync_api import TimeoutError as PlaywrightTimeoutError
    try:
        page.wait_for_function("u => location.origin === u", arg=url, timeout=30000)
    except PlaywrightTimeoutError:
        _fail(f"Electron 页面未指向本地 fixture(实际 URL: {page.url})")


def assert_electron_bridge(page):
    """核验现有 BrowserWindow 页面的桌面桥与真实 safeStorage 往返。

    window.iChatDesktop 必须存在,且经桥做一次真实 safeStorage
    加密→解密往返(加密结果不得是明文,解密结果必须等于测试串)。
    """
    from playwright.sync_api import TimeoutError as PlaywrightTimeoutError
    try:
        page.wait_for_function(
            "!!window.iChatDesktop && !!window.iChatDesktop.secureStorage",
            timeout=30000)
    except PlaywrightTimeoutError:
        _fail("Electron 页面未暴露 window.iChatDesktop.secureStorage 桥")
    test = "safeStorage-" + secrets.token_urlsafe(16) + "-中文密钥🔑"
    result = page.evaluate("""async test => {
        const s = window.iChatDesktop.secureStorage;
        const available = await s.isAvailable();
        if (available !== true) {
            return { ok: false, reason: 'isAvailable() 返回 ' + String(available) };
        }
        const cipher = await s.encrypt(test);
        if (typeof cipher !== 'string' || !cipher.startsWith('enc:')) {
            return { ok: false, reason: '密文不是 enc: 开头字符串' };
        }
        if (cipher.slice(4) === test) {
            return { ok: false, reason: '密文疑似明文' };
        }
        const plain = await s.decrypt(cipher);
        return { ok: plain === test,
                 reason: plain === test ? null : '解密结果与测试串不一致' };
    }""", test)
    if not (isinstance(result, dict) and result.get("ok")):
        _fail("真实 safeStorage 往返核验失败: "
              + str((result or {}).get("reason") if isinstance(result, dict) else result))
    print("window.iChatDesktop 桥与真实 safeStorage 加密→解密往返 OK")


@contextmanager
def electron_client(pw, url):
    """demo_stage.first_client 工厂:启动打包 Electron,让出其现有窗口页面。

    拥有并负责清理 Electron 进程树与全部临时目录(正常结束、异常、
    Ctrl+C 都会经 demo_stage 的 ExitStack 走到这里的 finally)。
    """
    from playwright.sync_api import TimeoutError as PlaywrightTimeoutError
    if not (url.startswith("http://127.0.0.1:")
            or url.startswith("http://localhost:")):
        _fail(f"拒绝把打包 Electron 指向非回环地址: {url}")
    exe = exe_path()
    root = Path(tempfile.mkdtemp(prefix="ichat-windows-stage-"))
    proc = None
    try:
        user_data = root / "user-data"
        appdata = root / "APPDATA"
        localappdata = root / "LOCALAPPDATA"
        for path in (user_data, appdata, localappdata):
            path.mkdir(parents=True, exist_ok=True)
        # cloud 模式由 ICHAT_SERVER_URL 决定;剥离 ICHAT_DEV,保证绝不走
        # DEV 分支(那个分支会由 exe 再拉起一个 Django);验收自身的
        # 环境变量也不泄漏进子进程。
        child_env = {k: v for k, v in os.environ.items()
                     if k not in ("ICHAT_DEV", "ICHAT_TEST_EXE")}
        child_env.update(ICHAT_SERVER_URL=url,
                         APPDATA=str(appdata), LOCALAPPDATA=str(localappdata))
        cmd = [str(exe),
               "--user-data-dir=" + str(user_data),
               "--remote-debugging-port=0",
               "--window-position=" + OFFSCREEN_POSITION]
        proc = subprocess.Popen(cmd, env=child_env, cwd=str(root),
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        port, ws_path = _wait_devtools(proc, user_data)
        # 直连 ws 浏览器端点,绕开会受系统代理影响的 HTTP 发现。
        browser = pw.chromium.connect_over_cdp(f"ws://127.0.0.1:{port}{ws_path}")
        context = browser.contexts[0] if browser.contexts else browser.new_context()
        try:
            page = context.pages[0] if context.pages else context.wait_for_event(
                "page", timeout=30000)
        except PlaywrightTimeoutError:
            _fail("Electron 未出现可用窗口页面")
        _assert_local_origin(page, url)
        assert_electron_bridge(page)
        yield page
    finally:
        if proc is not None:
            _kill_tree(proc)
        _remove_tree(root)


def _allow_loopback_no_proxy():
    """启动 Playwright 前为本进程放行回环地址,避免系统代理拦本地连接。"""
    names = ("NO_PROXY", "no_proxy")
    hosts = {h.strip() for name in names for h in os.environ.get(name, "").split(",")
             if h.strip()}
    hosts.update(LOOPBACK_HOSTS)
    merged = ",".join(sorted(hosts))
    for name in names:
        os.environ[name] = merged


def main():
    if sys.platform != "win32":
        raise SystemExit("windows_stage 仅支持 Windows:请先在 Windows 上打包桌面应用")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", required=True,
                        help="必选:无头自动验收(复用 demo_stage --check 全部核验)")
    parser.add_argument("--output", type=Path, default=None,
                        help="截图输出目录(转发给 demo_stage,默认 ./demo_screenshots)")
    args = parser.parse_args()
    _allow_loopback_no_proxy()
    sys.argv = [sys.argv[0], "--check"]
    if args.output is not None:
        sys.argv += ["--output", str(args.output)]
    demo_stage.main(first_client=electron_client)


# 运行说明:
#   set ICHAT_TEST_EXE=desktop\dist\win-unpacked\iChat Pro.exe
#   python scripts/windows_stage.py --check
#   python scripts/windows_stage.py --check --output some\dir
if __name__ == "__main__":
    main()
