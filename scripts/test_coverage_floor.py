#!/usr/bin/env python3
"""Stdlib-only unit tests for scripts/check_coverage_floor.py.

Run via ``python scripts/test_coverage_floor.py``; exercised by the coverage
workflow before the gate runs. Only pure logic is covered — the tests never
import Django, run the suite, touch git, or hit the network. Importing
``coverage_report`` is safe: its module top level is stdlib-only and Django
is imported lazily inside functions.
"""

from __future__ import annotations

import sys
import unittest
from fractions import Fraction
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import check_coverage_floor as ccf  # noqa: E402


# Shape of the committed snapshot's 汇总 table (labels and separators match
# docs/quality/coverage-report.md; surrounding rows prove the anchors).
SAMPLE_BASELINE = """# 覆盖率报告（P4 Test T12 / #193）

<!-- coverage-basis: {"num_branches": 1548, "num_files": 32, "num_statements": 5383} -->

| 指标 | 覆盖 / 总数 | 覆盖率 |
| --- | ---: | ---: |
| 语句 | 4034 / 5383 | 74.94% |
| 分支 | 930 / 1548 | 60.08% |
| **合计（语句+分支）** | — | **70.32%** |

## 分模块

| 模块 | 语句 covered/total | 语句 | 分支 covered/total | 分支 | 合计 |
| --- | ---: | ---: | ---: | ---: | ---: |
| `accounts` | 1 / 2 | 50.00% | 1 / 2 | 50.00% | 50.00% |
"""


class BaselineRatesTests(unittest.TestCase):
    def test_parses_exact_fractions(self):
        rates = ccf.read_baseline_rates(SAMPLE_BASELINE)
        self.assertEqual(rates['statement'], Fraction(4034, 5383))
        self.assertEqual(rates['branch'], Fraction(930, 1548))

    def test_module_table_rows_do_not_match(self):
        # The 分模块 rows must not be picked up as the 汇总 rows.
        rates = ccf.read_baseline_rates(SAMPLE_BASELINE)
        self.assertNotEqual(rates['statement'], Fraction(1, 2))

    def test_missing_statement_row_raises(self):
        text = SAMPLE_BASELINE.replace('| 语句 | 4034 / 5383 | 74.94% |\n', '')
        with self.assertRaises(ValueError):
            ccf.read_baseline_rates(text)

    def test_missing_branch_row_raises(self):
        text = SAMPLE_BASELINE.replace('| 分支 | 930 / 1548 | 60.08% |\n', '')
        with self.assertRaises(ValueError):
            ccf.read_baseline_rates(text)

    def test_zero_denominator_raises(self):
        text = SAMPLE_BASELINE.replace('| 分支 | 930 / 1548 | 60.08% |',
                                       '| 分支 | 0 / 0 | 100.00% |')
        with self.assertRaises(ValueError):
            ccf.read_baseline_rates(text)


class RatesFromTotalsTests(unittest.TestCase):
    def totals(self, covered_lines=4034, num_statements=5383,
               covered_branches=930, num_branches=1548):
        return {
            'covered_lines': covered_lines,
            'num_statements': num_statements,
            'covered_branches': covered_branches,
            'num_branches': num_branches,
        }

    def test_parses_totals(self):
        rates = ccf.rates_from_totals(self.totals())
        self.assertEqual(rates['statement'], Fraction(4034, 5383))
        self.assertEqual(rates['branch'], Fraction(930, 1548))

    def test_zero_statement_denominator_raises(self):
        with self.assertRaises(ValueError):
            ccf.rates_from_totals(self.totals(num_statements=0))

    def test_zero_branch_denominator_raises(self):
        with self.assertRaises(ValueError):
            ccf.rates_from_totals(self.totals(num_branches=0))

    def test_non_integer_counts_raise(self):
        with self.assertRaises(ValueError):
            ccf.rates_from_totals(self.totals(covered_lines=74.94))
        with self.assertRaises(ValueError):
            ccf.rates_from_totals(self.totals(num_branches=None))

    def test_missing_keys_raise(self):
        with self.assertRaises(ValueError):
            ccf.rates_from_totals({'covered_lines': 1, 'num_statements': 2})


class EvaluateTests(unittest.TestCase):
    def setUp(self):
        self.baseline = {'statement': Fraction(4034, 5383),
                         'branch': Fraction(930, 1548)}

    def test_equal_rates_pass_and_show_targets(self):
        reason, lines = ccf.evaluate(dict(self.baseline), self.baseline)
        self.assertIsNone(reason)
        text = '\n'.join(lines)
        self.assertIn('≥85%', text)
        self.assertIn('≥75%', text)
        self.assertIn('不低于基线', text)

    def test_one_covered_line_regression_is_detected_without_rounding(self):
        current = dict(self.baseline)
        current['statement'] = Fraction(4033, 5383)  # still displays 74.94%
        reason, lines = ccf.evaluate(current, self.baseline)
        self.assertIsNotNone(reason)
        self.assertIn('语句', reason)
        self.assertIn('阻断', '\n'.join(lines))

    def test_branch_regression_is_detected(self):
        current = dict(self.baseline)
        current['branch'] = Fraction(929, 1548)
        reason, _ = ccf.evaluate(current, self.baseline)
        self.assertIsNotNone(reason)
        self.assertIn('分支', reason)

    def test_both_regressions_reported(self):
        current = {'statement': Fraction(4033, 5383),
                   'branch': Fraction(929, 1548)}
        reason, lines = ccf.evaluate(current, self.baseline)
        self.assertIsNotNone(reason)
        self.assertIn('**回退，阻断**', '\n'.join(lines))

    def test_improvement_passes(self):
        current = {'statement': Fraction(4000, 5383),
                   'branch': Fraction(940, 1548)}
        current['statement'] = Fraction(4100, 5383)
        reason, _ = ccf.evaluate(current, self.baseline)
        self.assertIsNone(reason)

    def test_targets_are_display_only(self):
        # Far below 85%/75% (like the real baseline) must still pass the gate.
        reason, lines = ccf.evaluate(self.baseline, self.baseline)
        self.assertIsNone(reason)
        self.assertIn('未达标', '\n'.join(lines))


class CommittedBaselineFormatTests(unittest.TestCase):
    def test_committed_baseline_remains_parseable(self):
        # Guards against format drift in docs/quality/coverage-report.md.
        path = Path(__file__).resolve().parent.parent / ccf.BASELINE_PATH
        if not path.exists():
            self.skipTest('baseline snapshot not present in this checkout')
        rates = ccf.read_baseline_rates(path.read_text(encoding='utf-8'))
        for key in ('statement', 'branch'):
            self.assertTrue(0 < rates[key] <= 1, f'{key} rate out of range')


if __name__ == '__main__':
    unittest.main()
