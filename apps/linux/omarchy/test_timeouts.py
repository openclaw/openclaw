import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


HERE = Path(__file__).resolve().parent


class BridgeTimeouts(unittest.TestCase):
    def run_bridge(self, home, code, setting=None):
        env = {"HOME": home, "PATH": os.defpath}
        if setting is not None:
            env["OPENCLAW_TIMEOUTS"] = setting
        return subprocess.run(
            [sys.executable, "-B", "-c", code], cwd=HERE, env=env, check=True,
            capture_output=True, text=True, timeout=5,
        ).stdout.strip()

    def test_rpc_passes_valid_settings_to_the_actual_cli(self):
        with tempfile.TemporaryDirectory() as home:
            cli = Path(home) / "test-cli"
            cli.write_text(f"#!{sys.executable}\nimport json,sys\nprint(json.dumps({{'argv':sys.argv[1:]}}))\n")
            cli.chmod(0o700)
            code = (f"import bridge; print(bridge.rpc('agents.list', {{}}, {str(cli)!r}, "
                    "'ws://example.test')['argv'][5])")
            for setting, want in [
                (None, 15000), ("bad JSON", 15000), ("[]", 15000),
                ('{"omarchy.gateway.request":1,"other":NaN}', 15000),
                *[(json.dumps({"omarchy.gateway.request": value}), want)
                  for value, want in [(1, 1), (1001, 1001), (60000, 60000),
                                      (2147000000, 2147000000), (2147000001, 15000),
                                      (False, 15000), (0, 15000), (-1, 15000),
                                      (1.5, 15000), ("60", 15000)]],
            ]:
                with self.subTest(setting=setting):
                    self.assertEqual(self.run_bridge(home, code, setting), str(want))

    def test_process_budget_stops_the_child_not_just_the_waiter(self):
        with tempfile.TemporaryDirectory() as home:
            code = """import bridge, subprocess, sys
try:
    bridge.cli_json(sys.executable, ['-c', 'import time; time.sleep(60)'], 15000)
except bridge.GatewayError as e:
    assert isinstance(e.__cause__, subprocess.TimeoutExpired)
    print(e.__cause__.timeout)
"""
            self.assertEqual(self.run_bridge(home, code, '{"omarchy.cli.process":20}'), "0.02")
