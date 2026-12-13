---
summary: "Recovering from a failed `openclaw update`, plus the `update repair` and `update cleanup` subcommands"
read_when:
  - An update or repair failed and you need a working install back
  - You are running `openclaw update repair` and need its flags or exit codes
  - You want to inspect or retire migration recovery originals after an update
title: "Update repair and recovery"
sidebarTitle: "Repair and recovery"
---

What happens when an update fails, and the subcommands that finish the job. Part of the [`openclaw update`](/cli/update) reference.

## Recover a failed update

After a failed interactive update or repair, OpenClaw finishes cleanup and offers
**Diagnose update failure**, **Report update failure**, or **Exit**. Reporting
previews the sanitized issue body and requires separate confirmation.

If a Git update reports `fetch-failed` with `outputLimitExceeded: true` at
`git-update-history`, see the [affected releases and one-time Git recovery procedure](/install/updating/update-methods#git-update-fails-at-git-update-history).

Unexpected exceptions retain the known update mode, resolved target, failed step,
and any recorded recovery outcome. Reports include a bounded, redacted error code
or name and first message line through the same diagnostics as failed commands;
unrecognized private text and stack traces are excluded from the public preview.
Git preflight cleanup continues if its progress history cannot be recorded. The
direct result retains a reporting warning; if the update was already failing,
its exception retains both the original failure and the reporting failure. A
reporting warning alone does not mean runtime verification failed. Uncertain
command cleanup still preserves the temporary artifacts and blocks recovery.

Choosing **Diagnose update failure** opens [Triage](/cli/triage), which starts the
first directly launchable coding agent on `PATH`, in this order: Claude Code,
Codex, OpenCode, then Pi. It passes the captured update failure directly and leaves
fresh Doctor checks and diagnostics collection to the agent, so a broken installation does
not delay the handoff. The agent keeps its existing authentication, sandbox, and
approval settings.

The agent starts in the operator's original working directory, or their OS home
if that directory is no longer accessible. The failed installation's resolved
state, config, and default workspace paths remain pinned for the repair.

A verified rollback leaves the previous generation running. The interactive menu
selects **Exit** by default; declining or cancelling keeps the failed update's
nonzero exit status. After a verified rollback, `--json`, `--yes`, non-interactive,
and managed-service handoff runs do not prompt or collect automatic diagnostics.

For failures without a verified rollback, updates using `--yes`, `--json`, or a
non-interactive session (including piped input or output) collect diagnostics
and print handoff commands without starting an external coding agent. Eligible
failures can start [post-failure triage](/install/updating#unattended-repair-on-your-own-inference)
on configured inference after update ownership and service compensation settle. With `--json`, triage output goes to stderr so stdout retains
the original update result. Diagnostic collection failures never hide the update
failure.

For a background or Control UI failure, use the installation-specific command
printed on the Gateway host. Printed commands use PowerShell on Windows and
POSIX shells on macOS, Linux, and WSL. When running triage manually, keep the same
profile and state/config overrides:

```bash
openclaw triage
openclaw triage --agent codex
```

Use `openclaw triage --non-interactive` to collect diagnostics without starting
an agent. Add `--update-result <path>` to include a saved update-failure artifact.

OpenClaw retains the selected update target and candidate admission result.
Concurrent edits to configuration, included files, or the stored update channel
do not reselect the target or restart candidate validation. Activation-time
configuration and schema checks, and config-write conflict checks, still apply.
Avoid editing configuration during an update; if a later edit causes startup to
fail, correct it or run `openclaw doctor` before restarting. A candidate that
rejects the selected configuration still fails validation.

Validation failures leave the serving Gateway untouched. If stopping the managed
service unloads it and then fails before activation, OpenClaw attempts to restore
the verified original runtime after rechecking service ownership. After activation, a
failed verification can [restore the previous package](/cli/update/how-updates-run#validation-and-activation)
when database schemas are unchanged and the config file still matches the
candidate’s activation Doctor output. Preserve migrated state and
history; replacing the code alone cannot undo a migration. The original
failed update still exits nonzero after the agent finishes, even if the repair
succeeds.

On Linux, systemd can unload an inactive unit after the updater stops it. The
owning updater reloads that unit's metadata when rechecking admission, retaining
the original manager and service identity. This does not start the service or
rewrite its definition. A later refusal still uses the recorded stop to restore
the previous Gateway; a service that was already stopped remains stopped.

If service inspection times out, repair names the stalled probe or inspection
phase. An unavailable manager does not mean the Gateway was started manually.
Repair reports any verified Gateway owner and known service definition, leaves
that definition unchanged, and keeps Doctor and plugin maintenance pending when
the Gateway still owns the state. Stop the managed Gateway with
`openclaw gateway stop --force` (or `systemctl --user stop openclaw-gateway` for the default
systemd user service), then run `openclaw update repair` again. Keep the same
profile and state-directory overrides for both commands.

Run `openclaw update repair` from a terminal outside the Gateway process tree,
not through the Gateway agent's exec tool: stopping that service would kill the
repair command. A refused repair keeps its managed-service reason (for example,
`inside-gateway-process-tree`) in update history, failure reports, and
`openclaw update status --json`. Update-failure notices remind the agent that
stop-requiring repair needs an external terminal. The refusal still exits nonzero;
it does not mean Doctor attempted a repair or stopped the Gateway.

On macOS, a failed LaunchAgent state probe is recorded as a failed recovery
attempt with its reason. OpenClaw leaves the service definition unchanged and
prints `LaunchAgent state could not be inspected`. Run
`openclaw gateway status --deep` to inspect the service before retrying recovery.

An already-current installation can still need plugin maintenance. If the update
parks its Gateway for Doctor and a maintenance step is refused, recovery uses
the current run's latest stop and restarts the installed package after Doctor's
writers settle. It records the observed recovery outcome while preserving the
failed update result. Earlier runs' stop receipts never authorize that restart;
operator-stopped services and explicit data-risk refusals remain stopped.
After finalization, `openclaw update repair` starts and verifies a managed Gateway
whose pending stop is recorded by the update. A Gateway stopped by the operator
stays stopped. If recovery is refused or fails, repair names the reason and
`openclaw gateway start` as the manual next step after resolving it; a successful
automatic restart does not emit that warning. A recorded data risk is verified
first; see [Recorded data risk](#recorded-data-risk).
If finalization succeeds but the service is absent or its ownership cannot be
verified, repair completes with manual-start guidance instead of failing the
completed maintenance. Interrupted handoff recovery checks the pending stop
before recovery and again before starting the service, preserving a later
operator stop. If post-core repair migrates state and then fails, the verified
installed runtime records the terminal failure rather than the staged old writer.
Normal Doctor exits do not require a separate process-settlement receipt. On
Windows, recovery restores the suspended Scheduled Task before restarting the
Gateway, while preserving the failed Doctor check IDs in the update report.
This recovery behavior requires the installed updater to contain the fix.

After activation succeeds, a failure to read or publish update reporting leaves
the updated installation in place. Reporting failures do not trigger package
rollback. The command still exits nonzero when required finalization cannot
complete; follow its recovery guidance after the owning updater exits. If update
history already records success, a later result-publication error is a warning
and the command exits successfully without offering recovery.

Repair warns when configured channel accounts remain stopped or suppressed,
including accounts other than the default. Run `openclaw health --json` to inspect
them. These warnings do not make a verified Gateway recovery fail, start stopped
channels, or disable the crash-loop breaker.

Activation Doctor rechecks the chat requester's authority inside its own live
maintenance scope. This lets it read authorization policy while the state database
is offline for repair, without granting access to unrelated operations. The
candidate supplies this repair even when an older updater launches Doctor.

Git updaters with database rollback support snapshot the stopped installation's
databases before activation Doctor. If Doctor fails, verified snapshots restore
the pre-migration state before the previous source, runtime, configuration, and
managed Gateway are restored. Doctor records its admitted and settled database
generations against that backup, so its own migration does not prevent rollback.
Later operator or runtime writes prevent destructive restoration: the updater
preserves them, restarts and verifies the Gateway on the migrated installation,
and reports the refusal with the next Doctor command. Lost ownership still
prevents unauthorized effects and retains the recovery artifacts. This rollback support
belongs to the installed updater; a new candidate cannot add it to an older
updater already running.

Dry runs and commands rejected by the initial argument, external-supervisor,
state-store ownership, handoff identity, or immutable-config checks do not
collect diagnostics or start an agent. Once those checks pass, failed metadata,
schema, runtime, and managed-service checks use the failure actions above even
when installation is blocked. This includes an update that cannot safely stop
its parent Gateway process. Diagnosis preserves that refusal: it does not stop the
Gateway, retry the update, or bypass safety checks. See
[Update troubleshooting](/install/update-troubleshooting).

### Original state captures

At a fresh direct CLI update's first state change, the installed updater attempts to
retain the original config, its includes, local databases, and declared plugin
migration resources. For a real update that point is activation, or a handoff of the
update to the running Gateway. An already-current core copies only when it repairs
something: before a legacy config repair, before writing a changed update channel,
before handing post-core work to a fresh process, or before the fresh Doctor that follows
a changed plugin. An already-current update that changes none of these, and an update
refused before it changes anything, copy nothing. A profile without a state database yet
records that absence before its first update writes history. The capture stays beside the selected state directory in
`<state-directory>.update-captures/<run-id>`. Doctor continuations keep the same
capture; they do not replace it with already migrated state. State-directory
relocation leaves its original location and recorded paths intact.
Each database copy is one coherent SQLite image, so a Gateway that keeps committing
during capture, as its owner lease does every 30 seconds, leaves the copy valid.
Continuation verifies the recorded live updater's process identity and ancestry;
unreadable supervisors above that updater do not prevent its Doctor from reusing the capture.
If ancestry cannot be verified through the live updater, Doctor defers maintenance
with a warning and directs you to `openclaw update repair`. A verified update
stays installed; this process-inspection failure does not trigger rollback.
Inherited control-plane and managed-helper runs retain their existing capture
behavior. Standalone `doctor --fix` preserves a separate pre-repair copy; that
copy does not replace an earlier update's originals. Before allocating another
standalone copy, Doctor can reuse its newest sealed standalone capture after
verifying every retained file and comparing the complete current config/includes,
database ownership and discovery, declared plugin resources, directory contents,
links, missing paths, permissions, and file digests. It first compares the recorded
kinds, permissions and sizes with the current files, then every SQLite page after the
first with the retained image (except FULL auto-vacuum databases, whose image may differ
there). A difference, such as rows the Gateway wrote since the capture, skips that
verification and takes a fresh capture directly. Timestamps alone never prove
that the source is unchanged. SQLite reuse requires exact consolidated bytes and
no nonempty WAL or rollback journal. Doctor uses the same private snapshot producer
as fresh capture and compares each image's complete digest, including normalized
WAL-mode headers; it never ignores header fields or compares only rows. The temporary
images are removed after comparison. PostgreSQL, unknown plugin coverage, incomplete
inventories, and failed comparisons fall back to the existing fresh-capture path.
Large payloads are streamed with a size-aware comparison allowance; an exhausted
comparison budget is not an update failure. `--full-integrity-check` takes a fresh
capture rather than substituting prior integrity evidence.

The capture boundary still precedes repair discovery. A run with no reported
repairs can still create a capture, because discovery and repair bookkeeping can
change persisted state. When a fresh copy is needed, standalone `doctor --fix`
snapshots databases under its own maintenance custody with a single isolated backup worker.
Shared database families larger than 64 MiB keep discovery copies in an isolated process
so a slow copy does not block Doctor's main thread from processing cancellation.
Standalone Doctor keeps only its newest sealed capture, whatever its age. Each
successful standalone `doctor --fix` capture retires older eligible copies and names
each removal in the debug log (`openclaw --log-level debug doctor --fix`). Manual
recovery from an earlier Doctor repair can therefore start only from that newest copy.
Incomplete captures, active recovery references, and real update captures stay protected;
unreadable role or recovery records also prevent retirement. Take a verified backup
when you need a long-term copy. Review and retire superseded captures with
[`openclaw update cleanup`](#update-cleanup).

If a fresh standalone capture fails before publishing its final manifest, Doctor
removes that attempt's incomplete copy after owned work settles, while it retains
live maintenance custody. Existing sealed copies and attempts with uncertain work,
publication, or ownership remain protected.

On Linux filesystems that reject native no-replace rename, fs-safe uses exclusive
hard-link publication followed by source removal in native `auto` mode. Existing
captures are never overwritten; native `require` mode still refuses unsupported
publication. If publication stops with both names present, OpenClaw retains the
capture as incomplete evidence. A remaining `manifest.json.partial` prevents
reuse or automatic retirement even when `manifest.json` contains complete JSON.
Keep both names for manual inspection; their presence does not authorize restoration.

These captures are evidence for manual recovery. A verified database image may be
older than its live source by the time the capture is sealed; later writes do not
invalidate those chosen bytes or authorize restoring them over current data.
The backup's existing database warnings remain available when a stable source
generation could not be recorded. Unsafe source acquisition or file changes during
copying can still leave a capture incomplete. Capture is best effort: when it fails,
the update reports **NO ORIGINAL-STATE SNAPSHOT** in its warning, retains the
warning in JSON and the update run record, names the step and source paths that
failed, and proceeds.
If measured free space is insufficient, the warning explicitly says **this update
has no original-state snapshot to restore from**, with needed and available bytes.
The same warning is retained in JSON and the update run record. The update does
not delete older copies to make room and does not fail solely because this
optional capture could not be made.
Database rollback uses the pre-migration snapshots the update takes after the
Gateway stops, described in
[Recovery limits](/cli/update/how-updates-run#recovery-limits).
The set is not an atomic snapshot across active stores. Missing,
unreadable, or incomplete captures do not establish a safe
rollback point. The updater process keeps optional debug-proxy persistence
disabled because its update history can use an older database schema. Doctor
can resume capture after preserving the originals and admitting the repaired
schema. A successful update that skips Doctor can therefore leave local HTTP
tracing disabled for that invocation.
Direct updates, including `--dry-run`, report this limitation when debug capture
is enabled.

Use `openclaw update status --json` to inspect retained evidence. Runtime rollback
does not prove that an earlier original capture was restored. Status reports that
capture as restored only when the restoration evidence identifies its manifest.
Standalone Doctor copies appear as `manual`; their presence does not record a
successful or failed repair. An unfinished capture appears as `incomplete`
alongside valid captures, with its directory and no sealed manifest reference.
Discovery recognizes capture directories by their `.openclaw-private-update-capture`
marker; unrelated files and unmarked directories do not hide retained captures.
Keep current data and inspect the originals before attempting restoration.
Older installed updaters may not preserve or forward an original capture; a
newer Doctor reports that limitation instead of treating current bytes as the
pre-update state. If capture discovery cannot verify an older driver's history,
Doctor warns and continues repairs under its existing maintenance and update
ownership. Required migration backups still apply.
Take a [verified backup](/install/updating/rollback-and-recovery#before-updating-create-a-verified-backup)
before an upgrade when you need a complete recovery copy.

#### Inspect migration preservation

When both the original and post-migration state have sealed recovery captures,
compare them without opening live databases:

```bash
openclaw database verify-preservation /path/to/original/manifest.json /path/to/candidate/manifest.json \
  --original-sha256 <recorded-original-manifest-sha256> \
  --candidate-sha256 <candidate-manifest-sha256> --json
```

Use the original digest recorded before migration. The command verifies each
capture's manifest and payload hashes, then derives versioned semantic witnesses
from the original inventory. A fresh capture cannot replace that original
reference. Retained captures must remain at their recorded locations.

The first projection supports agent schemas 24 and 25, the current shared-state
schema, and unchanged declared plugin SQLite stores. The 24-to-25 transition
allows the migration owner's validation queue, canonical receipt, and schema
metadata changes; session generations, retained transcript bytes, snapshots, and
plugin rows must survive. Retained schema objects, row identities, SQLite
application IDs, and file modes are included. Other transitions fail as unsupported.
Shared registry version and observation fields may refresh only for those exact
agent stores after their content and target schema have been verified; registration
identity and unrelated rows remain exact.
Recorded file symlinks are resolved from the sealed inventory. The existing
capture format does not retain external parent-directory alias mappings;
inspection refuses those bindings rather than guessing from today's filesystem.
Protected files remain byte-exact. Unchanged missing resources and classified history gaps
produce `preserved-with-warnings`; changed or unreadable evidence exits nonzero.

This is an explicit cold inspection, with at most 4096 resources and 512 tables
per database. It streams all retained rows and may take time on large captures.
It creates no new backup or witness store and does not authorize migration,
rollback, startup, or activation. Updates retain their existing safety gates;
automatic migration acceptance is a separate integration.

### Interrupted during an update

A signal such as Ctrl-C or `SIGTERM` during `activating`, `restarting` or
`verifying` stops the updater's forward work right away, including its readiness
wait. The updater then recovers and reports the interruption before it exits. An
update that has not finished activating rolls back and restarts the previous
Gateway; a Gateway that already came up on the new version stays running.

If the updater itself is killed, `openclaw update repair` restarts the Gateway the
update stopped. It may first report that state is undergoing offline maintenance
while a surviving Doctor process finishes; retry when that process exits. Run
`openclaw update status`, then `openclaw update repair` for any recovery that
remains pending.

The next `openclaw update` settles the plugin recovery a killed command-line
update reserved, and continues without a repair. On a source checkout this
needs the checkout unchanged since that update installed its build: the same
commit, no local changes, and the same build. When the killed update had
replaced the installed version without confirming it, had begun rolling back on
it, or left the Gateway stopped, the update first finishes that version the way
`openclaw update repair` does: Doctor, plugin convergence, and a Gateway restart.
That work is recorded on its own repair run, and the update's history names it.
A stopped Gateway is restarted only when the update would restart it anyway.
The update refuses and names the command to run, in most cases
`openclaw update repair`, when the update ran with `--no-restart` and the
Gateway is still stopped, when finishing the installed version fails, when the
Gateway started that update, when an update may still be running, or when the
update lease store no longer holds that update's lease. A source checkout also
refuses when the build that update installed has the same version and build ID
as the build it replaced. After a restart cleared that store, the update still
settles the recovery on Linux and macOS hosts when the killed update recorded
that it ran in an earlier boot of the same machine. Windows, containers, and
updates killed while running an older version keep the refusal. See
[how updates run](/cli/update/how-updates-run#replacing-the-package-directory).

### Agent schema markers disagree

`Agent schema markers disagree for <path>` means the agent database's SQLite
`user_version` and its ownership metadata's `schema_version` disagree. OpenClaw
refuses migration because neither marker alone proves which data conversions ran.
`openclaw doctor --fix` cannot safely reconcile this state.

Do not edit either marker by hand to bypass the refusal.

1. Stop the Gateway through its service owner. Preserve the whole state directory,
   including the database at the reported path and its SQLite sidecars (`-wal`,
   `-shm`, and `-journal`, if present); keep the original files untouched.
2. If you have a verified backup from before the disagreement, restore it into a
   fresh directory:

   ```bash
   openclaw backup restore <archive.tar.gz> --target <fresh-directory>
   ```

   Follow [Restore a full archive](/install/backups#restore-a-full-archive)
   before activating the restored state. Restoring an older backup does not
   preserve changes made after that backup.

3. Without a verified backup, [get support](/help/support). Collect the reported
   database path, the full refusal text, and the output (or failure) of
   `openclaw status --json` using the same profile and state/config overrides.
   Keep the database file untouched for recovery; do not upload it publicly.
   Review status output for private details before sharing it.

### Interrupted state restore

Update commands, including `update repair`, refuse with
`Interrupted shared-database publication left <path>` when a
`.openclaw-restore-<id>-<n>` directory sits beside the shared state database. A
state restore moved the original database into that directory and stopped before
publishing its replacement, so the directory may hold the only copy of your
original state. OpenClaw does not resume or finish this restore automatically,
and every update command stays read-only so nothing replaces or retires that copy.

Do not delete, rename, or move the directory. To continue:

1. Stop the Gateway through its service owner and copy the whole state directory,
   including the `.openclaw-restore-*` directory, to a safe location.
2. If you have a verified backup, restore it into a fresh directory with
   `openclaw backup restore <archive.tar.gz> --target <fresh-directory>` and
   activate it as described in [Restore a full archive](/install/backups#restore-a-full-archive).
3. Without a verified backup, keep the copy and [get support](/help/support).
   Include the refusal text and a listing of the directory, not database contents.

### Retained updater runtime

An update can retain its running code in an `openclaw-update-runtime-*` directory
beside the installation or in the system temporary directory. The updater settles
its workers after success, failure, an exception, or `SIGINT`/`SIGTERM`, including
failures while reporting the outcome. Complete projections record
`Runtime retained at <path>: <reason>` for the next eligible update or Doctor
cleanup, so recursive deletion does not delay command exit. Each runtime records
the update process that created it in `owner.json`; cleanup removes the runtime
once that process has exited and no running process points into the directory
([Doctor checks](/cli/doctor/checks)). On a prepared-release install,
`openclaw update` runs this cleanup in its own process before the update starts, and its
outcome never changes the update's. With a `--timeout` under 20 minutes it skips the
cleanup, because the process census cannot be interrupted. The Gateway's `update.run` and automatic updates do
not run it: the process census would block the serving Gateway, and for a runtime without
`owner.json` it cannot tell the requesting `openclaw update` from an older updater still
using it. Inside a container, cleanup keeps runtimes and says so, because host processes
are not visible. Updaters through 2026.11.10 write no `owner.json`. Their runtime holds
exactly `retained-files.json`, `tree/` and `update-native-gate.mjs`, and the file list
starts with the retained `package.json`. Cleanup recognizes it by that projected
OpenClaw package, also after the installation moved to a new path (a pnpm global install
directory or a Git release folder), and removes it under the same process checks. Without a
recorded creator, any running OpenClaw command that could be an updater keeps it. A
directory with this name that matches neither shape is kept and reported as not matching a
runtime an OpenClaw updater created; OpenClaw never deletes it. Run
`openclaw doctor --fix` before uninstalling; manual removal on Windows needs the
extended-length path prefix ([Uninstall](/install/uninstall#remove-the-cli)). Incomplete preparation
keeps immediate best-effort cleanup. Unsettled workers retain their runtime with
the failure reason. A cleanup warning does not replace the original update
outcome. An earlier nonzero exit remains nonzero while workers are draining.
Mutation and recovery owners must still drain; their failures produce a nonzero
exit even if the printed command result was successful.

Retention copies plugin manifests and files inspected by plugin safety checks,
so retaining the updater does not make the checkout's plugins fail hardlink
validation. Other runtime files remain hardlinked when supported.

Updaters using `@openclaw/fs-safe` 0.23.1 or later rely on its guarded byte-copy
fallback when a container or filesystem refuses file cloning. Native filesystem
safeguards, source identity checks, file modes, snapshot verification, and SQLite
byte-copy space admission remain active. Genuine I/O errors still fail the copy.
This includes Proxmox LXC containers whose seccomp policy denies the `FICLONE`
ioctl; changing that policy is unnecessary for an updater using this dependency.
Do not globally disable native filesystem support to bypass cloning: Doctor's
state migrations require native safeguards.

These lifecycle and copying changes apply when the installed updater supports
them; installing a newer candidate cannot change the updater already running.
For the first hop from 2026.9.7 in an affected container, manually install a
release containing this fix with npm. Subsequent `openclaw update` runs inherit
the fallback from the installed updater's fs-safe dependency.

On Windows, interruption before activation still lets the admitted recovery
owner restore task autostart after pending task operations settle. Cancellation
fences new update work; restoration still requires the original live installation
owner and verified task ownership.
After that updater exits, run the newer `openclaw doctor --fix` from the original
checkout to locate its sibling runtime directories. Doctor also checks known
temporary directories, including the managed service's `TMPDIR`, `TMP`, and `TEMP`.
Relative service paths require its recorded absolute working directory. Legacy
pnpm projections remain recognizable after a versioned package-root change within
the same store; lookup is limited to 4,096 immediate projected-store entries. Recognized
runtime projections are disposable; Doctor removes them when no worker still
uses them. If ownership or process liveness cannot be verified, Doctor preserves
the directory and reports the reason.

## Candidate Doctor stack overflow

Chat-triggered updates to 2026.9.6 can fail with `authority-check-failed: Maximum
call stack size exceeded`, sometimes preceded by `Update history reconciliation
could not complete`. This is a candidate Doctor authority-check defect; it can
happen on the first update, without migrated state or earlier failed runs.
The corrective candidate can run through the installed updater with retained
history intact. Running the older installation's standalone Doctor cannot fix
code in the candidate package.

There is no supported command to reset retained update history. `update repair`
finishes interrupted finalization, and `update cleanup` retires eligible recovery
originals; neither clears the run ledger. Keep history and backups rather than
deleting database rows to work around this failure.

## Docker image-layer package updates

Docker OverlayFS can reject moving an npm package installed in an image layer
with `EXDEV`, even when the package and its backup are on the same mount.
Updaters with the copy fallback immediately retain and verify an independent
copy, record its identity for recovery, and remove the original before publishing
the candidate. A mismatched copy leaves the original package intact. The verified
copy remains available for rollback until activation is confirmed.

The first update from **2026.9.7 or 2026.9.8** still needs a manual installation
hop: those installed updaters run their own publication code, so the candidate
cannot supply this fallback. Prefer rebuilding the Docker image with the desired
OpenClaw version. For an in-container replacement, follow the
[manual update precautions](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun),
including a verified backup and stopping the managed Gateway, then run
`npm install -g openclaw@<version>`. Run Doctor and, if needed, `openclaw update repair`
from the new installation before restarting through the service manager.

## `update repair`

If the managed update helper is still alive after its updater dies, it recovers
the Gateway automatically when either the helper or the updater stopped it.
Both the helper and `update repair` use the same unfinished-stop evidence from
update history: the helper's stop step, or a recorded managed handoff followed
by the updater's activation phase while the Gateway is currently stopped. Target
selection may record a package-manager method without losing the handoff evidence.
It restores a verified original installation
when activation never started, or completes an interrupted package publication
and runs post-core repair before restarting the verified candidate. Post-core
repair first settles a plugin cohort that the killed updater reserved for the
same update; a restored original runtime settles it the same way before its
Gateway restarts. Its private
staged runtime survives a missing installed package and records a terminal result
in `openclaw update status`. This requires the helper that started the update to
contain the recovery fix. `update repair` remains the backstop if the helper also
dies, such as after a reboot or a process-group kill. After finalization, repair
starts and verifies a Gateway that the update left stopped. A later recorded
start, running observation, completed managed restart, or settled run retires
that stop intent, so a subsequent operator stop stays stopped. Lost ownership or
failed identity checks still require operator attention; inspect
`openclaw update status` and `openclaw gateway status --deep` before restarting.
Repair verifies a recorded data risk before it acts on it, as described below.

If state ownership or a maintenance lock is held, repair refuses before that
maintenance and reports `Stop the Gateway first (openclaw gateway stop --force)`.
Stop the Gateway for the same profile/state directory before retrying; `--force`
is required when the command runs from a non-interactive shell.

### Register a serving Git build after a deferred npm switch

Use this only for a Linux user service that still runs a Git checkout's
`dist/index.js` directly. An older npm-to-Git switch left a **pending, never
started** trial and the release link still selects the previous global npm
package. Do not start the old launcher. Ordinary repair and update commands do
not transfer ownership.

1. Verify a matched recovery point for the runtime, configuration, state and
   database. Keep the direct service as the fallback. Exclude other starts and
   updates for the maintenance window.
2. Prepare a clean linked worktree of the same repository at
   `<state>/git-install/releases/<release-id>/openclaw`. Use the commit that
   built the running Gateway, not necessarily the checkout's current HEAD.
   Supply the exact serving runtime and its dependencies, not a rebuild. Keep
   the old trial and its worktree intact.
3. With the direct service **running**, use a CLI containing this repair from
   the same Git installation and profile, outside the service. Run
   `openclaw update repair --register-serving-git <release-id>`. It checks the
   service, local Gateway identity, release contents, schema preflight and
   loader. Only when prompted, stop the direct service through its supervisor
   in another terminal. Keep it stopped until the command exits.
4. On success, verify the reported build and selected release before starting
   the original systemd user service through its supervisor. Repair checks the
   running version against the build metadata even if the source version has
   advanced. It refuses system units and changes of unit identity. It does not
   convert the service, start a trial, change the database schema, or restart
   the Gateway.

If the command stops after moving the old launcher, keep the reported evidence
directory and both worktrees. Inspect the registration before using the launcher.
Recover service through the unchanged direct entry point. Do not copy the old
trial back, run the deferred build, or restore an older database over newer writes.

### Recorded data risk

An update records a data-at-risk mark (for example `rollback-state-unverified` or
`state-migrated-no-rollback`) when a step fails after it may have changed state.
Many such marks come from a failed read or timeout rather than evidence of damage,
and published updaters, including 2026.10.33 and 2026.11.5, keep writing them.
The update's report says the mark has not been verified, states whether the
Gateway was running or stopped and which version is installed, and names
`openclaw update repair`.

When recent update history carries a mark that no repair has verified, repair
finishes Doctor and plugin maintenance, then checks the state on disk against the
installed version before it touches the Gateway. This covers the update that
stopped the Gateway and a marked update that never stopped it, such as a refusal
before any change. The check is read-only and runs beside a live Gateway without
copying a database:

- the shared and agent database schemas are not newer than the installed version
  supports
- no database is behind the installed version, so no migration is unfinished
- no interrupted state restore directory and no unfinished update recovery remain

If the state is consistent, repair prints
`Update <run> recorded data at risk (<mark>); verification found ... so that mark is resolved.`,
records the step `finalize:data-at-risk-verified:<run>` on its own run, and then
starts and verifies a Gateway the marked update stopped, or verifies one that is
already running. The original run keeps its recorded mark; the repair step is what
resolves it, and later repairs do not check it again. The managed update helper
reads the same step before it restarts a Gateway after an interrupted update.

The next plain `openclaw update`, including an automatic update and one that finds
the installation already current, runs the same check before it creates its own run.
Consistent state prints the same `... so that mark is resolved.` line, records the
same step on the new run, and the update continues; you do not need to run repair
first. A database newer than the installed version, or one that cannot be read, is
reported as a warning and the update continues, because the update's own schema
checks still guard activation and updating is the fix for newer state. Any other
finding refuses the update before it changes anything and records the finding on the
refused run.

An `active-mutation` mark records Doctor processes that may still have been
writing, which a schema check cannot rule out. Repair, and an update whose
finalization runs Doctor maintenance, check it only after that maintenance has held
exclusive ownership of the state, so no earlier writer can still be active. Before
that point the mark is reported as a warning, not resolved.

Before anything else, the check looks for `<database>.migrated-<run>` files that
the marked update's database rollback left beside the shared database and every
registered agent database. If the agent database registry cannot be read, those
files cannot be ruled out. Both the next update and repair then refuse instead of
continuing, name `openclaw triage`, and keep any other finding beside that one.

A rollback that completed keeps the displaced `<database>.migrated-<run>` files
for manual recovery. Those files do not count against that run's mark. If a
mark is still refused after repair's Doctor maintenance has run, repair exits
nonzero, leaves the interrupted update open, and the next repair checks it again.

If the state is inconsistent or cannot be read, repair leaves the Gateway and
state as they were and reports the finding and the Gateway's current state. Both
repair and a refused update name `openclaw triage` first, which opens a coding agent
with the facts recorded on the run, and then the manual next step:

| Finding                                                 | Manual next step                                                                  |
| ------------------------------------------------------- | --------------------------------------------------------------------------------- |
| A database is newer than the installed version supports | `openclaw update` to a version that supports it, or restore the pre-update backup |
| A database is behind the installed version              | `openclaw doctor --fix` to finish the migration                                   |
| An earlier update's state recovery is unfinished        | `openclaw update status` for that recovery's next step                            |
| An interrupted state restore directory exists           | Keep it and follow [Interrupted state restore](#interrupted-state-restore)        |
| A database could not be read                            | Retry `openclaw update repair` once the named reason is cleared                   |

Repair exits nonzero with the original recovery command when an older package
journal remains pending and the current CLI cannot settle it. It does not report
successful repair or continue post-update maintenance while that record remains.

After an interrupted npm-to-Git update, the package directory can be a link to
the new checkout while plugin recovery still names the original package path.
Run `openclaw update repair` with a CLI containing this fix and the same state
and configuration paths. Repair claims both the original package path and the
checkout before settling that recovery. A changed link or occupied path keeps
recovery intact; this path does not reclaim cancelled update custody through
the link.

For retained package contents, recovery ignores group/other permission drift
while verifying the package. It clears group/other write access, including
POSIX ACL write masks, but preserves read/execute access so a non-root service
can still run a root-owned global npm installation after rollback. Private
activation anchors, controls, helpers, and journals remain owner-only.
File contents, ownership, identity, owner permissions, and symlink targets must
still match. If the filesystem prevents tightening permissions, recovery warns
and continues with the verified package. Older fingerprints that included public
package permissions still match those original permissions; recovery preserves
them so the same receipt remains valid on the next run.

For a record written by the published 2026.9.8 package recovery helper, repair
can settle an aborted operation after rollback or finish publication into a
missing installation when ctime or link-count drift invalidates the previous
package's historical seal. It requires the recorded directory identity and package version,
verifies launchers, and records: `legacy package record settled by identity and
version; content could not be re-verified`. The original journal, helper, and
remaining package evidence are preserved. This accepts unverified contents of
reinstallable legacy package code; records written by current versions retain
their existing verification rules. Use a CLI containing this fix: the original sealed helper
cannot acquire newer recovery behavior.

An older updater can leave package activation at `prepared` after refusing an
update before publication. Run `openclaw update repair` from an installation
containing this fix. Repair verifies that the original package and launchers are
unchanged, aborts the unused preparation, and retires its recovery artifacts so
the next update can proceed. It does not publish the staged candidate. An active
updater, changed package or launcher, or unfinished state restoration keeps its
existing recovery checks. A candidate cannot patch the older updater already
running; use the manual installation hop below if the installed CLI lacks this
repair.

For a publication stranded at `publishing` after an external write, repair can
close it as `publication-settled-external-change` when the installed build-info
reports the exact candidate version, every file in the package's own dist content
inventory still matches, and no updater owns the installation. Repair uses fresh
executor ownership even if the old lease store was removed or replaced. It never
executes the old helper; changed or missing helper bytes and replaced retained
directories are not required proof of the live candidate. The root `package.json` must parse with name `openclaw`, the
candidate version, and type `module`; every `main`, `exports`, and `bin` target must
resolve to a file in the package. Targets within `dist/` must be inventoried;
top-level targets such as `openclaw.mjs` are checked for resolution without content
verification. Extra `package.json` files under `dist/` refuse settlement because
they can change how inventoried code loads. Dependency manifests under
`node_modules/` are expected and ignored. Other extra dist files remain warnings.
Restore any changed inventoried file to its packaged bytes before retrying; a
working Gateway alone does not waive an inventory failure. Repair preserves the
previous package and any remaining helper, leaves the installed package and launchers in
place, and records the warning and extra paths in update history. The warning and
receipt identify the root manifest as field-verified, not content-verified. The
sealed tree digest cannot identify old per-file metadata differences. Use a CLI
containing this fix; the original sealed helper keeps its original recovery checks.

After recording a settlement, repair moves the completed control journal intact
into `control/` inside the reported recovery-evidence directory. It no longer
appears as active `packageActivation` state or blocks an older updater on an
unfamiliar settlement reason. If reporting stops before that move, rerun repair
from the compatible CLI. Archival failure after durable completion is a warning:
evidence stays preserved and does not prevent repair finalization or a later update. Retained evidence is not deleted or used as
authority for later updates. Unfinished operations still require a compatible
recovery owner. This behavior does not deliver a newer repair implementation to
an already-blocked older CLI. For completed `anchor-retired` history, use the
[independent helper recovery](/install/updating#recover-a-completed-receipt-with-an-older-updater)
to preserve the receipt and unblock the original updater without replacing its
installation. For the narrowly verified remounted `publishing` case, the
[independent settlement-only repair](/install/updating#recover-an-unfinished-publication-after-a-remount)
can also clear the older updater's first-hop block without replacing packages.
Other unfinished recovery still requires its original owner.

For a package update stranded by an older updater's launcher ownership checks,
follow the [manual update procedure](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun)
and run `openclaw update repair` from the new CLI at the same root right after
`openclaw doctor --fix`, before refreshing and starting the Gateway service.
When the installed package directory matches neither recorded generation, repair
closes the previous package operation as `superseded-by-manual-install`, warns with
its operation ID, and preserves any remaining staged files and helper beside the installation.
Changed or missing historical artifacts and archive collisions become maintenance
warnings after the durable close; they do not prevent finalization.
The original failed history entry remains intact. The pending package-recovery
gate then clears, so another update can proceed. Unfinished restoration keeps
its original recovery checks; missing packages, active update owners, and pending
database or configuration restoration still require their existing recovery path.

If recovery instead reports `managed handoff lease database identity changed`,
run `openclaw update repair` from a CLI containing this fix. Repair acquires fresh
update ownership on the current lease database. A still-installed published
candidate must pass the verification above before its operation can close. An
untouched obsolete preparation can close as `recovery-lease-identity-changed`. It warns with the old operation ID
and retained artifact path, leaves the installed package and launchers in place,
and clears package admission for the next update. The original helper cannot
recover against a replaced lease database. Matching lease identities keep the
original recovery checks; another live update owner still prevents settlement.
No recovery artifacts are deleted. An older installed CLI cannot obtain this fix
from a candidate it has not yet staged; use the manual installation hop above.

The same repair handles `ENOENT` when the recorded handoff lease database is
missing, for example after a reboot clears a temporary filesystem. Its storage
owner recreates the lease database, and repair acquires fresh update ownership
before closing an untouched obsolete preparation as `recovery-lease-missing`.
A recorded lease directory now owned by another local user is also treated as
missing. Repair acquires ownership in the current user's private temporary
directory without reading, creating, or changing files in the other user's
directory. New managed-update leases always use the per-user temporary root,
so their location does not depend on who creates the shared `/tmp/openclaw`
directory first.
A missing or changed lease never permits discarding an unfinished rollback.
The installed package, launchers, and retained recovery evidence keep the same
protections. Repair then continues through Doctor and plugin convergence;
plugin data/settings warnings clear only when their migration owners complete
the required work. Remaining warnings name the next repair action.

Rerun update finalization after the core package already changed but later
repair work did not finish cleanly. This is the supported recovery path when
`openclaw update` installed the new core package but post-core plugin sync,
managed npm plugin metadata, registry refresh, or doctor repair did not
converge.

```bash
openclaw update repair
openclaw update repair --channel beta
openclaw update repair --json
openclaw update repair --accept-capabilities
```

An interrupted automatic triage can leave an uncertain installation handoff after
its updater and helper exit. Explicit `openclaw update repair` can reclaim that
handoff when both recorded PID/start identities are provably dead, a complete
host census finds no remaining references to its run or retained paths. Proven
death of every recorded owner permits immediate repair. Unknown or missing
owner identities retain the 45-minute grace since the lease's last activity;
a recoverable larger recorded timeout extends it. Grace expiration never
substitutes for the required process-identity and descendant checks. Gateway startup
and borrowed update processes do not reclaim these leases. The census matches
process arguments and working directories. On macOS it does not read process
environments, which some macOS releases report without a bounded end; a process
whose arguments cannot be read still leaves the census incomplete. Processes
started by the repair itself are never handoff work, so they do not block it.
The census also counts OpenClaw processes, such as a running Gateway and its
workers, unless their whole process ancestry started after the handoff's last
activity plus that grace. A Gateway started inside that window, for example
right after a [manual installation hop](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun),
keeps repair refusing with `Handoff descendants remain alive or unverified` and
its PIDs. Run `openclaw gateway stop`, rerun `openclaw update repair`, then
`openclaw gateway start`; repair does not restart a Gateway that you stopped.

When a package journal pins an existing historical lease store, repair checks
that store before settling publication, even if the current per-user store is
empty. Publication settlement and finalization reuse the admitted repair claim.
If recovery refuses, repair preserves the evidence and reports the specific
ownership, descendant, history, grace, or restoration reason. The repairing CLI
must contain this fix; an older blocked CLI cannot obtain it from a candidate.

Repair also checks legacy update child-lineage leases left after a manual
installation hop, even when the installation-root lease is absent. Dead PIDs
and PIDs reused with different start identities can be reclaimed. An unbound
lineage reservation names the same executor and helper; an unrelated process
group with that numeric ID does not keep it alive. Bound child process groups
still require proven extinction. Repair preserves the original lease evidence
while claiming the installation and records the reclaimed keys in update history.
When several child leases remain, repair checks each child's original run and
rollback evidence before claiming the installation; one child's history cannot
authorize reclaiming another child's lease.
Live or uninspectable owners remain protected. On Linux with restricted `/proc`
visibility, retry from the original OS account with process-inspection permissions;
permission errors never prove that an owner died.

An updater that is cancelled, for example by its activation deadline, and then
exits before releasing the installation leaves cancelled update custody (lease
version 4). `openclaw update` refuses with `Another update executor owns this
installation` and names the custody owner, lease version, and last activity.
Gateway startup and normal update admission never reclaim this custody.
Explicit `openclaw update repair` settles the whole cancelled family: the
installation root, a retained service root cancelled by the same updater, the
occupied-slot and candidate roots bound to that generation, and every child
lease beneath them. Repair requires the evidence it uses for triage handoffs:
every recorded updater, child, and command process and process group has exited;
the update run is identifiable in the selected state and has no unverified
rollback or restoration; and the host census finds no
process referencing the run, its retained paths, or any family key, including the
installation and service roots. A process that matches only because it runs from
the installation or service root, or is an OpenClaw process, does not block repair
when it and every live ancestor below the service manager started after that grace
ended: the cancelled family could not have started it. References to the run, its
retained paths, or a candidate root still block regardless of start time.
Repair then replaces the custody with
its own claim in one transaction, records the settled keys in the
`finalize:handoff-settlement` step, and releases its claim after finalization.
Package publication recovery left by the cancelled updater settles under that
claim, so it does not need fresh update admission.
A failed or deferred repair keeps the original custody record in its claim and
reports it as retained custody. A later repair resumes that claim once the
interrupted repair process has exited. Proven-dead owners need no grace; any
remaining grace counts from the cancelled custody's activity, not from the claim.

When any condition fails, or the family contains custody repair cannot inspect,
repair leaves every row unchanged and still finishes its other maintenance.
JSON output reports `status: "warning"`, a `nextAction`, and
`retainedUpdateCustody` with `key`, `owner`, `leaseVersion`, `lastActivityAt`,
and `reason`. Standalone repair exits with code **2**. Act on the reason: wait
for or stop the named processes through their owning terminal or service, retry
after the stated grace period, or complete the recorded restoration. A census
match can name an OpenClaw process on the host that may have started while the
family was active, such as a Gateway launched from the installation before the
grace ended; stop it through its service owner before retrying. An installed CLI without this repair cannot
settle cancelled custody, and its update refuses before staging a candidate.
Install a version containing this repair manually (the package hop above, or
[updating a source checkout](/install/updating/update-methods#source-checkout-servers-reference-script)),
then run `openclaw update repair` from the updated CLI.

An ordinary installation-root update lease is not legacy custody just because it
has no mutation-protocol marker. Repair leaves that lease to its current owner;
normal update admission can reclaim it once its owners and descendants settle.

The original run must be identifiable from its retained helper, update history,
or generation-bound repair metadata, and readable in the selected state database.
Repair needs that record to check rollback and recovery evidence. Use the same
profile and state overrides as the failed update; repair does not substitute a
lease owner ID for a missing run.

Refusals name the processes, inspection gap, or remaining grace period. Stop
named work through its owning terminal or service, then retry; do not delete the
lease database. Repair retains unreadable helper paths in its census instead of
assuming their work has stopped.

On Windows, run repair as the same Windows account that started the update and
preserve its profile and state overrides. New handoffs record the launching account's
SID in update history. When that SID matches, processes that deny access entirely cannot be children
of the handoff, which never elevates its children; unrelated protected processes
do not block repair. Positive process ancestry or retained-artifact references
still block repair. Older handoffs without a recorded SID, or repair from a different
or unverified account, retain the conservative refusal for unreadable processes.

When no rollback step is recorded, repair uses ordinary current-installation
finalization and records a handoff settlement in update history before releasing
ownership. It preserves retained artifacts and does not invent an owner-death
time or previous Gateway state. Unresolved state restoration keeps its existing
recovery safeguards. A failed repair retains its original evidence, bound to the
new lease generation, for a later explicit repair.
Each repair attempt records its own run before starting finalization work, so a
later repair also checks for descendants of interrupted repair attempts.

An unfinished package or configuration rollback keeps the handoff and its artifacts
intact. Inspect `openclaw update status --json` and complete the recorded restoration
before retrying repair. Verified completed rollback and settlement receipts permit
repair, including installations without a running Gateway. Skipped rollback steps
and diagnostic warnings alone do not prevent repair.

When update, post-core continuation, or repair runs under Bun, its OpenClaw
maintenance children use that same Bun executable, including fresh Doctor,
config validation, readiness, completion, and non-interactive failure diagnostics.
Managed-service runtime selection stays with the service definition and its runtime pin.

If an older updater publishes the new core but then reports
`update-executor-settlement-failed` with `Parent executor is suspended for its candidate.`,
wait for that updater to exit and run `openclaw update repair --yes --json` from
the updated installation, preserving its profile and state/config overrides.
This finishes Doctor and post-core convergence through a fresh owner. Check the
repair result before restarting an already stopped Gateway through its service
owner. Updating the candidate cannot change the older updater already in memory.

When update history records that the recovered update's managed handoff stopped
the Gateway and never successfully started or verified it again, successful
standalone repair starts it through its service manager and verifies readiness.
The existing helper `service-stop` step, or a recorded managed handoff followed
by activation, provides this evidence together with current service state and
verification facts; the service merely being stopped does not. A recorded data risk
prevents startup only when verification finds the state inconsistent or cannot read
it; see [Recorded data risk](#recorded-data-risk). Successful restoration reports `restart: true` and verified health in
JSON and update history, and a startup or health failure names
`openclaw gateway status --deep`.
If startup succeeded but readiness failed, a later repair retries verification
while the Gateway is running. If it was subsequently stopped, repair leaves it
stopped and reports a warning. Repair retains successful native starts and
observations of a running service as steps in its own run history before waiting
for readiness. Failed, cancelled, or stopped readiness results cannot erase them.

When a managed Gateway was stopped by its operator without this update stop
record, repair leaves it offline and warns that you must run
`openclaw gateway start` to bring it online.
If its service definition points to a different installation, repair instead reports
the installation repair command. These maintenance warnings also appear in
`postUpdate.doctor.warnings`; otherwise successful finalization reports
`status: "warning"` and exits successfully.

| Flag                                             | Description                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--channel <stable\|extended-stable\|beta\|dev>` | Persist the core update channel before repair. For extended-stable, eligible official npm and trusted official ClawHub plugins that follow bare/default or `latest` intent target the exact installed core version. Extended-stable repair is rejected on Git checkouts without changing config. |
| `--json`                                         | Print machine-readable finalization JSON.                                                                                                                                                                                                                                                        |
| `--timeout <seconds>`                            | Override each repair phase deadline in seconds. Defaults vary by phase (see below).                                                                                                                                                                                                              |
| `--yes`                                          | Skip confirmation prompts.                                                                                                                                                                                                                                                                       |
| `--accept-capabilities`                          | Accept each plugin's reviewed capability changes while repairing plugin state.                                                                                                                                                                                                                   |
| `--no-restart`                                   | Accepted for parity; repair does not request update activation. The repair parent restores a Gateway stopped for maintenance or by the recovered update's managed handoff.                                                                                                                       |

An invalid `--channel` exits with status 1 without changing the configured channel.
With `--json`, stdout contains a JSON error object (`ok: false`, `error.type: "cli_error"`)
and stderr retains the diagnostic. You can place `--json` before or after `repair`.

Untouched, identityless 2026.9.2-era update admissions heal automatically after
more than 24 hours. Gateway startup, `openclaw update status`, and `openclaw status`
retain the row as an abandoned failure with reason `legacy-driver-expired` and an
advisory to run `openclaw update` to retry. The Control UI refreshes the Gateway's
recovery classification before refusing a suspended config write, so an expired
orphan does not keep settings or provider sign-in blocked. Live updates and
pending recovery remain protected. No explicit repair is needed for this shape.

`update repair` first inspects stale update history. When the installed Gateway
generation is healthy and the only remaining problem is an inactive ledger row,
repair records `failed` / `abandoned` and exits successfully without Doctor,
maintenance, or a service stop. `openclaw status` and the Control UI then report the abandoned run as reconciled, without a failure warning or retry prompt; its historical failure record remains intact. It also acknowledges a Gateway-reconciled row
once within 30 minutes of reconciliation. Later repair invocations use full
finalization, so historical recovery cannot suppress plugin convergence.
Successful repair acknowledges every outstanding abandoned run in Doctor's
latest 100 history records, regardless of age or whether a newer update exists.
The original failed outcome remains recorded, including when its target build
is unknown; Doctor stops repeating the repair instruction after acknowledgement.
Explicit recovery does not wait 30 minutes when every recorded updater process
is provably dead (its PID is gone or its process-start identity has changed).
Identityless rows and runs with an unrecorded adopter still require more than
30 minutes of inactivity. Standalone repair can also retire recorded drivers
from historical hostnames when it acquires both exclusive update executor and
SQLite state ownership. Local custody cannot establish abandonment for a shared
PostgreSQL ledger; check its recorded hosts or supervisors. SQLite repair evaluates
each run independently, retains its failed history,
and warns with the run ID, recorded hostname, and age. Age or hostname alone
never authorizes abandonment. A live driver or ownership held elsewhere still
blocks package recovery: wait for that update or stop it through its owning host
or supervisor, then retry `openclaw update repair`. Proven abandonment progress
is preserved even when another run remains unresolved.
JSON output identifies reconciled run IDs in
`reconciledRuns`, with `status: "ok"`, `mode: "repair"`, and `restart: false`.

Repair also acknowledges an untouched package installation whose update was
refused because its package-manager owner was unknown, once the installed
version meets or exceeds the resolved target. This includes older updaters that
incorrectly recorded that refusal as a failed update. The original refusal
detail stays in history; repair clears the failure prompt without Doctor
maintenance or a service restart. Runs that reached installation or finalization
still require normal repair.

Fresh Doctor children run with the existing external service-repair policy
because the updater owns service changes. They preserve an operator's
`OPENCLAW_SERVICE_REPAIR_POLICY=external` selection and retain Gateway/state
coordinators and agent-database lease checks. An external deployment owner still
owns stopping and restarting its Gateway.

Automatic repair finishes its embedded agent turn and releases that turn's database
and process resources before asking the update owner to run Doctor or update repair.
This prevents the repair agent's own credential writes from blocking maintenance.
Other live agent leases still block repair. Maintenance preserves the original
Gateway activation intent, including `--no-restart` and intentional stops. A
successful maintenance command alone does not verify the original symptom.

Repair invoked within the owning update can continue when its inherited run ID
and live process identity match that owner. Standalone repair records the same
continuation for its new run and passes that run ID to its Doctor children.
The repair parent uses Doctor's maintenance lifecycle to stop the owned Gateway,
then releases its database locks before running the Doctor children. The children
repair state without stopping or restarting the service. The parent restores and
verifies the same service after convergence, including when a Doctor child fails.
An operator-stopped service stays stopped. Service ownership and the invoking
run are revalidated before every native operation. A restoration failure names
the cause and the commands to inspect and restart the Gateway. Normal update
finalization continues to leave activation with its outer updater.

If Doctor reports that the update parent must stop the managed Gateway, wait
for that update to exit, then run `openclaw gateway stop` and retry
`openclaw update repair` from an independent shell with the same profile and
state/config overrides. On macOS, stop unloads the LaunchAgent and verifies that
its process exited. A still-loaded service or surviving PID after a successful
stop is a service shutdown failure. If stop cannot unload the service, use the
exact `launchctl bootout` command printed in the refusal from the owning user's
logged-in macOS GUI session.

An unrelated update whose driver is live or cannot be inspected still blocks
repair, even after a long period without activity. Manual `doctor --fix` also
refuses to stop a service while that update is active. The refusal identifies the
owning run, phase, driver PID, host, start and last-activity times and ages, and observed liveness (`alive` or
`not observed`). Wait for that update to finish, or stop the named driver on its
host and rerun `openclaw update repair` after it exits. Elapsed inactivity alone
does not authorize taking over a live updater.

Explicit channel or capability changes and known incomplete post-core work use
full finalization. Recorded activation, restart, verification, or finalization steps require
that convergence even if the Gateway has already reconciled the run. Repair
checks newer failed post-core history as well as active rows, including older
finalization attempts with an empty failure reason; an older stale row cannot
hide unfinished work from a newer update. If the bounded history inspection is
incomplete, repair also uses full finalization. The parent parks its owned service
before Doctor enters maintenance; a Doctor child cannot take service activation
from an update parent.
Successful full finalization then reconciles the selected stale rows and acknowledges
unacknowledged abandoned outcomes from the 100 most recent history rows captured
at repair admission. Those outcomes need not be the latest run or less than
30 minutes old; the time limit applies only to skipping full finalization.
Additional historical outcomes require full finalization, even when the latest
row qualifies for the lightweight repair. Historical failures and their details
remain intact; acknowledgment clears their Doctor repair prompts, not their failed
status. Rows outside the captured history window and new runs admitted during
repair are not acknowledged by that invocation.
Failed convergence leaves the selected rows intact. If any selected run resumes
before reconciliation, the whole selection is preserved. Full finalization JSON
includes `reconciledRuns` when rows were selected for recovery, listing the IDs
newly acknowledged by that invocation, including already-terminal abandoned rows.
Successful convergence with nonfatal warnings also acknowledges those rows.
Deferred maintenance preserves the selected history and pending migration obligations.

For full finalization, `update repair` runs `openclaw doctor --fix`, reloads the repaired config and
install records, syncs tracked plugins for the active update channel, updates
managed npm plugin installs, repairs missing configured plugin payloads,
refreshes the plugin registry, and writes converged install-record metadata.
If plugin migrations remain deferred, finalization runs another fresh Doctor after
releasing install-record ownership, even when no plugin package changed. This lets
a corrected local plugin finish its pending confirmation in the same repair run.
Doctor preserves the plugin's configuration when compatibility checks prevent
discovery, so correcting the plugin does not require recreating its allowlist or
enabled entry.
Configured runtime plugins whose versions follow OpenClaw are checked against
the newly installed core during post-update repair, even when the updater process
started on the previous version.
It does not install a new core package or request update activation. The repair
parent restores a service it stopped for maintenance or that the recovered
update's managed handoff stopped, as described above.
Human output ends with a finalization result that distinguishes completion,
completion with warnings, and failure.

Repair JSON reports `coreUpdate: "completed"` only after required finalization,
service restoration, and recovery reconciliation finish. Nonfatal advisories
can still produce `status: "warning"` with completed core work. Deferred
maintenance or retained recovery reports `coreUpdate: "pending"`, including
when an inherited update driver requires a successful process exit.
The Mac app uses this completion fact to settle its repair receipt before
reconnecting, so advisories or a failed reconnect do not repeat completed repair
on the next launch. Failed processes and results without completion proof leave
the repair pending.

When repair finds a configured npm plugin payload but cannot recover its install
record, it reinstalls from the selected registry source, using the active channel
or exact version pin. This requires registry access; if verification fails, repair
preserves the existing payload and does not publish a new install record.
Registry verification and any required capability review finish before the
repaired install record is published.

When a bundled plugin moves to an external package, failed relocation reports
that the replacement payload was not installed and preserves the underlying error.
Resolve that error before retrying with `openclaw update repair`.
Doctor and update repair reinstall configured payloads with missing package files
or a reported missing runtime entry;
an empty directory is not a successful installation. Rollback removes empty
managed npm projects after staged files are cleaned up. Doctor preserves external
companion packages and their install records even when a source checkout also
contains a bundled-discovery copy of the same plugin. Repair diagnostics must identify the recorded
package root; a broken same-ID source copy does not trigger replacement of a
healthy managed package.

With `--json`, stdout contains one JSON document. Doctor panels and other
diagnostics go to stderr, so stdout can be parsed directly. Plugin-only
availability, installation, or load failures appear in
`postUpdate.plugins.warnings`; finalization reports `status: "warning"` and exits
successfully when required checks pass. Doctor maintenance admission refusals
also report a warning when no data is at risk. Repair restores any service
it stopped and leaves migrations pending. A standalone `update repair` exits
with code **2** when Doctor maintenance is deferred or cancelled update custody
remains (see above); delegated finalization for
an existing update keeps exit code **0**, so an older updater can finish with
warnings. When Doctor could not run, the saved standalone run is `skipped` with
reason `doctor-maintenance-pending`, and the report leads with the next action:
stop the Gateway through its service owner (`openclaw gateway stop --force` for
the managed service), stop other OpenClaw processes using that state, then rerun
`openclaw update repair` with the same profile and state overrides. The stop
command also needs the same profile and state overrides; `--force` confirms the
intentional stop in a non-interactive shell. A standalone
repair's generic failure is recorded as `repair-failed`; specific failure codes
and failures belonging to an existing update keep their original reasons. Errors
after repair writes begin, a live or unverified Gateway, unreadable state, active migration writes, unsettled
cleanup, invalid configuration, and failed required readiness checks still exit nonzero.

If a required repair phase exceeds its deadline, repair exits with code 1 and JSON reports
`status: "failed"` with the `stuckPhase`. That result remains available after
service restoration, including when the Gateway is still starting or restoration
also fails. A startup warning after otherwise successful Doctor repair does not
clear a repair phase timeout.

Recorded pending-migration warnings stop appearing when the plugin is no longer
pending in the migration owner's current state, including warnings delivered
after completion by a Doctor child. Unrelated warnings and reintroduced pending
obligations remain visible; the original update history is preserved.

After post-update or finalization work fails and its child processes settle,
OpenClaw checks the installed Gateway using the normal startup and readiness
budget. If maintenance found no Gateway service or listener, recovery records
that readiness observation was skipped instead of waiting for a Gateway to appear.
Package and database restoration checks still apply, and the original failure
remains recorded. Update history and failure reports record the observed serving version
and readiness. A standalone repair failure before Doctor maintenance begins uses
one bounded observation because that repair has not requested Gateway startup.
Observations also cover foreground Gateways. A failed finalization step
can therefore report **verified serving** while retaining its original failure
and repair guidance. The observation does not restart the Gateway or grant
maintenance authority. Failed checks retain their specific diagnostic; a
Gateway that is still starting keeps that outcome instead of being restarted.
If command cleanup remains uncertain, the run stays open and retains its recovery
artifacts instead of publishing completion or starting another repair.

Doctor repair uses the same enabled-plugin and default-check selection as
ordinary Doctor lint. Opt-in checks, including the managed Codex version check,
do not run during routine finalization. Explicit candidate checks still run
when requested with `doctor --lint --only codex/managed-app-server`.
The version check has a five-second deadline, terminates its process group
where supported, and bounds output draining when a descendant retains a pipe.
A timed-out check cannot be accepted merely because its direct child exited
successfully. Nonfatal Doctor warnings appear in `postUpdate.doctor.warnings`;
finalization reports `status: "warning"` and exits successfully when no other
step fails. Codex runtime readiness remains owned by its plugin after restart.

Finalization (including the supervisor-facing `update finalize` command) records
phase starts and finishes immediately on stderr and in the update run ledger.
Preflight admission, config validation, config backup, and core completion-cache
budgets scale with the shared SQLite database and its sidecars, with a five-minute
startup allowance and conservative disk throughput. Repair Doctor and its enclosing
convergence phase have no automatic wall-clock deadline. Post-plugin config and
readiness checks share a budget derived from the existing shared and discovered
agent database families after Doctor finishes, including WAL growth. Plugin
updates retain the command owner's 20-minute allowance; missing-plugin repairs
retain their installer defaults. The serial plugin phase and
outer finalizer process add no competing default deadline. An explicit `--timeout`
still overrides each phase and its child commands.

A phase deadline produces exit code 1 and JSON with `status: "failed"`,
`stuckPhase`, `elapsedMs`, `error`, and the existing `phaseTimings` array. The
finalizer cancels the phase, fences further writes, and waits up to the same
budget for its work to settle. Repair restores and verifies the Gateway it
stopped before reporting the failure and exiting. Service custody acquisition
and restoration retain their own native-operation budgets outside phase
cancellation. The ledger records a warning naming the timed-out phase and budget.
Preserve the phase diagnostic when reporting a stalled update.

When a fresh Doctor ran in the timed-out phase, `doctorOutput` includes its
`phase` (`pre-plugin` or `post-plugin`) and separate `stdout` and `stderr`
diagnostics. Each stream reports `receivedBytes`, `lastOutputAgeMs` (`null` when
silent), and a redacted `excerpt` capped at 256 UTF-8 bytes. The failed phase's
ledger detail and stderr retain the same excerpts before exit. Capture is limited
to 64 KiB per stream; exceeding that cap replaces the text with
`omitted: "capture-limit"`. An incomplete private key or a redaction error also
omits the stream text. A recent output age indicates output receipt; it does not
prove that a migration advanced. Output and heartbeats do not extend the phase
deadline. These diagnostics do not establish that every descendant has stopped,
and must not be used as rollback authorization.

Shared CLI disposers have individual five-second deadlines. Failure diagnostics
and any interactive recovery finish before the ten-second exit grace starts.
If the finalizer remains alive after that grace, stderr and the ledger record
active resource types and unsettled disposer names, then the process exits with
its recorded outcome. A retained handle cannot withhold the supervisor's result
indefinitely.
Both stall diagnostics also include `childProcesses`: up to eight descendant
processes with `pid`, `parentPid`, and an executable name (`command`). Arguments,
environment values, and executable paths are omitted. `childProcessesTruncated`
indicates omitted entries; `childProcessInspection: "unavailable"` means the
process list could not be read. A null `command` means that process's executable
name was unavailable. Inspection runs only after a stall and adds at
most one second to the exit bound. Phase-failure JSON includes the same fields.
Preserve these diagnostics and the phase receipts when reporting a blocked child.
Completion-cache refresh remains best effort when its child can be stopped within
the phase budget. A phase that exceeds its overall deadline still fails finalization.

Plugin artifacts that require capability consent are not installed without an
interactive review or explicit `--accept-capabilities`. `--yes` alone does not
accept capability changes, and JSON mode does not prompt. An unresolved review
preserves the previous plugin payload and appears in `postUpdate.plugins.warnings`
with a `PLUGIN_CAPABILITY_CONSENT_REQUIRED` outcome. When required checks pass,
`openclaw update` can complete the core update and requested Gateway restart with
`status: "ok"`; `update repair` reports `status: "warning"` without requesting
update activation. Both commands exit successfully. This also applies when a
bundled plugin moves to an external package or a missing configured plugin has
no install record yet; the unreviewed replacement is not installed. Automatic repair can
report a deferred replacement as a notice when a usable, enabled artifact remains
installed; that retained artifact still undergoes payload validation.

If the core package has already changed, run `openclaw update repair` in an
interactive terminal to review plugin capabilities. After reviewing the changes,
automation can use `openclaw update repair --accept-capabilities`. Acceptance
applies to each artifact's recomputed declared surface during this invocation;
it does not approve future capability additions.

### Skipped legacy audit recovery

In native `auto` mode on Linux, fs-safe handles legacy audit moves on filesystems
that reject no-replace rename by publishing an exclusive hard link, then removing
the old name. Doctor retains its separate compatibility publisher when the native
helper is missing or disabled. Native `require` mode refuses unsupported moves.
This preserves the original inode, including later appends from an older CLI's
open file descriptor. Existing destinations are never overwritten. Doctor
recovers interrupted link pairs before importing; backups capture one sanitized
copy without changing either live name.

If the filesystem also rejects hard links, Doctor preserves the audit files and
reports a recoverable warning with the affected filename and a command targeting
that state directory. Other repairs and update finalization continue. Restore
hard-link support, or stop the Gateway and all CLI writers before moving the
complete state directory to a compatible filesystem, then run the reported `openclaw doctor --fix`
command. If the directory moved, update `OPENCLAW_STATE_DIR` in that command.
Doctor never substitutes a file copy: doing so could lose later audit appends.

When a legacy audit raw archive changed other than by append, Doctor preserves it
beside itself with a `.quarantined-<date>-<id>` suffix. The warning names the
quarantined path and explains the expected append-only growth and observed change.
An empty raw archive without a checkpoint is also quarantined when its sanitized
companion still contains history. Doctor keeps the sanitized records and existing
SQLite rows, continues later repairs, and does not repeat the warning on subsequent
runs. Quarantine does not import the changed bytes or delete the archive or backups.
Quarantined raw archives remain local and are excluded from portable backups;
sanitized companions and retained SQLite audit history are backed up normally.

Doctor can leave other legacy audit sources in place when a raw archive has no
checkpoint and begins with ambiguous whitespace, or cannot obtain another durable
raw-archive checkpoint. These conditions produce
a `skipped` migration receipt with a warning. Other repairs continue, and update
finalization can complete with warnings. An unsafe recovery failure, such as an
interrupted archive that cannot be restored, still stops Doctor.

A checkpointed raw archive whose sanitized companion is missing also produces a
warning-bearing skip when its raw prefix still matches the checkpoint and it has
no records, or every record is already in SQLite. Doctor preserves the raw file
and checkpoint, records the skip, and continues later repairs and update
finalization. If any record is still unimported, Doctor preserves the archive and
refuses recovery. Restore the named sanitized companion from a verified backup,
then rerun `openclaw doctor --fix` against the same state directory.

If the sanitized companion is shorter than its completed checkpoint and every
verified raw record is already in SQLite, Doctor warns and continues. This also
covers an interrupted merge whose rows were committed before archive hardening.
It leaves both files and the checkpoint unchanged. This does not restore the
missing history. If any raw record is still unimported, Doctor preserves the
archive and refuses recovery. Restore the named sanitized companion from a
verified backup, then rerun `openclaw doctor --fix` against the same state
directory. A companion whose checkpointed bytes changed still requires
reconciliation.

Preserve the reported source, its sanitized companion (for example,
`logs/config-audit.jsonl.migrated` beside `logs/config-audit.jsonl.migrated.raw`),
and any recovery journals or backups. Follow [backup guidance](/install/backups)
before attempting recovery, and include the warning and archive filenames when
requesting help. Do not delete or rewrite archives or checkpoints to suppress
the warning.

Warnings for sources left in place repeat on later Doctor or `openclaw update repair`
runs until the archive is resolved. Successful finalization does not mean this historical audit
data was imported. There is currently no supported sanitized-only import when
the raw archive is unusable: accepting the companion as a recovery source needs
an explicit reconciliation procedure that preserves duplicate events, retained
history, and checkpoint evidence.

## `update cleanup`

Successful updates automatically attempt this same recovery retirement after their
successful outcome is durably recorded. The updater acquires the selected state's
exclusive offline ownership, or asks the running Gateway to perform retirement
under its own live ownership. It does not stop or restart the Gateway for cleanup.
This also applies to the macOS app's CLI updates and `--no-restart`; that flag does
not bypass state ownership. Gateway-owned restart completion performs the same
retirement after it records success. A failed update attempts the same retirement
after its failure is recorded when no update recovery is pending. One that never
reached repair or activation also retires its own capture.

External supervisors using `update migrate` and `update finish` attempt the same
cleanup when they finish an accepted update, after retiring their rollback journal.
The recorded migration start time keeps that update's own migration originals
protected until a later accepted update supersedes them. This includes verified
originals produced by standalone Doctor or startup migration. `update finish`
returns the cleanup summary in `diagnostics` and any cleanup warning without
changing the accepted update's outcome. Receipts without a migration start time
cannot establish this ordering and do not trigger automatic cleanup.

Once the update's Gateway health verification is recorded (service running, version
match, readiness, settled channels, and no plugin errors), that update retires its
own original-state capture and the Doctor migration originals it produced. Without that
verification, for example after `--no-restart`, the just-finished update's capture
stays until a **later successful update** supersedes it, unless that update failed
before repair or activation. To keep a downgrade path, create a
[verified backup](/install/updating/rollback-and-recovery#before-updating-create-a-verified-backup) before
updating. Identity checks are unchanged. Unfinished runs, pending
recovery, unresolved failed or rolled-back captures, orphaned/unmanifested copies,
and blocked artifacts remain. Standalone Doctor captures follow the Doctor rule:
the newest sealed capture stays and older eligible ones are retired. Historical
originals requiring additional import verification are left for manual cleanup.
When that verification is deferred, migration originals are retained together:
a historical index may reference an original in another manifest. Independently
eligible update and Doctor captures can still be retired.
There is no age-only expiration of update captures or migration originals, no
total-size cap, and no byte-budget-driven deletion.

### What automatic cleanup deletes

Automatic cleanup deletes a file only when it can prove the updater made it: the
name and location match what the updater writes, a record links it to an update
run, and the file still matches that record. Run order, not file times, decides
what is old.

After an update is verified successful (the new version is serving and its health
check passed), cleanup deletes at once:

- the Doctor pre-migration backups that update's Doctor took
  (`<database>.pre-startup-migration-<id>.bak`). Their manifest in
  `session-sqlite-migration-runs/` records the update's run id (`updateRunId`), and
  that run's outcome releases them. The live database keeping its inode is not
  required: the updater's own rollback and the startup swap replace that file.
- the restorable pre-migration database snapshots that update took
  (`<package-backup>.databases`, or `.artifacts/<name>.databases` for Git
  checkouts), as before.
- an already-current run's own original-state capture, when that run ends.
- the same Doctor backups, `<database>.migrated-<runId>` files, and failed or
  rolled-back original-state captures of every earlier update that finished
  before the verified one started. A database rollback writes
  `<database>.migrated-<runId>.receipt.json` before it moves the migrated files
  aside; cleanup deletes only the files that receipt lists, with the recorded
  device, inode, size, and modification time, then the receipt.
- the pre-migration database snapshot directories that earlier updates kept
  (failed or rolled-back updates, and successful ones whose automatic restoration
  was unavailable), once those updates finished before the verified one started.
  The snapshot directory's name carries a transaction id, not a run id, so the
  link is the `database snapshot` location that update recorded in update
  history. Cleanup deletes only a real directory at that recorded path, under a
  name the updater gives snapshots, and only if it is still the same directory it
  listed. This reaches a snapshot under a previous install root when the update
  that took it recorded that path. Update history records the location relative
  to the home directory, or in full for a package backup outside it. Updaters
  that rebuilt a Git checkout in place kept their snapshots in the checkout's
  `.artifacts` directory, and cleanup finds those the same way. Update history
  records no usable location for a checkout outside the home directory, so
  cleanup does not find that checkout's snapshots.
- superseded original-state captures, by the rules above.

Doctor backups whose manifest predates `updateRunId` keep their previous rules: they
are removed only after Doctor marked them complete and a later successful update
superseded them; otherwise they stay and are listed.

A cleanup that ran before the update's health verification was recorded runs again
at the next cleanup point once verification lands.

Without a later verified update, cleanup decides per database, not per run: an older
backup of a database is deleted only when a newer run left a Doctor backup of that same
database whose recorded content still verifies, and only while no update recovery is
pending and no update run is unfinished. A newer run whose backup of a database is
damaged or missing stands in for nothing, and moved-aside `.migrated-<runId>` files never
stand in for an older backup (their receipt records no checksum). Backups taken by one
Doctor run are kept or deleted together. So every database with an intact backup and no
verified update after it keeps at least one intact backup. No Doctor backup or
moved-aside copy is deleted while the live database it belongs to is missing.

Cleanup never deletes:

- Doctor cron repair backups (`openclaw.sqlite.doctor-cron-*.bak`).
- backups without a manifest or receipt, including Doctor backups written before
  manifests existed and `.migrated-*` files from before receipts existed.
- a backup whose manifest names an update run with no record.
- anything a pending recovery or an unfinished update run references.
- the `.databases` snapshot the latest verified update kept because its automatic
  restoration was unavailable, and snapshots of any update after it. They wait
  for the next verified update.
- `.databases` snapshot directories that no listed update recorded with a usable
  location: cleanup reads the newest 100 updates, and only file times could order
  such a directory against a verified update. Cleanup lists those beside a recorded
  snapshot as `orphan-database-snapshot` with their size; it does not search
  other locations. Doctor reports npm snapshot directories with their size.
- files outside the state directory, the install root, and the release prefix, or
  any name the updater does not write, such as your own `openclaw.sqlite.bak`.

The update result's `recovery-artifact-cleanup` step lists what was removed with its
logical size and the total (file lengths; sparse or cloned files can release less disk
space), what was kept and why, and each file kept as
`Kept: not provably ours` with its size. To decide about those, ask your agent with
`openclaw triage`; an unmanifested backup can also be removed by stopping the Gateway
(`openclaw gateway stop`) and running
`openclaw update cleanup --include-unmanifested <path>`. A deletion that fails is a
warning on the update and never changes its outcome; the next update retries it.
The run record keeps the summary line and any warning; a cleanup that runs again after
late verification replaces them.
These rules apply when the installed updater or Gateway that finishes the update
includes them; manifests and receipts written by older builds stay protected.

`openclaw status` (including `--json`) and read-only Doctor report local recovery
copy logical bytes and counts by kind: update captures, standalone Doctor
captures, and migration originals. Recorded database snapshots count as update
captures. Each kind separates retirable, protected,
and unmanifested/orphan copies. Status uses a bounded metadata/file-size scan,
not payload hashing. An incomplete estimate reports observed bytes only;
unverified eligibility stays protected. Entry, metadata-byte, and time limits
only mark the result incomplete and never fail status, Doctor, update, or rollback.
Run `openclaw update cleanup --dry-run` for the full per-path inventory.
Logical bytes are not allocated disk blocks or a promise of reclaimed space.

Retirement is best effort. A partial removal, verification/resource limit, or
ownership refusal leaves the update successful and reports a recovery-cleanup
warning in the update output (including JSON) and, when writable, update history.
Inspect `openclaw update status` and use the manual preview below to see what
remains. Retrying cleanup never bypasses identity or dependency checks. This
behavior requires the completing updater or Gateway to include the fix; an older
running updater does not gain it merely by staging a new package.

Retire migration recovery originals and superseded original-state update captures
after you have verified that the upgrade and session history work. Start with a
preview, which can run while the Gateway is active:

```bash
openclaw update cleanup --dry-run
openclaw --profile work update cleanup --dry-run --json
```

Cleanup targets the selected profile and `OPENCLAW_STATE_DIR` / `OPENCLAW_CONFIG_PATH`
overrides. It displays that state directory and does not redirect to a managed
service. Confirm the displayed directory is the installation you intend to clean.
`--dry-run` reads configuration and recovery metadata, including existing update
history for startup-migration backups, without taking a maintenance lock, loading
plugins, or creating state.
Candidate bytes still require identity verification; historical artifacts are
listed separately as requiring verification. Protected and blocked artifacts
include reason codes.
Missing originals referenced by recovery manifests appear only as one aggregate
count, without contributing recorded sizes to byte totals. Their recovery
receipts remain available to Doctor. Interrupted disposal still appears so
cleanup can finish it.

Before applying, stop the Gateway for that same profile/state directory and wait
for other SQLite maintenance commands to finish. Stop database readers too,
including watchers that repeatedly run `openclaw sessions --all-agents --json`,
and keep them stopped until cleanup exits. Cleanup tolerates timestamp changes
from read-only WAL/SHM bookkeeping, but still rejects replaced files, size changes,
and changed database, WAL, or rollback-journal contents. A reboot can give the
same volume a new device number. When the recorded device differs, cleanup accepts
the original stored beside the destination, or its interrupted `.cleanup-*` claim,
as proof of a remount: it must be on the destination's current device with its
recorded inode, modification time, and size, and the destination must keep its
recorded inode. Cleanup then restamps the device in the existing manifest without
recording a new fingerprint, so destinations written since the migration still
qualify. A destination with a different inode always keeps its originals. Without
remount proof, for example when the original is on another device, cleanup needs
independent content evidence: it can re-verify a closed destination against a
producer-verified full original or an earlier verified destination fingerprint.
That check restamps the device and records an optional `databaseIdentity.sha256`
fingerprint. Older manifests remain readable. Scoped backups and destinations with
data-bearing WAL or rollback journals cannot supply this full-image proof.
If the contents differ or proof is unavailable, cleanup retains the originals
with `destination-verification-failed` and names the device change. Run
`openclaw doctor --fix` to check current state; Doctor does not automatically
re-certify an old backup's destination identity. Preserve those originals for
manual verification. If cleanup reports `Recovery destination
database changed; preview cleanup again.`, stop those readers, preview again,
and retry. Manual cleanup requires exclusive offline state ownership and never stops
or restarts a service itself. On owner or maintenance-lock contention, cleanup
reports `Stop the Gateway first (openclaw gateway stop --force)` before any removal.

<Warning>
Cleanup permanently removes the selected rollback originals, including branches
and metadata intentionally removed by a verified repair. Doctor restore cannot
recreate them afterward. Preserve an independent backup containing them if you
need that rollback path beyond a verified or later successful update. Current SQLite history
stays in place.
</Warning>

```bash
openclaw update cleanup
openclaw update cleanup --yes --json
```

Interactive confirmation defaults to **No**. JSON mode never prompts or grants
consent; unattended deletion requires `--yes`. Consent does not override
ownership, file identity, or dependency checks. Applicable flags (`--dry-run`,
`--yes`, and `--json`) work before or after `cleanup`; update-only flags
`--channel`, `--tag`, `--timeout`, `--no-restart`, and `--accept-capabilities`
are rejected.

### Explicitly retire an unmanifested original

For an old `.pre-startup-migration-*.bak` original that predates manifest
registration, or an orphan update capture without a matching update run, opt in
by exact path. Repeat the option for each path; it is never a wildcard or an
automatic retention rule:

```bash
openclaw update cleanup --dry-run --include-unmanifested /path/to/state/state/openclaw.sqlite.pre-startup-migration-old.bak
openclaw update cleanup --yes --include-unmanifested /path/to/state/state/openclaw.sqlite.pre-startup-migration-old.bak
```

Review the path, size, and irreversible rollback loss in the preview. Stop the
Gateway for the selected state before applying. Opt-in does not override pending
recovery references, active databases or their WAL/SHM files, file identity,
owner custody, or symlink/hardlink checks. Paths outside known recovery locations
are refused. Unmanifested copies are never added to automatic retirement. A
filename alone does not authorize deletion; the exact path and normal consent
are both required.

Cleanup compares file contents again before removal. An in-place edit is retained
even when the file's size and modification time match the confirmed selection;
preview cleanup again before retrying.

While applying cleanup, stderr reports each original being verified or retired
and each capture being removed, with its path, logical bytes, and position in the
selection. Large files can take time between these messages. With `--json`,
stdout still contains only the final result.

By default, only owner-recorded recovery artifacts with complete import evidence are
eligible. Unknown or unimported history, malformed inputs, trajectories,
forensic corrupt databases, operator backups, and unmanifested artifacts stay
protected by default. Old manifests are verified offline where possible; missing evidence
is a reason to retain an artifact. Automatic post-update retirement uses these
same eligibility rules, without adopting historical originals.
Immutable release-retention inspection is separate from this migration-backup
cleanup and remains gated on a compatible serving bridge. Its descriptor policy
and release-generation inventory record ownership without deleting directories
or snapshots. They do not make immutable releases eligible for `update cleanup`; see the
[immutable release-retention inventory](/reference/database-schemas/layout#immutable-release-retention-inventory).
Doctor's `<database>.pre-startup-migration-<id>.bak` groups, including their
`.scoped.bak` members, become eligible only
after Doctor verifies migration completion and update history records a successful
update that started later. Until then they appear as protected. An external
supervisor's native update counts once the supervisor accepts it with `update finish`.
Releases it swaps without `update migrate` are not recorded. Changed backups remain blocked; unrecorded backups remain protected unless
explicitly selected as described below; cleanup never infers permission
to delete from their filenames. Keep these files with your pre-upgrade backups
while you still need to restore the matching database generation.
`openclaw backup create` includes them by default; `--exclude-migration-backups`
omits them from that archive without removing them. The same flag also omits
Doctor's PostgreSQL backup directories (`.pre-startup-migration-<id>.postgres.bak`)
and restart-recovery originals (`.pre-startup-migration-restart-recovery-<id>.bak`);
see [`openclaw backup`](/cli/backup).
Private package, command-shim, and Git runtime backups remain owned by the update
transaction and are outside this migration cleanup. An interrupted entry in update
history does not block cleanup of otherwise eligible migration archives.

Original-state update captures in `<state-directory>.update-captures/` are listed
as well, including captures retained beside the previous default state directory
after migration. Each capture directory reports its logical bytes. The text
summary adds an `Update captures:` line with their total, candidate, and protected
bytes. Cleanup attributes update captures through update history and standalone Doctor
captures through their sealed manifests; it never reads the captured payload:

- `candidate` / `verified-update-capture`: the capture of a successful update
  whose Gateway health verification is recorded. That update retires it
  automatically when it finishes.
- `candidate` / `superseded-update-capture`: a sealed capture from a finished
  update, when a later update succeeded.
- `candidate` / `unsealed-update-capture`: a capture that never sealed (the
  update reported `Original update capture failed`) from a finished update, when a
  later update succeeded with recorded Gateway readiness verification. The
  incomplete copy may still contain useful pre-failure bytes until then.
- `protected` / `awaiting-later-completed-update`: the capture of the latest
  successful update without recorded Gateway health verification, or of any
  update that finished after it. Migration originals use the same reason until a
  later update starts or a verified update finishes after their migration.
- `protected` / `awaiting-later-verified-update`: an unsealed capture without
  a later successful update's recorded Gateway readiness verification.
- `protected` / `unfinished-update-run` or `pending-update-recovery`: the update is
  still running, or its recorded rollback has not settled.
- `candidate` / `never-activated-update-capture`: a capture from a failed update
  that stopped before repair or activation, so neither the installation nor its
  state changed. The failed update retires it automatically when it finishes;
  cleanup retires any that remain without waiting for a later successful update.
- `protected` / `unresolved-failed-update`: a sealed capture from a failed update
  that reached repair or activation and is neither restored nor repaired forward.
  It remains that update's manual recovery source.
- `candidate` / `superseded-doctor-capture`: a sealed standalone `doctor-<id>`
  capture older than the newest one. The newest sealed copy is always retained.
- `protected` / `retained-doctor-capture`: a standalone Doctor copy kept by that
  retention rule. Active recovery references remain `pending-update-recovery`.
- `protected` / `superseded-unsealed-capture`: a marked historical incomplete
  capture with no matching update run, including an unsealed standalone Doctor
  attempt, superseded by a later successful update with recorded Gateway readiness
  verification. The successor must have started after the capture was written,
  and no update recovery may remain pending. Select its exact path with
  `--include-unmanifested <path>` to preview or retire it. Missing run history
  alone never establishes that the original is safe to retire.
- `protected` / `orphan-update-capture`: a sealed update capture with no matching
  update run, outside the Doctor namespace. Its creation time appears in the
  detail. Only an explicit `--include-unmanifested <path>` can select it.
- `protected` / `unmanifested-update-capture`: an incomplete or unreadable capture,
  a directory without the capture marker or a matching manifest, and any other
  file in the capture directory. `unreadable-update-history` also
  keeps every capture protected.

Pre-migration database snapshot directories that update history records are
listed with `kind: "database-snapshot"`, their run id, and logical bytes:

- `candidate` / `superseded-by-verified-update`: the update finished, and a later
  update that started after it succeeded with recorded Gateway health
  verification.
- `protected` / `awaiting-later-verified-update`: no verified successful update
  started after this update finished. This includes the latest verified update's
  own snapshot.
- `protected` / `unfinished-update-run` or `pending-update-recovery`: the update
  is still running, or its recorded recovery has not settled.
- `protected` / `orphan-database-snapshot`: a directory with a snapshot name
  beside a recorded snapshot that no listed update recorded.
  `--include-unmanifested` does not select it.
- `failed` / `database-snapshot-retirement-failed`: removal did not finish. With
  `database.postgres.recoveryCaptures: "server"`, a snapshot's export manifests name
  capture schemas on the PostgreSQL server. Cleanup drops those schemas first, through
  the configured connection, and keeps the snapshot directory when the drop fails. Fix
  the connection, then run cleanup again.

Older `doctor-*` directories classified as `candidate` are also safe to delete by
hand while OpenClaw is stopped. Keep the newest retained copies and never manually
delete protected incomplete, unreadable, or active-recovery-referenced captures. Prefer cleanup
so the same protection checks run again under exclusive ownership.

`openclaw update status` consumes this same capture inventory and directs retained
sets to `openclaw update cleanup --dry-run`, including an exact per-path command
when explicit orphan selection is required. Preview first; remove `--dry-run`
to retire eligible sets after confirmation (or use `--yes`). Protected entries
explain why they remain retained. The candidate CLI must contain this fix;
upgrading does not change the older installed updater's cleanup behavior.

Retiring a capture deletes its whole directory, including any `candidate` and
`prepared` recovery generations inside it, under the same exclusive ownership as
the rest of cleanup. An interrupted removal leaves the remainder attributed to the
same run, so rerunning cleanup finishes it. Database snapshot directories are
removed the same way.

The JSON result contains `stateDir`, `status`, `artifacts`, `missingOriginals`, and `totals`. Each
artifact reports its path, run ids, logical bytes, outcome, and reason; update
captures also carry `kind: "update-capture"` and database snapshots
`kind: "database-snapshot"`. Totals separate candidates,
verification-required, protected, blocked, and removed bytes, including update
captures. Removal failures exit nonzero. Keep the recovery manifests and rerun
cleanup to finish recorded interrupted work; a retry does not delete a recreated
file. Removed logical bytes do not promise
equivalent physical space reclamation on cloned or snapshotted filesystems.
Only present files contribute logical bytes; absent originals and disposal
claims contribute zero. Cleanup records durable intent before removal and uses
exclusive no-copy publication. Failures are reported; retries reconcile file
operations that already completed. Manifest files are synchronized before removal;
parent directories are synchronized where supported. Windows does not provide the
same parent-directory durability guarantee.

Doctor restore reports intentionally disposed originals and pending cleanup
explicitly. Neither update nor cleanup creates an automatic full-state backup;
these recovery originals are **not a full pre-upgrade backup**. See
[Before updating: create a verified backup](/install/updating/rollback-and-recovery#before-updating-create-a-verified-backup)
for backup coverage and [Doctor recovery](/cli/doctor#session-sqlite-migration)
for restoring retained originals.
