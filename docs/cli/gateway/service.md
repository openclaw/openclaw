---
summary: "Install, start, stop, and uninstall the managed Gateway service, including wrappers, heap sizing, and install-time auth"
read_when:
  - Managing the Gateway as a native OS service
  - Recovering an unreadable native service definition
  - Installing the Gateway service through a wrapper
title: "Manage the Gateway service"
sidebarTitle: "Service"
---

Native service lifecycle, recovery, wrappers, and the managed-service option reference. Part of the [`openclaw gateway`](/cli/gateway) reference.

## Manage the Gateway service

```bash
openclaw gateway install
openclaw gateway start
openclaw gateway stop
openclaw gateway restart
openclaw gateway uninstall
```

On Linux, user services use `$XDG_CONFIG_HOME/systemd/user` when
`XDG_CONFIG_HOME` is absolute, otherwise `~/.config/systemd/user`.
Use the systemd user manager’s `XDG_CONFIG_HOME` for installation and
`openclaw update`; this lets update reuse the service’s compatible Node when the
shell’s Node is unsupported. Uninstall follows the manager’s unit path, regardless
of the shell’s configuration directory. For named profiles,
`openclaw-gateway-<profile>.service` takes precedence over legacy
`openclaw-<profile>.service` in the shell’s directory.

On macOS, uninstall verifies the selected profile’s saved and loaded LaunchAgent
before stopping or removal. Unrelated or unverifiable jobs remain unchanged. Bun
working-directory dotenv installation selectors must be pinned in the service
environment, or automatic dotenv loading disabled.

On Windows, if you use `gateway install --force --port` to move a Scheduled Task Gateway
to a port already in use, the install returns an error and leaves the existing Gateway running.

When `openclaw gateway install` runs from `npx`, `pnpm dlx`, or another
temporary copy, the service runs the same OpenClaw version from the `npm` folder
of the state directory (`~/.openclaw/npm` by default) instead, because the
temporary copy can be deleted. After the runtime and wrapper checks pass, npm
stages that copy while any existing service keeps running; the copy is replaced
only as the service definition is written. If another update replaces that copy
while the install waits, the install stops without changing the copy or the
service; rerun it. If the install fails after replacing the copy, the previous
copy is restored only once the service manager's recovery has stopped the new
service, just before it puts the previous service back. On any other
failure, for example when the new service does not exit, the new copy stays in
place with a backup of the previous copy, and the command warns you to check the
service and rerun the install. A first install has no previous copy and keeps
the new one.
`openclaw update` updates that copy in place. An existing service that still
points into a temporary copy is refreshed by the next `openclaw gateway install`.
`openclaw doctor` run from a temporary copy never installs one: when the copy in
the state directory is missing or does not match, it keeps the service's current
OpenClaw and prints the install command to run.

On macOS and Linux, a successful install can also create a managed terminal CLI in
the profile’s `bin` directory. When no existing command or configured profile
already owns the terminal default, the first installation makes it discoverable
as `openclaw` in new Bash, zsh, fish, and POSIX sh shells. A fresh named-profile
install supplies that profile as the launcher default; explicit `--profile` and
`OPENCLAW_PROFILE` still win. Later installs preserve existing commands and
configured profiles, including offline Gateways, rather than changing the
terminal default. When selection is ambiguous or shell integration cannot be
written, installation reports the contextual command or manual PATH step. Custom
state/config paths retain their explicit environment setup. Additive shell setup
respects `ZDOTDIR` and `XDG_CONFIG_HOME`. This does not follow
the macOS app’s changing primary connection or migrate Gateway state.

Queued native service commands use elapsed-time deadlines, so system-clock
corrections do not prematurely expire or extend their admission budgets.

`gateway stop`, `gateway uninstall`, and `gateway restart` remain available when
configuration is invalid or needs Doctor migration, including configuration written
by a newer OpenClaw version. They control the recorded service and report config
problems as warnings with `openclaw doctor --fix` guidance. Stop and uninstall do
not rewrite configuration. Restart preserves the installed service definition when
config needs repair; its health check still reports whether the Gateway came back.
`gateway start` continues to validate configuration before starting the Gateway.
If a startup check fails unexpectedly, the CLI prints the reason. Use
`OPENCLAW_DEBUG=1` to include the stack trace.

Restart warns when a recorded managed environment value differs from its
current durable configuration, naming only affected keys. Run
`openclaw gateway install --force` to refresh that snapshot. Unrecorded values and
systemd's runtime managed-environment loading keep their existing precedence.

If a Gateway holds state ownership for more than five minutes without recording
that its listener bound, `openclaw gateway stop` can recover the stalled startup,
including one frozen before publishing its owner identity. Recovery verifies the
recorded PID and process start time before termination, then confirms process exit
and state ownership release. A fresh worker heartbeat does not extend this startup
budget. Ownership contention names the stalled PID, startup age, and stop command;
you do not need to delete lock files manually.

`gateway status` reports service process state separately from Gateway readiness.
When its connection check fails, inspect the service logs even if the process is
running. Recent log errors are matching evidence from the bounded log tail, may
belong to an earlier run, and do not establish the current process's startup phase.
Routine startup and shutdown messages are not reported as errors. Doctor and
onboarding use the same error selection.

On macOS, stop waits for the LaunchAgent to unload, its processes to exit, and the
Gateway port to be released. These waits measure elapsed time, so system-clock
corrections do not shorten or extend their deadlines.

On Windows, Scheduled Task stop and restart first ask the verified Gateway to drain
and exit. Older or unresponsive Gateways fall back to termination of the captured
supervisor before its child, so an intentional stop cannot trigger crash recovery.
If a captured process exits during shutdown, the command confirms it is gone
before continuing to verify the task. A replacement instance is preserved.
If first-start database maintenance
briefly blocks owner inspection, stop and restart wait within the existing 15-second
lease-read budget, then verify ownership before stopping the process. Maintenance
that outlasts that budget still fails without bypassing database custody.
Transient SQLite sharing errors after confirmed process exit are retried; if inspection remains unavailable, the
command warns and checks that the Gateway port is free before continuing with restart.
The 15-second SQLite retry budget measures elapsed time, so system-clock corrections
do not shorten or extend it.

Port confirmation shares the five-second settlement budget across the configured
addresses, allowing slow Windows LAN connection refusals to confirm shutdown. If
confirmation times out, the command reports an inconclusive result rather than a
busy listener. Run `openclaw gateway status --deep` before retrying maintenance;
a timeout does not prove that the port is free.

If task settlement inspection remains unavailable
within the stop budget, restart still attempts the captured task after confirming
the Gateway exited, then reports that restart is unverified. An observed replacement
is preserved and the restart is refused.

`gateway start` checks readiness even when the service process is already running.
It reports `already-running` only after the selected Gateway passes the health and
readiness checks; it does not restart a process that is still warming up.
On macOS, if moving the global install removed the saved Gateway script and the
running Gateway exits because its install was replaced, the same `gateway start`
can repair the stopped LaunchAgent and wait for the new Gateway to be ready.

If `gateway start` reaches its readiness deadline while the managed Gateway is
still starting, it reports `still-starting` and exits with code `2`. The service
keeps running; check `openclaw gateway status --deep` again before restarting it.
A crashed service or a foreign listener still produces a failure. Port ownership
alone does not prove readiness or rule out warm-up.

### Linux maintenance holds

On Linux, `openclaw gateway stop` asks systemd to stop the unit. An explicit stop
suppresses its `Restart=always` policy until the unit is started again; it does
not disable startup at the next login or boot. `gateway stop --disable` is
macOS-only. For non-interactive maintenance, use `openclaw gateway stop --force`.

A systemd mask also refuses explicit starts. Keep masks under operator control:
OpenClaw does not remove them automatically. If you masked the default user
service for maintenance, remove the hold before updating:

```bash
systemctl --user unmask openclaw-gateway.service
openclaw update
```

Use the unit and scope shown by `openclaw gateway status --deep` for a custom profile or system
service. Unmask **before** running `openclaw update`: preflight refuses a masked
managed unit before replacing files or running migrations. Doctor and status
report the mask with the unmask command; Doctor does not remove the hold or offer
to reinstall the masked unit.

If a unit becomes masked during an update, the updater keeps the activated
candidate and reports a service-definition warning. Remove the mask, run
`openclaw gateway start`, and check `openclaw gateway status --deep`; the refused
start does not prove the candidate unhealthy or the Gateway ready.

### Recover an unreadable native service definition

If installation or a managed update reports `SERVICE_DEFINITION_UNKNOWN`, first
restore access to the service files and native service manager. `--force` does not
bypass unknown service facts. Inspect the selected service with
`openclaw gateway status --deep` from the account and profile that own it.

For a malformed definition or unsupported environment syntax, privately back up
the service files and any values stored only in its environment. Correct unresolved
or unsupported values before reinstalling; OpenClaw cannot infer their intended
values. Then, from an external shell using the same account and profile:

```bash
openclaw gateway uninstall
openclaw gateway install
openclaw gateway start
openclaw gateway health
```

Uninstall removes the native registration and launcher, preserving configuration,
plugin installations, session state, and workspaces. Reinstallation rebuilds the
service environment from the current configuration and installation inputs;
service-only values must be supplied again. If native service status is itself
unavailable, uninstall also refuses: restore native manager access first instead
of deleting state or bypassing inspection.

For a Windows Startup-folder service, uninstall also verifies that the Gateway is
stopped before removing its Startup entry. If `gateway.cmd` is missing or cannot
be inspected, uninstall fails and keeps the entry. Restore the launcher from a
backup, stop the Gateway, and retry uninstall; removing the entry alone does not
stop an already running Gateway.

### Lifecycle requests from Gateway chat

Gateway-hosted OpenClaw chat controls the exact Gateway serving that session.
An approved start request reports **Gateway already running** without discovering
or starting another service. Restart keeps the safe local restart behavior.

An approved stop reports **Scheduled Gateway stop** after the host has prepared
the stop for its exact instance. This acknowledges scheduling, not completed
termination. An exclusive foreground host drains work, finishes teardown, and
exits successfully without discovering or changing an installed service. A host
managed by launchd or systemd verifies native ownership and prepares an executor,
then drains work and finishes teardown before asking the native manager to stop
the service. The requesting operation can finish its audit, history, and response
submission during that drain;
this does not guarantee that the client receives the response before disconnecting.

After the normal grace period, stop cancels the remaining runs owned by that
Gateway and waits for their commands and cleanup to settle. Ordinary stop does
not schedule restart recovery. A required cleanup failure produces a nonzero exit and
prevents an in-process replacement, including when startup failed before the
Gateway became ready.

Ownership or preparation failures leave the Gateway serving and return an error.
Linux uses an independent transient control scope, in the owning systemd manager,
so the stop command survives service cgroup termination. On macOS, hosted stop
requests ordinary `launchctl bootout` without changing persistent enablement.
If the native manager sends `SIGTERM` during the final stop handoff, the host
finishes its graceful exit after joining cleanup, including the owned stop client.

On Windows, a run loop that exclusively owns the Gateway process also uses
graceful process exit under Task Scheduler. It does not select or stop a task by
name. The generated task supervisor waits for the child process tree to exit and
propagates the child exit result through the launcher. Its
[`RestartOnFailure` policy](https://learn.microsoft.com/en-us/windows/win32/taskschd/taskschedulerschema-restartonfailure-settingstype-element)
does not restart a successful task exit. Custom wrappers can have different exit
or restart behavior; check their policy separately. This stop path does not change
the task definition or its restart policy. Externally supervised Gateways direct
stop requests to their supervisor.

If systemd definitively refuses a stop after teardown and the same native instance
remains active with no pending job, the host logs the failed stop and starts a fresh
Gateway generation in the same process. An uncertain native result is recorded as
a failed shutdown, without claiming success or starting an in-process replacement.
After an unexpected disconnect, check `openclaw gateway status` and the native
service logs from an external shell before retrying. Standalone CLI lifecycle
commands retain their service-management behavior.

### Pin the service runtime

When no runtime option is supplied, forced reinstall retains a supported Node or
Bun executable recorded in an unpinned service without a wrapper. Update refresh
does the same without creating a pin. Doctor also defaults to the recorded runtime
when no runtime migration is needed, including an existing but unloaded service.
On macOS, if you remove an nvm version and its global copy of OpenClaw while the
Gateway is stopped, run `gateway start` or `gateway restart` from the new global
npm installation. The Gateway uses the new installation's script and keeps its
recorded Node if it still exists, including a Node pinned with `--runtime-path`.
If an unpinned Node is missing, the Gateway uses a supported replacement. An
existing script or custom launcher is kept. OpenClaw recognizes its own resident
launcher (`openclaw-launcher.mjs`) by the digest line the launcher carries, so a
launcher from any release is reused. A hand-edited launcher no longer matches its
digest and is kept as a custom launcher.
After an update commits, the new Gateway writes its own release's launcher. The
running launcher on macOS and Linux loads that file the next time it starts the
Gateway, without a service restart. A launcher process from a release without
this reload cannot reload itself, so it needs one `openclaw gateway restart` to
pick up launcher fixes. On Windows, the new launcher takes effect when the scheduled
task restarts.
A missing, non-executable, or unsupported recorded Bun falls back to automatic
Node selection. An explicit `--runtime node` or `--runtime bun` requests automatic
selection of that runtime.

Configure and advanced onboarding suggest the supported recorded runtime first.
Without one, their runtime picker suggests the running supported Bun when no
supported Node is available, otherwise Node. A picker choice is explicit: choosing
Node on a Bun-only host reports that Node is unavailable before replacing the
service. Quickstart keeps automatic selection without creating a runtime pin.

Use `--runtime-path` to keep the service on an operator-selected Node or Bun
executable instead of automatic runtime selection:

```bash
openclaw gateway install --runtime-path "/absolute/path/to/node" --force
```

The path must be absolute, executable, and match `--runtime` when that option is
also supplied. The runtime must pass the current Node/Bun and SQLite capability
checks. Paths containing spaces are supported; quote them in your shell.

The pin is saved in machine-state metadata for this managed service.
Forced reinstall, update, and definition repair preserve it. A missing or
unsupported pin fails with a diagnostic rather than silently switching runtimes.
To replace it, supply another `--runtime-path`; to return to automatic selection,
run `openclaw gateway install --runtime node --force` without `--runtime-path`.
An explicit wrapper still controls the executable and takes precedence over a pin.
Installation starts the service and may restart an existing Gateway.

### Repair a LaunchAgent environment wrapper

On macOS, the generated LaunchAgent starts a shell wrapper with the generated
environment file followed by the Gateway command. If `gateway status` reports a
missing environment-file argument, or the service log reports **Invalid LaunchAgent
environment file**, run `openclaw gateway install --force` from the owning account
and profile, then check `openclaw gateway status` and `openclaw health`.

Back up the plist and private service environment file before repairing a malformed
definition. If its runtime argument was also changed, select the intended executable
explicitly with `--runtime-path` as shown above. A recorded runtime pin whose service
definition has changed must be explicitly selected again. Keep service-only
environment values available to the reinstall; malformed wrapper arguments can
prevent OpenClaw from reading the previous environment file.

### Install with a wrapper

Use `--wrapper` when the managed service must start through another executable, for example a secrets manager shim or a run-as helper. The wrapper receives the normal Gateway args and is responsible for eventually exec'ing `openclaw` or Node with those args.

Service inspection preserves empty quoted arguments in systemd commands and Windows batch launchers, keeping later arguments in their original positions.

```bash
cat > ~/.local/bin/openclaw-doppler <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
exec doppler run --project my-project --config production -- openclaw "$@"
EOF
chmod +x ~/.local/bin/openclaw-doppler

openclaw gateway install --wrapper ~/.local/bin/openclaw-doppler --force
openclaw gateway restart
```

You can also set the wrapper through the environment. `gateway install` validates that the path is an executable file, writes the wrapper into the service `ProgramArguments`, and persists `OPENCLAW_WRAPPER` in the service environment for later forced reinstalls, updates, and doctor repairs.

```bash
OPENCLAW_WRAPPER="$HOME/.local/bin/openclaw-doppler" openclaw gateway install --force
openclaw doctor
```

#### Set the macOS LaunchAgent umask

The macOS LaunchAgent sets `Umask` to `077` (decimal `63` in its plist). The
Gateway and its child processes inherit this default, so files they create in a
shared directory can be inaccessible to another account. A manual plist edit
can be replaced when OpenClaw reinstalls or repairs the service definition.

If you already use a service wrapper, add `umask 007` before its final `exec`
command and restart the Gateway. Keep the existing launcher and secrets setup.
To restore the default, remove that line and restart again.

If you have no wrapper and use a Node-based OpenClaw installation, create a
dedicated wrapper. Run these commands from the account that owns the Gateway:

```bash
node_dir=$(dirname "$(command -v node)")
cli_path=$(command -v openclaw)
mkdir -p "$HOME/.local/bin"
cat > "$HOME/.local/bin/openclaw-shared" <<EOF
#!/bin/sh
umask 007
PATH="$node_dir:\$PATH"
export PATH
exec "$cli_path" "\$@"
EOF
chmod +x "$HOME/.local/bin/openclaw-shared"
OPENCLAW_WRAPPER="$HOME/.local/bin/openclaw-shared" openclaw gateway install --force
```

This example lets the owning account and its group access newly created files,
subject to each program's file mode and the directory's permissions. The wider
umask also applies to new Gateway state files. Keep the `077` default on a
single-user host. For this dedicated wrapper, return to the default by removing
the wrapper as shown below. Don't remove a wrapper used for other purposes.

To remove a persisted wrapper, clear `OPENCLAW_WRAPPER` while reinstalling:

```bash
OPENCLAW_WRAPPER= openclaw gateway install --force
openclaw gateway restart
```

<AccordionGroup>
  <Accordion title="Command options">
    - `gateway status`: `--url`, `--port`, `--token`, `--password`, `--timeout`, `--no-probe`, `--require-rpc`, `--deep`, `--json`
    - `gateway install`: `--port`, `--runtime <node|bun>` (fresh-install default: `node`), `--runtime-path <path>`, `--token`, `--wrapper <path>`, `--force`, `--json`
    - `gateway restart`: `--safe`, `--skip-deferral`, `--force`, `--wait <duration>`, `--preserve-definition`, `--json`
    - `gateway uninstall|start`: `--json`
    - `gateway stop`: `--disable`, `--force`, `--json`

  </Accordion>
  <Accordion title="Service runtime">
    - On macOS, the LaunchAgent's `Program` key selects the executable. After changing it, run `openclaw gateway restart --preserve-definition` to apply the change with the existing arguments.
    - Node is the primary and recommended managed Gateway runtime and the default for fresh installations; with no explicit runtime, pin, or wrapper, an install running under supported Bun uses that executable without creating a pin if no supported Node is found. Implicit reinstalls retain a supported recorded Node or Bun runtime as described above.
    - For unpinned services, `gateway install` checks the Node executable recorded in the managed service. If it is missing, non-executable, or unsupported, installation refreshes the service without requiring `--force` and reports the replacement path. This also applies when an installer or update refreshes the service. Repair prefers the current CLI's supported Node, retaining stable Homebrew paths, then checks supported system installations. Custom wrappers keep control of their runtime; protected service definitions still require their deployment owner to repair them. A service Node that still exists while its package lives under a different or deleted version-manager version is not that refresh: gateway startup, `openclaw gateway status`, and `openclaw doctor` report it. Doctor keeps a supported recorded Node and any explicit runtime pin, so `openclaw doctor --fix` reinstalls that same Node. After stopping the service, select the Node that owns the install with `openclaw gateway install --runtime-path <path> --force`.
    - When a Linux Gateway reinstall replaces its Node or Bun runtime, OpenClaw moves the previous runtime directory immediately after the selected directory if both exact directories are already in the generated PATH and the previous one comes first. It adds no directories, does not follow aliases, and leaves all other directories in order. A tool installed in the moved directory can lose precedence to a copy in an earlier directory. Fresh installs and operator-owned systemd drop-ins are unchanged.
    - Bun 1.4.4+ with WAL-reset-safe `node:sqlite` is available as an explicit opt-in with `gateway install --runtime bun`.

  </Accordion>
  <Accordion title="Lifecycle behavior">
    - When the managed service is already running, `gateway start` reports the running process and leaves it untouched. A loaded but stopped service is started as before.
    - On macOS, starting an unloaded Gateway keeps its explicit `RunAtLoad` and `KeepAlive` settings. With both set to false, the Gateway starts now without enabling login startup or automatic respawn.
    - On Windows, an explicit `gateway start` re-enables a disabled Scheduled Task after verifying its selected profile and command. It preserves the registered launcher and trigger settings. If enablement succeeds but launch fails, the Task may remain enabled; inspect the same profile with `gateway status --deep` before retrying. `update repair` leaves a Gateway that was already stopped offline; run `gateway start` afterward when you intend to bring it online.
    - If no managed service is installed, `gateway start` prints install hints and exits nonzero. `gateway restart` can first recover an installed-but-unloaded LaunchAgent or a verified unmanaged Gateway; if neither a managed service nor recovery handles the action, it prints the same hints and exits nonzero. Stopping an absent service remains a successful no-op.
    - If `gateway start` or `gateway restart` needs to repair a stale service definition, the command refuses when the invoking shell resolves a different state directory, config path, or port than the installed service. Match or unset the conflicting environment overrides, or use `openclaw gateway install --force` to retarget the service intentionally.
    - On Linux, `gateway start` and `gateway restart` also refuse ineffective repairs when an operator-owned systemd drop-in overrides the command or working directory. Inspect the effective unit with `systemctl --user cat <unit>.service`, then update or remove that drop-in. `gateway install --force` rewrites only the managed base unit and warns if the override remains; `Environment=` drop-ins remain supported.
    - `gateway restart --preserve-definition` restarts only an inspectable native service, skips automatic definition repair, and checks health at the installed launcher's port. It does not recover an unmanaged listener and cannot be combined with `--safe` or external supervision. On macOS, restart reloads the LaunchAgent when the executable, arguments, working directory, inline environment, or boolean `KeepAlive` or `RunAtLoad` setting differs from the registered job. If the definitions match or the comparison is inconclusive, restart kickstarts the registered job. It starts the job even if the plist does not start it automatically. It can also load an unregistered readable plist without rewriting the plist, environment, wrapper, or permissions. Denied native activation fails without file repair. On Windows it also retains existing Startup entries. The `daemon restart` alias accepts the same option.
    - During writable Linux service installs or refreshes, keep the unit and state directories stationary and avoid concurrent manual edits. OpenClaw serializes its own writers and aborts on detected changes, but cannot coordinate arbitrary filesystem edits. Moving or replacing a parent directory mid-publication can leave a temporary file inside the moved directory; inspect it before retrying.
    - On macOS, rollback of a failed LaunchAgent replacement restores the previous plist bytes and permission bits, including binary plists. If restoration cannot finish, the command reports the failure.
    - Use `gateway restart` to restart a managed service. Do not chain `gateway stop` and `gateway start` as a restart substitute.
    - The running Gateway records its process identity, listener mode, and supervisor in shared state. Restart preserves a verified live owner while it boots, even before its listener opens; a health timeout does not make that owner stale. A recorded foreground owner receives a targeted restart even when a native service is installed. Scheduled Task cleanup preserves external supervisors and other tasks, identifying their owner in the error. Older Gateways without a recorded identity remain terminable when their arguments exactly match the installed task command. Without that attribution, a held coordinator leaves the process running and asks you to retry after startup. Unverified listeners are reported instead of being killed.
    - In a non-interactive shell, `gateway stop` requires `--force`. Interactive terminals keep the existing prompt-free behavior. For automation and tests, prefer `gateway run --dev` or an isolated `--profile` with a free port.
    - On macOS, `gateway stop` uses `launchctl bootout` by default, which removes the LaunchAgent from the current boot session without persisting a disable — KeepAlive auto-recovery stays active for future crashes and `gateway start` re-enables cleanly without a manual `launchctl enable`. Pass `--disable` to persistently suppress KeepAlive and RunAtLoad so the gateway does not respawn until the next explicit `gateway start`; use this when a manual stop should survive reboots. Interactive Doctor asks whether to turn the Gateway back on, defaulting to No. `doctor --fix` and unattended runs leave it off, even if an updater previously unloaded the job. To record this intent after upgrading from a CLI that only set the launchd override, run `gateway stop --disable` again.
    - Gateway lifecycle mutations append best-effort key-value audit records to `<state-dir>/logs/gateway-restart.log`, including CLI start, stop, and restart operations, safe restart requests, supervisor restarts, and detached handoffs.
    - Lifecycle commands accept `--json` for scripting.
    - A restart that completes native activation or accepted recovery but fails its health check emits `action: "restart"`, `ok: false`, and `result: "restart-health-failed"`, retaining its error, hints, warnings, and exit code 1. This diagnostic does not authorize another activation. Refusals, unexpected exceptions, and definition repair without confirmed activation do not emit this result. A scheduled restart reports acceptance, without claiming successor health.

  </Accordion>
  <Accordion title="Managed Gateway heap sizing">
    - For a managed Node Gateway without an existing heap setting, `gateway install` places `--max-old-space-size` in Node's launch arguments, before the entry script. It explicitly clears `NODE_OPTIONS` in the service environment so ambient service-manager preload/debug flags cannot leak into the Gateway. Plain spawned Node processes do not inherit the new automatic budget through `NODE_OPTIONS`; Node's fork and Worker inheritance rules are unchanged.
    - Capacity is the smaller of valid physical RAM and the process memory constraint, including visible Linux cgroup v2 ancestors. With no usable capacity reading, Node keeps its native default. The installer targets 50% of capacity, with a nominal 2048 MiB floor and a cap of the greater of 8192 MiB or 25% of capacity. A final 75% capacity cap reserves native-memory headroom and can put small-host budgets below the nominal floor.
    - Examples: 1 GiB capacity selects 768 MiB old space; 4 GiB selects 2 GiB; 32 GiB selects 8 GiB; 64 GiB selects 16 GiB; 128 GiB selects 32 GiB. Old space is only part of V8's total heap, and neither is a limit on total process memory (RSS). Raising the ceiling does not preallocate that memory.
    - Existing managed service heap controls are preserved across forced reinstalls and doctor repairs, including absolute old-space, percentage old-space, and total-heap flags. Only heap flags survive managed `NODE_OPTIONS` sanitization; arbitrary preload/debug flags do not. Put intentional preload/debug settings in an operator-owned systemd `Environment=` drop-in, or set them inside an [installed wrapper](#install-with-a-wrapper) before it launches Node. Do not edit the generated service environment for those settings. Existing stored numbers are preserved even when they resemble an older automatic default or exceed the new recommendation.
    - When an operator-owned service override controls `NODE_OPTIONS` (including an empty value or reset), regeneration does not add a new automatic heap argument. Operator values and drop-in files stay separate from the managed base. Existing managed argv controls remain: Node's argv wins over `NODE_OPTIONS` for the same option, and percentage old-space sizing takes precedence over absolute old-space sizing. Inspect both surfaces before changing a cap.
    - Ambient installer `NODE_OPTIONS` and the installer's own Node arguments are not saved as Gateway heap settings. The budget is chosen at installation and takes effect when the service process starts; it is not recalculated while the Gateway runs. Upgrading OpenClaw alone does not resize a running Gateway, and foreground launches do not replace themselves to apply this policy.
    - The installer's memory constraints can differ from the future service's. This capacity snapshot does not reserve memory or divide it among concurrent Gateways. Inspect the actual service or container limits and workload before choosing an explicit budget.
    - This policy applies to managed Node Gateway launches, not foreground `gateway run`, custom supervisors, Docker runtime commands, Bun, or node-host services. Those retain their own runtime configuration. See [memory troubleshooting](/gateway/troubleshooting#gateway-exits-during-high-memory-use) for explicit native Node settings.

  </Accordion>
  <Accordion title="Auth and SecretRefs at install time">
    - When token auth requires a token and `gateway.auth.token` is SecretRef-managed, `gateway install` validates that the SecretRef is resolvable but does not persist the resolved token into service environment metadata.
    - Reinstall and update preserve existing service values for active env SecretRefs, including Gateway tokens and passwords. On Linux and macOS, legacy inline values move into the generated owner-only env file before the unit or LaunchAgent is rewritten. This does not make service credentials available to interactive CLI commands.
    - If token auth requires a token and the configured token SecretRef is unresolved, install stops instead of persisting fallback plaintext.
    - For password auth on `gateway run`, prefer `OPENCLAW_GATEWAY_PASSWORD`, `--password-file`, or a SecretRef-backed `gateway.auth.password` over inline `--password`.
    - In inferred auth mode, shell-only `OPENCLAW_GATEWAY_PASSWORD` does not relax install token requirements; use durable config (`gateway.auth.password` or config `env`) when installing a managed service.
    - If both `gateway.auth.token` and `gateway.auth.password` are configured and `gateway.auth.mode` is unset, install is blocked until mode is set explicitly.

  </Accordion>
</AccordionGroup>
