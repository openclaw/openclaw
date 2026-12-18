---
summary: "The session.maintenance keys, disk-budget cleanup tiers, cron run retention, and the SQLite downgrade path"
read_when:
  - "Tuning the per-agent session disk budget or retention cutoffs"
  - "Running openclaw sessions cleanup, or downgrading after the SQLite flip"
title: "Store maintenance and retention"
---

## Store maintenance and disk controls

`session.maintenance` controls automatic maintenance for SQLite session rows, SQLite transcript rows, archive artifacts, and trajectory sidecars:

| Key                      | Default               | Notes                                                                                                            |
| ------------------------ | --------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `mode`                   | `"enforce"`           | or `"warn"` (report age, count, and disk-budget policies without applying them)                                  |
| `pruneAfter`             | `"30d"`               | stale-entry age cutoff                                                                                           |
| `archiveDashboardAfter`  | `"7d"`                | dashboard archiving cutoff; `false` or `0` disables only this trigger                                            |
| `maxEntries`             | `5000`                | cap on unarchived session rows when protection permits                                                           |
| `preserveRecent`         | disabled              | inactivity window protecting interactive sessions and their history generations; `false` disables                |
| `resetArchiveRetention`  | keep (no age cutoff)  | age cutoff for `*.reset.*`/`*.deleted.*` transcript archives; a duration opts into deletion                      |
| `maxDiskBytes`           | `10gb`                | per-agent sessions disk budget; `false`, `0`, or `"0"` disables                                                  |
| `highWaterBytes`         | 80% of `maxDiskBytes` | target after cleanup; zero-resolving values use the default, and negatives are invalid                           |
| `trajectoryArchiveGuard` | `false`               | preserve unacknowledged SQLite trajectory archives under age, size, and rolling-window pressure                  |
| `trajectoryMaxAge`       | `14d`                 | maximum age of logical trajectory runs on SQLite and incognito stores; older runs are swept with the byte budget |
| `trajectoryMaxBytes`     | 512 MiB               | per-agent budget for logical, uncompressed trajectory event bytes                                                |
| `coldStorage.enabled`    | `true`                | move eligible inactive transcript payloads to compressed JSONL files in a background worker                      |
| `coldStorage.afterDays`  | `30`                  | positive integer inactivity cutoff in days for cold storage                                                      |

The Gateway applies configured reset/deletion archive expiry at startup and once
per minute, independently of cron and cold storage. `mode: "warn"` and disabled
archive retention preserve these archives from age-based deletion. Live references
and pending publication protect both the canonical archive and its derived file.

Reset boundaries start a fresh history window without deleting earlier transcript rows. When session rollover advances the live `sessionKey -> sessionId` mapping, the previous SQLite session, transcript, trajectory, and search rows also remain; ordinary entry and session lists show only the live mapping. Retained reset history is bounded by the disk budget, not by `resetArchiveRetention`, which only ages archive artifacts. Explicit deletion of a transcript that is not already in a cold file is different: it stores and verifies the compressed transcript archive in SQLite in the same transaction that removes the deleted session's rows. It then publishes, syncs, and reads back the derived `*.jsonl.deleted.<timestamp>.zst` file before reporting success when zstd is available.

For a transcript already stored in a cold file, explicit deletion removes the
SQLite session and transcript rows without reading the cold file or producing a
separate deletion archive. The original cold files remain under the owning
store's reset custody; ordinary archive expiry and disk-budget pruning do not
remove them.

If an archive file export fails after deletion commits, its stored archive
remains in SQLite for retry. Starting a new session or continuing an existing
conversation does not retry another session's failed export. After resolving
the file error, retry the deletion to publish the retained archive, even if
the deleted session is already absent.

Archive admission allows at most 128 outstanding claims. Archive and transcript
reconciliation tasks request retirement after three minutes. Their FIFO slots,
database leases, and temporary files remain owned until the worker physically
exits. If retirement is still pending after five seconds, a Gateway running under
a verified native service can request a fresh-process restart. A second recovery
within five minutes is report-only; unmanaged or unsupported deployments are
always report-only. If archiving reports overload, let pending work finish before
retrying. If it remains stuck without automatic recovery, restart through the
service owner before retrying.

Archiving a session changes its visibility and retention metadata while keeping
its transcript rows in SQLite. Converting reclaimed history to a transcript
archive replaces those rows with a compressed transcript blob in SQLite's
`session_transcript_archives` table and a derived JSONL file in the sessions
directory. The compressed payload therefore still occupies database space; the
file is not its only copy. Runtimes without zstd support write plain JSONL
reset/deletion archives. [Cold transcript storage](/reference/session-management-compaction/maintenance#cold-transcript-storage)
moves inactive transcript payloads entirely out of SQLite; `pruneAfter`
controls session retention, and `resetArchiveRetention` controls reset/deletion
archive deletion.

`maxDiskBytes` enforcement uses physical bytes: the per-agent SQLite main file, its `-wal` file, and counted files in the agent sessions directory. It never estimates row JSON sizes or subtracts logical row sizes from that total. This is a cleanup budget, not a guaranteed physical ceiling: protected history and database pages that cannot yet be reclaimed can keep usage above the target.

Gateway model-run check sessions (keys matching `agent:*:explicit:model-run-<uuid>`) get a separate, fixed `24h` retention. This pruning is pressure-gated: it only runs when session-entry maintenance/cap pressure is reached, and only before the global stale-entry cleanup/cap step. Other explicit sessions do not use this retention.

When combined physical usage exceeds `maxDiskBytes`, `mode: "enforce"` first reclaims checkpointable database space, then removes the oldest retained reset/delete archives. If usage is still above `highWaterBytes`, it walks historical SQLite sessions by `sessions.updated_at`, oldest first. Current, previous, checkpoint, route, and admitted-run references protect history. A cron job’s accounting links alone do not protect its own older generations; references from other sessions still do. Cleanup transactionally archives each victim and removes its transcript, trajectory, and search rows, then publishes and verifies the archive file. Trajectory-only history also qualifies. If those tiers are insufficient, cleanup permanently deletes the oldest sessions whose recorded archive reason is `active-session-cap`. Manual, legacy, age-retention, stale-dashboard, and recovery archives protect every history generation. Cleanup rechecks entry identity and admission references at deletion time, remeasures physical usage after each victim, and stops at `highWaterBytes`.

Committed writes and deletion first land in the WAL. Cleanup tries to truncate it without waiting for readers. If truncation is blocked, cleanup can proceed after a PASSIVE checkpoint copies every observed WAL frame to the main database; a partial checkpoint still defers cleanup. Incremental vacuum returns eligible free tail pages from the main file. Retained WAL bytes and pages that are not yet reclaimable remain counted on the next physical measurement. `mode: "warn"` reports the current physical overage without checkpointing, writing an archive, or deleting rows.

For a full file rewrite after substantial cleanup, use Doctor's offline
[`--session-sqlite compact` mode](/cli/doctor/sqlite-maintenance#session-sqlite-migration).
It checkpoints the WAL and runs `VACUUM`; it does not select additional history
for deletion or replace conversation content with summaries. See
[testing cleanup on a copy](/cli/sessions#test-cleanup-on-a-copy) before changing
retention on a large installation.

Run maintenance on demand:

```bash
openclaw sessions cleanup --dry-run
openclaw sessions cleanup --enforce
```

`maxEntries` counts unarchived session rows; archived rows do not consume the cap. Cleanup archives the oldest eligible ordinary sessions until the unarchived total reaches `maxEntries` or no eligible victims remain. Pinned sessions, active or admitted work, model-locked sessions, and durable external conversation pointers such as group sessions and thread-scoped chat sessions remain protected, so protected rows can keep the unarchived total above the cap. Synthetic runtime entries (cron, hooks, heartbeat, ACP, sub-agents) remain disposable and can still be removed once they exceed the configured age, count, or disk budget. The exception is a sub-agent session whose run is still running or whose completion is still owed to its requester: it stays protected until the requester settles that completion, even after the child's own cleanup has finished. Isolated cron runs use a separate `cron.sessionRetention` control, independent of model-run check retention.

Every new archive records a structured reason automatically. Explicit archive actions record `manual`; count-cap and stale-dashboard maintenance record their respective causes; `pruneAfter` archives eligible durable sessions with `age-retention` while deleting disposable automation; recovery archives record `restart-recovery`. The Control UI renders a human-readable explanation. Missing or unrecognized reasons are treated as protected legacy state rather than inferred.

`--dry-run` previews the unarchived-row cap and identifies the unprotected rows that would satisfy it; `--enforce` applies that cleanup immediately but does not remove protection. To reduce protected history, unarchive, unpin, wait for active work to finish, or explicitly delete sessions you no longer want to retain.

Normal Gateway writes flow through the session accessor, which serializes per-agent SQLite mutations through the runtime writer path. Runtime code should prefer the accessor helpers in `src/config/sessions/session-accessor.ts`; legacy `sessions.json` helpers are migration and offline-maintenance tools. When a Gateway is reachable, non-dry-run `openclaw sessions cleanup` and `openclaw agents delete` delegate store mutations to the Gateway so cleanup joins the same writer queue; `--store <path>` is the explicit offline repair path for a selected legacy store and always stays local (as does `--dry-run`). `maxEntries` cleanup is batched for production-sized stores, so the unarchived population may briefly exceed the configured cap before the next high-water cleanup rewrites it down. Reads never prune or cap entries during Gateway startup. Ordinary entry writes arm a coalesced background pass at the next age boundary, with a 30-minute periodic recheck while that database connection remains open, so retention can run without further traffic. Unchanged age/count facts let writes skip maintenance candidate scans. `openclaw sessions cleanup --enforce` applies the cap immediately and prunes old unreferenced legacy transcript, checkpoint, and trajectory artifacts even with no disk budget configured.

Background plans prepare outside the writer transaction, then recheck selected rows,
transcript versions, and session protection before committing. Unrelated writes do
not cancel the plan. Conflicting inputs receive at most three immediate planning
attempts before maintenance pauses until a later write; settled refusals retain the
worker connection. Retention policies and stored data formats are unchanged.

Automatic age retention scans at most 64 candidates per pass and releases the
writer queue between settled passes. It finishes the age scan before applying
the session-count cap, including when protected entries fill a page. Large
backlogs therefore converge through several bounded passes while foreground
writes can proceed between them. Each scan keeps its original age cutoff;
newly due entries retain their deadline for the next scan. Explicit cleanup
remains exhaustive.

OpenClaw no longer creates automatic `sessions.json.bak.*` rotation backups during Gateway writes. The current schema rejects the legacy `session.maintenance.rotateBytes` key, and `openclaw doctor --fix` removes it from older configs.

Migration recovery originals and exact pre-Doctor recovery files are separate
from ordinary session retention: they are excluded from the live session disk
budget and have no automatic expiration. After verifying the upgrade, use
`openclaw update cleanup --dry-run` to inspect them online. Explicit offline
[update cleanup](/cli/update#update-cleanup) can retire verified originals
without removing current SQLite history; exclusion from the disk budget is not
deletion authority.

Transcript mutations pass through the session accessor and SQLite writer queue.
Each mutation verifies the active run's durable writer claim inside its commit
transaction, so a superseded run cannot write to the transcript.

Plugin lifecycle cleanup selects old matching sessions from metadata before
loading their entries and saved snapshots. It plans orphaned transcript windows
in pages, releasing the read transaction between pages. Deletion still rechecks
current references, the selected entries, transcript snapshots, and live lifecycle
authority after archive preparation. Updates need no migration for this planning
change; retention and archive durability are unchanged.

### Trajectory retention

Set `session.maintenance.trajectoryMaxAge` to a duration such as `"3d"` or
`"12h"` to change the maximum age of logical trajectory runs (default `14d`), and
`session.maintenance.trajectoryMaxBytes` to a positive byte count or a size string
such as `"2gb"` to change the per-agent budget. The budget counts logical,
uncompressed trajectory event bytes, not physical SQLite or WAL usage. It
applies separately to durable and incognito trajectory storage, independently of
`maxDiskBytes` and the session maintenance `mode`.

Each storage path enforces both values itself. SQLite-backed agent stores apply
them in the SQLite trajectory retention sweep; incognito trajectory storage
applies them in the session memory actor when an append happens. PostgreSQL
agent stores accept both settings but keep their existing retention behavior,
because neither the SQLite sweep nor the session memory actor runs there. A
per-session rolling runtime window still bounds the live capture.

When retention runs, it removes older eligible runs first and protects the
session being written. This is a cleanup target, not a hard ceiling: a shorter
cutoff cannot make an idle store sweep early, and archive and session
protections still apply. Durable cleanup runs in the background on the existing
sweep cadence; incognito cleanup runs on append. The cutoff is read from the
published config on each eligible append, so a changed value reaches existing
recorders too: the next eligible append schedules a sweep with the new cutoff
once the Gateway applies the config change.

### Cold transcript storage

Cold storage is enabled by default after 30 inactive days. It keeps older
transcript payloads in compressed `.jsonl.zst` files while retaining their
session identities in SQLite. These are the defaults:

```json5
{
  session: {
    maintenance: {
      coldStorage: { enabled: true, afterDays: 30 },
    },
  },
}
```

Both current and historical transcript windows can qualify once their activity
is older than `afterDays`. Recent activity or a running status on the logical
session protects its current window; historical windows use their own activity
and running status. Recovery ownership, actual run admissions, and explicit
history references such as checkpoints continue to protect the required
windows. Archiving, pinning, or unpinning a session by itself preserves its last
activity time. Restoring the session to the active list refreshes that time.
The Gateway checks at startup and once a minute, running
background batches with work budgets of 128 transcripts and 64 MiB without
requiring a new message. Changes to these settings apply to future work without
restarting the Gateway; turning the feature off does not discard or strand
existing cold history.

When the Gateway stops or restarts, cold storage cancels pending preparation
and stops starting new archive transactions. A transaction already authorized
to commit finishes before the database closes. When the Gateway has a spawn
broker, it starts SQLite preparation children through the broker so that
starting a child does not block the Gateway main thread.

`coldStorage.enabled` is a separate, default-on policy. It runs even when
`session.maintenance.mode` is `warn`; that mode controls age, count, and
disk-budget cleanup. Disable `coldStorage.enabled` to stop future extraction.

Bounded chat history pages and initial message subscriptions use navigation rows
in SQLite to read the selected archive chunks. Older archives awaiting navigation
backfill still restore on these reads. Bulk `sessions.preview` requests keep payloads archived
and return an explicit `cold` status so menu prewarming cannot refill the database.
Session lists also keep cold payloads archived. When transcript title fields are
not already cached, lists use session metadata and omit last-message previews
until the history is restored.
Low-level synchronous transcript APIs instead return a
restore-required error while a transcript is cold; their callers must await
asynchronous restoration first. Storage and usage inventory can count cold
transcripts without restoring them. Usage refreshes and exact-range reports read
verified archive chunks directly when existing rollups cannot answer the request;
they keep transcript payloads cold and store results in the existing usage cache.
Full raw-transcript reads, restore, and explicit integrity verification read and
verify every archive chunk. Exact event matching and latest-assistant reads scan
newest-first; message-presence reads do the same. Each selective read verifies
the chunk manifest and fully verifies every chunk it visits, then stops when its
match is established. It may return without checking older chunks; a selective
hit does not certify the untouched archive. Active matching uses the retained
SQLite index and active projections when present. Legacy archives without the hot
projection validate their archived index and active records, scanning all chunks;
stale or unclassified projections still use restoration and reconciliation. Repeated
reads decompress only visited chunks rather than keeping their payloads resident.
Conversation writes, model-context reads, and activity-summary generation can restore the transcript.
Archive/unarchive notifications check recap freshness before loading a transcript;
a current recap does not trigger restoration. New activity and terminal runs still
request recap work.
Text search excludes cold transcript contents and
reports how many archived transcripts it excluded; restored transcripts become
searchable again. Doctor's canonical session-key repair restores affected cold
generations through their physical store owner before copying or archiving history,
including keys retained from a renamed agent. Archive verification failures preserve
the cold history and stop that repair. Other imports and cross-store repairs require
restoration before copying history.

After restoration, the running Gateway keeps that transcript hot for 24 hours
to avoid repeatedly extracting recently viewed history. This cooldown is local
to the process and resets when it restarts. Large transcript windows use ordered,
independently checksummed chunks. Each uncompressed JSONL file, including its
restoration metadata, is bounded to 64 MiB. Reads and restores process one chunk
at a time; the window leaves SQLite only after every chunk is durable and verified.
Restore preparation verifies the chunk manifest and compressed hashes, then decodes
and prepares each bounded batch before writer admission. Restoration retains the
navigation rows and reuses their metadata, committing at most 256 archive records
per transaction. Other sessions can write between batches. The cold marker remains
until every record and chunk total is verified and committed, so readers continue
using the complete archive. An interruption leaves the session cold; retrying
replays the archive and rebuilds its search rows. Restore requests share the
existing archive-worker queue across agent stores.
One large window can exceed the normal background byte budget because its archive
publication is atomic. Payload and search cleanup release the writer between
units of at most 256 rows; embedded archive cleanup releases it after each chunk.
Queued foreground writes can run between units. Interrupted cleanup resumes from
the existing cold marker, and restoration cancels further cleanup.

Selection reads window metadata and transcript endpoints. The worker checks event sizes
only when preparation reaches that window within the pass's byte budget, outside the
batch selection transaction. Commit protection reads selected window owners and
cross-generation references; unrelated canonical entries stay encoded.
Cross-generation references are the previous session and compaction checkpoints.
Usage-family lineage only groups usage reports, which read cold history, so idle
past runs of an active rotating session (such as a frequent cron job) can cool.

Before building an archive, the worker checks the largest original event. An event above
64 MiB skips envelope preparation and leaves the transcript in SQLite, while
the batch continues with later candidates. The warning includes the session ID
and a lower bound on the envelope bytes. Oversized rejections have a process-local
24-hour cooldown to avoid repeated size checks and warnings; after a restart,
the worker checks the stored byte counts again without unpacking known-oversized
events. An event whose encoded envelope and restore metadata cannot fit one chunk
also stays in SQLite. Existing single-file archives remain readable unchanged.

The worker encodes and compresses chunks inside a read snapshot. It buffers up
to 64 MiB of compressed chunks and closes the snapshot before verifying and
publishing them. If a window exceeds that buffer, the worker publishes the
buffered chunks and each remaining chunk in order inside the snapshot. A
guarded writer transaction revalidates the session before recording its archive
location. Readers then use the complete archive while
background cleanup clears the retained navigation rows' payloads and search index.
The archive preserves the original serialized events and their restore
metadata. A failed or interrupted preparation leaves the SQLite transcript
intact. A file published before an uncommitted transaction may remain as an
unreferenced archive.

Cold archives in the agent's `cold/` session artifact directory are authoritative
history. Reset and deletion retention rules and ordinary disk-budget pruning
leave them intact. Files remain after restore so a backup can finish capturing
its original snapshot. Total disk use may grow even as the working database shrinks.

Cold maintenance reclaims free SQLite pages even when no transcripts need archiving.
When the host reports I/O pressure, a scheduled sweep leaves otherwise idle stores'
free pages for a later sweep. On Linux, this includes high Btrfs metadata
reservations on the volume that holds the state directory. A new manual run
still attempts reclamation.
After one second per store it stops starting new reclamation units. Later sweeps
resume the work. Queued foreground writes take priority between units. A commit
or checkpoint already in progress can still delay a write, and readers can delay
reclamation.
Use Doctor's offline `compact` operation when a full rewrite is needed.

If any archive chunk is missing or its recorded size or hash does not match, reading
or restoring that transcript fails explicitly. OpenClaw does not substitute an
empty transcript. Restore the matching file from a backup, or restore a
complete supported database backup; a checksum cannot reconstruct deleted
bytes. Keep independent backups before enabling extraction.

An update that does not need transcript contents can succeed while an archive
is missing. It preserves the cold reference; updating the package does not
recover the missing history.

Supported backup commands for full archives, SQLite snapshots, and Git backups embed
verified cold payloads in their private database copies. Their restored
databases are self-contained and do not require the original archive directory.
With cold storage enabled, background maintenance moves those embedded
compressed payloads back to verified archive files, allowing their database
space to be reclaimed. This does not unpack the transcript into event rows.
Settings reports these moves separately from newly archived transcripts.
Direct database replication needs the `cold/` files as well; see
[backing up cold transcripts](/install/backups#cold-transcript-backups).

Cold storage began with [agent schema 20](/reference/database-schemas/agent-schema-history#cold-transcript-storage);
chunked windows require [agent schema 37](/reference/database-schemas/agent-schema-history#agent-schema-37).
The forward migration adds an empty chunk table without rewriting existing
transcript or archive rows. PostgreSQL agent stores use the same chunk contract.
Use the supported update path and a verified pre-upgrade backup. An older
build must not open a database after cold payloads have moved out of its event
table, so lowering the schema marker is not a downgrade procedure.

### Detach archived chats

`session.maintenance.coldStorage.detachArchivedAfterDays` is unset by default. Set
it to a positive integer to remove old archived chats from the online session
catalog in both `warn` and `enforce` mode, while keeping their compressed
transcripts on disk. Only chats with every owned transcript window already
file-backed qualify. The clock starts at the newest of the archive timestamp,
last session or window activity, and original cold-archive creation across all
owned windows. Moving an embedded archive to a file does not restart the age
threshold. Active,
pinned, or referenced sessions stay online. Storage status reports a SQL-only
eligibility preview for a bounded batch. It does not verify on-disk files,
count every candidate, or guarantee detachment.

OpenClaw verifies the transcript files and writes a detached-session manifest
next to them in `cold/` before removing the database rows. Detached chats no
longer appear in lists, history, or search and cannot be restored online. This
reduces the live database footprint, not the space used by transcript files.
A full-state backup preserves detached manifests and chunks inside its state
roots. Database-only SQLite snapshots and Git backups omit them because they
are no longer referenced by the database.

### Downgrading After The SQLite Flip

Stop the Gateway and back up its state. Using the current SQLite-capable OpenClaw
version, restore archived legacy session stores and transcript artifacts before
starting an older file-backed version:

```bash
openclaw doctor --session-sqlite restore --session-sqlite-all-agents
```

The migration archives imported hot transcript JSONL files and verified, fully
covered legacy `sessions.json` stores in `session-sqlite-import-archive/`.
Legacy stores with incomplete coverage or blocking migration issues remain in
place. Older file-backed runtimes need both `sessions.json` and the artifacts
referenced by its `sessionFile` paths at their original locations before startup.

Restore uses migration manifests, moves only recorded archived artifacts whose
original paths are missing, reports conflicts rather than overwriting existing
files, and leaves the SQLite database in place for forward recovery.

Originals retired by `openclaw update cleanup` can no longer be restored from
the migration archive. Restore reports intentional disposal or pending cleanup
instead of treating either as an unexpectedly missing file. An independent
backup containing the legacy artifacts is required if you need them after
disposal; see [Pre-update backups](/install/updating#before-updating-create-a-verified-backup).

Restore does not export changes made only in SQLite after migration. Sessions
created after the SQLite flip are SQLite-only and will not appear to an older
file-backed runtime. If you re-upgrade after a downgrade, run the Doctor
inspection and validation sequence again so OpenClaw can verify restored legacy
artifacts before importing.

## Cron sessions and run logs

Isolated cron runs create their own session entries/transcripts with dedicated retention:

- `cron.sessionRetention` (default `"24h"`) prunes old isolated cron run sessions from the store; `false` or a zero duration such as `"0h"` disables.
- Terminal run history is retained for 7 days (`lost` rows for 24 hours), with the newest 2000 rows per job and history class enforced as an additional ceiling.

Exact cron run rows retain only their own session-id lineage while sharing the
base job's usage-family key. The Gateway's seven-day session-registry sweep reads
and prunes run rows in small batches, so older rows containing oversized inherited
family lists can expire without loading the entire store into memory. Existing
rows are not rewritten; active-work protections and transcript archival still apply.

When cron force-creates a new isolated run session, it sanitizes the previous `cron:<jobId>` session entry before writing the new row: it carries safe preferences (thinking/fast/verbose/reasoning settings, labels, display name) and explicit user-selected model/auth overrides, but drops ambient conversation context (channel/group routing, send/queue policy, elevation, origin, ACP runtime binding) so a fresh isolated run cannot inherit stale delivery or runtime authority from an older run.
