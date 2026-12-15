"""Check the verified full-suite JSON against the committed coverage snapshot."""
from __future__ import annotations

import json
import re
import sys
from fractions import Fraction
from pathlib import Path

#: The committed snapshot the baseline rates are read from (git HEAD only).
BASELINE_PATH = 'docs/quality/coverage-report.md'

#: Review targets (docs/phase4/requirements.md NEW-TST-006/007). Display-only.
TARGET_STATEMENT = 85.0
TARGET_BRANCH = 75.0

#: Rows of the committed snapshot's 汇总 table, e.g.
#: ``| 语句 | 4034 / 5383 | 74.94% |``. Anchored on the exact label so the
#: 分模块 table (whose rows start with a package name) never matches.
_BASELINE_ROWS = {
    'statement': re.compile(r'^\| 语句 \| (\d+) / (\d+) \|', re.M),
    'branch': re.compile(r'^\| 分支 \| (\d+) / (\d+) \|', re.M),
}


def read_baseline_rates(markdown: str) -> dict[str, Fraction]:
    """Exact statement/branch rates from the committed snapshot's 汇总 table.

    The raw ``covered / total`` counts are used, not the rounded percentages,
    so a one-line change that does not move the displayed rate is still
    detected.
    """
    rates: dict[str, Fraction] = {}
    for key, pattern in _BASELINE_ROWS.items():
        match = pattern.search(markdown)
        if match is None:
            raise ValueError(f'基线快照缺少{key}汇总行，无法比对')
        covered, total = int(match.group(1)), int(match.group(2))
        if total <= 0 or covered < 0 or covered > total:
            raise ValueError(f'基线快照{key}行无效：{covered} / {total}')
        rates[key] = Fraction(covered, total)
    return rates


def rates_from_totals(totals: dict) -> dict[str, Fraction]:
    """Exact statement/branch rates from a coverage JSON ``totals`` object."""
    keys = {
        'statement': ('covered_lines', 'num_statements'),
        'branch': ('covered_branches', 'num_branches'),
    }
    rates: dict[str, Fraction] = {}
    for key, (covered_key, total_key) in keys.items():
        covered, total = totals.get(covered_key), totals.get(total_key)
        if type(covered) is not int or type(total) is not int or total <= 0 or covered < 0 or covered > total:
            raise ValueError(f'覆盖率汇总的 {total_key}/{covered_key} 无效：{covered}/{total}')
        rates[key] = Fraction(covered, total)
    return rates


def evaluate(current: dict, baseline: dict) -> tuple[str | None, list[str]]:
    """Compare rates; return ``(regression_reason_or_None, display_lines)``.

    The comparison table is the blocking gate; the 85%/75% target table is
    informational and never contributes to the reason.
    """
    reason: str | None = None
    labels = {'statement': '语句', 'branch': '分支'}
    lines = [
        '## 覆盖率门禁（对比已提交基线，阻断性）',
        '',
        '| 指标 | 本次 | 基线（git HEAD） | 结论 |',
        '| --- | ---: | ---: | --- |',
    ]
    for key in ('statement', 'branch'):
        cur, base = current[key], baseline[key]
        if cur < base:
            conclusion = '**回退，阻断**'
            if reason is None:
                reason = (
                    f'{labels[key]}覆盖率从基线 {float(base) * 100:.2f}% '
                    f'回退到 {float(cur) * 100:.2f}%，本次 CI 判定为回归并失败。'
                    '请补齐测试后再合并；统计口径确需变化时须人工修改并提交 '
                    f'{BASELINE_PATH}（本门禁不做任何基线改写）。'
                )
        else:
            conclusion = '不低于基线'
        lines.append(
            f'| {labels[key]} | {float(cur) * 100:.2f}% '
            f'| {float(base) * 100:.2f}% | {conclusion} |'
        )
    lines += [
        '',
        '## 与评审目标对照（NEW-TST-006/007，仅展示，不阻断）',
        '',
        '| 指标 | 目标 | 本次 | 结论 |',
        '| --- | ---: | ---: | --- |',
    ]
    for key, target in (('statement', TARGET_STATEMENT), ('branch', TARGET_BRANCH)):
        pct = float(current[key]) * 100
        lines.append(
            f'| {labels[key]} | ≥{target:.0f}% | {pct:.2f}% '
            f'| {"达标" if pct >= target else "未达标"} |'
        )
    return reason, lines


def main() -> int:
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import coverage_report

    try:
        data = json.loads((coverage_report.REPO_ROOT / 'coverage.json').read_text(encoding='utf-8'))
        baseline = read_baseline_rates(coverage_report._git_read('show', f'HEAD:{BASELINE_PATH}'))
        current = rates_from_totals(data['totals'])
    except (OSError, ValueError, KeyError, TypeError) as error:
        print(f'Invalid coverage evidence: {error}', file=sys.stderr)
        return 2

    reason, lines = evaluate(current, baseline)
    print('\n'.join(lines))
    if reason is not None:
        print(f'\n{reason}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
