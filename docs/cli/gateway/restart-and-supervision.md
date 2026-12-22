---
doc-schema-version: 1
summary: "Restart the Gateway, run it under an external supervisor, and trace slow startups"
read_when:
  - Restarting the Gateway safely, forcibly, or with a bounded wait
  - Integrating an external Gateway process supervisor
  - Profiling Gateway startup and restart timings
title: "Restart and supervision"
sidebarTitle: "Restart and supervision"
---

Restart the Gateway, or let another process manager control it. Part of the
[`openclaw gateway`](/cli/gateway) reference.

## Restart the Gateway

```bash
openclaw gateway restart          # restart now, through the service manager
openclaw gateway restart --safe   # let active work finish first
```

A plain restart interrupts replies in progress. Sessions that were running resume
after the restart. See [Restart recovery](/gateway/restart-recovery).

| Flag                    | Description                                                                                                                                                                        |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--safe`                | Ask the running Gateway to restart itself when active work is done. After 5 minutes it restarts anyway. The command returns once the restart is requested.                         |
| `--skip-deferral`       | With `--safe`, do not wait for active work.                                                                                                                                        |
| `--force`               | Restart immediately. Cannot be combined with `--safe` or `--wait`.                                                                                                                 |
| `--wait <duration>`     | Accepted for older scripts (`ms`, `s`, `m`, `h`, `d`). It does not keep active replies running; use `--safe`. Cannot be combined with `--safe` or `--force`.                       |
| `--preserve-definition` | Restart without updating the service files. Cannot be combined with `--safe` or an external supervisor. See [Manage the Gateway service](/cli/gateway/service#lifecycle-behavior). |
| `--json`                | Print JSON.                                                                                                                                                                        |

| Exit code | Meaning                                                                                              |
| --------- | ---------------------------------------------------------------------------------------------------- |
| `0`       | The new Gateway is ready.                                                                            |
| `1`       | The restart failed, or the new Gateway stopped or failed its health check.                           |
| `2`       | `still-starting`: the new Gateway runs but is not ready yet. Check `openclaw gateway status --deep`. |

The command waits up to five minutes for startup. On Windows it allows up to 90
minutes for large databases on slow disks.

With `--safe`, exit code `0` means only that the restart was requested. Check the result
with `openclaw gateway status`. A `--safe` restart can also keep the old environment
variables of the process. After you change those, use a plain restart.

### Restart problems

- **The restart leaves the process alone.** OpenClaw could not confirm that the
  process is your Gateway. Run `openclaw gateway status --deep`. If the Gateway is
  reachable, use `openclaw gateway restart --safe`. Otherwise fix the reported
  startup problem and run `openclaw gateway start`. Reinstalling does not help.
- **The Gateway stops repeatedly.** The log names the cause, for example
  `stop (SIGTERM)`. Another supervisor may be stopping it; look for a second service
  in `openclaw gateway status --deep`, which also shows the last shutdown reason.
- **Exit code `78` after a downgrade.** The database is newer than this version
  supports. Install a version at least as new as the one named in the error, or
  stop the service and restore your pre-upgrade backup.
- **The state database cannot be read.** Stop all OpenClaw processes and restore
  the named file from a verified backup.
- **A Windows restart does not come back.** Check `logs/gateway-restart.log` in the
  state directory. If it says `restart failed`, run the command it prints from a
  terminal outside the Gateway.

An agent can restart the Gateway from its own shell. On Windows this uses the safe
restart automatically. On macOS, `stop`, `install`, and `uninstall` refuse to run
inside the Gateway; use another terminal.

<Warning>
If you send signals from your own scripts, use `SIGUSR2` to restart. `SIGUSR1` starts the Node inspector and does not restart the Gateway.
</Warning>

### Install identity

Each OS account and profile has one Gateway service. Only the installation in the
standard directory, `~/.openclaw` or `~/.openclaw-<profile>`, can manage it. If
`OPENCLAW_HOME`, `OPENCLAW_STATE_DIR`, or `OPENCLAW_CONFIG_PATH` points elsewhere,
service commands skip that service. This keeps a copied state directory from taking
over your real service.

Service names:

- On macOS and Windows, use a lowercase profile name. On macOS, `gateway` and `node`
  are not available.
- For a named profile, do not set `OPENCLAW_LAUNCHD_LABEL`,
  `OPENCLAW_SYSTEMD_UNIT`, or `OPENCLAW_WINDOWS_TASK_NAME`. Custom names work only for
  the default profile and for services you manage yourself.
- If several custom systemd units match, set `OPENCLAW_SYSTEMD_UNIT` to the one you
  mean.

If the same Gateway has both a user and a system unit, Doctor offers to remove the
user unit. It asks first and leaves the unit when it cannot confirm the match.

On Linux, `openclaw gateway install --force` refuses with `SERVICE_DEFINITION_SEALED`
or `SERVICE_DEFINITION_UNKNOWN` when it cannot safely write the service files. For
`[unsafe-permissions]`, check who can write to the service directories:

```bash
ls -ld ~/.config ~/.config/systemd ~/.config/systemd/user
```

If the directory is yours and is not shared on purpose, run `chmod go-w <path>` and
retry. Missing directories are normal on a new install. Do not use a recursive
chmod, `sudo`, or `--force` to get past the check. Files owned by someone else must
be fixed by their owner.

### External supervisors

Set `OPENCLAW_SUPERVISOR_MODE=external` only when another process manager starts
and stops the Gateway. In this mode:

- `openclaw gateway restart` still works and restarts the running Gateway.
- Service install, start, stop, and uninstall are refused. Use your supervisor.
- `openclaw update` is refused. The supervisor must stop the Gateway, replace
  OpenClaw, and start it again.

Deployment plugins can replace the displayed supervisor instructions with
[manifest-backed supervisor guidance](/plugins/manifest/supervisor-guidance).
This changes copy only; without exactly one valid provider for the action, OpenClaw
keeps its built-in instructions.

`OPENCLAW_SERVICE_REPAIR_POLICY=external` is separate: it only tells Doctor not to
repair the service. Set both if you need both.

#### Protect the shared state

A supervisor can claim the shared state so that a process without
`OPENCLAW_SUPERVISOR_MODE=external` cannot write to it by accident:

```bash
OPENCLAW_SUPERVISOR_MODE=external \
  openclaw database ownership claim --manager gateway-supervisor --json
```

Before you claim, stop the Gateway, embedded agents, and every OpenClaw process
older than 2026.8.1. Older versions ignore the claim. Every process that writes
afterwards needs `OPENCLAW_SUPERVISOR_MODE=external`. Read-only access still works.

A claim is permanent: there is no unclaim command, and another manager is refused.
It is not a security boundary.

Before an upgrade or rollback, copy the state database with no SQLite sidecar files
and check it with the target version:

```bash
openclaw database preflight <copied-state.sqlite> --json
```

See [Database schemas](/reference/database-schemas).

#### Restart handoffs

When the Gateway needs a fresh process, it records a handoff and exits. The
supervisor reads the handoff to decide whether to start a new one:

```bash
openclaw gateway restart-handoff capabilities --json
openclaw gateway restart-handoff consume --expected-pid <pid> --json
```

Protocol version `1` supports `consume`. A handoff can be consumed once. A wrong PID
leaves it in place. A missing, expired, or invalid handoff does not authorize a
restart.

| Exit code | Meaning                                                                  |
| --------- | ------------------------------------------------------------------------ |
| `0`       | Valid request. Read the JSON; it can also say that no restart is needed. |
| `1`       | `reason: "store-unavailable"`: the state could not be read.              |
| `2`       | `reason: "invalid-expected-pid"`: invalid argument.                      |

In your supervisor:

- Run `capabilities` on the installation you will use instead of checking the
  version number. Allow enough time for a slow first start of the CLI.
- If a handoff is refused, exit with a nonzero status so that your process manager
  can recover.
- Report success only after `/startupz` returns `status: "started"`. Use `/readyz`
  for channel health. `/healthz` only shows that the process responds.

### Gateway profiling

To find out why startup or shutdown is slow, set one of these and read the log:

| Variable                                                                        | Effect                                                                                                                   |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `OPENCLAW_GATEWAY_STARTUP_TRACE=1`                                              | Log the time of each startup step. Steps can overlap, so do not add them up.                                             |
| `OPENCLAW_GATEWAY_RESTART_TRACE=1`                                              | Log `restart trace:` lines for shutdown and restart. A step that logs `.begin` but no duration is the one that is stuck. |
| `OPENCLAW_DIAGNOSTICS=timeline` and `OPENCLAW_DIAGNOSTICS_TIMELINE_PATH=<path>` | Write a JSONL startup timeline. The config equivalent of the first is `diagnostics.flags: ["timeline"]`.                 |
| `OPENCLAW_DIAGNOSTICS_EVENT_LOOP=1`                                             | Add event-loop samples to the timeline.                                                                                  |

To keep startup tracing on for a service, add the variable to `~/.openclaw/.env`
(`%USERPROFILE%\.openclaw\.env` on Windows) or to `env.vars` in the config. See
[Environment variables](/help/environment).

From a source checkout, run `pnpm build` and then benchmark startup or restart. The
restart benchmark does not support Windows.

```bash
pnpm test:startup:gateway -- --runs 5 --warmup 1
pnpm test:restart:gateway -- --case skipChannels --runs 1 --restarts 5
```

A restart closes interactive setup prompts. Reopen setup afterwards and check the
saved settings.

## Related

- [`openclaw gateway`](/cli/gateway)
- [Manage the Gateway service](/cli/gateway/service)
- [Restart recovery](/gateway/restart-recovery)
- [Gateway lock](/gateway/gateway-lock)
