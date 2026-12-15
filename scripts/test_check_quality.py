#!/usr/bin/env python3
"""Stdlib-only unit tests for scripts/check_quality.py (issue #171).

Run via ``python scripts/test_check_quality.py``; exercised in the quality
workflow job. Only the ``git``/``subprocess`` surface of check_quality is
mocked so the tests never touch a real repository.
"""

from __future__ import annotations

import os
import sys
import tempfile
import unittest
from contextlib import contextmanager
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))

import check_quality as cq  # noqa: E402


@contextmanager
def chdir(path: str):
    old = os.getcwd()
    os.chdir(path)
    try:
        yield
    finally:
        os.chdir(old)


class AddedLinesTests(unittest.TestCase):
    def test_unicode_path_and_added_plus_plus_lines(self):
        # core.quotepath=false keeps non-ASCII paths raw; "++"-leading lines
        # inside a hunk are added source, not file headers.
        diff = (
            "diff --git a/héllo_wörld.py b/héllo_wörld.py\n"
            "index 0000000..1111111 100644\n"
            "--- a/héllo_wörld.py\n"
            "+++ b/héllo_wörld.py\n"
            "@@ -0,0 +1,3 @@\n"
            "+print('hi')\n"
            "++print('starts with +')\n"
            "+++print('starts with ++')\n"
            "@@ -10,0 +11 @@\n"
            "+tail = 1\n"
        )
        with mock.patch.object(cq, "git", return_value=diff):
            added, touched = cq.added_lines("HEAD^")
        self.assertIn("héllo_wörld.py", touched)
        self.assertEqual(added["héllo_wörld.py"], [1, 2, 3, 11])

    def test_plus_plus_line_after_hunk_is_not_a_header(self):
        diff = (
            "diff --git a/a.py b/a.py\n"
            "--- a/a.py\n"
            "+++ b/a.py\n"
            "@@ -1 +1 @@\n"
            "+new = 1\n"
            "+++ b/decoy.py\n"
        )
        with mock.patch.object(cq, "git", return_value=diff):
            added, touched = cq.added_lines("HEAD^")
        self.assertEqual(touched, {"a.py"})
        self.assertEqual(added, {"a.py": [1, 2]})


class FormatCheckTests(unittest.TestCase):
    def run_format_check(self, content: bytes) -> list[str]:
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / "sample.py").write_bytes(content)
            with chdir(tmp):
                with mock.patch.object(
                    cq,
                    "added_lines",
                    return_value=({"sample.py": [1, 2]}, {"sample.py"}),
                ):
                    return cq.format_check("BASE", ["sample.py"])

    def test_trailing_whitespace_error(self):
        problems = self.run_format_check(b"x = 1   \n")
        self.assertTrue(
            any("trailing whitespace" in p for p in problems), problems
        )

    def test_missing_end_of_file_newline_error(self):
        problems = self.run_format_check(b"x = 1")
        self.assertTrue(
            any("missing end-of-file newline" in p for p in problems), problems
        )

    def test_tab_python_indentation_error(self):
        problems = self.run_format_check(b"\tx = 1\n")
        self.assertTrue(
            any("tab used in Python indentation" in p for p in problems),
            problems,
        )

    def test_clean_file_passes(self):
        self.assertEqual(self.run_format_check(b"ok = 1\n"), [])


class ResolveBaseTests(unittest.TestCase):
    def test_bad_base_sha_fails(self):
        # Unknown SHA: git cat-file fails and the script dies (never skips).
        with self.assertRaises(SystemExit):
            cq.resolve_base("deadbeef" * 5)

    def test_merge_base_equal_head_falls_back_to_parent(self):
        def fake_git(*args: str) -> str:
            if args == ("rev-parse", "HEAD"):
                return "abc123\n"
            if args == ("cat-file", "-e", "HEAD^^{commit}"):
                return ""
            raise AssertionError(f"unexpected git call: {args}")

        with mock.patch.object(cq.subprocess, "run") as run:
            run.return_value = mock.Mock(
                returncode=0, stdout="abc123\n", stderr=""
            )
            with mock.patch.object(cq, "git", side_effect=fake_git):
                self.assertEqual(cq.resolve_base(""), "HEAD^")


if __name__ == "__main__":
    unittest.main()
