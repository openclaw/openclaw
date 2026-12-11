import os
import runpy
import shutil
import tempfile
from pathlib import Path


source = Path.cwd()
owner = runpy.run_path(str(source / ".github/actions/git-owner/owner.py"))
checkout = owner["checkout_harness"]
scope = checkout.__globals__
required = ("scripts/ci-docker-pull-retry.sh", "scripts/lib/host-timeout.sh")
workflow_sha = "b" * 40
os.environ["WORKFLOW_SHA"] = workflow_sha


for identical in (True, False):
    with tempfile.TemporaryDirectory(prefix="openclaw-postgres-harness-") as temporary:
        workspace = Path(temporary)
        harness = workspace / ".ci-harness"
        action = ".github/actions/setup-node-env/action.yml"
        (workspace / action).parent.mkdir(parents=True)
        (workspace / action).write_text("fixture\n")
        (workspace / ".git/info").mkdir(parents=True)
        selected = []

        def materialize(paths):
            for relative in (action, *required):
                if relative in paths or any(
                    relative.startswith(p.rstrip("/") + "/") for p in paths
                ):
                    target = harness / relative
                    target.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copyfile(source / relative, target)

        def git_output(directory, *arguments):
            assert Path(directory) == workspace
            if arguments == ("rev-parse", "--git-path", "info/exclude"):
                return ".git/info/exclude\n"
            assert arguments[:3] == ("ls-files", "-z", "--"), arguments
            return "\0".join(arguments[3:]) + "\0"

        def run_git(directory, *arguments, **kwargs):
            if arguments[0] == "checkout-index":
                assert identical and Path(directory) == workspace
                materialize(arguments[arguments.index("--") + 1 :])
            elif arguments[:3] == ("sparse-checkout", "set", "--no-cone"):
                selected.extend(p.removeprefix("/") for p in arguments[3:])
            elif arguments[0] == "checkout":
                assert not identical and Path(directory) == harness
                assert arguments == ("checkout", "--force", "--detach", workflow_sha)
                materialize(selected)
            else:
                assert arguments[0] in ("init", "remote"), arguments

        def fetch(directory, *arguments, **kwargs):
            assert not identical and Path(directory) == harness
            assert arguments == (f"+{workflow_sha}:refs/remotes/origin/ci-harness",)
            assert kwargs == {"max_attempts": 1, "blobless": True}

        # Exercise the maintained owner with only its Git transport substituted.
        scope.update(
            workspace=str(workspace), kind="linux-node", remote="fixture.invalid",
            git_output=git_output, run_git=run_git, fetch=fetch,
        )
        checkout(workflow_sha if identical else "a" * 40)
        for relative in required:
            assert (harness / relative).read_bytes() == (source / relative).read_bytes(), relative
        print(f"trusted harness complete: identical={identical}")
