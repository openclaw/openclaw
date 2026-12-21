---
doc-schema-version: 1
summary: "CLI reference for `openclaw update`: flags, subcommands, install methods, status output, run history, and reason codes"
read_when:
  - You want to update a source checkout or package install safely
  - You are debugging `openclaw update` output or options
  - You are reading `openclaw update status` or a recorded update run
  - You need to understand `--update` shorthand behavior
title: "Update"
---

# `openclaw update`

Update OpenClaw and switch between the stable, extended-stable, beta, and dev
channels.

Git checkouts and npm, pnpm, and Bun global installs use the same release
updater: prepare the new release beside the serving one, check it with the new
code, then start it under a resident launcher. A release that cannot start rolls
back automatically. On a normal update, plugin maintenance runs after the new
Gateway is ready. Node-only package installs without a local Gateway keep
updating through their package manager. [How an update runs](/cli/update/how-updates-run)
describes each phase. [Repair and recovery](/cli/update/repair-and-recovery)
covers failed updates.

## Usage

```bash
openclaw update
openclaw update status
openclaw update repair
openclaw update cleanup --dry-run
openclaw update wizard
openclaw update --channel extended-stable
openclaw update --channel beta
openclaw update --channel dev
openclaw update --tag beta
openclaw update --dry-run
openclaw update --no-restart
openclaw update --yes
openclaw update --accept-capabilities
openclaw update --json
openclaw --update
```

`openclaw --update` rewrites to `openclaw update`.

## Subcommands

| Command                                                       | Purpose                                                                                                                      |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `openclaw update`                                             | Update the installation. See [Options](#options).                                                                            |
| `openclaw update status`                                      | Channel, availability, and the active or last recorded run. See [`update status`](#update-status).                           |
| `openclaw update repair`                                      | Finish or recover an interrupted or failed update. See [Repair and recovery](/cli/update/repair-and-recovery#update-repair). |
| `openclaw update cleanup`                                     | Inspect and retire superseded recovery copies. See [`update cleanup`](/cli/update/repair-and-recovery#update-cleanup).       |
| `openclaw update wizard`                                      | Pick a channel interactively. See [`update wizard`](#update-wizard).                                                         |
| `openclaw update plugins`                                     | Plugin maintenance after a core update. See [`update plugins`](#update-plugins).                                             |
| `openclaw update recover --root <installation-root>`          | Reconcile an immutable activation. See [Immutable release installations](#immutable-release-installations).                  |
| `openclaw update adopt-immutable`                             | Record ownership of an immutable layout.                                                                                     |
| `openclaw update finalize`, `update finish`, `update migrate` | Steps called by the updater and external supervisors. You do not normally run them.                                          |
| `openclaw update admit`, `update preflight`                   | Hidden candidate checks. See [Candidate-owned admission](#candidate-owned-admission).                                        |

## Options

| Flag                                             | Default         | Description                                                                                                                                                                                                                      |
| ------------------------------------------------ | --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--channel <stable\|extended-stable\|beta\|dev>` | saved channel   | Set and save the channel (after any downgrade confirmation). Extended-stable is package-only.                                                                                                                                    |
| `--tag <dist-tag\|version\|spec>`                | channel default | Pin a Git release or override the package target for this update only. The saved `update.channel` still governs later updates. Package installs reject `main`; use `--channel dev`.                                              |
| `--sha <40-hex-commit>`                          | unset           | Git and immutable installs: select an exact full commit. Short IDs and revision expressions are rejected.                                                                                                                        |
| `--dry-run`                                      | `false`         | Preview the channel, target, and restart flow without writing config, installing, syncing plugins, or restarting. Uses installed admission checks and does not stage a package.                                                  |
| `--no-restart`                                   | `false`         | Prepare the release without restarting the Gateway. The next start activates it with rollback protection.                                                                                                                        |
| `--yes`                                          | `false`         | Skip confirmation prompts, such as downgrades and the shell-completion setup prompt. Does not grant exec approval or accept plugin capability changes.                                                                           |
| `--json`                                         | `false`         | Print the run record as JSON. Progress goes to stderr.                                                                                                                                                                           |
| `--timeout <seconds>`                            | unset           | One overall budget from admission through activation, readiness, and recovery. Without it, preparation has a 45-minute deadline and each step 30 minutes (45 for automatic updates). Expiry reports `update-activation-timeout`. |
| `--drain-timeout <seconds>`                      | 300             | Immutable installs only: drain budget before interrupting work. Rejected on mutable installs. Also accepted by `update recover`.                                                                                                 |
| `--admission <auto\|installed>`                  | `auto`          | Use candidate admission when supported, or force the installed checks. No environment-variable form.                                                                                                                             |
| `--reapply-local-overrides`                      | `false`         | Replay trusted local packaged code edits. See [Local packaged overrides](/cli/update/how-updates-run#local-packaged-overrides).                                                                                                  |
| `--accept-capabilities`                          | `false`         | Accept each plugin's reviewed capability changes during post-update sync. Does not disable capability checks.                                                                                                                    |
| `--full-integrity-check`                         | `false`         | Refused by prepared-release updates. Accepted by `update repair`, where it checks copies only. After switching to dev, run `openclaw doctor --fix --full-integrity-check`.                                                       |

There is no `--verbose` flag. Use `--dry-run` to preview, `--json` for
machine-readable output, and `openclaw update status --json` for the latest
report. Gateway console verbosity and `logging.level: "debug"`/`"trace"` are
separate; see [Gateway logging](/gateway/logging).

Invalid `--channel` values are quoted as JSON strings in diagnostics for
`update`, `update repair`, and `update finalize`.

`--dry-run --json` reports `currentVersion`, `targetVersion`, and
`targetVersionReason` when the target is unresolved. For a pinned Git release it
reports `downgradeRisk`; `null` means unknown. Older targets and unknown risk
need confirmation or `--yes`. A fresh-profile dry run creates no database and
records no run; its `notes` say `Would refuse update` or `Would replace` for the
service Node.

`openclaw update --tag v2026.12.7` on a Git checkout selects that release tag
(the `v` is optional). A missing tag stops the update. To prepare an exact
commit without a tracking branch, run `openclaw update --sha <commit>`; the CLI
prepares it, then restarts the Gateway (`--no-restart` keeps the serving
release until the next start). A commit whose package version is older than
the serving release, or unknown, needs confirmation or `--yes`, with or without
`--channel dev`; an earlier commit with the same version does not.
`--sha` cannot be combined with `--channel stable` or `--channel beta`; the
update and its `--dry-run` stop before any change.

<Note>
In Nix mode (`OPENCLAW_NIX_MODE=1`), mutating `openclaw update` runs are disabled. Update the Nix source or flake input instead; for nix-openclaw, use the [Quick Start](https://github.com/openclaw/nix-openclaw#quick-start). `openclaw update status` and `openclaw update --dry-run` still work.
</Note>

<Warning>
Downgrades require confirmation because older versions can break configuration.
If the install has already migrated sessions to SQLite, restore archived legacy
transcript artifacts before starting an older file-backed version. See
[Doctor: Downgrading after session SQLite migration](/cli/doctor#downgrading-after-session-sqlite-migration).
</Warning>

## Update methods

| Installation                                 | What `openclaw update` does                                                                                                                                                                                                                                                  |
| -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Git checkout                                 | Builds a release worktree, switches the release link, and leaves the checkout's files and `HEAD` unchanged. See [Git checkout flow](/cli/update/how-updates-run#git-checkout-flow).                                                                                          |
| npm, pnpm, or Bun global install             | Stages the package, checks it, and swaps it in. Custom prefixes such as `~/.npm-global` are found from npm's prefix and `~/.npmrc`. See [Package-manager installs](/cli/update/how-updates-run#package-manager-installs).                                                    |
| System package (pacman, FreeBSD pkg, others) | Skipped before staging. Update with `sudo pacman -Syu`, your AUR helper, or the owning pkg or Ports deployment, then restart the Gateway through its service owner. See [System-package installs](/install/updating/update-methods#system-package-and-image-based-installs). |
| Docker or container image                    | Skipped. Pull or build the new image and recreate the container with the same state and config mounts.                                                                                                                                                                       |
| Standalone or extracted tarball, Yarn global | Skipped. Reinstall with the original method; Yarn installs update with Yarn.                                                                                                                                                                                                 |
| Nix                                          | Refused. Update the flake input.                                                                                                                                                                                                                                             |
| Immutable release layout                     | Prepares sealed releases; activation needs explicit adoption. See [Immutable release installations](#immutable-release-installations).                                                                                                                                       |

A skipped install exits successfully, leaves the Gateway running, and records the
next action in `run.origin.nextAction`. With `--json`, a fresh profile prints the
guidance to stderr and creates no database.

For a global npm install, OpenClaw can print a manual alternative:
`npm i -g openclaw@<target> --allow-scripts=openclaw`, then
`openclaw doctor --fix`, then `openclaw gateway restart`. Follow the
[manual update procedure](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun).
If an older updater cannot find a known npm prefix, run
`NPM_CONFIG_PREFIX="$(npm prefix -g)" openclaw update`.

PostgreSQL stores whose copy-time estimate exceeds the update window migrate in
place with a recorded warning and no automatic data rollback. See
[Database capture and recovery](#database-capture-and-recovery).

## Platform notes

**Windows.** Update checks the Gateway Scheduled Task's principal and run level
before staging. A per-user `LeastPrivilege` task for the current account updates
from a normal terminal. A task for another account (including SYSTEM), one that
requires highest privileges, or a Task Scheduler denial needs an elevated
terminal (Run as administrator); a denial reports
`windows-task-elevation-required`. Task lookup has a 60-second limit and each
`schtasks` command 15 seconds. Per-user Startup-folder installs need no
elevation. A locked package rename retries `EPERM`, `EBUSY`, and `EACCES` for up
to 57.75 seconds; then close processes holding the installation and retry.

**Gateway stop.** If service inspection is unavailable and a live Gateway lock
names the same installation, package updates refuse with `gateway-stop-unverified`.
Stop the Gateway through systemd, launchd, Task Scheduler, or its terminal (or
`openclaw gateway stop`), then rerun. Inspect with
`openclaw gateway status --deep --json`. An unrecorded Gateway process change
during the stop's drain refuses with
`Gateway process changed during maintenance drain`.

**Temp directories.** If the system temp root has a group- or world-writable
ancestor without the sticky bit, OpenClaw warns and uses private scratch under
the state directory. If both are unsafe, fix the named directory with `chmod +t`
(shared temp) or `chmod go-w` (private ancestors).

**Node.** Node 24.16.0+ on 24.x and 26.1.0+ are accepted. Below 24.24.0/26.15.1,
update warns and continues; run `openclaw security audit`. Update checks inherit
the service's heap controls from its command and `NODE_OPTIONS`.

**Linux systemd.** An OpenClaw-managed systemd Gateway backs up and migrates
older databases during activation, including after an OS image update or an
`ExecStart` drop-in that selects a new build. If activation refuses state, stop
the service and run `openclaw doctor --fix`.

## Configuration and admission errors

| Code                                        | Meaning and fix                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `invalid-config`                            | Config fails validation. If the file has a syntax error or a broken `$include`, the refusal shows the error and the file: fix it and rerun the update. Otherwise the local diagnostic names unrecognized keys: run `openclaw doctor --fix`, then correct remaining errors. Public reports keep the schema area, such as `gateway.*`, and hide values and private key names. |
| `config-read-failed`                        | Config file unreadable, with a filesystem error code when known.                                                                                                                                                                                                                                                                                                            |
| `gateway-ownership-unverified`              | A recorded Gateway owns the state. Stop it and retry.                                                                                                                                                                                                                                                                                                                       |
| `gateway-maintenance-busy`                  | Maintenance is active. Wait, or stop the holder.                                                                                                                                                                                                                                                                                                                            |
| `database-schema-preflight`                 | State is incompatible with the target, or config was invalid on the 2026.9.4 updater. Inspect `lastRun.origin.nextAction` and `lastRun.target` in `openclaw update status --json`.                                                                                                                                                                                          |
| `database-engine-preflight`                 | A PostgreSQL store, but the target lacks `postgres` in `openclaw.databaseEngines`. Reverse-port to SQLite first or stay on the current version.                                                                                                                                                                                                                             |
| `plugins.load.paths: plugin path not found` | Older updaters only. Restore the custom plugin directory or remove its path.                                                                                                                                                                                                                                                                                                |

Update admission repairs orphan `task_delivery_state` rows with the
[preservation-first recovery](/reference/database-schemas/integrity-and-recovery#doctor-reports-orphan-task-delivery-rows)
when it can take Doctor's ownership. A live Gateway, read-only store, or failed
preservation names `openclaw doctor --fix` instead. `--dry-run` reports the
condition without repairing it.

Already-current updates preview supported legacy config repairs through Doctor
and save them with a backup. Release updates accept supported legacy settings in
a single config file, so Doctor on the new version can migrate them; unknown keys
still report `invalid-config`.

## `update status`

Shows the channel, Git tag, branch, and SHA (source checkouts), update
availability, and the active or most recent update report. While an update runs,
it shows the phase instead of advertising another update.

```bash
openclaw update status
openclaw update status --json
openclaw update status --timeout 10
```

| Flag                  | Default | Description                                                                                                                           |
| --------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `--json`              | `false` | Print machine-readable status JSON.                                                                                                   |
| `--timeout <seconds>` | Unset   | Cap each update check. The overall limit is 30 seconds, extended by a longer value; shorter values do not shorten history inspection. |

When no update is active, the saved outcome is labeled `Last recorded update`
with its start time. A past failure whose saved Gateway version or build differs
from the live Gateway shows as history without recovery advice.

Successful updates and already-current maintenance list **Settings changed** when
Doctor recorded applied migrations, using Doctor's explanation of each change.
Retained diagnostics have size and count limits, so this is not a complete
migration history. An older CLI that was already running keeps its original
output; run the updated CLI's `openclaw update status` to see the explanations.

If local update history needs a frozen SQLite snapshot, status skips it when the
database and its journals exceed 64 MiB. Use `openclaw gateway call update.status`
to read history from the running Gateway.

### Status JSON fields

| Field                                         | Meaning                                                                                                                                                                                                                                        |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `availability`                                | Registry or Git update availability.                                                                                                                                                                                                           |
| `activeRun`, `lastRun`                        | The active run and the most recent run. Dry runs, `update-running` refusals, and requests skipped before start do not replace `lastRun`.                                                                                                       |
| `abandonedRun`                                | `runId` and `rule` of an active row whose driver is dead and inactive for over 30 minutes. Run `openclaw update repair`.                                                                                                                       |
| `staleRun`                                    | `runId` and `guidance` for a stale row without driver identity: "if no update is running, run `openclaw update repair` or start a new `openclaw update`".                                                                                      |
| `runStatusPending: "offline-maintenance"`     | Offline SQLite maintenance blocks history. Retry after it finishes; missing `activeRun` means unknown.                                                                                                                                         |
| `runStatusError`                              | History could not be read. Run fields are omitted.                                                                                                                                                                                             |
| `inspectionErrors`                            | Sections that stalled or failed, with `section` and `message`.                                                                                                                                                                                 |
| `owedSteps`                                   | [Owed steps](/cli/update/how-updates-run#owed-steps) with `id`, `runId`, and `reason`. Absent when nothing is owed.                                                                                                                            |
| `migrationWarnings`, `migrationWarningsError` | Unfinished plugin data or settings upgrades and their repair commands. Run `openclaw doctor --fix` after direct Git or package-manager upgrades.                                                                                               |
| `historicalMigrationNotices`                  | `Past session import` notices for skipped legacy entries.                                                                                                                                                                                      |
| `packageReleases`                             | Active and retained [release directories](/cli/update/how-updates-run#release-directories-on-openclaw-owned-prefixes). Text status lists the selected directory as `Release directory` when the launcher row already shows the active release. |
| `lastGatewayInstallationReplacement`          | The last shutdown that recorded an installation replacement. Historical, not a health verdict.                                                                                                                                                 |
| `update.git.preferredTarget`                  | Clean stable or beta checkouts: `channel`, `tag`, and exact `sha` the updater would select. Absent means unknown.                                                                                                                              |
| `update.git.artifacts`                        | `ready: true` with `version` and `buildId` when the built runtime verifies; `ready: false` when it fails (run `openclaw update`). Absent means unknown.                                                                                        |
| `update.immutable`                            | Immutable installation facts. See [Immutable release installations](#immutable-release-installations).                                                                                                                                         |
| `registry.reason`                             | Extended-stable failures: `selector_missing`, `selector_query_failed`, `exact_package_mismatch`, or `unsupported_git_channel`. Text status can show `ahead of extended-stable`.                                                                |

Status also reports Gateway service policy drift for units at the managed
user-unit path, a changed package publication journal (`dev:ino` values, fix
with `openclaw update repair`), and a host-managed installation for protected
immutable layouts. A live holder of `managed-update-handoffs.sqlite.lock` does
not block status; an updater that times out on it reports `file_lock_timeout`
with the holder PID and phase.

The Gateway `update.status` RPC adds `schedule` (absent when the channel cannot
be resolved), `schedule.install.immutable`, and `schedule.install.git.status: "unavailable"`
with reason `"git-unavailable"` when local Git discovery timed out twice.
Adopted immutable installs refresh without `refreshCheckout: true`.

## Run history and reports

Every admitted update has a durable `runId`, including updates from chat, the
Control UI, the CLI, and automatic campaigns. The same ID follows the detached
updater and the restarted Gateway.

In the update dialog or **Settings → Updates** history, choose **Investigate**
for a failure or **Repair** beside a supported warning. Each opens a new chat
with a draft for that run. Review it before sending. Neither action retries
the update or changes your installation.

| Phase        | Status        |
| ------------ | ------------- |
| `requested`  | `running`     |
| `staging`    | `succeeded`   |
| `validating` | `failed`      |
| `activating` | `rolled-back` |
| `restarting` | `skipped`     |
| `verifying`  |               |
| `finished`   |               |

Older records can also contain a `repairing` phase. The run records `downtimeMs`
from the service stop (or the `waiting-for-active-work` fence) until a Gateway is
verified, `finishedAtMs`, and `confirmedAtMs` (`null` when readiness was not
confirmed). An update restart waits at most one minute for active work, then
interrupts it; [restart recovery](/gateway/restart-recovery) resumes it.

The run settles when the new core is ready, so the CLI and completion notice can
finish before plugin maintenance does. Plugin maintenance records its result on
the same run without a second notice; `openclaw update status` shows any failed
plugin step and its recovery command. Plugin failures never fail the core update
or trigger rollback.

`openclaw update --json` returns the run record. Without an observed status it
returns `{ "status": "unknown", "runId": "..." }`; an ID alone does not confirm
completion. Run JSON includes `run.admission` (`owner: "candidate"` or
`"installed"`, plus optional `protocol`, `candidateVersion`, `checks`,
`fallbackReason`) and `run.origin.candidateAdmission`.

When the CLI saves a Markdown report, it prints a **Read report** command:
`cat -- <quoted-path>` in a POSIX shell, or `Get-Content -LiteralPath <quoted-path>`
in PowerShell.

Failed steps include `failureFacts` (check, reason code, optional config key or
plugin ID, and one line of at most 200 characters). A candidate check killed by
a signal keeps `termination`, `signal`, and a redacted `stderrTail` (up to 80
lines). npm failures keep the first five `npm ERR!` / `npm error` lines; longer
lines end in `…[truncated]`. Owed steps appear as `finalize:owed:<id>` rows.
Abandoned and superseded rows get `reconcile:abandoned` or `reconcile:superseded`
steps. Recorded step IDs include `candidate-admission`, `candidate-recovery`,
`candidate-state-snapshot`, `candidate-doctor`, `candidate-gateway-startup`,
`candidate-state-cleanup`, `activated-gateway-startup`, `post-stop-checks`,
`post-install-verify`, `package-swap`, `updater-runtime-retention`,
`managed-service-executor-check`, `managed-service-install`,
`managed-service-restart`, and `update-driver-handoff`. A
`warning:plugin-cohort:replaced-installation` entry names both directories when
an interrupted plugin commit finished after another build was installed.

Gateway clients with `operator.admin` can read history:

```bash
openclaw gateway call update.runs.list --params '{"limit":10}'
openclaw gateway call update.runs.get --params '{"runId":"<run-id>"}'
```

`update.runs.list` returns `{ runs }`; `limit` defaults to 20, max 100.
`update.runs.get` returns `{ run }`, or `run: null` for an unknown ID. Pass
`"debugReport": true` for `debugReport`: a redacted Markdown report of at most
8 KB with home and state paths replaced by `~` and `$OPENCLAW_STATE_DIR`. While a
run is active, the Gateway broadcasts `update.run.changed` with `runId`, `phase`,
`status`, and `updatedAtMs`. Chat reports are limited to 1,500 characters. In the
Control UI, open **Settings → Updates**; unverified identity shows
**Not verified** and a mismatch **Failed**.

## Reason codes

| Code                                                                                                                          | Meaning and next step                                                                                                                                        |
| ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `already-current`                                                                                                             | Nothing to change. Finishes `skipped`.                                                                                                                       |
| `update-running`                                                                                                              | Another update is active.                                                                                                                                    |
| `update-ledger-busy`                                                                                                          | History writer busy past the step timeout. Exits 0 without a run; retry.                                                                                     |
| `update-recovery-pending`                                                                                                     | Recovery still owns a run. Follow the retained diagnostic's recovery command.                                                                                |
| `update-activation-timeout`                                                                                                   | The `--timeout` budget expired. Inspect `openclaw update status` and `openclaw doctor`, wait for owned processes to stop, then run `openclaw update repair`. |
| `update-failed`                                                                                                               | Unclassified failure.                                                                                                                                        |
| `interrupted`                                                                                                                 | Interrupted before activation. Not a successful update or rollback.                                                                                          |
| `abandoned`, `superseded`, `legacy-driver-expired`                                                                            | A stale run was reconciled as `failed`.                                                                                                                      |
| `update-schema-bump-unfenced`                                                                                                 | The 2026.9.2 updater crossed a schema bump. Use the [manual update commands](/install/updating#updating-from-2026.9.2-across-a-schema-bump).                 |
| `fetch-failed`, `git-root-unresolved`, `unsupported_git_channel`                                                              | Git fetch, checkout discovery, or an unsupported channel failed.                                                                                             |
| `git-release-fallback-unavailable`, `git-release-selection-changed`                                                           | See [Git checkouts that run from releases](/cli/update/how-updates-run#git-checkouts-that-run-from-releases).                                                |
| `preflight-insufficient-space`, `snapshot-capacity-insufficient`, `snapshot-location-unavailable`, `snapshot-space-preflight` | Not enough space for builds or snapshots, or no usable location. Free space or set `TMPDIR`.                                                                 |
| `baseline-scan-failed`                                                                                                        | The package baseline scan failed.                                                                                                                            |
| `runtime-verification-failed`, `candidate-runtime-unavailable`                                                                | The candidate's recovery runtime could not load, or is missing (advisory).                                                                                   |
| `candidate-checks-timeout`                                                                                                    | A candidate check produced no result in time.                                                                                                                |
| `update-admission-unsupported-target`, `update-admission-fallback`                                                            | Candidate admission was unavailable or invalid (for example `malformed-json`); installed checks decided. Informational.                                      |
| `managed-service-handoff-failed`                                                                                              | A managed child produced no usable result. A refusal before parking leaves the Gateway serving.                                                              |
| `restart-unavailable`                                                                                                         | `OPENCLAW_NO_RESPAWN` blocks Gateway-run updates.                                                                                                            |
| `gateway-readiness-unverified`, `still-starting`                                                                              | Readiness was not confirmed in time. The Gateway keeps running; check `openclaw gateway status --deep`.                                                      |
| `state-migrated-no-rollback`, `rollback-state-unverified`                                                                     | Automatic rollback is unsafe. See [Recovery limits](/cli/update/how-updates-run#recovery-limits).                                                            |
| `plugin-target-unavailable`                                                                                                   | A plugin target could not be resolved. Run `openclaw plugins update <id>`.                                                                                   |
| `agent-database-lease-active`                                                                                                 | Another process kept an agent database open. Let it finish, then run `openclaw update repair`.                                                               |
| `host-owned-plugin-link`                                                                                                      | See [Runtime retention failures](#runtime-retention-failures).                                                                                               |
| `package-publication-recovery`, `interrupted-update-recovery`, `interrupted-update-finalization`, `package-backup-retention`  | Warnings for work settled after a killed update. See [Replacing the package directory](/cli/update/how-updates-run#replacing-the-package-directory).         |
| `managed-service`                                                                                                             | Warning: service inspection unavailable. Restart the Gateway manually.                                                                                       |
| `service-definition-changed`                                                                                                  | Managed-service refusal: the service definition changed. Shared reports keep the code and recovery guidance without private paths or process IDs.            |
| `package-recovery-permissions-unsafe`, `managed-handoff-lease-identity-changed`                                               | Package swap: recovery artifact permissions or link count are unsafe, or a recorded lease database path, file, or parent directory changed.                  |
| `state-schema-verification`                                                                                                   | Warning: a store was unreadable before any new-version process opened state. Not data at risk.                                                               |

Every attempt also records a closed-set `cause`, printed as `Cause:` in reports
and shown as `lastRun.origin.cause` in `openclaw update status --json`: `none`,
`node-unsupported`, `git-unsupported`, `disk-full`, `permission-denied`,
`network`, `config-invalid`, `install-failed`, `state-migration-failed`,
`plugin-failed`, `service-failed`, `interrupted`, `refused`, or `unknown`.

npm install failures record a code. For `EACCES` or `EPERM`, check `npm prefix -g`
and run as the installing account. For `ENOSPC`, free space on the prefix and
npm cache volumes. For `E404` or `ETARGET`, check the registry and version or tag.

## Interactive failure reports

After a final interactive failure, **Diagnose update failure** and
**Report update failure** are separate menu choices, with **Exit** selected by
default. Reporting shows the sanitized issue body and defaults to **No**. It
uses the GitHub CLI's `github.com` account and returns an existing matching
issue instead of creating a duplicate. If the CLI or authentication is missing,
choose **Report in browser**. An uncertain upload stays pending; use
**Check report status**. `--yes`, `--json`, non-interactive runs, and managed
handoffs never prompt or submit. Unattended failures save triage diagnostics and
print `openclaw triage --run --update-result <path>`.

## Candidate-owned admission

For package updates, `openclaw update` stages the selected package once and lets
that candidate decide whether the live installation can be updated. Registry
targets and [local update tarballs](#build-a-local-update-tarball) use the same
flow. A refusal removes the stage and leaves the installation and Gateway
unchanged.

| Owner                                | Checks                                                                                                                                                    |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Candidate-owned (via `update admit`) | Config validation with the candidate schema, database schema preflight, plugin availability. The Node engine comparison (`ok` or `warn`) cannot refuse.   |
| Installed-owned                      | Run admission and history, managed-service preflight, Node runtime selection, directory permissions, lifecycle policy, staging, swap, and post-core work. |

The candidate inspects the live installation read-only. Legacy plugin config
such as Discord's `dm.policy` and `dm.allowFrom` is admitted with a warning when
Doctor can produce a valid config. Without `--timeout`, the admission allowance
grows with SQLite state size; the default budget is 120 seconds.

Release metadata in the candidate's `package.json`:

| Field                                 | Meaning                                                                             |
| ------------------------------------- | ----------------------------------------------------------------------------------- |
| `openclaw.updateAdmissionProtocol: 1` | Supports `update admit`.                                                            |
| `openclaw.updatePreflightProtocol: 1` | Supports `update preflight`.                                                        |
| `openclaw.databaseEngines`            | Supported engines, for example `["sqlite", "postgres"]`. Absent means `["sqlite"]`. |
| `openclaw.postgresFamilies`           | Supported PostgreSQL families.                                                      |

`openclaw update admit` is hidden. The supervisor passes `--context <absolute-path>`.
It prints one JSON document with `protocol`, `verdict` (`admit` or `refuse`),
`reasons`, `warnings`, and `facts` (including `nodeEngines`). Exit `0` admits,
`3` refuses, and `2` is an internal error.

`openclaw update preflight --json` lets an external supervisor check a candidate
before stopping its Gateway. It accepts `--source-root <absolute-package-root>`
and `--timeout <seconds>`. It prints a receipt with `protocol: 1`,
`mode: "preflight"`, `candidateVersion`, `status`, `phase`, and
`coverage: "candidate-runtime"`. Exit `0` is `ready`, `3` is `blocked`, and `2`
is `unverified`. Earlier candidates reported `coverage: "isolated-core-startup"`.
The supervisor must still verify readiness and own rollback.

## Database capture and recovery

Prepared-release updates protect schema upgrades at candidate startup.
PostgreSQL migrations run on a private server-side copy; on failure the launcher
selects the unchanged original namespaces. A protection failure, including
missing `CREATE` privileges, exits with code 78. Budget server space for both
copies. See [PostgreSQL update recovery](/gateway/postgresql#updates-and-schema-migrations).

Candidate SQLite migrations run `quick_check` and integrity checks on copies.
Updates never integrity-scan a live database; run `openclaw doctor` for that.
See [migration integrity checks](https://github.com/openclaw/openclaw/blob/main/contributing/install/updating/implementation-background.md#migration-integrity-checks).

Legacy in-place updates keep exact SQLite captures and capture PostgreSQL stores
as SQLite export images. With `database.postgres.recoveryCaptures: "server"`,
non-state PostgreSQL stores keep their rows in a `restore_<uuid>` schema; see
[server recovery captures](/gateway/postgresql#server-recovery-captures).
Updates never change a store's engine.

After a successful update, eligible superseded recovery copies are retired
automatically. Create a [verified backup](/cli/update/repair-and-recovery#before-updating-create-a-verified-backup)
first if you want a downgrade path. Retry or inspect with
[`openclaw update cleanup`](/cli/update/repair-and-recovery#update-cleanup).

## Runtime retention failures

Rollback runs code from the updater's retained runtime. When the updater cannot
retain it, for example because of a `host-owned-plugin-link`, a changed source
file, or a failed retention worker, the update stops before staging and leaves
the installation and state unchanged. Retry; a changed file or busy disk usually
succeeds the next time. On `EXDEV` hard-link failures, the updater temp directory
and the installation are on different filesystems (often an explicit `TMPDIR`);
the warning and `linkFallback` count report it.

**Fix now:** `host-owned-plugin-link` means a dependency symlink reaches
OpenClaw-owned files. Keep the source files and recovery backups. Ask the plugin
maintainer to use `openclaw/plugin-sdk/*` imports or a packaged dependency. If
the link is unexpected, run `openclaw triage` with the same profile and account.
For a historical `.openclaw.package-backup-*` link, move only an inactive backup
link out of the global module directory, keeping its target.

## Gateway recovery verification failures

**Fix now:** a stopped service or failed readiness check means the update did
not verify a serving Gateway. Run `openclaw gateway status --deep` with the same
profile and account. Channel warnings alone do not make restarting unsafe; check
them with `openclaw channels status --probe` or `openclaw health --json`.

Keep recovery backups and read the restart log the updater printed. If it says
restarting is unsafe, keep the Gateway stopped and run `openclaw triage`. Do not
restore code alone after state migration.

## Immutable release installations

An explicitly adopted Linux installation can prepare and activate sealed
releases. Its root holds `releases/<full-commit-sha>` and a `current` symlink.
A matching layout alone does not grant update ownership.

Preparation resolves official `main` once, or takes `--sha <40-hex-commit>`,
builds off-path, and seals the result. The build runs as a separate build
account when one is adopted, otherwise as a non-root operator account with a
warning; the sealed `dist/build-info.json` records `immutableBuild` with
`builtBy: "operator"`, `isolation: "none"`, `account`, `uid`, and `gid`.
Candidate dependency scripts never run as root. Build-account provisioning has
no CLI command or `openclaw.json` setting yet. Preparation rejects `--tag` and
does not switch channels.

Activation needs explicit consent recorded with
`adopt-immutable --enable-activation`; no `openclaw.json` option enables it, and
`--no-restart` keeps an invocation preparation-only. It drains through the
Gateway, stops the service, switches `current`, starts the new generation, and
verifies its process, build, health, readiness, and plugins within a ten-minute
default budget. A real failure restores the previous generation when state is
compatible. Incompatible schema migrations refuse before drain. Native
activation needs cgroup v2.

Enable activation from the serving release after the previous updater has
stopped:

```bash
sudo /usr/bin/node /opt/example/current/dist/index.js update adopt-immutable \
  --root /opt/example \
  --service example.service \
  --account openclaw \
  --state-dir /var/lib/example \
  --config /etc/example/openclaw.json \
  --runtime /usr/bin/node \
  --previous-updater-stopped \
  --enable-activation
```

Adoption also accepts `--profile`. Omit `--enable-activation` to adopt for
preparation only; rerun with it later. Adoption never edits or restarts the
service. Prepare, activate, and recover a candidate as root, outside the
service cgroup:

```bash
sudo /usr/bin/node /opt/example/current/dist/index.js update --sha <candidate-sha> --no-restart
sudo /usr/bin/node /opt/example/current/dist/index.js update --sha <candidate-sha> --drain-timeout 30
sudo /usr/bin/node /opt/example/current/dist/index.js update recover --root /opt/example
```

The first native activation needs a bridge release that supports committed
suspension handoff, activated by the existing owner.

`update recover --root <installation-root>` reconciles a retained activation.
It accepts `--timeout <seconds>`, `--json`, and `--drain-timeout`; healthy
recovery never restarts the Gateway. Pending and rolled-back results print a
`Recovery:` command, also in JSON as `recoveryCommand`. It uses a sealed helper
(`recovery.mjs` in the control directory's `recovery-<sha>` path); keep that
directory while recovery is pending.

JSON outcomes are `prepared` and, for activation, `succeeded`, `rolled-back`,
`pending`, or `error`. The last three exit nonzero. `openclaw update status`
reports, under `update.immutable`:

| Field               | Meaning                                                                                                                                                           |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `activationEnabled` | Present only when activation is enabled.                                                                                                                          |
| `prepared`          | A sealed candidate, not an accepted activation.                                                                                                                   |
| `activation`        | Retained recovery: `operationId`, `phase`, `previousSha`, `candidateSha`, optional `failure` (unknown text becomes `details-withheld`), and `recoveryCommand`.    |
| `lastActivation`    | `operationId`, `outcome`, `selectedSha`, `verifiedAtMs`, and optional `gateway` (`version`, `buildId`, `pid`, `bootId`). Text shows **accepted** or **restored**. |
| `immutableCoverage` | Migration coverage of each store against the prepared target (`coverage` in dry-run). An unprepared SHA is **unknown**.                                           |

See the [immutable update design](https://github.com/openclaw/openclaw/blob/main/contributing/reference/team-immutable-update-design.md#three-proposed-prs).

## Build a local update tarball

To test a source checkout with an installed copy of OpenClaw, run from the
checkout root:

```sh
pnpm install --frozen-lockfile
node scripts/package-openclaw-for-docker.mjs --allow-unreleased-changelog \
  --output-dir "$HOME/openclaw-local-update" --output-name openclaw.tgz
```

The helper bundles the workspace dependency `@openclaw/ai`. Don't use plain
`npm pack`: a `workspace:*` dependency won't resolve outside the workspace.

```sh
cd "$HOME/openclaw-local-update"
openclaw update --tag ./openclaw.tgz
```

## Automation and SSH

For an authorized update on another host, use the owning account and a
non-interactive SSH command:

```bash
ssh -T user@gateway-host 'openclaw update --yes' </dev/null
```

Check that `openclaw` resolves to the intended installation in that SSH
environment. Add `--profile <name>` before `update` for a named profile. Without
`--yes`, piped updates still run, but a confirmation such as a downgrade fails
promptly. An agent updating its own Gateway should use the `gateway` tool's
`update.run` action, `/update`, or
`openclaw gateway call update.run --params '{}'` for a managed handoff. Linux
transient user handoffs require `systemd-run`. Interactive updates show phases and elapsed time; piped
output reports elapsed time every 30 seconds.

## Older installed updaters

The installed updater runs the update, so a new release cannot fix problems in
an older updater's first hop. Use these workarounds:

| Symptom                                                                                                                                                                | Fix                                                                                                                                                                   |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Refuses before staging with a database integrity error (2026.9.4).                                                                                                     | Install the release manually and run `openclaw doctor --fix`.                                                                                                         |
| Fails at `updater-runtime-retention`, or takes minutes on a busy disk (up to 2026.10.7 and 2026.10.10 betas).                                                          | Let it finish. For a retained `.openclaw.package-backup-*` link (2026.9.6), move that inactive link outside the global module directory.                              |
| `Package rollback verification entry limit exceeded` or `Package rollback verification byte limit exceeded`, or a candidate over 50,000 entries (2026.9.8 or earlier). | Use the [manual package update](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun), for example `npm i -g openclaw@latest`.                         |
| `Plugin entry changed after snapshot inventory`, `Cannot privately copy plugin dependency`, or `plugin-target-unavailable` before staging.                             | Use the [manual update method](/install/updating/update-methods), then run `openclaw update repair`.                                                                  |
| Snapshot does not fit the system temp filesystem (2026.9.3, 2026.9.4).                                                                                                 | `TMPDIR=/var/tmp openclaw update --yes`.                                                                                                                              |
| Checks exceed the 2026.9.4 five-minute rehearsal, even with `--timeout 900`.                                                                                           | Use the [installer path](/install/updating#alternative-re-run-the-installer).                                                                                         |
| `Git target inspection clone failed` on a shallow or partial checkout.                                                                                                 | Fetch the missing objects, then retry.                                                                                                                                |
| An unrelated Git remote fails the fetch.                                                                                                                               | Set `remote.<name>.skipFetchAll=true` for that command, or use the manual method.                                                                                     |
| `already-current` with `runtime-verification-failed` on a checkout.                                                                                                    | Stop the Gateway, rebuild the checkout, start it, then retry.                                                                                                         |
| Exits with `ERR_MODULE_NOT_FOUND` after a dev-build update.                                                                                                            | Check `openclaw update status` with the new CLI to see the real outcome.                                                                                              |
| `SERVICE_DEFINITION_SEALED` at `validating` for a systemd user unit or drop-in that another account owns or that sits on a read-only mount (2026.12.4 to 2026.12.15).  | Install the release manually, for example `npm i -g openclaw@latest`, and restart the Gateway. Later updates leave the default profile's sealed definition unchanged. |
| Service-less Linux update refused (2026.8.2).                                                                                                                          | Confirm no Gateway runs, then use `openclaw update --no-restart`.                                                                                                     |
| `device identity required` during drain.                                                                                                                               | Wait for the drain deadline; later updates are not affected.                                                                                                          |
| A stale running row (2026.9.2).                                                                                                                                        | Upgrade, then run `openclaw update repair`. See [Stale update history](/install/updating#stale-update-history).                                                       |
| 2026.9.5 foreground Gateway.                                                                                                                                           | Stop it, run `openclaw update`, then start it again.                                                                                                                  |

## `update wizard`

Interactive flow to pick a channel and confirm whether to restart the Gateway
(default: restart). Selecting `dev` without a Git checkout offers to create one.
Use `openclaw update status` to check availability first.

| Flag                    | Default | Description                                                  |
| ----------------------- | ------- | ------------------------------------------------------------ |
| `--timeout <seconds>`   | Unset   | Optional overall update budget in seconds.                   |
| `--accept-capabilities` | `false` | Accept reviewed plugin capability changes during the update. |

## `update plugins`

Plugin maintenance for the release this command runs from: channel sync, plugin
updates, and repair. `openclaw update` runs it from the new release after the
restarted Gateway is ready, reloading changed plugins without a restart when
possible. A schema-compatible downgrade runs it from the prepared release before
the restart. When already current, it runs from the serving release and restarts
the Gateway if plugins changed, unless `--no-restart` is set. A plugin problem is
a warning and never fails the update; run the recovery command from
`openclaw update status`, such as `openclaw plugins update` or
`openclaw plugins reload`. You do not normally run this command yourself.

| Flag                    | Default  | Description                                |
| ----------------------- | -------- | ------------------------------------------ |
| `--channel <channel>`   | Required | Update channel the plugins follow.         |
| `--timeout <seconds>`   | Required | Budget for plugin maintenance in seconds.  |
| `--accept-capabilities` | `false`  | Accept reviewed plugin capability changes. |
| `--json`                | `false`  | Print the result as JSON.                  |

## Detailed topics

- <a id="recover-a-failed-update"></a>[Recover a failed update](/cli/update/repair-and-recovery#recover-a-failed-update)
- <a id="update-repair"></a>[`update repair`](/cli/update/repair-and-recovery#update-repair)
- <a id="update-cleanup"></a>[`update cleanup`](/cli/update/repair-and-recovery#update-cleanup)
- <a id="what-it-does"></a>[What it does](/cli/update/how-updates-run#what-it-does)
- <a id="validation-and-activation"></a>[Validation and activation](/cli/update/how-updates-run#validation-and-activation)
- <a id="durable-serving-recovery"></a>[Recovery limits](/cli/update/how-updates-run#durable-serving-recovery)
- <a id="legacy-package-rollback"></a>[Package rollback](/cli/update/how-updates-run#legacy-package-rollback)
- <a id="restart-handoff"></a>[Restart handoff](/cli/update/how-updates-run#restart-handoff)
- <a id="control-plane-response-shape"></a>[Control-plane response shape](/cli/update/how-updates-run#control-plane-response-shape)
- <a id="git-checkout-flow"></a>[Git checkout flow](/cli/update/how-updates-run#git-checkout-flow)
- <a id="channel-selection"></a>[Channel selection](/cli/update/how-updates-run#channel-selection)
- <a id="update-steps"></a>[Update steps](/cli/update/how-updates-run#update-steps)
- <a id="plugin-sync-details"></a>[Plugin sync details](/cli/update/how-updates-run#plugin-sync-details)

## Related

- `openclaw doctor` (offers to run update first on Git checkouts)
- [How an update runs](/cli/update/how-updates-run)
- [Repair and recovery](/cli/update/repair-and-recovery)
- [Development channels](/install/development-channels)
- [Updating](/install/updating)
- [CLI reference](/cli)
