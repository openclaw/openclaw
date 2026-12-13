import os
import re
import subprocess

from ci_git_owner import git_output


def branch_tips(*patterns):
    output = git_output(
        os.environ["GITHUB_WORKSPACE"],
        "ls-remote",
        "--heads",
        "origin",
        *patterns,
        timeout=30,
    )
    return {ref: sha for sha, ref in (line.split("	") for line in output.splitlines())}


def is_reachable(source, tip):
    if not all(re.fullmatch(r"[0-9a-f]{40}", sha) for sha in (source, tip)):
        raise ValueError("Plugin release ancestry requires full commit SHAs.")
    if source == tip:
        return True
    # Compare immutable operands; a shallow worktree cannot disprove ancestry.
    # The second page omits the file list, which can dwarf the relation result.
    result = subprocess.run(
        [
            "gh", "api", "-H", "Cache-Control: no-cache", "--jq", ".status",
            f"repos/{os.environ['GITHUB_REPOSITORY']}/compare/{source}...{tip}?per_page=1&page=2",
        ],
        capture_output=True,
        text=True,
        timeout=30,
    )
    if result.returncode:
        if "HTTP 404" in result.stderr:
            # GitHub also returns 404 when the histories have no common base.
            return False
        raise RuntimeError(f"GitHub could not compare plugin release commits: {result.stderr.strip()}")
    status = result.stdout.strip()
    if status not in ("identical", "ahead", "behind", "diverged"):
        raise RuntimeError(f"Invalid GitHub plugin release comparison status: {status!r}")
    return status in ("identical", "ahead")


def is_on_release_branch(source):
    main_ref = "refs/heads/main"
    tips = branch_tips(main_ref, "refs/heads/release/*")
    if is_reachable(source, tips[main_ref]):
        return True
    return any(is_reachable(source, tip) for ref, tip in tips.items() if ref.startswith("refs/heads/release/"))
