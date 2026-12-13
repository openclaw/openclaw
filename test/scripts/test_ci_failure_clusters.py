import io
import json
import runpy
import subprocess
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

scan = runpy.run_path(str(Path(__file__).resolve().parents[2] / "scripts/ci-failure-clusters.py"))[
    "scan"
]


class PartialReportTest(unittest.TestCase):
    def test_exhausted_run_is_linked_and_later_run_is_scanned_after_rate_limit(self):
        pr = {"number": 7, "base": {"ref": "main"}, "head": {"ref": "topic", "repo": {"id": 1}}}
        runs = [
            dict(
                id=n,
                run_attempt=1,
                updated_at="end",
                pull_requests=[pr],
                head_branch="topic",
                head_repository={"id": 1},
            )
            for n in (2, 1)
        ]
        responses = iter(
            [
                (200, "", {"workflow_runs": runs, "total_count": 2}),
                *((502, "", {}) for _ in range(3)),
                (429, "Retry-After: 8\r\n", {}),
                (200, "", {"jobs": [], "total_count": 0}),
            ]
        )

        def gh(args, **kwargs):
            code, headers, body = next(responses)
            data = f"HTTP/2 {code}\n{headers}\r\n{json.dumps(body)}".encode()
            return subprocess.CompletedProcess(args, int(code >= 400), data, b"")

        summary = io.StringIO()
        with patch("subprocess.run", gh), patch("time.sleep") as sleep, redirect_stdout(summary):
            scan("begin", "end")
        self.assertIn("/actions/runs/1): GitHub HTTP 502", summary.getvalue())
        self.assertIn("1 PR runs scanned", summary.getvalue())
        self.assertIn("scan incomplete", summary.getvalue())
        self.assertEqual([call.args[0] for call in sleep.call_args_list], [1, 2, 8])


if __name__ == "__main__":
    unittest.main()
