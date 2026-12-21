---
summary: "Recover from a failed or stuck `openclaw update`: triage, rollback, downgrade, verified backups, reason codes, and the `update repair` and `update cleanup` subcommands"
read_when:
  - An update or repair failed and you need a working install back
  - Something broke after an update and you need to go back
  - You want to know when `openclaw update` can roll back automatically
  - You are creating a verified backup before a significant update
  - The Gateway did not report a final update result or did not restart
  - You are running `openclaw update repair` or `openclaw update cleanup` and need their flags or exit codes
title: "Update recovery and rollback"
sidebarTitle: "Recovery and rollback"
---

Triage, rollback, downgrade, and repair when an update fails or leaves the Gateway stopped. Part of the [`openclaw update`](/cli/update) reference. For the normal update flow, see [Updating](/install/updating).

## Before you upgrade

- Create a [verified backup](#before-updating-create-a-verified-backup) and keep the same service account, profile, and state/configuration paths.
- Compare `openclaw --version` with `openclaw status` and `openclaw gateway status --deep`. The first reports the CLI version; status reports a Gateway service that targets a different installation. In `openclaw status --json`, compare `update.root` with `gatewayService.layout.packageRootReal`; `gatewayService.layout.entrypointReal` identifies the service binary, and `gatewayService.installationDrift` explains a mismatch.
- Check the actual Node executable and version with `node -p "process.execPath + ' ' + process.version"`. The service can select a different Node than your shell. See [supported Node versions](/install/node).
- Run `openclaw update --dry-run` and inspect any named preflight check. Restore service-manager access as the owning account when requested. An unavailable manager produces a warning and skips automatic service restart; an ownership refusal requires resolving the reported mismatch before retrying.
- If installation paths differ, align entry points before considering a reinstall. On Windows, use `Get-Command openclaw -All` and `Get-Command node -All`; on macOS/Linux, use `type -a openclaw node`. Retry through the intended installation's absolute launcher and follow the updater's recovery command. Changing the shell's Node alone does not update the service definition.

An unresolved service path in preflight output means the path could not be verified, not that no Gateway is running.

### Before updating: create a verified backup

`openclaw update` keeps an automatic pre-update config copy, not a full-state recovery point. Before a significant update, create an independent verified backup:

```bash
mkdir -p ~/Backups/openclaw
openclaw backup create --output ~/Backups/openclaw --verify
```

The archive manifest records the OpenClaw version and the source paths included in the backup. The archive can contain credentials, auth profiles, and channel state, so store it with owner-only permissions and the same protection as the live state directory. See [Backup](/cli/backup) for included and omitted files.

For a byte-for-byte recovery point that includes volatile artifacts the portable archive omits (such as JSONL transcripts and logs on older file-backed installs), stop the Gateway and use a filesystem, volume, or VM snapshot.

When migrating large legacy histories, leave room for the original files, a temporary SQLite spool, and the destination database/WAL at the same time. SQLite can be larger than the original JSONL. Check free space on both the system temporary volume and the state volume. See [Session SQLite migration](/cli/doctor#session-sqlite-migration).

## Recover a failed update

Do not restore state as the first response to an update failure. First get known-good code running while preserving current state. Restore a verified pre-update backup only when older code cannot read the current config or database (see [Downgrade](#downgrade)).

After a failed interactive update or repair, OpenClaw finishes cleanup and offers **Diagnose update failure**, **Report update failure**, or **Exit** (the default). Reporting previews the sanitized issue body and requires separate confirmation. Declining or cancelling keeps the failed update's nonzero exit status.

Choosing **Diagnose update failure** opens [Triage](/cli/triage). Before launch, OpenClaw shows the agent, the saved prompt path when available, and that the agent uses your own account and tokens. Only an affirmative Yes proceeds; Enter, `n`, cancellation, or 30 seconds without an answer skips the launch, prints a manual recovery command, and preserves diagnostics. Triage starts the first directly launchable coding agent on `PATH`, in this order: Claude Code, Codex, OpenCode, then Pi. The agent keeps its existing authentication, sandbox, and approval settings, starts in your original working directory (or your home directory if that is not accessible), and stays pinned to the failed installation's state, config, and workspace paths.

- After a verified rollback, `--json`, `--yes`, non-interactive, and managed-service handoff runs do not prompt or collect automatic diagnostics.
- For other failures, updates using `--yes`, `--json`, or a non-interactive session (including piped input or output) save diagnostics and print `openclaw triage --run --update-result <path>` without starting an agent. With `--json`, triage output goes to stderr so stdout keeps the update result.
- Managed handoffs and foreground `gateway run` startup failures also collect diagnostics only.
- Dry runs and commands rejected by argument, external-supervisor, state-store ownership, handoff identity, or immutable-config checks do not collect diagnostics.

Diagnostic collection failures never hide the update failure, and a repaired installation does not change the failed update's exit code. Intentional cancellations, already-current installs, and updates still in progress do not start triage.

For a background or Control UI failure, run the installation-specific command printed on the Gateway host (PowerShell on Windows, POSIX shells on macOS, Linux, and WSL). When running triage manually, keep the same profile and state/config overrides:

```bash
openclaw triage
openclaw triage --agent codex
openclaw triage --non-interactive
openclaw triage --non-interactive --update-result <path>
```

`--non-interactive` collects diagnostics without starting an agent; `--update-result <path>` includes a saved update-failure artifact. See [unattended failure diagnostics](/cli/triage#automatic-failure-handoff).

If a Git update reports `fetch-failed` with `outputLimitExceeded: true` at `git-update-history`, see the [one-time Git recovery procedure](/install/updating/update-methods#git-update-fails-at-git-update-history).

Behavior to expect during recovery:

- Validation failures leave the serving Gateway untouched. After activation, a failed verification can [roll back](#automatic-schema-neutral-rollback) to the previous package when database schemas are unchanged.
- Avoid editing configuration during an update. Edits do not reselect the target, but a later edit that breaks startup needs correcting or `openclaw doctor` before restart.
- On Linux, systemd can unload an inactive unit after the updater stops it; the updater reloads its metadata without rewriting the definition. A service that was already stopped stays stopped.
- After activation succeeds, a failure to publish update reporting leaves the updated installation in place and does not trigger rollback. If update history already records success, a later result-publication error is a warning.
- Repair warns when configured channel accounts remain stopped or suppressed. Run `openclaw health --json` to inspect them.
- On macOS, a failed LaunchAgent state probe prints `LaunchAgent state could not be inspected` and leaves the service definition unchanged. Run `openclaw gateway status --deep` before retrying.
- On Windows, recovery restores the suspended Scheduled Task before restarting the Gateway.

Run `openclaw update repair` from a terminal outside the Gateway process tree, not through the Gateway agent's exec tool: stopping the service would kill the repair. A refused repair records `inside-gateway-process-tree` in update history, failure reports, and `openclaw update status --json`, and exits nonzero.

If service inspection times out, repair names the stalled probe. Stop the managed Gateway with `openclaw gateway stop --force` (or `systemctl --user stop openclaw-gateway` for the default systemd user service), then run `openclaw update repair` again with the same profile and state-directory overrides.

### Recover in the Control UI

**Control UI → Settings → Updates** shows the latest recorded attempt: time, before/after identities, reason code, failing step, and bounded diagnostic detail. **Update history** lists the last 10 runs with total time and, when measured, Gateway downtime. Select a run to see phase and step timings, admission checks, and error output. When the core updated but the plugin step failed, the latest run shows the plugin retry command instead of **Retry update**. **Copy debug report** shows a redacted Markdown report; over plain `http://` on a LAN, where the browser blocks the clipboard, select and copy the text.

1. Select **Check status** when the Gateway restarted, disconnected, or did not report a final result. This reads `update.status`; it does not start another update. The dialog shows **Checking status…** and then **Status refreshed.** Reconnect first if the Gateway is disconnected.
2. Open **View details** and address the recorded failing step. Use Gateway logs when you need more context.
3. Select **Retry update** only after the cause is resolved. Running sessions are interrupted while the Gateway restarts.

A failed attempt opens **Ask OpenClaw** with its recorded details. A lost connection or verification timeout appears as an unknown outcome until the expected version arrives or the attempt reports its final result. The tab remembers the latest 32 investigated attempts per Gateway and profile, so status checks and reloads do not resend them. **Diagnose update** asks OpenClaw to investigate the recorded failure; it never retries the update and never starts on load or reconnect.

**Report update failure** previews a bounded report with the OpenClaw version, platform, update target, failed phase, sanitized diagnostics, and rollback outcome. It excludes secrets, tokens, chat content, raw logs, private absolute paths, and recovery commands. Nothing is submitted until an identified administrator confirms. Named administrators get a prefilled issue to submit with their own GitHub account in the browser; only the Gateway owner or an internal system administrator can authorize the host GitHub CLI issue flow. If the host `gh` is missing or not authenticated, you get a prefilled issue link. Each attempt can be reported once; reconnecting never reports automatically.

The controls require a connected Gateway, support for the corresponding Gateway method, and administrator scope. Otherwise use the CLI on the Gateway host.

### CLI fallback

Run these on the Gateway host, not on the computer that only has the Control UI open:

```bash
openclaw update status --json
openclaw triage
```

Use `openclaw update --dry-run` to preview a new attempt. If a package update failed after installation began, follow the [installer recovery steps](/install/updating/update-methods#alternative-re-run-the-installer).

If the installed CLI is damaged or the filesystem cannot write diagnostics, triage reports that and preserves the original update error. Repair the installed command, then run `openclaw triage`. Managed updates keep their detached helper log even when the Gateway cannot start; saved artifact paths and installation-specific recovery commands stay in host output or that log, not in restart notices sent to channels.

If the updater crashes or is killed after the Gateway stops, the Gateway stays stopped unless the updater completed and verified recovery. Inspect `openclaw gateway status --deep`, fix the reported dependency or installation failure, and rerun `openclaw update` or `openclaw update repair`. A failed Git dependency install restores and rebuilds the previous runtime before an automatic restart.

### If you are stuck

- If `openclaw` cannot start after an update was interrupted on an `install-cli.sh` prefix or the durable service copy, and `lib/node_modules/openclaw` is missing, rename the leftover `lib/node_modules/.openclaw.release-link-*` link onto `lib/node_modules/openclaw`. It names the unchanged previous release. See [release directories](/cli/update/how-updates-run#release-directories-on-openclaw-owned-prefixes).
- For `openclaw update --channel dev` on source checkouts, the updater bootstraps `pnpm` when needed. If you see a pnpm/corepack bootstrap error, install `pnpm` manually (or re-enable `corepack`) and rerun the update.
- Keep a stopped, unverified Gateway stopped and preserve migrated state during repair. A reachable version retained after a schema migration can keep serving while you diagnose it.
- A restart accepted by the service owner can still fail readiness checks; inspect `openclaw gateway status --deep` before retrying.
- Check [Troubleshooting](/gateway/troubleshooting), or visit [community.openclaw.ai](https://community.openclaw.ai/) for support.

### Recover an older Linux user service

See [recovery steps](/install/updating/legacy-linux-profiles#recover-an-older-linux-user-service).

#### Restore the service after a failed reinstall

See [restore steps](/install/updating/legacy-linux-profiles#restore-the-service-after-a-failed-reinstall).

### Unattended repair on your own inference

Updates, validation, verification, and rollback do not require inference or model authentication. Validation failures discard the staged candidate while the old Gateway keeps serving.

Eligible failed updates can start one triage repair after update ownership is released. Triage targets the installation that remains, preserves migrated state, and keeps the failed update's outcome and nonzero exit code. Successful repair does not turn the failed update into a success or a verified rollback.

For an explicit repair using configured inference, run `openclaw triage --run` in a terminal on the Gateway host. Triage runs Doctor health checks, attempts up to one embedded repair turn with time and tool-call limits, and runs Doctor again. It uses the normal runtime credential resolver; unavailable inference produces an external handoff instead of a login prompt. See [Triage](/cli/triage#installation-target-and-embedded-handoff) for targeting and repair limits.

### Interrupted during an update

A signal such as Ctrl-C or `SIGTERM` during `activating`, `restarting`, or `verifying` stops forward work, including the readiness wait. The updater then recovers and reports the interruption: an update that has not finished activating rolls back and restarts the previous Gateway; a Gateway that already came up on the new version stays running. If a running Gateway owns the update, a signal stops only the progress display.

If the updater itself is killed, run `openclaw update status`, then `openclaw update repair`. Repair restarts the Gateway the update stopped. It may first report that state is undergoing offline maintenance while a surviving Doctor process finishes; retry when that process exits.

The next `openclaw update` settles plugin recovery left by a killed update and continues without a separate repair. When the killed update replaced the installed version without confirming it, began rolling back, or left the Gateway stopped, the update first finishes that version the way `openclaw update repair` does (Doctor, plugin convergence, Gateway restart) and records that work on its own repair run. On a source checkout this needs the checkout unchanged since that update installed its build. The update refuses and names the command to run (usually `openclaw update repair`) when:

- the killed update ran with `--no-restart` and the Gateway is still stopped
- finishing the installed version fails
- the Gateway started that update, or an update may still be running
- the update lease store no longer holds that update's lease (on Linux and macOS, an update killed in an earlier boot of the same machine is still settled; Windows and containers keep the refusal)
- on a source checkout, the installed build has the same version and build ID as the build it replaced

## Rollback

### Protected release rollback

Prepared-release updates of Git, npm, pnpm, and Bun installs migrate private copies of state and agent databases before publishing them. Selected PostgreSQL stores use a private server-side copy; the original schema and rows stay unchanged. Larger PostgreSQL stores use in-place migration without automatic data rollback; update output and the saved report name that limitation. Back up those stores before updating.

If a protected candidate fails, the launcher restores the previous release, local migration originals, and PostgreSQL anchors. Writes made only during the failed trial are discarded. Recovery is confirmed by the previous Gateway's readiness. An unavailable PostgreSQL server can still leave the Gateway unavailable.

If the protected copy cannot be prepared (including after a revoked `CREATE` grant), startup refuses with exit 78 and names the obstruction; correct it before retrying. `--no-restart` delays copying until the next start. Each protected schema-changing PostgreSQL update renames the affected namespace and lengthens the restart: allow server space for both copies, indexes, WAL, and retained generations. See the [PostgreSQL operator guide](/gateway/postgresql#updates-and-schema-migrations). These generations are not a full-state or off-server backup.

This protection cannot repair an installation already stranded by an earlier unprotected migration. Use a known-good build compatible with the current schema, or restore a verified matched pre-migration backup with its matching release while writers are stopped. Never lower version markers or drop namespaces to force an older build to start.

### Automatic schema-neutral rollback

This applies to in-place package updates. If a newly activated package fails verification, `openclaw update` compares shared and per-agent SQLite `user_version` values with their pre-activation values, and checks that the config file still matches what the new version's activation Doctor wrote. A changed schema version, a missing pre-existing database, or a new database at a foreign version blocks rollback. Unknown or incompatible support for a new database in the previous package refuses rollback with `rollback-state-unverified`.

When both checks pass, the updater stops the new version and restores the previous package, command shim, service definition, and exact pre-activation config bytes (written with `0600` permissions). It then verifies the restarted Gateway's service health, version/build identity, plugins, channels, and `/readyz`. Verification does not use model inference.

Doctor migrations of the main config file and its `$include` files do not block rollback, but operator edits made after activation, or changed include paths, do. If the updater cannot capture the complete include graph, it warns that automatic config rollback is unavailable and leaves Doctor repairs in place if the update later fails.

A successful rollback finishes the run as `rolled-back`, with `after.version` set to the previous version, and prints `↩️ OpenClaw update rolled back to <previous>: <reason>`. The command still exits nonzero. If the restored service fails its health check, the result records `recovery.service: "failed"`; health is reported as unverified only when verification could not run or complete. Both outcomes direct you to `openclaw gateway status --deep`. Use `openclaw update status` for the recorded reason.

Once the updater verifies that the target Gateway is serving, a late restart-health report stays a warning. An old CLI wrapper that cannot be removed after a switch from a Git checkout to a package install is also a warning: the package install is kept, and the warning names the path. Remove it, or it keeps starting the old checkout wherever it comes first on `PATH`. A wrapper owned by a system package still fails the update and rolls back.

If the config file changed after the activation Doctor pass, or databases remain incompatible, rollback is refused with `state-migrated-no-rollback`; for config edits, the next action names the blocking file. The updater preserves the failed outcome and migrated state. Use the printed diagnostics and repair command before considering an older version.

On macOS and Linux, if Doctor times out after migration, the updater stops its tracked process groups and, once they have exited, can start the installed candidate on the migrated state and verify health. The report keeps the Doctor failure and recommends `openclaw update repair`. If any writer cannot be accounted for, the report names the PIDs and keeps the Gateway stopped; follow the process-inspection guidance before retrying. If migrations remain pending, the updater reruns candidate Doctor before restarting; a refused repair reports `openclaw doctor --fix` followed by `openclaw gateway start`. Newer database schemas are never downgraded.

For pnpm and Bun, changes to sibling global packages after staging refuse automatic rollback (`rollback-project-changed`) without restoring the shared project; keep a reachable version installed, otherwise keep the Gateway stopped and follow the report's repair command. A refusal before the live swap restarts the unchanged Gateway.

<a id="automatic-checkpoint-recovery" />

### Full-state recovery requires a backup

Automatic rollback restores code and captured config. It restores pre-migration database snapshots only when the Gateway was confirmed stopped during capture, the candidate was never allowed to start, and database write fingerprints stayed unchanged through Doctor and rollback. Otherwise the updater preserves current databases and reports `state-migrated-no-rollback` with the snapshot location and Doctor recovery guidance. Snapshots taken while a Gateway may still be writing are for manual recovery only. The updater does not create or replay a full-state checkpoint.

Migrated files are kept as `<database>.migrated-<runId>` for inspection, with a `<database>.migrated-<runId>.receipt.json` that records what the rollback moved; the next verified successful update deletes them (see [what automatic cleanup deletes](#what-automatic-cleanup-deletes)). Snapshots whose write generations could not be sealed, and snapshots from rollback, failed, or refused updates, are also retained. Doctor reports older npm snapshot directories with their size and removal command. Confirm no update is in progress before manual cleanup. See [Recovery limits](/cli/update/how-updates-run#recovery-limits) for disk requirements.

An existing pending checkpoint-recovery record blocks further mutable updates. Do not remove or alter retained artifacts to force a clean status, and do not use `update finalize` to bypass the refusal. An interrupted or refused restore is not a successful rollback.

### Downgrade

Downgrading the package does not reverse config or database migrations. Once state has migrated beyond an older release's supported format, the supported recovery is to restore a verified pre-update backup with its matching OpenClaw release. Verify the upgrade and your session history before retiring recovery originals with `openclaw update cleanup`.

Prefer `openclaw update` for downgrades. A raw `npm i -g` replacement does not keep the previous package or run recovery. For a target that can read the current state, preview and use the managed path:

```bash
openclaw update --tag <known-good-version> --dry-run
openclaw update --tag <known-good-version>
```

The updater checks compatibility and asks for downgrade confirmation. If the saved channel is `extended-stable`, add `--channel stable` for an exact one-off tag. Supported targets finalize the config writer stamp, restart the service, and verify the running version. Follow the printed recovery guidance if activation is refused; do not bypass a newer-schema or newer-config refusal.

When an older Gateway service refuses newer-written config, run the newer OpenClaw binary or reinstall the service from that newer installation. Service startup ignores `OPENCLAW_ALLOW_OLDER_BINARY_DESTRUCTIVE_ACTIONS=1`, including values in systemd's environment or unit drop-ins. That override is for intentional CLI recovery actions only; it does not reverse migrations or bypass database compatibility checks. Changing either version marker (the database schema or the config's `meta.lastTouchedVersion`) does not undo a migration. Repair the installed version with `openclaw doctor --fix --non-interactive`, or restore a backup.

<Warning>
Fresh shared-state databases created after tenant-container management was retired omit `fleet_cells`. Older revisions that require this table can reject them even when the numeric schema version matches. Do not reconstruct the retired table or alter schema markers to bypass validation. Continue with the current release, or restore a complete verified backup with its matching older release.
</Warning>

If a rollback reuses the queue while WhatsApp replies are still waiting, the older version may not recover the saved group context, and some saved group text can stay in a failed queue entry until normal pruning removes it.

When the update report identifies retained originals, use the [Doctor recovery command](/cli/doctor#session-sqlite-migration) before cleanup. Restoring legacy session artifacts does not reverse SQLite schemas or restore sessions created only in SQLite. If the older release cannot read the current state, restore the pre-update backup using [Restore a full archive](/install/backups#restore-a-full-archive). Preserve the current state separately first: restoration discards changes made since the backup. Keep the Gateway and other writers stopped throughout. Reinstall the matching package through the installation's package manager; a backup archive does not contain the package.

A complete recovery point covers these together, from one backup generation:

- The matching OpenClaw package version or source revision and built runtime.
- `openclaw.json`, including `meta.lastTouchedVersion`.
- `state/openclaw.sqlite` and every `agents/<id>/agent/openclaw-agent.sqlite`, including databases at configured paths outside the default layout.
- The workspaces, credentials, and retained originals needed by that installation.

Do not combine a pre-update config or shared database with a post-update per-agent database, or the reverse. Model auth profiles live in each `openclaw-agent.sqlite`; files named `auth-profiles.json.sqlite-import.<id>.bak` or `auth-state.json.sqlite-import.<id>.bak` are migration inputs, not the live credential store. Never copy only the main `.sqlite` file from a live WAL database, and do not mix a restored database with `-wal` or `-shm` files from another generation. Use `openclaw backup create --verify` for a WAL-aware archive; see [Backup](/cli/backup).

A verified update that cannot remove an obsolete package backup still succeeds with a warning that names the backup. For an npm link to a dev checkout moved aside during a switch to a package install, see [replacing the package directory](/cli/update/how-updates-run#replacing-the-package-directory). If a launcher backup cannot be restored, the update error names the launcher and the retained backup path. If package or launcher backup verification fails, the report names up to five differing paths and fields (such as `sha256`) and the retained failed copy. An older installed updater, including 2026.9.4, can refuse these checks before the target runs; use the [manual package-manager update procedure](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun) for that first update.

During recovery, stop an enabled [auto-updater](/install/updating/automatic-updates#auto-updater) from reapplying the newer release by setting `OPENCLAW_NO_AUTO_UPDATE=1` in the Gateway environment. After recovery, verify the running installation before cleanup:

```bash
openclaw --version
openclaw health
openclaw gateway status --deep --json
openclaw doctor --lint --json
openclaw update cleanup --dry-run
```

## Reason codes

- `dirty`, `no-upstream`: repair the source checkout before retrying.
- `runtime-artifact-publication`: the affected Gateway is running or cannot be verified offline. Inspect `openclaw gateway status --deep`, stop it through its service owner, and retry. On macOS, a loaded LaunchAgent can respawn even when disabled; `openclaw gateway stop` unloads it. When the update names another Gateway that uses this installation, that is a second profile's Gateway, such as a [rescue bot](/gateway/multiple-gateways#updating-with-a-rescue-bot). Stop it with `openclaw --profile <name> gateway stop` (add `--force` from a non-interactive shell), retry the update, run `openclaw --profile <name> doctor --fix`, then start it again. The updater does not stop or restart another profile's Gateway.
- `update-ledger-busy`: another process held the state database's write lock beyond the update step budget. The command exited successfully without starting a run. Retry once the Gateway's writes settle. `openclaw update status --json` shows the previous run.
- `plugin-target-unavailable`: an enabled npm plugin has no resolvable target for the selected core, or its registry metadata could not be read. The refusal names the plugin, package target, and registry error before anything changes. Retry after publication or registry recovery, use `openclaw update --tag <older-version>`, or disable the plugin and retry. Extended-stable rejects `--tag`; retry later or switch channels. `--dry-run` performs the same check.
- `preflight-insufficient-space`: free space on the filesystems holding preflight staging (the checkout's `.artifacts` area on POSIX) and the package-manager store, then retry. See [Git checkout flow](/cli/update#git-checkout-flow).
- `preflight-local-replay-conflict`: a local commit on a dev checkout conflicts with every update candidate tried. The failure names the commit and conflicted paths. Rebase the local commits onto the update target and resolve those paths, or drop them, then retry.
- `deps-install-failed`, `build-failed`, `ui-build-failed`: inspect the failing step, fix the dependency or build error, then retry.
- `global-install-failed`: the package-manager install, staging, verification, or launcher swap exited nonzero and the updater attempted rollback. The report's `Rollback outcome` line and `openclaw update status` say whether the previous install was restored; confirm with `openclaw gateway status --deep`. The failing step's stderr tail is kept in the run record and under `logs/support/` in the state directory. `EACCES`, `EPERM`, or a prefix mismatch mean the global prefix is custom or not writable; fix ownership and permissions, then retry. Re-run the [installer](/install/installer) if the package install is incomplete. On 2026.9.3 and 2026.9.4 updaters, `Package rollback launcher backup changed` (macOS umask mismatch) and a 30-second package fingerprint timeout on slow disks repeat on retry; install the target once with the [manual package-manager procedure](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun).
- `ETARGET`, `E404`, or `EINTEGRITY` during `package-install`: the report names the npm error code and dependency. Updaters retry once with npm's `--prefer-online` or Bun's `--no-cache` and record a stale-cache warning on success. If `ETARGET` or `E404` persists, run `npm cache verify`, check the registry or mirror, and run `npm view <spec> version` before retrying. Older installed updaters without the retry need the [manual install procedure](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun) once.
- `runtime-verification-failed` near 300 seconds at `candidate gateway canary` when updating from 2026.9.4: that updater shares a five-minute deadline across snapshot and candidate checks, even with a larger `--timeout`. Use the [manual package-manager procedure](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun). See [#144858](https://github.com/openclaw/openclaw/issues/144858) and [#154381](https://github.com/openclaw/openclaw/issues/154381).
- `Plugin dependency <name> is unresolvable inside the temporary update copy`: an undeclared optional package was found only above the rehearsal directory; inspection ignores it and continues with a warning. After two identical candidate Doctor failures for the same version, automatic updates pause. Inspect `openclaw update status --json`, fix the cause, and run `openclaw update`. A new candidate version also clears the pause.
- `doctor-failed`: run `openclaw doctor` on the Gateway host, resolve its findings, then retry. See [Doctor](/cli/doctor).
- `restart-disabled`, `restart-unavailable`: restore a supported supervisor or enable Gateway restarts before retrying.
- `restart-unhealthy`, `restart-revision-mismatch`, `restart-revision-unavailable`: inspect Gateway service health and its install root before retrying.
- `managed-service-handoff-*`: check status first. If the handoff stopped, use the CLI on the Gateway host to keep the full diagnostic output. Handoff failures record a failure kind (runtime or spawn, permission or service refusal, ownership refusal, control-channel failure, timeout, early helper exit, or preparation failure). A failure before ownership transfer means the Gateway kept serving; otherwise check `openclaw update status` and `openclaw gateway status --deep` before retrying.
- `missing-tool` for npm: the Gateway service may not see the npm your shell uses. Install npm alongside the Node.js executable in the directory the updater names, then retry. You do not need to copy your shell's `PATH` into the service.

Unknown reason codes remain visible. Check the Gateway logs before retrying.

If an update health check emits a complete lint report but does not exit before its deadline, the failure reports completion and process termination separately. Without a complete lint report, a deadline does not establish that the checks finished.

## Known failures

### Doctor cannot enter maintenance during finalization

`finalize:doctor` can report `Doctor could not enter maintenance` when a Gateway still owns the selected state directory. A starting or serving Gateway holds that ownership for its entire process lifetime. A non-Gateway holder, such as a CLI command or embedded agent run, gets up to 20 minutes by default to finish (less on a slow host); Doctor prints its PID and progress while it waits. The same applies to a process that only has an agent database open (`An agent database is in use`). An idle CLI closes an unused agent database about 30 seconds after last use; one started from an older release can keep it open for up to 30 minutes, so stop it first.

These refusals finish the update with a recorded warning when no data is at risk; Doctor and plugin maintenance stay pending. Resolve the reported ownership problem, then run `openclaw update repair`. Check `openclaw update status --json` and `openclaw gateway status --deep` for pending migrations and health. Do not delete lock files to force entry.

When state ownership is lost during Doctor or plugin finalization, update history keeps a `lease loss` reason when known: `expired`, `replaced`, or `missing`, plus `storage-failed` or `admission-failed` for heartbeat failures.

On Windows, `windows-task-inspection-failed` means OpenClaw could not query Task Scheduler. Check Task Scheduler availability and the service account's query permissions, then run `openclaw gateway status --deep`. Reports include the failure category and, when available, the errno, HRESULT, exit code, or timeout; keep them when reporting the problem.

### Node and global install permissions

For `node-runtime-preflight`, upgrade the runtime named in the message to a version that satisfies both the candidate's engine range and the updater's supported Node range; the suggested version is the lowest release in that intersection. Follow the steps for your runtime manager (nvm, fnm, Volta, or system Node). The next step runs `update` through the original installation's absolute `openclaw.mjs` launcher with the selected Node. Extended-stable recovery uses `--channel extended-stable`; other package channels keep the inspected version with `--tag`. If an already-current service is stopped or its definition cannot be refreshed, have its deployment owner select the supported Node in that definition: switching the shell runtime does not change a service's pinned Node path. If the ranges do not overlap, install a supported Node and select a compatible OpenClaw target. See [Node.js](/install/node).

Keep the same service account, profile, and state/config overrides. Recovery restores the recorded service selectors, including overrides absent from your shell (not credentials). Containers redeploy the target image with the same state/config mounts.

`global-install-foreign-destination` means the package destination is foreign or its ownership could not be established. An existing npm-global installation keeps its own prefix even when nvm, fnm, Homebrew Node, or an npm prefix change selects a different prefix in the shell; pnpm global installations do not use this check. The destination must be empty, or resolve to the running installation or selected managed service with any launcher pointing inside that package. An unreadable destination stops the update before staging. The report names the destination prefix, package, launcher, running installation, and ownership cause. Switch the runtime back and retry through the retained absolute launcher. Alternatively, with the destination owner's agreement, run the printed `gateway install --force` command to bind the service to that installation, then update; `--force` cannot replace a protected service definition or sealed mount. If the CLI and service point at different installations, follow [Gateway service recovery](/cli/doctor/recovery#gateway-service-recovery).

For `global-install-permission-denied`, check the named directory and owner. If you own it, the message gives a scoped `chmod u+rwx` command. For an administrator-owned npm prefix, have that account perform the update or grant the updater write access. Do not run the whole updater with `sudo` (it can select a different home and service account) and do not recursively change ownership of a shared system prefix. A personal install can use a [user-writable npm prefix](/install/node#permission-errors-on-npm-install-g-linux). Inside a container, pull or build the target image and redeploy with the same mounts; package changes inside a running container are not durable.

If an updater reports a receipt or journal with `nlink=2` (or higher), let updater workers finish, then run `openclaw doctor --fix` from the affected installation and retry. Do not weaken recovery permissions or delete the activation journal. If OpenClaw 2026.9.7 or 2026.9.8 reports `Package publication recovery permissions are unsafe`, Doctor cannot clear it: use the [manual procedure](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun) once.

### System-scope systemd services

A system-scope Gateway service does not block a package update when the invoking account can write the installation. `openclaw update --yes` and the Gateway update action update the package and record a warning with the exact restart command, such as `sudo systemctl restart openclaw-gateway.service`. The updater never stops or restarts the system service or invokes `sudo`. Restart the unit named in your result after the update, then check `openclaw gateway status --deep`. Pending Doctor or plugin maintenance is recorded as a warning; run `openclaw update repair` after resolving it.

If the installation is not writable, the update stops with `managed-service-handoff-failed` and prints the package-update and restart commands for the owning account to run.

An installed updater that reports `Managed update handoff requires a user-scope systemd unit` refuses before loading the candidate. Use the [manual package-manager procedure](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun) once, then restart the named system unit.

### Debug logging blocks the update handoff

With console logging at `debug`, a foreground update can fail with `managed-service-handoff-failed`; the old Gateway keeps serving with no data loss. Affected **installed** versions:

- Stable: **2026.9.6–2026.9.9** and **2026.10.1–2026.10.5**.
- Extended-stable: **2026.9.33**.
- Prereleases: **2026.10.1-beta.1–2**, **2026.10.5-beta.1–4**, and **2026.10.10-beta.1–2**.

For this update, set `logging.consoleLevel` to `"info"` and remove any `OPENCLAW_LOG_LEVEL=debug` override from the Gateway and update command environment. File logging can stay at `logging.level: "debug"`. Run `openclaw update`, then restore your logging settings. See [logging configuration](/gateway/logging#configuration). Version **2026.9.5** and versions containing [#177563](https://github.com/openclaw/openclaw/pull/177563) are not affected.

### Extended-stable 2026.9.33 to development builds

Direct updates from **2026.9.33** and **2026.9.34** work when the target contains the fingerprint repair in [#184547](https://github.com/openclaw/openclaw/pull/184547). Older targets can fail activation with `SQLite migration source changed after update capture`; this alone does not mean another process changed the database. The failed update preserves databases and snapshots but may leave the Gateway stopped with the candidate installed.

Create a [verified backup](#before-updating-create-a-verified-backup) and stop other OpenClaw processes using the same state. If the target predates the repair, go through **2026.10.5**, with console logging at `info` for both updates:

```bash
openclaw update --channel stable --tag 2026.10.5
openclaw --version
openclaw gateway stop
openclaw update --channel dev
openclaw gateway start
```

Continue only after `openclaw --version` reports `2026.10.5`. For a foreground Gateway, stop and restart it from its original terminal or supervisor. If the direct update already failed, preserve its snapshots, run `openclaw update repair`, and follow its process-ownership instructions. Once the named old updater processes have exited:

```bash
openclaw doctor --fix
openclaw update repair
openclaw gateway start
openclaw gateway status --deep
```

Do not delete update records, change schema markers, or discard recovery files to bypass the refusal.

### Candidate migration rehearsal timeouts

A candidate check that exhausts its budget reports `candidate-migration-rehearsal: <step> exceeded budget after <n> s (<last output>)`. The last output is an observation, not proof the check completed; keep it when reporting a slow migration. An explicit `--timeout` controls the candidate check deadline.

The published 2026.9.3 and 2026.9.4 updaters share a five-minute deadline across snapshot preparation and candidate checks, and `--timeout` cannot extend it. 2026.9.3 can also report a skipped repair with "could not provide a usable inference route" after a rehearsal timeout; inspect the original failed step instead. Current updaters record `candidate-checks-timeout` and do not run inference repair for that failure. If the installed updater cannot finish, use the [manual package-manager procedure](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun) with an exact compatible target.

### Published 2026.9.4 on large agent fleets

On large fleets, published 2026.9.4 can spend many minutes preparing model catalogs after its HTTP listener binds, and can lose HTTP responsiveness without any update. A retained package, PID, or `serviceRestartSafe: true` does not prove the previous Gateway is serving. See [the investigation](https://github.com/openclaw/openclaw/issues/151295).

Preserve the update report and a [verified backup](#before-updating-create-a-verified-backup). Keep the same service account, profile, package manager, and installation prefix. Have the installation's owner stop the Gateway and other writers, then use the [manual package-manager procedure](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun) with an exact target compatible with the retained state. If the retained binary cannot read current state, follow [Downgrade](#downgrade). Verify the serving version/build through an authenticated Gateway RPC and check `/readyz` before declaring recovery or removing backups.

### Headless nodes waiting on 2026.9.6

A headless node on published 2026.9.6 with default plugins prepares an automatic update but never activates it, logging `node auto-update <version> is ready; waiting for active work to finish`. Update it once and restart:

```bash
openclaw update
openclaw node restart
```

For a foreground node, stop `openclaw node run` and start it again.

### Candidate Doctor stack overflow

Chat-triggered updates to 2026.9.6 can fail with `authority-check-failed: Maximum call stack size exceeded`, sometimes preceded by `Update history reconciliation could not complete`. Update to a corrected candidate through the installed updater; running the older installation's standalone Doctor cannot fix it. There is no supported command to reset update history, and neither `update repair` nor `update cleanup` clears it. Keep history and backups rather than deleting database rows.

### Docker image-layer package updates

Docker OverlayFS can reject moving an npm package installed in an image layer with `EXDEV`. Current updaters copy and verify the package instead. The first update from **2026.9.7 or 2026.9.8** still needs a manual hop. Prefer rebuilding the Docker image with the desired version. For an in-container replacement, follow the [manual update precautions](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun), including a verified backup and stopping the managed Gateway, run `npm install -g openclaw@<version>`, then run Doctor and, if needed, `openclaw update repair` before restarting through the service manager.

### Snapshot and parse failures from older updaters

These run in the installed updater before the target starts, so a newer target cannot fix them:

- `Update state snapshot failed (exit): Assigning to rvalue (308:4)` from 2026.9.5 or 2026.9.6, or `Cannot use 'import.meta' outside a module` from 2026.9.5: a plugin dependency (for example `@jsquash/png` or `@jsquash/avif`) uses syntax the updater cannot parse. Disable the plugin for one update:

  ```bash
  openclaw plugins disable <id>
  openclaw update
  openclaw plugins enable <id>
  ```

- A database that "did not stabilize after 10" attempts while the Gateway keeps writing (2026.9.5): stop the service through its service owner (for a Linux user service, `systemctl --user stop openclaw-gateway.service`), run `openclaw update` from a separate terminal, then start the service. Do not start a second updater if shutdown hangs.
- Windows `mkdir ENOENT` with a `?\` segment in the snapshot path (2026.9.4 and older): use the [manual package-manager procedure](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun) once to install 2026.9.5 or later.
- `Update snapshot cleanup could not be confirmed` (reason `candidate-snapshot-failed`): retrying repeats it and `openclaw update repair` cannot finish it. Install the target once with the [manual npm, pnpm, or bun procedure](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun). Include `openclaw update status --json` (with the nested `cause`) when reporting it.
- `candidate-snapshot-failed` listing Workboard card-child rows referencing missing `workboard_cards`: stop the Gateway, run `openclaw doctor --fix` with Workboard enabled on a build with the [Workboard repair](/reference/database-schemas/integrity-and-recovery#workboard-orphaned-card-rows), then retry.

### Plugin repair warnings

`post-update-plugins` / `plugin-convergence` with `post-plugin-doctor-execution-failed` records a Doctor child failure after the package installed as a warning and continues to readiness checks and activation. `openclaw update status` shows it even when the update succeeds.

A throwing plugin config-repair hook leaves that plugin's input unchanged and names the plugin. Repair the plugin, then run `openclaw doctor --fix` or `openclaw update repair`. A live or unverified Gateway, state-migration or config-write refusals, and a Doctor child whose shutdown could not be confirmed remain blocking.

A tracked plugin whose payload is unavailable is marked unavailable; its configuration and pending migration inputs are preserved, and Gateway readiness is not blocked. `openclaw update status --json` lists pending plugin migration warnings. Run `openclaw update repair`, then `openclaw doctor --fix` after restoring access to the plugin source.

Missing configured `plugins.load.paths` produce `configured-plugin-path-unavailable`; permission, I/O, and other inspection failures produce `configured-plugin-path-inspection-failed` with the original error. Both let the update continue and preserve uninspected plugin, channel, and model settings. Restore the path or correct its `plugins.load.paths` entry (or fix permissions), then run `openclaw doctor --fix`.

An `ENOENT` path containing `openclaw-plugin-build-` means a runtime source capture is missing. Run `openclaw plugins reload <id>`, or reinstall the plugin if its payload also needs repair. On older releases that reject enable, uninstall, and reinstall for this, restart the Gateway through its service owner first. See [plugin source lifetime](/plugins/architecture#runtime-instance-and-source-lifetime).

Older releases can keep large `openclaw-model-catalog-*` temporary directories. Upgrade, then run `openclaw doctor` to inspect them; on Linux and macOS, `openclaw doctor --fix` removes them when no other OpenClaw process is running. Do not delete captures by age. Windows host-wide legacy capture cleanup is report-only.

### Agent schema markers disagree

`Agent schema markers disagree for <path>` means the agent database's SQLite `user_version` and its ownership metadata's `schema_version` disagree. OpenClaw refuses migration because neither marker alone proves which data conversions ran. `openclaw doctor --fix` cannot safely reconcile this state. Do not edit either marker by hand.

1. Stop the Gateway through its service owner. Preserve the whole state directory, including the database at the reported path and its SQLite sidecars (`-wal`, `-shm`, and `-journal`, if present).
2. If you have a verified backup from before the disagreement, restore it into a fresh directory:

   ```bash
   openclaw backup restore <archive.tar.gz> --target <fresh-directory>
   ```

   Follow [Restore a full archive](/install/backups#restore-a-full-archive) before activating the restored state. Restoring an older backup does not preserve later changes.

3. Without a verified backup, [get support](/help/support). Collect the database path, the full refusal text, and the output (or failure) of `openclaw status --json` with the same profile and state/config overrides. Do not upload the database publicly, and review status output for private details before sharing it.

### Interrupted state restore

Update commands, including `update repair`, refuse with `Interrupted shared-database publication left <path>` when a `.openclaw-restore-<id>-<n>` directory sits beside the shared state database. A state restore moved the original database into that directory and stopped before publishing its replacement, so the directory may hold the only copy of your original state. OpenClaw does not finish this restore automatically, and update commands stay read-only.

Do not delete, rename, or move the directory. To continue:

1. Stop the Gateway through its service owner and copy the whole state directory, including the `.openclaw-restore-*` directory, to a safe location.
2. If you have a verified backup, restore it into a fresh directory with `openclaw backup restore <archive.tar.gz> --target <fresh-directory>` and activate it as described in [Restore a full archive](/install/backups#restore-a-full-archive).
3. Without a verified backup, keep the copy and [get support](/help/support). Include the refusal text and a listing of the directory, not database contents.

### Retained legacy session history

Invalid entries in a legacy `sessions.json` and malformed JSONL transcripts do not fail an update when Doctor can verify the imported SQLite state. Doctor skips entries without a valid session ID, imports the readable transcript prefix, and reports the file and reason in its migration report and in `openclaw update status --json`. Damaged originals stay in the protected migration archive; update cleanup does not discard them.

Preserve the named files and your pre-update backup. Inspect them with `openclaw doctor --session-sqlite dry-run --session-sqlite-all-agents --json`. Changed or newly appeared transcripts can contain history absent from SQLite and still block readiness: check `openclaw update status --json`, stop the Gateway, and run `openclaw doctor --session-sqlite recover --session-sqlite-all-agents` before retrying. See [session recovery](/cli/doctor/sqlite-maintenance).

### Skipped legacy audit recovery

Doctor moves legacy audit files without copying them, so appends from an older CLI are not lost. If the filesystem rejects both no-replace rename and hard links, Doctor preserves the audit files and reports a warning with the filename and a command for that state directory; other repairs and finalization continue. Restore hard-link support, or stop the Gateway and all CLI writers before moving the complete state directory to a compatible filesystem, then run the reported `openclaw doctor --fix` command (update `OPENCLAW_STATE_DIR` in it if the directory moved).

When a legacy audit raw archive changed other than by append, Doctor preserves it beside itself with a `.quarantined-<date>-<id>` suffix, names the path, keeps existing SQLite rows, and does not repeat the warning. An empty raw archive without a checkpoint whose sanitized companion still has history is also quarantined. Quarantined raw archives stay local and are excluded from portable backups.

Doctor leaves sources in place with a `skipped` migration receipt and a warning when a raw archive has no checkpoint and begins with ambiguous whitespace, or cannot obtain a durable checkpoint. When the sanitized companion is missing or shorter than its checkpoint, Doctor warns and continues if every raw record is already in SQLite; otherwise it refuses. Restore the named sanitized companion from a verified backup, then rerun `openclaw doctor --fix` against the same state directory. An unsafe recovery failure, such as an interrupted archive that cannot be restored, still stops Doctor.

Preserve the reported source, its sanitized companion (for example `logs/config-audit.jsonl.migrated` beside `logs/config-audit.jsonl.migrated.raw`), and any recovery journals or backups. Follow [backup guidance](/install/backups) before attempting recovery. Do not delete or rewrite archives or checkpoints to suppress the warning; it repeats on later Doctor or `openclaw update repair` runs until resolved. There is no supported sanitized-only import when the raw archive is unusable.

### Retained updater runtime

An update can keep its running code in an `openclaw-update-runtime-*` directory beside the installation or in the system temporary directory, recorded as `Runtime retained at <path>: <reason>`. A later update or `openclaw doctor --fix` removes it once no process uses it ([Doctor checks](/cli/doctor/checks)). On a prepared-release install, `openclaw update` runs this cleanup first unless `--timeout` is under 20 minutes; the Gateway's `update.run` and automatic updates do not. Doctor also checks the managed service's `TMPDIR`, `TMP`, and `TEMP` directories. Inside a container, cleanup keeps runtimes because host processes are not visible. A directory with this name that OpenClaw did not create is reported and never deleted. Run `openclaw doctor --fix` before uninstalling; manual removal on Windows needs the extended-length path prefix ([Uninstall](/install/uninstall#remove-the-cli)). If Doctor cannot verify ownership or process liveness, it preserves the directory and reports why.

On Proxmox LXC and other containers that refuse file cloning (`FICLONE`), updaters using `@openclaw/fs-safe` 0.23.1 or later fall back to a guarded byte copy. Do not disable native filesystem support to bypass cloning: Doctor's state migrations require it. For the first hop from 2026.9.7 in an affected container, install a fixed release manually with npm.

## Original state captures

At a direct CLI update's first state change, the updater tries to keep the original config, its includes, local databases, their agent trajectory directories, and declared plugin migration resources in `<state-directory>.update-captures/<run-id>`. An already-current update copies only when it repairs something, and a refused update copies nothing. Each database copy is a coherent SQLite image even if the Gateway keeps writing.

Standalone `doctor --fix` keeps a separate pre-repair copy and keeps only its newest sealed capture; older ones are retired and named in the debug log (`openclaw --log-level debug doctor --fix`). It can reuse that capture when every file still matches exactly, including file-backed trajectories. `--full-integrity-check` always takes a fresh capture. Take a verified backup when you need a long-term copy, and retire superseded captures with [`openclaw update cleanup`](#update-cleanup).

Captures are evidence for manual recovery, not a safe rollback point. Capture is best effort: when it fails, the update warns **NO ORIGINAL-STATE SNAPSHOT**, names the step and source paths, keeps the warning in JSON and the run record, and proceeds. If free space is insufficient, the warning says **this update has no original-state snapshot to restore from**, with needed and available bytes. The update does not delete older copies to make room. A failed publication that leaves `manifest.json.partial` marks the capture incomplete; keep both files for inspection.

The updater disables optional debug-proxy persistence, so an update that skips Doctor can leave local HTTP tracing disabled for that invocation. Direct updates, including `--dry-run`, report this when debug capture is enabled.

Use `openclaw update status --json` to inspect retained evidence. Doctor copies appear as `manual`, unfinished captures as `incomplete`, and captures for another state directory, configuration or run as `unreadable`, naming what they recorded; preview them with `openclaw update cleanup --dry-run`. Captures are recognized by their `.openclaw-private-update-capture` marker. Inspect originals before restoring. Take a [verified backup](#before-updating-create-a-verified-backup) before an upgrade when you need a complete recovery copy.

### Inspect migration preservation

When both the original and post-migration state have sealed captures, compare them without opening live databases:

```bash
openclaw database verify-preservation /path/to/original/manifest.json /path/to/candidate/manifest.json \
  --original-sha256 <recorded-original-manifest-sha256> \
  --candidate-sha256 <candidate-manifest-sha256> --json
```

Use the original digest recorded before migration; retained captures must stay at their recorded locations. The command verifies each capture's manifest and payload hashes and checks that session generations, retained transcript bytes, snapshots, plugin rows, schema objects, row identities, SQLite application IDs, and file modes survived. It supports agent schemas 24 and 25, the current shared-state schema, and unchanged declared plugin SQLite stores; other transitions fail as unsupported. Unchanged missing resources and classified history gaps produce `preserved-with-warnings`; changed or unreadable evidence exits nonzero.

The inspection handles at most 4096 resources and 512 tables per database and may take time on large captures. It does not authorize migration, rollback, startup, or activation.

## `update repair`

Rerun update finalization when the core package changed but later work did not finish: post-core plugin sync, managed npm plugin metadata, registry refresh, or Doctor repair. Also use it after an updater was killed or an update left the Gateway stopped.

```bash
openclaw update repair
openclaw update repair --channel beta
openclaw update repair --json
openclaw update repair --accept-capabilities
```

| Flag                                             | Description                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--channel <stable\|extended-stable\|beta\|dev>` | Persist the core update channel before repair. For extended-stable, eligible official npm and trusted official ClawHub plugins that follow bare/default or `latest` intent target the exact installed core version. Extended-stable repair is rejected on Git checkouts without changing config. |
| `--json`                                         | Print machine-readable finalization JSON.                                                                                                                                                                                                                                                        |
| `--timeout <seconds>`                            | Override each repair phase deadline in seconds. Defaults vary by phase (see below).                                                                                                                                                                                                              |
| `--yes`                                          | Skip confirmation prompts.                                                                                                                                                                                                                                                                       |
| `--accept-capabilities`                          | Accept each plugin's reviewed capability changes while repairing plugin state.                                                                                                                                                                                                                   |
| `--no-restart`                                   | Accepted for parity; repair does not request update activation. The repair parent restores a Gateway stopped for maintenance or by the recovered update's managed handoff.                                                                                                                       |

An invalid `--channel` exits with status 1 without changing the configured channel. With `--json`, stdout contains a JSON error object (`ok: false`, `error.type: "cli_error"`) and stderr keeps the diagnostic. You can place `--json` before or after `repair`.

### What repair does

Full finalization runs `openclaw doctor --fix`, reloads the repaired config and install records, syncs tracked plugins for the active update channel, updates managed npm plugin installs, repairs missing configured plugin payloads, refreshes the plugin registry, and writes install-record metadata. If plugin migrations remain deferred, it runs another fresh Doctor in the same repair. It does not install a new core package or request update activation. Human output ends with a result that distinguishes completion, completion with warnings, and failure.

- **Gateway restart.** Repair stops the managed Gateway for maintenance and restarts and verifies it afterwards, including when a Doctor child fails. When update history shows the update stopped the Gateway and never verified it again, repair starts it through its service manager and verifies readiness, reporting `restart: true`. A Gateway stopped by its operator stays stopped, with a warning to run `openclaw gateway start`. If its service definition points to a different installation, repair reports the installation repair command.
- **Ownership.** If state ownership or a maintenance lock is held, repair refuses with `Stop the Gateway first (openclaw gateway stop --force)`. Stop the Gateway for the same profile/state directory and retry; `--force` is required from a non-interactive shell. On macOS, if stop cannot unload the LaunchAgent, use the exact `launchctl bootout` command printed in the refusal from the owning user's GUI session.
- **Another live update.** An update whose driver is live or cannot be inspected blocks repair. The refusal names the run, phase, driver PID, host, start and last-activity times, and liveness (`alive` or `not observed`). Wait for it to finish, or stop the named driver on its host, then rerun `openclaw update repair`.
- **Killed handoffs.** Repair can reclaim an interrupted handoff once every recorded owner process is provably dead and no remaining process references its run, or after a 45-minute grace when owners are unknown. A Gateway started inside that window keeps repair refusing with `Handoff descendants remain alive or unverified` and its PIDs: run `openclaw gateway stop`, rerun `openclaw update repair`, then `openclaw gateway start`. On Linux with restricted `/proc`, retry from the original account; on Windows, run repair as the same account that started the update.
- **Cancelled custody.** An updater cancelled before releasing the installation makes `openclaw update` refuse with `Another update executor owns this installation`. `openclaw update repair` settles it once all recorded processes have exited and records `finalize:handoff-settlement`. If it cannot, JSON reports `status: "warning"`, a `nextAction`, and `retainedUpdateCustody` (`key`, `owner`, `leaseVersion`, `lastActivityAt`, `reason`), and standalone repair exits with code **2**. Stop the named processes, wait out the stated grace, or complete the recorded restoration, then retry. An installed CLI without this repair needs a manual install hop (the package hop or [updating a source checkout](/install/updating/update-methods#source-checkout-servers-reference-script)) first.
- **Same state.** Use the same profile and state overrides as the failed update; repair needs that update's run in the selected state database.
- **Stale history.** When the installed Gateway is healthy and only an inactive history row remains, repair records it `failed` / `abandoned` and exits successfully without Doctor or a service stop. Successful repair acknowledges abandoned runs among the latest 100 history records; the failed outcome stays recorded. Rows from untouched 2026.9.2-era admissions heal automatically after 24 hours with reason `legacy-driver-expired`. JSON lists reconciled runs in `reconciledRuns`, with `status: "ok"`, `mode: "repair"`, and `restart: false` for the lightweight path.

### Package recovery cases

Run these from a CLI that contains the repair, with the same state and configuration paths. A candidate cannot add repairs to an older updater already running; use the [manual update procedure](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun) first when the installed CLI lacks them.

- An older package journal that the current CLI cannot settle makes repair exit nonzero with the original recovery command.
- After an interrupted npm-to-Git update, repair claims both the original package path and the checkout before settling plugin recovery.
- Package activation left at `prepared` by a refused update: repair verifies the original package and launchers are unchanged, aborts the preparation, and lets the next update proceed. It does not publish the staged candidate.
- Publication stranded at `publishing` after an external write: repair closes it as `publication-settled-external-change` when the installed build reports the candidate version and the package's dist inventory still matches. Extra `package.json` files under `dist/` refuse settlement. Restore any changed inventoried file to its packaged bytes before retrying.
- A record from the published 2026.9.8 recovery helper can be settled by identity and version, recorded as `legacy package record settled by identity and version; content could not be re-verified`.
- After a [manual installation hop](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun) to escape an older updater's launcher checks, run `openclaw doctor --fix` and then `openclaw update repair` from the new CLI before refreshing and starting the Gateway service. Repair closes the old package operation as `superseded-by-manual-install`.
- `managed handoff lease database identity changed`, or `ENOENT` for a missing handoff lease database (for example after a reboot clears a temporary filesystem): repair takes fresh ownership and closes an untouched preparation as `recovery-lease-identity-changed` or `recovery-lease-missing`. A missing or changed lease never permits discarding an unfinished rollback.
- `update-executor-settlement-failed` with `Parent executor is suspended for its candidate.`: wait for that updater to exit and run `openclaw update repair --yes --json` from the updated installation, then check the result before restarting a stopped Gateway.
- For completed `anchor-retired` history, use the [independent helper recovery](#recover-a-completed-receipt-with-an-older-updater). For a remounted `publishing` case, use the [independent settlement-only repair](#recover-an-unfinished-publication-after-a-remount).

An unfinished package or configuration rollback keeps its artifacts. Inspect `openclaw update status --json` and complete the recorded restoration before retrying. Settled control journals are archived under `control/` in the reported recovery-evidence directory.

Recovery keeps group/other read and execute access on retained package files so a non-root service can still run a root-owned global npm install, but clears group/other write access. If the filesystem prevents tightening permissions, recovery warns and continues.

### Recorded data risk

An update records a data-at-risk mark (for example `rollback-state-unverified` or `state-migrated-no-rollback`) when a step fails after it may have changed state. Many marks come from a failed read or timeout rather than evidence of damage. The update report says the mark is unverified, whether the Gateway was running, which version is installed, and names `openclaw update repair`.

Before it touches the Gateway, repair finishes Doctor and plugin maintenance, then runs a read-only check of the state on disk against the installed version:

- the shared and agent database schemas are not newer than the installed version supports
- no database is behind the installed version, so no migration is unfinished
- no interrupted state restore directory and no unfinished update recovery remain

If the state is consistent, repair prints `Update <run> recorded data at risk (<mark>); verification found ... so that mark is resolved.`, records `finalize:data-at-risk-verified:<run>` on its own run, and starts or verifies the Gateway. The next plain `openclaw update` (including automatic updates) runs the same check first; a newer or unreadable database is a warning there, and any other finding refuses the update before it changes anything.

An `active-mutation` mark records Doctor processes that may still have been writing. It is checked only after maintenance holds exclusive ownership of the state; before that it is reported as a warning. `<database>.migrated-<run>` files left by a completed rollback are kept for manual recovery and do not count against the mark. If the agent database registry cannot be read, both repair and the next update refuse and name `openclaw triage`.

If the state is inconsistent or unreadable, repair leaves the Gateway and state as they were, reports the finding, and names `openclaw triage` first, then the manual next step:

| Finding                                                 | Manual next step                                                                  |
| ------------------------------------------------------- | --------------------------------------------------------------------------------- |
| A database is newer than the installed version supports | `openclaw update` to a version that supports it, or restore the pre-update backup |
| A database is behind the installed version              | `openclaw doctor --fix` to finish the migration                                   |
| An earlier update's state recovery is unfinished        | `openclaw update status` for that recovery's next step                            |
| An interrupted state restore directory exists           | Keep it and follow [Interrupted state restore](#interrupted-state-restore)        |
| A database could not be read                            | Retry `openclaw update repair` once the named reason is cleared                   |

### Output, exit codes, and deadlines

With `--json`, stdout contains one JSON document; Doctor panels and diagnostics go to stderr.

- Repair JSON reports `coreUpdate: "completed"` only after required finalization, service restoration, and recovery reconciliation finish. Deferred maintenance or retained recovery reports `coreUpdate: "pending"`.
- Plugin-only availability, installation, or load failures appear in `postUpdate.plugins.warnings`; nonfatal Doctor warnings appear in `postUpdate.doctor.warnings`. Finalization then reports `status: "warning"` and exits successfully.
- A standalone `update repair` exits with code **2** when Doctor maintenance is deferred or cancelled update custody remains. When Doctor could not run, the run is `skipped` with reason `doctor-maintenance-pending`: stop the Gateway through its service owner (`openclaw gateway stop --force` for the managed service, with the same profile and state overrides), stop other OpenClaw processes using that state, and rerun `openclaw update repair`. Delegated finalization for an existing update keeps exit code **0**.
- A standalone repair's generic failure is recorded as `repair-failed`. Errors after repair writes begin, a live or unverified Gateway, unreadable state, active migration writes, invalid configuration, and failed readiness checks exit nonzero.
- A required phase that exceeds its deadline exits with code 1, with JSON `status: "failed"`, `stuckPhase`, `elapsedMs`, `error`, and `phaseTimings`. Repair restores and verifies the Gateway it stopped before exiting. When a fresh Doctor ran in that phase, `doctorOutput` includes its `phase` (`pre-plugin` or `post-plugin`) and per-stream `receivedBytes`, `lastOutputAgeMs`, and a redacted `excerpt` (capped at 256 bytes; `omitted: "capture-limit"` past 64 KiB). Stall diagnostics also include `childProcesses` (up to eight, with `pid`, `parentPid`, `command`), `childProcessesTruncated`, and `childProcessInspection: "unavailable"` when the process list could not be read. Keep these diagnostics when reporting a stalled update; they are not rollback authorization.

Repair Doctor has no automatic wall-clock deadline. Other phase budgets scale with the shared SQLite database and agent databases; plugin updates keep a 20-minute allowance. An explicit `--timeout` overrides each phase. Finalization (including `update finalize`) records phase starts and finishes on stderr and in the update run ledger.

After a failed finalization step, OpenClaw checks the installed Gateway, so a failure can report **verified serving** while keeping its original failure and repair guidance. This observation never restarts the Gateway.

### Plugins during repair

Plugin artifacts that require capability consent are not installed without an interactive review or explicit `--accept-capabilities`. `--yes` alone does not accept capability changes, and JSON mode does not prompt. An unresolved review keeps the previous plugin payload and reports `PLUGIN_CAPABILITY_CONSENT_REQUIRED` in `postUpdate.plugins.warnings`. `update repair` then reports `status: "warning"` and exits successfully. Review capabilities with `openclaw update repair` in an interactive terminal; after reviewing, automation can use `openclaw update repair --accept-capabilities`. Acceptance applies only to the current invocation.

When repair finds a configured npm plugin payload without a recoverable install record, it reinstalls from the selected registry source (active channel or exact pin). This needs registry access; if verification fails, repair keeps the existing payload. When a bundled plugin moves to an external package and relocation fails, resolve the reported error before retrying. Doctor and repair reinstall configured payloads with missing package files; an empty directory is not a successful installation.

Fresh Doctor children keep an operator's `OPENCLAW_SERVICE_REPAIR_POLICY=external` selection; an external deployment owner still owns stopping and restarting its Gateway. Opt-in Doctor checks, including the managed Codex version check, do not run during finalization; run them with `doctor --lint --only codex/managed-app-server`. When repair runs under Bun, its maintenance children use the same Bun executable.

## `update cleanup`

Retire migration recovery originals and superseded original-state update captures after you have verified that the upgrade and session history work. Start with a preview, which can run while the Gateway is active:

```bash
openclaw update cleanup --dry-run
openclaw --profile work update cleanup --dry-run --json
```

Cleanup targets the selected profile and `OPENCLAW_STATE_DIR` / `OPENCLAW_CONFIG_PATH` overrides, displays that state directory, and does not redirect to a managed service. Confirm it is the installation you intend. `--dry-run` reads configuration and recovery metadata without taking a lock, loading plugins, or creating state. Protected and blocked artifacts include reason codes. Missing originals appear as one aggregate count.

Before applying, stop the Gateway for that profile/state directory, wait for other SQLite maintenance commands to finish, and stop database readers (including watchers that run `openclaw sessions --all-agents --json`) until cleanup exits. If cleanup reports `Recovery destination database changed; preview cleanup again.`, stop those readers, preview again, and retry. On owner or lock contention, cleanup reports `Stop the Gateway first (openclaw gateway stop --force)` before any removal. Cleanup never stops or restarts a service.

<Warning>
Cleanup permanently removes the selected rollback originals, including branches and metadata intentionally removed by a verified repair. Doctor restore cannot recreate them afterward. Preserve an independent backup containing them if you need that rollback path beyond a verified or later successful update. Current SQLite history stays in place.
</Warning>

```bash
openclaw update cleanup
openclaw update cleanup --yes --json
```

Interactive confirmation defaults to **No**. JSON mode never prompts or grants consent; unattended deletion requires `--yes`. Consent does not override ownership, file identity, or dependency checks. `--dry-run`, `--yes`, and `--json` work before or after `cleanup`; update-only flags `--channel`, `--tag`, `--timeout`, `--no-restart`, and `--accept-capabilities` are rejected. While applying, stderr reports each original being verified or retired; with `--json`, stdout contains only the final result.

If a device number changed after a reboot, cleanup can still prove the original by its inode, modification time, and size, or by a verified content fingerprint. A destination with a different inode always keeps its originals; for historical originals with no update-run owner, the preview reports `protected` / `destination-replaced`. If proof fails, it keeps the originals with `destination-verification-failed`. Run `openclaw doctor --fix` to check current state and preserve those originals for manual verification.

The JSON result contains `stateDir`, `status`, `artifacts`, `missingOriginals`, and `totals`. Each artifact reports its path, run ids, logical bytes, outcome, and reason; update captures carry `kind: "update-capture"` and database snapshots `kind: "database-snapshot"`. Totals separate candidate, verification-required, protected, blocked, and removed bytes. Removal failures exit nonzero; rerun cleanup to finish interrupted work. Logical bytes are not a promise of reclaimed disk space on cloned or snapshotted filesystems.

`openclaw status` (including `--json`) and read-only Doctor report recovery copy bytes and counts by kind (update captures, standalone Doctor captures, migration originals), split into retirable, protected, and unmanifested/orphan. Use `openclaw update cleanup --dry-run` for the full per-path inventory.

### Automatic cleanup

Successful updates run the same retirement after their outcome is recorded, without stopping or restarting the Gateway. This includes macOS app CLI updates and `--no-restart`. A failed update runs it when no recovery is pending. External supervisors using `update migrate` and `update finish` run it when they finish an accepted update; `update finish` returns the summary in `diagnostics`. Retirement is best effort: failures are recovery-cleanup warnings and never change the update outcome. There is no age-only expiration, total-size cap, or byte-budget-driven deletion.

Once Gateway health verification is recorded (service running, version match, readiness, settled channels, and no plugin errors), an update retires its own original-state capture and the Doctor migration originals it produced. Without verification, for example after `--no-restart`, the capture stays until a later successful update supersedes it. To keep a downgrade path, create a [verified backup](#before-updating-create-a-verified-backup) before updating.

### What automatic cleanup deletes

Automatic cleanup deletes a file only when it can prove the updater made it: the name and location match what the updater writes, a record links it to an update run, and the file still matches that record. Run order, not file times, decides what is old.

After an update is verified successful, cleanup deletes:

- the Doctor pre-migration backups that update's Doctor took (`<database>.pre-startup-migration-<id>.bak`), linked by `updateRunId` in their `session-sqlite-migration-runs/` manifest.
- the pre-migration database snapshots that update took (`<package-backup>.databases`, or `.artifacts/<name>.databases` for Git checkouts).
- an already-current run's own original-state capture.
- the Doctor backups, `<database>.migrated-<runId>` files (only those listed in their `<database>.migrated-<runId>.receipt.json`), and failed or rolled-back captures of every earlier update that finished before the verified one started.
- database snapshot directories that earlier updates recorded in update history, once those updates finished before the verified one started. Snapshots of a Git checkout outside the home directory have no recorded location and are not found.
- superseded original-state captures.

Without a later verified update, cleanup deletes an older Doctor backup of a database only when a newer run left a verified backup of that same database, and only while no recovery is pending. Every database keeps at least one intact backup, and nothing is deleted while its live database is missing.

Cleanup never deletes:

- Doctor cron repair backups (`openclaw.sqlite.doctor-cron-*.bak`).
- backups without a manifest or receipt, including Doctor backups written before manifests existed and `.migrated-*` files from before receipts existed.
- a backup whose manifest names an update run with no record.
- anything a pending recovery or an unfinished update run references.
- the `.databases` snapshot the latest verified update kept because its automatic restoration was unavailable, and snapshots of later updates.
- `.databases` snapshot directories no listed update recorded (among the newest 100 updates); cleanup lists them as `orphan-database-snapshot` with their size.
- files outside the state directory, the install root, and the release prefix, or any name the updater does not write, such as your own `openclaw.sqlite.bak`.

The update result's `recovery-artifact-cleanup` step lists what was removed with logical size and total, what was kept and why, and each file kept as `Kept: not provably ours`. To decide about those, ask your agent with `openclaw triage`, or stop the Gateway (`openclaw gateway stop`) and run `openclaw update cleanup --include-unmanifested <path>`. A failed deletion is a warning and the next update retries it.

Doctor's `<database>.pre-startup-migration-<id>.bak` groups, including `.scoped.bak` members, become eligible only after Doctor verifies migration completion and a later successful update is recorded.

A `.pre-startup-migration-<id>.bak` original that no update run owns, such as one taken when an install upgrades by replacing its container image or running `npm install -g`, also becomes eligible, as `candidate` / `superseded-by-newer-verified-backup`, once a newer full original of the same, unchanged live database has completed and verified. Doctor re-proves the newer original's recorded content first, and after recording a migration as verified it releases these originals on its own, and nothing else. The newest verified full original of each database is always kept, so one rollback generation remains: the database as it was before the most recent migration. An original that is unverified, failed verification, no longer matches its recorded content, or belongs to a database that was replaced since is kept. To keep an older generation as well, create a [verified backup](#before-updating-create-a-verified-backup) before upgrading.

Keep these files with your pre-upgrade backups while you still need to restore that database generation. `openclaw backup create` includes them by default; `--exclude-migration-backups` omits them (and Doctor's `.pre-startup-migration-<id>.postgres.bak` and `.pre-startup-migration-restart-recovery-<id>.bak` copies) from the archive without removing them. See [`openclaw backup`](/cli/backup). Package, command-shim, and Git runtime backups belong to the update transaction and are outside this cleanup. Immutable release retention is separate; see the [immutable release-retention inventory](/reference/database-schemas/layout#immutable-release-retention-inventory).

### Capture and snapshot reasons

Original-state captures in `<state-directory>.update-captures/` are listed with their logical bytes, and the text summary adds an `Update captures:` line:

- `candidate` / `verified-update-capture`: a successful update with recorded Gateway health verification. That update retires it automatically.
- `candidate` / `superseded-update-capture`: a sealed capture from a finished update, when a later update succeeded.
- `candidate` / `unsealed-update-capture`: a capture that never sealed (the update reported `Original update capture failed`), when a later update succeeded with recorded readiness verification.
- `candidate` / `never-activated-update-capture`: a failed update that stopped before repair or activation. Cleanup retires it without waiting for a later success.
- `candidate` / `superseded-doctor-capture`: a sealed standalone `doctor-<id>` capture older than the newest one.
- `protected` / `awaiting-later-completed-update`: the latest successful update without recorded health verification, or any later update. Migration originals use the same reason.
- `candidate` / `superseded-by-newer-verified-backup`: a Doctor migration original no update run owns, when a newer verified full original of the same live database exists. Doctor releases it automatically.
- `protected` / `awaiting-later-verified-update`: an unsealed capture without a later verified success.
- `protected` / `unfinished-update-run` or `pending-update-recovery`: the update is still running, or its recorded rollback has not settled.
- `protected` / `unresolved-failed-update`: a sealed capture from a failed update that reached repair or activation and is neither restored nor repaired forward. It remains that update's manual recovery source.
- `protected` / `retained-doctor-capture`: the newest standalone Doctor copy.
- `protected` / `superseded-unsealed-capture`: a historical incomplete capture with no matching update run, superseded by a later verified success. Select its exact path with `--include-unmanifested <path>` to retire it.
- `protected` / `orphan-update-capture`: a sealed update capture with no matching update run. Only `--include-unmanifested <path>` can select it.
- `protected` / `unmanifested-update-capture`: an incomplete or unreadable capture, a directory without the capture marker or manifest, or any other file in the capture directory. `unreadable-update-history` also keeps every capture protected.

Database snapshot directories are listed with `kind: "database-snapshot"`, their run id, and logical bytes:

- `candidate` / `superseded-by-verified-update`: a later update succeeded with recorded health verification.
- `protected` / `awaiting-later-verified-update`: no verified success started after this update finished, including the latest verified update's own snapshot.
- `protected` / `unfinished-update-run` or `pending-update-recovery`: the update is still running, or its recovery has not settled.
- `protected` / `orphan-database-snapshot`: a snapshot-named directory no listed update recorded. `--include-unmanifested` does not select it.
- `failed` / `database-snapshot-retirement-failed`: removal did not finish. With `database.postgres.recoveryCaptures: "server"`, cleanup first drops the snapshot's capture schemas on the PostgreSQL server through the configured connection and keeps the directory when the drop fails. Fix the connection, then run cleanup again.

Older `doctor-*` directories classified as `candidate` are safe to delete by hand while OpenClaw is stopped, but prefer cleanup so the same checks run again. Never manually delete protected incomplete, unreadable, or recovery-referenced captures. `openclaw update status` uses the same inventory and points retained sets to `openclaw update cleanup --dry-run`, including an exact per-path command when explicit selection is required.

### Explicitly retire an unmanifested original

For an old `.pre-startup-migration-*.bak` original that predates manifest registration, or an orphan update capture without a matching update run, opt in by exact path. Repeat the option for each path; it is never a wildcard or an automatic retention rule:

```bash
openclaw update cleanup --dry-run --include-unmanifested /path/to/state/state/openclaw.sqlite.pre-startup-migration-old.bak
openclaw update cleanup --yes --include-unmanifested /path/to/state/state/openclaw.sqlite.pre-startup-migration-old.bak
```

Review the path, size, and irreversible rollback loss in the preview. Stop the Gateway for the selected state before applying. Opt-in does not override pending recovery references, active databases or their WAL/SHM files, file identity, owner custody, or symlink/hardlink checks. Paths outside known recovery locations are refused. Cleanup compares file contents again before removal; an in-place edit is kept, so preview again before retrying.

Neither update nor cleanup creates an automatic full-state backup; these recovery originals are **not a full pre-upgrade backup**. See [Before updating: create a verified backup](#before-updating-create-a-verified-backup) and [Doctor recovery](/cli/doctor#session-sqlite-migration) for restoring retained originals.

## Package-publication recovery

Package updates journal each publication so an interrupted update can be
finished or reversed. Supported POSIX npm updates print a recovery command
before the staged package moves into recovery custody. Keep it: it names one
operation with required `--anchor` and `--operation` arguments, and runs with
the selected external Node or Bun. `status` reads the operation, `repair` resumes
only its recorded publication, and `retire` removes only its recorded obsolete
objects. These commands do not replace plugin, migration, or service recovery.
Keep other package managers stopped while recovering.

- If an updater-owned recovery directory, helper, or journal gains group or other
  permissions, the updater restores owner-only access (and clears the Linux ACL
  mask) and warns. Foreign ownership, symlinks, unexpected object types, and
  multiply linked files still need intervention.
- On FreeBSD, `repair` and `retire` need the recorded installation's
  `@openclaw/proc-safe` dependency. Helpers written by older updaters can only
  run `status` there.
- Bun recovery needs a supported Bun with WAL-reset-safe SQLite and can run
  without Node.
- A completed operation stays readable as `packageActivation` in
  `openclaw update status --json`. The next update archives it.
- If an external install replaced both recorded package generations and every
  launcher, the next update retires the stale journal with a warning and keeps
  the evidence.
- For older in-directory activation journals, `openclaw update status --json`
  reports the original helper's `status` command; use that helper to recover
  before starting another update.

Package recovery does not replay a full-state checkpoint or reverse database
migrations. If the previous runtime cannot read the current databases, the
updater keeps the candidate and recovery artifacts and reports why rollback was
refused. Do not recreate the journal or remove artifacts to bypass recovery.

### Unfinished publication and rollback

`openclaw update` and `openclaw update repair` settle a leftover publication
before they continue, so a killed publication does not need its printed recovery
command:

- **Untouched preparation.** Retired after the original package and launchers
  are verified.
- **Interrupted before the candidate was installed.** Aborted: the candidate
  returns to its own name and the recovery directory is removed. The installed
  package is not touched.
- **Candidate installed.** A `prepared`, `publishing`, or `publication-complete`
  operation is settled when the live candidate passes verification.
- **No package installed.** The recorded candidate is published into the gap and
  verified. `openclaw` cannot start from that installation, so the printed
  recovery command is the usual way to finish it.

The run records a `package-publication-recovery` warning. A dry run previews the
settlement. For plugin recovery and an unconfirmed install left by a killed
update, see [Interrupted during an update](#interrupted-during-an-update).

The updater refuses, keeps the recovery artifacts, and reports the reason when:

- Another updater or its helper still holds the installation. Wait, or run
  `openclaw update repair` once it has exited.
- `openclaw update repair` already holds a reclaimed handoff or cancelled-update
  claim. Use the publication's recovery command.
- The update lease store is missing or replaced (for example after a reboot
  cleared the temporary directory) while files were moving. All commands refuse
  with `managed handoff lease database identity changed`. Reinstall with the
  [manual procedure](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun),
  then run `openclaw update`, which retires the superseded operation. A
  `prepared` journal with no publication intent can still be retired.
- The installed package, a launcher, or the recovery directory no longer matches
  the journal. A manual reinstall supersedes the operation.
- A rollback is in progress, or candidate verification fails.
- A different OpenClaw build wrote the journal. Use its recovery command.

### Recover an unfinished publication after a remount

Device numbers can change after a reboot or remount. Updaters from 2026.10.5
settle that automatically when the journal's inodes still match under a
consistent mapping; otherwise run `openclaw update repair` from an independent
terminal. Earlier updaters refuse with `device number changed only`, or (before
2026.10.5, including the 2026.9 extended-stable line) with
`Package publication journal does not match its installation`. Install 2026.10.5
or newer with the [manual npm procedure](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun),
then run `openclaw update repair --yes` from the new installation.

If the installed updater cannot read the journal, a separately installed newer
OpenClaw provides a settlement-only path:

```bash
node /path/to/recovery-openclaw/dist/package-update-activation-recovery.mjs \
  --anchor '/absolute/path/to/.openclaw.package-activation-<key>' \
  --operation '<recorded-operation-id>' repair
```

Use the original anchor and operation ID with a supported external Node or Bun.
Repair settles a publication that never started as `publication-not-started`, an
installed candidate as `publication-settled-external-change`, and a candidate
that a manual install replaced as `superseded-by-manual-install`. It needs
matching content fingerprints, inventories, and launchers; changed content,
unsafe journal permissions, active update ownership, and unfinished rollback
still refuse. On Homebrew Node, `brew cleanup` can delete the launcher copies in
`<anchor>/launchers`; older helpers then fail with `ENOENT`, and current repair
accepts the missing copies. If archival fails, fix the reported error and rerun
the same command.

### Recover a completed receipt with an older updater

An installed 2026.9.8 or 2026.9.9 updater can reject a completed `anchor-retired`
receipt when saved device numbers change. From a separately installed newer
OpenClaw, archive it while the Gateway keeps running:

```bash
node /path/to/recovery-openclaw/dist/package-update-activation-recovery.mjs \
  --anchor '/absolute/path/to/.openclaw.package-activation-<key>' \
  --operation '<recorded-operation-id>' status
node /path/to/recovery-openclaw/dist/package-update-activation-recovery.mjs \
  --anchor '/absolute/path/to/.openclaw.package-activation-<key>' \
  --operation '<recorded-operation-id>' retire
```

`status` must report `complete`. `retire` moves the control directory into the
printed `.superseded-<id>` archive and keeps the package, launchers, and state.
Then retry `openclaw update`. An unfinished, foreign, or invalid operation still
needs its original recovery owner.

### npm plugin rollback

Updaters with plugin-cohort recovery keep the previous npm plugin artifacts,
install records, and settings until activation is verified, and restore them on
rollback. After an interrupted update, `openclaw update repair` resumes the
recorded plugin settlement. Later independent changes are kept and listed in an
update warning. Recovery still stops for a replaced config path, config that
fails validation or secret resolution, and a corrupt recovery journal.

## Dev checkouts built between 2026-11-17 and 2026-11-19

Some dev-channel builds of `main` from these dates put the release link under
`git-install/lib/node_modules/openclaw` and report version 2026.11.5. Their
Gateway fails at startup when a web search provider is configured, and their
updater never rebuilds the checkout, so after a database migration the checkout
cannot open the migrated data.

When the new release would migrate state, it stops that updater and finishes the
update itself on Linux (systemd user service, `openclaw-update-recovery`) and
macOS (launchd LaunchAgent, `ai.openclaw.update-recovery`). The updater reports
that one update as failed and says how to follow it. The recovery restarts the
Gateway on the built release, rebuilds the checkout while it serves, restarts on
the rebuilt checkout, removes the old link, and records the outcome for
`openclaw update status`. Follow it with
`systemctl --user status openclaw-update-recovery` and
`journalctl --user -u openclaw-update-recovery` on Linux, or
`<state dir>/logs/update-recovery.log` on macOS. The previous service definition
stays beside it with the suffix `.before-update-recovery`.

If something fails after the migration, the Gateway keeps serving the release
and the outcome names the command to run from the checkout:

```sh
pnpm install --frozen-lockfile && pnpm build && openclaw gateway install --force
```

When the recovery cannot run (another platform, no systemd user manager or
launchd login session, a stopped Gateway service or one running another
installation, a dirty checkout or one that cannot fast-forward, an `openclaw` on
`PATH` from another installation, less than 4 GiB free, no `pnpm`, or unreadable
schema versions), the update changes nothing and prints a one-line rebuild to run
once from the checkout. With the default state directory it reads:

```sh
oc_link= && git pull --ff-only && openclaw gateway stop --force && pnpm install --frozen-lockfile && pnpm build && oc_link=$(readlink "$HOME/.openclaw/git-install/lib/node_modules/openclaw" || true) && rm -f "$HOME/.openclaw/git-install/lib/node_modules/openclaw" && openclaw gateway install --force || { [ -z "$oc_link" ] || [ -L "$HOME/.openclaw/git-install/lib/node_modules/openclaw" ] || ln -s "$oc_link" "$HOME/.openclaw/git-install/lib/node_modules/openclaw"; openclaw gateway start; false; }
```

For a state directory outside `$HOME`, the printed line requires
`OPENCLAW_STATE_DIR`. On Windows the update prints the steps to run one at a time.
The Gateway is down while the checkout builds. If a step fails, the line puts
the link back, starts the previous service, and exits non-zero; fix the error and
run it again. PostgreSQL-backed stores still need the stopped-writer Doctor
procedure in [PostgreSQL updates and schema migrations](/gateway/postgresql#updates-and-schema-migrations).
The unused release stays under `git-install/releases` (about 4.4 GiB); remove
that directory, then run `git worktree prune` in the checkout. Until you rebuild,
run schema-neutral updates from a terminal with the checkout's `openclaw`, not
from the Control UI.

## Inspect FreeBSD service discovery

`scripts/freebsd-service-inspect.mjs` reports which `openclaw` rc.d definitions
the native configuration selects. It needs a root-owned Node, script, and shared
discovery helper, but not the Ports service package. From a root shell, install
it from a trusted OpenClaw package:

```sh
install -d -o root -g wheel -m 0755 /usr/local/libexec/lib
install -o root -g wheel -m 0644 /path/to/openclaw/scripts/freebsd-service-inspect.mjs /usr/local/libexec/openclaw-service-inspect.mjs
install -o root -g wheel -m 0644 /path/to/openclaw/scripts/lib/freebsd-service-discovery.mjs /usr/local/libexec/lib/freebsd-service-discovery.mjs
(cd / && /usr/bin/env -i HOME=/ PATH=/sbin:/bin:/usr/sbin:/usr/bin LC_ALL=C /usr/local/bin/node /usr/local/libexec/openclaw-service-inspect.mjs)
```

Clear the environment as shown to exclude Node preload options. The command
takes no arguments and requests no service operation. Its JSON result reports
`absent`, `present`, or `unknown`, with definitions in native search order.
Symlinks, unsafe ownership, incomplete inspection, or unexpected output produce
`unknown` and exit 1. The result is a diagnostic only; it does not authorize an
update.

## Support diagnostics

Collect the following without posting credentials, raw config, or unredacted process output:

- OpenClaw version and install type
- update timestamp, target, phase, and reason code from Settings → Updates
- the bounded failure detail shown by **View details**
- `openclaw update status --json`
- `openclaw gateway status --deep --json`
- relevant redacted Gateway log lines

## Related

- [Updating](/install/updating)
- [`openclaw update`](/cli/update)
- [Update status and history](/cli/update#update-status)
- [How updates run](/cli/update/how-updates-run)
- [Triage](/cli/triage)
- [Backup](/cli/backup)
