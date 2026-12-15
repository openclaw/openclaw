---
summary: "Protected release rollback, legacy recovery limits, verified pre-update backups, and triage after a failed update"
read_when:
  - Something broke after an update and you need to go back
  - You want to know when `openclaw update` can roll back automatically
  - You are creating a verified backup before a significant update
  - An update failed and you need triage or unattended repair
title: "Rollback and recovery"
---

Downgrades, automatic rollback, verified pre-update backups, and triage when an update leaves you stuck. Part of the [Updating](/install/updating) guide.

## Before you upgrade

- Create a [verified backup](#before-updating-create-a-verified-backup) and keep the same service account, profile, and state/configuration paths.
- Compare `openclaw --version` with `openclaw status` and `openclaw gateway status --deep`. The first reports the CLI version; status reports a Gateway service targeting a different installation. In `openclaw status --json`, compare `update.root` with `gatewayService.layout.packageRootReal`; `gatewayService.layout.entrypointReal` identifies the service binary, and `gatewayService.installationDrift` explains a mismatch.
- Check the actual Node executable and version with `node -p "process.execPath + ' ' + process.version"`. Compare them with the updater's detected runtime and required range, since the service can select a different Node than your shell. See [supported Node versions](/install/node).
- Run `openclaw update --dry-run` and inspect any named preflight check. Restore service-manager access as the owning account when requested. An unavailable manager produces a warning and skips automatic service restart; an ownership refusal requires resolving the reported mismatch before retrying.
- If installation paths differ, align entry points before considering a reinstall. On Windows, use `Get-Command openclaw -All` and `Get-Command node -All`; on macOS/Linux, use `type -a openclaw node`. Retry through the intended installation's absolute launcher and follow the updater's recovery command. Changing the shell's Node alone does not update the service definition.

Preflight diagnostics identify the update installation and binary, the detected
runtime, and the service installation when inspected. An unresolved service path
means it could not be verified, not that no Gateway is running. Older installed
updaters keep their original messages for the first upgrade hop.

## Protected release rollback

Prepared-release updates of Git, npm, pnpm, and Bun installs migrate private
state and agent copies before publishing them. PostgreSQL stores selected for
protection use a private server-side copy; the original application schema and
rows stay unchanged. Required SQLite inputs remain private too, including
mixed-engine installations.

Preparation uses the [copy-time policy](/install/updating) to select protection.
Larger PostgreSQL stores keep the existing in-place migration path, without
automatic data rollback. Update output and the saved report name that limitation.
Back up those stores before updating.

If a protected candidate fails, the launcher restores the previous release, local
migration originals, and PostgreSQL anchors. Those anchors select the original
namespaces; no PostgreSQL restore runs during rollback. Writes made only during
the failed trial are discarded. Recovery is confirmed by the previous Gateway's
readiness, not by restoring files alone. An unavailable PostgreSQL server can
still leave the Gateway unavailable.

For stores selected for protection, there is no portable-export or in-place
fallback after a failed copy. If the copy cannot be prepared, including after a
revoked `CREATE` grant, startup refuses through the existing exit 78 and names the
obstruction. Correct that cause before retrying. `--no-restart` delays copying
until the next actual start.

Each protected schema-changing PostgreSQL update changes the affected namespace
name and lengthens the restart. Allow server space for both copies, indexes, WAL,
temporary work, and retained generations. Paired namespace/anchor retention and
warning-only cleanup are described in the
[PostgreSQL operator guide](/gateway/postgresql#updates-and-schema-migrations).
These recovery generations are not a full-state or off-server backup.

This protection cannot repair an installation already stranded by an earlier
unprotected migration. Use a known-good build compatible with the current schema,
or restore a verified matched pre-migration backup with its matching release
while writers are stopped. Verify the installation selected by the managed
service; replacing a global package alone is not proof. Never lower version
markers or drop namespaces to force an older build to start.

## Downgrade

Verify the upgrade and your session history before retiring recovery originals
with `openclaw update cleanup`. Downgrading the package does not reverse config
or database migrations. Once state has migrated beyond the older release's
supported format, the supported recovery is to restore a verified pre-update
backup with its matching OpenClaw release.

If a manual or automatic rollback reuses the queue while WhatsApp replies are
still waiting, the older version may not recover the saved group context. If it
permanently fails a queued message, some saved group text can stay in the failed
queue entry until normal pruning removes it.

When an older Gateway service refuses newer-written config, run the newer
OpenClaw binary or reinstall the service from that newer installation. Service
startup ignores `OPENCLAW_ALLOW_OLDER_BINARY_DESTRUCTIVE_ACTIONS=1`, including
values set in systemd's environment or unit drop-ins. For an intentional
downgrade, restore the verified pre-update backup with its matching release as
described below. The override is for intentional CLI recovery actions; it does
not reverse migrations or bypass database compatibility checks.

<Warning>
Fresh shared-state databases created after tenant-container management was retired
omit `fleet_cells`. Older revisions that require this table can reject them even
when the numeric schema version matches. Existing databases retain the old table
and rows, but that alone does not establish downgrade compatibility. Do not
reconstruct the retired table or alter schema markers to bypass validation.
Continue with the current release, or restore a complete verified backup with its
matching older release using the recovery procedure below.
</Warning>

Prefer `openclaw update` for upgrades and recovery. It validates the target,
runs required Doctor migrations, and verifies the activated Gateway. A raw
`npm i -g` replacement does not retain the previous package or run this recovery
workflow; use `openclaw update` or [create a backup first](#before-updating-create-a-verified-backup).

Legacy in-place updaters retain the previous package during activation and keep
it when failed recovery cannot prove a working installation. On that path, a verified healthy update
retires its own migration recovery originals and original-state update capture;
other copies remain until a later update or explicit
[update cleanup](/cli/update#update-cleanup). These are
separate recovery mechanisms: cleanup does not manage package or Git runtime
backups, and retained migration originals are not a full pre-update backup.
Preserve every recovery location named in the update report until you have
verified the installation.

A verified update that cannot remove an obsolete package backup still succeeds
with a warning that names the backup it could not remove. This includes the npm
link to a dev checkout that a switch to a package moved aside, when the
filesystem refuses to remove that unchanged link; see
[replacing the package directory](/cli/update/how-updates-run#replacing-the-package-directory)
for how to remove that link safely. A backup link that was replaced or cannot be
read, and a backup directory that another writer replaced, still fail the
update. See [status and history](/cli/update/status-and-history) for the
warning.

If a launcher backup cannot be restored, the update error names the affected
launcher and the retained backup path.

Launcher backups compare the link type and target, plus ownership when it can
be preserved. Symlink permission bits do not block an update; macOS link modes
are copied when supported. Regular-file launchers still require matching modes
and contents. If backup verification fails, the report names the differing
fields and the retained failed copy for inspection before retrying.

Package rollback checks file hashes, inode identity, permissions, ownership, and
symlink targets. It ignores regular `node_modules/.package-lock.json` files,
which npm documents as a disposable cache, and link counts and change times
that can change without altering the retained bytes. Executable `.bin` entries
remain part of verification. During the original update process, a mismatch
records up to five differing relative paths and field names (including `sha256`
for changed contents) in the failure facts and report. Recovery after a process
restart retains the saved digest check but cannot reconstruct that entry list.

This behavior belongs to the installed updater. An older updater, including
2026.9.4, can refuse package or launcher verification before the target version runs
and cannot gain these diagnostics from the candidate.
Use the installation's [manual package-manager update procedure](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun)
if that first update is blocked.

For a target that can read the current state, preview and use the managed
rollback path:

```bash
openclaw update --tag <known-good-version> --dry-run
openclaw update --tag <known-good-version>
```

The updater checks compatibility and asks for downgrade confirmation. If the
saved channel is `extended-stable`, add `--channel stable` for an exact one-off
tag. Supported targets finalize the config writer stamp, restart the service,
and verify the running version. Older targets may lack that finalization or
migration-continuation contract; follow the printed recovery guidance if
activation is refused. Do not bypass a newer-schema or newer-config refusal.

When the update report identifies retained originals, use the corresponding
[Doctor recovery command](/cli/doctor#session-sqlite-migration) before cleanup.
Restoring legacy session artifacts does not reverse SQLite schemas or restore
sessions created only in SQLite. If the older release cannot read the current
state, restore the pre-update backup using [Restore a full archive](/install/backups#restore-a-full-archive).
Keep the Gateway and other writers stopped throughout activation of the restored
state, and preserve the current state separately first: restoration discards
changes made since the backup. Reinstall the matching package through the
installation's package manager; a backup archive does not contain the package.

A complete recovery point must cover these together:

- The matching OpenClaw package version or source revision and built runtime.
- `openclaw.json`, including `meta.lastTouchedVersion`.
- `state/openclaw.sqlite` and every `agents/<id>/agent/openclaw-agent.sqlite`,
  including databases at configured paths outside the default layout.
- The workspaces, credentials, and retained originals needed by that installation.

Restore that set from one backup generation. Do not combine a pre-update config
or shared database with a post-update per-agent database, or the reverse. Model
auth profiles and their state are authoritative in each
`openclaw-agent.sqlite`. Files named
`auth-profiles.json.sqlite-import.<id>.bak` or
`auth-state.json.sqlite-import.<id>.bak` are preserved migration inputs or
recovery artifacts, not the live credential store. Restoring those JSON files
without the matching per-agent database does not restore that generation's auth
state.

Use `openclaw backup create --verify` for a verified, WAL-aware archive. Never copy only the
main `.sqlite` file from a live WAL database: committed data can still be in
`-wal`. Restore the verified consolidated database offline; do not mix it with
`-wal` or `-shm` files from another database generation. See [Backup](/cli/backup)
for archive coverage and omissions.

Versions with the [startup preflight repair](https://github.com/openclaw/openclaw/pull/141451)
leave configuration, databases, and migration inputs unchanged when preflight
refuses startup. A successful start can migrate state forward. An older binary may then refuse
both the database schema and the config's `meta.lastTouchedVersion`; changing
either version marker does not undo the migration. Repair the installed version
with `openclaw doctor --fix --non-interactive`, or use the backup recovery above.

During recovery, prevent an enabled [auto-updater](/install/updating/automatic-updates#auto-updater) from immediately
reapplying the newer release by setting `OPENCLAW_NO_AUTO_UPDATE=1` in the Gateway
environment.

After recovery, verify the running installation before cleanup:

```bash
openclaw --version
openclaw health
openclaw gateway status --deep --json
openclaw doctor --lint --json
openclaw update cleanup --dry-run
```

<a id="automatic-checkpoint-recovery" />

### Full-state recovery requires a backup

Legacy in-place package updates keep pre-migration SQLite snapshots alongside
the package backup until verified successful activation removes restorable snapshots with that backup.
Snapshots whose source write generations could not be sealed remain available
for manual recovery even after successful activation. Rollback, failed or
unverified completion, and refused restoration also retain snapshots.
If cleanup cannot finish, the update reports a maintenance warning with the
retained path. A retained snapshot directory is removed by
[update cleanup](/cli/update/repair-and-recovery#what-automatic-cleanup-deletes),
automatically after a later update is verified successful, when update history
records that directory for an update that finished before the verified one
started. Snapshot directories that no listed update recorded are not removed.
Doctor reports older npm snapshot directories with their size and removal command.
Confirm no update is in progress and inspect the corresponding update report and
recovery state before manual cleanup.
If the Gateway was confirmed stopped during capture, a failed candidate
that was never allowed to start can restore those databases before package
rollback only when database write fingerprints remain unchanged through Doctor
and restoration. Maintenance ownership cannot identify independent SQLite writers,
so any change during Doctor, including Doctor's own writes or a newly created
database, makes these snapshots available for manual recovery only. A change between
capture and Doctor admission, during Doctor, or after Doctor finishes preserves the current
databases and reports `state-migrated-no-rollback` with the snapshot location and
Doctor recovery guidance. Without Doctor write evidence, rollback requires the
last verified database generations to remain unchanged.
Snapshot capture first settles local SQLite writers under maintenance ownership,
so later writer shutdown is not mistaken for intervening writes. Under that
ownership, capture copies each database file family privately instead of opening
the source, so WAL files left by an exited writer are not mistaken for a change
during capture. The installed
updater owns this ordering; staging a newer candidate cannot change an
already-running older updater.
While those fingerprints are tracked, the new version's Doctor also reads databases
through private copies for its schema checks. A Doctor that fails before writing
therefore leaves the snapshots restorable, and the package rolls back.
A short-lived OpenClaw command holding state when Doctor starts maintenance does
not cause that rollback: Doctor first waits for it to finish, while keeping time for
its own work inside the update step (see
[how updates run](/cli/update/how-updates-run#when-restart-is-skipped-or-fails)).
On Windows, an eligible capture first runs the same native SQLite exclusion check
used by rollback. This settles any retained WAL before recording write fingerprints,
so later check cleanup is not mistaken for another writer. If another connection
prevents exclusion, snapshots remain available for manual recovery.
Snapshots taken while a Gateway may still be writing are available for
manual recovery only until verified successful activation, even if it exits later.
Migrated files are kept as
`<database>.migrated-<runId>` for inspection, and the report names the snapshots
and displaced files. A `<database>.migrated-<runId>.receipt.json` beside them records
which files the rollback moved; the next verified successful update deletes them (see
[what automatic cleanup deletes](/cli/update/repair-and-recovery#what-automatic-cleanup-deletes)). See [Recovery limits](/cli/update/how-updates-run#recovery-limits)
for disk requirements and the lifecycle checks.

Database restoration preserves current update history, including failure details
recorded after capture. The retained original snapshots remain unchanged.

This requires the repaired updater to drive the update; already-running older
drivers cannot gain database rollback from the candidate. A candidate that
may have served keeps the existing refusal to avoid discarding newer writes.
Replacing its package alone cannot reverse migration. Use a verified pre-update
backup with its matching release for an intentional downgrade. The updater
does not create or replay a full-state checkpoint.

An existing pending checkpoint-recovery record blocks further mutable updates.
The updater reports that it is unsupported and leaves its records, backups, and
state unchanged. Do not remove or alter retained artifacts to force a clean
status, and do not use `update finalize` to bypass the refusal. Preserve the
reported locations for a compatible recovery implementation or an independent
verified backup. An interrupted or refused restore is not a successful rollback.

### Automatic schema-neutral rollback

This section describes legacy in-place updaters, not the protected release trial
above. Their capture/restore and generation checks remain separate. See the
[WhatsApp queue caveat](#downgrade) when this rollback reuses the existing queue.

If a newly activated package fails verification, `openclaw update` compares the
shared and affected per-agent SQLite `user_version` values with their
pre-activation values and checks that the config file still matches the content
reported by the new version’s activation Doctor writer.
Databases first created during activation or verification are
schema-neutral when their version matches the new version's supported version for
that database kind. A changed schema version or missing pre-existing database,
or a new database at a foreign version, still blocks rollback. Before restoring
code, the updater also checks that the previous package supports any new database;
unknown or incompatible support refuses rollback with `rollback-state-unverified`.
When both checks pass and the retained previous package was verified before the
update, it stops the new version and restores the previous generation: package,
command shim, service definition, and exact pre-activation config bytes, including
the previous writer stamp. Config replacements use owner-only permissions (`0600`);
unchanged config needs no write. Owned, writable
service metadata is refreshed; protected service definitions are preserved.
The CLI verifies the restarted previous Gateway's service health, version/build
identity, plugins, channels, and `/readyz` again. Update verification does not use
model inference: the managed service must be running and own its port, and the
Gateway hello handshake must match the expected artifact.

The new version’s Doctor migrations in the main config file and its `$include` files do not block rollback, including on
a fresh install’s first update. The updater retains the config immediately before
Doctor and verifies that Doctor consumed those captured bytes before making changes.
It also checks each current file against the output hash reported by Doctor’s writer.
Rollback restores the original bytes only while both hashes match. Restoration
holds the normal config writer locks and rechecks the files after acquiring them. Operator edits
made after activation block restoration, including edits before Doctor reads the
config and between Doctor’s last write and the updater’s capture. Changed include paths
also block restoration. Older updater handoffs that retain only the root file still
require includes to remain unchanged. The existing intentional-recovery
allowance applies only to service commands, so the older-binary guard does not
block recovery; it is never saved in config or the service environment.

Missing or malformed includes do not prevent Doctor from running. When the updater
cannot capture the complete include graph, it warns that automatic config rollback
is unavailable and leaves any Doctor repairs in place if the update later fails.

Successful recovery leaves the previous Gateway running and finishes the run as
`rolled-back`, with `after.version` set to the previous version and downtime
measured from service stop through verified recovery. The headline is
`↩️ OpenClaw update rolled back to <previous>: <reason>`, retaining the original
verification failure. The command still exits nonzero; recovery does not turn a
rejected version into a successful update.

Recovery reports distinguish restored package files from a healthy Gateway.
Once the updater verifies that the target Gateway is serving, a late
restart-health report remains a warning and does not trigger rollback or turn the
update into a failure. An old CLI wrapper that cannot be removed after a switch
from a Git checkout to a package install is also a warning, whether or not the
Gateway restarted: the package install is kept, and the wrapper keeps starting
the old checkout wherever it comes first on `PATH` until you remove it. The
warning names the path it could not remove or inspect. A wrapper that a system package owns still fails the
update and rolls the package install back. Authority refusals, data-at-risk
failures, and unclassified errors still block successful completion. This does
not rewrite an earlier failed attempt when a later status check finds the
Gateway healthy.

A verified rollback names the version serving after recovery, including when
an additional repair was needed. If the restored service fails its health check,
the result records `recovery.service: "failed"`; the report says health failed
and includes the recorded recovery reason. Health is reported as unverified only
when verification could not run or complete, such as a readiness timeout. Both
outcomes direct you to `openclaw gateway status --deep` to check the serving version
and readiness. Rollback uses the same startup allowance as the update's activation check.
Restart notifications retain the recovery fields understood by the restored runtime.
Detailed recovery reasons remain in the update result, status diagnostics, and failure report.

Use `openclaw update status` for the recorded reason and `openclaw triage` to
diagnose a failed check. Recovery guidance reports whether the Gateway is running
or stopped from the latest service observation. When the Gateway answers with the
update's target version, that observation supersedes a saved runtime-verification
restart warning; the original failed run and any migration rollback restrictions
remain recorded. An unsafe Doctor process settlement keeps its recovery guidance
until the recovery owner verifies settlement; a responding Gateway alone cannot
clear that refusal. A restored Gateway must pass its own verification checks
before the run can finish as `rolled-back`.

In the Control UI, open **Settings → Updates** and choose **Diagnose update** to
ask OpenClaw to investigate the recorded failure. Loading the dashboard,
reconnecting, or receiving an update failure does not start diagnosis. Each
diagnostic request requires a button press; it does not retry the update.

Automatic CLI triage never follows a verified rollback; it runs only when the update
ends failed. In an interactive terminal, you can choose **Diagnose update failure**,
**Report update failure**, or **Exit**, which is selected by default. Reporting
shows the sanitized preview and requires separate confirmation before issue
creation. Skipping or cancelling does not start diagnosis or submit a report.
JSON, `--yes`, non-interactive, and managed-service handoff invocations do not
show this menu after rollback.

If the config file changed after the activation Doctor pass or the databases
remain incompatible after eligible pre-start restoration, rollback is refused with
`state-migrated-no-rollback`. For config edits, the next action names the file
whose changes blocked restoration. The updater preserves the failed outcome and migrated state. Optional
[post-failure triage](/install/updating#unattended-repair-on-your-own-inference)
can run after update ownership and service compensation settle, including after
failed rollback. Use the printed diagnostics and installation-specific repair
command before considering an older version. Triage does not rewrite that
failed update as successful.

On macOS and Linux, if Doctor times out after migration, the updater stops its tracked process groups
and waits for each group to disappear before attempting recovery. Once settlement
is proven, it can start the installed candidate on the preserved migrated state
and verify Gateway health. The report retains the Doctor failure, records a
maintenance warning, and recommends `openclaw update repair`; recovery does not
claim that unfinished Doctor repairs completed. If any writer remains or cannot
be accounted for, the report names the known PIDs and keeps the Gateway stopped
because concurrent writes put data at risk. Later update attempts retain this
block even if the original updater has exited. Preserve the recovery snapshots
and follow the reported process-inspection guidance before retrying repair.
The installed updater owns this process supervision: a first update driven by
2026.9.5 remains limited by that older parent's settlement checks.

Delegated update and Doctor workers also watch their recorded parent processes.
If an updater exits while a worker is stalled, the worker requests shutdown and
allows ten seconds for settlement before exiting. State remains protected until
the worker has stopped; the next CLI or Gateway start can then reclaim its dead
maintenance owner. A surviving maintenance owner is identified by role and PID
in the refusal, with `openclaw update status --json` for update progress. Package
recovery still verifies the installed candidate before settling its activation
receipt, and retains the printed repair command when recovery is unsafe.

Before starting a preserved candidate, the updater checks shared and existing
agent database schemas against the candidate's contract. If migrations remain
pending after the failed Doctor has stopped, it runs the candidate Doctor again
under Doctor's maintenance and backup safeguards, then checks completion before
restarting the Gateway. A refused or incomplete repair stays in the update report
with the reason and the commands `openclaw doctor --fix` followed by
`openclaw gateway start`. Newer database schemas are never downgraded by this repair.
The original update failure remains recorded even when recovery restores service.
Its durable restart notice is delivered when the Gateway starts again.

Automatic rollback restores code and captured config, and restores pre-migration
database snapshots only when the Gateway was confirmed stopped during capture
and the candidate was never allowed to start, with matching write fingerprints
through Doctor and rollback.
The temporary snapshots used to check migrations are removed after
validation and do not replace your backup.
If the schema comparison cannot be completed, automatic rollback is refused
(`rollback-state-unverified`). The updater captures authored config and include files without opening migrated
state; the newly installed version owns state verification and final reporting after migration,
preserving the same run ID and recorded activation steps.

For pnpm and Bun, changes to sibling global packages after staging refuse automatic rollback (`rollback-project-changed`) without restoring the shared project; keep a reachable version installed, otherwise keep the Gateway stopped and follow the report’s repair command.
A refusal before the live swap restarts the unchanged Gateway and preserves the sibling changes.

### Before updating: create a verified backup

`openclaw update` preserves an automatic pre-update config copy, not a full-state
recovery point. Before a significant update, create an independent verified backup
explicitly:

```bash
mkdir -p ~/Backups/openclaw
openclaw backup create --output ~/Backups/openclaw --verify
```

The archive manifest records the OpenClaw version and the source paths included
in the backup. The archive can contain credentials, auth profiles, and channel
state, so store it with owner-only permissions and the same protection as the
live state directory. See [Backup](/cli/backup) for included and intentionally
omitted files.

For a byte-for-byte recovery point that includes volatile artifacts omitted by
the portable archive, stop the Gateway and use a filesystem, volume, or VM
snapshot provided by your platform. This matters for older file-backed installs:
the portable archive omits matching JSONL transcripts and logs even when they
are no longer being written.

When migrating large legacy histories, leave room for the original files, a
temporary SQLite spool, and the destination database/WAL simultaneously. SQLite
can be larger than the original JSONL; streaming import does not imply a fixed
RAM requirement or migration time. Check free space on both the system temporary
volume and the state volume. See [Session SQLite migration](/cli/doctor#session-sqlite-migration)
for staging and memory details.

## If you are stuck

Run `openclaw triage` in a terminal on the Gateway host, using the printed
installation-specific command or keeping the same profile and state/config
overrides. It opens the first directly launchable coding agent in this order:
Claude Code, Codex, OpenCode, then Pi. The agent receives local diagnostics and
any recorded failed-update outcome so it can repair the installation and verify
Gateway health, using its normal authentication, sandbox, and approval settings.
Use `openclaw triage --agent codex` to select a particular agent.

Failed interactive updates offer triage after updater cleanup and
pass the captured failure to the agent before fresh diagnostics can delay the
handoff. Before launch, OpenClaw shows the agent, saved prompt path when available,
and use of your own account/tokens. Only an affirmative Yes proceeds. Enter, `n`,
cancellation, or 30 seconds without an answer skips the launch, prints a manual
recovery command, and preserves diagnostics and the failed update's exit status.
Explicit `openclaw triage` does not ask for this confirmation.
JSON, `--yes`, and update invocations without a TTY never start a repair agent.
They save diagnostics and print `openclaw triage --run --update-result <path>`
for explicit opt-in repair. Managed handoffs and foreground `gateway run` startup
failures also collect diagnostics only. For diagnostic collection
alone, use `openclaw triage --non-interactive`; add `--update-result <path>` to
include a saved update-failure artifact. See [Triage](/cli/triage) for command
formatting and installation targeting.

Triage keeps the failed update's report intact. An update started during repair
creates its own history entry. After package replacement, restart commands run
from the updated installation. A restart accepted by the service owner can still
fail readiness checks; inspect `openclaw gateway status --deep` before retrying.

Keep a stopped, unverified Gateway stopped and preserve migrated state during
repair. A reachable version retained after a schema migration can continue
serving while you diagnose it.
The failed update retains its nonzero exit code even if the agent repairs it.

- If `openclaw` cannot start after an update was interrupted on an `install-cli.sh` prefix or the durable service copy, and `lib/node_modules/openclaw` is missing, rename the leftover `lib/node_modules/.openclaw.release-link-*` link onto `lib/node_modules/openclaw`. It names the unchanged previous release. See [release directories](/cli/update/how-updates-run#release-directories-on-openclaw-owned-prefixes).
- For `openclaw update --channel dev` on source checkouts, the updater auto-bootstraps `pnpm` when needed. If you see a pnpm/corepack bootstrap error, install `pnpm` manually (or re-enable `corepack`) and rerun the update.
- Check: [Troubleshooting](/gateway/troubleshooting)
- For official OpenClaw support, visit [community.openclaw.ai](https://community.openclaw.ai/).

### Recover an older Linux user service

If an older updater rejects a matching `OPENCLAW_SYSTEMD_UNIT`, reinstall the service as its owner.
**This briefly stops the Gateway.** Save the printed path. The backup covers only the service file.

Use this for one enabled user service with `gateway --port` in its startup command, the usual
[configuration directory](/cli/gateway/service#manage-the-gateway-service) and no custom settings or drop-ins.
Replace `work` with your profile. If a system service also manages it, ask the administrator which to keep.

```bash
(
  set -eu
  unset OPENCLAW_SYSTEMD_UNIT
  profile=work
  case "$profile" in default|gateway|gateway-*|node|node-*) exit 1 ;; esac
  unit="openclaw-$profile.service"
  current="openclaw-gateway-$profile.service"
  installed=$(systemctl --system list-unit-files --type=service --no-legend --full)
  loaded=$(systemctl --system list-units --all --type=service --no-legend --full --plain)
  while read -r name _; do
    case "$name" in
      "$unit"|"$current"|"${unit%.service}@"*|"${current%.service}@"*)
        echo "System service $name found. Leave the user service in place."
        exit 1 ;;
    esac
  done <<< "$installed"$'\n'"$loaded"
  test "$(systemctl --user is-enabled "$unit")" = enabled
  dropins=$(systemctl --user show -p DropInPaths --value "$unit")
  test -z "$dropins"
  file=$(systemctl --user show --property=FragmentPath --value "$unit")
  test "$file" = "${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/$unit"
  [[ -f "$file" && ! -L "$file" ]]
  [[ ! -e "${file%/*}/$current" && ! -L "${file%/*}/$current" ]]
  grep -Fxq 'Environment=OPENCLAW_SERVICE_KIND=gateway' "$file"
  grep -Fxq "Environment=OPENCLAW_PROFILE=$profile" "$file"
  grep -Fxq "Environment=OPENCLAW_SYSTEMD_UNIT=$unit" "$file"
  test "$(systemctl --user show --property=LoadState --value "$current")" = not-found
  test "$(systemctl --user show --property=ActiveState --value "$current")" = inactive
  start=$(systemctl --user show --property=ExecStart --value "$unit")
  [[ $start =~ " gateway --port "([1-9][0-9]{0,4})([[:space:]]|$) ]]
  port=${BASH_REMATCH[1]}
  (( port <= 65535 ))
  backup=$(mktemp -d "$HOME/openclaw-unit-backup.XXXXXXXX")
  printf 'Moving %s to %s\n' "$file" "$backup"
  systemctl --user disable --now "$unit"
  mv -- "$file" "$backup/"
  systemctl --user daemon-reload
  openclaw --profile "$profile" gateway install --port "$port"
  OPENCLAW_GATEWAY_PORT="$port" openclaw --profile "$profile" update
  openclaw --profile "$profile" gateway status --require-rpc
)
```

If no path appears, check the profile, service file and startup port. If the service stopped
but the unchanged original is still in place, confirm the backup is empty and no replacement
exists. Run `systemctl --user enable --now openclaw-work.service` with your service name
and check `openclaw --profile work gateway status --require-rpc`.

#### Restore the service after a failed reinstall

Use the printed backup path and the same profile **only before the update starts**.
Even a disabled replacement takes priority. Move it only if this attempt created it
and it’s unchanged. If a system service took over or you’re unsure, leave both files alone.

```bash
(
  set -eu
  unset OPENCLAW_SYSTEMD_UNIT
  profile=work
  backup="$HOME/openclaw-unit-backup.XXXXXXXX"
  dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
  unit="openclaw-$profile.service"
  current="openclaw-gateway-$profile.service"
  [[ -f "$backup/$unit" && ! -L "$backup/$unit" ]]
  [[ ! -e "$dir/$unit" && ! -L "$dir/$unit" ]]
  test ! -L "$dir/$current"
  systemctl --user daemon-reload
  if test -e "$dir/$current"; then
    test -f "$dir/$current"
    test "$dir/$current" -nt "$backup"
    test "$(systemctl --user show --property=FragmentPath --value "$current")" = "$dir/$current"
    grep -Fxq 'Environment=OPENCLAW_SERVICE_KIND=gateway' "$dir/$current"
    grep -Fxq "Environment=OPENCLAW_PROFILE=$profile" "$dir/$current"
    grep -Fxq "Environment=OPENCLAW_SYSTEMD_UNIT=$current" "$dir/$current"
    systemctl --user disable --now "$current"
    mv -n -- "$dir/$current" "$backup/"
    systemctl --user daemon-reload
  fi
  test "$(systemctl --user show --property=LoadState --value "$current")" = not-found
  test "$(systemctl --user show --property=ActiveState --value "$current")" = inactive
  cp -p -- "$backup/$unit" "$dir/$unit"
  systemctl --user daemon-reload
  systemctl --user enable --now "$unit"
)
```

Once the Gateway starts, run `openclaw --profile work gateway status --require-rpc`
with your profile and `OPENCLAW_SYSTEMD_UNIT` unset.

### Unattended repair on your own inference

Updates, validation, verification, and rollback do not require inference or model
authentication. An unavailable model route cannot block those operations.
Validation failures discard the staged candidate while the old Gateway keeps
serving. After activation, the updater first completes its existing
compatibility-checked rollback and service-compensation flow.

Eligible failed updates can then start one owned triage repair after their update
ownership has been released. Triage targets the installation that remains,
preserves migrated state, and keeps the original failed update's outcome and
nonzero exit code. Successful repair does not retrospectively publish a successful
update or verified rollback. Reports from older updaters can still contain a
`repairing` phase and its attempt summaries.

Published 2026.9.4 updaters may invoke the candidate's repair-worker entry before
the update settles. New candidates retain its response protocol but report
inference repair unavailable without loading a model or changing operator state.
The published driver still owns that first update's control flow and budgets.

For an explicit repair using configured inference, run `openclaw triage --run`
in a terminal on the Gateway host. Triage runs Doctor health checks, attempts
up to one embedded repair turn with time and tool-call limits, and runs Doctor
again. It uses the normal runtime credential resolver, including inherited
profiles and OAuth refresh; unavailable inference produces an external handoff
rather than a login prompt. The repair keeps the existing installation scope and
tool-policy restrictions.

A saved activation or recovery failure additionally requires recorded updater
completion and current installation and Gateway verification. An attributed
Doctor/config blocker can be resolved by fresh Doctor checks and the recorded
installed identity, while its historical failed run remains unchanged. Native
service activation and recovery retain their existing authority checks. See
[Triage](/cli/triage#installation-target-and-embedded-handoff) for installation
targeting, repair limits, and validation results.
