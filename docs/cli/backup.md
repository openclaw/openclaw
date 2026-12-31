---
doc-schema-version: 1
summary: "CLI reference for `openclaw backup` (local and offsite archives, SQLite snapshots, Git history, and schedules)"
read_when:
  - You want a first-class backup archive for local OpenClaw state
  - You need a compact, verified snapshot of one OpenClaw SQLite database
  - You want scheduled, versioned database backups in an operator-owned Git repository
  - You want encrypted offsite archives, retention, or external backup status
  - You want to preview which paths would be included before reset or uninstall
  - You want to restore from a `.tar.gz` archive previously created by `openclaw backup`
title: "Backup"
---

# `openclaw backup`

Back up OpenClaw state, config, credentials, sessions, and workspaces. Archives cover everything. SQLite snapshots and Git history cover databases only.

This page lists the commands. To choose a method and plan recovery, see [Backups](/install/backups).

```bash
openclaw backup create --verify
openclaw backup create --dry-run --json
openclaw backup create --to offsite --keep-daily 7 --keep-weekly 4 --keep-monthly 12
openclaw backup list --from offsite
openclaw backup verify ./2026-03-09T08-00-00.000+08-00-openclaw-backup.tar.gz
openclaw backup restore --from offsite latest --target ./restored-openclaw
openclaw backup sqlite create --agent main --repository ~/Backups/openclaw-sqlite
openclaw backup sqlite list --repository ~/Backups/openclaw-sqlite
openclaw backup git create --repository ~/Backups/openclaw-git --all --push
openclaw backup enable --to offsite --every 24h --keep-daily 7
openclaw backup disable
openclaw backup record --status ok --target host-restic --bytes 1048576
```

`create`, `list`, `verify`, `restore`, `record`, `cleanup-postgres` and the `sqlite` commands accept `--json`.

## Review historical PostgreSQL copies

With [server recovery captures](/gateway/postgresql#doctor-capture-retention), older Doctor copies don’t say whether an update created them. The automatic limits leave them alone. Review them separately:

```bash
openclaw backup cleanup-postgres --dry-run
openclaw backup cleanup-postgres --dry-run --json
```

Preview lists IDs, stores, ages, sizes and protection reasons. It reports stores outside the state directory but excludes their copies. Verification can take time. Estimated reclaimable bytes include tables and indexes, not guaranteed free space.

Before removing a copy, verify an independent backup and stop the Gateway and other writers. Use the same profile and state directory. Keep server captures enabled. Replace the ID below with one from the preview:

```bash
openclaw backup cleanup-postgres --remove <capture-id> --yes
```

Repeat `--remove` for each reviewed ID. Neither `--yes` alone nor an ID alone deletes anything. Removal permanently loses those rollback points. Only older verified legacy copies with a newer verified copy of the same store qualify. Live stores, known update copies, pending retirements and unverifiable copies stay protected. Resolve unfinished updates and recovery first.

Preview again after cleanup. If a batch stops, keep the report. Retry only `not-removed` and `not-attempted` IDs explicitly. For `pending` or `unconfirmed` results, follow [Doctor capture recovery](/gateway/postgresql#doctor-capture-retention). Never drop schemas by name.

## Create an archive

| Option                                            | Meaning                                                                             |
| ------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `--output <path>`                                 | Archive path or destination directory. With `--to`, also keep a local copy.         |
| `--to <location>`                                 | Upload the verified archive to an [offsite location](#offsite-archives).            |
| `--namespace <name>`                              | Offsite namespace. Default: the hostname.                                           |
| `--claim-namespace`                               | Take over an offsite namespace that belongs to another installation.                |
| `--keep-daily`, `--keep-weekly`, `--keep-monthly` | Offsite [retention](#offsite-retention) counts.                                     |
| `--dry-run`                                       | Print the plan without writing the archive.                                         |
| `--verify`                                        | Verify the archive after writing it. Always on with `--to`.                         |
| `--json`                                          | Output JSON. Progress goes to stderr.                                               |
| `--no-include-workspace`                          | Leave out workspace files. State, config, credentials, and agent databases stay.    |
| `--only-config`                                   | Archive only the main config file, **not** its `$include` files. Not a full backup. |
| `--local-companion`                               | [Local restart checkpoint](#local-companion-checkpoints) without PostgreSQL rows.   |
| `--exclude-worktree-templates`                    | Leave out worktree templates that OpenClaw can rebuild.                             |
| `--exclude-migration-backups`                     | Leave out Doctor's [pre-migration originals](#pre-migration-originals).             |

- By default the archive is a timestamped `.tar.gz` in the current directory, or in your home directory if the current directory is being backed up.
- Existing files are never overwritten. You cannot write the archive inside a directory it backs up.
- Each database is consistent on its own, but the archive is not one snapshot across all databases and config.
- If a file changes during the backup, the command can fail. Retry when the workspace is idle.

### Verify an archive

`openclaw backup verify <archive>` checks the file list, paths, and every database in the archive. A database listed as `opaque` was copied but not checked. Archives from older releases report `sqliteInventoryVerified: false`.

Verification rejects two file names that match after Unicode NFC normalization and lowercasing, even on a case-sensitive host. For example, `notes/A.txt` and `notes/a.txt` fail with `Archive contains a portable path collision: ... and ...`, which names both files. Keep both source files while you investigate. Restore runs the same check, so skipping `--verify` at creation does not make the archive restorable.

To find a file, read `manifest.json` in the archive. Original paths such as `.openclaw/agents/` do not appear as they are.

## What gets backed up

- The state directory (usually `~/.openclaw`), the config file, and its `$include` files
- `credentials/`, also when it is outside the state directory
- Every configured agent directory, with its database and auth profiles
- Workspaces, unless you pass `--no-include-workspace`
- Data that active plugins declare as [`backupResources`](/plugins/manifest/surfaces#backupresources-reference)

### Omitted paths

| Path                                                                                   | Recovery                                                                      |
| -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| State `dev/`, `git/`, `npm/`, `npm-runtime/`, `plugin-runtime-deps/`, `tmp/`, `tools/` | Reinstall or update the runtime or plugin. Commit or copy local `dev/` edits. |
| State `git-install/` (OpenClaw releases and their launcher)                            | Reinstall or update OpenClaw.                                                 |
| State `.pnpm-store/`                                                                   | `pnpm install` refills it.                                                    |
| `extensions/**/node_modules/`                                                          | `openclaw plugins update <id>` or `openclaw plugins install <spec> --force`.  |
| `plugin-skills/`                                                                       | `openclaw skills list` or a new agent session rebuilds it.                    |
| `agents/<agentId>/agent/**/{tmp,.tmp}/`                                                | Not needed.                                                                   |
| Managed chat worktrees                                                                 | Not recovered. Commit and push your work.                                     |
| `<stateDir>.update-captures/`                                                          | Private update data. It is never exported.                                    |
| Legacy raw audit files and `.quarantined-*`                                            | The audit history in the database is included.                                |

### Volatile files

These files change while OpenClaw runs, so archives skip them. **This includes completed `.jsonl` transcripts and logs in these folders.** Copy them separately if you need them. The JSON output lists them in `skipped`.

| Location                                                         | Skipped                                               |
| ---------------------------------------------------------------- | ----------------------------------------------------- |
| `sessions/`, `agents/<agentId>/sessions/`, `cron/runs/`, `logs/` | `.jsonl`, `.log`                                      |
| `delivery-queue/`, `session-delivery-queue/`                     | `.json`, `.delivered`, `.tmp`                         |
| `browser/<profile>/user-data/`                                   | `SingletonCookie`, `SingletonLock`, `SingletonSocket` |
| `sandbox/skills-workspaces/`                                     | Everything                                            |
| Everywhere, including workspaces                                 | `.sock`, `.pid`, `.tmp`, and `.tmp.*`                 |

### Pre-migration originals

Archives include Doctor’s `<database>.pre-startup-migration-*.bak` originals by default. For PostgreSQL server copies, this includes the local files left in a `.postgres.bak.retiring-<schema>` directory after [interrupted cleanup](/gateway/postgresql#doctor-capture-retention).

Use `--exclude-migration-backups` only if you have a separate backup from before the upgrade. It omits both regular and staged originals, lists them as excluded and leaves the files on disk unchanged.

### Databases

OpenClaw's own databases are captured safely while the Gateway runs, including plugin, Codex, and removed-agent databases. A custom Codex `sqlite_home` is not included. Missing [cold transcripts](/install/backups#cold-transcript-backups) fail the backup.

Other SQLite files, for example in a workspace, are copied as they are with an `opaque` warning. A copy made while a program writes to the file can be damaged, so back those up with their own tool.

On Windows, close programs that hold files open if the backup fails with `EBUSY` or `EPERM`.

### Symbolic links

Links are saved as links; their targets are not copied. Targets outside the state directory are listed in `externalSymbolicLinks`. Back those up separately and check them before you restore on another host. OpenClaw v2026.9.4 and earlier cannot restore archives with absolute links.

## Secrets in full archives

Full archives contain your saved model sign-ins and other credentials. There is **no option to remove them**. Even `--only-config` can contain credentials. Protect archives like the state directory. See the [credential storage map](/gateway/security/secrets-and-storage#credential-storage-map).

`--exclude-secrets` works only for [Git backups](#versioned-git-backups). To set up another installation without your sign-ins, start it fresh instead of restoring an archive.

## PostgreSQL stores

Archives and Git backups include PostgreSQL stores while the Gateway runs. Keep the files of each capture together. Before you upgrade, keep a verified backup from the release you might return to, because older releases such as 2026.11.3 cannot read newer exports. Older archives can lack plugin stores; to include them, make a new backup on the source. See the [PostgreSQL guide](/gateway/postgresql#backup-and-restore).

## Local companion checkpoints

When all OpenClaw databases are in PostgreSQL, `backup create --local-companion --verify` archives only the local files. Restore it with `restore --local-companion`.

This is **not disaster recovery**: PostgreSQL rows do not roll back. Stop the Gateway before you activate the restored files, keep the same PostgreSQL database, and run `openclaw doctor`. Never run both installations with the same credentials.

## Offsite archives

Set up a location once, then upload to it:

```bash
openclaw storage init offsite
openclaw storage test offsite
openclaw backup create --to offsite
```

Use the built-in `filesystem` provider or [Cloudflare R2](/plugins/cloudflare). Encryption and credentials are part of the [storage configuration](/cli/storage). Keep the encryption passphrase and the location's marker: if you lose either, you may not be able to restore. A copy that you save with `--output` is not encrypted.

If a location that used to work reports that it is not initialized, reconnect the disk or fix the bucket. Run `openclaw storage init <name>` only for a new destination.

Each installation needs its own namespace: 1 to 128 letters, digits, `.`, `_`, or `-`. Set one if the hostname can change. If another installation owns the namespace, the backup is refused. To take over from a retired installation, stop it and pass `--claim-namespace`.

### Offsite retention

After a successful upload, OpenClaw applies `--keep-daily`, `--keep-weekly`, and `--keep-monthly` to that namespace. Each keeps the newest backup of that many days, weeks, or months (UTC) that have one. Without these flags, OpenClaw keeps all backups.

The newest backup always stays. For backups from the same second, the current upload takes priority over earlier uploads. Overlapping uploads can both survive until the next retention run.

### List and verify remote archives

```bash
openclaw backup list --from offsite --namespace gateway --json
openclaw backup verify --from offsite --namespace gateway latest
```

`list` requires `--from`. `verify` and `restore` accept a key from the list or `latest`. `latest` picks the first entry in the list, even when timestamps tie. These commands change nothing at the location and work from any machine.

## Restore a full archive

```bash
openclaw backup restore <archive.tar.gz> --target <fresh-directory>
```

| Option                             | Meaning                                                                                    |
| ---------------------------------- | ------------------------------------------------------------------------------------------ |
| `--target <dir>`                   | Required. A new or empty directory outside the live state and agent folders.               |
| `--from <location>`                | Read a key or `latest` from a storage location.                                            |
| `--namespace <name>`               | Namespace. Default: the hostname.                                                          |
| `--local-companion`                | Restore a local companion checkpoint.                                                      |
| `--postgres-connection-env <name>` | Import PostgreSQL through the connection string in this variable instead of the archive's. |
| `--json`                           | Output JSON.                                                                               |

Restore verifies the archive and never overwrites your live installation. PostgreSQL stores are imported into new namespaces, so the connection secret must be available. After `--postgres-connection-env`, update the connection in the restored config before you use it. To test a restore while the source Gateway runs, use the [isolated restore drill](/gateway/postgresql#run-an-isolated-restore-drill).

<Warning>
Restoring takes the whole installation back in time.

- Messaging channels, especially WhatsApp, can lose sync and need to be linked again.
- Approvals and delivery records also go back. Review pending approvals before you start the Gateway.
- Plugin dependencies are not in the archive. Run `openclaw plugins update <id>`, or reinstall with `openclaw plugins install <spec> --force`.
</Warning>

To activate it, stop the Gateway, move the restored state into place or set `OPENCLAW_STATE_DIR`, put custom agent directories back as listed in `manifest.json`, and run `openclaw doctor`. See [Restore a full archive](/install/backups#restore-a-full-archive).

## SQLite snapshots

```bash
openclaw backup sqlite create --global --repository <dir>
openclaw backup sqlite create --agent <id> --repository <dir>
openclaw backup sqlite verify <snapshot-directory> [--scratch <private-dir>]
openclaw backup sqlite restore <snapshot-directory> --target <new-database-path>
```

Each snapshot is a directory with one verified database. It includes [trajectory logs](/tools/trajectory). Global snapshots leave out messages waiting for delivery. For PostgreSQL, use `backup create`.

Do not copy live `.sqlite`, `-wal`, `-shm`, or `-journal` files instead: that copy is incomplete. Protect the repository like the state directory.

Verification needs a private work folder next to the repository. For read-only or network storage, pass `--scratch`. Restore writes only to a new path. A snapshot from a newer release is refused; an older one is migrated when opened.

## Versioned Git backups

`openclaw backup git` saves each database table as text in your own Git repository.

```bash
openclaw backup git init --repository ~/Backups/openclaw-git --remote <private-git-url>
openclaw backup git create --repository ~/Backups/openclaw-git --all --push
openclaw backup git log --repository ~/Backups/openclaw-git
openclaw backup git verify --repository ~/Backups/openclaw-git --global
openclaw backup git restore --repository ~/Backups/openclaw-git --store workboard --target ./restored/workboard.sqlite
```

| Option                | Commands                | Meaning                                                               |
| --------------------- | ----------------------- | --------------------------------------------------------------------- |
| `--repository <path>` | all                     | Required. Repository directory.                                       |
| `--remote <url>`      | init                    | Add as `origin`.                                                      |
| `--all`               | create                  | Shared state, all agents, and PostgreSQL plugin stores.               |
| `--global`            | create, verify, restore | Shared state database.                                                |
| `--agent <id>`        | create, verify, restore | Agent database. Repeatable for create.                                |
| `--store <id>`        | verify, restore         | Plugin or extra store.                                                |
| `--push`              | create                  | Push the current branch to `origin`. A failed push is only a warning. |
| `--exclude-secrets`   | create                  | Leave out tables with credentials.                                    |
| `--limit <n>`         | log                     | Maximum commits. Default: `20`.                                       |
| `--ref <commit>`      | verify, restore         | Default: `HEAD`.                                                      |
| `--target <path>`     | restore                 | Required. New path.                                                   |

Use a repository only for these backups, owned by you, with `chmod 700 <repository>`. An unfinished merge or rebase, a conflicting file, or a hook that changes the files makes the backup fail.

Stop the Gateway before you restore a PostgreSQL store. After you restore an older database, run `openclaw doctor --fix`.

<Warning>
Do not store backup files in Git LFS; OpenClaw cannot restore them. If a Git LFS rule in `.gitattributes` changes the files, the backup stops before it replaces anything. Remove the rule for those paths or use a separate repository, then create and verify a new backup. If you delete `.gitattributes`, commit the deletion before you retry.

Git history is permanent. Without `--exclude-secrets`, it contains your credentials, so push only to a private remote.
</Warning>

`--exclude-secrets` leaves out device, pairing, push, node host, worker, and OAuth credentials, model sign-ins and API keys, the secret store, audit identity keys, and bundled plugin credentials. It also leaves out queued channel messages and session suggestions. It does not scan custom plugin data, so another plugin's credentials can stay in. The manifest lists what was left out in `excludedTables` and `excludedConfigStateKeyPrefixes`. After such a restore, sign in again and recreate hosted media links.

## Schedule backups

```bash
openclaw backup enable --to offsite --every 24h --keep-daily 7 --keep-weekly 4 --keep-monthly 12
openclaw backup enable --repository ~/Backups/openclaw-git --every 24h --push
openclaw backup disable --offsite
```

| Option                                            | Mode    | Meaning                                               |
| ------------------------------------------------- | ------- | ----------------------------------------------------- |
| `--every <duration>`                              | both    | Interval. Default: `24h`.                             |
| `--to <location>`                                 | offsite | Storage location.                                     |
| `--namespace <name>`                              | offsite | Default: the hostname.                                |
| `--claim-namespace`                               | offsite | Take over the namespace on every run.                 |
| `--no-include-workspace`                          | offsite | Leave out workspaces.                                 |
| `--keep-daily`, `--keep-weekly`, `--keep-monthly` | offsite | [Retention](#offsite-retention).                      |
| `--repository <path>`                             | Git     | Repository directory.                                 |
| `--push`                                          | Git     | Push after each backup. Needs an `origin` remote.     |
| `--global-only`, `--agent <id>`                   | Git     | Back up less than all databases.                      |
| `--exclude-secrets`                               | Git     | Leave out credentials. Default when you use `--push`. |
| `--include-secrets`                               | Git     | Keep credentials in pushed backups.                   |
| `--offsite`, `--git`                              | disable | Remove only that schedule. Default: both.             |

Running `enable` again replaces the schedule and any changes you made with `cron edit`. A run can take up to 24 hours. These commands need a local Gateway; for a remote one use `openclaw cron add`.

## Recorded runs and freshness

`openclaw status` shows the newest offsite backup. **Settings → Agent Defaults → Session → Backups** in the Control UI and the `backup.status` RPC show the history.

`openclaw doctor` warns when no backup succeeded in the last 14 days, or when an offsite schedule failed or missed three intervals.

### Record external backup jobs

If you back up with another tool, record its result so that OpenClaw can show it:

```bash
openclaw backup record --status failed --target host-restic --error "Backup destination unavailable"
```

| Option              | Meaning                                           |
| ------------------- | ------------------------------------------------- |
| `--status <status>` | Required. `ok` or `failed`.                       |
| `--target <label>`  | Required. Job label. Use the same one every time. |
| `--bytes <n>`       | Backup size in bytes.                             |
| `--error <text>`    | Failure details.                                  |

Run it with the Gateway's state directory. It does not run or check the backup job.

## Invalid config behavior

`create` and `--dry-run` fail if the config or an `$include` file is not valid JSON5. Copy the file that the error names to a safe place, fix it, run `openclaw config validate`, and retry.

## Size and performance

- Workspaces take the most space. Use `--no-include-workspace` for a smaller archive.
- Verification and restore accept up to **64 GiB** of uncompressed SQLite data and up to 64 GiB of PostgreSQL data.
- Verification needs temporary space for all databases plus **256 MiB**. On Linux and macOS, set `TMPDIR` to a private directory with enough room.
- The destination must support hard links. A write that stalls for five minutes fails.
- `openclaw doctor --fix` removes leftover temporary backup folders. Delete old `openclaw-backup-verify-*` folders yourself after the backup processes stop.

## Related

- [Backups](/install/backups)
- [CLI reference](/cli)
- [Migrating an OpenClaw install](/install/migrating)
- [Storage locations](/concepts/storage-locations)
- [Storage CLI](/cli/storage)
