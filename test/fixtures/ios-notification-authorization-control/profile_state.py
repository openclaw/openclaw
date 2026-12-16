import json
import os
import pathlib
import signal
import subprocess
import sys
import time

KEPT = "widgets,siri,icloud,store,pim,web,health,photos,apps,messaging,connectivity,telemetry,other"
SEARCH = {
    "com.apple.searchd", "com.apple.searchtoold", "com.apple.spotlightknowledged",
    "com.apple.spotlightknowledged.updater", "com.apple.corespotlightservice",
}
FAMILY = {
    "com.apple.familycircled", "com.apple.FamilyControlsAgent", "com.apple.familynotification",
    "com.apple.askpermissiond", "com.apple.asktod", "com.apple.ScreenTimeAgent",
    "com.apple.ScreenTimeSettingsAgent", "com.apple.UsageTrackingAgent",
}


def main():
    phase = sys.argv[1]
    if phase not in {"before-prepare", "after-prepare", "after-result"}:
        raise ValueError("unsupported phase")
    profile = "stock" if phase == "before-prepare" else os.environ["CONTROL_SIMSLIM_PROFILE"]
    if profile not in {"stock", "current", "keep-family", "keep-all"}:
        raise ValueError("unsupported profile")
    expected = SEARCH | FAMILY if profile == "current" else SEARCH if profile == "keep-family" else set()
    kept = KEPT + (",family" if profile == "keep-family" else ",family,search" if profile in {"stock", "keep-all"} else "")
    binary = os.environ["OPENCLAW_CI_SIMSLIM_BINARY"]
    sim = os.environ["CONTROL_SIM"]
    row = {"phase": phase, "profile": profile, "epochMs": round(time.time() * 1000), "valid": False}
    path = pathlib.Path(os.environ["CONTROL_PROOF"])
    proof = json.loads(path.read_text())
    proof.setdefault("profileStates", []).append(row)

    def save():
        path.write_text(json.dumps(proof, indent=2))

    def inspect(name, arguments):
        row["activeProbe"] = name
        timeout = 60 if name == "status" else 20
        row[name + "BudgetMs"] = timeout * 1000
        save()
        started = time.monotonic()
        try:
            process = subprocess.Popen(arguments, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        except OSError as error:
            row["failure"] = name + "-launch-failed"
            row["errno"] = error.errno
            raise
        try:
            stdout, stderr = process.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            row["failure"] = name + "-timeout"
            row[name + "DeadlineMs"] = round((time.monotonic() - started) * 1000)
            save()
            process.send_signal(signal.SIGINT)
            try:
                stdout, stderr = process.communicate(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                stdout, stderr = process.communicate(timeout=5)
                row[name + "ForcedTermination"] = True
            row.update({name + "Exit": process.returncode,
                        name + "ElapsedMs": round((time.monotonic() - started) * 1000),
                        name + "StdoutBytes": len(stdout), name + "StderrBytes": len(stderr)})
            save()
            raise TimeoutError("inspection deadline")
        row.update({name + "Exit": process.returncode,
                    name + "ElapsedMs": round((time.monotonic() - started) * 1000),
                    name + "StdoutBytes": len(stdout), name + "StderrBytes": len(stderr)})
        save()
        if len(stdout) > 262144:
            row["failure"] = name + "-oversized"
            raise ValueError("oversized state")
        return process.returncode, json.loads(stdout)

    try:
        status_exit, state = inspect("status", [binary, "status", sim, "--json", "--dropped"])
        if not isinstance(state, dict):
            raise ValueError("invalid state object")
        dropped = state.get("dropped", [])
        if not isinstance(dropped, list):
            raise ValueError("invalid dropped list")
        actual = set()
        for group in dropped:
            if (not isinstance(group, dict) or not isinstance(group.get("id"), str)
                    or not isinstance(group.get("labels"), list)):
                raise ValueError("invalid dropped group")
            if not all(isinstance(label, str) for label in group["labels"]):
                raise ValueError("invalid dropped label")
            actual.update(group["labels"])
        verify_exit, validation = inspect("verify", [binary, "verify", sim, "--json", "--except", kept])
        if not isinstance(validation, dict):
            raise ValueError("invalid verification object")
        for name in ["missing", "extra"]:
            labels = validation.get(name, [])
            if not isinstance(labels, list) or not all(isinstance(label, str) for label in labels):
                raise ValueError("invalid verification list")
        row["disabledKnownLabels"] = sorted(actual & (SEARCH | FAMILY))
        row["unknownDisabledCount"] = len(actual - SEARCH - FAMILY)
        for name in ["managedDisabled", "managedTotal"]:
            if type(state.get(name)) is int and 0 <= state[name] <= 10000:
                row[name] = state[name]
        for name in ["booted", "persistent"]:
            if type(state.get(name)) is bool:
                row[name] = state[name]
        row["valid"] = (
            status_exit == 0 and verify_exit == 0
            and validation.get("udid", "").upper() == sim.upper()
            and validation.get("ok") is True
            and validation.get("missing", []) == [] and validation.get("extra", []) == []
            and actual == expected and row.get("managedDisabled") == len(expected)
            and type(state.get("managedTotal")) is int
            and len(expected) <= state["managedTotal"] <= 10000
            and type(state.get("persistent")) is bool
            and row.get("booted") is True
        )
    except (OSError, TimeoutError, subprocess.TimeoutExpired, ValueError, TypeError, AttributeError):
        row.setdefault("failure", "state-unavailable-or-invalid")
    if phase == "after-prepare" and profile != "stock":
        output = pathlib.Path(os.environ["CONTROL_WORK"]) / "profile-on.out"
        if output.is_file() and output.stat().st_size <= 262144:
            text = output.read_text(errors="replace")
            for line, result in [
                ("Already slim. Nothing to change.", "unchanged"),
                ("Done. Simulator reconfigured slim and booted.", "booted"),
                ("Done. Simulator reconfigured and rebooted slim.", "rebooted"),
            ]:
                if line in text:
                    row["onOutcome"] = result
    if not row["valid"]:
        proof["status"] = "failed"
    save()
    return 0 if row["valid"] else 1


if __name__ == "__main__":
    sys.exit(main())
