"""Run on a qualified runner with pre-commit and the pinned tools provisioned."""
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
CONFIG = Path(".github/actionlint.yaml")
HOOKS = Path(".pre-commit-config.yaml")
WORKFLOW = Path(".github/workflows/audit-fixture.yml")


class ManualHookTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.policy = Path(temp.name) / "policy"
        self.candidate = Path(temp.name) / "candidate"
        passthrough = ("PATH", "HOME", "USERPROFILE", "SystemRoot", "LOCALAPPDATA", "TEMP", "TMP",
                       "TMPDIR", "XDG_CACHE_HOME", "PRE_COMMIT_HOME", "OPENCLAW_WORKFLOW_TOOLS")
        self.env = {k: os.environ[k] for k in passthrough if k in os.environ}
        self.env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull)
        for repo in (self.policy, self.candidate):
            (repo / WORKFLOW.parent).mkdir(parents=True)
            self.git(repo, "init", "--quiet")
        for p in (HOOKS, CONFIG):
            shutil.copyfile(ROOT / p, self.policy / p)
        bundle = Path("scripts/workflow-audit")
        (self.policy / bundle).mkdir(parents=True)
        for name in ("actionlint.py", "manifest.json", "cache-mode.patch.json"):
            shutil.copyfile(ROOT / bundle / name, self.policy / bundle / name)
        self.commit_policy()

    def git(self, repo, *args):
        subprocess.run(["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
                        *args], env=self.env, cwd=repo, check=True, stdout=subprocess.DEVNULL)

    def commit_policy(self):
        self.git(self.policy, "add", ".")
        self.git(self.policy, "commit", "--quiet", "-m", "fixture policy")
        self.git(self.policy, "update-ref", "refs/remotes/origin/main", "HEAD")

    def workflow(self, repo, *, mode=None, runner="ubuntu-latest", script="echo ok"):
        declaration = f"    cache-mode: {mode}\n" if mode else ""
        (repo / WORKFLOW).write_text(
            f"on: push\njobs:\n  audit:\n{declaration}    runs-on: {runner}\n"
            f"    steps:\n      - shell: bash\n        run: {script}\n", encoding="utf-8")
        self.git(repo, "add", WORKFLOW)

    def hook(self, repo, status, *diagnostics, stock=False, external=False):
        args = ["pre-commit", "run"]
        env = self.env.copy()
        if external:
            env["WORKFLOW_AUDIT_POLICY"] = str(self.policy)
            args += ["--config", str(self.policy / HOOKS)]
        args += (["--hook-stage", "pre-commit", "actionlint"] if stock else
                 ["--hook-stage", "manual", "actionlint-workflow-audit"])
        args += ["--all-files"] if external else ["--files", WORKFLOW.as_posix()]
        result = subprocess.run(args, cwd=repo, env=env, text=True,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        self.assertEqual(result.returncode, status, result.stdout)
        self.assertNotIn("(no files to check)", result.stdout)
        for diagnostic in diagnostics:
            self.assertIn(diagnostic, result.stdout)

    def test_named_workflow_and_stock_hook(self):
        self.workflow(self.policy, script="echo $GITHUB_WORKSPACE")
        self.hook(self.policy, 0, stock=True)
        self.hook(self.policy, 1, WORKFLOW.as_posix(), "SC2086")
        self.workflow(self.policy, mode="none")
        self.hook(self.policy, 0)
        self.hook(self.policy, 1, 'unexpected key "cache-mode"', stock=True)
        self.workflow(self.policy, mode="restore")
        self.hook(self.policy, 1, "cache-mode must be one of", '"restore"')

    def test_committed_policy_not_proposed_config(self):
        (self.policy / CONFIG).write_text("self-hosted-runner:\n  labels: [audited-runner]\n")
        self.commit_policy()
        self.workflow(self.policy, mode="none", runner="audited-runner")
        self.hook(self.policy, 0)
        (self.candidate / CONFIG).write_text("self-hosted-runner:\n  labels: [proposed-runner]\n")
        shutil.copyfile(self.candidate / CONFIG, self.policy / CONFIG)
        self.git(self.candidate, "add", CONFIG)
        self.git(self.candidate, "commit", "--quiet", "-m", "proposed runner")
        self.workflow(self.candidate, runner="audited-runner")
        self.hook(self.candidate, 0, external=True)
        self.workflow(self.candidate, runner="proposed-runner")
        self.hook(self.candidate, 1, 'label "proposed-runner" is unknown', external=True)


if __name__ == "__main__":
    unittest.main()
