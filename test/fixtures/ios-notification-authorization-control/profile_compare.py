import json
import hashlib
import os
import pathlib
import signal
import subprocess
import sys
import time

CASE_SECONDS = 420
CLEANUP_SECONDS = 45


def run_child(arguments, environment, cancelled):
    child = subprocess.Popen(arguments, env=environment, stdout=subprocess.DEVNULL,
                             stderr=subprocess.STDOUT, start_new_session=True)
    deadline = time.monotonic() + CASE_SECONDS
    cause = None
    while child.poll() is None:
        if cancelled[0] or time.monotonic() >= deadline:
            cause = "interrupted" if cancelled[0] else "deadline"
            try:
                os.killpg(child.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            try:
                child.wait(timeout=CLEANUP_SECONDS)
            except subprocess.TimeoutExpired:
                if child.poll() is None:
                    os.killpg(child.pid, signal.SIGKILL)
                child.wait(timeout=5)
                cause = "cleanup-deadline"
            break
        try:
            child.wait(timeout=0.25)
        except subprocess.TimeoutExpired:
            pass
    drained = False
    for _ in range(20):
        try:
            os.killpg(child.pid, 0)
        except ProcessLookupError:
            drained = True
            break
        time.sleep(0.05)
    return child.returncode, cause, drained


def main():
    order = os.environ.get("CONTROL_PROFILE_ORDER")
    profiles = ["stock", "current", "keep-family", "keep-all"]
    if order == "reverse":
        profiles.reverse()
    elif order != "forward":
        raise ValueError("unsupported profile order")
    root = pathlib.Path(os.environ["RUNNER_TEMP"])
    fixture = pathlib.Path(__file__).resolve().parent
    source = root / "notification-authorization-control.json"
    summary_path = root / f"notification-profile-comparison-{order}.json"
    summary = {
        "schema": 1,
        "kind": "simslim-notification-profile-control",
        "sourceSha": os.environ["GITHUB_SHA"],
        "order": order,
        "profiles": profiles,
        "complete": False,
        "qualifiesProductFidelity": False,
        "limitations": ["explicit-alert-authorization", "pending-request-only", "two-hosts"],
        "trials": [],
    }
    expected_hash = hashlib.sha256((fixture / "App.swift").read_bytes()).hexdigest()
    summary["appSourceSha256"] = expected_hash
    cancelled = [False]

    def cancel(_signal, _frame):
        cancelled[0] = True

    for name in [signal.SIGINT, signal.SIGTERM]:
        signal.signal(name, cancel)

    def save():
        summary_path.write_text(json.dumps(summary, indent=2) + "\n")

    save()
    for index, profile in enumerate(profiles):
        if cancelled[0] or hashlib.sha256((fixture / "App.swift").read_bytes()).hexdigest() != expected_hash:
            summary["failure"] = "interrupted-or-source-changed"
            save()
            return 1
        source.unlink(missing_ok=True)
        environment = {**os.environ, "CONTROL_SIMSLIM_PROFILE": profile}
        row = {"profile": profile, "index": index, "stage": "running"}
        summary["trials"].append(row)
        save()
        exit_code, cause, drained = run_child(
            ["/bin/bash", str(fixture / "run.sh")],
            environment,
            cancelled,
        )
        row.update(stage="collected", exitCode=exit_code,
                   interruption=cause, childGroupDrained=drained)
        if not source.is_file() or source.stat().st_size > 262144:
            row["failure"] = "missing-or-oversized-receipt"
            save()
            return 1
        proof = json.loads(source.read_text())
        if (
            proof.get("sourceSha") != summary["sourceSha"]
            or proof.get("simslimProfile") != profile
        ):
            row["failure"] = "receipt-identity"
            save()
            return 1
        destination = root / f"notification-profile-{order}-{index}-{profile}.json"
        destination.write_text(json.dumps(proof, indent=2) + "\n")
        row.update(
            status=proof.get("status"),
            cleanupConfirmed=proof.get("cleanupConfirmed"),
            interrupted=proof.get("interrupted"),
            appSourceSha256=proof.get("appSourceSha256"),
            profileStatesQualified=len(proof.get("profileStates", [])) == 3 and all(
                entry.get("valid") is True for entry in proof.get("profileStates", [])
            ),
        )
        app = proof.get("app")
        row["schedulingObserved"] = (
            isinstance(app, dict) and app.get("state") in {"passed", "schedule-failed", "schedule-missing"}
            and app.get("initialAuthorizationStatus") == 0 and app.get("authorizationStatus") == 2
            and app.get("schedulingCallbackReceived") is True
        )
        save()
        print(json.dumps(row), flush=True)
        if (cause is not None or not drained or proof.get("cleanupConfirmed") is not True
                or proof.get("interrupted") is not False):
            row["failure"] = "unsafe-to-start-next-trial"
            save()
            return 1
        if (proof.get("appSourceSha256") != expected_hash
                or not row["profileStatesQualified"] or not row["schedulingObserved"]):
            row["failure"] = "unqualified-profile-or-scheduling-observation"
            save()
            return 1
    hashes = {row.get("appSourceSha256") for row in summary["trials"]}
    summary["complete"] = len(hashes) == 1 and None not in hashes
    summary["allRequestsPassed"] = summary["complete"] and all(
        row.get("status") == "passed" and row["exitCode"] == 0 and row["profileStatesQualified"]
        for row in summary["trials"]
    )
    save()
    return 0 if summary["allRequestsPassed"] else 1


if __name__ == "__main__":
    sys.exit(main())
