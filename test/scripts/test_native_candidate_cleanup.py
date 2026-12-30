import io
import json
import runpy
import subprocess
import tempfile
import unittest
from contextlib import redirect_stderr
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

cleanup = runpy.run_path(str(Path(__file__).resolve().parents[2] / "scripts/lib/native-candidate-linux.py"))["cleanup"]


class NativeCandidateCleanupTest(unittest.TestCase):
    def test_interrupted_volume_removal_is_identifiable_before_it_returns(self):
        log = io.StringIO()
        owner = "a" * 24

        def execute(args, **kwargs):
            if "iptables" in args or args[2] in ("ps", "info"):
                return subprocess.CompletedProcess(args, 0, b"", b"")
            if args[2:4] == ("network", "inspect"):
                return subprocess.CompletedProcess(args, 1, b"", b"not found")
            if args[2:4] == ("volume", "inspect"):
                info = [{"Labels": {"org.openclaw.native-candidate": owner}}]
                return subprocess.CompletedProcess(args, 0, json.dumps(info).encode(), b"")
            self.assertEqual(args[2:4], ("volume", "rm"))
            self.assertIn("cleanup: docker volume rm started", log.getvalue())
            raise InterruptedError("interrupted")

        with tempfile.TemporaryDirectory() as root, redirect_stderr(log), patch.object(subprocess, "run", execute):
            metadata = Path(root) / "boundary.json"
            metadata.write_text(json.dumps({"version": 1, "owner": owner}))
            metadata.chmod(0o600)
            with self.assertRaises(InterruptedError):
                cleanup(SimpleNamespace(root=root))
            self.assertTrue(metadata.exists())
        self.assertRegex(log.getvalue(), r"docker volume inspect exit=0 elapsed=\d+\.\d+s")
        self.assertRegex(log.getvalue(), r"docker volume rm InterruptedError elapsed=\d+\.\d+s")
        self.assertNotIn(owner, log.getvalue())


if __name__ == "__main__":
    unittest.main()
