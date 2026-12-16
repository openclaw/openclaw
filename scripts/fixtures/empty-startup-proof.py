"""One-shot public proof; source revisions and allowed changes are fixed in its manifest."""

import json
import os
import re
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
    # Only test tracing differs from the failed candidate. Product, dependency
    # and toolchain inputs remain identical.
    OUT.mkdir(mode=0o700)
    (OUT / "source.json").write_text(json.dumps(MANIFEST, sort_keys=True) + "\n")
    (OUT / "results.json").write_text("{}\n")
    select(MANIFEST["cases"]["cron-stages"]["revision"])
    print("SOURCE_BOUND: exact revisions, changed paths and one shared dependency input tree")


def qualifies(report, titles):
    files = report.get("testResults", [])
    if report.get("success") is not True or len(files) != 1 or files[0].get("message"):
        return False
    if any(report.get(key) != value for key, value in {
        "numTotalTests": 4, "numPassedTests": 1,
        "numFailedTests": 0, "numPendingTests": 3,
    }.items()):
        return False
    tests = files[0].get("assertionResults", [])
    selected = [test for test in tests if test.get("status") != "pending"]
    return (
        len(tests) == 4 and len(selected) == 1
        and selected[0].get("title") == titles[0]
        and selected[0].get("status") == "passed"
        and not selected[0].get("failureMessages")
    )


STAGES = {
    "test.aborted", "runSessionEvent", "native.send", "native.reply",
    "real.reply.at.stop", "cancellation.held", "native.commit.confirmed",
    "waiting.write", "forward.cancel", "stop.drained", "pending.row",
    "restart.before", "restart.after", "executing.observed", "launch.settled",
}


def stage_rows(text):
    rows = []
    for line in text.splitlines():
        if "[cron-committed-reply]" not in line:
            continue
        match = re.search(r"\[cron-committed-reply\] ([a-zA-Z.]+) (\{.*\})$", line)
        if not match or match[1] not in STAGES or len(line) > 4096 or len(rows) >= 200:
            raise ValueError("unqualified diagnostic row")
        data = json.loads(match[2])
        if not isinstance(data, dict):
            raise ValueError("unqualified diagnostic data")
        rows.append({"stage": match[1], "data": data})
    return rows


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
    try:
        record["stages"] = stage_rows(text)
        record["stageCaptureQualified"] = bool(record["stages"])
        for row in record["stages"]:
            print(json.dumps(row))
    except (ValueError, TypeError):
        record["stageCaptureQualified"] = False
    passed = result.returncode == 0 and record["qualifiedCases"] and record["stageCaptureQualified"]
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
