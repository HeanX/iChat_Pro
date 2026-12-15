#!/usr/bin/env python3
"""Quality gate for issue #171: blocking CI checks, one script, stdlib only.

Repo-wide (every run, full scan of tracked owned files):
  * Python syntax + fatal pyflakes via ``ruff --select E9,F63,F7,F82``.
  * JavaScript syntax via ``node --check`` for every tracked owned .js/.cjs.

Changed-lines only (baseline = PR base SHA, push ``before`` SHA, or the
merge-base with ``origin/main`` for workflow_dispatch):
  * trailing whitespace on added lines,
  * missing end-of-file newline in touched files,
  * tabs used for Python indentation on added lines.

Vendored/generated trees (``static/vendor/``, ``docs/course-delivery/``) are
excluded everywhere. The baseline is never bypassed: when no base can be
resolved the script fails instead of silently skipping the format check.
"""

from __future__ import annotations

import argparse
import re
import subprocess
import sys
from pathlib import Path

RUFF_SELECT = "E9,F63,F7,F82"
ZERO_SHA_RE = re.compile(r"^0+$")
EXCLUDED_PREFIXES = ("static/vendor/", "docs/course-delivery/")
PY_SUFFIXES = (".py",)
JS_SUFFIXES = (".js", ".cjs", ".mjs")
HUNK_RE = re.compile(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@")


def die(message: str) -> None:
    print(f"check_quality: ERROR: {message}", file=sys.stderr)
    sys.exit(1)


def git(*args: str) -> str:
    # Force UTF-8 decoding: on Windows text=True would use the locale codec
    # (e.g. cp1252/gbk) and mangle non-ASCII paths in git output.
    result = subprocess.run(
        ["git", *args],
        check=False,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    if result.returncode != 0:
        die(f"git {' '.join(args)} failed:\n{result.stderr.strip()}")
    return result.stdout


def tracked_files() -> list[str]:
    out = git("-c", "core.quotepath=false", "ls-files", "-z")
    return [
        path
        for path in out.split("\0")
        if path
        and not path.startswith(EXCLUDED_PREFIXES)
        and path.endswith(PY_SUFFIXES + JS_SUFFIXES)
    ]


def read_lines(path: str) -> list[str]:
    data = Path(path).read_bytes()
    return data.decode("utf-8", errors="replace").splitlines(keepends=True)


def resolve_base(explicit: str) -> str:
    """Return a commit SHA usable as the format-check baseline, or fail."""
    if explicit and not ZERO_SHA_RE.match(explicit):
        sha = explicit
    else:
        # workflow_dispatch (or a zero push "before" SHA): fall back to the
        # common ancestor with the default branch. If even that is missing
        # there is no baseline at all, so the check must fail, not skip.
        result = subprocess.run(
            ["git", "merge-base", "HEAD", "origin/main"],
            check=False,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
        if result.returncode != 0:
            die(
                "no baseline available: pass --base <sha> (PR base or push "
                "before SHA); refusing to skip the format check"
            )
        sha = result.stdout.strip()
        head = git("rev-parse", "HEAD").strip()
        if sha == head:
            # Dispatch on the default-branch tip: merge-base == HEAD would
            # diff against itself (empty diff), so use the parent commit.
            sha = "HEAD^"
    git("cat-file", "-e", f"{sha}^{{commit}}")
    return sha


def added_lines(base: str) -> tuple[dict[str, list[int]], set[str]]:
    """Map each changed owned file to the line numbers added since *base*."""
    diff = git(
        "-c",
        "core.quotepath=false",
        "diff",
        "--no-ext-diff",
        "-U0",
        "--no-color",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        base,
        "HEAD",
    )
    added: dict[str, list[int]] = {}
    touched: set[str] = set()
    current: str | None = None
    seen_hunk = False
    new_ln = 0
    for line in diff.split("\n"):
        if line.startswith("diff --git "):
            current = None
            seen_hunk = False
        elif not seen_hunk and line.startswith("+++ b/"):
            # File headers only exist before the first hunk; a "+++"-leading
            # line inside a hunk is added source content, not a header.
            current = line[6:]
            touched.add(current)
        elif line.startswith("@@"):
            seen_hunk = True
            match = HUNK_RE.match(line)
            if match:
                new_ln = int(match.group(1))
        elif seen_hunk and current is not None and line.startswith("+"):
            # Every "+" line within a hunk is an added line, even one whose
            # content itself starts with "++" or "+++".
            added.setdefault(current, []).append(new_ln)
            new_ln += 1
        elif seen_hunk and current is not None and line.startswith(" "):
            new_ln += 1
    return added, touched


def format_check(base: str, files: list[str]) -> list[str]:
    problems: list[str] = []
    added, touched = added_lines(base)
    for path in sorted(touched & set(files)):
        is_py = path.endswith(PY_SUFFIXES)
        lines = read_lines(path)
        content = "".join(lines)
        if content and not content.endswith("\n"):
            problems.append(f"{path}: missing end-of-file newline")
        for lineno in added.get(path, []):
            if not 1 <= lineno <= len(lines):
                continue
            raw = lines[lineno - 1].rstrip("\r\n")
            if raw != raw.rstrip(" \t"):
                problems.append(f"{path}:{lineno}: trailing whitespace")
            if is_py and re.match(r"^[ \t]*\t", raw):
                problems.append(f"{path}:{lineno}: tab used in Python indentation")
    return problems


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--base",
        default="",
        help="baseline SHA (PR base or push before SHA); defaults to the "
        "merge-base with origin/main",
    )
    args = parser.parse_args()

    files = tracked_files()
    py_files = [f for f in files if f.endswith(PY_SUFFIXES)]
    js_files = [f for f in files if f.endswith(JS_SUFFIXES)]
    if not py_files or not js_files:
        die("tracked owned Python/JavaScript file sets are empty; refusing to pass")

    problems: list[str] = []

    # Repo-wide Python syntax + fatal pyflakes (E9 syntax errors, F63/F7/F82).
    result = subprocess.run(
        ["ruff", "check", "--select", RUFF_SELECT, *py_files],
        check=False,
        capture_output=True,
        text=True,
    )
    print(result.stdout, end="")
    if result.returncode != 0:
        problems.append(f"ruff --select {RUFF_SELECT} failed (see output above)")

    # Repo-wide JavaScript syntax.
    for path in js_files:
        result = subprocess.run(
            ["node", "--check", path], check=False, capture_output=True, text=True
        )
        if result.returncode != 0:
            problems.append(
                f"node --check failed for {path}:\n{result.stderr.strip()}"
            )

    # Changed-lines format debt against the resolved baseline.
    base = resolve_base(args.base)
    print(f"format baseline: {base}")
    problems.extend(format_check(base, files))

    if problems:
        print("\ncheck_quality: FAILED")
        for problem in problems:
            print(f"  - {problem}")
        return 1
    print(
        f"check_quality: OK ({len(py_files)} Python, {len(js_files)} JS/CJS files)"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
