---
summary: "Recover from a failed `openclaw update`: triage, rollback, downgrade, backups, reason codes, `update repair`, and `update cleanup`"
read_when:
  - An update or repair failed, or the Gateway did not restart
  - You need to roll back, downgrade, or create a verified backup
  - You need `openclaw update repair` or `openclaw update cleanup` flags or exit codes
title: "Update recovery and rollback"
sidebarTitle: "Recovery and rollback"
---

What to do when [`openclaw update`](/cli/update) fails or leaves the Gateway stopped. For normal updates, see [Updating](/install/updating).

**Manual procedure** below means the [manual npm, pnpm, or bun procedure](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun).

## Before you upgrade

Keep the same service account, profile, and state/config paths throughout.

1. Create a [verified backup](#before-updating-create-a-verified-backup).
2. Check that the CLI and Gateway use the same installation: `openclaw gateway status --deep`.
3. Check that your Node version is [supported](/install/node). The service can use a different Node than your shell.
4. Run `openclaw update --dry-run` and fix what it names.

If the CLI and Gateway differ, find each installation with `type -a openclaw node`, or `Get-Command openclaw -All` and `Get-Command node -All` on Windows.

### Before updating: create a verified backup

`openclaw update` keeps only a config copy. First run:

```bash
mkdir -p ~/Backups/openclaw
openclaw backup create --output ~/Backups/openclaw --verify
```

The archive can contain credentials, so store it with owner-only permissions. See [Backup](/cli/backup) for omitted files. For a byte-for-byte copy, stop the Gateway and snapshot the filesystem, volume, or VM.

A migration of a large old history needs room for the old files and the new database at once. See [Session SQLite migration](/cli/doctor#session-sqlite-migration).

## Recover a failed update

Do not restore state first. Get known-good code running on the current state. Restore a backup only when older code cannot read that state (see [Downgrade](#downgrade)).

1. On the Gateway host, with the same profile and overrides, run `openclaw update status --json` and `openclaw gateway status --deep`.
2. Fix the cause named by the [reason code](#reason-codes) or [known failure](#known-failures).
3. Run [`openclaw update repair`](#update-repair) if the package changed but later work did not finish, the updater was killed, or the Gateway is stopped. Otherwise rerun `openclaw update`.
4. If the cause is unclear, run `openclaw triage`.

Run repair from a terminal outside the Gateway, not through the agent's exec tool, or it fails with `inside-gateway-process-tree`.

- Do not edit configuration during an update.
- If channel accounts remain stopped or suppressed, run `openclaw health --json`.
- After `LaunchAgent state could not be inspected`, check `openclaw gateway status --deep` before retrying.
- If service inspection times out, run `openclaw gateway stop --force` (or `systemctl --user stop openclaw-gateway`), then repair.
- For `fetch-failed` with `outputLimitExceeded: true` at `git-update-history`, use the [Git recovery](/install/updating/update-methods#git-update-fails-at-git-update-history).
- If a package install is incomplete, [rerun the installer](/install/updating/update-methods#alternative-re-run-the-installer).

### Triage a failure

After a failed update in a terminal, choose **Diagnose update failure**, **Report update failure**, or **Exit** (default). Both ask before they do anything. Diagnosis starts a coding agent with your own account and permissions.

Unattended updates save diagnostics and print `openclaw triage --run --update-result <path>`.

### Recover in the Control UI

**Control UI → Settings → Updates** shows the last 10 runs. It needs a connected Gateway and administrator scope.

1. If no final result was reported, select **Check status**. It reads `update.status` and starts nothing.
2. Open **View details** and fix the failing step.
3. Select **Retry update**. Running sessions are interrupted. If only the plugin step failed, use the plugin command shown instead.

**Diagnose update** investigates and never retries. **Copy debug report** gives redacted text. **Report update failure** shows a redacted report before posting. Only the Gateway owner or an internal system administrator can post it through the host's `gh`.

### If you are stuck

- `lib/node_modules/openclaw` is missing on an `install-cli.sh` prefix or the durable service copy: rename the leftover `lib/node_modules/.openclaw.release-link-*` link to that name. It points to the previous release. See [release directories](/cli/update/how-updates-run#release-directories-on-openclaw-owned-prefixes).
- `openclaw update --channel dev` reports a pnpm/corepack bootstrap error: install `pnpm` or re-enable `corepack`.
- Keep a stopped, unverified Gateway stopped, and preserve migrated state.
- See [Troubleshooting](/gateway/troubleshooting) or [the community](https://community.openclaw.ai/).

### Recover an older Linux user service

<a id="restore-the-service-after-a-failed-reinstall" />

See [recovery](/install/updating/legacy-linux-profiles#recover-an-older-linux-user-service) and [restoring after a failed reinstall](/install/updating/legacy-linux-profiles#restore-the-service-after-a-failed-reinstall).

### Unattended repair on your own inference

To repair with a model configured in OpenClaw, run `openclaw triage --run` on the Gateway host. See [Triage](/cli/triage#installation-target-and-embedded-handoff).

### Interrupted during an update

Ctrl-C during `activating`, `restarting`, or `verifying` rolls back an update that has not finished activating.

If the updater was killed, run `openclaw update status`, then `openclaw update repair`. The next `openclaw update` finishes the work when it can, or names the command.

## Rollback

### Protected release rollback

Updates migrate copies of your databases. If the new release fails, the previous release and the original data return. Anything written while trying the new release is lost.

<Warning>
Larger PostgreSQL stores migrate in place without data rollback. The update output names them. Back them up first.
</Warning>

- If the copy cannot be made, startup exits with code 78 and names the problem.
- PostgreSQL needs server space for both copies. See [PostgreSQL updates](/gateway/postgresql#updates-and-schema-migrations).
- Never lower version markers or drop namespaces to start an older build. Use a build that supports the current schema, or restore a matching backup.

### Automatic schema-neutral rollback

When a package update fails its checks, `openclaw update` restores the previous package, service definition, and config, then checks the Gateway. It exits nonzero with `↩️ OpenClaw update rolled back to <previous>: <reason>`.

Other outcomes:

- `recovery.service: "failed"`: the restored service is unhealthy. Run `openclaw gateway status --deep`.
- `state-migrated-no-rollback`: databases or config changed after activation. Keep the installed version and run the printed repair command.
- `rollback-state-unverified`: the previous package may not be able to read the databases. Keep the installed version and run `openclaw update repair`.
- `rollback-project-changed`: other global pnpm or Bun packages changed, so the new version stays installed. Check `openclaw gateway status --deep` before restarting, then follow the report.
- Doctor timed out: inspect any PIDs named in the report, then run `openclaw update repair`.
- Repair refused with migrations pending: run `openclaw doctor --fix`, then `openclaw gateway start`.

If a switch from Git warns that an old CLI wrapper remains, remove the named path, or `PATH` can keep starting the old checkout.

<a id="automatic-checkpoint-recovery" />

### Full-state recovery requires a backup

Automatic rollback restores databases only when nothing has written to them since the update started. Otherwise it reports `state-migrated-no-rollback` and the location of the snapshot. Restoring that snapshot is a manual step.

If an unfinished recovery blocks updates, do not delete its files. Run `openclaw update repair`.

### Downgrade

Downgrading the package does not reverse config or database migrations. If the target can read the current state, use the updater; a raw `npm i -g` keeps no previous package.

```bash
openclaw update --tag <known-good-version> --dry-run
openclaw update --tag <known-good-version>
```

The preview compares schema numbers only, so it can refuse a version that the update itself accepts. The update checks the databases before it changes anything.

If the saved channel is `extended-stable`, add `--channel stable`. Do not bypass a newer-schema or newer-config refusal.

If the target cannot read the state, restore a verified pre-update backup:

1. Stop the Gateway and other writers until you finish. Copy the current state first; changes since the backup are lost.
2. If the update report names retained originals, use the [Doctor recovery command](/cli/doctor#session-sqlite-migration). It does not restore sessions created only in SQLite.
3. Follow [Restore a full archive](/install/backups#restore-a-full-archive).
4. Reinstall the matching package. The archive does not contain it.

Restore these from one backup generation: the OpenClaw version, `openclaw.json` with its `meta.lastTouchedVersion`, `state/openclaw.sqlite`, every `agents/<id>/agent/openclaw-agent.sqlite` including custom paths, workspaces, credentials, and retained originals.

<Warning>
Do not mix databases, config, or `-wal` and `-shm` files from different generations. Never copy only the main `.sqlite` file of a live database; use `openclaw backup create --verify`. Model credentials live in each `openclaw-agent.sqlite`, not in `auth-profiles.json.sqlite-import.<id>.bak` or `auth-state.json.sqlite-import.<id>.bak`.
</Warning>

- If an older service refuses newer config, reinstall it from the newer version, or run `openclaw doctor --fix --non-interactive`.
- `OPENCLAW_ALLOW_OLDER_BINARY_DESTRUCTIVE_ACTIONS=1` is for intentional CLI recovery only. Service startup ignores it, and it does not bypass database checks.
- Queued WhatsApp replies can lose their group context on the older version.
- For package backups, see [replacing the package directory](/cli/update/how-updates-run#replacing-the-package-directory).
- Set `OPENCLAW_NO_AUTO_UPDATE=1` in the Gateway environment so the [auto-updater](/install/updating/automatic-updates#auto-updater) does not reapply the newer release.

Verify before cleanup:

```bash
openclaw --version
openclaw health
openclaw gateway status --deep --json
openclaw doctor --lint --json
openclaw update cleanup --dry-run
```

## Reason codes

See also [`openclaw update` reason codes](/cli/update#reason-codes). For any other code, check the Gateway logs.

- `dirty`, `no-upstream`: repair the source checkout.
- `runtime-artifact-publication`: stop the Gateway that uses this installation, then retry. On macOS use `openclaw gateway stop`; a disabled LaunchAgent can respawn. For a second profile, see [below](#another-profile-uses-this-installation).
- `update-ledger-busy`: no run started; exit 0. Retry later.
- `plugin-target-unavailable`: nothing changed. Retry later, use `openclaw update --tag <older-version>`, or disable the plugin. Extended-stable rejects `--tag`; switch channels instead.
- `preflight-insufficient-space`: free space for the build and the package-manager store.
- `preflight-local-replay-conflict`: rebase the named local commits onto the update target, or drop them.
- `deps-install-failed`, `build-failed`, `ui-build-failed`: fix the error in the failing step.
- `global-install-failed`: check `Rollback outcome` in the report and `logs/support/` in the state directory. For `EACCES` or `EPERM`, fix the permissions.
- `ETARGET`, `E404`, `EINTEGRITY` at `package-install`: run `npm cache verify`, check the registry, and run `npm view <spec> version`.
- `Plugin dependency <name> is unresolvable inside the temporary update copy`: warning only; a plugin uses an undeclared optional package.
- `doctor-failed`: run `openclaw doctor` and resolve its findings. After two identical failures, automatic updates pause until you run `openclaw update` or a new version appears.
- `restart-disabled`, `restart-unavailable`: restore a supervisor or enable Gateway restarts.
- `restart-unhealthy`, `restart-revision-mismatch`, `restart-revision-unavailable`: check Gateway health and its install root.
- `managed-service-handoff-*`: check status, then rerun from the CLI on the Gateway host for full output.
- `missing-tool` (npm): install npm in the directory the updater names. Do not copy your shell's `PATH` into the service.

### Another profile uses this installation

The updater does not manage another profile's Gateway, such as a [rescue bot](/gateway/multiple-gateways#updating-with-a-rescue-bot). Run `openclaw --profile <name> gateway stop` (add `--force` from a non-interactive shell), retry the update, run `openclaw --profile <name> doctor --fix`, then start it again.

## Known failures

### Older updaters that need the manual procedure

- 2026.9.3, 2026.9.4: `Package rollback launcher backup changed`, or a 30-second fingerprint timeout.
- 2026.9.3, 2026.9.4: checks stop near five minutes whatever `--timeout` says, including `runtime-verification-failed` at `candidate gateway canary` ([#144858](https://github.com/openclaw/openclaw/issues/144858), [#154381](https://github.com/openclaw/openclaw/issues/154381)) or "could not provide a usable inference route".
- 2026.9.4 and older on Windows: `mkdir ENOENT` with `?\` in the snapshot path. Install 2026.9.5 or later.
- 2026.9.7, 2026.9.8: `Package publication recovery permissions are unsafe`.
- Any updater that reports `Update snapshot cleanup could not be confirmed` (`candidate-snapshot-failed`): retrying and `update repair` do not help. Report the nested `cause` from `openclaw update status --json`.
- System-scope systemd: `Managed update handoff requires a user-scope systemd unit`. Restart the named unit afterward.

### Doctor cannot enter maintenance during finalization

`Doctor could not enter maintenance` or `An agent database is in use` means another OpenClaw process uses the state. The message shows its PID.

Stop that process, or the Gateway, and run `openclaw update repair`. Do not delete lock files.

On Windows, `windows-task-inspection-failed` means the service account could not query Task Scheduler. Fix that, then run `openclaw gateway status --deep`.

### Node and global install permissions

- `node-runtime-preflight`: upgrade the named runtime (nvm, fnm, Volta, or system Node), then run the printed command. If no Node version fits, choose a compatible target. See [Node.js](/install/node).
- `global-install-foreign-destination`: the destination belongs to another or unknown installation. Switch the runtime back and use the original absolute launcher. Or, if its owner agrees, run the printed `gateway install --force` command, then update. See [Gateway service recovery](/cli/doctor/recovery#gateway-service-recovery).
- `global-install-permission-denied`: if you own the directory, run the printed `chmod u+rwx` command. Otherwise have its administrator update, or use a [user-writable npm prefix](/install/node#permission-errors-on-npm-install-g-linux).
- `nlink=2` or higher on a receipt or journal: wait until no updater runs, then run `openclaw doctor --fix` and retry. Do not delete the file.

In containers, redeploy the target image with the same mounts. Package changes inside a running container do not last.

<Warning>
Do not run the whole updater with `sudo`; it can select a different home and service account. Do not recursively change ownership of a shared system prefix.
</Warning>

### System-scope systemd services

If you can write the installation, `openclaw update --yes` updates the package and prints a restart command for you to run, such as `sudo systemctl restart openclaw-gateway.service`. Then run `openclaw update repair` if maintenance is pending.

Otherwise the update stops with `managed-service-handoff-failed` and prints the commands for the owning account.

### Debug logging blocks the update handoff

With console logging at `debug`, a foreground update can fail with `managed-service-handoff-failed`. The old Gateway keeps serving. Affected **installed** versions:

- Stable: **2026.9.6–2026.9.9** and **2026.10.1–2026.10.5**.
- Extended-stable: **2026.9.33**.
- Prereleases: **2026.10.1-beta.1–2**, **2026.10.5-beta.1–4**, and **2026.10.10-beta.1–2**.

Set `logging.consoleLevel` to `"info"` and remove `OPENCLAW_LOG_LEVEL=debug` from both environments. File logging can stay at `logging.level: "debug"`. Run `openclaw update`, then restore your settings. See [logging configuration](/gateway/logging#configuration).

### Extended-stable 2026.9.33 to development builds

From **2026.9.33** or **2026.9.34**, targets without [#184547](https://github.com/openclaw/openclaw/pull/184547) can fail with `SQLite migration source changed after update capture`. Data is preserved, but the Gateway may be stopped.

For such a target, create a [verified backup](#before-updating-create-a-verified-backup), stop other OpenClaw processes, set console logging to `info`, and go through **2026.10.5**:

```bash
openclaw update --channel stable --tag 2026.10.5
openclaw --version
openclaw gateway stop
openclaw update --channel dev
openclaw gateway start
```

Continue only after `openclaw --version` reports `2026.10.5`.

If the update already failed, do not delete update records, schema markers, or recovery files. Run `openclaw update repair`, wait for the named processes to exit, then:

```bash
openclaw doctor --fix
openclaw update repair
openclaw gateway start
openclaw gateway status --deep
```

### Candidate migration rehearsal timeouts

For `candidate-migration-rehearsal: <step> exceeded budget` or `candidate-checks-timeout`, retry with a longer `--timeout`.

### Published 2026.9.4 on large agent fleets

2026.9.4 can stop answering HTTP while it prepares model catalogs ([#151295](https://github.com/openclaw/openclaw/issues/151295)), even with a PID or `serviceRestartSafe: true`. Use the manual procedure with a target that can read the current state, then check `/readyz` before removing backups.

### Headless nodes waiting on 2026.9.6

A headless node on 2026.9.6 with default plugins never activates its automatic update and logs `node auto-update <version> is ready; waiting for active work to finish`. [Update the node by hand](/install/updating/automatic-updates#update-a-node-by-hand), using the procedure for how the node was installed.

### Candidate Doctor stack overflow

Chat-triggered updates to 2026.9.6 can fail with `authority-check-failed: Maximum call stack size exceeded`, sometimes after `Update history reconciliation could not complete`. Update to a later release; Doctor, `update repair`, and `update cleanup` cannot fix it. Do not delete database rows.

### Docker image-layer package updates

Rebuild the Docker image with the desired version. From **2026.9.7 or 2026.9.8**, an in-container update can fail with `EXDEV`; to stay in place, follow the manual procedure with `npm install -g openclaw@<version>`.

### Snapshot and parse failures from older updaters

- **`Update state snapshot failed (exit): Assigning to rvalue (308:4)`** (2026.9.5, 2026.9.6) or **`Cannot use 'import.meta' outside a module`** (2026.9.5): a plugin dependency such as `@jsquash/png` or `@jsquash/avif` cannot be parsed. Disable the plugin for one update:

  ```bash
  openclaw plugins disable <id>
  openclaw update
  openclaw plugins enable <id>
  ```

- **A database "did not stabilize after 10" attempts** (2026.9.5): stop the service (on Linux, `systemctl --user stop openclaw-gateway.service`), run `openclaw update`, then start the service.
- **`candidate-snapshot-failed` naming rows that reference missing `workboard_cards`**: stop the Gateway, run `openclaw doctor --fix` with Workboard enabled on a build with the [Workboard repair](/reference/database-schemas/integrity-and-recovery#workboard-orphaned-card-rows), then retry.

### Plugin repair warnings

These let the update continue and keep the plugin's settings. `openclaw update status --json` lists them.

- `post-plugin-doctor-execution-failed` at `post-update-plugins` / `plugin-convergence`: repair the named plugin, then run `openclaw doctor --fix`.
- Plugin unavailable, or its migrations pending: restore access to its source, then run `openclaw update repair` and `openclaw doctor --fix`.
- `configured-plugin-path-unavailable`, `configured-plugin-path-inspection-failed`: fix the path, its permissions, or `plugins.load.paths`, then run `openclaw doctor --fix`.
- `ENOENT` with `openclaw-plugin-build-`: run `openclaw plugins reload <id>`, or reinstall the plugin. If an older release refuses, restart the Gateway first. See [plugin source lifetime](/plugins/architecture#runtime-instance-and-source-lifetime).
- Large `openclaw-model-catalog-*` temporary directories: upgrade, stop other OpenClaw processes, and run `openclaw doctor --fix` (Linux and macOS). Do not delete them by age.

An unverified Gateway or a refused state or config write still blocks.

### Agent schema markers disagree

`Agent schema markers disagree for <path>` means OpenClaw cannot tell which conversions ran on the agent database. `openclaw doctor --fix` cannot repair this. Do not edit the database.

1. Stop the Gateway through its service owner. Preserve the whole state directory, including `-wal`, `-shm`, and `-journal` files.
2. If you have a verified backup from before the disagreement, restore it. Later changes are lost. Follow [Restore a full archive](/install/backups#restore-a-full-archive):

   ```bash
   openclaw backup restore <archive.tar.gz> --target <fresh-directory>
   ```

3. Otherwise [get support](/help/support) with the path, the full refusal text, and `openclaw status --json` output. Do not upload the database, and review the output for private details.

### Interrupted state restore

`Interrupted shared-database publication left <path>` means a state restore stopped partway. Update commands, including `update repair`, refuse until you resolve it.

<Warning>
Do not delete, rename, or move the `.openclaw-restore-<id>-<n>` directory beside the shared database. It may hold the only copy of your original state.
</Warning>

1. Stop the Gateway through its service owner and copy the whole state directory, including `.openclaw-restore-*`, somewhere safe.
2. If you have a verified backup, run `openclaw backup restore <archive.tar.gz> --target <fresh-directory>` and follow [Restore a full archive](/install/backups#restore-a-full-archive).
3. Otherwise [get support](/help/support) with the refusal text and a directory listing, not database contents.

### Retained legacy session history

Damaged entries in a legacy `sessions.json` or JSONL transcript do not fail a verified import. `openclaw update status --json` lists the files. Keep them, and inspect them with `openclaw doctor --session-sqlite dry-run --session-sqlite-all-agents --json`.

If changed or new transcripts block readiness, stop the Gateway and run `openclaw doctor --session-sqlite recover --session-sqlite-all-agents`. See [session recovery](/cli/doctor/sqlite-maintenance).

### Skipped legacy audit recovery

Doctor keeps legacy audit files it cannot import. Do not delete or rewrite them. First [back up](/install/backups) the source, its companion (`logs/config-audit.jsonl.migrated` beside `logs/config-audit.jsonl.migrated.raw`), and any journals.

- **Filesystem rejects rename and hard links**: restore hard-link support, or stop the Gateway and all CLI writers and move the state directory to another filesystem, then run the printed `openclaw doctor --fix` command with the current `OPENCLAW_STATE_DIR`.
- **`.quarantined-<date>-<id>`**: the archive changed unexpectedly. SQLite rows are kept, and portable backups exclude it.
- **`skipped` receipt**: the raw archive has no usable checkpoint. The companion alone cannot be imported.
- **Companion missing or too short**: restore it from a verified backup, then rerun `openclaw doctor --fix`.

### Retained updater runtime

`Runtime retained at <path>: <reason>` names a leftover `openclaw-update-runtime-*` directory. `openclaw doctor --fix` removes it once it is unused. Run Doctor before [uninstalling](/install/uninstall#remove-the-cli).

In containers that refuse file cloning (`FICLONE`), such as Proxmox LXC, updaters 2026.9.7 to 2026.9.9 can fail; use the manual procedure once.

## Original state captures

An update tries to keep a copy of your original config, databases, and plugin data in `<state-directory>.update-captures/<run-id>`. `doctor --fix` keeps its newest copy from before a repair.

<Warning>
Captures are not a rollback point. The update proceeds after **NO ORIGINAL-STATE SNAPSHOT** or, when space is short, **this update has no original-state snapshot to restore from**. Take a [verified backup](#before-updating-create-a-verified-backup).
</Warning>

Never delete protected captures by hand; use [`openclaw update cleanup`](#update-cleanup).

### Inspect migration preservation

```bash
openclaw database verify-preservation /path/to/original/manifest.json /path/to/candidate/manifest.json \
  --original-sha256 <recorded-original-manifest-sha256> \
  --candidate-sha256 <candidate-manifest-sha256> --json
```

Use the digest recorded before the migration, and do not move the captures. `preserved-with-warnings` lists known gaps, including unreadable vector indexes; their data tables are still compared. Other unreadable or changed data exits nonzero.

## `update repair`

```bash
openclaw update repair
openclaw update repair --channel beta
```

| Flag                                             | Description                                                                                                            |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `--channel <stable\|extended-stable\|beta\|dev>` | Save this channel first. Git checkouts reject `extended-stable`.                                                       |
| `--json`                                         | Print one JSON document.                                                                                               |
| `--timeout <seconds>`                            | Time limit for each phase. Default: none for Doctor, 20 minutes for plugin updates, and by database size for the rest. |
| `--full-integrity-check`                         | Run full database integrity checks during migrations.                                                                  |
| `--yes`                                          | Skip prompts. Does not accept capability changes.                                                                      |
| `--accept-capabilities`                          | Accept reviewed plugin capability changes for this run.                                                                |
| `--no-restart`                                   | No effect.                                                                                                             |

### What repair does

Repair finishes an interrupted update. It runs `openclaw doctor --fix`, syncs tracked plugins, and reinstalls missing plugin files, which needs registry access. It does not install a new core package. Use the same profile, state overrides, and account as the failed update.

It stops the managed Gateway, then restarts and verifies it, even when Doctor fails. It also starts a Gateway that the update stopped (`restart: true`), but not one you stopped. After a failed update from an older version, the Gateway can stay stopped. If repair succeeded, run `openclaw gateway start`.

If only an old history entry was unfinished, repair closes it and leaves the service alone.

Refusals:

- `Stop the Gateway first (openclaw gateway stop --force)`: stop that profile's Gateway and retry. On macOS, if stop fails, run the printed `launchctl bootout` command from the owning user's GUI session.
- Another update is `alive` or `not observed`: wait, or stop the named driver PID on its host.
- `Handoff descendants remain alive or unverified`: run `openclaw gateway stop`, `openclaw update repair`, then `openclaw gateway start`. If it cannot name the processes, wait at least 45 minutes and use the account that started the update.
- `Another update executor owns this installation`: run `openclaw update repair` again after the named processes exit. An older CLI needs the manual procedure or a [source checkout update](/install/updating/update-methods#source-checkout-servers-reference-script) first.

### Package recovery cases

If the installed CLI lacks a repair, use the manual procedure, then run `openclaw doctor --fix` and `openclaw update repair` before you start the Gateway service.

- Refused because package files changed: restore them, remove extra `package.json` files under `dist/`, and retry.
- `update-executor-settlement-failed` with `Parent executor is suspended for its candidate.`: wait for that updater to exit, then run `openclaw update repair --yes --json` from the updated installation. Check the result before restarting the Gateway.
- `anchor-retired`: see [completed receipts](#recover-a-completed-receipt-with-an-older-updater).
- `prepared`, `publishing`, `publication-complete`: rerun repair. After a remount, see [below](#recover-an-unfinished-publication-after-a-remount).
- `superseded-by-manual-install`, `publication-settled-external-change`, and other settled results need no action.

If repair prints another recovery command, run it. For an unfinished rollback, follow `openclaw update status --json`.

### Recorded data risk

A `rollback-state-unverified` or `state-migrated-no-rollback` result often comes from a timeout, not damage. `openclaw update repair` and the next `openclaw update` check the databases and clear the mark if they are fine.

Otherwise repair changes nothing and names the problem. Run `openclaw triage`, or:

- Database too new: `openclaw update` to a version that supports it, or restore the pre-update backup.
- Database behind: `openclaw doctor --fix`.
- State recovery unfinished: `openclaw update status`, or [Interrupted state restore](#interrupted-state-restore).
- Database unreadable: clear the named reason, then `openclaw update repair`.

### Output, exit codes, and deadlines

| Exit code     | Meaning                                                                                        |
| ------------- | ---------------------------------------------------------------------------------------------- |
| `0`           | Complete, possibly with warnings.                                                              |
| `1`           | A phase ran out of time.                                                                       |
| `2`           | Not finished: another OpenClaw process uses the state or owns the update. Stop it, then rerun. |
| other nonzero | `repair-failed`, an unverified Gateway, unreadable state, or invalid configuration.            |

In JSON, `coreUpdate` is `"completed"`, or `"pending"` when work remains. After a timeout, `stuckPhase`, `phaseTimings`, `doctorOutput`, and `childProcesses` show where it stopped.

### Plugins during repair

A plugin with changed capabilities keeps its old files and reports `PLUGIN_CAPABILITY_CONSENT_REQUIRED`. Review it with `openclaw update repair` in an interactive terminal. In automation, run `openclaw update repair --accept-capabilities` after reviewing.

With `OPENCLAW_SERVICE_REPAIR_POLICY=external`, the external owner still stops and restarts the Gateway. Check the managed Codex version yourself with `openclaw doctor --lint --only codex/managed-app-server`.

## `update cleanup`

Remove recovery originals and old captures after verifying the upgrade. Preview while the Gateway runs:

```bash
openclaw update cleanup --dry-run
openclaw --profile work update cleanup --dry-run --json
```

Cleanup uses the selected profile and `OPENCLAW_STATE_DIR` / `OPENCLAW_CONFIG_PATH`, not the managed service's. Confirm the printed state directory.

<Warning>
Cleanup permanently removes rollback originals. Doctor cannot recreate them. Keep a [verified backup](#before-updating-create-a-verified-backup) if you might go back.
</Warning>

Before applying, stop the Gateway for that state directory and database readers, including watchers running `openclaw sessions --all-agents --json`.

```bash
openclaw update cleanup
openclaw update cleanup --yes --json
```

- `--yes`: consent to deletion (default: **No**). Required unattended.
- `--json`: print `stateDir`, `status`, `artifacts`, `missingOriginals`, and `totals`. Never prompts.
- `--include-unmanifested <path>`: select an [unmanifested original](#explicitly-retire-an-unmanifested-original). Repeatable.

`--channel`, `--tag`, `--timeout`, `--no-restart`, and `--accept-capabilities` are rejected.

If it fails:

- `Recovery destination database changed; preview cleanup again.`: stop database readers, then preview again.
- `destination-replaced`, `destination-verification-failed`: the original is kept because its database no longer matches. Run `openclaw doctor --fix` and check it manually.
- Removal failures like `database-snapshot-retirement-failed` exit nonzero. Rerun cleanup. With `database.postgres.recoveryCaptures: "server"`, fix the PostgreSQL connection first.

Sizes are logical bytes, not guaranteed reclaimed space.

<a id="what-automatic-cleanup-deletes"></a>

### Automatic cleanup

`openclaw update` usually leaves recovery copies for `openclaw update cleanup`. Cleanup does not list `*.sqlite.pre-<version>-…` copies. After a later update, the Gateway can remove any it no longer needs. Deleting them yourself can prevent rollback.

The older package updater can remove unneeded copies, even from the same update. It removes only files it recorded, and keeps:

- Doctor cron repair backups (`openclaw.sqlite.doctor-cron-*.bak`)
- anything an unfinished update or recovery needs
- backups it cannot match to an update ([`Kept: not provably ours`](#explicitly-retire-an-unmanifested-original))
- your own files, such as `openclaw.sqlite.bak`

[`openclaw backup create`](/cli/backup) includes these copies unless you pass `--exclude-migration-backups`.

### Capture and snapshot reasons

`update cleanup` lists each copy as `candidate` (it can be removed) or `protected` (it is kept):

| Protected reason                                                    | Why it is kept                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `awaiting-later-completed-update`, `awaiting-later-verified-update` | Removable after a later successful update.                                                                                                                                                                                                                                                                                      |
| `incomplete-recovery-operation`                                     | A repair was not marked complete. If Doctor listed it as `Saved pre-repair cron backup`: stop the Gateway, run `openclaw doctor --fix`, start it, check `openclaw update cleanup --dry-run`. Removable after a later successful update. For other copies, or if this reason remains: keep the copy and fix what Doctor reports. |
| `unfinished-update-run`, `pending-update-recovery`                  | An update or rollback is not finished. Run `openclaw update repair`.                                                                                                                                                                                                                                                            |
| `unresolved-failed-update`                                          | You may need it to recover a failed update.                                                                                                                                                                                                                                                                                     |
| `chats-not-in-database`                                             | Some of its chats are missing from the database.                                                                                                                                                                                                                                                                                |
| `retained-doctor-capture`                                           | The newest Doctor copy.                                                                                                                                                                                                                                                                                                         |
| `superseded-unsealed-capture`, `orphan-update-capture`              | No matching update. Select it by path.                                                                                                                                                                                                                                                                                          |
| `unmanifested-update-capture`, `unreadable-update-history`          | The copy or the update history cannot be read.                                                                                                                                                                                                                                                                                  |
| `orphan-database-snapshot`                                          | A snapshot without a record. It cannot be selected.                                                                                                                                                                                                                                                                             |

### Explicitly retire an unmanifested original

To remove a `.pre-startup-migration-*.bak` file or capture without a matching update, name its exact path. Preview, stop the Gateway, then replace `--dry-run` with `--yes`:

```bash
openclaw update cleanup --dry-run --include-unmanifested /path/to/state/state/openclaw.sqlite.pre-startup-migration-old.bak
```

Active databases, files a pending recovery needs, links, and unknown locations are refused. These originals are **not a full pre-upgrade backup**. To restore them, see [Doctor recovery](/cli/doctor#session-sqlite-migration).

## Package-publication recovery

On Linux and macOS, npm updates print a recovery command with `--anchor` and `--operation` before they swap the package. Keep it. `status` shows the operation, `repair` finishes it, and `retire` removes its old files. Do not run other package managers meanwhile, and do not delete the files yourself.

On FreeBSD, `repair` and `retire` need the installation's `@openclaw/proc-safe` dependency.

### Unfinished publication and rollback

`openclaw update` and `openclaw update repair` settle a leftover publication first, with a `package-publication-recovery` warning. If `openclaw` cannot start, use the printed recovery command.

They refuse when:

- another updater holds the installation: wait, then run `openclaw update repair`
- repair already holds the interrupted update, or another build wrote the journal: use the recovery command
- it reports `managed handoff lease database identity changed`: use the manual procedure, then `openclaw update`
- the package or a launcher no longer matches the journal: reinstall manually
- a rollback is in progress, or package verification fails: follow `openclaw update status --json`

### Recover an unfinished publication after a remount

A reboot or remount can change device numbers. On 2026.10.5 or later, run `openclaw update repair` from a separate terminal. Earlier versions report `device number changed only` or `Package publication journal does not match its installation`: install 2026.10.5 or newer with the manual procedure, then run `openclaw update repair --yes`.

If the installed updater cannot read the journal, use a separately installed newer OpenClaw with an external Node or Bun:

```bash
node /path/to/recovery-openclaw/dist/package-update-activation-recovery.mjs \
  --anchor '/absolute/path/to/.openclaw.package-activation-<key>' \
  --operation '<recorded-operation-id>' repair
```

It reports `publication-not-started`, `publication-settled-external-change`, or `superseded-by-manual-install`. If `brew cleanup` deleted the copies in `<anchor>/launchers`, older helpers fail with `ENOENT`; use a current one.

### Recover a completed receipt with an older updater

After a reboot or remount, updaters 2026.9.8 and 2026.9.9 can reject a finished `anchor-retired` receipt. The Gateway can keep running. Run the [recovery command](#recover-an-unfinished-publication-after-a-remount) from a newer OpenClaw with `status` in place of `repair`. If it reports `complete`, run it again with `retire`, then retry `openclaw update`.

### npm plugin rollback

Rollback also restores npm plugins, install records, and settings. After an interruption, run `openclaw update repair`. Your later changes are kept and listed. It stops for a replaced config path, invalid config or secrets, or a corrupt journal.

## Dev checkouts built between 2026-11-17 and 2026-11-19

Some dev builds from these dates link the release under `git-install/lib/node_modules/openclaw` and report version 2026.11.5. Their Gateway fails at startup when a web search provider is configured.

On Linux and macOS, the new release finishes the update itself when state must migrate, although the updater reports a failure. Follow it with:

- Linux (`openclaw-update-recovery`): `systemctl --user status openclaw-update-recovery` and `journalctl --user -u openclaw-update-recovery`
- macOS (`ai.openclaw.update-recovery`): `<state dir>/logs/update-recovery.log`

The previous service definition keeps the suffix `.before-update-recovery`. If a step fails after the migration, the Gateway keeps serving; run the command named by `openclaw update status` from the checkout:

```sh
pnpm install --frozen-lockfile && pnpm build && openclaw gateway install --force
```

If this recovery cannot run, for example with a dirty checkout, less than 4 GiB free, no `pnpm`, or a stopped Gateway, the update changes nothing and prints a rebuild command. Run it once from the checkout; on Windows, run its steps one at a time. The Gateway is down while it builds. If the command fails, it starts the previous service; fix the error and run it again. A state directory outside `$HOME` requires `OPENCLAW_STATE_DIR`. PostgreSQL stores need the [PostgreSQL procedure](/gateway/postgresql#updates-and-schema-migrations).

Until you rebuild, update from a terminal, not from the Control UI. Afterward, remove the unused release under `git-install/releases` (about 4.4 GiB) and run `git worktree prune`.

## Inspect FreeBSD service discovery

`scripts/freebsd-service-inspect.mjs` reports which `openclaw` rc.d definitions are selected. It needs a root-owned Node, script, and helper. From a root shell, with a trusted OpenClaw package:

```sh
install -d -o root -g wheel -m 0755 /usr/local/libexec/lib
install -o root -g wheel -m 0644 /path/to/openclaw/scripts/freebsd-service-inspect.mjs /usr/local/libexec/openclaw-service-inspect.mjs
install -o root -g wheel -m 0644 /path/to/openclaw/scripts/lib/freebsd-service-discovery.mjs /usr/local/libexec/lib/freebsd-service-discovery.mjs
(cd / && /usr/bin/env -i HOME=/ PATH=/sbin:/bin:/usr/sbin:/usr/bin LC_ALL=C /usr/local/bin/node /usr/local/libexec/openclaw-service-inspect.mjs)
```

The JSON reports `absent`, `present`, or `unknown`. `unknown` exits 1 and means symlinks, unsafe ownership, or incomplete inspection.

<a id="related"></a>

## Support diagnostics

Remove credentials and raw config before posting. Collect the OpenClaw version, install type, **View details** text from Settings → Updates, `openclaw update status --json`, `openclaw gateway status --deep --json`, and redacted Gateway log lines.
