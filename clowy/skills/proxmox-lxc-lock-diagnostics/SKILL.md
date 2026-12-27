---
name: proxmox-lxc-lock-diagnostics
description: When Proxmox LXC containers appear locked, check host/API reachability and inspect tasks and locks read-only before recommending recovery.
---

# Proxmox LXC Lock Diagnostics

1. Identify the target Proxmox node and container IDs from the user's context or authenticated inventory; do not infer an address or IDs from unrelated records.
2. Check host reachability and the management/API port, then query the authenticated Proxmox API for node status, container status, and active tasks; distinguish an offline service from an API/authentication failure.
3. If API access is unavailable, or the API confirms a lock but cannot identify a current task or holder, use authorized SSH access when available; prefer the existing host-key-pinned SSH alias over a direct-IP default key. Run read-only `pct status <CTID>`, `pct config <CTID>`, task-log inspection, and `fuser`/`lslocks` checks to distinguish a persistent config lock from a live process holder; never remove lock files or alter container state during diagnosis.
4. Report only observed evidence, separate confirmed lock state from a suspected cause, and ask for working authorized access when the host cannot be inspected; request approval before any unlock or state-changing recovery.
