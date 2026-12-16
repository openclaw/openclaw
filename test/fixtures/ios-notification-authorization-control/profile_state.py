import json
import os
import pathlib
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
    try:
        status = subprocess.run([binary, "status", sim, "--json", "--dropped"], capture_output=True, timeout=20)
        verify = subprocess.run([binary, "verify", sim, "--json", "--except", kept], capture_output=True, timeout=20)
        row.update(statusExit=status.returncode, verifyExit=verify.returncode)
        if max(len(status.stdout), len(verify.stdout)) > 262144:
            raise ValueError("oversized state")
        state, validation = json.loads(status.stdout), json.loads(verify.stdout)
        if not isinstance(state, dict) or not isinstance(validation, dict):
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
            status.returncode == 0 and verify.returncode == 0
            and validation.get("udid", "").upper() == sim.upper()
            and validation.get("ok") is True
            and validation.get("missing", []) == [] and validation.get("extra", []) == []
            and actual == expected and row.get("managedDisabled") == len(expected)
            and type(state.get("managedTotal")) is int
            and len(expected) <= state["managedTotal"] <= 10000
            and type(state.get("persistent")) is bool
            and row.get("booted") is True
        )
    except (OSError, subprocess.TimeoutExpired, ValueError, TypeError, AttributeError):
        row["failure"] = "state-unavailable-or-invalid"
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
    path = pathlib.Path(os.environ["CONTROL_PROOF"])
    proof = json.loads(path.read_text())
    proof.setdefault("profileStates", []).append(row)
    if not row["valid"]:
        proof["status"] = "failed"
    path.write_text(json.dumps(proof, indent=2))
    return 0 if row["valid"] else 1


if __name__ == "__main__":
    sys.exit(main())
