---
summary: "Why a second Gateway refuses to start, and how to recover a stale lock"
read_when:
  - The Gateway or Doctor reports that another process owns the state
  - Recovering a lock after a crash or a container replacement
title: "Gateway lock"
---

Only one Gateway can use a state directory at a time. A second one waits, then fails with an error. To run several Gateways on one host, give each its own state directory, config, and port. See [Multiple Gateways](/gateway/multiple-gateways).

The lock clears by itself after a normal stop. After a crash, the next start takes it over once it can confirm that the old process is gone.

<a id="why" />
<a id="three-layers" />
<a id="socket-bind" />
<a id="operational-notes" />

## When startup fails

| Error                                                                                                | What to do                                                                                                                                                                                                                                                                       |
| ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `failed to acquire gateway state ownership; waited <ms>ms for Gateway state ownership at <lockPath>` | Another OpenClaw process uses this state. Stop it, or let Doctor or the update finish, then retry. Startup waits up to five minutes before it fails.                                                                                                                             |
| `Another gateway (pid <pid>) already owns this state directory`                                      | A Gateway already uses this state directory. To restart it, run `openclaw gateway restart` with the same profile, state directory, and config file. `openclaw gateway --force` does not replace it.                                                                              |
| `another gateway instance is already listening on ws://127.0.0.1:<port>`                             | The port is in use, by a Gateway or by another program. Free it, or [save a different port](/help/faq/gateway-ports-and-remote-mode#what-does-another-gateway-instance-is-already-listening-mean). `--port` applies to one run only. Startup retries for about 10 seconds first. |
| `failed to bind gateway socket on ws://127.0.0.1:<port>: <cause>`                                    | Fix the cause in the message.                                                                                                                                                                                                                                                    |
| `openat2 beneath root: Function not implemented (os error 38) \| ENOSYS`                             | See [Hardened systemd units](#hardened-systemd-units).                                                                                                                                                                                                                           |

<Warning>
Do not delete lock files. If the old process is still running, two Gateways can write to the same data.
</Warning>

Under a service supervisor, a new process first checks `/healthz` on the running one. If that Gateway is healthy, the new process leaves it alone. On systemd, it then exits with code `78`.

### State and config locks

| Platform        | Lock location                                                            |
| --------------- | ------------------------------------------------------------------------ |
| Linux and macOS | `$OPENCLAW_STATE_DIR/tmp/openclaw-<uid>/`                                |
| Windows         | `AppData/Local/OpenClaw/locks/openclaw-state-owners` in your user folder |

- `TMPDIR` does not change the location.
- Give each [Gateway](/gateway/multiple-gateways) its own state directory, config file and port. `OPENCLAW_ALLOW_MULTI_GATEWAY` no longer has any effect.
- Do not use symlinks for the database or lock directory inside the state directory. Cleanup refuses them. A symlink to the whole state directory is fine.

<a id="recover-a-crashed-foreign-owner" />

## Container restarts and replacements

- Restarting the same container takes over at once.
- A replacement container, or one with a custom hostname, waits until the old one has been silent for more than 90 seconds. If the old one is still alive after about 95 seconds, the replacement exits and its restart policy can retry.
- A graceful stop releases the lock at once.

<Warning>
Do not pause a Gateway container for more than 90 seconds while you start a replacement on the same state directory. If it resumes later, both run at the same time for a while.
</Warning>

If the container stopped while Doctor was working, a `.gateway-restoration` reservation can still block the replacement. Check that the old container is stopped, then [recover the lock](#recovering-an-older-legacy-record) and rerun Doctor.

### Supervisor-verified recovery

Your supervisor can prove that a container is stopped instead of waiting for the timeout. Set `OPENCLAW_GATEWAY_REQUIRE_NAMESPACE_PROOF=1` on every process that uses the shared state, including the Gateway and Doctor. A timeout or matching hostname is then never enough to take over from another container.

Capture the identity of the running container. After you verify that it stopped, run this before the new Gateway starts:

```sh
openclaw gateway recover-lock --terminated-namespace "$namespace_json" --json
```

The JSON object contains:

| Field                 | Value                                          |
| --------------------- | ---------------------------------------------- |
| `platform`            | `linux`                                        |
| `host`                | The hostname                                   |
| `identity`            | The kernel boot ID                             |
| `pidNsInode`          | The PID namespace inode, as a decimal string   |
| `pidNsInitStartTicks` | The start time of PID 1, in kernel clock ticks |

If the supervisor cannot verify the old container, recover the lock by hand.

## Recovering an older legacy record

Use this when OpenClaw cannot confirm that the old process stopped, for example with a lock from 2026.9.6 or earlier.

1. Check that no Gateway uses this state directory, on the host or in any container that shares it.
2. Inspect the lock with the same state directory and profile, as the account that runs the Gateway:

   ```sh
   openclaw gateway recover-lock --json
   ```

3. Confirm with the value it returns:

   ```sh
   openclaw gateway recover-lock --confirm <confirmation> --json
   ```

4. Rerun Doctor or start the Gateway.

On Linux, the command also checks an old lock file in the system temporary directory, so use the same `TMPDIR` as the Doctor run that failed. If it reports a file as skipped, remove that file by hand after its process has stopped.

## Hardened systemd units

`RestrictSUIDSGID=true` can block the `openat2` system call that the lock uses. OpenClaw 2026.9.5 and 2026.9.6 then fail at startup with `ENOSYS`. Upgrade OpenClaw and keep the setting.

If you cannot upgrade yet, remove the setting from the unit and its drop-ins, run `systemctl --user daemon-reload`, and restart the service. This weakens the service's protection, so put the setting back when you upgrade. See [Secure file operations](/gateway/security/secure-file-operations).

## Related

- [Multiple Gateways](/gateway/multiple-gateways) - running multiple instances with unique ports
- [Troubleshooting](/gateway/troubleshooting) - diagnosing `EADDRINUSE` and port conflicts
- [Restart recovery](/gateway/restart-recovery)
