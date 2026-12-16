"""One-shot public proof; source revisions and allowed changes are fixed in its manifest."""

import json
import os
from pathlib import Path
import re
import subprocess
import sys


MANIFEST = json.loads(Path(__file__).with_suffix(".json").read_text())
OUT = Path(os.environ.get("RUNNER_TEMP", ".")) / "empty-startup-proof"


def git(*args):
    return subprocess.check_output(["git", *args], text=True).strip()


def select(revision):
    # Non-force checkout preserves unexpected tracked changes as a hard failure.
    assert not git("status", "--porcelain", "--untracked-files=no")
    subprocess.run(["git", "switch", "--detach", revision], check=True)
    assert git("rev-parse", "HEAD") == revision


def verify():
    assert git("rev-parse", "HEAD") == os.environ["GITHUB_SHA"]
    for ref, revision in MANIFEST["refs"].items():
        subprocess.run([
            "git", "-c", "maintenance.auto=false", "-c", "gc.auto=0", "fetch",
            "--no-tags", "--depth=8", "https://github.com/openclaw/openclaw.git", ref,
        ], check=True)
        assert git("rev-parse", "FETCH_HEAD") == revision
    for revision, paths in MANIFEST["blobs"].items():
        for path, blob in paths.items():
            assert git("rev-parse", f"{revision}:{path}") == blob
    for pair in MANIFEST["changes"]:
        assert git("diff", "--name-only", pair["before"], pair["after"]).splitlines() == pair["paths"]
    # Only the named scheduler owner and regression files change across these
    # revisions; dependency, workspace, setup and toolchain inputs are identical.
    OUT.mkdir(mode=0o700)
    (OUT / "source.json").write_text(json.dumps(MANIFEST, sort_keys=True) + "\n")
    (OUT / "results.json").write_text("{}\n")
    select(MANIFEST["cases"]["cron-green"]["revision"])
    print("SOURCE_BOUND: exact revisions, changed paths and one shared dependency input tree")


def baseline_matches(report, expected):
    if report.get("success") is not False or report.get("numFailedTests") != len(expected):
        return False
    files = report.get("testResults", [])
    if len(files) != 1 or files[0].get("message"):
        return False
    failed = [test for test in files[0].get("assertionResults", []) if test.get("status") == "failed"]
    if len(failed) != len(expected) or {test.get("title") for test in failed} != set(expected):
        return False
    for test in failed:
        message = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", "\n".join(test.get("failureMessages", [])))
        reason = expected[test["title"]]
        if reason not in message or "Test timed out" in message:
            return False
        if reason == "the stopped generation was published as started":
            if "expected true to be false" not in message:
                return False
        elif reason == "the stopped scheduler kept its adopted receipt active":
            if "to deeply equal []" not in message:
                return False
        else:
            comparison = re.search(r"expected (\d+) to be greater than (\d+)", message)
            if not comparison or int(comparison[1]) > int(comparison[2]):
                return False
    return True


def run_case(name):
    case = MANIFEST["cases"][name]
    select(case["revision"])
    assert subprocess.check_output(["node", "--version"], text=True).strip() == "v24.22.1"
    assert subprocess.check_output(["pnpm", "--version"], text=True).strip() == "12.15.0"
    command = ["node", "scripts/run-vitest.mjs", *case["files"], *case.get("args", []), "--maxWorkers=1"]
    recorded_command = command.copy()
    if "failures" in case:
        command += ["--reporter=json", f"--outputFile={OUT / (name + '.json')}"]
    else:
        command += ["--reporter=verbose"]
    log = OUT / (name + ".log")
    with log.open("w") as stream:
        result = subprocess.run(["timeout", "--signal=TERM", "--kill-after=10s", "12m", *command], stdout=stream, stderr=subprocess.STDOUT)
    text = log.read_text(errors="replace")
    print("\n".join(line[:700] for line in text.splitlines()[-100:]))
    record = {"revision": case["revision"], "exitCode": result.returncode, "command": recorded_command, "node": "24.22.1", "pnpm": "12.15.0"}
    if "failures" in case:
        try:
            report = json.loads((OUT / (name + ".json")).read_text())
            record.update({key: report[key] for key in ("numTotalTests", "numPassedTests", "numFailedTests", "numPendingTests")})
            record["expectedFailure"] = result.returncode not in (0, 124, 137) and baseline_matches(report, case["failures"])
            # Only the public assertion diagnostics are printed, never an environment dump.
            for file in report.get("testResults", []):
                for test in file.get("assertionResults", []):
                    if test.get("status") == "failed":
                        print(test.get("title"))
                        print("\n".join(test.get("failureMessages", []))[:10000])
        except (OSError, ValueError, KeyError, TypeError):
            record["expectedFailure"] = False
        passed = record["expectedFailure"]
    else:
        passed = result.returncode == 0
    record["passed"] = passed
    record_result(name, record)
    return 0 if passed else 1


def record_result(name, record):
    results = json.loads((OUT / "results.json").read_text())
    results[name] = record
    (OUT / "results.json").write_text(json.dumps(results, indent=2) + "\n")
    print(json.dumps(record))


def formatting(name):
    case = MANIFEST["cases"][name + "-green"]
    select(case["revision"])
    command = ["pnpm", "exec", "oxfmt", "--check", *MANIFEST["format"][name]]
    result = subprocess.run(command)
    record_result(name + "-format", {"revision": case["revision"], "command": command, "exitCode": result.returncode, "passed": result.returncode == 0})
    return result.returncode


if __name__ == "__main__":
    status = 1
    try:
        if sys.argv[1] == "verify":
            verify()
            status = 0
        elif sys.argv[1] == "format":
            status = formatting(sys.argv[2])
        else:
            status = run_case(sys.argv[1])
    finally:
        if status:
            print(f"[empty-startup-proof] FAILED (exit {status})", file=sys.stderr)
    sys.exit(status)
