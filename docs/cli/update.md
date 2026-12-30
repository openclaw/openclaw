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

The old version keeps serving while the new one is prepared and checked. If the new
version cannot start, OpenClaw goes back to the old one automatically when it is safe.
See [How an update runs](/cli/update/how-updates-run) for the steps and
[Repair and recovery](/cli/update/repair-and-recovery) for failed updates.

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

`openclaw --update` is the same as `openclaw update`.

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
| `openclaw update finalize`, `update finish`, `update migrate` | Used by the updater and external supervisors. You do not normally run them.                                                  |
| `openclaw update admit`, `update preflight`                   | Checks for external supervisors. See [Candidate-owned admission](#candidate-owned-admission).                                |

## Options

| Flag                                             | Default         | Description                                                                                                                                                                         |
| ------------------------------------------------ | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--channel <stable\|extended-stable\|beta\|dev>` | saved channel   | Set and save the channel (after any downgrade confirmation). Extended-stable is package-only.                                                                                       |
| `--tag <dist-tag\|version\|spec>`                | channel default | Pin a Git release or override the package target for this update only. The saved `update.channel` still governs later updates. Package installs reject `main`; use `--channel dev`. |
| `--sha <40-hex-commit>`                          | unset           | Git and immutable installs: select an exact full commit. Short IDs and revision expressions are rejected.                                                                           |
| `--dry-run`                                      | `false`         | Preview the channel, target, and restart without changing anything.                                                                                                                 |
| `--no-restart`                                   | `false`         | Prepare the release without restarting the Gateway. The next start activates it with rollback protection.                                                                           |
| `--yes`                                          | `false`         | Skip confirmation prompts, such as downgrades and the shell-completion setup prompt. Does not grant exec approval or accept plugin capability changes.                              |
| `--json`                                         | `false`         | Print the run record as JSON. Progress goes to stderr.                                                                                                                              |
| `--timeout <seconds>`                            | unset           | Overall time limit. Without it, preparation has 45 minutes and each step 30 minutes (45 for automatic updates). Expiry reports `update-activation-timeout`.                         |
| `--drain-timeout <seconds>`                      | 300             | Immutable installs only: how long to wait for active work before interrupting it.                                                                                                   |
| `--admission <auto\|installed>`                  | `auto`          | `installed` forces the checks of the installed version. See [Candidate-owned admission](#candidate-owned-admission).                                                                |
| `--reapply-local-overrides`                      | `false`         | Replay trusted local packaged code edits. See [Local packaged overrides](/cli/update/how-updates-run#local-packaged-overrides).                                                     |
| `--accept-capabilities`                          | `false`         | Accept each plugin's reviewed capability changes during post-update sync. Does not disable capability checks.                                                                       |
| `--full-integrity-check`                         | `false`         | Refused by normal updates. `update repair` accepts it. Otherwise use `openclaw doctor --fix --full-integrity-check`.                                                                |

There is no `--verbose` flag. For Gateway verbosity, see [Gateway logging](/gateway/logging).

**Older versions.** An older or unknown target needs confirmation or `--yes`. `--dry-run --json` shows `currentVersion`,
`targetVersion`, and `downgradeRisk` (`null` means unknown). Chat, the `gateway` agent tool, and the
Control UI refuse older npm releases; `openclaw update status` shows the command.

**On a Git checkout,** `--tag v2026.12.7` selects that release tag; the `v` is optional.
`--sha <commit>` selects an exact commit and cannot be combined with
`--channel stable` or `--channel beta`.

<Note>
In Nix mode (`OPENCLAW_NIX_MODE=1`), update the Nix source or flake input instead; see the [Quick Start](https://github.com/openclaw/nix-openclaw#quick-start). Only `openclaw update status` and `openclaw update --dry-run` work.
</Note>

<Warning>
Older versions can break configuration and cannot always read newer databases. Read [Downgrade](/cli/update/repair-and-recovery#downgrade) first. If sessions were already migrated to SQLite, also see [Doctor: Downgrading after session SQLite migration](/cli/doctor#downgrading-after-session-sqlite-migration).
</Warning>

## Update methods

| Installation                                 | What `openclaw update` does                                                                                                                                                                                                         |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Git checkout                                 | Builds the release beside your checkout. Your files and `HEAD` do not change. See [Git checkout flow](/cli/update/how-updates-run#git-checkout-flow).                                                                               |
| npm, pnpm, or Bun global install             | Downloads the package, checks it, and swaps it in. See [Package-manager installs](/cli/update/how-updates-run#package-manager-installs).                                                                                            |
| System package (pacman, FreeBSD pkg, others) | Skipped. Update with `sudo pacman -Syu`, your AUR helper, or the owning pkg or Ports deployment. Then restart the Gateway. See [System-package installs](/install/updating/update-methods#system-package-and-image-based-installs). |
| Docker or container image                    | Skipped. Pull or build the new image and recreate the container with the same state and config mounts.                                                                                                                              |
| Standalone or extracted tarball, Yarn global | Skipped. Reinstall with the original method; Yarn installs update with Yarn.                                                                                                                                                        |
| Nix                                          | Refused. Update the flake input.                                                                                                                                                                                                    |
| Immutable release layout                     | Needs explicit adoption first. See [Immutable release installations](#immutable-release-installations).                                                                                                                             |

A skipped install exits successfully and prints what to do.

If an older updater cannot find your npm prefix, run
`NPM_CONFIG_PREFIX="$(npm prefix -g)" openclaw update`. To update without the updater,
use the [manual procedure](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun).

## Platform notes

**Windows.** A Gateway task for your own account updates from a normal terminal. A task
for another account (including SYSTEM), or one that needs the highest privileges, needs
**Run as administrator**; otherwise you get `windows-task-elevation-required`. If the
package folder is locked, close processes using it and retry.

**Gateway stop.** `gateway-stop-unverified` means OpenClaw cannot check the service that
runs the Gateway. Stop it yourself, then retry.

**Temp directories.** If OpenClaw warns that a temp directory is unsafe, run
`chmod +t` on a shared one or `chmod go-w` on a private one.

**Node.** Node 24.16.0+ on 24.x and 26.1.0+ are accepted. Below 24.24.0/26.15.1, update
warns and continues; run `openclaw security audit`.

**Linux systemd.** If the Gateway refuses to start because of its databases, stop the
service and run `openclaw doctor --fix`.

## Configuration and admission errors

| Code                                        | Meaning and fix                                                                                                                                                                       |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `invalid-config`                            | The config is not valid. Fix a syntax error or a broken `$include` in the named file. For unknown keys, copy the refusal's profile-aware recovery command, then correct what remains. |
| `config-read-failed`                        | Config file unreadable, with a filesystem error code when known.                                                                                                                      |
| `gateway-ownership-unverified`              | A Gateway is using the state. Stop it and retry.                                                                                                                                      |
| `gateway-maintenance-busy`                  | Maintenance is running. Wait, or stop it.                                                                                                                                             |
| `database-schema-preflight`                 | The databases do not fit the target version. See `lastRun.origin.nextAction` in `openclaw update status --json`.                                                                      |
| `database-engine-preflight`                 | You use PostgreSQL and the target does not support it. Stay on the current version, or move back to SQLite first.                                                                     |
| `plugins.load.paths: plugin path not found` | Older updaters only. Restore the custom plugin directory or remove its path.                                                                                                          |

Settings from older versions are accepted when Doctor can migrate them.

## `update status`

Shows the channel, the installed version, whether an update is available, and the
active or last update.

```bash
openclaw update status
openclaw update status --json
openclaw update status --timeout 10
```

| Flag                  | Default | Description                                                                                                      |
| --------------------- | ------- | ---------------------------------------------------------------------------------------------------------------- |
| `--json`              | `false` | Print machine-readable status JSON.                                                                              |
| `--timeout <seconds>` | Unset   | Limit for each update check. The whole command takes up to 30 seconds, or 10 seconds more than a value above 20. |

**Settings changed** lists settings that Doctor migrated. If the history database is
too large to read from the CLI, use `openclaw gateway call update.status`.

### Status JSON fields

| Field                                         | Meaning                                                                                                                                                                         |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `availability`                                | Registry or Git update availability.                                                                                                                                            |
| `activeRun`, `lastRun`                        | The active and the most recent run.                                                                                                                                             |
| `abandonedRun`                                | An update that stopped without finishing. Run `openclaw update repair`.                                                                                                         |
| `staleRun`                                    | An update that looks unfinished, with `guidance`. If no update is running, run `openclaw update repair`.                                                                        |
| `runStatusPending: "offline-maintenance"`     | Database maintenance is running. Retry later.                                                                                                                                   |
| `runStatusError`                              | History could not be read. Run fields are omitted.                                                                                                                              |
| `inspectionErrors`                            | Sections that stalled or failed, with `section` and `message`.                                                                                                                  |
| `serviceDefinition.warnings`                  | Service warnings, including [systemd shutdown limits](/platforms/linux#gateway-service-systemd).                                                                                |
| `owedSteps`                                   | [Owed steps](/cli/update/how-updates-run#owed-steps) with `id`, `runId`, and `reason`. Absent when nothing is owed.                                                             |
| `migrationWarnings`, `migrationWarningsError` | Unfinished plugin data or settings upgrades and their repair commands.                                                                                                          |
| `historicalMigrationNotices`                  | `Past session import` notices for skipped legacy entries.                                                                                                                       |
| `packageReleases`                             | Active and retained [release directories](/cli/update/how-updates-run#release-directories-on-openclaw-owned-prefixes).                                                          |
| `lastGatewayInstallationReplacement`          | The last recorded replacement of the installation. Not a health check.                                                                                                          |
| `update.git.preferredTarget`                  | The `channel`, `tag`, and `sha` the updater would select.                                                                                                                       |
| `update.git.artifacts`                        | `ready: true` when the build is usable. With `ready: false`, run `openclaw update`.                                                                                             |
| `update.immutable`                            | Immutable installation facts. See [Immutable release installations](#immutable-release-installations).                                                                          |
| `registry.reason`                             | Extended-stable failures: `selector_missing`, `selector_query_failed`, `exact_package_mismatch`, or `unsupported_git_channel`. Text status can show `ahead of extended-stable`. |

A missing field means unknown or nothing to report. The Gateway `update.status` RPC also
returns `schedule`, which is absent when the channel cannot be resolved.

## Run history and reports

Every update has a `runId`, whether it was started from chat, the Control UI, the CLI, or
automatically. In the Control UI, open **Settings → Updates**.

| Phase, in order | Status        |
| --------------- | ------------- |
| `requested`     | `running`     |
| `staging`       | `succeeded`   |
| `validating`    | `failed`      |
| `activating`    | `rolled-back` |
| `restarting`    | `skipped`     |
| `verifying`     |               |
| `finished`      |               |

The two columns are independent. An update waits up to one minute for active work, then
interrupts it; [restart recovery](/gateway/restart-recovery) resumes it.

An update can finish before its plugin maintenance does. Plugin failures do not fail the
update; check `openclaw update status` afterwards.

`openclaw update --json` prints the run record. `{ "status": "unknown", "runId": "..." }`
means the result is not known yet. Useful fields:

| Field                           | Meaning                                                                    |
| ------------------------------- | -------------------------------------------------------------------------- |
| `downtimeMs`                    | How long the Gateway was down.                                             |
| `finishedAtMs`, `confirmedAtMs` | End time, and when the Gateway was confirmed ready (`null` if it was not). |
| `failureFacts`                  | For a failed step: the check, reason code, and a short message.            |
| `origin.cause`                  | Broad cause of a failure. See [Reason codes](#reason-codes).               |
| `admission.owner`               | `candidate` or `installed`: which version decided that the update can run. |

Gateway clients with `operator.admin` can read history:

```bash
openclaw gateway call update.runs.list --params '{"limit":10}'
openclaw gateway call update.runs.get --params '{"runId":"<run-id>"}'
```

`update.runs.list` returns `{ runs }`; `limit` defaults to 20, max 100.
`update.runs.get` returns `{ run }`, or `run: null` for an unknown ID. With
`"debugReport": true` it adds a redacted Markdown report. During a run, the Gateway
broadcasts `update.run.changed` with `runId`, `phase`, `status`, and `updatedAtMs`.

## Reason codes

| Code                                                                                                                          | Meaning and next step                                                                                                                                          |
| ----------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `already-current`                                                                                                             | Nothing to change. Finishes `skipped`.                                                                                                                         |
| `update-running`                                                                                                              | Another update is active.                                                                                                                                      |
| `update-ledger-busy`                                                                                                          | Update history is busy. No update ran; the command exits 0. Retry.                                                                                             |
| `update-recovery-pending`                                                                                                     | An earlier update is not finished. Run the printed recovery command.                                                                                           |
| `update-activation-timeout`                                                                                                   | The `--timeout` budget expired. Inspect `openclaw update status` and `openclaw doctor`, wait for owned processes to stop, then run `openclaw update repair`.   |
| `update-failed`                                                                                                               | Unclassified failure.                                                                                                                                          |
| `interrupted`                                                                                                                 | Interrupted before activation. Not a successful update or rollback.                                                                                            |
| `abandoned`, `superseded`, `legacy-driver-expired`                                                                            | An old unfinished run was closed as `failed`.                                                                                                                  |
| `update-schema-bump-unfenced`                                                                                                 | The 2026.9.2 updater crossed a schema bump. Use the [manual update commands](/install/updating#updating-from-2026.9.2-across-a-schema-bump).                   |
| `fetch-failed`, `git-root-unresolved`, `unsupported_git_channel`                                                              | Git fetch, checkout discovery, or an unsupported channel failed.                                                                                               |
| `git-release-fallback-unavailable`, `git-release-selection-changed`                                                           | See [Git checkouts that run from releases](/cli/update/how-updates-run#git-checkouts-that-run-from-releases).                                                  |
| `preflight-insufficient-space`, `snapshot-capacity-insufficient`, `snapshot-location-unavailable`, `snapshot-space-preflight` | Not enough space for builds or snapshots, or no usable location. Free space or set `TMPDIR`.                                                                   |
| `baseline-scan-failed`                                                                                                        | The installed package could not be read.                                                                                                                       |
| `runtime-verification-failed`, `candidate-runtime-unavailable`                                                                | The new version's recovery code could not load, or is missing.                                                                                                 |
| `candidate-checks-timeout`                                                                                                    | A check took too long. Retry with a longer `--timeout`.                                                                                                        |
| `update-admission-unsupported-target`, `update-admission-fallback`                                                            | Informational: the installed version ran the checks instead of the new one.                                                                                    |
| `managed-service-handoff-failed`                                                                                              | The background updater gave no result. Check `openclaw gateway status --deep`, then update from a terminal.                                                    |
| `restart-unavailable`                                                                                                         | `OPENCLAW_NO_RESPAWN` blocks updates started by the Gateway. Update from a terminal.                                                                           |
| `gateway-readiness-unverified`, `still-starting`                                                                              | Readiness was not confirmed in time. The Gateway keeps running; check `openclaw gateway status --deep`.                                                        |
| `state-migrated-no-rollback`, `rollback-state-unverified`                                                                     | Automatic rollback is unsafe. See [Recovery limits](/cli/update/how-updates-run#recovery-limits).                                                              |
| `plugin-target-unavailable`                                                                                                   | A plugin target could not be resolved. Stop the Gateway, run `openclaw plugins update <id>`, then start the Gateway again.                                     |
| `agent-database-lease-active`                                                                                                 | Another process kept an agent database open. Let it finish, then run `openclaw update repair`.                                                                 |
| `host-owned-plugin-link`                                                                                                      | See [Runtime retention failures](#runtime-retention-failures).                                                                                                 |
| `package-publication-recovery`, `interrupted-update-recovery`, `interrupted-update-finalization`, `package-backup-retention`  | Warnings: OpenClaw finished an earlier interrupted update. See [Replacing the package directory](/cli/update/how-updates-run#replacing-the-package-directory). |
| `managed-service`                                                                                                             | Warning: service inspection unavailable. Restart the Gateway manually.                                                                                         |
| `service-definition-changed`                                                                                                  | The service definition changed during the update. Check it, then retry.                                                                                        |
| `package-recovery-permissions-unsafe`, `managed-handoff-lease-identity-changed`                                               | Recovery files have unsafe permissions or were replaced. See [Package recovery](/cli/update/repair-and-recovery#package-publication-recovery).                 |
| `state-schema-verification`                                                                                                   | Warning: a database could not be read yet. Your data is not at risk.                                                                                           |

`lastRun.origin.cause` is one of `none`, `node-unsupported`, `git-unsupported`,
`disk-full`, `permission-denied`, `network`, `config-invalid`, `install-failed`,
`state-migration-failed`, `plugin-failed`, `service-failed`, `interrupted`, `refused`,
or `unknown`.

For npm failures: with `EACCES` or `EPERM`, check `npm prefix -g`
and run as the installing account. With `ENOSPC`, free space on the prefix and
npm cache volumes. With `E404` or `ETARGET`, check the registry and version or tag.

## Interactive failure reports

After a failed update in a terminal, you can choose **Diagnose update failure**,
**Report update failure**, or **Exit** (default). Reporting shows the sanitized issue and
asks before it posts with your GitHub CLI account. Without the GitHub CLI, choose
**Report in browser**. If an upload is uncertain, use **Check report status** instead of
posting again.

Unattended updates never prompt or post. They save diagnostics and print
`openclaw triage --run --update-result <path>`. See [Triage](/cli/triage).

## Candidate-owned admission

For package updates, the new version itself checks your config, databases, and plugins
before anything changes. If it refuses, the installation and Gateway stay as they were.

The rest of this section is for people who run their own update supervisor. A package
declares what it supports in `package.json`:

| Field                                 | Meaning                                                                             |
| ------------------------------------- | ----------------------------------------------------------------------------------- |
| `openclaw.updateAdmissionProtocol: 1` | Supports `update admit`.                                                            |
| `openclaw.updatePreflightProtocol: 1` | Supports `update preflight`.                                                        |
| `openclaw.databaseEngines`            | Supported engines, for example `["sqlite", "postgres"]`. Absent means `["sqlite"]`. |
| `openclaw.postgresFamilies`           | Supported PostgreSQL families.                                                      |

`openclaw update admit --context <absolute-path>` prints JSON with `protocol`, `verdict`
(`admit` or `refuse`), `reasons`, `warnings`, and `facts`. Exit `0` admits, `3` refuses,
and `2` is an internal error.

`openclaw update preflight --json` checks a new version before you stop your Gateway. It
accepts `--source-root <absolute-package-root>` and `--timeout <seconds>`, and prints
`protocol`, `mode`, `candidateVersion`, `status`, `phase`, and `coverage`. Exit `0` is
`ready`, `3` is `blocked`, and `2` is `unverified`. Your supervisor must still check that
the new Gateway is ready, and roll back if it is not.

## Database capture and recovery

Where possible, migrations run on copies, so a failed start leaves the original databases
unchanged. This is not a backup: create a
[verified backup](/cli/update/repair-and-recovery#before-updating-create-a-verified-backup)
before a significant update. Recovery copies can stay after an update; see
[`update cleanup`](/cli/update/repair-and-recovery#update-cleanup).

With PostgreSQL, the server needs space for both copies and the role needs `CREATE`.
Stores too large to copy in time are migrated in place with a warning and have **no
automatic data rollback**. See
[PostgreSQL update recovery](/gateway/postgresql#updates-and-schema-migrations) and
[server recovery captures](/gateway/postgresql#server-recovery-captures).

## Runtime retention failures

The updater keeps a copy of its own code for rollback. If it cannot, the update stops
before it changes anything. Usually a retry works.

`host-owned-plugin-link` means a plugin dependency links to OpenClaw's own files. Ask the
plugin's maintainer to use `openclaw/plugin-sdk/*` imports or a packaged dependency. If
the link is unexpected, run `openclaw triage`. If it is an old
`.openclaw.package-backup-*` link, move only that link out of the global module directory.

## Gateway recovery verification failures

If the update did not confirm a running Gateway, run `openclaw gateway status --deep`.
If the restart log says that restarting is unsafe, keep the Gateway stopped and run
`openclaw triage`. Do not put back old code alone after databases were migrated.

## Immutable release installations

For Linux servers with a root that holds `releases/<full-commit-sha>` and a `current`
symlink. You must adopt the layout before OpenClaw updates it. Activation needs cgroup v2.

OpenClaw builds the latest official `main`, or the commit from `--sha`, in a new
directory. Activation then stops the service, switches `current`, starts the new release,
and checks it, within ten minutes by default. If that fails, the previous release returns
when the databases still fit it. `--tag` and channel switching are not supported.

Stop your previous updater, then adopt the installation and allow activation:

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

Omit `--enable-activation` to only prepare releases. `--profile` is also accepted.
Adoption does not change or restart the service.

Then prepare, activate, or recover as root, from outside the service:

```bash
sudo /usr/bin/node /opt/example/current/dist/index.js update --sha <candidate-sha> --no-restart
sudo /usr/bin/node /opt/example/current/dist/index.js update --sha <candidate-sha> --drain-timeout 30
sudo /usr/bin/node /opt/example/current/dist/index.js update recover --root /opt/example
```

The result is `prepared`, `succeeded`, `rolled-back`, `pending`, or `error`. The last
three exit non-zero. `rolled-back` and `pending` also print a `Recovery:` command
(`recoveryCommand` in JSON). Keep the
`recovery-<sha>` directory until recovery is finished. `update recover` accepts
`--timeout <seconds>`, `--drain-timeout`, and `--json`.

`openclaw update status --json` reports these fields under `update.immutable`:

| Field               | Meaning                                                                                      |
| ------------------- | -------------------------------------------------------------------------------------------- |
| `activationEnabled` | Present when activation is allowed.                                                          |
| `prepared`          | A release that is built but not active.                                                      |
| `activation`        | An unfinished activation, with `phase`, `failure`, and `recoveryCommand`.                    |
| `lastActivation`    | The last result, with `outcome`, `selectedSha`, and `gateway`.                               |
| `immutableCoverage` | Whether each database can be migrated to the prepared release. Unprepared means **unknown**. |

## Build a local update tarball

To test a source checkout with an installed copy of OpenClaw, run from the
checkout root:

```sh
pnpm install --frozen-lockfile
node scripts/package-openclaw-for-docker.mjs --allow-unreleased-changelog \
  --output-dir "$HOME/openclaw-local-update" --output-name openclaw.tgz
```

Plain `npm pack` does not work here, because its workspace dependencies cannot be
installed elsewhere. Then install the package:

```sh
cd "$HOME/openclaw-local-update"
openclaw update --tag ./openclaw.tgz
```

## Automation and SSH

To update another host, log in as the account that owns the installation:

```bash
ssh -T user@gateway-host 'openclaw update --yes' </dev/null
```

Add `--profile <name>` before `update` for a named profile. Without `--yes`, an update that
needs confirmation fails.

An agent that updates its own Gateway should use the `gateway` tool's `update.run` action,
`/update`, or `openclaw gateway call update.run --params '{}'`. On Linux this needs
`systemd-run`.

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

Choose a channel and whether to restart the Gateway (default: restart). Choosing `dev`
without a Git checkout offers to create one.

| Flag                    | Default | Description                                                  |
| ----------------------- | ------- | ------------------------------------------------------------ |
| `--timeout <seconds>`   | Unset   | Optional overall update budget in seconds.                   |
| `--accept-capabilities` | `false` | Accept reviewed plugin capability changes during the update. |

## `update plugins`

The updater runs this for you: it updates and repairs plugins for the installed release. A
plugin problem is only a warning. Run the command that `openclaw update status` shows,
such as `openclaw plugins update` or `openclaw plugins reload`.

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
