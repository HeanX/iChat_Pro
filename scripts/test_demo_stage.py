"""demo_stage.py 加密详情核验逻辑的负向回归测试。

只测纯函数与静态约束,不联网、不起浏览器、不依赖 Django、也不依赖
playwright(demo_stage.py 把 playwright 延迟导入到 run/locate_message/
extract_detail 等运行期函数,导入本模块不需要安装 playwright)。

运行(以下方式均兼容):
  python scripts/test_demo_stage.py
  python -m unittest discover -s scripts -p test_demo_stage.py
  python manage.py test scripts.test_demo_stage
"""
import ast
import base64
import os
import re
import shutil
import sys
import tempfile
import time
import unittest
import uuid
from pathlib import Path

_HERE = Path(__file__).resolve().parent
# 兼容三种导入方式:直接执行、unittest discover(-s scripts)、
# Django 测试发现(scripts.test_demo_stage 包式导入)。
try:
    from . import demo_stage  # 包式导入优先,复用同一模块实例
except ImportError:
    for _p in (str(_HERE), str(_HERE.parent)):
        if _p not in sys.path:
            sys.path.insert(0, _p)
    import demo_stage


def b64(length):
    return base64.b64encode(b"\xa5" * length).decode()


def make_temp_dir():
    """建一个确实可写的临时目录:默认临时区不可写时回退到脚本所在目录。

    不用 tempfile.mkdtemp——它按 0o700 建目录,在部分沙箱/权限配置下
    新目录内反而写不进文件。
    """
    bases = (Path(tempfile.gettempdir()), _HERE)
    for base in bases:
        tmp = base / ("test_demo_stage-" + uuid.uuid4().hex[:12])
        try:
            tmp.mkdir(parents=True)
            (tmp / "probe").write_bytes(b"")
            (tmp / "probe").unlink()
        except OSError:
            shutil.rmtree(tmp, ignore_errors=True)
            continue
        return tmp
    raise AssertionError("无法创建可写临时目录")


V3_RECORD = {
    "id": 21, "algorithm": demo_stage.V3_ALGORITHM,
    "body_ciphertext": b64(40), "body_nonce": b64(12), "body_auth_tag": b64(16),
}
V2_RECORD = {
    "id": 22, "algorithm": demo_stage.V2_HPKE_ALGORITHM,
    "ciphertext": b64(64), "nonce": b64(12), "auth_tag": b64(16),
}
LEGACY_RECORD = {"id": 3, "algorithm": demo_stage.LEGACY_ALGORITHM,
                 "ciphertext": b64(32)}
BODY = "晚上演示加油"


def build_detail(expected, chip, body=BODY, verdict_desc=None):
    # fixture 默认给中性徽章配一条允许的说明文本;负向用例可显式传错文本。
    if verdict_desc is None and chip in demo_stage.AUTH_CHIP_DESC_TEXTS:
        verdict_desc = sorted(demo_stage.AUTH_CHIP_DESC_TEXTS[chip])[0]
    return {
        "algorithm": expected["algorithm"],
        "number": "#%d" % expected["number"],
        "fragment": expected["fragment"],
        "hint": "来自本次会话的服务器密文，仅显示开头 %d 个字符，共 %d 个字符。"
                % (expected["fragment_shown"], expected["fragment_chars"]),
        "auth_chip": chip,
        "verdict_desc": verdict_desc,
        "active_id": str(expected["number"]),
        "sheet_text": "加密详情 #%d %s %s… %s"
                      % (expected["number"], expected["algorithm"],
                         expected["fragment"], chip),
    }


class ExpectedFragmentTest(unittest.TestCase):
    def test_half_rule(self):
        self.assertEqual(demo_stage.expected_fragment("ABCDEFGH"), ("ABCD", 8, True))

    def test_odd_length_floors(self):
        self.assertEqual(demo_stage.expected_fragment("ABCDE"), ("AB", 5, True))

    def test_capped_at_16_chars(self):
        fragment, total, truncated = demo_stage.expected_fragment(b64(64))
        self.assertEqual((len(fragment), total, truncated), (16, 88, True))
        self.assertLessEqual(len(fragment), demo_stage.MAX_FRAGMENT_CHARS)

    def test_empty_ciphertext(self):
        self.assertEqual(demo_stage.expected_fragment(""), ("", 0, False))
        self.assertEqual(demo_stage.expected_fragment(None), ("", 0, False))


class ExpectedDetailTest(unittest.TestCase):
    def test_v3_uses_body_ciphertext_and_is_signed(self):
        exp = demo_stage.expected_detail(V3_RECORD, 21)
        self.assertEqual(exp["algorithm"], demo_stage.V3_ALGORITHM)
        self.assertEqual(exp["ciphertext"], V3_RECORD["body_ciphertext"])
        self.assertFalse(exp["no_sender_signature"])
        self.assertEqual(exp["allowed_chips"], demo_stage.AUTH_SIGNED_CHIP_TEXTS)
        self.assertEqual(exp["fragment"], exp["ciphertext"][:16])
        self.assertEqual(exp["fragment_chars"], 56)
        self.assertEqual(exp["fragment_shown"], 16)

    def test_v3_prefers_body_ciphertext_when_both_present(self):
        record = dict(V3_RECORD, ciphertext=b64(20))
        exp = demo_stage.expected_detail(record, 21)
        self.assertEqual(exp["ciphertext"], V3_RECORD["body_ciphertext"])

    def test_v3_missing_body_ciphertext_column_raises(self):
        # v3 密文被放错到 ciphertext 列时必须报错,不能将就核验。
        record = {"id": 21, "algorithm": demo_stage.V3_ALGORITHM,
                  "ciphertext": b64(40)}
        with self.assertRaises(demo_stage.DemoCheckError):
            demo_stage.expected_detail(record, 21)

    def test_v2_uses_ciphertext_and_is_unsigned(self):
        exp = demo_stage.expected_detail(V2_RECORD, 22)
        self.assertEqual(exp["ciphertext"], V2_RECORD["ciphertext"])
        self.assertTrue(exp["no_sender_signature"])
        self.assertEqual(exp["allowed_chips"], demo_stage.AUTH_UNSIGNED_CHIP_TEXTS)

    def test_v2_missing_ciphertext_column_raises(self):
        # v2 密文被放错到 body_ciphertext 列时同样不许借用,必须报错。
        record = {"id": 22, "algorithm": demo_stage.V2_HPKE_ALGORITHM,
                  "body_ciphertext": b64(64)}
        with self.assertRaises(demo_stage.DemoCheckError):
            demo_stage.expected_detail(record, 22)

    def test_v2_ignores_body_ciphertext_column(self):
        record = dict(V2_RECORD, body_ciphertext=b64(40))
        exp = demo_stage.expected_detail(record, 22)
        self.assertEqual(exp["ciphertext"], V2_RECORD["ciphertext"])

    def test_v2_allowed_chips_are_only_neutral_wordings(self):
        exp = demo_stage.expected_detail(V2_RECORD, 22)
        self.assertEqual(exp["allowed_chips"],
                         frozenset({"无法判定", "信任记录未匹配"}))

    def test_legacy_is_unsigned(self):
        exp = demo_stage.expected_detail(LEGACY_RECORD, 3)
        self.assertTrue(exp["no_sender_signature"])
        self.assertIn(demo_stage.AUTH_LEGACY_TEXT, exp["allowed_chips"])

    def test_allowed_chips_within_global_allowed_set(self):
        for record, mid in ((V3_RECORD, 21), (V2_RECORD, 22), (LEGACY_RECORD, 3)):
            exp = demo_stage.expected_detail(record, mid)
            self.assertLessEqual(exp["allowed_chips"],
                                 demo_stage.AUTH_ALLOWED_TEXTS)

    def test_missing_record_raises(self):
        with self.assertRaises(demo_stage.DemoCheckError):
            demo_stage.expected_detail(None, 21)

    def test_missing_algorithm_raises(self):
        with self.assertRaises(demo_stage.DemoCheckError):
            demo_stage.expected_detail({"id": 21, "body_ciphertext": b64(16)}, 21)

    def test_missing_ciphertext_raises(self):
        with self.assertRaises(demo_stage.DemoCheckError):
            demo_stage.expected_detail({"id": 21, "algorithm": demo_stage.V3_ALGORITHM}, 21)


class DetailFailuresTest(unittest.TestCase):
    def test_v3_verified_passes(self):
        exp = demo_stage.expected_detail(V3_RECORD, 21)
        self.assertEqual(demo_stage.detail_failures(
            build_detail(exp, "已通过认证"), exp, BODY), [])

    def test_v2_unknown_passes(self):
        exp = demo_stage.expected_detail(V2_RECORD, 22)
        self.assertEqual(demo_stage.detail_failures(
            build_detail(exp, "无法判定"), exp, BODY), [])

    def test_v2_trust_mismatch_passes(self):
        exp = demo_stage.expected_detail(V2_RECORD, 22)
        self.assertEqual(demo_stage.detail_failures(
            build_detail(exp, "信任记录未匹配"), exp, BODY), [])

    def test_legacy_wording_passes(self):
        exp = demo_stage.expected_detail(LEGACY_RECORD, 3)
        self.assertEqual(demo_stage.detail_failures(
            build_detail(exp, "未认证（旧版格式）"), exp, BODY), [])

    def test_v2_history_key_wording_flagged(self):
        exp = demo_stage.expected_detail(V2_RECORD, 22)
        failures = demo_stage.detail_failures(
            build_detail(exp, "已认证 · 历史密钥"), exp, BODY)
        self.assertIn("认证文案不在已知文案集合内", failures)

    def test_v2_verified_wording_flagged(self):
        exp = demo_stage.expected_detail(V2_RECORD, 22)
        failures = demo_stage.detail_failures(
            build_detail(exp, "已通过认证"), exp, BODY)
        self.assertIn("无逐条签名的消息不得声称已通过认证", failures)

    def test_v2_chip_desc_texts_are_fixed(self):
        self.assertEqual(demo_stage.AUTH_CHIP_DESC_TEXTS["无法判定"],
                         frozenset({
                             "消息已解密，当前记录未提供独立的发送设备签名验证结果。",
                             "当前信息不足，不能给出安全结论。",
                         }))
        self.assertEqual(demo_stage.AUTH_CHIP_DESC_TEXTS["信任记录未匹配"],
                         frozenset({
                             "发送方密钥版本未与当前信任记录匹配，"
                             "客户端没有可确认发送方签名真实性的证据。",
                         }))

    def test_v2_neutral_chip_with_signed_claim_desc_flagged(self):
        # 中性徽章不许配声称签名已验证的说明文本。
        exp = demo_stage.expected_detail(V2_RECORD, 22)
        failures = demo_stage.detail_failures(
            build_detail(exp, "无法判定", verdict_desc="发送方签名已验证有效。"),
            exp, BODY)
        self.assertIn("认证说明文本与所选认证徽章不匹配", failures)

    def test_v2_mismatched_neutral_desc_flagged(self):
        # 中性徽章之间也不许互借对方的说明文本。
        exp = demo_stage.expected_detail(V2_RECORD, 22)
        failures = demo_stage.detail_failures(
            build_detail(exp, "信任记录未匹配",
                         verdict_desc="消息已解密，当前记录未提供独立的发送设备签名验证结果。"),
            exp, BODY)
        self.assertIn("认证说明文本与所选认证徽章不匹配", failures)

    def test_v2_missing_desc_flagged(self):
        exp = demo_stage.expected_detail(V2_RECORD, 22)
        detail = build_detail(exp, "无法判定")
        detail["verdict_desc"] = None
        failures = demo_stage.detail_failures(detail, exp, BODY)
        self.assertIn("认证说明文本与所选认证徽章不匹配", failures)

    def test_v3_desc_not_enforced(self):
        # v3 只校验徽章本身,说明文本不参与校验。
        exp = demo_stage.expected_detail(V3_RECORD, 21)
        detail = build_detail(exp, "已通过认证", verdict_desc="任意说明")
        self.assertEqual(demo_stage.detail_failures(detail, exp, BODY), [])

    def test_v3_unsigned_wording_flagged(self):
        exp = demo_stage.expected_detail(V3_RECORD, 21)
        failures = demo_stage.detail_failures(
            build_detail(exp, "无法判定"), exp, BODY)
        self.assertIn("带逐条签名的消息认证文案应为「已通过认证」", failures)

    def test_global_allowed_set_excludes_history_key_wording(self):
        self.assertNotIn("已认证 · 历史密钥", demo_stage.AUTH_ALLOWED_TEXTS)

    def test_wrong_algorithm_flagged(self):
        exp = demo_stage.expected_detail(V2_RECORD, 22)
        detail = build_detail(exp, "无法判定")
        detail["algorithm"] = demo_stage.LEGACY_ALGORITHM
        self.assertIn("算法与历史接口返回的服务器信封不一致",
                      demo_stage.detail_failures(detail, exp, BODY))

    def test_wrong_number_flagged(self):
        exp = demo_stage.expected_detail(V2_RECORD, 22)
        detail = build_detail(exp, "无法判定")
        detail["number"] = "#99"
        self.assertIn("消息编号与按正文定位到的消息不一致",
                      demo_stage.detail_failures(detail, exp, BODY))

    def test_wrong_fragment_flagged(self):
        exp = demo_stage.expected_detail(V2_RECORD, 22)
        detail = build_detail(exp, "无法判定")
        detail["fragment"] = "x" * 16
        failures = demo_stage.detail_failures(detail, exp, BODY)
        self.assertIn("密文片段与服务端信封不一致", failures)

    def test_missing_fragment_flagged(self):
        exp = demo_stage.expected_detail(V2_RECORD, 22)
        detail = build_detail(exp, "无法判定")
        detail["fragment"] = None
        self.assertIn("密文片段与服务端信封不一致",
                      demo_stage.detail_failures(detail, exp, BODY))

    def test_fragment_over_cap_flagged(self):
        exp = demo_stage.expected_detail(V2_RECORD, 22)
        detail = build_detail(exp, "无法判定")
        detail["fragment"] = exp["fragment"] + "extra!"
        failures = demo_stage.detail_failures(detail, exp, BODY)
        self.assertIn("密文片段与服务端信封不一致", failures)

    def test_wrong_hint_flagged(self):
        exp = demo_stage.expected_detail(V2_RECORD, 22)
        detail = build_detail(exp, "无法判定")
        detail["hint"] = "仅显示开头 99 个字符，共 1 个字符。"
        self.assertIn("片段提示文案与实际截取长度不一致",
                      demo_stage.detail_failures(detail, exp, BODY))

    def test_full_ciphertext_flagged(self):
        exp = demo_stage.expected_detail(V2_RECORD, 22)
        detail = build_detail(exp, "无法判定")
        detail["sheet_text"] += exp["ciphertext"]
        self.assertIn("详情页展示了完整密文",
                      demo_stage.detail_failures(detail, exp, BODY))

    def test_plaintext_flagged(self):
        exp = demo_stage.expected_detail(V2_RECORD, 22)
        detail = build_detail(exp, "无法判定")
        detail["sheet_text"] += BODY
        self.assertIn("详情页展示了消息明文",
                      demo_stage.detail_failures(detail, exp, BODY))

    def test_unknown_auth_wording_flagged(self):
        exp = demo_stage.expected_detail(V2_RECORD, 22)
        detail = build_detail(exp, "已认证")
        self.assertIn("认证文案不在已知文案集合内",
                      demo_stage.detail_failures(detail, exp, BODY))

    def test_wrong_active_pick_flagged(self):
        exp = demo_stage.expected_detail(V2_RECORD, 22)
        detail = build_detail(exp, "无法判定")
        detail["active_id"] = "99"
        self.assertIn("选择器高亮编号与所选消息不一致",
                      demo_stage.detail_failures(detail, exp, BODY))

    def test_unrendered_sheet_flagged(self):
        exp = demo_stage.expected_detail(V2_RECORD, 22)
        self.assertEqual(demo_stage.detail_failures(None, exp, BODY),
                         ["详情页未能渲染出可检查的状态"])


class HistoryJsTest(unittest.TestCase):
    """HISTORY_JS 必须保留 body_ciphertext 与 ciphertext 两个独立列。"""

    def test_record_keeps_both_columns_independent(self):
        js = demo_stage.HISTORY_JS
        body = re.search(r"body_ciphertext:\s*([^,]+),", js)
        plain = re.search(r"(?<!body_)ciphertext:\s*([^,]+),", js)
        self.assertIsNotNone(body, "HISTORY_JS 缺少 body_ciphertext 独立列")
        self.assertIsNotNone(plain, "HISTORY_JS 缺少 ciphertext 独立列")
        self.assertIn("m.body_ciphertext", body.group(1))
        self.assertIn("m.ciphertext", plain.group(1))
        # 不允许把 v3 的 body_ciphertext 写进 ciphertext 列,反之亦然。
        self.assertNotIn("m.ciphertext", body.group(1))
        self.assertNotIn("m.body_ciphertext", plain.group(1))

    def test_no_merged_cipher_variable(self):
        js = demo_stage.HISTORY_JS
        self.assertNotRegex(js, r"const cipher\b")
        self.assertNotRegex(js, r"ciphertext:\s*cipher\b")


class DetailStateJsTest(unittest.TestCase):
    """DETAIL_STATE_JS 必须回传 .e2ee-verdict-desc 的说明文本。"""

    def test_reads_verdict_desc_selector(self):
        js = demo_stage.DETAIL_STATE_JS
        self.assertIn("querySelector('.e2ee-verdict-desc')", js)
        self.assertIn("verdict_desc:", js)


class LazyPlaywrightImportTest(unittest.TestCase):
    """导入 demo_stage 不得触发 playwright 导入,纯函数单测无需安装它。"""

    def test_no_module_level_playwright_import(self):
        source = Path(demo_stage.__file__).read_text(encoding="utf8")
        tree = ast.parse(source)
        for node in tree.body:
            if isinstance(node, ast.Import):
                names = [alias.name for alias in node.names]
            elif isinstance(node, ast.ImportFrom):
                names = [node.module or ""]
            else:
                continue
            for name in names:
                self.assertNotIn("playwright", name,
                                 "playwright 必须延迟导入,不能出现在模块顶层")

    def test_run_and_timeout_functions_do_lazy_import(self):
        source = Path(demo_stage.__file__).read_text(encoding="utf8")
        tree = ast.parse(source)
        functions = {node.name: node for node in ast.walk(tree)
                     if isinstance(node, ast.FunctionDef)}
        for name in ("run", "locate_message", "extract_detail"):
            self.assertIn(name, functions)
            body_src = ast.get_source_segment(source, functions[name])
            self.assertIn("playwright", body_src,
                          f"{name} 应在函数体内延迟导入 playwright")

    def test_playwright_not_bound_on_module(self):
        self.assertFalse(hasattr(demo_stage, "sync_playwright"))
        self.assertFalse(hasattr(demo_stage, "PlaywrightTimeoutError"))


class ScreenshotFreshnessTest(unittest.TestCase):
    """--check 不得被输出目录里上次残留的旧截图误通过。"""

    def test_clear_removes_only_known_screenshot_names(self):
        out = make_temp_dir()
        self.addCleanup(shutil.rmtree, out, True)
        (out / "wanqing.png").write_bytes(b"old")
        (out / "encryption.png").write_bytes(b"old")
        (out / "keep.txt").write_text("keep", encoding="utf8")
        removed = demo_stage.clear_stale_screenshots(out)
        self.assertEqual(sorted(removed), ["encryption.png", "wanqing.png"])
        self.assertFalse((out / "wanqing.png").exists())
        self.assertFalse((out / "encryption.png").exists())
        self.assertTrue((out / "keep.txt").exists())

    def test_clear_on_missing_directory_is_noop(self):
        self.assertEqual(demo_stage.clear_stale_screenshots(Path("no/such/dir")), [])

    def test_failures_missing_empty_and_stale(self):
        out = make_temp_dir()
        self.addCleanup(shutil.rmtree, out, True)
        names = ("wanqing.png", "zhiyuan.png", "encryption.png")
        failures = demo_stage.stale_screenshot_failures(out, time.time(), names)
        self.assertEqual(failures,
                         ["截图缺失或为空: " + n for n in names])

    def test_stale_file_flagged_by_mtime(self):
        out = make_temp_dir()
        self.addCleanup(shutil.rmtree, out, True)
        shot = out / "wanqing.png"
        shot.write_bytes(b"stale")
        past = time.time() - 3600
        os.utime(shot, (past, past))
        failures = demo_stage.stale_screenshot_failures(
            out, time.time(), ("wanqing.png",))
        self.assertEqual(failures,
                         ["截图不是本次运行生成(残留旧文件): wanqing.png"])

    def test_fresh_screenshots_pass(self):
        out = make_temp_dir()
        self.addCleanup(shutil.rmtree, out, True)
        names = ("wanqing.png", "zhiyuan.png")
        for name in names:
            (out / name).write_bytes(b"png")
        self.assertEqual(
            demo_stage.stale_screenshot_failures(out, time.time() - 60, names), [])

    def test_run_wires_clear_and_freshness_check(self):
        source = Path(demo_stage.__file__).read_text(encoding="utf8")
        tree = ast.parse(source)
        run_fn = next(node for node in ast.walk(tree)
                      if isinstance(node, ast.FunctionDef) and node.name == "run")
        calls = {node.func.id for node in ast.walk(run_fn)
                 if isinstance(node, ast.Call) and isinstance(node.func, ast.Name)}
        self.assertIn("clear_stale_screenshots", calls)
        self.assertIn("stale_screenshot_failures", calls)
        self.assertIn("verify_e2ee_details", calls)

    def test_check_mode_requires_details_module(self):
        source = Path(demo_stage.__file__).read_text(encoding="utf8")
        self.assertIn("加密详情模块缺失", source)


class RequireTest(unittest.TestCase):
    def test_require_raises_even_under_dash_o(self):
        with self.assertRaises(demo_stage.DemoCheckError):
            demo_stage.require(False, "必须报错")

    def test_require_is_runtime_error_not_assert(self):
        self.assertTrue(issubclass(demo_stage.DemoCheckError, RuntimeError))

    def test_require_passes(self):
        demo_stage.require(True, "不应报错")


class NoAssertStatementTest(unittest.TestCase):
    """demo_stage.py 不得再用会被 python -O 跳过的 assert 语句。"""

    def test_source_has_no_assert_nodes(self):
        source = Path(demo_stage.__file__).read_text(encoding="utf8")
        tree = ast.parse(source)
        asserts = [node.lineno for node in ast.walk(tree) if isinstance(node, ast.Assert)]
        self.assertEqual(asserts, [], f"第 {asserts} 行仍有 assert 语句")


if __name__ == "__main__":
    unittest.main(verbosity=2)
