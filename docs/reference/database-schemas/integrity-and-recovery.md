---
doc-schema-version: 1
summary: "Integrity checks, common database errors, and the supported downgrade recovery path"
read_when:
  - "Diagnosing a quarantined database or a Gateway that refuses to start"
  - "Recovering a database for an older OpenClaw release"
title: "Integrity, troubleshooting, and recovery"
---

## Gateway database ownership

Stop the Gateway before you run `openclaw doctor --fix` or restore a database in
the same state directory. If an error says `undergoing offline maintenance`,
another process is using the state; wait for it to finish. For
`Internal state ownership error`, retry the command and report the error if it
persists.

`openclaw database ownership status` skips its database snapshot above 64 MiB. To
inspect ownership from an existing backup, run
`openclaw database preflight <path> --json`.

## Chat history projection recovery

If a session fails with `Active transcript bounded message page is incomplete`,
or a send after `/reset` reports `UNIQUE constraint failed` for
`session_transcript_active_events.message_position`, update OpenClaw and restart
the Gateway. Startup rebuilds the index from your chat history. Restore
cold-archived sessions first.

## Integrity checks

Gateway startup, updates, and automatic maintenance do not scan a whole database
for corruption. Damaged pages can stay unnoticed until something reads them. Once
OpenClaw records corruption, it refuses to use that database until Doctor verifies
it.

| Command                                        | What it checks                                                                |
| ---------------------------------------------- | ----------------------------------------------------------------------------- |
| `openclaw doctor`                              | Quick check of the whole database, and a full check of tables it will migrate |
| `openclaw doctor --fix --full-integrity-check` | Every table and index                                                         |

Use the full check to find an index that does not match its table.

If another process holds a SQLite lock, you can adjust this [operation timeout](/gateway/configuration-reference#operation-timeouts). It applies to each lock wait, not the whole check.

| Key                    | Type               | Default | What it controls                                                                                                    |
| ---------------------- | ------------------ | ------- | ------------------------------------------------------------------------------------------------------------------- |
| `database.sqlite.busy` | Whole milliseconds | 5000    | How long agent schema maintenance and checked migration plans wait for a lock, starting with the first schema read. |

<a id="admission-across-restarts" /><a id="version-migrations-keep-full-verification" />

`no-proof` in diagnostics means that this process has not fully verified the file.
It does not mean corruption. Old `<database>.seal` files are ignored.

### Startup on multi-agent hosts

An agent whose database needs preparation is marked **degraded** while the Gateway
serves the other agents. Preparation continues in the background. Until it
finishes:

- HTTP requests for that agent get `503 Service Unavailable` with `Retry-After: 1`.
  Retry after that delay.
- Session and agent write RPCs return a retryable startup-unavailable error.
- Channel messages wait for up to five minutes, or longer when many agents need
  preparation. Scheduled cron jobs stay queued, but cron configuration changes for the agent are refused.
- Readiness lists the agent in `agentDatabases` without failing the Gateway check.

The Gateway logs progress every 60 seconds, then either
`agent database recovered after background inspection and preparation` or
`agent database remains degraded`. Slow preparation alone does not mean corruption.

To fix an agent that stays degraded:

1. Run `openclaw gateway call agents.list --json`, or read the Gateway logs, for the
   agent and reason.
2. If other work was using the database, let it finish and restart the Gateway.
3. Otherwise, follow the repair advice in the reason. Stop the Gateway before you
   run `openclaw doctor --fix` or restore a backup, then restart.

If startup fails with `state lease heartbeat did not become ready`, stop any stuck
maintenance process before you retry Doctor.

### Snapshots and temporary copies

Snapshot capacity errors report the bytes needed and available. Free space or move
the cache, then retry. No schema repair is needed.

OpenClaw removes its own idle snapshot caches automatically. It never removes your
databases or backups. Unknown temporary copies stay for you to inspect and remove
with the Gateway stopped.

### Quarantine and deletion holds

Do not delete `openclaw-quarantine.sqlite`. It records which databases are damaged.

If the shared database is missing but its `-wal` or `-shm` files remain, Doctor
refuses to migrate sessions. Restore the matching database before you retry, and
keep those files.

A shared database that still contains the old `cron_run_logs` table needs
`openclaw doctor --fix` before the Gateway can open it. Doctor imports that history.

Some releases from `2026.9.7` through `2026.10.10-beta.1` could wrongly hold a
configured agent's store as deleted. Startup then warns and names
`openclaw doctor --fix`. Doctor backs up and restores each store, and prints the
paths.

## btrfs and NOCOW

On btrfs, copy-on-write can fragment SQLite databases and slow writes. New Linux
databases use NOCOW (`chattr +C`) when the tools and permissions allow it. NOCOW
gives up btrfs checksums and compression for those files.

Doctor reports existing databases without NOCOW. To rewrite them, stop the Gateway
and run `openclaw doctor --fix`. The repair needs:

- `lsattr` and `chattr` (`e2fsprogs`), `fuser` (`psmisc`), and `getfacl` and
  `setfacl` (`acl`).
- GNU `mv` with `--exchange` and `--no-copy`, and kernel and filesystem support for
  `RENAME_EXCHANGE`.
- Free space of at least twice the SQLite file size.

Doctor keeps the originals and names their directory. Keep it until you have
verified the Gateway, and do not overwrite newer state with it.

The current official Docker image includes the tools. Recreate containers that use
an older bookworm-based image. During a managed update, Doctor reports these
databases but does not rewrite them unless `OPENCLAW_DOCTOR_SQLITE_NOCOW_REPAIR=1`
is set.

If Doctor refuses, the original database stays in place:

- `store files are open (pids: …)`: stop the listed processes.
- `fuser could not establish that all handles are closed`: check that `fuser` is
  installed and can read processes through `/proc`.
- For missing tools, low disk space, or a running Gateway, fix the cause in the note
  and rerun.
- If Doctor names a recovery path, keep it and use it to restore the database.

## Planner statistics maintenance

OpenClaw refreshes SQLite query statistics about every 30 minutes. This does not
change your records.

A `slow SQLite worker delivery` warning can include `walCheckpointOverlapMs`, the
time spent on checkpoints while the request waited.

## Historical import evidence

Doctor keeps some old columns as evidence when it migrates a database:
`recovery_intent_json`, `historicalProfileSnapshotJson`, and
`repository_preparation`. A database with these columns cannot move to PostgreSQL.
Keep it on SQLite. Do not drop the columns or edit schema markers to force the move.

## Troubleshooting

Include the full error code when you report a SQLite error. `disk I/O error` or
`SQLITE_IOERR` alone does not prove the disk is full. For run errors that name the
Gateway state database, see
[storage failure troubleshooting](/gateway/troubleshooting#agent-run-failed-with-a-storage-error).

### A migrated agent remains unavailable with a serialization error

`DataCloneError` or `Cannot serialize catalog.read request field input.env` is not a
failed migration, and repeating `doctor --fix` does not help. Update OpenClaw and
restart the Gateway. If you report it, include the operation and field names but no
environment values or credentials.

### The state database is busy

Wait for the other OpenClaw process to finish, then retry. A running Gateway holds
`gateway-lifecycle` and `state-handles` for as long as it runs. `state-lifecycle`
normally clears by itself.

If the error continues, run `openclaw gateway status` with the same profile and
state directory, and look for other OpenClaw processes. Stop the blocking Gateway
before an operation that needs exclusive access, including Doctor.

### Database paths cannot be compared

For `Cannot determine whether database paths alias`, check that you can create and
remove entries under the nearest existing parent directory, then retry. Shorten
unusually long paths.

<a id="a-mount-probe-times-out-while-opening-a-local-database" />

### A mount check times out while opening a local database

On macOS, OpenClaw can still use an APFS database normally after this timeout. On
other or unknown filesystems it uses a slower journal mode. It refuses to write
through SSHFS.

### A legacy Workshop index prevents shared-state reads

The `legacy-workshop-review-index` error needs `openclaw doctor --fix`. Doctor
repairs the index and keeps your rows. With OpenClaw 2026.9.4, run Doctor before you
retry `openclaw update`.

### The shared-state WAL keeps growing

`openclaw status --deep` and Doctor show a **SQLite WAL** warning when checkpoints
stay blocked. The warning lists sizes, the last complete checkpoint, and active
readers. An empty reader list means another process may be the cause. A large WAL
without a warning is not a problem.

If the warning persists, save the `openclaw status --deep` output and run
`openclaw gateway restart`. Report the output if the warning returns. **Do not delete
the WAL.** It can contain data that is not yet in the main file.

### Doctor reports orphan session windows

If `foreign_key_check` names `session_windows` that reference missing
`session_nodes`, stop the Gateway, run `openclaw doctor --fix`, and restart. Doctor
saves a copy in a private `openclaw-session-window-recovery-*` directory beside the
database, then removes only the orphan windows with their transcript and search
records. It prints the backup path and the count. Gateway startup and updates run
the same repair when they migrate the database.

Doctor refuses other foreign-key violations. In that case, keep the database and its
WAL and restore a verified backup.

### Doctor reports orphan task delivery rows

If `foreign_key_check` names `task_delivery_state` that references `task_runs`,
stop the Gateway and run `openclaw doctor --fix`. Doctor saves the database and the
orphan rows in a private `openclaw-task-delivery-recovery-*` directory beside the
shared database, then removes the rows. It does not create tasks or resend messages.
Rerun Doctor to confirm the repair.

The saved files can contain delivery destinations and other user data. Keep them
until you have verified the Gateway, and do not overwrite newer state with them.

### Workboard orphaned card rows

Stop the Gateway and run `openclaw doctor --fix` with Workboard enabled. Doctor backs
up the Workboard database, prints the path, and removes only rows whose card is
missing. It refuses if the database has other foreign-key violations.

### Why you cannot go back after updating to 2026.7.2

Upgrading from `v2026.7.1` or earlier migrates your databases one way. An older
build then refuses to start with a `newer schema version` error. Downgrading the
package does not downgrade the data: restore the verified pre-update backup with its
matching release. See [Downgrade](/install/updating#downgrade).

### The Gateway refuses to start with a newer schema version error

A newer OpenClaw build wrote your databases, and the running build is older. The
error names the refusing install (version, commit, and install root), the schema it
supports, and the schema it found. Other commands and nodes can refuse for the same reason.

Go by the install root, not the version string: two installs can report the same
version and support different schemas. Check `npm view openclaw dist-tags` before you
reinstall; the schema you need can be on `beta`, not `latest`. For a source checkout,
run `pnpm build` first.

Do one of these:

- Open the database with a build that supports its schema.
- Point the older build at a separate `OPENCLAW_STATE_DIR`.
- Restore the backup that matches the older build.

To replace the refusing install with a version that supports the schema:

1. If a node runs from this install, stop it: run `openclaw node stop`, or stop it in its terminal.
2. Install that version:
   - **A Gateway runs from the same install root:** follow the [manual procedure](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun) with that version. It stops the Gateway before the files change. If a Linux system service runs that Gateway, ask its administrator to do this and restart the existing service, and skip `openclaw gateway install --force`, which installs a user service.
   - **No Gateway uses this install:** run only the install command for your package manager from that page, with that version. A Gateway with its own install keeps running.

   Right after the install command, run `openclaw --version`. If it does not show the new version, `PATH` finds another install. Use the full path of the updated `openclaw` for every later command, including the rest of the manual procedure.

3. For a node service, run `openclaw node install --force`, which also starts the node. Use the same profile, `OPENCLAW_HOME`, `OPENCLAW_STATE_DIR`, and `OPENCLAW_CONFIG_PATH` as before. If you installed it with `--auth-from-env`, set the same credentials and add that flag again. For a node in a terminal, run `openclaw node run` again. Repeat other options such as `--session-host`, but leave out pairing codes and join links: the pairing is saved.

For a node service added with `npx`, use [its own command](/install/updating/automatic-updates#update-a-node-by-hand) with that version instead.

`doctor --fix` cannot repair a newer schema. Do not edit the database to silence the
error. On macOS, the message can end with a `Run: ... doctor --fix` command for the
Gateway's own install; use that command.

`Config health-state write failed` appears once per database in each process. Fix the
database error it names.

### A database is quarantined after integrity verification failed

Waiting does not clear a quarantine. Match the damage to the fix:

| Problem                                                                                                              | Fix                                                                                                                                                                           |
| -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An agent's database is corrupt. Other agents keep working, but the Gateway is not ready if this is the default agent | Stop the Gateway, back up the files, and run `openclaw doctor --session-sqlite recover --session-sqlite-agent <id>`. See [SQLite maintenance](/cli/doctor/sqlite-maintenance) |
| Shared `openclaw.sqlite` is corrupt and startup stops with exit 78                                                   | Run `openclaw doctor --fix`. If it refuses, restore with `openclaw backup restore <archive> --target <dir>`                                                                   |
| Only indexes are damaged                                                                                             | Stop the Gateway and run `openclaw doctor --fix`. Doctor saves a copy in an `openclaw-index-recovery-*` directory, rebuilds the indexes, and prints the path                  |
| Search fails with `malformed inverted index`, often after a Node change                                              | Stop the Gateway, run `openclaw doctor --fix` with the Node version that will run the Gateway, then restart                                                                   |
| Pages or table data are unreadable                                                                                   | Doctor refuses. Keep the database and its WAL, then restore a verified backup                                                                                                 |

After a repair or restore, run `openclaw doctor --fix` to verify the database and
clear the quarantine. Rerun it until it reports clean. Updates refuse while a
database is quarantined.

<a id="downgrades-are-unsupported" />

<a id="example-state-schema-13-to-12" />
<a id="example-state-schema-12-to-11" />
<a id="example-state-schema-11-to-10" />
<a id="example-state-schema-10-to-9" />
<a id="example-state-schema-9-to-8" />
<a id="example-state-schema-7-to-6" />
<a id="example-agent-schema-17-to-16" />

## Downgrade recovery

Do not reverse migrations with SQL or lower `PRAGMA user_version`,
`schema_meta.schema_version`, or the config version marker. That does not restore the
older data format.

Follow [Downgrade](/install/updating#downgrade). You need the matching package,
config, shared database, and every agent database from the same backup. Keep the
Gateway stopped while you restore them.

### Client credential cutover rollback

Rolling back to a version before shared state schema 29 restores the old credential
tables. Credentials issued between the upgrade and the rollback are lost, and those
clients must pair again. Do not copy rows back from `client/credentials.sqlite`. See
[local client credentials](/reference/database-schemas/versioning#local-client-credentials).

### Example: state schema 21 to 20

Restore the verified pre-migration backup with its matching build. This loses
captures and delivery changes recorded after the backup, and does not undo messages
already sent. Keep the migrated database separately until you have verified recovery.
Do not copy individual tables between the two.
