---
doc-schema-version: 1
summary: "Back up and restore OpenClaw: archives, database snapshots, schedules, offsite copies, and replication"
read_when:
  - You want a backup routine for an OpenClaw install instead of a one-off archive
  - You want scheduled, offsite, or continuous backups without copying the whole database every time
  - You need to restore OpenClaw state from a backup
title: "Backups"
---

<a id="backups" />

OpenClaw keeps its state in the state directory (usually `~/.openclaw`): config,
credentials, one shared SQLite database, and one SQLite database per agent. This guide
helps you pick a backup method, schedule it, and restore from it. For every flag, see the
[Backup CLI](/cli/backup).

```bash
openclaw backup create --output ~/Backups/openclaw --verify
```

You can run this while the Gateway is running.

<Warning>
Backups contain auth profiles, channel and provider credentials, and session history.
Encrypt them and restrict access as you do for the live state directory. If a backup
leaks, rotate the credentials.
</Warning>

Never copy live `.sqlite`, `-wal`, `-shm`, or `-journal` files as a backup. The copy can be
corrupt.

## Choose a path

| You want                                          | Use                                                                    | Covers                            |
| ------------------------------------------------- | ---------------------------------------------------------------------- | --------------------------------- |
| A backup before an update, reset, or machine move | [`openclaw backup create`](#full-archives)                             | Everything                        |
| Regular protection                                | [`openclaw backup enable`](#schedule-backups)                          | Everything, or databases with Git |
| A copy on another disk or object store            | [`openclaw backup create --to <location>`](#copy-backups-offsite)      | Everything                        |
| One database                                      | [`openclaw backup sqlite create`](#per-database-snapshots)             | One SQLite database               |
| Small, versioned, incremental backups             | [`openclaw backup git create`](#versioned-backups-to-a-git-repository) | All databases                     |
| Continuous replication                            | [Litestream](#continuous-replication-with-litestream)                  | Database rows only                |
| Incremental pull over SSH                         | [`sqlite3_rsync`](#pull-replication-with-sqlite3_rsync)                | Database rows only                |

Only full archives include config, credential files, and workspaces. Since version
2026.11.5, a shared SQLite database restored on another machine needs the credential files
of the installation it came from, or the Gateway does not start. If you use Git backups or
SQLite snapshots, keep a full archive made with that version or later too. `openclaw backup
git verify` and `openclaw backup sqlite verify` check only the database, not that a Gateway
can start from it.

If you store data in PostgreSQL, use `openclaw backup create` or the Git backup. Both work
while the Gateway runs. Restoring needs the Gateway stopped. See
[PostgreSQL backup and restore](/gateway/postgresql#backup-and-restore).

## Full archives

`openclaw backup create` writes a timestamped `.tar.gz` with state, config, credentials,
every agent directory, and workspaces. `--no-include-workspace` leaves out workspace files
but keeps agent directories.

- Each run is a full copy. For large workspaces or frequent backups, use Git backups or replication.
- Verification needs temporary space for the uncompressed databases as well as the archive.
- Symbolic links keep their original targets. Review them before you restore on another host. See [what gets backed up](/cli/backup#what-gets-backed-up).
- On hosts with temporary disks, store the archive outside the container.

If the config or an `$include` file has a JSON5 error, no archive is written. Copy the file
named in the error to a private place outside the state directory. Fix the error, run
`openclaw config validate`, and run the backup again.

## Per-database snapshots

```bash
openclaw backup sqlite create --global --repository ~/Backups/openclaw-sqlite
openclaw backup sqlite create --agent main --repository ~/Backups/openclaw-sqlite
```

Each run writes one verified snapshot directory with `manifest.json` and
`database.sqlite`. Check it later with `openclaw backup sqlite verify`. Snapshot
repositories are local directories; you schedule, upload, and prune them yourself.

<Warning>
`openclaw backup sqlite create --agent` saves only `openclaw-agent.sqlite` in the agent's
`agentDir`. With a custom `agentDir` or `session.store`, current chats can be in another
SQLite file, which is not saved. In that case, use `openclaw backup create`.
</Warning>

This command refuses databases stored in PostgreSQL. Use `openclaw backup create` for those.

### Cold transcript backups

[Trajectories](/tools/trajectory#capture-storage) and cold transcripts can live in files
beside the database. Full archives, SQLite snapshots, and Git backups include the ones the
database refers to, so you do not copy those files separately. If a referenced cold
transcript is missing or corrupt, the backup fails.

Only full archives keep cold transcripts that no database refers to. Litestream and
`sqlite3_rsync` copy neither trajectories nor cold transcripts. With those tools, also copy each agent's
`sessions/cold/` directory, after the database.

## Schedule backups

[Set up a storage location](#copy-backups-offsite) first, then enable a daily archive:

```bash
openclaw backup enable --to offsite --every 24h --keep-daily 7 --keep-weekly 4 --keep-monthly 12
```

The default interval is `24h`. Without `--keep-*` flags, backups are never pruned. The Gateway process needs the
location's credentials and encryption passphrase.

To schedule Git backups of the shared database and every agent database instead:

```bash
openclaw backup git init --repository ~/Backups/openclaw-git --remote git@github.com:you/openclaw-backups.git
openclaw backup enable --repository ~/Backups/openclaw-git --every 24h --push
```

`--push` needs an `origin` remote. Pushed schedules leave out credentials by default, so
after a restore you must pair devices and sign in to providers again. Pass
`--include-secrets` to keep credentials, and only with a private remote. Schedules without
`--push` keep credentials unless you pass `--exclude-secrets`.

You can run one offsite schedule and one Git schedule together. Running `backup enable`
again updates the schedule. To turn them off:

```bash
openclaw backup disable --offsite
openclaw backup disable --git
openclaw backup disable
```

`enable` and `disable` need a running local Gateway. For a remote Gateway, create the job
with `openclaw cron add`.

You can also use cron, launchd, or a systemd timer:

```bash
0 3 * * * openclaw backup sqlite create --global --repository "$HOME/Backups/openclaw-sqlite" --json >> "$HOME/Backups/openclaw-backup.log" 2>&1
5 3 * * * openclaw backup sqlite create --agent main --repository "$HOME/Backups/openclaw-sqlite" --json >> "$HOME/Backups/openclaw-backup.log" 2>&1
```

### Check that backups run

- `openclaw status` shows the newest backup attempt and offsite result.
- **Settings → Agent Defaults → Session → Backups** in the Control UI shows each target's last success, latest failure, and next run.
- `openclaw doctor` warns when no backup succeeded in 14 days, or when an offsite schedule failed or is more than three intervals late. Test the destination with `openclaw storage test <name>`.

To show jobs that run outside OpenClaw here, use
[`openclaw backup record`](/cli/backup#record-external-backup-jobs).

## Copy backups offsite

A [storage location](/concepts/storage-locations) can be an external disk, a mounted
network directory, or an object store such as R2 through the
[Cloudflare plugin](/plugins/cloudflare). Configure the location and its encryption, then
initialize and use it:

```bash
openclaw storage init offsite
openclaw storage test offsite
openclaw backup create --to offsite
```

If a backup reports that the location is not initialized, reconnect the disk or check the
bucket and prefix. Run `storage init` only for a new location. See
[Storage CLI](/cli/storage).

The local archive is deleted after the upload. Add `--output ~/Backups/openclaw` to keep a
copy. That copy is not encrypted, even when the uploaded one is.

### Namespaces

Backups are stored under `backups/<namespace>/`. The default namespace is the hostname. Use
a separate `--namespace` for each installation that shares a location:

```bash
openclaw backup create --to offsite --namespace gateway --keep-daily 7 --keep-weekly 4 --keep-monthly 12
openclaw backup list --from offsite --namespace gateway
openclaw backup verify --from offsite --namespace gateway latest
openclaw backup restore --from offsite --namespace gateway latest --target ./restored-openclaw
```

The first upload claims the namespace for that installation, and uploads from any other
installation fail. To take over a namespace, for example after moving to new hardware, stop
the old installation and run:

```bash
openclaw backup create --to offsite --namespace gateway --claim-namespace
```

A cloned installation shares the original's identity, so the claim does not protect you.
Give the clone its own namespace.

After each successful upload, the `--keep-*` flags keep the newest backup from each of the
last days, weeks, and months you ask for, and delete the rest in that namespace. See
[retention rules](/cli/backup#offsite-retention).

To recover on another host, you need the original namespace, the encryption passphrase, and
the storage location. `openclaw backup list --from offsite` lists the namespaces.

## Versioned backups to a Git repository

Git backups write each database as text files and make one commit per run. Nothing is
committed when nothing changed, so uploads stay small.

```bash
openclaw backup git init --repository ~/Backups/openclaw-git --remote <private-git-url>
openclaw backup git create --repository ~/Backups/openclaw-git --all --push
openclaw backup git log --repository ~/Backups/openclaw-git
```

- Use a repository only for OpenClaw backups. OpenClaw refuses to replace `global/` or `agents/<agentId>/` content it did not write.
- You must own the repository directory, and nobody else may write to it. To fix this, run `chmod 700 <repository>`.
- Keep the remote private. Backups include credentials unless you pass `--exclude-secrets`. See [what it leaves out](/cli/backup#versioned-git-backups).

<Warning>
For chats stored in SQLite, Git backups, including `--all` and scheduled ones, save only
`openclaw-agent.sqlite` in each agent's `agentDir`. With a custom `agentDir` or
`session.store`, current chats can be in another SQLite file, which is not saved. In that
case, use `openclaw backup create`.
</Warning>

Verify or restore one database from any commit:

```bash
openclaw backup git verify --repository ~/Backups/openclaw-git --ref <commit> --global
openclaw backup git restore --repository ~/Backups/openclaw-git --ref <commit> --agent main --target ./restored-agent.sqlite
```

Search indexes are rebuilt after a restore.

## Continuous replication with Litestream

[Litestream](https://litestream.io) streams database changes to object storage. It does not
copy config, credential files, workspaces, trajectories, or cold transcripts, so keep
making full archives too.

The database must use WAL mode. OpenClaw uses it on local disks, but not on network storage
such as NFS or SMB. Check it first:

```bash
sqlite3 ~/.openclaw/state/openclaw.sqlite "PRAGMA journal_mode;"
```

If the result is not `wal`, use another method. Otherwise, list each database in
`litestream.yml`:

```yaml
dbs:
  - path: /home/user/.openclaw/state/openclaw.sqlite
    replicas:
      - url: s3://openclaw-backups/state
  - path: /home/user/.openclaw/agents/main/agent/openclaw-agent.sqlite
    replicas:
      - url: s3://openclaw-backups/agents/main
```

With a custom `agentDir` or `session.store`, chats and model sign-ins can be in different
files. List each file once:

- Chats: the paths under `stores` in `openclaw sessions --all-agents --json`
- Model sign-ins: `<agentDir>/openclaw-agent.sqlite`

Run `litestream replicate` under your process supervisor. To recover, restore to a new path,
then follow [Restore a database](#restore-a-database):

```bash
litestream restore -o ./restored-openclaw.sqlite s3://openclaw-backups/state
```

## Pull replication with sqlite3_rsync

[`sqlite3_rsync`](https://sqlite.org/rsync.html) pulls changed database pages over SSH. It
has the same limits and the same WAL requirement as Litestream. Install it on both
machines from the `sqlite-tools` bundle on the
[SQLite download page](https://sqlite.org/download.html); many package managers leave it out.

```bash
sqlite3_rsync 'user@gateway-host:~/.openclaw/state/openclaw.sqlite' ./replica/openclaw.sqlite
```

Treat the replica as read-only and protect it like the original.

## Restore

OpenClaw never restores over live state. You restore to a new path, check it, then move it
into place.

### Restore a full archive

<Warning>
A restore takes you back in time.

- Channel sign-ins, especially WhatsApp, may stop working and need linking again.
- Approvals and message delivery and deduplication records roll back too. Review pending approvals before you start the Gateway.
- Plugin `node_modules` are not in the archive. Reinstall plugins after the restore.
</Warning>

Restore only archives you trust. `openclaw backup verify` checks structure, not who made
the archive.

1. Check free space. You need room for the whole uncompressed archive next to the live state.
2. Restore into a new or empty directory outside the live state and agent directories:

   ```bash
   ARCHIVE=./2026-03-09T08-00-00.000+08-00-openclaw-backup.tar.gz
   openclaw backup restore "$ARCHIVE" --target ./restored-openclaw
   ```

3. Stop the Gateway and any node hosts that use these files. Back up the current state or move it aside.
4. Move the restored state directory into place, or point `OPENCLAW_STATE_DIR` at it.
5. Restore each custom `agentDir` to its original path, or change `agentDir` in the config. On a new machine, also place the config, credentials, and workspaces.
6. Run `openclaw doctor`.
7. Run `openclaw plugins update <id>` for each plugin, or `openclaw plugins install <spec> --force`. Then run `openclaw skills list` to rebuild the plugin skill index.
8. Start the Gateway.

Use `manifest.json` in the restored directory to find each item. Its `assets[]` entries
list the `kind`, the original `sourcePath`, and the `archivePath`. Do not guess paths from
the file name or the default layout.

If the archive has PostgreSQL stores, follow
[PostgreSQL restore](/gateway/postgresql#restore-all-postgresql-stores). To go back after
an update, see [Rollback](/install/updating#rollback).

Extract single files by hand only if a full restore cannot fit. Verify the archive first
and stop the Gateway. Take the config, shared database, and agent databases from the same archive, and
never combine them with other `-wal`, `-shm`, or `-journal` files. To put a newer database
backup on top of a complete archive, see [Restore a database](#restore-a-database).

### Restore a database

On another machine, a shared SQLite database from version 2026.11.5 or later also needs a
full archive from the same installation. Keep the Gateway stopped until both are in place,
so that it does not run automations from the older archive:

- Follow steps 1 to 5 of [Restore a full archive](#restore-a-full-archive).
- If the archive is from before version 2026.11.5, run `OPENCLAW_SERVICE_REPAIR_POLICY=external openclaw doctor --fix` now. It creates the credential files that the newer database needs. The variable stops Doctor from starting an installed Gateway service on the older data. In PowerShell, use this instead:

  ```powershell
  $previousPolicy = $env:OPENCLAW_SERVICE_REPAIR_POLICY
  try {
      $env:OPENCLAW_SERVICE_REPAIR_POLICY = "external"
      openclaw doctor --fix
  } finally {
      if ($null -eq $previousPolicy) {
          Remove-Item Env:OPENCLAW_SERVICE_REPAIR_POLICY
      } else {
          $env:OPENCLAW_SERVICE_REPAIR_POLICY = $previousPolicy
      }
  }
  ```

- Put the newer databases in place with steps 1 to 4 below.
- Finish with steps 6 to 8 of the full archive procedure.

1. Restore to a new path from a snapshot or from Git:

   ```bash
   openclaw backup sqlite restore <snapshot-directory> --target <new-database-path>
   openclaw backup git restore --repository <dir> --ref <commit> --agent <id> --target <new-database-path>
   ```

   For the shared database in Git, use `--global` instead of `--agent <id>`.

2. If the backup came from another OpenClaw version, [run a preflight](/reference/database-schemas#preflight-a-target-release) with `openclaw database preflight`.
3. Stop the Gateway. Move aside the old database, its `-wal`, `-shm`, and `-journal` files, and its `<database>.trajectories/` directory together.
4. Move the restored database into place, along with its `.trajectories/` directory if there is one.
5. Start the Gateway, then run `openclaw health` and `openclaw doctor`.

Files named `*.scoped.bak` are partial backups from a migration. Restore them with
[the scoped restore command](/reference/database-schemas/versioning#declared-migration-backup-scopes).

A Litestream or `sqlite3_rsync` replica restores without trajectories and cold
transcripts unless you copied those files too.

## Related

- [Agent workspace](/concepts/agent-workspace#git-backup-recommended-private) for keeping workspace files in a private git repository
- [Backup CLI reference](/cli/backup)
- [Cloudflare Containers](/install/cloudflare) — continuous Litestream replication to R2 for an ephemeral container deployment
- [Cloudflare plugin](/plugins/cloudflare) — R2 storage locations for archive backups
- [Database schemas](/reference/database-schemas)
- [Migrating between machines](/install/migrating)
- [Storage locations](/concepts/storage-locations)
- [Updating](/install/updating)
