---
doc-schema-version: 1
summary: "`openclaw gateway restart`, install identity, external process supervisors, and Gateway profiling"
read_when:
  - Restarting the Gateway safely, forcibly, or with a bounded wait
  - Integrating an external Gateway process supervisor
  - Profiling Gateway startup and restart timings
title: "Restart and supervision"
sidebarTitle: "Restart and supervision"
---

Restart flags, which install owns the host service, external supervisors, and profiling. Part of the [`openclaw gateway`](/cli/gateway) reference.

## Restart the Gateway

```bash
openclaw gateway restart
openclaw gateway restart --safe
openclaw gateway restart --safe --skip-deferral
openclaw gateway restart --force
openclaw gateway restart --wait 30s
```

<Warning>
Manual restart signals now use `SIGUSR2`. `SIGUSR1` starts Node's inspector and no longer restarts the Gateway. Update scripts that send the old signal; prefer `openclaw gateway restart` for service-aware restarts.
</Warning>

If restart cannot verify a live serving owner, it leaves the process untouched.
Run `openclaw gateway status --deep`, fix the reported startup failure (for example,
a stopped Tailscale backend when Serve is configured), then run
`openclaw gateway start` to wait for readiness. A loaded service or a running PID
alone does not prove that the Gateway is serving. Reinstallation is not a remedy
for an unresolved startup dependency or unknown process ownership.

`--safe` asks the running Gateway to preflight active work and schedule one coalesced restart after that work drains. The wait is bounded to 5 minutes; when the budget expires the restart is forced. `--safe` cannot combine with `--force` or `--wait`.

`--skip-deferral` bypasses the safe-restart active-work deferral gate and requires `--safe`. Once shutdown commits, the Gateway records running root sessions and aborts work promptly rather than waiting for active replies to finish.

`--wait <duration>` remains accepted for restart intent compatibility, with bare
milliseconds or unit suffixes `ms`, `s`, `m`, `h`, and `d`. It cannot combine with
`--force` or `--safe`. A committed shutdown no longer waits out an agent-run drain
budget: it marks running root sessions for resume and aborts work promptly.
Native service deadlines still bound persistence and resource cleanup.

Queued heartbeat wakes settle as `gateway-draining` when shutdown closes admission,
including wakes waiting to retry. They cannot start another turn in the draining runtime.
Already-running wakes are aborted; in-flight final reply writes retain a short
bounded persistence grace.

If the worker inventory has already retired when shutdown starts, the Gateway
still drains its retained worker tunnels and workspace transfers. Inventory
retirement alone does not fail shutdown; other cleanup failures still do.

While the Gateway is running, a temporary state-database read-admission seal
pauses worker inventory access. After the same database is admitted again, the
next reconciliation reloads the inventory and resumes worker maintenance without
a Gateway restart. Closed stores stay closed during shutdown, and database
replacement or corruption still requires recovery through the database owner.

Bounded-grace leftovers from child cleanup, lifetime sidecars, or plugin runtime
retention are logged. The lifecycle returns with status `0` unless required
persistence failed, and Node exits naturally after owned handles close. A retained
runtime is never reused for an in-process restart. If leaked handles keep Node
alive past the shutdown deadline, the native watchdog kills the process. That
signal exit is accepted; the service manager starts a fresh Gateway.

Admission-close logs name the shutdown trigger, for example `stop (SIGTERM)` or
`restart (SIGUSR2: config reload: gateway.bind)`. Process failures retain their
cause, for example `stop (process exit: unhandled rejection)`, while host lifeline
closure is reported only when the hosting process closes its lifeline. A signal
alone does not identify its sender: Node does not expose the sender PID or command. Three occurrences of
the same signal within five minutes in one process, or three recorded plain
SIGTERM/SIGINT stops across process lifetimes, produce a hint to check
`openclaw gateway status --deep` for another supervisor. Under Kubernetes or
`OPENCLAW_SUPERVISOR_MODE=external`, that platform owns stops and replacements,
so repeated stops across process lifetimes are logged at info without the hint.

Restart-intent settlement has a one-second bound, including queued signals and
closed stores. If it stalls, SIGTERM proceeds with ordinary graceful shutdown:
record running sessions for resume, abort work, and run bounded cleanup. A locally
authorized SIGUSR2 can continue without the stored intent. An external SIGUSR2
that times out follows the normal `commands.restart` policy: it schedules a
restart if enabled and is ignored if disabled. A timed-out stored restart intent
may be lost.

A SIGTERM that arrives after an in-process restart released Gateway state stops
the Gateway and logs at info, since no restart intent can be read then. Deep local status shows
the last recorded shutdown reason and time for the selected state directory;
on Linux, it also reports competing user and system service units when inspecting
the native service. Failure outcomes keep their specific failure reason.

A SIGTERM or SIGINT that arrives during startup, before the Gateway has taken
state ownership and installed its own signal handling, stops it like any other CLI
command: the current startup step finishes or is cancelled and releases what it
holds, the Gateway does not take state ownership, and the process exits with status
`143` (`130` for SIGINT). No state lock is left behind, so a replacement in another
container can start normally. SIGKILL leaves locks; a replacement container
[waits for heartbeat expiry](/gateway/gateway-lock#container-restarts-and-replacements).

After a downgrade, the Gateway refuses databases whose schema is newer than the
running build supports. The startup error and `openclaw gateway status --deep`
report the found and supported schema versions, the writer build when recorded,
and the refusing build. Run a build at least as new as the writer that supports
those schemas, or stop the service and restore your pre-upgrade backup. Startup
retains exit status `78` and parks a managed LaunchAgent when possible. A refused
shared-state database cannot record a new lifecycle row; the error log explains
the refusal, and deep status reports it instead of an unavailable shutdown record.

With `openclaw gateway run --json`, startup maintenance refusals emit one JSON
failure before exit status `78`. Human diagnostics remain on stderr, and
maintenance messages use the CLI's sensitive-text redaction:

```json
{
  "ok": false,
  "error": {
    "type": "cli_error",
    "code": "gateway.maintenance_required",
    "kind": "older-schema",
    "message": "The original maintenance diagnostic.",
    "maintenance": {
      "version": 1,
      "direction": "older",
      "stores": [{ "kind": "agent", "foundVersion": 25, "supportedVersion": 44 }],
      "action": "repair"
    }
  }
}
```

Use `code` and `kind` to classify the refusal, not the diagnostic text.
The `kind` is `state-migrations`, `older-schema`, `newer-schema`, `agent-media`,
`audit-events-v2`, `legacy-workshop-review-index`, `legacy-cron-run-logs`,
`legacy-workspace`, or `legacy-session-store`. For `newer-schema`, use a
compatible build or restore a matching backup. For repairable maintenance,
stop OpenClaw through its service owner and run `openclaw doctor --fix` with
the same installation, account, profile, and state/config paths before starting
again. Only macOS attempts LaunchAgent parking.

`maintenance.version` is `1`. Its `stores` contain only store kinds and schema
versions, never paths or agent IDs. A typed `older-schema` refusal reports
`direction: "older"` and `action: "repair"`. A `newer-schema` refusal reports
`direction: "newer"` and `action: "upgrade"`, never repair. Other refusals report
`direction: "unknown"` and `action: "diagnostics"`. An empty `stores` list means
no structured schema facts are available, not that no databases need attention.
The redacted diagnostic `message` can still contain private paths. Interfaces
should display fixed copy derived from typed facts rather than that message.
These facts classify a refusal. They do not authorize a migration.

On Windows, an installation marked `desktop-app` by `openclaw-install-owner.json`
receives package-owned recovery guidance instead of standalone stop/Doctor/start
instructions. Use the installed package's recovery action
(`clawctl gateway-service repair`), or update it through Microsoft Store.
Newer schemas require a compatible package update, not repair.
An absent marker preserves ordinary installation guidance.

Package integrations can check `openclaw.doctorUpdatePhaseProtocol: 1` in the
installed payload's `package.json` before invoking:

```bash
openclaw doctor --repair --non-interactive --update-phase --database-migrations-only --plan --json
```

This build cannot enumerate a complete database-only repair mutation surface.
It emits one `openclaw.doctor.update-phase.v1` receipt with `result: "blocked"`
and `reason: "mutation-surface-unsupported"`, then exits with status `78`.
It does not issue a plan, run Doctor repairs, or change config, auth, or databases.
Omitting `--database-migrations-only` or `--plan` also returns this refusal.
Supplying `--apply-plan <id>` returns `reason: "stale-plan"` without changes
because this build issues no plans. Conflicting or incomplete options return
`reason: "invalid-options"` and exit status `2`.
Each receipt includes `maintenance` version `1` with unknown direction, no store
facts, and the diagnostics action. The protocol marker advertises typed refusal
support, not automatic repair capability. Never fall back to ordinary Doctor
after a blocked plan. Ordinary `doctor --json` remains read-only.

When the shared-state database cannot be read at all (for example, the file is
damaged), `openclaw gateway status --deep` fails with exit status `1` and names
the database path and read error instead of reporting a config read failure.
Stop OpenClaw processes, then restore that file from a verified backup, as
`openclaw doctor` also advises.

An in-process restart requested with `OPENCLAW_NO_RESPAWN=1` cannot reuse a runtime
that still owns resources. The process exits instead, allowing its supervisor to
start a fresh Gateway.

`--force` begins restart immediately and closes new admissions. It skips active-work
deferral, then follows the same marker, abort, persistence, and bounded-cleanup
path. Plain `restart` normally uses the service-manager restart path. The next
Gateway sends one ordinary resume input to each marked root session. After a crash
or `SIGKILL`, eligible roots with a persisted unfinished run receive that same
input. A session with both records still receives only one continuation.

During an upgrade, restart records its reason and drain options in the existing
Gateway state without starting a schema migration while the old Gateway is still
running. If no state database exists, it logs that intent recording was skipped
and continues the restart.

When an updater invokes the installed `gateway restart` command, its existing
update marker enables the five-minute startup watchdog after the managed process
is observed running. This lets an older updater complete a slow first-hop startup
without passing a new option. The watchdog includes migration, listener, and health
phases; phase changes cannot extend its cap. Explicit readiness budgets supplied
by newer update callers take precedence.

Ordinary standalone restarts keep waiting while the replacement process the
service manager started is still running before its listener opens, for example
during a state upgrade or plugin loading. After that, they renew their standard
readiness window when the replacement acquires its listener, supplies its
identity, or reports a new `/startupz` phase through its own listener. Repeated
startup phases, phases from another process, and a supervisor's next process do
not renew the window. The wait remains capped at five minutes; explicit
readiness deadlines still take precedence.

A running Gateway whose readiness remains unverified is reported as `still-starting`
(exit 2) when it still owns startup, with the last phase and
`openclaw gateway status --deep` as the next step. A stopped replacement or a
definite health or identity failure exits 1; verified readiness succeeds with exit 0.
See [Restart recovery](/gateway/restart-recovery).

On Windows, managed `gateway start` and `gateway restart` allow up to 90 minutes
for cold startup, using three default update-step budgets for activation, loading,
and readiness. Managed update restoration uses the same allowance unless an
explicit `update --timeout` supplies its per-step budget. Implicit Windows update
readiness checks use ten times the observed startup duration, bounded between
90 and 120 minutes; the ceiling cannot truncate the cold-start floor. This accommodates large
agent databases on slow storage; a service that exits or fails a health check can
still report failure earlier. A live Gateway that remains in startup at the
deadline is left running and reported as `still-starting`; updates retain the
readiness warning and recovery backups.

On Windows, a plain restart launched from a Gateway service process, including an agent's shell command, automatically uses the safe restart path. The running Gateway owns the deferred Scheduled Task handoff, so stopping its process tree cannot kill the caller before relaunch. This requires a reachable Gateway; the command acknowledges the restart request, not successor health. Use `openclaw gateway status` afterward to verify recovery.

The Windows handoff waits up to three minutes for the outgoing Gateway to exit, then requests a task
launch. It records `restart finished` in `logs/gateway-restart.log` only after a
different process with the expected executable and Gateway entrypoint listens on
the configured port. This listener check uses the same 90-minute cold-start allowance; it does not
prove channel readiness. A task marked **Running** or a successful launch request
alone does not count as recovery.

If no replacement listener appears, the log records `restart failed` and a
profile-aware `openclaw gateway restart --force` command to run from an external
terminal. The handoff does not end its own Scheduled Task: on installations with
Job Object containment, doing so could terminate the observer before it records
the result. A stale running task can still require this external recovery.

On macOS, when `openclaw gateway restart`, `stop`, `install`, or `uninstall` runs inside the managed LaunchAgent's process tree, including an agent's shell command, OpenClaw detects that from launchd's service environment or, when a hand-written plist omits those variables, from process ancestry against the PID launchd reports for the job. Restart hands off to a detached helper so `kickstart -k` cannot kill the caller. Stop, install, and uninstall refuse and ask you to run the command from an external shell.

External terminals without Gateway-service markers, externally supervised Gateways, node services, and non-Windows callers keep their existing routing. Explicit `--force`, `--wait`, `--preserve-definition`, or `--skip-deferral` also retain their existing behavior and validation; they do not implicitly enable `--safe`.

<Warning>
Inline `--password` can be exposed in local process listings. Prefer `--password-file`, env, or a SecretRef-backed `gateway.auth.password`.
</Warning>

### Install identity

Service management (`install`, `start`, `stop`, `restart`, `uninstall`, Doctor service repair, and self-update service handling) belongs to the install that owns the host service. That is the standard `.openclaw` directory under the OS account home, or the `.openclaw-<profile>` directory a named profile projects there. Named profiles use distinct native service identities.

`OPENCLAW_HOME` may explicitly select the OS account home, including a filesystem alias of that home. Both the process home (`HOME` or `USERPROFILE`) and the effective OpenClaw home must resolve to the account home. An `OPENCLAW_HOME`, `OPENCLAW_STATE_DIR`, or `OPENCLAW_CONFIG_PATH` that points elsewhere is treated as isolated state and skipped. A relocated or copied state tree cannot adopt and rewrite the account's host service.

Doctor also validates the environment saved in the installed service. A standard `OPENCLAW_HOME` there does not prevent `openclaw doctor --fix` from entering maintenance and importing legacy credentials. Doctor remains the migration owner: it verifies the imported credentials and archives the original bytes before normal runtime reads resume.

On macOS and Windows, native service-managed profile names must be lowercase. Runtime-only profiles may still use uppercase, but case-distinct names such as `Main` and `main` share paths on normal case-insensitive filesystems and cannot safely own separate native services. On macOS, the lowercase names `gateway` and `node` are also unavailable for native service management because their historical LaunchAgent labels collide with the default Gateway and node-host services.

Named profiles must also use the native service identity derived from `OPENCLAW_PROFILE`. Unset `OPENCLAW_LAUNCHD_LABEL`, `OPENCLAW_SYSTEMD_UNIT`, or `OPENCLAW_WINDOWS_TASK_NAME` before service management; custom identities remain available for the default profile or runtime-only/external-supervisor setups.

On Linux, discovery also recognizes legacy `openclaw-<profile>` unit names. A custom system unit can belong to the default installation when its OpenClaw launcher, service account, profile, and state/config paths identify that installation. Discovery uses systemd's effective command and environment, including drop-ins and environment files. If multiple custom units match or a wrapper makes their identity unclear, specify the intended unit with `OPENCLAW_SYSTEMD_UNIT`; OpenClaw does not choose the first unit carrying its marker.

Doctor offers duplicate user-unit cleanup only when both managers' loaded Gateway commands identify the selected account, profile, state/config paths, and matching port selection. It rechecks the units after confirmation. Different or unverifiable identities leave the user unit in place. Cleanup removes only the confirmed user unit, then reports any remaining matching user unit or unverifiable discovery; another unit requires its own inspection and confirmation on a later Doctor run.

On Linux, `openclaw gateway install --force` refuses a sealed systemd service
definition, or one whose write authority cannot be verified, before changing
configuration, authentication tokens, or service files. The error keeps its
`SERVICE_DEFINITION_SEALED` or `SERVICE_DEFINITION_UNKNOWN` prefix and adds a
reason tag and next action, without printing private paths, config, environment values,
or underlying inspection errors.

For `[unsafe-permissions]`, inspect the named artifact category locally. The
service directory is `~/.config/systemd/user`; on a fresh install, its nearest
existing ancestor may be `~/.config`. The service state directory belongs to the
selected profile. Check directory metadata, not file contents:

```bash
ls -ld ~/.config ~/.config/systemd ~/.config/systemd/user
```

Missing directories are normal on a fresh install. After confirming the affected
path is yours and is not intentionally shared, remove group/other write access
with `chmod go-w <path>` and retry the same command. Mode `0700` is appropriate
for private directories. Do not recursively chmod, take ownership of system
paths, or use `sudo`/`--force` to bypass the check. Foreign-owned files and sealed
mounts require the deployment owner; inspection failures require restoring
filesystem or native service-manager access first.

Type-wide `service.d` defaults are inspected as shared read-only inputs and do
not require write access. Root-owned selected units and unit-specific drop-ins
remain protected.

### External supervisors

Set `OPENCLAW_SUPERVISOR_MODE=external` only when another process manager owns the Gateway lifecycle. In this mode:

- `openclaw gateway restart` preserves the existing safe, forced, and bounded-wait behavior while targeting the verified running Gateway instead of launchd, systemd, or Task Scheduler. Exact-lock restart delivery runs inside that Gateway, so a replacement CLI does not migrate shared state before the old process hands off.
- Native service install, start, stop, and uninstall operations are refused with guidance to use the external supervisor.
- OpenClaw self-update is refused so the supervisor can stop the Gateway, replace and finalize the runtime, and restart it safely.
- A fresh-process restart writes a bounded SQLite handoff before clean exit. If persistence fails, the Gateway falls back to an in-process restart instead of exiting without a consumable handoff.

An external supervisor can also claim durable ownership of shared-state writes:

```bash
OPENCLAW_SUPERVISOR_MODE=external \
  openclaw database ownership claim --manager gateway-supervisor --json
```

Before claiming, stop the Gateway through the external supervisor and stop any embedded agents. The CLI enforces this procedure: it refuses a live Gateway or embedded-agent owner and holds exclusive offline ownership while committing the claim. Also stop and verify every CLI, Doctor, updater, and native app process older than 2026.8.1 that can write the shared state database. Processes from before the ownership contract ([#121069](https://github.com/openclaw/openclaw/pull/121069)) do not understand the ownership row and cannot be retroactively fenced. Claim only after every remaining writer uses ownership-aware code and carries `OPENCLAW_SUPERVISOR_MODE=external`.

Repeating the claim for the same stable manager identifier has no additional effect; a different manager is refused. There is no automatic claim or unclaim path. Once claimed, unmarked writable shared-state opens fail before permissions, schema migration, additive repair, compaction, or other mutation. Read-only access remains available. This is protection against accidental unmarked same-user writers, not an authentication or lease protocol.

For upgrades and rollbacks, have the supervisor create a consolidated WAL-consistent copied snapshot with no SQLite sidecars, then run the target release's own `openclaw database preflight <copied-state.sqlite> --json` before activation. Numeric schema versions alone do not prove that a same-version additive shape is compatible. See [Database schemas](/reference/database-schemas).

`OPENCLAW_SERVICE_REPAIR_POLICY=external` remains a separate Doctor repair policy. It does not declare runtime ownership; supervisors that need both behaviors should set both variables.

External supervisors can negotiate and consume restart handoffs through the hidden machine contract:

```bash
openclaw gateway restart-handoff capabilities --json
openclaw gateway restart-handoff consume --expected-pid <pid> --json
```

Protocol version `1` supports the `consume` operation. Consumption validates the expected PID and bounded handoff fields inside one immediate SQLite transaction. An accepted handoff is deleted before success is returned, so concurrent or replayed consumers cannot both accept it. A PID mismatch is retained for the matching owner; missing, expired, and invalid rows do not authorize a restart.

Valid machine requests return JSON with exit code `0`, including non-restart results. Invalid arguments return `reason: "invalid-expected-pid"` with exit code `2`; state-store failures return `reason: "store-unavailable"` with exit code `1`. Supervisors should check `capabilities` on the exact runtime or launcher they will use rather than infer support from an OpenClaw version string or read the private SQLite schema directly.

External supervisor implementations should also apply these acceptance rules:

- Bound capability checks with a timeout that accounts for full CLI cold-start latency on the deployed runtime and storage, rather than assuming warm-start timing.
- If capability negotiation or handoff consumption refuses replacement, exit promptly with a nonzero status so the process manager's recovery policy can run. Do not remain alive without a Gateway child or listener.
- Treat supervisor process liveness as distinct from replacement startup and channel readiness. Report success only after the new Gateway owns its listener and `/startupz` returns `status: "started"`; monitor `/readyz` separately for configured-channel health, while `/healthz` proves liveness only.

### Gateway profiling

- `OPENCLAW_GATEWAY_STARTUP_TRACE=1` logs phase timings during startup, including per-phase `eventLoopMax` delay and plugin lookup-table timings (installed-index, manifest registry, startup planning, owner-map work). The `process.bootstrap` breakdown includes earlier CLI imports, configuration, database admission, session inventory, and workspace readiness. Each bootstrap step records its process-relative `start`, duration, call count, and available fleet counts; repeated calls aggregate under one name. The `ready` trace repeats the step names and totals in `bootstrapSteps`. Nested steps overlap, so their durations should not be added together.
- `sidecars.worker-environments` gates readiness on placement recovery. Its `github-ready`, `workspaces`, `active`, and `publications` sub-spans distinguish publication admission, local workspace journal recovery, active placement/environment reconciliation, and publication recovery. Worker runtime assembly happens earlier; worker installation artifacts are prepared on demand.
- `cli.bootstrap.admission.state-snapshot` includes config recovery, database/session/workspace readiness, plugin validation, and device identity, as well as acquiring and releasing the read snapshot. It is not a database-copy timer. Plugin config and database readiness overlap. `admission.plugin-config` reports metadata-owner timings and plugin counts; `admission.plugin-metadata-completion` measures completion of the metadata snapshot. Existing `cli.command.config.snapshot.read.*` spans break down config I/O and validation.
- `OPENCLAW_GATEWAY_RESTART_TRACE=1` logs `restart trace:` lines for restart signal handling, shutdown phases, next start, ready timing, and memory metrics. Ordinary stops also start a fresh trace with `stop.signal.received`. The `restart.close.session-abort` phase includes recording running sessions and aborting their work. Named shutdown steps and coarse close phases emit `.begin` before waiting, then a duration when they settle; an unmatched begin identifies an entered phase that has not settled. These phases do not time every nested cleanup operation individually.
- `OPENCLAW_DIAGNOSTICS=timeline` with `OPENCLAW_DIAGNOSTICS_TIMELINE_PATH=<path>` writes a best-effort JSONL startup diagnostics timeline for external QA harnesses (equivalent to config `diagnostics.flags: ["timeline"]`; the path is still env-only). Add `OPENCLAW_DIAGNOSTICS_EVENT_LOOP=1` to include event-loop samples.
- `pnpm build` then `pnpm test:startup:gateway -- --runs 5 --warmup 1` benchmarks Gateway startup against the built CLI entry: first process output, `/healthz`, `/readyz`, startup trace timings, event-loop delay, and plugin lookup-table timing.
- `pnpm build` then `pnpm test:restart:gateway -- --case skipChannels --runs 1 --restarts 5` benchmarks in-process restart on macOS or Linux (not supported on Windows; restart requires `SIGUSR2`). Uses `SIGUSR2`, enables both traces in the child process, and records next `/healthz`, next `/readyz`, downtime, ready timing, CPU, RSS, and restart trace metrics.
- Session projection warming overlaps transport setup after session admission and request-context preparation. Readiness waits for initial session materialization; a listener can be live while that gate remains pending. Marked sessions receive ordinary resume inputs during startup without waiting for their agent runs to finish. Update canaries continue to defer session catalogs until activation.
- `/healthz` is liveness; `/readyz` is usable readiness. Treat trace lines and benchmark output as owner-attribution signal, not a complete performance conclusion from one span or sample.

For persistent startup tracing, set `OPENCLAW_GATEWAY_STARTUP_TRACE=1` in the
global `~/.openclaw/.env` file (`%USERPROFILE%\.openclaw\.env` on Windows),
or use the config `env.vars` block. See [Environment variables](/help/environment).
An existing startup-trace assignment in the service definition, including
`set "OPENCLAW_GATEWAY_STARTUP_TRACE=1"` in Windows `gateway.cmd`, also survives
`openclaw gateway install --force` and service repair. Generated service values
remain authoritative; arbitrary `OPENCLAW_*` script edits are not preserved.

Stops and restarts record running sessions before aborting their work. Shutdown
logs name cleanup steps that fail or exceed their bounded grace. The Gateway
does not wait for active agent work to finish. Diagnostics do not change cleanup
budgets or the service manager's stop deadline.

The `plugin-registry` and `plugin-metadata` shutdown spans include nested process
and database cleanup. Compare their child spans before attributing a long close
to a plugin. A broken service-child stdin shutdown write does not fail cleanup
when the process owner still verifies its closing receipt and descendant
extinction. Missing receipts or unverifiable descendants remain cleanup failures.
Completed cleanup attempts retain their failures for the originating run and scope.
A later shutdown warns about these historical failures instead of treating them as
active resources; failures while draining current runs still fail that shutdown.

A client disconnect leaves interactive setup available for reconnect. A Gateway
stop or restart closes setup prompts before cleanup. Settings writes already
in progress may finish, but setup will not wait for another answer during shutdown.
After the Gateway starts again, reopen setup and check the saved settings.
