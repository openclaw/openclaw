---
summary: "Per-agent database schema versions, their changes, and their first releases"
read_when:
  - "Looking up which release first shipped an agent schema version"
  - "Planning the creator namespace or participant identity migration"
title: "Agent schema history"
---

## Agent schema history

**Published in** names the first stable release with each change, or the first beta when no stable release has it. `Unreleased` means neither. Before an upgrade, read the target release's version of this page: your installed `openclaw update --dry-run` does not show the target's migrations.

| Version | Change                                                     | Published in  |
| ------- | ---------------------------------------------------------- | ------------- |
| 1       | Initial per-agent store                                    | `v2026.6.1`   |
| 2       | Memory index identity                                      | `v2026.8.1`   |
| 4       | Sessions and transcripts moved into SQLite                 | `v2026.8.1`   |
| 5-6     | Session lifecycle state                                    | `v2026.8.1`   |
| 7       | Per-session status                                         | `v2026.8.1`   |
| 8       | Transcript provenance                                      | `v2026.8.1`   |
| 9       | `STRICT` tables                                            | `v2026.8.1`   |
| 10      | Active transcript paths                                    | `v2026.8.1`   |
| 11      | Deliveries, conversation addresses, and heartbeat outcomes | `v2026.8.1`   |
| 12      | ACP parent-stream events                                   | `v2026.8.1`   |
| 13      | Transcript rewrite positions                               | `v2026.8.1`   |
| 14      | Session nodes and windows                                  | `v2026.8.1`   |
| 15      | Board and session-sharing tables                           | `v2026.8.1`   |
| 16      | Legacy transcript media fields removed                     | `v2026.8.1`   |
| 17      | Per-agent lease table removed                              | `v2026.8.1`   |
| 18      | Participant identity namespaces                            | `v2026.8.1`   |
| 19      | Session creators recorded with their source                | `v2026.8.1`   |
| 20      | Cold transcript archives                                   | `v2026.9.5`   |
| 21      | Incremental session validation                             | `v2026.9.5`   |
| 22      | Faster deletion of transcript search rows                  | `v2026.9.6`   |
| 23      | Compressed transcripts and binary memory embeddings        | `v2026.9.6`   |
| 24      | Session snapshots stored separately                        | `v2026.9.7`   |
| 25      | Session validation moved to writers                        | `v2026.10.5`  |
| 26      | Query columns for sessions and transcripts                 | `v2026.10.10` |
| 27      | Context-engine outbox order                                | `v2026.10.10` |
| 28      | Smaller transcript and conversation indexes                | `v2026.11.5`  |
| 29      | Redundant indexes removed                                  | `v2026.11.5`  |
| 30      | Compressed trajectory events                               | `v2026.11.5`  |
| 31      | Memory index revision counted per batch                    | `v2026.11.5`  |
| 32      | Faster PostgreSQL vector decoding                          | `v2026.11.5`  |
| 33      | Approximate PostgreSQL memory vector search                | `v2026.11.5`  |
| 34      | PostgreSQL index ordering                                  | `v2026.11.5`  |
| 35      | PostgreSQL index ordering for partial indexes              | `v2026.11.5`  |
| 36      | PostgreSQL indexes for exact-path memory search            | `v2026.11.5`  |
| 37      | Large cold transcripts split into several files            | `v2026.11.5`  |
| 38      | PostgreSQL search splits punctuation-joined words          | `v2026.11.5`  |
| 39      | Cold transcript history readable without a restore         | `v2026.11.10` |
| 40      | Session creation receipts                                  | `v2026.11.10` |
| 41      | Active transcript sizes                                    | `v2026.11.10` |
| 42      | Opt-in tool usage scores                                   | `v2026.11.10` |
| 43      | Why a pending input ended                                  | `v2026.12.1`  |
| 44      | Invitation levels for session members                      | `v2026.12.6`  |
| 45      | Archive undo marker                                        | `v2026.12.6`  |
| 46      | PostgreSQL keeps messages too large for its search index   | `v2026.12.9`  |
| 47      | Language-independent PostgreSQL keyword search             | `v2026.12.9`  |
| 48      | Trajectory archive tables                                  | `v2026.12.15` |
| 49      | Smaller PostgreSQL cache indexes for open voice sessions   | Unreleased    |
| 50      | SQLite index of helper result run IDs                      | Unreleased    |
| 51      | Continuation: recipient authority for named returns        | `Unreleased`  |

Version 3 never shipped. Versions 2 and 4-8 first appeared in `v2026.7.2-beta.1`, and version 9 in `v2026.7.2-beta.2`.

## Upgrade and rollback rules

These rules apply to every version unless its notes below say otherwise.

- Stop the Gateway and all other writers, then take a [verified backup](/cli/backup) before upgrading. Gateway startup or `openclaw doctor --fix` from the new build runs the migration, on SQLite and PostgreSQL. Doctor backs up first; [startup usually does not](/reference/database-schemas/versioning#declared-migration-backup-scopes).
- A failed migration rolls back. Keep writers stopped and rerun Doctor with the compatible build.
- Through schema 43, older builds refuse a newer store. `v2026.12.6` and later can open stores at schemas 45-48 without a restore. Earlier builds cannot.
- Any other rollback requires the verified pre-upgrade backup and its matching build, and loses later writes. Reinstalling the older package is not enough. Never lower the schema markers or drop the added tables.
- Migrations free space for reuse but do not shrink the database file.
- Updates run by 2026.9.2 follow the [older-updater rules](/reference/database-schemas/versioning#schema-bumps-and-older-updaters).

### Upgrades from early layouts

You can upgrade a shipped schema-1 database, and any session database from schema 8 onward, directly. See the [retention policy](/gateway/doctor/config-migrations#retention-policy).

Development databases that have session tables and a schema version below 8 cannot be upgraded directly. Doctor leaves them unchanged and refuses. To upgrade one:

1. Copy the complete state directory and configuration, including shared agent registration.
2. Run `openclaw doctor --fix` with OpenClaw `2026.9.7` against the copy.
3. If Doctor holds a store because its ownership cannot be verified, follow the agent-restoration instructions it reports, then rerun Doctor.
4. Upgrade the copy.

## Version notes

### Agent schema 51

Continuation adds `session_recipient_authority`: one recipient-authority generation per session key for delayed named returns. It survives session materialization and deletion. Gateway startup or `openclaw doctor --fix` creates the table in the transaction that advances the version, and imports valid UUID-v4 epochs from earlier session entries. Invalid values never create authority; malformed session entries stay for Doctor to repair. Doctor backs up only the new table for this step. Older builds refuse schema 51: to roll back, restore the pre-upgrade backup with its matching build.

### Agent schema 50

SQLite adds two empty tables: one records which helper result each saved chat message belongs to, and one records how far each chat has been read. A chat's entries fill in the first time it saves a helper result or notice it has not saved before. That first save reads all of the chat's saved helper results and notices once, which takes longer on chats with many of them. After saved messages in a chat are rewritten or removed, the next such save reads them once more. Later saves read only what was added since. PostgreSQL changes only its version number. Existing messages are unchanged. For rollback, restore the verified pre-upgrade backup with its matching build.

### Agent schema 49

PostgreSQL rebuilds two cache indexes and backfills only open voice rows. Cache reads and writes wait until the backfill and both index builds commit. Allow time for two full cache scans when scheduling the upgrade. Cache contents, expiry, and SQLite layout are unchanged. For rollback, restore the verified pre-upgrade backup with its matching build.

### Agent schema 48

Adds trajectory archive tables. A build without the SQLite archive guard ignores archive progress, so do not downgrade during an export you still need to protect.

### Agent schema 46

When PostgreSQL cannot fit a message into its full-text index, OpenClaw still saves the message. You can read it in chat history, but transcript search does not find it. If a message failed to save before the upgrade, send it again.

### Agent schema 45

Stop older builds before the upgrade; they cannot write at the same time. A development preview used version 44 differently and cannot upgrade automatically. Restore a verified pre-preview backup with its matching build.

### Agent schema 39

Long archived history loads without restoring the transcript. The database grows.

Doctor prepares existing archives for up to ten minutes per run, and continues on later runs. A warning about pending archives does not fail the update, and those archives still work. Run `openclaw doctor --fix` to finish sooner. Gateway restarts do not continue the work. A rollback needs both the database and archive backups.

### Agent schema 38

PostgreSQL search splits punctuation-joined words, as SQLite does, so `server.py` matches `server` and `py`.

<a id="agent-schema-37" /><a id="agent-schema-36" /><a id="agent-schemas-34-and-35" /><a id="agent-schema-33" /><a id="agent-schema-32" />

### PostgreSQL index and search versions (32-36)

Schema 33 makes memory vector search on PostgreSQL approximate and requires pgvector 0.7 or newer. SQLite keeps exact search. The other versions in this range only rebuild or add indexes.

<a id="agent-schema-31" /><a id="trajectory-payload-storage" /><a id="agent-schema-30" /><a id="agent-schema-29" /><a id="agent-schema-28" /><a id="context-engine-outbox-fifo-sequence" /><a id="agent-schema-27" /><a id="json-predicate-columns" /><a id="agent-schema-26" /><a id="canonical-writer-validation" /><a id="session-writer-validation" /><a id="agent-schema-25" /><a id="session-hot-facts-and-snapshots" /><a id="agent-schema-24" /><a id="session-deletion-indexes-same-version-additive-index-lead-approved-2026-10-31" />

### Agent schemas 24-31

These versions change internal storage and indexes. Schemas 26 and 27 rewrite retained rows, so they take longer on large databases. From schema 25, stop the Gateway before you import or repair sessions with external tools. Invalid sessions need `openclaw doctor --fix`.

<a id="compact-agent-payload-storage" />

### Agent schema 23

Compresses larger transcript events and stores memory embeddings in binary form. Tools that read `event_json` directly miss compressed events; use supported exports instead.

- The migration needs temporary disk space for the old and new tables and the backup.
- It refuses unknown columns that a rebuild would discard.
- Doctor may warn that it skipped damaged cached embeddings. OpenClaw rebuilds them when needed, and the update continues.
- If a conversion is interrupted, rerun Doctor with the compatible build.
- If the 2026.9.2 updater refuses, follow its [manual recovery instructions](/install/updating#updating-from-2026.9.2-across-a-schema-bump).

<a id="transcript-fts-row-ownership" /><a id="agent-schema-22" /><a id="incremental-canonical-session-validation" /><a id="incremental-stored-session-validation" /><a id="agent-schema-21" /><a id="cold-cleanup-marks-same-version-additive-table" /><a id="cold-transcript-storage" />

### Agent schema 20

Adds cold transcript archives. They stay off until you set `session.maintenance.coldStorage.enabled`.

If Doctor reports a maintenance lease timeout after an interrupted update, keep writers stopped, wait 60 seconds, then run [`openclaw update repair`](/cli/update/repair-and-recovery#update-repair) from the compatible installation. Do not delete lease records or change schema markers.

See [cold transcript storage](/reference/session-management-compaction/maintenance#cold-transcript-storage) for retention and missing-file recovery, and [cold transcript backups](/install/backups#cold-transcript-backups) for restoration.

### Creator namespace migration

Agent schema 19 and shared-state schema 14 record the source of each human session and cron creator.

| Historical creator                                                      | Becomes   |
| ----------------------------------------------------------------------- | --------- |
| Stamped directly by `operator` or `run` creation                        | `profile` |
| Created from a channel                                                  | `channel` |
| Origin-losing cron, inherited spawn or Talk, legacy `createdBy`, others | `unknown` |

Unknown history cannot be recovered from the stored ID. Administrators keep sharing management access.

The shared and agent databases migrate separately. If one fails, keep writers stopped and rerun Doctor before starting the Gateway.

Sandboxes of channel and unknown creators get new, separate resources. The old ones are not copied: recover any files you need before retention or cleanup removes them. See [sandbox scope and recovery](/gateway/sandboxing#modes-scope-and-backend).

### Participant identity migration

Agent schema 18 changes how session participants are stored.

- Gateway startup or `openclaw doctor --fix` runs the migration. Active writers and unknown table shapes block it.
- A database whose version already reads 18 but still has the old key is rebuilt too.
- Membership and contribution counts are kept. Unknown historical input times and channel domains stay unknown.
- A session accepts up to 32 identities. Longer histories are kept. A reset keeps participants; deleting the session removes them.
