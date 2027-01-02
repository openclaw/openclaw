#!/usr/bin/env python3
"""
Tests for model_usage helpers.
"""

import argparse
import io
import json
import os
import subprocess
import sys
from datetime import date, timedelta
from pathlib import Path
from unittest import TestCase, main
from unittest.mock import patch

from model_usage import (
    aggregate_costs,
    coerce_finite_cost,
    filter_by_days,
    latest_day_cost,
    load_payload,
    pick_current_model,
    positive_int,
    usd,
)


class TestModelUsage(TestCase):
    def test_usd_keeps_small_nonzero_costs_visible(self):
        for value, expected in (
            (0.000021234, "$0.0000212"),
            (0.004987, "$0.00499"),
            (-0.000021234, "$-0.0000212"),
            (0, "$0.00"),
            (0.01, "$0.01"),
            (1234.56, "$1,234.56"),
            (None, "—"),
        ):
            with self.subTest(value=value):
                self.assertEqual(usd(value), expected)

    def test_load_payload_rejects_mismatched_provider_object(self):
        with (
            io.TextIOWrapper(io.BytesIO(b'{"provider":"claude","daily":[]}')) as stdin,
            patch("sys.stdin", stdin),
        ):
            with self.assertRaisesRegex(
                RuntimeError, "^Provider 'codex' not found in codexbar payload\\.$"
            ):
                load_payload("-", "codex")

    def test_imports_utf8_json_from_stdin_with_legacy_stdio_encoding(self):
        report = {
            "provider": "claude",
            "projects": [{"name": "東京支店"}],
            "daily": [
                {
                    "date": "2026-11-20",
                    "modelBreakdowns": [{"modelName": "claude-sonnet-4-6", "cost": 1.25}],
                }
            ],
        }
        command = [
            sys.executable,
            str(Path(__file__).with_name("model_usage.py")),
            "--provider",
            "claude",
            "--input",
            "-",
            "--mode",
            "all",
            "--format",
            "json",
        ]

        for encoding in ("utf-8", "utf-8-sig"):
            with self.subTest(encoding=encoding):
                result = subprocess.run(
                    command,
                    input=json.dumps(report, ensure_ascii=False).encode(encoding),
                    env={**os.environ, "PYTHONIOENCODING": "cp1252"},
                    capture_output=True,
                    timeout=5,
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(
                    json.loads(result.stdout)["models"],
                    [{"model": "claude-sonnet-4-6", "totalCostUSD": 1.25}],
                )

    def test_positive_int_accepts_valid_numbers(self):
        self.assertEqual(positive_int("1"), 1)
        self.assertEqual(positive_int("7"), 7)

    def test_positive_int_rejects_zero_and_negative(self):
        with self.assertRaises(argparse.ArgumentTypeError):
            positive_int("0")
        with self.assertRaises(argparse.ArgumentTypeError):
            positive_int("-3")

    def test_filter_by_days_keeps_recent_entries(self):
        today = date.today()
        entries = [
            {"date": (today - timedelta(days=5)).strftime("%Y-%m-%d"), "modelBreakdowns": []},
            {"date": (today - timedelta(days=1)).strftime("%Y-%m-%d"), "modelBreakdowns": []},
            {"date": today.strftime("%Y-%m-%d"), "modelBreakdowns": []},
        ]

        filtered = filter_by_days(entries, 2)

        self.assertEqual(len(filtered), 2)
        self.assertEqual(filtered[0]["date"], (today - timedelta(days=1)).strftime("%Y-%m-%d"))
        self.assertEqual(filtered[1]["date"], today.strftime("%Y-%m-%d"))

    def test_coerce_finite_cost_accepts_numbers_and_numeric_strings(self):
        self.assertEqual(coerce_finite_cost(2), 2.0)
        self.assertEqual(coerce_finite_cost(1.75), 1.75)
        self.assertEqual(coerce_finite_cost("1.75"), 1.75)
        self.assertEqual(coerce_finite_cost("  2.5 "), 2.5)

    def test_coerce_finite_cost_rejects_unusable_values(self):

        for value in (True, False, float("nan"), float("inf"), float("-inf"),
                      "NaN", "Infinity", "not-a-number", "", None, {}):
            with self.subTest(value=value):
                self.assertIsNone(coerce_finite_cost(value))

    def test_aggregate_costs_ignores_bool_and_non_finite(self):
        entries = [
            {
                "date": "2026-05-25",
                "modelBreakdowns": [
                    {"modelName": "claude-sonnet-4-6", "cost": 1.50},
                    {"modelName": "claude-sonnet-4-6", "cost": "1.75"},
                    {"modelName": "claude-sonnet-4-6", "cost": True},
                    {"modelName": "claude-sonnet-4-6", "cost": float("nan")},
                    {"modelName": "claude-sonnet-4-6", "cost": float("inf")},
                ],
            }
        ]
        totals = aggregate_costs(entries)

        self.assertEqual(totals, {"claude-sonnet-4-6": 3.25})

    def test_current_model_and_latest_cost_use_the_per_model_daily_total(self):
        entries = [
            {
                "date": "2026-05-25",
                "modelBreakdowns": [
                    {"modelName": "model-a", "cost": 1.50},
                    {"modelName": "model-b", "cost": 2.50},
                    {"modelName": "model-a", "cost": "1.75"},
                ],
            }
        ]

        self.assertEqual(pick_current_model(entries), ("model-a", "2026-05-25"))
        self.assertEqual(latest_day_cost(entries, "model-a"), ("2026-05-25", 3.25))

    def test_pick_current_model_scores_numeric_string_costs(self):

        entries = [
            {
                "date": "2026-05-25",
                "modelBreakdowns": [
                    {"modelName": "model-a", "cost": 1.0},
                    {"modelName": "model-b", "cost": "5.0"},
                ],
            }
        ]
        model, day = pick_current_model(entries)
        self.assertEqual(model, "model-b")
        self.assertEqual(day, "2026-05-25")

    def test_pick_current_model_ignores_bool_and_non_finite(self):

        entries = [
            {
                "date": "2026-05-25",
                "modelBreakdowns": [
                    {"modelName": "model-a", "cost": 2.0},
                    {"modelName": "model-b", "cost": True},
                    {"modelName": "model-c", "cost": float("nan")},
                ],
            }
        ]
        model, _day = pick_current_model(entries)
        self.assertEqual(model, "model-a")

    def test_latest_day_cost_accepts_numeric_string(self):
        entries = [
            {
                "date": "2026-05-25",
                "modelBreakdowns": [{"modelName": "model-a", "cost": "2.50"}],
            }
        ]
        day, cost = latest_day_cost(entries, "model-a")
        self.assertEqual(day, "2026-05-25")
        self.assertEqual(cost, 2.50)

    def test_latest_day_cost_rejects_non_finite(self):
        entries = [
            {
                "date": "2026-05-25",
                "modelBreakdowns": [{"modelName": "model-a", "cost": float("inf")}],
            }
        ]
        day, cost = latest_day_cost(entries, "model-a")
        self.assertEqual(day, "2026-05-25")
        self.assertIsNone(cost)


if __name__ == "__main__":
    main()
