---
summary: "Recover the Gateway service, saved worker instructions, Control UI assets, and Gateway tokens"
title: "Gateway, service, and history recovery"
read_when:
  - Doctor reports a missing, stale, or unmanaged Gateway service
  - You hit persistent unauthorized errors or missing Control UI assets
---

These sections cover repairing the Gateway service, its remote and Control UI
prerequisites, startup credentials, and saved worker instructions.

Doctor's Gateway health checks reuse existing identities without creating a
device identity, including during `--fix`.

## Gateway service recovery

On Linux, Doctor looks for legacy user services in `$XDG_CONFIG_HOME/systemd/user`
when `XDG_CONFIG_HOME` is absolute, otherwise in `~/.config/systemd/user`. Run
Doctor with the same `XDG_CONFIG_HOME` as your systemd user manager.

Run `openclaw gateway status --deep` to inspect the installed service and its
runtime before choosing a recovery action. Use `openclaw gateway install` for a
missing service, `openclaw gateway start` for an installed service that is not
loaded, or `openclaw gateway install --force` from the intended installation to
replace its service definition. Externally managed services still belong to
their supervisor.

Doctor compares the service's package path and version with the active CLI.
Standalone `openclaw doctor --fix` and update finalization reconcile eligible,
previously running managed services through the native installer; update-time
Doctor only reports drift. Doctor can refresh installation-only drift in a
verified, writable packaged service, and repairs recognized stale native policy
(such as a missing systemd `KillMode=mixed` or zero Scheduled Task restart
retries) with a backup, reporting changed keys and backup paths. Supported custom
settings survive; unknown operator edits are left for review, and other command
or credential changes need interactive confirmation.

- With a remote Gateway profile, `openclaw doctor --fix` leaves a stopped local
  Gateway stopped.
- In local mode, standalone repair starts the managed Gateway and verifies
  readiness when its service targets the current installation. If ownership
  cannot be verified, Doctor leaves it stopped with the reason; inspect it with
  `openclaw gateway status --deep` before starting it manually.
- If a running Gateway needs a launcher change to use the active installation,
  Doctor leaves it running and refuses shared-state repair. Run Doctor from the
  installation that owns the Gateway.
- A stopped service targeting another installation keeps its definition and stop
  state; run the reported profile-aware `openclaw gateway install --force` command
  from the intended installation (this may start the service). It keeps the
  service's profile and explicit port.
- Source checkouts, deployment-owned overrides, and unavailable native inspection
  get a report and the next action instead of automatic repair.

State migration needs the Gateway and other state writers stopped, not a writable
or current service definition. An inactive systemd service with a short stop
timeout or unrefreshable policy can still migrate; Doctor warns. A live system
unit is never replaced by a competing user unit.

If a stopped Gateway does not release state within its stop deadline, Doctor
warns, restores the service and refuses the repair. If Doctor loses ownership
during installation, it restores the previous service definition when it can and
reports whether the definition was unchanged, restored, or needs inspection. On
macOS, failed activation restores the LaunchAgent registration so KeepAlive can
recover, and the error says whether the job is loaded and gives a recovery
command. Persistent bootstrap I/O failures need service diagnostics.

After restoration, Doctor runs the same health probe as `openclaw gateway start`.
If readiness is not confirmed in time, it leaves the Gateway running and warns,
with the observed startup phase. Run `openclaw gateway status --deep` or
`openclaw gateway diagnostics export` to investigate.

When an exited container leaves a Gateway lock in a bind-mounted state directory,
Doctor waits up to 95 seconds for an unverifiable owner and reclaims the lock once
its last renewal is more than 90 seconds old. The waiting message names the
holder's host, PID namespace and renewal age. If the holder keeps renewing, Doctor
reports how long to wait before retrying. A verified live holder on the same host
must stop first; Doctor names its PID. Do not delete a lock that an active Gateway
might still own.

When Doctor cannot get state ownership, it includes the schema or filesystem
error. Manual `openclaw doctor --fix` reports contention immediately; an
agent-database lease refusal names up to three holder PIDs. Inspect those
processes before stopping them. Updater-run Doctor waits up to 20 minutes by
default for a non-Gateway OpenClaw process, such as a CLI command, to release
state, printing its PID and progress (see [how updates run](/cli/update/how-updates-run#when-restart-is-skipped-or-fails)).
A shared-state database from a newer OpenClaw build stays unchanged; rerun Doctor
with a build that supports it.

On Windows, Doctor releases a legacy agent database lease without process-start
identity when it predates the current boot by more than five minutes, and warns
with the lease ID. Other such leases still block: stop the Gateway and other
OpenClaw processes, or reboot, then rerun `openclaw doctor --fix`.

If Doctor's output pipe closes (for example, `openclaw doctor --fix | head -20`)
or it receives SIGINT, SIGTERM or SIGPIPE, it finishes in-progress repairs and
restores the service before exiting. A repair error also restores the service.
Doctor prints recovery instructions when it stops a managed Gateway. On Windows,
maintenance temporarily disables the Scheduled Task's autostart; forced
termination cannot restore it. Wait for Doctor and its children to exit, fix the
storage or cleanup failure, then rerun `openclaw doctor --fix` with the same
profile. Then check `openclaw gateway status --deep`; if still stopped, run
`openclaw gateway start`, which also re-enables a verified Windows Scheduled Task.

For legacy services or conflicting systemd scopes, run `openclaw doctor`
interactively to review the findings and confirm supported cleanup. Cleanup
reports what it removed or skipped; it does not guarantee a replacement service
will be installed. Explicit repair maintenance skips this separate cleanup flow.

If a restore check fails or times out, Doctor warns and still tries to start the
service it stopped. Changes to the service command, account or manager need
operator review, and an explicit ownership refusal is reported without starting
the service. On systemd, if Doctor cannot capture the unit identity before
stopping, it leaves the service running and warns.

When service inspection blocks repair, Doctor and `gateway status --deep` name
the failed native check:

- **Linux inspection deadline expired:** the manager check ran out of time. This
  does not mean the user session bus is missing. Check the reported restoration
  result and run `openclaw gateway status --deep` after recovery.
- **Linux user session bus unavailable:** check `XDG_RUNTIME_DIR` and
  `DBUS_SESSION_BUS_ADDRESS` for the service account. A working `systemctl --user`
  command alone is insufficient: effective service inspection also uses
  `busctl --user`. On Debian/Ubuntu, install `dbus-user-session`, then run
  `systemctl --user start dbus.socket` from that account's user session.
- **Check cannot start (`EACCES`/`EPERM`):** check executable permissions and
  directory access as the service account.
- **macOS GUI domain unavailable:** sign in to the desktop as the target user
  before managing its LaunchAgent. Error 125 for `gui/<uid>` does not establish
  that a system LaunchDaemon exists.
- **macOS system domain unavailable or system LaunchDaemon detected:** have root
  inspect `sudo launchctl print system/<label>` and stop the custom daemon through
  its deployment owner. To retain that supervisor, run Doctor as the state-owning
  account with the existing `OPENCLAW_SERVICE_REPAIR_POLICY=external` policy.
  Keep the same `HOME`, `OPENCLAW_STATE_DIR`, and `OPENCLAW_CONFIG_PATH` selectors
  used by the service. See [Existing system LaunchDaemons](/gateway#existing-system-launchdaemons).

OpenClaw does not manage custom system LaunchDaemons. Running Doctor as root
with another account's `HOME` does not add that capability and can create
root-owned state files.

For either platform, when an external supervisor owns the Gateway, have that
owner stop it and run Doctor as the state-owning account with
`OPENCLAW_SERVICE_REPAIR_POLICY=external`. Doctor then skips native service
inspection and changes, but still checks Gateway, state and agent-database
ownership. Shutdown and restart stay with the deployment owner. A failed native
check is never treated as proof that the Gateway is stopped. Health diagnostics
still check the selected port and a live or starting Gateway.

For a system template such as `openclaw@.service` with `User=%i`, inspection
follows the current account's instance (`openclaw@<user>.service`). Run Doctor as
that account after the system service owner stops its instance.

Doctor waits up to 60 seconds for a starting local Gateway, on its first check and
after an approved restart, and reports the startup phase. A Gateway still starting
at the deadline gives a non-failing “still starting” result and is left running.
Connection failure without startup evidence remains a failure. Cold starts on a
loaded or older host can take longer than ten seconds; let the Gateway finish
starting before requesting another restart.

## Saved worker instructions

Older worker sessions can retain generated instruction updates after you replace
the rules. Upgrade startup and `openclaw doctor --fix` repair updates that can be
verified against the saved instruction history, without resetting the conversation.

Repair saves a verified database backup first. Your original messages,
attachments, and unrelated saved text remain unchanged. Repeating a completed
repair does not remove more text or create another backup. Keep the reported
backup for recovery.

Incomplete or ambiguous history is preserved and reported rather than guessed.
Text you pasted that resembles an instruction update is not itself evidence for
removal. Cold archives are verified before repair; only affected transcripts are
restored, without changing their archived-session status. Recovery backups include
the original archived content. Preserve unresolved history for inspection; do not
delete messages to suppress a warning.

## Remote Gateway recovery

With `gateway.mode: "remote"`, a failed Gateway health check does not trigger
local service install, start, restart, or bootstrap prompts. Check the remote
URL, credentials, and SSH tunnel or network connection. If the Gateway itself
needs recovery, run service commands on the host that runs it. A loopback remote
URL can be an SSH tunnel; it does not make the Gateway a local service.

See [Remote access](/gateway/remote) for connection checks. Other Doctor config
and state checks still follow the selected [posture](/cli/doctor/running#postures).

## Control UI assets

For source installs, Doctor can build missing Control UI assets or rebuild stale
assets after protocol changes. Its manual build command includes the detected
checkout path (`pnpm --dir <checkout> ui:build`), so you can run the displayed
command from another directory. Use the complete command, including its quoted
path, rather than running `pnpm ui:build` in an unrelated project.

Packaged installs without UI sources receive reinstall guidance instead of a
source-build command. Doctor does not download a source checkout to repair a
packaged installation.

Doctor reports obsolete `cache/control-ui-assets` directories left by older
installs. `openclaw doctor --fix` removes them; the update command's Doctor pass
also runs this repair. Cleanup failures are warnings and do not abort Doctor.

## Invalid Gateway tokens

Doctor flags active Gateway tokens that are blank or contain the literal string
`undefined` or `null`. The Gateway rejects these values at startup. To replace an
inline token, run `openclaw doctor --fix --generate-gateway-token`, then restart
the Gateway. For a SecretRef, rotate the external secret source instead; doctor
preserves its reference and leaves password, `none`, and trusted-proxy auth modes
unchanged. An absent token still uses the normal startup token generation flow.

Known redaction placeholders, including `__OPENCLAW_REDACTED__`, are also invalid
credentials. Doctor and `gateway status --deep` name the affected reference even
if an older Gateway process still works with its previous in-memory token.
For a store-backed Gateway token, run `openclaw doctor --fix` (or
`openclaw doctor --generate-gateway-token`). Doctor backs up the database,
regenerates the value, keeps the SecretRef, its `secret`/`env` kind and allowed
hosts, and prints the backup path. Restart the Gateway, then reconnect or re-pair
devices with the new token.

Explicit token generation reports when it skips a healthy SecretRef. Other
placeholder secrets require a real replacement from their provider; Doctor
reports them without deleting their stored values.

In trusted-proxy mode, a redacted inline or environment-supplied optional password
does not block proxy authentication. Startup, Doctor, and status warn that local
password fallback is unavailable. Replace or remove the optional password and
restart; Doctor preserves trusted-proxy mode instead of generating a token.

## macOS: `launchctl` env overrides

If you previously ran `launchctl setenv OPENCLAW_GATEWAY_TOKEN ...` (or `...PASSWORD`), that value supplies fallback credentials when local configuration does not supply one. A configured inline credential or active SecretRef takes precedence over its matching environment fallback. A stale fallback can cause persistent "unauthorized" errors when it is selected.

```bash
launchctl getenv OPENCLAW_GATEWAY_TOKEN
launchctl getenv OPENCLAW_GATEWAY_PASSWORD

launchctl unsetenv OPENCLAW_GATEWAY_TOKEN
launchctl unsetenv OPENCLAW_GATEWAY_PASSWORD
```
