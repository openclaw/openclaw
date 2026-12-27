import io
import json
import runpy
import subprocess
import unittest
import zipfile
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

scan = runpy.run_path(str(Path(__file__).resolve().parents[2] / "scripts/ci-failure-clusters.py"))[
    "scan"
]
assertions = scan.__globals__["assertions"]


class DockerAssertionsTest(unittest.TestCase):
    def test_both_docker_jobs_extract_the_same_failed_store_assertion(self):
        report = {
            "scope": "gateway",
            "gate": {
                "enforced": True,
                "result": "failed",
                "failures": [{"relativePath": "store.sqlite", "message": "schema changed"}],
            },
        }
        data = io.BytesIO()
        with zipfile.ZipFile(data, "w") as archive:
            archive.writestr(assertions.__globals__["MEMBER"], json.dumps(report))
        artifacts = {
            "artifacts": [{"id": 9, "expired": False, "size_in_bytes": len(data.getvalue())}]
        }
        for name in ("docker-seed-e2e", "docker-seed-e2e-shared"):
            with self.subTest(name=name), patch.dict(
                assertions.__globals__,
                {"api": lambda route: artifacts, "get": lambda route: data.getvalue()},
            ):
                self.assertEqual(
                    list(assertions({"id": 1, "run_attempt": 1}, {"name": name})),
                    [("gateway", "store.sqlite", "schema changed")],
                )

    def test_retries_and_unrelated_jobs_do_not_read_docker_proof(self):
        cases = [("docker-seed-e2e", 2), ("docker-seed-e2e-shared", 2), ("other-job", 1)]
        for name, attempt in cases:
            with self.subTest(name=name, attempt=attempt), patch.dict(
                assertions.__globals__, {"api": lambda route: self.fail("unexpected proof read")}
            ):
                self.assertEqual(
                    list(assertions({"id": 1, "run_attempt": attempt}, {"name": name})), []
                )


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
