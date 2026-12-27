---
name: android-miner-fleet-restart
description: When restarting several Android mining apps, reconcile the device registry with ADB and verify each restart with live telemetry and nonce progress.
---

# Android miner fleet restart

Use this procedure when the owner asks to restart all or several already-installed Android miner apps. Restart apps only; do not reboot devices, install APKs, alter miner settings, or clear app data unless separately authorized.

1. Read workspace/MINER-DEVICES.md and the relevant Obsidian device notes first, including each device’s recorded ADB host. Inventory `adb devices -l` on every host that owns a USB hub (for example, Clowy and Wanted via SSH or its paired-node tool); do not treat the current host’s list as fleet-wide, because a device may be plugged into another host. Form the union of serials across hosts, match them against the registry, then run `adb -s SERIAL shell getprop ro.product.model` on the host where each serial appears before any action. Report a device missing only after checking all recorded ADB hosts.

2. For Docker-hosted mining workers rather than Android devices, use the worker fleet’s live registry and authorized management API; do not reuse Android inventory assumptions. Before starting any stopped workers, inspect host memory through a trusted, authorized management path and compare it with the documented safety threshold; if current capacity cannot be verified or is below threshold, do not start workers. On the pool host, compare each affected source subnet against `ip route` and Docker network CIDRs, and use `ip route get SOURCE_IP` to confirm the selected return route. If a Docker bridge shadows the required route, prepare the narrow host-route correction, but apply it only through an authorized host-level execution path; if that path is gated, preserve the current routes and report the exact blocker rather than treating config enablement as execution authorization. Do not copy elevated authorization into an agent-created session or infer that it inherits the requester’s authenticated identity; run the harmless privilege check in the requester-authenticated execution session, and proceed only if that check succeeds. Verify TCP reachability from each subnet before starting stopped workers in small batches, then require two telemetry samples with increasing nonces and a fresh pool-side accepted-share report before claiming recovery.

3. For each reachable registered device, check the selected package is installed using adb -s SERIAL shell pm list packages; inspect its process using adb -s SERIAL shell 'ps -A 2>/dev/null | grep -E "com\\.btcminer\\.(sv2|android)" || ps | grep -E "com\\.btcminer\\.(sv2|android)"'. Use the registry’s current package/worker, not whichever legacy or sidecar package happens to be installed, because many devices contain both.

3. Restart only that selected existing package without touching its data:
   - Run adb -s SERIAL shell am force-stop PACKAGE.
   - Prefer its known fully-qualified launcher component with adb -s SERIAL shell am start -n PACKAGE/ACTIVITY. When the component is unknown, resolve it with adb -s SERIAL shell cmd package resolve-activity --brief -c android.intent.category.LAUNCHER -a android.intent.action.MAIN PACKAGE; on old Android releases without cmd, use the device-specific verified component or adb shell monkey -p PACKAGE 1 as a fallback. Treat Monkey crash/tombstone output as a restart failure until resolved, not proof the app started correctly.
   - Do not interact with OS update/permission/setup dialogs, switch app packages, or dismiss security prompts; note the blocker and leave the device unchanged beyond the requested app restart.

4. Prove each restart after launch. Confirm the package process is present, then query the device telemetry URL recorded in its device note (usually http://DEVICE_IP:8088/api/v1/telemetry). Take two readings at least 8–10 seconds apart; require is_mining=true, the expected worker and endpoint, and increasing nonces_scanned. A live foreground process, stale positive hashrate, or unchanged nonce count is not a successful mining restart. Check recent device logcat for new SV2 jobs when available.

5. If ADB is absent, do not infer that the app was restarted from LAN telemetry. You may read its published telemetry, but report that no restart was performed and what access is missing. Do not enable wireless ADB or reboot the handset as an equivalent shortcut.

6. Record a per-device outcome: restarted + mining verified, restarted but mining not verified, not reachable, or no miner installed. Update the relevant Obsidian device/operations note with the concise evidence and open blockers; never report the whole fleet as restarted when any registered device was skipped.
