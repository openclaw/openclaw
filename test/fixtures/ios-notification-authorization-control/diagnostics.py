#!/usr/bin/env python3
"""Read-only identity and classified log evidence for one owned simulator."""

import argparse
import datetime
import json
import os
import pathlib
import plistlib
import re
import subprocess
import tempfile
import time

BUNDLE = "dev.openclaw.notification-authorization-control"
EXECUTABLE = "NotificationAuthorizationControl"
REQUEST = "openclaw-notification-control"
TERMS = frozenset(
    "add application authorization authorized bundle client connection database denied "
    "disabled enabled entitled entitlement error failed identifier invalid missing not "
    "notification permission persistent policy proxy registered registration repository "
    "request restricted sandbox save saving settings signature source trust unable "
    "unauthorized unsupported".split()
)
ENTITLEMENTS = (
    "application-identifier", "com.apple.application-identifier",
    "com.apple.developer.team-identifier", "get-task-allow", "aps-environment",
    "com.apple.security.app-sandbox",
)
REASONS = (
    "source is not authorized", "missing entitlement", "not entitled",
    "not registered", "invalid audit token", "source not found", "could not save",
)
SUBSYSTEMS = frozenset((
    "com.apple.usernotifications", "com.apple.usernotificationsd",
    "com.apple.usernotificationsserver", "com.apple.springboard",
    "com.apple.notificationcenter",
))


def atomic_write(path, value):
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", dir=path.parent,
            prefix=".notification-identity-", delete=False
        ) as stream:
            temporary = pathlib.Path(stream.name)
            json.dump(value, stream, indent=2)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def command(args, deadline, limit=2_097_152, max_seconds=5, input_data=None):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        return None, {"status": "budget-exhausted"}
    try:
        result = subprocess.run(
            args, capture_output=True, timeout=min(max_seconds, remaining),
            input=input_data, check=False
        )
    except subprocess.TimeoutExpired:
        return None, {"status": "timeout"}
    except OSError:
        return None, {"status": "unavailable"}
    if len(result.stdout) + len(result.stderr) > limit:
        return None, {"status": "oversized", "exitCode": result.returncode}
    return result, {"status": "ok" if result.returncode == 0 else "command-failed",
                    "exitCode": result.returncode}


def registration_value(data, deadline):
    try:
        return plistlib.loads(data), "plist"
    except (ValueError, plistlib.InvalidFileException):
        pass
    try:
        return json.loads(data), "json"
    except (ValueError, UnicodeError):
        pass
    converted, _ = command(
        ["plutil", "-convert", "xml1", "-o", "-", "--", "-"],
        deadline, input_data=data
    )
    if converted is not None and converted.returncode == 0:
        try:
            return plistlib.loads(converted.stdout), "plutil-xml"
        except (ValueError, plistlib.InvalidFileException):
            pass
    return None, "unrecognized"


def plist_identity(value):
    if not isinstance(value, dict):
        return {"status": "invalid"}
    executable = value.get("CFBundleExecutable")
    bundle = value.get("CFBundleIdentifier")
    package_type = value.get("CFBundlePackageType")
    result = {
        "status": "captured",
        "bundleMatches": bundle == BUNDLE if isinstance(bundle, str) else None,
        "executableMatches": pathlib.PurePath(executable).name == EXECUTABLE
        if isinstance(executable, str) else None,
        "packageTypeMatches": package_type == "APPL" if isinstance(package_type, str) else None,
    }
    sdk = value.get("DTSDKName")
    if isinstance(sdk, str) and re.fullmatch(r"iphonesimulator[0-9.]{1,16}", sdk):
        result["sdk"] = sdk
    return result


def entitlement_summary(value):
    if not isinstance(value, dict):
        return {"status": "invalid"}
    result = {"status": "captured"}
    for key in ("application-identifier", "com.apple.application-identifier"):
        item = value.get(key)
        result[key] = {
            "present": key in value,
            "string": isinstance(item, str),
            "bundleSuffixMatches": (item == BUNDLE or item.endswith("." + BUNDLE))
            if isinstance(item, str) else None,
        }
    team = value.get("com.apple.developer.team-identifier")
    result["teamIdentifier"] = {
        "present": "com.apple.developer.team-identifier" in value,
        "string": isinstance(team, str),
    }
    for key in ("get-task-allow", "com.apple.security.get-task-allow",
                "com.apple.security.app-sandbox",
                "com.apple.developer.usernotifications.communication"):
        item = value.get(key)
        result[key] = item if type(item) is bool else None
    push = value.get("aps-environment")
    result["apsEnvironment"] = push if push in ("development", "production") else (
        "absent" if push is None else "other"
    )
    groups = value.get("com.apple.security.application-groups")
    result["applicationGroupCount"] = min(len(groups), 64) if isinstance(groups, list) else None
    return result


def app_identity(app, deadline):
    result = {}
    try:
        source = app / "Info.plist"
        if source.stat().st_size > 262_144:
            raise ValueError("oversized")
        result["info"] = plist_identity(plistlib.loads(source.read_bytes()))
    except (OSError, ValueError, plistlib.InvalidFileException):
        result["info"] = {"status": "unavailable"}
    verified, status = command(["codesign", "--verify", "--strict", str(app)], deadline)
    result["verification"] = status
    if verified is not None:
        result["verification"]["valid"] = verified.returncode == 0
    signed, status = command(["codesign", "-d", "--verbose=2", str(app)], deadline)
    result["signature"] = status
    if signed is not None and signed.returncode == 0:
        text = signed.stderr.decode("utf-8", errors="replace")
        identifier = re.search(r"(?m)^Identifier=(.*)$", text)
        team = re.search(r"(?m)^TeamIdentifier=(.*)$", text)
        result["signature"].update(
            identifierMatches=identifier[1] == BUNDLE if identifier else None,
            adHoc=True if "Signature=adhoc" in text else (
                False if re.search(r"(?m)^Authority=", text) else None
            ),
            teamPresent=team[1] not in ("", "not set") if team else None,
        )
    signed, status = command(["codesign", "-d", "--entitlements", ":-", str(app)], deadline)
    result["entitlements"] = status
    if signed is not None and signed.returncode == 0:
        try:
            value = plistlib.loads(signed.stdout) if signed.stdout.strip() else {}
            result["entitlements"] = entitlement_summary(value)
        except (ValueError, plistlib.InvalidFileException):
            result["entitlements"] = {"status": "unrecognized"}
    return result


def scheduling_window(started_ms, ended_ms):
    if type(started_ms) is not int or type(ended_ms) is not int:
        return None
    if not 0 <= started_ms <= ended_ms <= 4_102_444_800_000 or ended_ms - started_ms > 60_000:
        return None
    return ["--start", f"@{max(0, started_ms // 1000 - 2)}",
            "--end", f"@{(ended_ms + 999) // 1000 + 2}", "--timezone", "UTC"]


def classified_logs(value, started_ms, ended_ms, *, window_only=False):
    if not isinstance(value, list) or scheduling_window(started_ms, ended_ms) is None:
        result = {"status": "unavailable"}
        if window_only:
            result["correlation"] = "window-only"
        return result
    unique = {}
    matched = 0
    for event in value:
        if not isinstance(event, dict):
            continue
        message = event.get("eventMessage")
        if not isinstance(message, str):
            continue
        marker_matches = any(
            re.search(r"(?<![A-Za-z0-9_.-])" + re.escape(marker) + r"(?![A-Za-z0-9_.-])", message)
            for marker in (BUNDLE, REQUEST)
        )
        process = pathlib.PurePath(str(event.get("processImagePath", ""))).name
        if window_only:
            if marker_matches or process != "usernotificationsd":
                continue
        elif not marker_matches:
            continue
        stamp = event.get("timestamp")
        try:
            stamp = datetime.datetime.fromisoformat(stamp)
            if stamp.tzinfo is None:
                continue
            stamp_ms = int(stamp.timestamp() * 1000)
        except (TypeError, ValueError, OverflowError):
            continue
        if not started_ms - 2000 <= stamp_ms <= ended_ms + 2000:
            continue
        subsystem = event.get("subsystem")
        row = {
            "process": process if process in ("usernotificationsd", "SpringBoard") else "other",
            "subsystem": subsystem.lower() if isinstance(subsystem, str)
            and subsystem.lower() in SUBSYSTEMS else "other",
            "matchedTerms": sorted(set(re.findall(r"[a-z]+", message.lower())) & TERMS),
            "entitlementMentions": [key for key in ENTITLEMENTS if key in message],
            "reasonMentions": [reason for reason in REASONS if reason in message.lower()],
            "numericErrors": [int(code) for code in re.findall(
                r"\b(?:code|error|reason)\s*[=:]\s*(-?\d{1,6})\b", message, re.I
            )][:8],
        }
        if window_only:
            if not (row["reasonMentions"] or row["entitlementMentions"] or row["numericErrors"]):
                continue
            del row["matchedTerms"]
            row["correlation"] = "window-only"
        matched += 1
        unique.setdefault(json.dumps(row, sort_keys=True), row)
    rows = sorted(unique.values(), key=lambda row: (
        bool(row["reasonMentions"]), bool(row["numericErrors"]),
        bool(row["entitlementMentions"]),
        bool(set(row.get("matchedTerms", [])) & {"error", "failed", "denied", "invalid", "unauthorized"})
    ), reverse=True)
    limit = 16 if window_only else 32
    result = {"status": "captured" if matched else "no-visible-matching-events",
              "matched": matched, "uniqueClassifications": len(rows),
              "repeatedEvents": matched - len(rows), "truncated": len(rows) > limit,
              "events": rows[:limit]}
    if window_only:
        result["correlation"] = "window-only"
    return result


def collect(proof_path, built_app, sim):
    deadline = time.monotonic() + 45
    proof = json.loads(proof_path.read_text())
    diagnostic = {"built": app_identity(built_app, deadline)}
    image_version = os.environ.get("ImageVersion", "")
    image_os = os.environ.get("ImageOS", "")
    diagnostic["hostImage"] = {
        "version": image_version if re.fullmatch(r"[0-9]{8}\.[0-9.]{1,24}", image_version) else None,
        "os": image_os if re.fullmatch(r"(?:macos[0-9]{2}|xcode-[0-9]{2})(?:-arm64)?", image_os) else None,
    }
    installed, status = command(["xcrun", "simctl", "get_app_container", sim, BUNDLE, "app"], deadline)
    diagnostic["installedLookup"] = status
    if installed is not None and installed.returncode == 0:
        candidate = pathlib.Path(installed.stdout.decode("utf-8", errors="strict").strip())
        if candidate.is_absolute() and sim in candidate.resolve().parts and candidate.suffix == ".app":
            diagnostic["installed"] = app_identity(candidate, deadline)
        else:
            diagnostic["installed"] = {"status": "outside-owned-simulator"}
    registered, status = command(["xcrun", "simctl", "listapps", sim], deadline)
    diagnostic["registration"] = status
    if registered is not None and registered.returncode == 0:
        try:
            apps, encoding = registration_value(registered.stdout, deadline)
            entry = apps.get(BUNDLE) if isinstance(apps, dict) else None
            diagnostic["registration"] = (
                plist_identity(entry) if encoding != "unrecognized"
                else {"status": "unrecognized"}
            )
            diagnostic["registration"]["format"] = encoding
        except (ValueError, plistlib.InvalidFileException):
            diagnostic["registration"] = {"status": "unrecognized"}
    predicate = (
        '(process == "usernotificationsd") OR ((process == "SpringBoard") AND '
        f'(eventMessage CONTAINS "{BUNDLE}" OR eventMessage CONTAINS "{REQUEST}"))'
    )
    app = proof.get("app") or {}
    started_ms, ended_ms = app.get("schedulingStartEpochMs"), app.get("schedulingEndEpochMs")
    window = scheduling_window(started_ms, ended_ms)
    diagnostic["serviceLog"] = {"status": "unavailable", "reason": "no-scheduling-window"}
    if window is not None:
        logs, status = command(
            ["xcrun", "simctl", "spawn", sim, "log", "show", "--style", "json",
             *window, "--info", "--debug", "--predicate", predicate],
            deadline, max_seconds=15
        )
        diagnostic["serviceLog"] = status
        if logs is not None and logs.returncode == 0:
            try:
                events = json.loads(logs.stdout)
                diagnostic["serviceLog"] = classified_logs(events, started_ms, ended_ms)
                diagnostic["serviceLogWindowOnly"] = classified_logs(
                    events, started_ms, ended_ms, window_only=True
                )
            except (ValueError, TypeError):
                diagnostic["serviceLog"] = {"status": "unrecognized"}
    proof["identityDiagnostic"] = diagnostic
    atomic_write(proof_path, proof)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--proof", type=pathlib.Path, required=True)
    parser.add_argument("--app", type=pathlib.Path, required=True)
    parser.add_argument("--sim", required=True)
    args = parser.parse_args()
    try:
        collect(args.proof, args.app, args.sim)
    except Exception:
        # Optional evidence must neither expose raw diagnostics nor change the test verdict.
        try:
            proof = json.loads(args.proof.read_text())
            proof["identityDiagnostic"] = {"status": "unavailable"}
            atomic_write(args.proof, proof)
        except Exception:
            pass
        print("Identity diagnostic unavailable")
