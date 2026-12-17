"""Off-Team only; stand-alone regression, deliberately not a frozen case ID."""
import os
from pathlib import Path
import select
import signal
import sys
import time
import unittest
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent)]
import bootstrap_fixture as fixture


class FixtureTeardownTest(unittest.TestCase):
    def test_qa_wait_failure_still_reaps_owned_adapter(self):
        record = {"causal": {}}
        primary = TimeoutError("injected QA readiness failure")
        secondary = OSError("injected cleanup error")
        gate_r, gate_w = os.pipe()
        raw_fork, ordinary_ready = fixture.REAL_FORK, fixture.ready
        witness = pid = None

        def blocked_adapter_fork():
            child = raw_fork()
            if child == 0:
                os.close(gate_w)
                try:
                    os.read(gate_r, 1)
                finally:
                    os._exit(0)
            return child

        def fail_qa_ready(fd, seconds=5):
            if fd != world.job.qa_fd:
                return ordinary_ready(fd, seconds)
            self.assertIsNone(os.waitid(os.P_PIDFD, witness, os.WEXITED | os.WNOHANG | os.WNOWAIT))
            raise primary

        def late_error():
            raise secondary

        try:
            with self.assertRaises(TimeoutError) as caught, mock.patch.object(fixture, "ready", fail_qa_ready):
                with fixture.World(self, record) as world:
                    world.idle_qa()
                    with mock.patch.object(fixture, "REAL_FORK", blocked_adapter_fork), world.adapter_boundary():
                        world.job.launch_adapter()
                    pid = world.job.child
                    witness = os.dup(world.job.child_fd)
                    end = min(world.job.clock.expiry, world.job.clock.end())
                    world.stack.callback(late_error)
            self.assertIs(caught.exception, primary)
            evidence = record["causal"]["fixtureClosure"]
            self.assertEqual((evidence["adapterPid"], evidence["adapterWait"]), (pid, -signal.SIGKILL))
            self.assertEqual(evidence["primaryFailure"], {
                "phase": "QA readiness", "type": "TimeoutError", "message": str(primary),
            })
            self.assertEqual(evidence["secondaryCleanupErrors"], [{
                "phase": "fixture resources", "type": "OSError", "message": str(secondary),
            }])
            self.assertTrue(evidence["noRemainingWaitableChildrenForOwnedPids"])
            self.assertTrue(select.select([witness], [], [], 0)[0])
            with self.assertRaises(ChildProcessError):
                os.waitpid(pid, os.WNOHANG)
        finally:
            # Negative-control containment, after the assertions. EOF releases only
            # our blocked fork. It cannot supply a passing SIGKILL/wait witness.
            os.close(gate_w)
            os.close(gate_r)
            if witness is not None:
                try:
                    try:
                        os.waitid(os.P_PIDFD, witness, os.WEXITED | os.WNOHANG | os.WNOWAIT)
                    except ChildProcessError:
                        pass
                    else:
                        self.assertTrue(select.select([witness], [], [], max(0, end-time.monotonic()))[0],
                                        "regression guardian did not witness exit before the original cutoff")
                        self.assertEqual(os.waitpid(pid, os.WNOHANG)[0], pid)
                finally:
                    os.close(witness)


if __name__ == "__main__":
    unittest.main()
