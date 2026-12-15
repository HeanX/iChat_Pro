"""Offline unit checks for the --reliability-soak helpers of online_sync_smoke.

Run with: python scripts/test_reliability.py
No browser, server, network or credential is involved: only the bounded-loop
parser and the measured-summary validator are exercised.
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from online_sync_smoke import soak_round_count, soak_summary


def good_stats():
    return {"rounds": 2, "deliveries": 2, "duplicates": 0, "pending_recovered": 2,
            "injected_losses": 2, "session_boundaries": 2}


class SoakRoundCountTest(unittest.TestCase):
    def test_disabled_without_opt_in(self):
        self.assertEqual(soak_round_count(["--weak-network"]), 0)

    def test_default_when_opted_in(self):
        self.assertEqual(soak_round_count(["--weak-network", "--reliability-soak"]), 3)

    def test_explicit_rounds(self):
        self.assertEqual(soak_round_count(["--reliability-soak", "--soak-rounds=7"]), 7)

    def test_bounded(self):
        self.assertEqual(soak_round_count(["--reliability-soak", "--soak-rounds=999"]), 20)
        self.assertEqual(soak_round_count(["--reliability-soak", "--soak-rounds=0"]), 1)
        self.assertEqual(soak_round_count(["--reliability-soak", "--soak-rounds=-4"]), 1)

    def test_last_flag_wins(self):
        self.assertEqual(
            soak_round_count(["--reliability-soak", "--soak-rounds=2", "--soak-rounds=5"]), 5)

    def test_non_integer_rejected(self):
        with self.assertRaises(SystemExit):
            soak_round_count(["--reliability-soak", "--soak-rounds=lots"])

    def test_default_uses_sys_argv(self):
        original = sys.argv
        sys.argv = ["online_sync_smoke.py", "--reliability-soak", "--soak-rounds=5"]
        try:
            self.assertEqual(soak_round_count(), 5)
        finally:
            sys.argv = original


class SoakSummaryTest(unittest.TestCase):
    def test_report_is_measurable(self):
        report = soak_summary(good_stats())
        for fragment in ("2 rounds", "2 exactly-once deliveries", "0 duplicates",
                         "2 injected transport losses", "2 fresh document sessions"):
            self.assertIn(fragment, report)

    def test_missing_measurement_rejected(self):
        stats = good_stats()
        del stats["duplicates"]
        with self.assertRaises(ValueError):
            soak_summary(stats)

    def test_zero_rounds_rejected(self):
        stats = good_stats()
        stats["rounds"] = 0
        with self.assertRaises(ValueError):
            soak_summary(stats)

    def test_nonzero_injected_errors_required(self):
        stats = good_stats()
        stats["injected_losses"] = 0
        with self.assertRaises(ValueError):
            soak_summary(stats)

    def test_duplicates_rejected(self):
        stats = good_stats()
        stats["duplicates"] = 1
        stats["deliveries"] = 3
        with self.assertRaises(ValueError):
            soak_summary(stats)

    def test_lost_delivery_rejected(self):
        stats = good_stats()
        stats["deliveries"] = 1
        with self.assertRaises(ValueError):
            soak_summary(stats)

    def test_unrecovered_envelope_rejected(self):
        stats = good_stats()
        stats["pending_recovered"] = 1
        with self.assertRaises(ValueError):
            soak_summary(stats)

    def test_missing_session_boundary_rejected(self):
        stats = good_stats()
        stats["session_boundaries"] = 1
        with self.assertRaises(ValueError):
            soak_summary(stats)


if __name__ == "__main__":
    unittest.main()
