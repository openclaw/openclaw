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

**Manual procedure** below means the [manual npm, pnpm, or bun procedure](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun). A newer target cannot fix an older installed updater, so some failures need it once.

## Before you upgrade

Keep the same service account, profile, and state/config paths throughout.

1. Create a [verified backup](#before-updating-create-a-verified-backup).
2. Compare `openclaw --version` with `openclaw gateway status --deep`. In `openclaw status --json`, `update.root` should match `gatewayService.layout.packageRootReal`. `gatewayService.layout.entrypointReal` names the service binary; `gatewayService.installationDrift` explains a mismatch.
3. Check Node with `node -p "process.execPath + ' ' + process.version"`. The service can use a different one. See [supported Node versions](/install/node).
4. Run `openclaw update --dry-run` and resolve named checks. An unavailable service manager only skips the automatic restart. An unresolved service path means it could not be verified, not that no Gateway is running.
5. If paths differ, find each one with `type -a openclaw node`, or `Get-Command openclaw -All` and `Get-Command node -All` on Windows. Use the intended installation's absolute launcher.

### Before updating: create a verified backup

`openclaw update` keeps only a config copy. First run:

```bash
mkdir -p ~/Backups/openclaw
openclaw backup create --output ~/Backups/openclaw --verify
```

The archive can contain credentials, so store it with owner-only permissions. See [Backup](/cli/backup) for omitted files. For a byte-for-byte copy, stop the Gateway and take a filesystem, volume, or VM snapshot.

Large legacy histories need room for the originals, a temporary spool, and the new database at once. Check both the system temporary volume and the state volume. See [Session SQLite migration](/cli/doctor#session-sqlite-migration).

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

A failed interactive update offers **Diagnose update failure**, **Report update failure**, or **Exit** (default). Reporting previews the sanitized issue and asks for confirmation. Diagnosis asks before it starts the first agent on `PATH` (Claude Code, Codex, OpenCode, then Pi) with your own account, tokens, and approval settings.

Unattended failures (`--yes`, `--json`, no terminal, managed handoffs, `gateway run` startup) save diagnostics and print `openclaw triage --run --update-result <path>`. With `--json`, triage output goes to stderr.

To start it yourself, run `openclaw triage` or `openclaw triage --agent codex`. `--non-interactive` starts no agent; `--update-result <path>` adds a saved failure. See [Triage](/cli/triage#automatic-failure-handoff).

### Recover in the Control UI

**Control UI → Settings → Updates** shows the last 10 runs. It needs a connected Gateway and administrator scope.

1. If no final result was reported, select **Check status**. It reads `update.status` and starts nothing.
2. Open **View details** and fix the failing step.
3. Select **Retry update**. Running sessions are interrupted. If only the plugin step failed, use the plugin command shown instead.

**Diagnose update** investigates and never retries. **Copy debug report** gives redacted Markdown; over plain `http://`, copy the text by hand. **Report update failure** previews a redacted report for an administrator to confirm. Only the Gateway owner or an internal system administrator can submit through the host `gh`.

### CLI fallback

Follow [Recover a failed update](#recover-a-failed-update) on the Gateway host. If the CLI is damaged, repair it first.

### If you are stuck

- `lib/node_modules/openclaw` is missing on an `install-cli.sh` prefix or the durable service copy: rename the leftover `lib/node_modules/.openclaw.release-link-*` link to that name. It points to the previous release. See [release directories](/cli/update/how-updates-run#release-directories-on-openclaw-owned-prefixes).
- `openclaw update --channel dev` reports a pnpm/corepack bootstrap error: install `pnpm` or re-enable `corepack`.
- Keep a stopped, unverified Gateway stopped, and preserve migrated state.
- See [Troubleshooting](/gateway/troubleshooting) or [the community](https://community.openclaw.ai/).

### Recover an older Linux user service

<a id="restore-the-service-after-a-failed-reinstall" />

See [recovery](/install/updating/legacy-linux-profiles#recover-an-older-linux-user-service) and [restoring after a failed reinstall](/install/updating/legacy-linux-profiles#restore-the-service-after-a-failed-reinstall).

### Unattended repair on your own inference

Updates and rollback do not need inference. To repair with your configured inference, run `openclaw triage --run` on the Gateway host. It runs Doctor, at most one repair turn, and Doctor again. See [Triage](/cli/triage#installation-target-and-embedded-handoff).

### Interrupted during an update

Ctrl-C or `SIGTERM` during `activating`, `restarting`, or `verifying` rolls back an update that has not finished activating. A Gateway already running the new version stays up. If a running Gateway owns the update, only the progress display stops.

If the updater was killed, run `openclaw update status`, then `openclaw update repair`. If it reports offline maintenance, retry when Doctor exits.

The next `openclaw update` also finishes a killed update, unless:

- the killed update used `--no-restart` and the Gateway is still stopped
- the Gateway started that update, or it may still be running
- its ownership record is gone, for example after a reboot on Windows or in a container
- a source checkout changed, or its build matches the one it replaced
- finishing the installed version fails

It then names the command to run.

## Rollback

### Protected release rollback

Prepared-release updates of Git, npm, pnpm, and Bun installs migrate private database copies. If the new release fails, the previous release and original data return, and writes from the trial are discarded.

<Warning>
Larger PostgreSQL stores migrate in place without data rollback. The update output names them. Back them up first.
</Warning>

- If the copy cannot be prepared, for example after a revoked `CREATE` grant, startup exits 78 and names the obstruction.
- `--no-restart` delays copying until the next start.
- PostgreSQL needs server space for both copies, which are not an off-server backup. See [PostgreSQL updates](/gateway/postgresql#updates-and-schema-migrations).
- Never lower version markers or drop namespaces to start an older build. Use a build that supports the current schema, or restore a matching backup.

### Automatic schema-neutral rollback

When an in-place package update fails verification, `openclaw update` restores the previous package, launcher, service definition, and config (mode `0600`), then verifies the Gateway, including `/readyz`. It exits nonzero with `rolled-back`, `after.version`, and `↩️ OpenClaw update rolled back to <previous>: <reason>`.

Other outcomes:

- `recovery.service: "failed"`: the restored service is unhealthy. Run `openclaw gateway status --deep`.
- `state-migrated-no-rollback`: the schema (`user_version`) or config changed after activation. Keep the installed version and run the printed repair command.
- `rollback-state-unverified`: a new database may not suit the previous package. Keep the installed version and run `openclaw update repair`.
- `rollback-project-changed`: other global pnpm or Bun packages changed, so the new version stays installed. Check `openclaw gateway status --deep` before restarting, then follow the report.
- Doctor timed out: inspect any PIDs named in the report, then run `openclaw update repair`.
- Repair refused with migrations pending: run `openclaw doctor --fix`, then `openclaw gateway start`.

Changed `$include` paths also block rollback; Doctor's own config migrations do not. Newer schemas are never downgraded.

If a switch from Git warns that an old CLI wrapper remains, remove the named path, or `PATH` can keep starting the old checkout.

<a id="automatic-checkpoint-recovery" />

### Full-state recovery requires a backup

Automatic rollback restores databases only when the Gateway was stopped, the new version never started, and nothing wrote to them. Otherwise it reports `state-migrated-no-rollback` with the snapshot location, for manual recovery only.

Migrated files stay as `<database>.migrated-<runId>` with a `<database>.migrated-<runId>.receipt.json` until the [next verified update](#what-automatic-cleanup-deletes). See [Recovery limits](/cli/update/how-updates-run#recovery-limits) for disk needs.

A pending recovery record blocks updates. Do not alter retained artifacts or use `update finalize` to bypass it.

### Downgrade

Downgrading the package does not reverse config or database migrations. If the target can read the current state, use the updater; a raw `npm i -g` keeps no previous package.

```bash
openclaw update --tag <known-good-version> --dry-run
openclaw update --tag <known-good-version>
```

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
- Some older revisions need the retired `fleet_cells` table and reject newer databases. Do not recreate it.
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
- `preflight-insufficient-space`: free space for the checkout's `.artifacts` (POSIX) and the package-manager store. See [Git checkout flow](/cli/update#git-checkout-flow).
- `preflight-local-replay-conflict`: rebase the named local commits onto the update target, or drop them.
- `deps-install-failed`, `build-failed`, `ui-build-failed`: fix the error in the failing step.
- `global-install-failed`: check `Rollback outcome` in the report and `logs/support/` in the state directory. For `EACCES`, `EPERM`, or a prefix mismatch, fix the prefix permissions. If incomplete, rerun the [installer](/install/installer).
- `ETARGET`, `E404`, `EINTEGRITY` at `package-install`: the updater already retried without cache (`--prefer-online`, or Bun `--no-cache`). Run `npm cache verify`, check the registry, and run `npm view <spec> version`. Older updaters without the retry need the manual procedure once.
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

`Doctor could not enter maintenance` at `finalize:doctor`, or `An agent database is in use`, means another process holds the state. Doctor prints its PID and waits up to 20 minutes for a CLI command or agent run. An idle CLI from an older release can hold it for 30 minutes, and a running Gateway never releases it.

Stop the holder, run `openclaw update repair`, then check `openclaw update status --json`. Do not delete lock files. A recorded `lease loss` is `expired`, `replaced`, `missing`, `storage-failed`, or `admission-failed`.

On Windows, `windows-task-inspection-failed` means the service account could not query Task Scheduler. Fix that, then run `openclaw gateway status --deep`.

### Node and global install permissions

- `node-runtime-preflight`: upgrade the named runtime (nvm, fnm, Volta, or system Node), then run the printed command. It uses the original `openclaw.mjs` launcher and your target (`--channel extended-stable` or `--tag`). To change a service's pinned Node path, change its definition. If no Node version fits, choose a compatible target. See [Node.js](/install/node).
- `global-install-foreign-destination`: the destination belongs to another or unknown installation. Switch the runtime back and use the original absolute launcher. Or, if its owner agrees, run the printed `gateway install --force` command, then update. See [Gateway service recovery](/cli/doctor/recovery#gateway-service-recovery).
- `global-install-permission-denied`: if you own the directory, run the printed `chmod u+rwx` command. Otherwise have its administrator update, or use a [user-writable npm prefix](/install/node#permission-errors-on-npm-install-g-linux).
- `nlink=2` or higher on a receipt or journal: let updater processes finish, run `openclaw doctor --fix`, and retry. Do not loosen permissions or delete the journal.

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

For `candidate-migration-rehearsal: <step> exceeded budget after <n> s (<last output>)` or `candidate-checks-timeout`, retry with a longer `--timeout`.

### Published 2026.9.4 on large agent fleets

2026.9.4 can stop answering HTTP while it prepares model catalogs ([#151295](https://github.com/openclaw/openclaw/issues/151295)), even with a PID or `serviceRestartSafe: true`. Use the manual procedure with a target that can read the current state, then check `/readyz` before removing backups.

### Headless nodes waiting on 2026.9.6

A headless node on 2026.9.6 with default plugins never activates its automatic update and logs `node auto-update <version> is ready; waiting for active work to finish`. Run `openclaw update` once, then `openclaw node restart`. Restart a foreground `openclaw node run` yourself.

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

`Agent schema markers disagree for <path>` means the agent database's `user_version` and recorded `schema_version` differ, so OpenClaw cannot tell which conversions ran. `openclaw doctor --fix` cannot repair this. Do not edit either marker.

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

`Runtime retained at <path>: <reason>` names an `openclaw-update-runtime-*` directory with the updater's code. `openclaw doctor --fix` removes it once unused, also from the service's `TMPDIR`, `TMP`, and `TEMP` ([Doctor checks](/cli/doctor/checks)). Containers keep it. Run Doctor before [uninstalling](/install/uninstall#remove-the-cli).

In containers that refuse file cloning (`FICLONE`), such as Proxmox LXC, updaters 2026.9.7 to 2026.9.9 can fail; use the manual procedure once. Do not disable native filesystem support; Doctor needs it.

## Original state captures

A direct CLI update tries to copy the original config, includes, local databases, agent trajectories, and declared plugin resources to `<state-directory>.update-captures/<run-id>`. Standalone `doctor --fix` keeps its newest pre-repair copy; `--full-integrity-check` forces a fresh one.

<Warning>
Captures are not a rollback point. The update proceeds after **NO ORIGINAL-STATE SNAPSHOT** or, when space is short, **this update has no original-state snapshot to restore from**. Take a [verified backup](#before-updating-create-a-verified-backup).
</Warning>

`openclaw update status --json` lists them as `manual` (Doctor), `incomplete` (keep `manifest.json.partial`), or `unreadable` (from another state directory, configuration, or run). Each has a `.openclaw-private-update-capture` marker. Preview what can be removed with [`openclaw update cleanup --dry-run`](#update-cleanup).

### Inspect migration preservation

To compare captures from before and after a migration:

```bash
openclaw database verify-preservation /path/to/original/manifest.json /path/to/candidate/manifest.json \
  --original-sha256 <recorded-original-manifest-sha256> \
  --candidate-sha256 <candidate-manifest-sha256> --json
```

Use the digest recorded before migration, and do not move captures. It supports agent schemas from 24 to the current version, the current shared-state schema, unchanged declared plugin stores, 4096 resources, and 512 tables per database. `preserved-with-warnings` means known gaps only, including vector indexes unavailable without `vec0`; their backing tables are still compared. Other changed or unreadable evidence exits nonzero. A pass does not authorize migration or rollback.

## `update repair`

```bash
openclaw update repair
openclaw update repair --channel beta
```

| Flag                                             | Description                                                                                                                                            |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--channel <stable\|extended-stable\|beta\|dev>` | Persist the channel first. On extended-stable, official plugins on the default or `latest` target the installed core version. Git checkouts reject it. |
| `--json`                                         | Print one JSON document.                                                                                                                               |
| `--timeout <seconds>`                            | Override each phase deadline. By default Doctor has none, plugin updates get 20 minutes, and other phases scale with database size.                    |
| `--yes`                                          | Skip prompts. Does not accept capability changes.                                                                                                      |
| `--accept-capabilities`                          | Accept reviewed plugin capability changes for this run.                                                                                                |
| `--no-restart`                                   | No effect. Repair always restarts a Gateway that it stopped itself.                                                                                    |

An invalid `--channel` exits 1 and changes nothing. With `--json`, it returns `ok: false` and `error.type: "cli_error"`.

### What repair does

Repair finishes an interrupted update. It runs `openclaw doctor --fix`, syncs tracked plugins, and reinstalls missing plugin files, which needs registry access. It does not install a new core package. Use the same profile, state overrides, and account as the failed update.

It stops the managed Gateway, then restarts and verifies it, even when Doctor fails. It also starts a Gateway that the update stopped (`restart: true`), but not one you stopped. After a failed update from an older version, the Gateway can stay stopped. If repair succeeded, run `openclaw gateway start`.

If only a stale history row remains, repair marks it `failed` / `abandoned` and leaves the service alone (`reconciledRuns`, `status: "ok"`, `mode: "repair"`, `restart: false`).

Refusals:

- `Stop the Gateway first (openclaw gateway stop --force)`: stop that profile's Gateway and retry. On macOS, if stop fails, run the printed `launchctl bootout` command from the owning user's GUI session.
- Another update is `alive` or `not observed`: wait, or stop the named driver PID on its host.
- `Handoff descendants remain alive or unverified`: run `openclaw gateway stop`, `openclaw update repair`, then `openclaw gateway start`. With unknown owners, wait at least 45 minutes. On Windows, or Linux with restricted `/proc`, use the account that started the update.
- `Another update executor owns this installation`: run `openclaw update repair` after the named processes exit; it records `finalize:handoff-settlement`. Otherwise it exits **2** with `status: "warning"`, `nextAction`, and `retainedUpdateCustody` (`key`, `owner`, `leaseVersion`, `lastActivityAt`, `reason`). An older CLI needs the manual procedure or a [source checkout update](/install/updating/update-methods#source-checkout-servers-reference-script) first.

### Package recovery cases

If the installed CLI lacks a repair, use the manual procedure, then run `openclaw doctor --fix` and `openclaw update repair` before you start the Gateway service.

- Closed, no action needed: `superseded-by-manual-install`, `publication-settled-external-change`, `recovery-lease-identity-changed`, `recovery-lease-missing`, and `legacy package record settled by identity and version; content could not be re-verified`.
- Refused because package files changed: restore them, remove extra `package.json` files under `dist/`, and retry.
- `update-executor-settlement-failed` with `Parent executor is suspended for its candidate.`: wait for that updater to exit, then run `openclaw update repair --yes --json` from the updated installation. Check the result before restarting the Gateway.
- `anchor-retired`: see [completed receipts](#recover-a-completed-receipt-with-an-older-updater).
- `prepared`, `publishing`, `publication-complete`: rerun repair. After a remount, see [below](#recover-an-unfinished-publication-after-a-remount).

If repair prints another recovery command, run it. For an unfinished rollback, follow `openclaw update status --json`.

### Recorded data risk

A mark such as `rollback-state-unverified` or `state-migrated-no-rollback` often comes from a timeout, not damage. `openclaw update repair` and the next `openclaw update` check the databases and clear the mark if they are consistent (`finalize:data-at-risk-verified:<run>`). An `active-mutation` mark clears only once no other process holds the state.

Otherwise repair changes nothing and names the problem. Run `openclaw triage`, or:

- Database too new: `openclaw update` to a version that supports it, or restore the pre-update backup.
- Database behind: `openclaw doctor --fix`.
- State recovery unfinished: `openclaw update status`, or [Interrupted state restore](#interrupted-state-restore).
- Database unreadable: clear the named reason, then `openclaw update repair`.

### Output, exit codes, and deadlines

With `--json`, diagnostics go to stderr.

- **0**: complete, or `status: "warning"` with `postUpdate.plugins.warnings` or `postUpdate.doctor.warnings`.
- **2**: Doctor maintenance deferred or update ownership unsettled. For `skipped` / `doctor-maintenance-pending`, stop the Gateway and other OpenClaw processes using that state, then rerun.
- **1**: a phase passed its deadline.
- **Other nonzero**: `repair-failed`, an unverified Gateway, unreadable state, invalid configuration, or failed readiness.

`coreUpdate: "completed"` means everything finished; `coreUpdate: "pending"` means work remains. A failure can still say **verified serving** when the Gateway is healthy.

A deadline reports `status: "failed"`, `stuckPhase`, `elapsedMs`, `error`, and `phaseTimings`. It can add `doctorOutput` (`phase` `pre-plugin` or `post-plugin`, `receivedBytes`, `lastOutputAgeMs`, redacted `excerpt`, `omitted: "capture-limit"`), `childProcesses` (`pid`, `parentPid`, `command`), `childProcessesTruncated`, and `childProcessInspection: "unavailable"`. Include these when you report a stall.

### Plugins during repair

A plugin with changed capabilities keeps its old files and reports `PLUGIN_CAPABILITY_CONSENT_REQUIRED`. Review it with `openclaw update repair` in an interactive terminal. In automation, run `openclaw update repair --accept-capabilities` after reviewing.

With `OPENCLAW_SERVICE_REPAIR_POLICY=external`, the external owner still stops and restarts the Gateway. Repair skips the managed Codex version check; run `doctor --lint --only codex/managed-app-server`.

## `update cleanup`

Remove recovery originals and old captures after you verify the upgrade. Preview while the Gateway runs:

```bash
openclaw update cleanup --dry-run
openclaw --profile work update cleanup --dry-run --json
```

Cleanup uses the selected profile and `OPENCLAW_STATE_DIR` / `OPENCLAW_CONFIG_PATH`, not the managed service's. Confirm the state directory it prints.

<Warning>
Cleanup permanently removes rollback originals. Doctor cannot recreate them. Keep an independent backup if you may still need to go back.
</Warning>

Before applying, stop the Gateway for that state directory and any database readers, including watchers that run `openclaw sessions --all-agents --json`.

```bash
openclaw update cleanup
openclaw update cleanup --yes --json
```

- `--dry-run`: preview without writes.
- `--yes`: consent to deletion (default: **No**). Required unattended.
- `--json`: print `stateDir`, `status`, `artifacts`, `missingOriginals`, and `totals`. Never prompts.
- `--include-unmanifested <path>`: select an [unmanifested original](#explicitly-retire-an-unmanifested-original). Repeatable.

`--channel`, `--tag`, `--timeout`, `--no-restart`, and `--accept-capabilities` are rejected.

If it fails:

- `Recovery destination database changed; preview cleanup again.`: stop database readers, then preview again.
- `destination-replaced`, `destination-verification-failed`: the original is kept because its database no longer matches. Run `openclaw doctor --fix` and check it manually.
- Removal failures exit nonzero. Rerun cleanup.

Sizes are logical bytes, not guaranteed reclaimed space.

### Automatic cleanup

Updates run cleanup when no recovery is pending, without touching the Gateway. There is no age or size limit. For external supervisors that use `update migrate` and `update finish`, `diagnostics` has the summary.

An update removes its own capture and Doctor originals once Gateway health is verified. After `--no-restart` they stay until a later successful update. For a downgrade path, create a [verified backup](#before-updating-create-a-verified-backup) first.

### What automatic cleanup deletes

After an update is verified, cleanup deletes only files the updater recorded:

- that update's Doctor backups (`<database>.pre-startup-migration-<id>.bak`, `.scoped.bak`), linked by `updateRunId` in `session-sqlite-migration-runs/`
- that update's snapshots (`<package-backup>.databases`, or `.artifacts/<name>.databases` for Git)
- the backups, receipted `<database>.migrated-<runId>` files, captures, and snapshots of earlier finished updates

It also deletes an older Doctor backup once a newer verified backup of that database exists. It never deletes:

- Doctor cron repair backups (`openclaw.sqlite.doctor-cron-*.bak`)
- backups or `.migrated-*` files without a manifest, receipt, or matching update
- anything a pending recovery or unfinished update uses
- a `.databases` snapshot the latest verified update kept, or one not recorded by the newest 100 updates (`orphan-database-snapshot`)
- files elsewhere or with other names, such as your own `openclaw.sqlite.bak`

Snapshots of a Git checkout outside your home directory are not found. The `recovery-artifact-cleanup` step lists the result. For `Kept: not provably ours`, see [below](#explicitly-retire-an-unmanifested-original).

[`openclaw backup create`](/cli/backup) includes these originals unless you pass `--exclude-migration-backups`. Releases have [their own retention](/reference/database-schemas/layout#immutable-release-retention-inventory).

### Capture and snapshot reasons

The text summary counts captures on an `Update captures:` line. Cleanup removes `candidate` items:

- `verified-update-capture`: update with verified Gateway health
- `superseded-update-capture`, `superseded-by-verified-update`: a later update succeeded
- `unsealed-update-capture`: incomplete capture (`Original update capture failed`) after a later verified update
- `never-activated-update-capture`: update failed before repair or activation
- `unchanged-update-capture`: already-current run
- `superseded-doctor-capture`: older `doctor-<id>` capture

It keeps `protected` items:

- `awaiting-later-completed-update`: success without verified health, or migration originals
- `awaiting-later-verified-update`: incomplete capture or snapshot
- `unfinished-update-run`, `pending-update-recovery`: update or rollback unsettled
- `unresolved-failed-update`: manual recovery source of a failed update
- `chats-not-in-database`: some archived chats are missing from the database
- `retained-doctor-capture`: newest Doctor copy
- `superseded-unsealed-capture`, `orphan-update-capture`: no matching update; select it by path
- `unmanifested-update-capture`, `unreadable-update-history`: unreadable capture, file, or history
- `orphan-database-snapshot`: unrecorded snapshot; cannot be selected

After `database-snapshot-retirement-failed`, rerun cleanup. With `database.postgres.recoveryCaptures: "server"`, fix the PostgreSQL connection first.

Never delete protected captures in `<state-directory>.update-captures/` by hand.

### Explicitly retire an unmanifested original

For a `.pre-startup-migration-*.bak` file without a manifest, or a capture without a matching update, name the exact path. Preview, stop the Gateway, then replace `--dry-run` with `--yes`:

```bash
openclaw update cleanup --dry-run --include-unmanifested /path/to/state/state/openclaw.sqlite.pre-startup-migration-old.bak
```

Active databases, files a pending recovery needs, links, and unknown locations are refused. These originals are **not a full pre-upgrade backup**. To restore them, see [Doctor recovery](/cli/doctor#session-sqlite-migration).

## Package-publication recovery

Supported POSIX npm updates print a recovery command with `--anchor` and `--operation` before they swap the package. Keep it. `status` reads the operation, `repair` resumes it, and `retire` removes its obsolete files. Keep other package managers stopped, and never recreate the journal or remove artifacts.

- On FreeBSD, `repair` and `retire` need the installation's `@openclaw/proc-safe` dependency. Older helpers can only run `status`.
- Bun recovery needs a supported Bun with WAL-reset-safe SQLite, not Node.
- `openclaw update status --json` shows a completed operation as `packageActivation`. For an older journal it names the original helper to use first.

### Unfinished publication and rollback

`openclaw update` and `openclaw update repair` settle a leftover publication first, with a `package-publication-recovery` warning. If `openclaw` cannot start, use the printed recovery command.

They refuse when:

- another updater holds the installation: wait, then run `openclaw update repair`
- repair already holds the interrupted update, or another build wrote the journal: use the recovery command
- it reports `managed handoff lease database identity changed`: use the manual procedure, then `openclaw update`
- the package or a launcher no longer matches the journal: reinstall manually
- a rollback is in progress, or package verification fails: follow `openclaw update status --json`

### Recover an unfinished publication after a remount

A reboot or remount can change device numbers. If an updater from 2026.10.5 or later refuses, run `openclaw update repair` from a separate terminal. Earlier ones report `device number changed only` or `Package publication journal does not match its installation`: install 2026.10.5 or newer with the manual procedure, then run `openclaw update repair --yes`.

If the installed updater cannot read the journal, use a separately installed newer OpenClaw with an external Node or Bun:

```bash
node /path/to/recovery-openclaw/dist/package-update-activation-recovery.mjs \
  --anchor '/absolute/path/to/.openclaw.package-activation-<key>' \
  --operation '<recorded-operation-id>' repair
```

It reports `publication-not-started`, `publication-settled-external-change`, or `superseded-by-manual-install`. If `brew cleanup` deleted the copies in `<anchor>/launchers`, older helpers fail with `ENOENT`; use a current one.

### Recover a completed receipt with an older updater

An installed 2026.9.8 or 2026.9.9 updater can reject a completed `anchor-retired` receipt when device numbers change. The Gateway can keep running. Run the [recovery command](#recover-an-unfinished-publication-after-a-remount) from a newer OpenClaw with `status` in place of `repair`. If it reports `complete`, run it again with `retire`, which archives the receipt as `.superseded-<id>`. Then retry `openclaw update`.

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

## Support diagnostics

Remove credentials and raw config before posting. Collect the OpenClaw version, install type, **View details** text from Settings → Updates, `openclaw update status --json`, `openclaw gateway status --deep --json`, and redacted Gateway log lines.

## Related

- [Updating](/install/updating)
- [How updates run](/cli/update/how-updates-run)
- [Triage](/cli/triage)
