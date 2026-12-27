---
name: borg-repository-maintenance
description: When a Borg repository is full or needs retention cleanup, inspect archives, preview pruning, compact released segments, and verify structure.
---

# Borg repository maintenance

1. Read the existing backup script and unit to identify the exact repository, Borg version, and active retention; never guess the target or introduce a retention policy, because pruning removes restore points.
2. Before maintenance, inspect `systemctl show <service> -p ActiveState -p MainPID`, `systemctl show <timer> -p ActiveState -p NextElapseUSecRealtime`, `systemctl list-timers`, and Borg processes; treat `activating` as active. If an active timer could fire before the maintenance finishes, stop (do not disable) it and record that it was active, because a timer-triggered Borg run will collide on the repository lock. Run no competing Borg command, then restart the timer only if it was active before maintenance.
3. Use the repository's actual mounted filesystem UUID (filter findmnt -rn -t <fstype> -o UUID -T <repo> and require exactly one result) and check df -h before opening it, because autofs can add a blank/non-filesystem row.
4. With authorized repository access, run borg list <repo> and borg prune --dry-run --list --glob-archives '<pattern>' --keep-daily <N> <repo>; inspect the exact keep/prune list and retain checkpoint archives. Ask for retention approval if the user has not approved the specific policy and preview.
5. After approval, apply the same prune selectors, then run borg compact --progress <repo>; pruning drops archive references, while compact reclaims unreferenced segment storage, so do not promise disk space until compact completes.
6. Run `borg check --repository-only <repo>` after compact without repair flags, and wait for the actual process exit before claiming the check passed. For a slow USB-backed prune/compact/check, record its PID and start time, then compare `cat /sys/block/<device>/stat` over sensible intervals; if the process is in `D` state but disk read/write counters advance and the kernel log has no device/filesystem errors, leave it running and do not start competing Borg commands. If counters stop or kernel errors appear, report the concrete blocker; avoid tight polling.
7. Verify final archive inventory and df -h <repo>, report archives removed, archives retained, free space, and the check's exit/result; keep unresolved checks explicitly open.
8. Use only an authorized root terminal/helper for privileged repository access; never expose passwords in chat. Record the concise policy, verified effects, and open checks in Obsidian without secrets.
