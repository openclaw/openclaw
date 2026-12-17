---
summary: "Recover from failed OpenClaw updates in the Control UI or CLI"
read_when:
  - An OpenClaw update failed
  - The Gateway did not report a final update result
title: "Update troubleshooting"
---

Failed updates enter built-in triage after update recovery settles. In an
interactive terminal, OpenClaw shows the selected agent, saved prompt path when
available, and use of your own account/tokens, then asks before launching
[triage](/cli/triage). Only an affirmative Yes proceeds. Enter, `n`, cancellation,
or no answer within 30 seconds skips the launch and preserves diagnostics and
a manual recovery command. Use `openclaw triage --agent codex` to choose another
agent. With `--yes`, `--json`, or no interactive terminal, updates save diagnostics
and never start a repair agent. The output prints the explicit opt-in command
`openclaw triage --run --update-result <path>`. Managed handoffs and foreground
Gateway startup failures also collect diagnostics only. See
[unattended failure diagnostics](/cli/triage#automatic-failure-handoff). The original update failure and exit status remain authoritative;
diagnostics do not turn a failed update into a successful one.

If the update health check emits a complete lint report but does not exit before
its deadline, the failure identifies that completion separately from process
termination. An exited child whose output pipes remain open is reported
separately. Without a complete lint report, a deadline does not establish that
the checks finished. Diagnostic collection does not require inference;
the original update check remains the reported failure.

In the Control UI, a failed attempt opens **Ask OpenClaw** with its recorded
details and asks it to investigate before retrying. A lost connection or
verification timeout is presented as an unknown outcome. The tab remembers the
latest 32 investigated attempt identities, scoped to their Gateway and profile.
Status checks, switching between those scopes, and reloading the same tab do not
automatically send those investigations again. If the browser cannot read or
save that history, the failure details remain visible without an automatic
diagnostic request. Ask OpenClaw manually or run `openclaw triage` on the host.
If the Gateway or agent is
unavailable, use `openclaw triage` on the Gateway host. Automatic diagnosis keeps
your unsent composer draft, including when its conversation session must restart.

**Control UI → Settings → Updates** keeps the latest recorded attempt visible,
including its time, before/after identities, reason code, failing step, and
bounded diagnostic detail. A version or revision verification failure stays
visible when a status check rereads the same attempt. An unknown verification
outcome resolves when the expected version or revision arrives, or when the
same attempt reports its final failure or cancellation. A newer recorded attempt
can also replace it. Intentional cancellations, already-current installs, and
updates still in progress do not start triage.

Below it, **Update history** shows the last 10 runs with their total time and,
when the updater measured it, the Gateway downtime. Select a run to see how long
each phase and step took, its admission checks and, for a failed run, the error
output. When OpenClaw updated but its plugin step failed, the latest run shows
the plugin retry command instead of **Retry update**. **Copy debug report**
shows a redacted Markdown report to review and copy into a bug report. Over
plain `http://` on a LAN, where the browser blocks the clipboard, select the
report text and copy it.

If a package update reports `missing-tool` for npm, the Gateway service may not
see the npm executable your shell uses. Install npm alongside the Node.js
executable in the directory named by the updater, then retry from the Gateway.
You do not need to copy your shell's entire `PATH` into the service.

When a managed-service update cannot hand off to its helper, the saved attempt
includes a bounded failure kind and a next step: runtime or spawn failure,
permission or service refusal, ownership refusal, payload/control-channel
failure, timeout, early helper exit, or preparation failure. If the failure
happens before ownership transfer, the recovery outcome records that the Gateway
kept serving. A transfer error alone does not establish whether the helper
accepted ownership; check `openclaw update status` and
`openclaw gateway status --deep` before retrying.

For a final failed attempt, **Report update failure** is separate from **Retry**
and **Ask OpenClaw**. It previews a bounded report containing the OpenClaw
version, platform, update target, failed phase, sanitized diagnostics, and
verified rollback outcome. The report excludes secrets, tokens, chat content,
raw logs, private absolute paths, and recovery commands. Nothing is submitted
until an identified administrator confirms that preview. Named administrators
receive a prefilled issue to review and submit using their own GitHub account in
their browser. This path never invokes the host's GitHub CLI, including for
authentication or reconciliation. Connecting My GitHub does not grant host-account
publication authority. Only the Gateway owner or an internal system administrator
can authorize the existing host GitHub CLI issue flow. Fallback and pending outcomes retain the sanitized report
locally; a confirmed issue keeps only its durable issue URL. OpenClaw first makes
a silent, read-only request with the active `github.com` account. A missing CLI
or a failed, unavailable, or timed-out authentication check returns a prefilled
issue link without starting issue creation. In the Control UI, an interrupted
preparation for the recorded attempt can be retried after its local reservation
expires. Once issue creation starts, a
timeout, signal, nonzero exit, or malformed response without a verified issue
URL leaves the attempt pending without a replay link, because the issue-creation
outcome may be unknown. The action is tied to one update-attempt identity and
cannot submit that attempt twice; reconnecting or refreshing status never
reports it automatically. A CLI reporting error returns to the explicit action
menu and never starts diagnosis on the user's behalf.

Control UI remediation uses typed product actions only. It leads with an
authenticated Gateway or native action when the connected UI has the required
capability and scope, preserves confirmations for disruptive operations, and
keeps terminal commands as secondary host-side fallbacks. It never parses
localized guidance or executes an arbitrary command string.

## Recover in the Control UI

1. Select **Check status** when the Gateway restarted, disconnected, or did not
   report a final result. This reads `update.status`; it does not start another
   update. Recovery controls stay disabled while the check is pending, and a
   rejected request appears as an error on the page or in the update dialog.
   The dialog shows **Checking status…** while waiting and **Status refreshed.**
   after a successful read, even when the recorded failure has not changed.
   If the Gateway is disconnected, reconnect before checking or retrying.
2. Open **View details** and address the recorded failing step. Diagnostic text
   is bounded and redacted for display; use Gateway logs when more context is
   required.
3. Select **Retry update** only after the cause is resolved. The Control UI uses
   the normal confirmed update flow and states that running sessions are
   interrupted while the Gateway restarts.

The controls require a connected Gateway, support for the corresponding typed
Gateway method, and administrator scope. When those conditions are not met, use
the CLI fallback on the Gateway host.

## Doctor cannot enter maintenance during finalization

When a state lease is lost during Doctor or plugin finalization, update history
and the failure report retain a `lease loss` reason when the database can identify
it: `expired`, `replaced`, or `missing`. Expiry diagnostics include the recorded
deadline, time since expiry, and age of the last heartbeat. A delayed native renewal
timer also reports its measured lateness; a large delay can indicate event-loop
starvation, but does not establish its cause. Replacement owners are redacted.
Heartbeat renewal and verification failures also distinguish `storage-failed`
from `admission-failed`. The heartbeat publishes its first observed cause before
marking itself lost, so Doctor can retain that cause even when synchronous
migration work delays worker message callbacks. This candidate-side diagnostic
repair does not establish why an earlier update lost its lease.
These diagnostics do not change lease duration or ownership checks. If state cannot
be inspected safely, the original generic lease-loss error is preserved.

`finalize:doctor` can report `Doctor could not enter maintenance` when a Gateway
still owns the selected state directory. A starting Gateway and a healthy serving
Gateway retain that ownership for their entire process lifetime; waiting for
readiness does not release the lock. A non-Gateway holder, such as a CLI
command or embedded agent run, gets time to finish first (up to 20 minutes by
default, less on a host whose Doctor runs slowly); Doctor prints its PID and
progress while it waits. The same applies to a process that only has an agent
database open ("An agent database is in use"). An idle CLI process
closes an unused agent database about 30 seconds after its last use; one started
from an older release can keep it open for up to 30 minutes, so stop it first.

Maintenance admission refusals finish the update with a recorded warning when
no data is at risk, including contention from an unknown or non-serving holder.
Repair restores a managed service it stopped before reporting that warning.
Doctor and plugin maintenance remain pending. Resolve the reported ownership or
availability problem, then run `openclaw update repair`. Check
`openclaw update status --json` and `openclaw gateway status --deep` for pending
migrations, the recorded warning, and current health.

Do not delete lock files to force entry. A dead process releases the physical lock,
and lease owners reclaim provably dead identities. A maintenance warning never
authorizes concurrent repair or discards recovery backups. Active migration
writes, unreadable state, incomplete migrations, and unconfirmed subprocess
cleanup retain their failure and recovery guidance.

On Windows, `windows-task-inspection-failed` means OpenClaw could not query
Task Scheduler to verify service absence. Check Task Scheduler availability and
the service account's query permissions, then run `openclaw gateway status --deep`
before retrying. Install failures and update reports include the safe failure
category and, when available, a numeric errno, hexadecimal HRESULT, exit code, or timeout
budget. These facts appear before the recovery guidance so bounded reports retain
them. Preserve those facts when reporting the problem; task definitions and raw
native output are excluded.

## Confirming the Gateway actually stopped

On macOS, checking whether the Gateway has stopped by process name is
unreliable: `pgrep -f` truncates long argument vectors (false negatives) and
can also match unrelated processes (false positives). This was observed on
macOS arm64 hosts; behaviour on other platforms was not tested. Check the
port owner instead.

**Record the PID before you stop the service.** Shutdown closes the listening
socket before the process finishes exiting, so a lookup performed only
afterwards can legitimately return nothing even though the old process is still
alive:

```bash
# 1) BEFORE stopping: capture the PID that owns the port
#    18789 is the default; if this instance uses a different port, substitute it
#    (the startup log line and the gateway config both show the effective value)
lsof -nP -tiTCP:18789 -sTCP:LISTEN   # note this value

# 2) Stop the service, then test whether that exact PID still exists
ps -p <pid> -o pid= >/dev/null 2>&1; echo "rc=$?"
```

Interpret the result, because "process is gone" and "could not check" are
different answers:

| `ps -p <pid> -o pid=` | Meaning |
|---|---|
| rc=0 | Process exists — still running, or still draining |
| rc=1 | No such process — the Gateway has exited |

`ps` reports existence for any user's PID, so rc=1 is a real "gone" answer
rather than a permissions artefact.

If you reach for `kill -0` instead, do not branch on its exit status alone: on
macOS it returns **1 for both** "no such process" and "operation not permitted",
and the accompanying message text differs between shells and `/bin/kill`
(`No such process` vs `no such process`). Use `ps -p`, or parse the message text
explicitly, before concluding the process is gone.

An empty `lsof` result plus `ps -p <pid>` rc=1 means the Gateway is stopped.
During a graceful shutdown the listener may close while in-flight work settles,
so allow a generous margin before concluding that a stop failed, and prefer
stopping while the Gateway is idle.

## Node and global install permissions

An updater containing the completed-journal repair automatically archives a
multiply linked receipt from a completed, verified package update and reports a
warning before continuing. Recovery evidence is preserved, not deleted. Runtime
retention copies owner-private files so their link count and recovery fingerprint
stay unchanged. In-flight recovery still requires a single-link journal; the
completion receipt cannot authorize publication or rollback.

If an older updater or in-flight package recovery reports `nlink=2` (or another value above 1), let updater
workers finish, then run `openclaw doctor --fix` from the affected installation.
Doctor can reclaim an abandoned updater runtime, including one retained in an
npm prefix's `lib/` directory, and release its extra journal link. Then retry
the update. Do not weaken recovery permissions or delete the activation journal;
if Doctor reports a live owner or cannot identify the runtime, follow that
diagnostic before retrying.

If OpenClaw 2026.9.7 or 2026.9.8 reports `Package publication recovery permissions
are unsafe`, Doctor cannot clear it: use the
[manual procedure](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun)
once. OpenClaw 2026.10.5 and later name the rejected object, its mode, and its
link count.

For `node-runtime-preflight`, upgrade the runtime named in the message to a
version satisfying both the candidate's full engine range and the updater's
supported Node range. The suggested version is the lowest supported release in
that intersection. Follow the recovery steps for the detected runtime manager
(nvm, fnm, Volta, or system Node). The next step runs `update` through the
original installation's absolute `openclaw.mjs` launcher using the selected Node.
It does not rely on `openclaw` remaining on PATH after a version-manager switch,
or recommend a global install into an uninspected prefix. Extended-stable recovery
uses `--channel extended-stable` so the resolver selects the supported monthly
release; other package channels retain the inspected version with `--tag`.
An explicit channel switch is included in recovery because the runtime refusal
happens before that preference is saved. If an already-current service is stopped
or its definition cannot be refreshed, have its deployment owner select the
supported Node in that definition before retrying. Switching the shell runtime
does not change a service's pinned Node path.

Keep the same service account, profile, and state/config overrides. Recovery
restores the recorded service selectors, including overrides absent from your
shell; credentials are not included. The ordinary update invocation rechecks
the selected npm prefix and managed service before installation, and retains
the original package owner. Its normal runtime selection, service refresh,
restart, and verification checks apply. Containers redeploy the target image
with the same state/config mounts.

`global-install-foreign-destination` means the package transaction's destination
is foreign or its ownership could not be established. The check uses the resolved
installation target: an existing npm-global installation keeps its own prefix
when nvm, fnm, Homebrew Node, or an operator's npm prefix change selects a different
prefix in the shell. An unrelated installation at that shell prefix does not
block an update to the original installation. pnpm global installations retain
their pnpm owner and do not use this npm destination check.

The actual destination must be empty, or its resolved package path must match
the running installation or selected managed service, with any existing launcher
pointing inside that package. An inaccessible or unreadable destination stops the
update before staging; an unknown destination is never treated as empty. Restore
inspection access or the selected package layout. Ask the deployment owner to
verify unreadable layouts and explicitly select the intended installation.
The saved outcome and public failure report name the destination prefix, package,
launcher, running installation, and classified ownership cause. Public paths
replace your home with `~` and redact other home-directory usernames. `openclaw
update status` and Doctor retain the warning and recovery step. A symlinked prefix
that resolves to the same installation is admitted; spelling alone does not make
a destination foreign. Switch the runtime back and
retry through the retained absolute launcher. Alternatively, with the destination
owner's agreement, explicitly select that installation for the intended service
using a printed `gateway install --force` command when available, then update. This changes
the service binding; it is not permission to overwrite another deployment's
package. A protected service definition uses deployment-owner instructions instead;
`--force` cannot replace a sealed mount. Dry-run returns the same refusal. Recorded attempts remain in update
history and are shown by Doctor. If the active CLI and service point at different
installations, follow [Gateway service recovery](/cli/doctor/recovery#gateway-service-recovery)
to select the intended installation while preserving its state and service account.
An older updater that refuses before staging cannot load a candidate's improved
diagnostics; resolve its prefix mismatch before retrying the update.

If the ranges do not overlap, install a supported Node and select a compatible
OpenClaw target; that candidate cannot run through this updater on a supported
Node release. See [Node.js](/install/node).

For `global-install-permission-denied`, check the named directory and owner.
If you own the directory, the message gives a scoped `chmod u+rwx` command.
For an administrator-owned npm prefix, have that account perform the package
update or grant the intended updater write access. Keep the Gateway's existing
state and configuration; invoking the whole updater with `sudo` can select a
different home and service account. Do not recursively change ownership of a
shared system prefix. A personal install can instead use a
[user-writable npm prefix](/install/node#permission-errors-on-npm-install-g-linux).

Permission errors discovered after admission carry the same reason. The report's
rollback and service-recovery constraints still apply if activation had begun.
Inside a container, the same next action also directs you to pull or build the
target OpenClaw image and redeploy with the same state/config mounts. Package
changes inside a running container are not durable.

### System-scope systemd services

A system-scope Gateway service does not prevent a package update when the
invoking account can write the installation. Both `openclaw update --yes` and
the Gateway update action update the package and record a warning with the
exact operator restart command, such as `sudo systemctl restart
openclaw-gateway.service`. The updater does not stop or restart the system
service and never invokes `sudo`. The running Gateway can exit when it detects
that its installation has been replaced; restart the unit after the update.
Use the unit name printed in your result, including any instance name, then
check `openclaw gateway status --deep`.

If the same Gateway unit exists in both user and system scopes, updates retain
these system-scope restrictions. A differently named Gateway does not create this
conflict. Installation-replacement restarts wait for the helper to confirm updater
and cleanup settlement; an interrupted helper alone does not permit a restart.
Inspect any surviving updater before manually restarting after an interruption.

The restart remains operator-managed even when the updater runs as root:
managed update handoffs own user-scope service supervision and recovery, not
the system service's lifecycle. Pending Doctor or plugin maintenance is recorded
as a warning when it cannot safely run alongside the current Gateway. Run
`openclaw update repair` after resolving the reported maintenance condition.

If the installation is not writable, the update stops before package mutation
with `managed-service-handoff-failed` and prints the exact package-update and
restart commands. Have the installation's owning account run those commands
while preserving the Gateway's service account, state, and configuration.
Do not run the whole updater under a different home or recursively change
ownership of a shared system prefix.

An installed updater that reports `Managed update handoff requires a user-scope
systemd unit` refuses before loading the candidate. A candidate cannot repair
that admission decision. Use the [manual package-manager
procedure](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun)
once, then restart the named system unit; subsequent updates can use the fixed
updater.

## Debug logging blocks the update handoff

With console logging at `debug`, a foreground update can fail with
`managed-service-handoff-failed`; the old Gateway keeps serving, with no data loss.
The installed updater's handoff helper writes a debug log line to its readiness
channel before `READY`, so the handoff is rejected before the new version runs.

Affected **installed** versions:

- Stable: **2026.9.6–2026.9.9** and **2026.10.1–2026.10.5**.
- Extended-stable: **2026.9.33**.
- Prereleases: **2026.10.1-beta.1–2**, **2026.10.5-beta.1–4**, and
  **2026.10.10-beta.1–2**.

For this update, set `logging.consoleLevel` to `"info"` and remove any
`OPENCLAW_LOG_LEVEL=debug` override from the Gateway and update command's
environment. File logging can stay at `logging.level: "debug"`. Run
`openclaw update`, then restore your logging settings. See
[logging configuration](/logging#configuring-logging).

Version **2026.9.5** and versions containing
[#177563](https://github.com/openclaw/openclaw/pull/177563) are not affected.
Updating to a fixed version still needs this workaround when the installed
updater is affected.

## Extended-stable 2026.9.33 to development builds

Direct updates from **2026.9.33** and **2026.9.34** are supported when the target
contains the fingerprint repair in [#184547](https://github.com/openclaw/openclaw/pull/184547)
and artifact-preserving Doctor inspection, starting with the first release
containing both changes. The installed updater does
not need the repair. Candidate Doctor verifies the older physical database
fingerprints, attributes migrations using committed content, and returns receipts
in the older updater's format. Changed data, intervening commits, replaced files,
and tampered backups still refuse automatic restoration.

Older targets can fail activation with
`SQLite migration source changed after update capture` because the updater and
candidate use different fingerprint formats. This error alone does not establish
that another process changed the database. The failed update preserves current
databases and recovery snapshots, but may leave the Gateway stopped with the
candidate package installed.

Before updating, create a
[verified backup](/install/updating#before-updating-create-a-verified-backup),
then stop other OpenClaw processes using the same state. For a target containing
the repair, update directly. If the target predates the repair, use the verified
intermediate path through **2026.10.5**:

```bash
openclaw update --channel stable --tag 2026.10.5
openclaw --version
openclaw gateway stop
openclaw update --channel dev
openclaw gateway start
```

Continue to the development update only after the first update completes and
`openclaw --version` reports `2026.10.5`. Keep the same service account, profile,
and state/configuration paths throughout. Set console logging to `info` for both
updates as described [above](#debug-logging-blocks-the-update-handoff).
The older updater can report that automatic database restoration is unavailable
during the intermediate update; retain your verified backup.

Stop other OpenClaw processes using the same state before the development update.
For a foreground Gateway, use its original terminal or supervisor to stop and
restart it. Custom state/configuration paths can make the updater skip service
management; follow that warning. Doctor reporting `An agent database is in use`
means maintenance was deferred, even if an earlier step completed.

If the direct update has already failed, preserve its snapshots and candidate.
Run `openclaw update repair` and follow its process-ownership instructions before
starting another update. Once the named old updater processes have exited, use
the installed candidate to finish maintenance:

```bash
openclaw doctor --fix
openclaw update repair
openclaw gateway start
openclaw gateway status --deep
```

Do not delete update records, change schema markers, or discard recovery files
to bypass the refusal. The fingerprint incompatibility needs support across
migration and rollback receipts; ignoring the mismatch would lose that protection.

## Candidate migration rehearsal timeouts

Current updaters give snapshot preparation and each candidate check separate
budgets derived from the copied database and plugin sizes. SQLite integrity
checks report their database size, elapsed time, and active phase while running.
A check that exhausts its budget reports
`candidate-migration-rehearsal: <step> exceeded budget after <n> s (<last output>)`.
The last output is an observation, not proof that the check completed. Preserve
that detail when reporting a slow integrity check or migration. An explicit
`--timeout` still controls the candidate check deadline.

The published 2026.9.3 updater shares a five-minute deadline across snapshot
preparation and candidate checks. Increasing `--timeout` cannot extend that cap.
Stopping the Gateway can remove writer contention, but it cannot extend this
deadline or eliminate migration work on the copied databases. Candidate-side
Doctor improvements can reduce that work; they cannot change the installed
updater's deadline.

That release can also report a skipped repair with “could not provide a usable
inference route” after a rehearsal timeout. This comes from a broad error handler
while preparing automatic repair, not from an inference check performed by the
rehearsal. Inspect the original failed step and elapsed time. Current updaters
retain the `candidate-checks-timeout` reason and do not run inference repair for
that failure. If the installed updater cannot finish, use the installation
owner's
[manual package-manager procedure](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun)
with an exact compatible target.

## Published 2026.9.4 on large agent fleets

The published 2026.9.4 updater shares a five-minute deadline across snapshot
preparation and candidate checks. Its failure log tail combines output from
those checks: `Doctor complete.` can belong to the preceding repair pass, even
when lint is the failed step. The elapsed time in the final log line measures
the whole rehearsal; the step duration measures the individual check. A complete
lint JSON report is needed to establish that lint finished before termination.

Published OpenClaw 2026.9.4 can spend many minutes preparing model catalogs and
chat metadata after its HTTP listener binds. In an instrumented 480-agent
control with no update, HTTP checks remained unanswered during 944 seconds of
observation; the Gateway then logged `ready` at 947.5 seconds. Stopping that
instance eventually required systemd's existing 5-minute-30-second stop limit.
These are measurements of one synthetic fixture, not expected startup budgets.

A second, uninstrumented 480-agent control first passed signed Gateway
handshake, serving-build, and health-RPC checks, then lost HTTP responsiveness
without any update. The 25-minute post-readiness control completed; sampled
failures spanned 24 minutes before a final three-minute serving check also
failed. The original PID and installation remained. Shared schema 17, all 481
physical agent databases at schema 19, and config bytes stayed unchanged;
captured state-maintenance leases were empty.

The main thread consumed nearly one CPU core. Logs showed existing scheduled
review attempts, fleet-wide integrity checks, and memory-plugin startup cleanup
errors. This reproduces a published Gateway fleet preparation/background
maintenance availability problem independently of updating. Its exact JavaScript
hot loop remains unprofiled, and the original failed-update run lacked the
live-state evidence needed to exclude an additional state or recovery defect.
A retained package, PID, or `serviceRestartSafe: true` does not establish that
the previous Gateway is serving.
See [the investigation](https://github.com/openclaw/openclaw/issues/151295).

Before recovery, preserve the update report and a
[verified backup](/install/updating/rollback-and-recovery#before-updating-create-a-verified-backup).
Keep the same service account, profile, package manager, and installation prefix.
Have that installation's owner stop the Gateway and other writers before manual
replacement. When the installed updater cannot complete, use the
[manual package-manager procedure](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun)
with an exact target compatible with the retained state. If the retained binary
cannot read the current state, follow
[backup recovery](/install/updating/rollback-and-recovery#downgrade); changing
schema markers or deleting lease rows does not reverse migrations.

Verify the actual serving version/build through an authenticated Gateway RPC
and check `/readyz` before declaring recovery or removing backups. The
plain-start control did not verify these recovery steps or establish that
restarting the same 2026.9.4 fleet resolves the failed-update condition.

## Headless nodes waiting on 2026.9.6

A headless node running published 2026.9.6 with the default plugins prepares an
automatic update but never activates it. Its log shows
`node auto-update <version> is ready; waiting for active work to finish` even
when no commands run. That release's bundled File Transfer plugin does not
report its idle state, and the running node makes the idle decision before any
newer code loads, so a later release cannot repair this automatically.

Update the node once through the normal workflow, then restart it:

```bash
openclaw update
openclaw node restart
```

For a foreground node, stop `openclaw node run` and start it again instead.
Later releases report File Transfer commands as idle between invocations, so
subsequent automatic node updates activate normally.

## Plugin repair warnings

`post-update-plugins` / `plugin-convergence` with
`post-plugin-doctor-execution-failed` can describe a Doctor child failure after
the package was already installed. Updated convergence records that execution
failure as a warning, retains its exit reason and available plugin diagnostics,
and continues to config validation, readiness checks, and Gateway activation.
`openclaw update status` shows the warning even when the update succeeds. A later
failure report keeps it in a separate **Warnings** section.

A throwing plugin config-repair hook leaves that plugin's input unchanged and
names the plugin in its warning. Repair the plugin, then run
`openclaw doctor --fix` or `openclaw update repair`.
A live or unverified Gateway and explicit state-migration or config-write refusals remain blocking. So does a
Doctor child whose shutdown could not be confirmed: it may still write state.
Preserve the backup and resolve that specific refusal before retrying.

Doctor's configured-plugin repair and payload-verification warnings do not block
Gateway readiness. A tracked plugin whose payload is unavailable is marked
unavailable, and its configuration and pending migration inputs stay preserved.
This includes host-link repair failures during updates.
`openclaw update status --json` lists pending plugin migration warnings, and
Doctor reports the affected plugin and repair command. Run `openclaw update repair`,
then `openclaw doctor --fix` to retry after restoring access to the plugin source.

Missing configured `plugins.load.paths` are availability warnings.
The update continues and the Gateway can become ready with the available plugins.
The update report and Doctor lint identify the unavailable path with
`configured-plugin-path-unavailable`.
Permission, I/O, and other filesystem inspection failures use the distinct
`configured-plugin-path-inspection-failed` warning with the original error code
and message. For permission errors, fix permissions on the reported path, then
run `openclaw doctor --fix`; for other failures, resolve the reported filesystem
problem first. Both warnings preserve uninspected configuration and let the update continue.

A load path can contain several plugins or override a bundled plugin, so discovery
cannot infer which settings belong to its missing payload. Doctor preserves
uninspected plugin settings, channel settings, model selections, and load-path
entries instead of treating them as stale or applying another plugin's repair.
Restore the path or correct its `plugins.load.paths` entry, then run
`openclaw doctor --fix` to resume inspection and repair. Other discovery errors
retain their existing diagnostics.

Official version-bound runtime plugins installed through ClawHub use their
declared ClawHub source for the new core release cohort. The released 2026.9.4
catalog omitted that source for Codex. The catalog on main includes it.

### Missing temporary plugin captures

An `ENOENT` path containing `openclaw-plugin-build-` can identify a missing
runtime source capture even when the installed plugin files still exist.
Reloading or replacing that plugin reports the unavailable recovery snapshot
as a warning and loads the installed replacement after normal cleanup.
Run `openclaw plugins reload <id>`, or reinstall the plugin if its installed
payload also needs repair. If replacement fails, the missing previous code
cannot be restored; healthy plugins retain their available recovery snapshots.

Older releases can reject enable, uninstall, and reinstall while trying to copy
that same missing capture. Restart the Gateway through its service owner before
retrying, or upgrade the host. See [plugin source lifetime](/plugins/architecture#runtime-instance-and-source-lifetime).

### Database snapshots under continuous writes

Older updaters can report that a database "did not stabilize after 10" attempts
while the Gateway keeps writing. Current update schema inspection and rehearsal
use a consistent SQLite online backup. Rehearsal progress records copied pages,
bytes, and elapsed time in the update ledger.

This cannot retrofit the installed 2026.9.5 driver. For that hop, stop the service
through its service owner, run `openclaw update` from a separate terminal, then
start the service. On a Linux user service, stop it with
`systemctl --user stop openclaw-gateway.service`. If service shutdown itself
hangs, treat that as a separate shutdown problem; do not start a second updater.

### Snapshot parse errors from 2026.9.5 and 2026.9.6

An update started from 2026.9.5 or 2026.9.6 can stop with a message such as
`Update state snapshot failed (exit): Assigning to rvalue (308:4)`. The installed
updater could not parse valid JavaScript that assigns to `import.meta.url` in a
plugin's dependency, for example `@jsquash/png` or `@jsquash/avif`. The fix is in
the target release, but the installed updater runs this check before the target
starts. Disable the plugin for this one update:

```bash
openclaw plugins disable <id>
openclaw update
openclaw plugins enable <id>
```

Updates from the fixed release onward inspect these plugins normally.

The 2026.9.5 updater can also report `Cannot use 'import.meta' outside a module`
for ESM plugins, including bundles using `import.meta.dir`. Use the same temporary
disable/update/enable sequence: a new candidate cannot replace the parser already
running in the installed updater. Version 2026.9.6 admits retained `import.meta`
syntax. Current snapshot inventory also records unparseable entries as named
plugin warnings instead of aborting the snapshot.

If `candidate-snapshot-failed` lists Workboard card-child rows referencing missing
`workboard_cards`, stop the Gateway, run `openclaw doctor --fix` with Workboard
enabled on a build with the [Workboard repair](/reference/database-schemas/integrity-and-recovery#workboard-orphaned-card-rows), then retry the update.

### Windows candidate snapshot fails with `mkdir ENOENT`

Older Windows updaters, including 2026.9.4, can fail during the candidate
snapshot with `mkdir ENOENT` and a `?\` segment inside the snapshot path.
The installed updater takes this snapshot before the target release starts.
Follow the [manual package-manager procedure](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun)
once to install a compatible release with the fix, first shipped in 2026.9.5.

### Snapshot cleanup could not be confirmed

An update can stop with `Update snapshot cleanup could not be confirmed` (reason
`candidate-snapshot-failed`) when plugin work started for the candidate snapshot
does not finish in time. The installed updater runs this step, so retrying the
same update repeats it, and `openclaw update repair` cannot finish a snapshot
that never completed. Install the target once with the
[manual npm, pnpm, or bun procedure](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun).
Include `openclaw update
status --json` (with the nested `cause`) when you report it.

### Large model-catalog temporary directories

Older releases can retain several complete plugin copies inside
`openclaw-model-catalog-*` directories. A scan of only top-level
`openclaw-plugin-build-*` paths misses those nested copies. Current catalog
workers reuse the selected runtime capture for provider discovery and remove
their scratch tree when its owner retires.

Upgrade the host, then run `openclaw doctor` to inspect legacy captures.
On Linux and macOS, `openclaw doctor --fix` removes whole legacy catalog trees only during maintenance
when no other OpenClaw process is running. Do not delete captures based on their
age or absence from open-file or memory-map lists: an idle owner can still need
them. Modern captures use SQLite custody to prove retirement. See
[plugin source lifetime](/plugins/architecture#runtime-instance-and-source-lifetime).

Unrelated Node services running `node dist/index.js` do not count as OpenClaw
owners. Doctor resolves generic entrypoints against their installation's package
identity and honors OpenClaw service markers. If a live PID cannot be classified,
Doctor preserves the captures and reports that PID and the inspection failure
(including a missing or unreadable package manifest);
this remains a maintenance warning and does not fail the update. Retry
`openclaw doctor --fix` after resolving the reported inspection problem.
On macOS, unreadable arguments from a process owned by another UID do not block
cleanup; Doctor records that exclusion once at debug level. Unreadable arguments
from the same UID, or an unknown UID, still preserve legacy captures. Doctor also
preserves legacy capture roots owned by another UID, including in privileged runs. Managed
native captures use their recorded custody and installed-index references rather
than the host process census, as they do during startup cleanup.
Windows host-wide legacy capture cleanup remains report-only.

## Reason codes

- `dirty`, `no-upstream`: repair the source checkout before retrying.
- `runtime-artifact-publication`: the affected Gateway is running or cannot be
  verified offline. Inspect `openclaw gateway status --deep`, stop it through its
  service owner, and retry. On macOS, a loaded LaunchAgent can respawn even when
  disabled and temporarily has no PID; `openclaw gateway stop` unloads it.
  When the update names another Gateway that still uses this installation, that
  is a second profile's Gateway on the same install, such as a
  [rescue bot](/gateway/multiple-gateways#updating-with-a-rescue-bot). Stop it with
  `openclaw --profile <name> gateway stop` (add `--force` from a non-interactive
  shell), retry the update, run `openclaw --profile <name> doctor --fix`, then
  start it again. The updater does not stop or restart another profile's Gateway.
  On Linux, source builds use loaded command locations to prove that their
  output paths are physically separate from managed Gateways without reading
  those services’ environment files. Overlapping or unverified locations retain
  the full inspection and offline-owner checks; changing service-file permissions
  is not a build prerequisite for a positively separate checkout.
- `update-ledger-busy`: another process held the state database's write lock
  beyond the update step budget. The command exited successfully without admitting
  a run and left previous history intact. Retry once the Gateway's writes settle.
  The update command's JSON output contains the deferred note;
  `openclaw update status --json` shows the previous recorded run.
  If required finalization after a core update is deferred, its child exits
  nonzero so existing parents cannot mistake it for completed plugin convergence.
  Updated Gateways record the skipped reason and do not restart; retrying the
  update runs finalization again, including when the core is already current.
- `plugin-target-unavailable`: an enabled configured npm plugin has no resolvable
  target for the selected core, or its registry metadata could not be read. The
  refusal identifies the plugin, package target, and registry error before the
  serving Gateway stops or the core package changes. Retry after publication or
  registry recovery, use `openclaw update --tag <older-version>`, or disable the
  affected plugin and retry. If the core version is unknown, select an exact
  registry version. Extended-stable rejects `--tag`; retry later or explicitly
  switch channels. `--dry-run` performs the same availability check.
- `preflight-insufficient-space`: free space on the filesystems containing
  preflight staging (the checkout's `.artifacts` area on POSIX) and the
  package-manager store, then retry. The updater stops on
  confirmed ENOSPC instead of trying older commits; it does not delete shared
  package-manager stores. See [Git checkout flow](/cli/update#git-checkout-flow)
  for staging placement and the older published-updater limitation.
- `preflight-local-replay-conflict`: a local commit on a dev checkout conflicts
  with every update candidate that was tried. The failed replay names the local
  commit and the conflicted paths. Rebase the local
  commits onto the update target and resolve those paths, or drop the commits,
  then retry. For linear replay the updater skips older candidates whose content
  at the conflicted paths is unchanged and still tries any candidate that
  differs there. When replaying a local merge, it tries the older candidates
  because their merge bases can differ.
- `deps-install-failed`, `build-failed`, `ui-build-failed`: inspect the failing
  step, fix the dependency or build error, then retry.
- `global-install-failed`: the package-manager install, staging, verification,
  or launcher swap exited nonzero. The updater then attempts rollback. The
  generated report's `Rollback outcome` line and `openclaw update status`
  record whether the previous install was restored and is safe to restart.
  `openclaw gateway status --deep` shows what is serving; confirm both before
  assuming the previous version runs. Current failure reports retain sanitized
  npm error lines and codes while redacting commands and private paths. The failing step's bounded stderr tail
  is kept in the durable run record and in the update-failure context saved
  under `logs/support/` in the state directory. Two causes belong to the
  published 2026.9.3 and 2026.9.4 updaters, and a later release cannot rescue
  the updater already installed: on macOS, `Package rollback launcher backup
  changed` when the updater's umask differs from the installed launcher's
  permissions, and on busy hosts or slow disks a 30-second baseline package
  fingerprint timeout reported as a changed package tree. Retrying with the
  same installed updater can repeat them. Install the target once with the
  [manual package-manager procedure](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun).
  This manual install bypasses the installed updater once. Releases 2026.9.5 and later contain both
  fixes, so later `openclaw update` runs use the repaired updater.
  Other causes show the package manager's error:
  `EACCES`, `EPERM`, or a prefix mismatch mean the global prefix is custom or
  not writable by the invoking user; fix ownership and permissions, then retry.
  Re-run the [installer](/install/installer) if the package install is
  incomplete.
- `ETARGET`, `E404`, or `EINTEGRITY` during `package-install`: the report names
  the npm error code and the dependency when npm supplies a registry spec.
  Current updaters retry named dependency failures once with npm's `--prefer-online`
  or Bun's `--no-cache` (pnpm has no equivalent forced metadata refresh);
  a successful retry records a stale-cache repair warning. An unavailable
  OpenClaw target is left to target resolution. If `ETARGET` or `E404` persists,
  run `npm cache verify`, check the configured registry or mirror, and run
  `npm view <spec> version` with the reported spec before retrying. A candidate
  cannot repair this behavior in an older installed updater; use the
  [manual install procedure](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun)
  once to obtain the repaired updater.
- `runtime-verification-failed` near 300 seconds at `candidate gateway canary`
  when updating from 2026.9.4: the installed updater shares that deadline across
  the snapshot and candidate checks, even with a larger `--timeout`. The elapsed
  failure duration is not Gateway startup time alone. Use the same
  [manual package-manager procedure](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun).
  See
  [#144858](https://github.com/openclaw/openclaw/issues/144858) and
  [#154381](https://github.com/openclaw/openclaw/issues/154381).
- `Plugin dependency <name> is unresolvable inside the temporary update copy`:
  an undeclared optional package was found only above the rehearsal directory.
  Update inspection ignores that ancestor package and continues with a warning;
  declared dependencies and links escaping the copy still fail containment.
  After two identical candidate Doctor failures for the same version, automatic
  updates pause before starting another rehearsal. Inspect the recorded failure
  with `openclaw update status --json`, fix its cause, and run `openclaw update`
  to retry. A new candidate version also clears the pause.
- `doctor-failed`: run `openclaw doctor` on the Gateway host, resolve its
  findings, then retry. See [Doctor](/cli/doctor) for the check list and
  `--fix` behavior.
- `restart-disabled`, `restart-unavailable`: restore a supported supervisor or
  enable Gateway restarts before retrying.
- `restart-unhealthy`, `restart-revision-mismatch`,
  `restart-revision-unavailable`: inspect Gateway service health and its install
  root before retrying.
- `managed-service-handoff-*`: check status first. If the handoff stopped, use
  the CLI on the Gateway host to preserve the full diagnostic output.

Unknown reason codes remain visible. Check the Gateway logs before retrying.

## Retained legacy session history

Invalid entries in a legacy `sessions.json` and malformed JSONL transcripts do
not fail an update when Doctor can verify the imported SQLite state and retain
the originals. Doctor skips entries without a valid session ID and imports the
readable transcript prefix. It reports the file and reason as warnings in its
migration report and in `openclaw update status --json`, including updates started
by older releases that cannot record Doctor warnings themselves.

While a plugin migration is pending, the original files stay in place with a
verified import receipt. Repeated Doctor repairs preserve current SQLite edits
and deletions. After plugin migration finishes, damaged originals remain in the
protected migration archive for manual recovery; update cleanup cannot discard
them as fully imported history.

Preserve the named files and your pre-update backup. Inspect them with
`openclaw doctor --session-sqlite dry-run --session-sqlite-all-agents --json`.
Do not overwrite receipt-bound originals to repair them. Changed or newly
appeared transcripts can contain history absent from SQLite and still block
readiness. Check `openclaw update status --json`, stop the Gateway, and run
`openclaw doctor --session-sqlite recover --session-sqlite-all-agents` before
retrying. See [session recovery](/cli/doctor/sqlite-maintenance).

## CLI fallback

Run these commands on the Gateway host, not on the computer that merely has the
Control UI open:

```bash
openclaw update status --json
openclaw triage
```

Use `openclaw update --dry-run` to preview a new attempt. If a package update
failed after installation began, follow the installer recovery steps in
[Updating](/install/updating#alternative-re-run-the-installer).

If the installed CLI is damaged or the filesystem cannot write diagnostics,
automatic triage reports that failure and preserves the original update error.
Repair the installed command, then run `openclaw triage`. Managed updates retain
their detached helper log even when the Gateway cannot start; the recorded
outcome points to the available diagnostics or the failed collection attempt.
Restart notices summarize the diagnostic outcome. Saved artifact paths and exact,
installation-specific recovery commands remain in the host command output or
managed update helper log rather than the notice sent to an agent or channel.

If the updater crashes or is killed after the Gateway stops, the Gateway stays
stopped unless the updater completed and verified recovery. Inspect
`openclaw gateway status --deep`, repair the reported dependency or installation
failure, and rerun `openclaw update`. A failed Git dependency install restores
and rebuilds the previous runtime before allowing an automatic restart. Restarts
after verified recovery still check the installed configuration, service ownership,
and Gateway health.

## Rollback boundary

Do not restore state as the first response to an update failure. First reinstall
known-good code while preserving current state. Restore a verified pre-update
state snapshot only when older code cannot read the current config or database.
See [Rollback](/install/updating#rollback).

## Support diagnostics

Collect the following without posting credentials, raw config, or unredacted
process output:

- OpenClaw version and install type;
- update timestamp, target, phase, and reason code from Settings → Updates;
- the bounded failure detail shown by **View details**;
- `openclaw update status --json`;
- `openclaw gateway status --deep --json`;
- relevant redacted Gateway log lines.
