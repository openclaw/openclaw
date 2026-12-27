"""Regression coverage for tmux helper arguments and discovery."""

import os
import shutil
import socket
import subprocess
import tempfile
from pathlib import Path
from unittest import TestCase, main, skipUnless


class TestTmuxArgumentErrors(TestCase):
    def test_missing_option_values_name_the_option(self):
        scripts = {
            "find-sessions.sh": "-L --socket -S --socket-path -q --query".split(),
            "wait-for-text.sh": "-t --target -p --pattern -T --timeout -i --interval -l --lines".split(),
        }
        for script, options in scripts.items():
            for option in options:
                with self.subTest(script=script, option=option):
                    result = subprocess.run(
                        ["bash", str(Path(__file__).with_name(script)), option],
                        capture_output=True,
                        text=True,
                        timeout=5,
                    )
                    self.assertNotEqual(result.returncode, 0)
                    self.assertEqual(result.stdout, "")
                    self.assertIn(option, result.stderr)


@skipUnless(shutil.which("tmux"), "requires tmux")
class TestTmuxDiscovery(TestCase):
    def test_scan_all_can_list_a_live_server_beside_a_stale_socket(self):
        # Unix socket addresses must fit even when the host TMPDIR is deep.
        with tempfile.TemporaryDirectory(prefix="oc-tmux-", dir="/tmp") as temp_dir:
            sockets = Path(temp_dir)
            stale = sockets / "stale"
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
                listener.bind(str(stale))
            env = {**os.environ, "LC_ALL": "C.UTF-8", "OPENCLAW_TMUX_SOCKET_DIR": temp_dir}
            env.pop("TMUX", None)
            find_sessions = ["bash", str(Path(__file__).with_name("find-sessions.sh"))]
            scan = [*find_sessions, "--all"]
            result = subprocess.run(scan, env=env, capture_output=True, text=True, timeout=5)
            self.assertEqual(result.returncode, 1)
            self.assertIn("stale", result.stderr)

            tmux = ["tmux", "-f", "/dev/null", "-S", str(sockets / "live")]
            subprocess.run(
                [*tmux, "new-session", "-d", "-s", "worker", "/bin/sleep", "60"],
                env=env,
                check=True,
                timeout=5,
            )
            try:
                result = subprocess.run(scan, env=env, capture_output=True, text=True, timeout=5)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn("  - worker (detached, started ", result.stdout)
                self.assertIn("stale", result.stderr)

                result = subprocess.run(
                    [*find_sessions, "-S", str(sockets / "live")],
                    env={**env, "TMPDIR": str(sockets / "deleted-job-dir")},
                    capture_output=True,
                    text=True,
                    timeout=5,
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn("  - worker (detached, started ", result.stdout)
                self.assertEqual(result.stderr, "")
            finally:
                subprocess.run([*tmux, "kill-server"], check=True, timeout=5)


class TestTmuxDiscoveryOutput(TestCase):
    def test_successful_lookup_keeps_tmux_diagnostics_out_of_session_rows(self):
        with tempfile.TemporaryDirectory() as temp_dir:
            tmux = Path(temp_dir) / "tmux"
            tmux.write_text(
                "#!/bin/sh\n"
                "printf '%s\\n' 'server version is too old for client' >&2\n"
                "printf 'worker\\t0\\twhen\\n'\n"
            )
            tmux.chmod(0o700)
            result = subprocess.run(
                ["bash", str(Path(__file__).with_name("find-sessions.sh"))],
                env={**os.environ, "PATH": os.pathsep.join((temp_dir, os.environ["PATH"]))},
                capture_output=True,
                text=True,
                timeout=5,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(
                result.stdout, "Sessions on default socket:\n  - worker (detached, started when)\n"
            )
            self.assertEqual(result.stderr, "server version is too old for client\n")


if __name__ == "__main__":
    main()
