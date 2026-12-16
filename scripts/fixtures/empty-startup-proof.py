"""One-shot public proof; source revisions and allowed changes are fixed in its manifest."""

import json
import os
from pathlib import Path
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
    # The negative changes only the regression; the correction changes two
    # named owners. Dependency and toolchain inputs remain identical.
    OUT.mkdir(mode=0o700)
    (OUT / "source.json").write_text(json.dumps(MANIFEST, sort_keys=True) + "\n")
    (OUT / "results.json").write_text("{}\n")
    select(MANIFEST["cases"]["cron-green"]["revision"])
    print("SOURCE_BOUND: exact revisions, changed paths and one shared dependency input tree")


def qualifies(report, titles):
    files = report.get("testResults", [])
    if report.get("success") is not True or len(files) != 1 or files[0].get("message"):
        return False
    if any(report.get(key) != value for key, value in {
        "numTotalTests": len(titles), "numPassedTests": len(titles),
        "numFailedTests": 0, "numPendingTests": 0,
    }.items()):
        return False
    tests = files[0].get("assertionResults", [])
    return (
        len(tests) == len(titles)
        and {test.get("title") for test in tests} == set(titles)
        and all(test.get("status") == "passed" and not test.get("failureMessages") for test in tests)
    )


def qualifies_red(report, case):
    if report.get("success") is not False or report.get("numFailedTests") != 1:
        return False
    files = report.get("testResults", [])
    if len(files) != 1 or files[0].get("message"):
        return False
    failed = [test for test in files[0].get("assertionResults", []) if test.get("status") == "failed"]
    if len(failed) != 1 or failed[0].get("title") != case["title"]:
        return False
    messages = failed[0].get("failureMessages", [])
    return (
        bool(messages)
        and bool(messages[0].splitlines())
        and all("Test timed out" not in message for message in messages)
        and messages[0].splitlines()[0].strip() == "Error: " + case["expectedFailure"]
    )


def run_case(name):
    case = MANIFEST["cases"][name]
    select(case["revision"])
    assert subprocess.check_output(["node", "--version"], text=True).strip() == "v24.22.1"
    assert subprocess.check_output(["pnpm", "--version"], text=True).strip() == "12.15.0"
    command = ["node", "scripts/run-vitest.mjs", *case["files"], *case.get("args", []), "--maxWorkers=1"]
    recorded_command = command.copy()
    command += ["--reporter=json", f"--outputFile={OUT / (name + '.json')}"]
    log = OUT / (name + ".log")
    with log.open("w") as stream:
        result = subprocess.run(["timeout", "--signal=TERM", "--kill-after=10s", "12m", *command], stdout=stream, stderr=subprocess.STDOUT)
    text = log.read_text(errors="replace")
    print("\n".join(line[:700] for line in text.splitlines()[-100:]))
    record = {"revision": case["revision"], "exitCode": result.returncode, "command": recorded_command, "node": "24.22.1", "pnpm": "12.15.0"}
    try:
        report = json.loads((OUT / (name + ".json")).read_text())
        record.update({key: report[key] for key in ("numTotalTests", "numPassedTests", "numFailedTests", "numPendingTests")})
        if "expectedFailure" in case:
            record["expectedFailure"] = qualifies_red(report, case)
        else:
            record["qualifiedCases"] = qualifies(report, case["titles"])
        record["cases"] = [
            {"title": test["title"], "status": test["status"], "durationMs": test.get("duration")}
            for file in report.get("testResults", []) for test in file.get("assertionResults", [])
        ]
        for file in report.get("testResults", []):
            for test in file.get("assertionResults", []):
                if test.get("status") == "failed":
                    print(test.get("title"))
                    print("\n".join(test.get("failureMessages", []))[:10000])
    except (OSError, ValueError, KeyError, TypeError):
        record["qualifiedCases"] = False
    passed = (
        result.returncode == 1 and record.get("expectedFailure", False)
        if "expectedFailure" in case
        else result.returncode == 0 and record["qualifiedCases"]
    )
    record["passed"] = passed
    record_result(name, record)
    return 0 if passed else 1


def record_result(name, record):
    results = json.loads((OUT / "results.json").read_text())
    results[name] = record
    (OUT / "results.json").write_text(json.dumps(results, indent=2) + "\n")
    print(json.dumps(record))


if __name__ == "__main__":
    status = 1
    try:
        if sys.argv[1] == "verify":
            verify()
            status = 0
        else:
            status = run_case(sys.argv[1])
    finally:
        if status:
            print(f"[empty-startup-proof] FAILED (exit {status})", file=sys.stderr)
    sys.exit(status)
