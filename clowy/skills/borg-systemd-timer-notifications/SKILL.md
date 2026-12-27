---
name: borg-systemd-timer-notifications
description: When configuring Borg backup cadence or completion alerts on Linux, manage systemd safely with least-privilege helpers and verify schedules and delivery.
---

# Borg systemd timer and notifications

1. Inspect the current timer, service, drop-ins, script ownership, last run, and next trigger with systemctl cat, systemctl show, and systemctl status; preserve existing backup arguments, repository, retention, and encryption because timer work must not alter backup policy.
2. Confirm the notification destination by using the channel conversation inventory and sending a harmless test message through the channel tool; do not infer a chat ID from old logs because stale IDs may fail or target someone else.
3. For root-owned units, do not edit as an unprivileged user or grant a general root shell; use an existing least-privilege helper only for its documented actions, and if the requested action is not allowed, stop before invoking a different helper action or requesting credentials and give the exact administrator command needed.
4. Prefer systemd drop-ins over replacing unit files; clear an inherited OnCalendar before adding a new cadence, and retain existing Persistent and jitter settings unless the user approves changing them.
5. Before stopping or restarting a backup, inspect every source tree with `findmnt -R <source>` and exclude mounted pseudo-filesystems such as proc, sysfs, devtmpfs, and devpts when Borg is traversing them, because they are live, non-backup data and may generate persistent read errors. Check one-shot state with `systemctl show <service> -p ActiveState -p MainPID`; treat `activating` as running, and after `systemctl stop <service>` verify `ActiveState=inactive` or `failed` and `MainPID=0` before reporting it stopped. Treat `Persistent=true` as catch-up behavior: a timer restart may immediately start a missed backup, so inspect timer and service state before changing it.
6. Add OnSuccess and OnFailure to the backup service only after verifying the notifier runs as an unprivileged account with the required environment and executable paths; systemd's service PATH may omit user-installed Node binaries.
7. After installation, run systemctl daemon-reload, activate the timer through the approved helper, then verify systemctl show <timer> -p OnCalendar -p Persistent -p RandomizedDelayUSec -p NextElapseUSecRealtime and inspect service hook properties. Do not run a backup solely as a test unless requested.
8. Verify a real completion hook from its service result and Telegram delivery evidence; a successful backup does not prove notification success. Document unresolved hook failures and the next safe verification point without claiming end-to-end success.
9. Record the concise decision, commands, verification, and remaining work in Obsidian and durable memory; exclude credentials and private key material.
