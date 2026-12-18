---
doc-schema-version: 1
summary: "Integrity checks, common database errors, and the supported downgrade recovery path"
read_when:
  - "Diagnosing a quarantined database or a Gateway that refuses to start"
  - "Recovering a database for an older OpenClaw release"
title: "Integrity, troubleshooting, and recovery"
---

## Gateway database ownership

The Gateway process owns every OpenClaw database and its state. Other writers,
including the CLI, Doctor, cron, and plugin child processes, either go through the
Gateway or hold exclusive ownership while the Gateway is stopped. Stop the Gateway
before you run `openclaw doctor --fix` or restore a database against the same state
directory.

On Windows, path casing and extended-length prefixes do not create separate
owners. `undergoing offline maintenance` means another process holds the state.
`Internal state ownership error` means the current command lost its maintenance
scope; retry the command and report the error if it persists.

Code rules for database owners are in
[database code change rules](/reference/database-schemas/code-change-rules).

`openclaw database ownership status` skips the frozen SQLite snapshot when the
database and its journals exceed 64 MiB. To inspect ownership from an existing
consolidated backup, run `openclaw database preflight <path> --json`.

## Chat history projection recovery

If a session fails with `Active transcript bounded message page is incomplete`,
or a send after `/reset` reports `UNIQUE constraint failed` for
`session_transcript_active_events.message_position`, update OpenClaw and restart
the Gateway. Startup maintenance rebuilds the affected index from the durable chat
history and keeps stored events and healthy sessions. Restore cold-archived
sessions first; maintenance cannot rebuild their projection while archived.

## Integrity checks

Gateway startup, runtime opens, updates (including the Doctor pass an update runs),
and other automatic maintenance never run `PRAGMA integrity_check`,
`PRAGMA quick_check`, or a whole-file `PRAGMA foreign_key_check` on a live database.
SQLite reports corruption when it reads a damaged page. Whole-file checks run only
in an explicit `openclaw doctor` run, explicit verification, backups, and copies.
One exception: Doctor repair, including the pass inside an update, checks a store
already recorded as damaged before it clears the quarantine.

| When                                                     | Check                                                                                                                                                                                  |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Startup with a matching, recent clean-close seal         | Reuse the sealed facts. No scan.                                                                                                                                                       |
| Agent startup with a current schema and no reusable seal | SQLite WAL recovery, schema and ownership checks, and bounded header checks. No integrity or foreign-key scan.                                                                         |
| Startup that needs a schema or index repair              | Schema validation and repair. No integrity or quick check.                                                                                                                             |
| Ordinary open or reopen of a current schema              | Bounded admission. Full verification is recorded as `deferred` / `pending`; nothing schedules it.                                                                                      |
| Another live process already admitted the same file      | On Linux, macOS, and Windows, reuse that admission when PID, start time, and lease provenance (host, boot, platform, build, inode) match. Schema checks still run.                     |
| Automatic and update migrations                          | Targeted checks only, no whole-file scan.                                                                                                                                              |
| Explicit `openclaw doctor` before a migration or repair  | Whole-database quick check, full check of affected tables, and foreign-key, schema, and index checks. An agent schema version step checks only the schema catalog and declared tables. |
| `openclaw doctor --fix --full-integrity-check`           | Full integrity checks of every table and index during migration.                                                                                                                       |
| Explicit verification, Doctor recovery, and compaction   | Full checks before the database is accepted or rewritten.                                                                                                                              |

Bounded admission is not a full integrity verdict. Damaged pages that no request
has read can exist while the Gateway runs. Recorded corruption never receives
bounded admission and refuses later reads and writes until Doctor verifies and
clears it.

The migration default does not compare untouched indexes with their tables. An
index/table mismatch outside the migration scope needs `--full-integrity-check`.
See [migration integrity checks](https://github.com/openclaw/openclaw/blob/main/contributing/install/updating/implementation-background.md#migration-integrity-checks).

### Clean-close seals

A clean shutdown writes a `<database>.seal` file beside each database, for example
`openclaw.sqlite.seal`. The seal is written only after the last writer settles, a
`TRUNCATE` checkpoint completes, and the database closes. It records the admitted
schema and integrity facts, the time and kind of the last verification, and the
physical file metadata. It is reconstructible metadata, not database state or a
backup.

The next start reuses a seal only when all of these match:

- The JSON parses and its checksum matches.
- Device, inode, birthtime, byte size, modification time, and schema identity match
  the current file.
- WAL and rollback-journal files are absent or empty.
- The last full verification is no more than seven days old. Clean closes and seal
  reuse do not advance that time.
- The schema, admission policy, and SQLite compile features match. Runtime
  versions, SQLite version, and application version do not invalidate a seal.

The owner deletes the seal before the first write after admission. A crash, a
killed writer, an external file change, or restoring a different file prevents
reuse. Without a usable seal, a current schema takes bounded admission and full
verification stays owed until Doctor or explicit verification runs it.

A seal can miss silent corruption that preserves all compared metadata; the next
full verification catches it.

At admission, logs report why a seal was not reused:

| Reason              | Meaning                                                                                       |
| ------------------- | --------------------------------------------------------------------------------------------- |
| `no-proof`          | No seal was found.                                                                            |
| `malformed-proof`   | The seal did not parse or its checksum failed.                                                |
| `expired-proof`     | The last full verification is older than seven days.                                          |
| `file-mismatch`     | The file metadata changed.                                                                    |
| `journal-present`   | A WAL or rollback journal is not empty.                                                       |
| `feature-mismatch`  | SQLite compile features changed.                                                              |
| `schema-mismatch`   | The schema identity changed. Canonical SQL changes can cause this at the same schema version. |
| `policy-mismatch`   | The admission policy changed.                                                                 |
| `identity-mismatch` | A legacy seal's combined identity differs.                                                    |

An agent `active-leases` close receipt means another lease still blocks the
seal; it names the first blocking lease's ID, process ID, and kind. A `written`
receipt can follow once idle retained handles close.

### Version migrations keep full verification

An agent database version migration checks only the schema catalog and the tables
it declares, and keeps the file's last full-verification time; the seven-day limit
still runs from that check. A replaced file, a non-empty journal, a quick-only or
expired verification, a policy or feature change, a missing seal, or a same-version
repair leaves full verification owed. Damage in a table that a migration changes
without declaring stays unchecked until the next full verification.

### Startup on multi-agent hosts

Startup covers configured agents, existing databases of the reserved `openclaw`
and `crestodian` agents, and ACP session stores from `acp.defaultAgent`,
`acp.allowedAgents`, and ACP runtime aliases. Registered databases that no such
agent owns are skipped; use Doctor to inspect them.

Agent inspections share a five-second foreground wait. At most two databases open
at a time, and up to four agents prepare sessions at once. An agent that has not
finished is marked **degraded** while the Gateway serves healthy agents, and its
preparation continues in the background.

While an agent is preparing:

- HTTP requests receive `503 Service Unavailable` with `Retry-After: 1` and
  `Cache-Control: no-store`. Retry after that delay; the Gateway does not hold or
  replay the request.
- Session and agent write RPCs return a retryable startup-unavailable error. The
  reference Gateway client retries with the same request ID within its deadline.
  TUI and Control UI sends and new sessions use a five-minute startup budget.
- Operator `send` requests check admission even with only an `agentId`.
- Channel ingress and direct agent execution wait up to five minutes plus one
  minute per remaining two-agent inspection batch.
- Cron configuration and wake RPCs refuse the agent. Scheduled cron jobs stay
  queued and run when admission completes.
- Readiness lists pending stores in `agentDatabases` without failing the Gateway
  check. Confirmed database failures still fail readiness.

Missing or changed required indexes also defer the agent; the Gateway rebuilds
them atomically and logs their names. Lock contention and worker overload get
up to four attempts. If contention persists, the agent stays degraded: let competing
work finish and restart the Gateway. This does not need Doctor. Corruption,
incompatible schemas, and changed file identity are terminal.

Progress logs every 60 seconds (`agent database startup preparation still
running`) report `agentId`, `phase`, `elapsedMs`, and `phaseElapsedMs`; the
`publication-wait` phase also names `publishingAgentId`. The outcome is
`agent database recovered after background inspection and preparation` or
`agent database remains degraded`, with total `elapsedMs` and `phaseDurationsMs`. These are wall times
and do not prove corruption.

To act on a degraded agent, check `openclaw gateway call agents.list --json` or the
Gateway logs for the agent and reason. Follow that reason's repair guidance. Stop
the Gateway before you run `openclaw doctor --fix` or restore the database from a
verified backup, then restart.

Startup `database-readiness` diagnostics report `statePreflightMs` and
`agentPreflightMs` separately, and `stateSealCount` reports shared-state seal reuse.

Integrity-child timeout and incomplete-exit errors include `lastObservedPhase`:

| Value             | Last observation                                                          |
| ----------------- | ------------------------------------------------------------------------- |
| `starting`        | The parent has not received a child phase.                                |
| `opening`         | The child announced file-identity checks and a read-only open.            |
| `checking`        | The child announced the full integrity and foreign-key checks.            |
| `closing`         | The child announced connection cleanup after checking or an error.        |
| `result-received` | The parent received a final result and is waiting for the child to close. |

Slow asynchronous opens can report the wall times `integrityWorkerCheckMs`,
`integrityWorkerLifetimeMs`, and `integrityOutsideWorkerMs`; synchronous opens
report `integrityCheckSyncMs` and `integrityOutsideCheckMs`.

Startup errors containing `state lease heartbeat did not become ready` include
`phase=startup`, the trigger (`timeout` or `message`), and the observed status:
`status=starting` means readiness was still pending, `status=lost` means loss was
already recorded. `elapsedMs` is time since heartbeat startup; `timeoutMs` is the
wait budget, at most 60 seconds. The heartbeat proves ownership, not migration
progress: stop a stuck maintenance process before you retry Doctor.

Integrity and snapshot workers get a size-derived time budget (a 2 GiB database
gets 2,860 seconds). Timeout errors include the budget and source size.

### Snapshots and temporary copies

Snapshot capacity errors report the bytes needed, bytes available, and whether
the source has live WAL sidecars. Free space or move the cache, then retry; no
schema repair is needed.

Gateway maintenance hourly removes private snapshots idle for 15 minutes, and
older `sqlite-<hash>` and `openclaw-sqlite-readonly-v2-*` cache directories idle
for 24 hours. Copies without a lifetime token, unknown layouts, and updater-owned
temporary roots stay for you to inspect and remove offline. Primary databases and
backups are never removed.

### Quarantine and deletion holds

Quarantine decisions live in a separate `openclaw-quarantine.sqlite` store, so they
survive damage to the databases they describe. Do not delete it: it also proves that
shared state existed before.

Destructive Doctor session migrations refuse when the shared-state database is
missing but its SQLite sidecars remain. Restore the matching database before you
retry, and keep the sidecars intact.

A current-schema shared database that still contains the retired `cron_run_logs`
table needs `openclaw doctor --fix` before runtime can open it. Doctor imports that
history into `task_runs` rows with `runtime = 'cron'`. Run `openclaw doctor --fix`
during update maintenance to repair historical accounting or legacy payload fields.

`doctor --fix` restores configured, populated agent stores held after the missing
deletion-journal regression in these builds:

- Agent schema 24: `2026.9.7`, `2026.9.8`, `2026.9.9`, `2026.9.33`,
  `2026.10.1-beta.1`, `2026.10.1-beta.2`, and `2026.10.1`–`2026.10.4`.
- Agent schema 25: `2026.10.5-beta.1`–`2026.10.5-beta.4`.
- Agent schema 27: `2026.10.10-beta.1`.

Doctor first saves verified backups and names each restored store and backup
path. It also releases holds on the reserved `openclaw` and `crestodian` agents
when the store is healthy and no deletion row remains. Until repair succeeds,
startup degrades a held store with a warning naming `openclaw doctor --fix`. Other
holds keep their own recovery guidance.

## btrfs and NOCOW

On btrfs, copy-on-write can fragment SQLite stores and slow checkpoints and fsync.
New Linux SQLite stores request `chattr +C` on their directory before creation, so
database, WAL, and shared-memory files inherit NOCOW. Missing tooling or
permissions produce a warning; the database still opens. NOCOW trades btrfs data
checksums and compression for in-place writes; SQLite integrity checks still apply.

Doctor reports existing btrfs stores without NOCOW. Explicit
`openclaw doctor --fix` can rewrite them with the Gateway stopped. The repair needs:

- `lsattr` and `chattr` (`e2fsprogs`), `fuser` (`psmisc`), and `getfacl` and
  `setfacl` (`acl`).
- GNU `mv` with `--exchange` and `--no-copy`, and kernel and filesystem support for
  `RENAME_EXCHANGE`.
- Free space of at least twice the SQLite file size.

Doctor takes verified WAL-aware backups, copies the database and its `-wal`,
`-shm`, and `-journal` files into a NOCOW staging directory, and exchanges them
atomically after a hash check. Ownership, modes, and ACLs are preserved. The report
names the directory with the originals; keep it until the updated Gateway is
verified, and do not overwrite newer state with it. The rewritten database has a
new inode, so the next boot re-runs session validation once.

The official Debian trixie Docker image includes the tools. Older bookworm-based
images do not; recreate the container with a current image. Hosts without support
continue to update with the existing stores.

During a managed update (`OPENCLAW_UPDATE_IN_PROGRESS` is truthy), Doctor reports
stores without NOCOW, but `--fix` or `--repair` defers the rewrite unless the
updater also sets `OPENCLAW_DOCTOR_SQLITE_NOCOW_REPAIR=1`.

Refusals leave the original store in place:

- `store files are open (pids: …)` names the processes `fuser` reported.
- `fuser could not establish that all handles are closed` includes the inspection
  error. Check that `fuser` is installed and can read processes through `/proc`.
- Missing tools, insufficient space, an active Gateway, or failed verification skip
  the repair with a note.
- An uncertain exchange stops activation and names the retained recovery path.

## Planner statistics maintenance

Each 30-minute WAL maintenance pass refreshes SQLite planner statistics after a
successful checkpoint with `PRAGMA analysis_limit=1000; PRAGMA optimize=0x10002;`
(bounded `ANALYZE main` before SQLite 3.46). Contention skips to the next pass.
Records and schema versions do not change.

When a scheduled passive checkpoint takes at least 250 ms after worker admission,
the next delay is 20 times the elapsed time, bounded to 10–60 seconds, for every
connection sharing that database admission. The first write after idle schedules
the next checkpoint for the later of 10 seconds or the remaining delay, without
waiting for it. A fast tick restores the normal cadence. The periodic pass and
explicit checkpoints keep their own schedules.

A `slow SQLite worker delivery` warning can include `walCheckpointOverlapMs`: the
milliseconds the worker spent on WAL checkpoints while the request waited. A
worker can serve several databases, so the value does not name the checkpointed
database. It is omitted below half a millisecond.

For `state.lease.renew`, a `slow SQLite transaction hold` warning from a lease
heartbeat worker includes `leaseHeartbeatPhase`: `activation`,
`automatic-renewal`, or `explicit-renew`. It describes the slow write only, not
the lease owner or a lost lease.

## Historical import evidence

Doctor keeps historical columns as archival evidence when it migrates older
stores: `recovery_intent_json` (agent schema 24), `historicalProfileSnapshotJson`
(shared schema 22), and `repository_preparation` (shared schema 21). Runtime never
uses them. The PostgreSQL port refuses stores with these columns, even NULL-only
ones: keep those stores on SQLite, and do not drop the evidence or edit schema
markers to force a port.

## Troubleshooting

SQLite errors from read-only workers and integrity checks append Node `code` and
SQLite `errcode` values when available. Report the full code suffix. A generic
`disk I/O error` or `SQLITE_IOERR` (`errcode=10`) alone does not prove the disk is
full. For run errors that name the Gateway state database, see
[storage failure troubleshooting](/gateway/troubleshooting#agent-run-failed-with-a-storage-error).

### A migrated agent remains unavailable with a serialization error

`DataCloneError` or `Cannot serialize catalog.read request field input.env` during
agent preparation is a worker request problem, not a failed migration. Update
OpenClaw and restart the Gateway; repeating `doctor --fix` does not help. Keep the
operation and field names when reporting it, but not environment values or
credentials.

### The state database is busy

Wait for the other OpenClaw process to finish its database work, then retry.
`state-lifecycle` contention normally clears after startup, a write, or maintenance
finishes. `gateway-lifecycle` protects a running Gateway's ownership, and
`state-handles` protects open connections; both can stay held while the Gateway
runs.

If contention persists, run `openclaw gateway status` with the same profile and
state-directory settings, and look for other OpenClaw processes using that state
directory. Stop the blocking Gateway through its service manager or original
terminal before an operation that needs exclusive access. Prefer plain status:
`--deep` adds a database preflight. Doctor also needs state coordination and can
fail with the same contention.

### Database paths cannot be compared

`Cannot determine whether database paths alias` means OpenClaw could not safely
compare paths that do not exist yet. Check permission to create and remove entries
under the nearest existing parent directory, then retry. Each missing path suffix
can be at most 8,192 UTF-16 code units; simplify unusually long paths.

<a id="a-mount-probe-times-out-while-opening-a-local-database" />

### A mount check times out while opening a local database

On macOS, OpenClaw can confirm APFS with native filesystem inspection after mount
enumeration times out, and then keeps WAL enabled. Unknown filesystems, failed
inspection, and aliased paths use rollback-journal mode. Network and cross-VM
filesystem rules still apply, including the refusal to write through SSHFS.

### A legacy Workshop index prevents shared-state reads

The `legacy-workshop-review-index` error needs `openclaw doctor --fix`. Doctor
repairs the known index, keeps review rows and schema markers, and continues its
normal migration. Unrecognized damage and newer databases are refused. With
OpenClaw 2026.9.4, run Doctor before you retry `openclaw update`: the installed
updater checks database integrity before it launches the target version.

### The shared-state WAL keeps growing

`openclaw status --deep` and Doctor show a **SQLite WAL** warning after two
consecutive blocked checkpoints, or after one when the WAL exceeds both twice the
database size and 64 MiB. Checkpoint errors warn at once. A later complete
checkpoint clears the warning; a large WAL alone does not mean a checkpoint is
blocked. Maintenance runs about every 30 minutes, so the warning is absent before
the first observation and resets when the Gateway restarts.

The warning shows WAL and database sizes, checkpointed and total frames, the last
complete checkpoint, the blocked count, and up to eight tracked active readers. An
empty reader list means the blocker is untracked or in another process. SQLite
can report `busy=0` for an incomplete PASSIVE checkpoint; fewer checkpointed than
total frames still counts as blocked.

If the warning persists, capture `openclaw status --deep` output and run
`openclaw gateway restart`. Report the captured output if the warning returns. Do
not delete the WAL: it can contain committed data that is not yet in the main file.

### Doctor reports orphan session windows

If `foreign_key_check` names `session_windows` that reference missing
`session_nodes`, stop the Gateway, run `openclaw doctor --fix`, and restart after
the repair. Doctor saves a WAL-aware copy in a private
`openclaw-session-window-recovery-*` directory beside the database, then removes
only windows whose node is absent, with their transcript records and search
entries. The report shows the backup path and the removed-window count. Doctor
refuses unrelated foreign-key violations and rolls back if the repair fails. If
Doctor still cannot repair the database, preserve the database and WAL and restore
a verified backup. Keep the backup private.

An agent schema migration that validates `session_windows` runs the same repair
on every path, including Gateway startup and update, so orphan windows no longer
block startup. It saves the same backup and logs its path and the removed-window
count as a warning.

### Doctor reports orphan task delivery rows

If `foreign_key_check` names `task_delivery_state` that references `task_runs`,
stop the Gateway and run `openclaw doctor --fix`. Doctor repairs this when the
database is otherwise intact and has no unrelated foreign-key violations or
unrecognized delivery-table schema. Before it removes orphan rows, it writes a
private `openclaw-task-delivery-recovery-*` directory beside the shared database:

- `database.sqlite`: the database before repair, including the orphan rows.
- `orphan-rows.jsonl`: the original delivery payloads, with integers as decimal
  strings.
- `manifest.json`: file hashes, row count, and preservation metadata.

Doctor does not create tasks or replay deliveries. A manifest proves preservation,
not that the repair committed; rerun Doctor to verify. Keep these files private:
they can contain delivery destinations and other user data. Keep them until the
updated Gateway is verified, and do not overwrite newer state with this copy.

### Workboard orphaned card rows

With the Gateway stopped and Workboard enabled, `openclaw doctor --fix` backs up the
Workboard SQLite database, including committed WAL data, then removes only
supported child rows whose card is missing. Doctor prints the backup path and
refuses repair if the database also has unrelated foreign-key violations.

### Why you cannot go back after updating to 2026.7.2

Every release through `v2026.7.1` used agent schema 1 and state schema 1. The
2026.7.2 release train (starting with `v2026.7.2-beta.1`) migrates your databases
forward on first start. The migration is one-way. An older build refuses to start
with a `newer schema version` error that names the build that owns the database.
The updater checks the schema-1 contract before activation, including for local
package tarballs, and refuses an incompatible target.

Downgrading the binary never downgrades the data. Use the managed recovery path
or restore the verified pre-update backup with its matching release. Keep
migration recovery originals until you have verified the upgrade; they do not
replace a complete backup. See [Downgrade](/install/updating#downgrade).

### The Gateway refuses to start with a newer schema version error

A newer OpenClaw build wrote your databases, and the running build is older. The
error names the refusing install (release version, commit, and install root), the
schema it supports, and the schema it found.

Act on the install root, not the version string: two installs can both report
`2026.7.2` and disagree. Check `npm view openclaw dist-tags` before you reinstall;
the schema you need can be on `beta`, not `latest`. A linked source checkout reports
the commit from its last `dist/` build; run `pnpm build` if that identity is unknown.

Open the database with a build that supports its schema, point the older build at
a separate `OPENCLAW_STATE_DIR`, or restore the backup that matches the older build.
`doctor --fix` cannot repair a newer schema, and the refusal leaves the database and
its sidecars unchanged. Do not edit the database to silence the error.

On macOS, `openclaw doctor --fix` also checks the running Gateway LaunchAgent. If it
uses the same profile, config file, and state database, the refusal ends with the
command for the Gateway's own CLI, for example
`Run: /path/to/node /path/to/openclaw.mjs doctor --fix`.

`Config health-state write failed` reports the first failed health-fingerprint
write for a database in the current process. Identical repeats are suppressed; the
underlying database error still needs a fix.

### A database is quarantined after integrity verification failed

A recorded corruption refusal makes opens fail fast. Waiting does not clear it.
Stop the Gateway, restore the database from a backup or repair it, then run
`openclaw doctor --fix` to verify the database and clear the quarantine record. If
Doctor reports that it cannot clear the record, rerun it until it reports clean.

A corrupt agent database disables only that agent; readiness fails if it cannot
be isolated (the default agent). Update canaries and `openclaw update migrate`
refuse. Stop the Gateway, back up the files, and run
`openclaw doctor --session-sqlite recover --session-sqlite-agent <id>`.
See [SQLite maintenance](/cli/doctor/sqlite-maintenance).

A corrupt shared `openclaw.sqlite` deliberately stops startup (exit 78): run
`openclaw doctor --fix` for index-only damage, otherwise restore
with `openclaw backup restore <archive> --target <dir>`.

`openclaw doctor --fix` repairs index-only corruption in shared-state and agent
databases when every `integrity_check` finding names missing, non-unique, or
miscounted index entries. Doctor verifies table data without the damaged indexes,
saves the database in an `openclaw-index-recovery-*` directory beside it, runs
`REINDEX`, and prints the backup path and the rebuilt indexes. Page or b-tree
damage and unreadable table data are refused: preserve the database and its WAL,
then restore a verified backup or use SQLite recovery.

Doctor also repairs FTS5-only `malformed inverted index` findings on canonical
agent search tables. A Node upgrade or downgrade can change SQLite's `unicode61`
tokenization (for example, U+FFFE in SQLite 3.54) and leave the derived index
incompatible with intact content. Startup does not detect this; searches fail with
a SQLite error. Stop the Gateway, run `openclaw doctor --fix` with the Node version
that will run the Gateway, then restart. Update snapshots and backups copy such
databases unchanged and do not repair them.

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
`schema_meta.schema_version`, or the config writer stamp. Editing those markers does
not restore the older data format.

Follow [Downgrade](/install/updating#downgrade) for the managed rollback path,
retained-originals limits, and restoring a verified pre-update backup. A complete
recovery point includes the matching package, config, shared state, and every agent
database. Keep writers stopped while you activate restored state.

### Client credential cutover rollback

Before shared state schema 29, client private identities, cached tokens, and native
socket material live in the shared database. A rollback to that format restores
the pre-upgrade shared database with those tables. The older app ignores
`client/credentials.sqlite`; do not copy its newer rows back. Credentials issued
between upgrade and rollback are lost, and affected clients must pair again.

On the next upgrade, Doctor rebuilds local credentials from the restored shared
source. Older native clients refuse retired shared credential tables; update the
app instead of lowering schema markers. WAL-mode independent credential sources
need the previous release's export or restore workflow.

### Example: state schema 21 to 20

Schema 21 derives meeting-transcript selectors and delivery-retention columns from
canonical JSON. A schema-20 writer can change that JSON without updating the
derived columns, so a package-only downgrade is unsafe and older builds refuse the
migrated database.

Stop writers and restore the verified pre-migration backup with its matching build.
Keep the migrated database separately until recovery is verified. Restoring the
backup loses captures and delivery-state changes recorded after that backup and
does not undo messages already sent. Never lower schema markers, drop the new
columns, or copy individual tables between the two databases.
