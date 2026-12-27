---
name: borg-stale-lock-recovery
description: When Borg reports a repository lock timeout, verify client activity, clear only a confirmed stale lock, and monitor one retry to completion.
---

# Borg stale-lock recovery

1. Identify the exact repository and every host, service, timer, container, and process that can access it; inspect their active state before touching a lock, because a live Borg operation must not be interrupted.
2. Inspect the repository lock metadata and correlate its age with known job history; treat a lock as stale only when no authorized client is active and the evidence supports an abandoned operation.
3. If any client may still be active or lock ownership is uncertain, stop and report the uncertainty; do not remove the lock or launch another Borg command.
4. With authorization, run `borg break-lock <repository>` using the repository's configured Borg identity, then verify the lock is absent with the repository's native listing method before retrying.
5. Start exactly one manual backup through its normal job interface, then monitor its process and application logs until a terminal result; verify archive creation, exit status, and lock cleanup before reporting success.
6. Keep the scheduled plan unchanged, avoid further retries or lock removal after a retry failure, and record verified outcomes plus unresolved checks without credentials.
