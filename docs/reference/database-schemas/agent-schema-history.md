---
summary: "Per-agent database schema versions, their changes, and their first releases"
read_when:
  - "Looking up which release first shipped an agent schema version"
  - "Planning the creator namespace or participant identity migration"
title: "Agent schema history"
---

## Agent schema history

**Published in** names the first stable release containing each change, or the first beta when no stable release has it yet. `Unreleased` means neither. Plan an upgrade from the target release's history: the installed version's `openclaw update --dry-run` does not reveal the target's migration plan.

| Version | Change                                                                                                                                                                                                                                                 | Published in  |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------- |
| 1       | Initial per-agent store ([#88349](https://github.com/openclaw/openclaw/pull/88349))                                                                                                                                                                    | `v2026.6.1`   |
| 2       | Memory index identity ([#104449](https://github.com/openclaw/openclaw/pull/104449))                                                                                                                                                                    | `v2026.8.1`   |
| 4       | Sessions and transcripts moved into SQLite ([#98236](https://github.com/openclaw/openclaw/pull/98236))                                                                                                                                                 | `v2026.8.1`   |
| 5-6     | Terminal freshness and state lifecycle ([#104859](https://github.com/openclaw/openclaw/pull/104859))                                                                                                                                                   | `v2026.8.1`   |
| 7       | Per-entry lifecycle status projection ([#106151](https://github.com/openclaw/openclaw/pull/106151))                                                                                                                                                    | `v2026.8.1`   |
| 8       | Per-transcript session provenance ([#106766](https://github.com/openclaw/openclaw/pull/106766))                                                                                                                                                        | `v2026.8.1`   |
| 9       | `STRICT` tables ([#108663](https://github.com/openclaw/openclaw/pull/108663))                                                                                                                                                                          | `v2026.8.1`   |
| 10      | Materialized active transcript paths ([#108851](https://github.com/openclaw/openclaw/pull/108851))                                                                                                                                                     | `v2026.8.1`   |
| 11      | Durable delivery, conversation addresses, and heartbeat outcomes ([#109636](https://github.com/openclaw/openclaw/pull/109636), [#95838](https://github.com/openclaw/openclaw/pull/95838), [#109999](https://github.com/openclaw/openclaw/pull/109999)) | `v2026.8.1`   |
| 12      | Session-owned ACP parent-stream events                                                                                                                                                                                                                 | `v2026.8.1`   |
| 13      | Durable transcript rewrite watermarks                                                                                                                                                                                                                  | `v2026.8.1`   |
| 14      | Logical session nodes, generation windows, and node-owned artifact foreign keys                                                                                                                                                                        | `v2026.8.1`   |
| 15      | Board and session-sharing tables                                                                                                                                                                                                                       | `v2026.8.1`   |
| 16      | Legacy top-level transcript media fields retired                                                                                                                                                                                                       | `v2026.8.1`   |
| 17      | Tenant-free per-agent lease table retired after the last writer and routing arm were removed ([#121113](https://github.com/openclaw/openclaw/pull/121113), [#121615](https://github.com/openclaw/openclaw/pull/121615))                                | `v2026.8.1`   |
| 18      | Normalized participant identity namespaces and explicit unknown historical input times in the existing session-owned aggregate ([#130661](https://github.com/openclaw/openclaw/issues/130661))                                                         | `v2026.8.1`   |
| 19      | Source-qualified immutable session creators; historical ambiguity remains unknown                                                                                                                                                                      | `v2026.8.1`   |
| 20      | Authoritative cold transcript archives with exact restoration metadata and self-contained backup payloads                                                                                                                                              | `v2026.9.5`   |
| 21      | Incremental stored-session validation with transactional node, window, and main-key invalidation                                                                                                                                                       | `v2026.9.5`   |
| 22      | Exact transcript FTS row ownership for session-local deletion and reconciliation ([#153834](https://github.com/openclaw/openclaw/pull/153834))                                                                                                         | `v2026.9.6`   |
| 23      | Selective transcript compression, binary memory embeddings, and stable memory full-text index identities                                                                                                                                               | `v2026.9.6`   |
| 24      | Stored session hot facts separated from keyed diff, skills, and system-prompt snapshots                                                                                                                                                                | `v2026.9.7`   |
| 25      | Session writers validate their own rows; offline import and repair explicitly queue admission work instead of per-write invalidation triggers                                                                                                          | `v2026.10.5`  |
| 26      | Portable query columns for session maintenance, transcript navigation discriminators, and context-engine outbox state                                                                                                                                  | `v2026.10.10` |
| 27      | Explicit context-engine outbox enqueue sequence preserving FIFO through SQLite rebuilds and PostgreSQL generation                                                                                                                                      | `v2026.10.10` |
| 28      | Smaller transcript/conversation indexes and primary-key storage for memory origins                                                                                                                                                                     | `v2026.11.5`  |
| 29      | Retire redundant reaction and unused last-interaction indexes without changing retained rows                                                                                                                                                           | `v2026.11.5`  |
| 30      | Brotli trajectory payloads with per-row codec markers and logical-byte retention                                                                                                                                                                       | `v2026.11.5`  |
| 31      | Memory publication advances the index revision once per committed batch instead of once per source or chunk row                                                                                                                                        | `v2026.11.5`  |
| 32      | Set-based PostgreSQL vector decoding with one TOAST materialization; metadata-only SQLite advance                                                                                                                                                      | `v2026.11.5`  |
| 33      | Approximate PostgreSQL memory vector search with generated binary sketches and exact cosine reranking; metadata-only SQLite advance                                                                                                                    | `v2026.11.5`  |
| 34      | Native PostgreSQL index ordering for non-null keys; metadata-only SQLite advance ([#183015](https://github.com/openclaw/openclaw/pull/183015))                                                                                                         | `v2026.11.5`  |
| 35      | Native PostgreSQL ordering for predicate-proven non-null partial-index keys; metadata-only SQLite advance ([#183443](https://github.com/openclaw/openclaw/pull/183443))                                                                                | `v2026.11.5`  |
| 36      | Indexed PostgreSQL exact-path memory candidates with unchanged ranking; metadata-only SQLite advance                                                                                                                                                   | `v2026.11.5`  |
| 37      | Ordered cold transcript archive chunks with a 64 MiB uncompressed bound per file                                                                                                                                                                       | `v2026.11.5`  |
| 38      | PostgreSQL full-text search splits punctuation-joined tokens like SQLite FTS5 ([#183547](https://github.com/openclaw/openclaw/pull/183547)); metadata-only SQLite advance                                                                              | `v2026.11.5`  |
| 39      | Retained cold transcript navigation for bounded history reads without restoration                                                                                                                                                                      | `v2026.11.10` |
| 40      | Durable session creation receipts bound to the original session incarnation                                                                                                                                                                            | `v2026.11.10` |
| 41      | Active transcript byte and dependency facts in an initially empty companion table                                                                                                                                                                      | `v2026.11.10` |
| 42      | Opt-in aggregate successful tool usage scores, without transcript backfill                                                                                                                                                                             | `v2026.11.10` |
| 43      | Pending-input terminal causes and original-source storage; legacy user Stop and dismissal facts become `user-stop` without changing accepted message bytes                                                                                             | `v2026.12.1`  |
| 44      | Optional `session_members.access` invitation levels; existing memberships retain null access                                                                                                                                                           | `v2026.12.6`  |
| 45      | Private nullable archive occurrence marker on the logical session node; no historical issuance                                                                                                                                                         | `v2026.12.6`  |
| 46      | Retain PostgreSQL transcripts that exceed the full-text search vector limit; metadata-only SQLite advance                                                                                                                                              | `v2026.12.9`  |
| 47      | Locale-independent PostgreSQL keyword search for transcripts and installed text-search extensions; SQLite advances metadata only                                                                                                                       | `v2026.12.9`  |
| 48      | Compact trajectory archive run index and contiguous acknowledgment watermark; existing event bytes are unchanged                                                                                                                                       | `v2026.12.15` |

Schema 1 first appeared in `v2026.5.30-beta.1` and was also written by the extended-stable `v2026.7.35`. Versions 2 and 4-7 first shipped with schema 8 in `v2026.7.2-beta.1`; version 3 never shipped. Schema 9 first appeared in `v2026.7.2-beta.2`.

## Upgrade and rollback rules

These rules apply to every version unless its notes below say otherwise.

- Stop the Gateway and all other writers, then take a [verified, WAL-aware backup](/cli/backup) before upgrading. Gateway startup or `openclaw doctor --fix` from the new build runs the migration, on SQLite and PostgreSQL. Doctor backs up first; [startup usually does not](/reference/database-schemas/versioning#declared-migration-backup-scopes).
- The migration and both schema version markers commit in one transaction. A failed migration rolls back; keep writers stopped and rerun Doctor with the compatible build.
- Older builds refuse a newer schema unless its [reader floor](/reference/database-schemas/versioning#versioning-contract) admits them. Through schema 43, every version refuses older builds. Stores at schemas 45-48 have a floor of 45 or lower, so `v2026.12.6` and later can open them without a restore. Earlier builds cannot: [state schema 42](/reference/database-schemas/state-schema-history#state-schema-42) refuses them even where the agent floor is 43 or 44.
- Any other rollback requires the verified pre-upgrade backup and its matching build, and loses later writes. Reinstalling the older package is not enough. Never lower the schema markers or drop the added tables.
- Migrations free pages for reuse but do not shrink the database file.
- Updates driven by 2026.9.2 follow the [older-updater rules](/reference/database-schemas/versioning#schema-bumps-and-older-updaters).

### Upgrades from early layouts

Shipped schema-1 agent databases hold cache, auth, and memory data, not session tables. Their upgrades remain supported under the [July retention policy](/gateway/doctor/config-migrations#retention-policy). Schema-8 and later session migrations also remain supported.

Development layouts with session tables and a schema version below 8, the `session_transcript_files` cache, and the session-key-based transcript search index are no longer migrated. Doctor preserves those databases and refuses before repair. To upgrade one:

1. Copy the complete state directory and configuration, including shared agent registration.
2. Run `openclaw doctor --fix` with OpenClaw `2026.9.7` against the copy.
3. If Doctor holds a store because its ownership cannot be verified, follow the agent-restoration instructions it reports, then rerun Doctor.
4. Upgrade the copy.

## Version notes

### Agent schema 48

Creates empty trajectory archive tables and indexes without scanning or rewriting events. Opting in to the SQLite archive guard starts a paced, resumable backfill. Compatible older builds can still open the store, but a build without the guard ignores the archive watermark. Do not downgrade during an export you still need to protect.

<a id="cold-cleanup-marks-same-version-additive-table" />

**Cold cleanup marks (same version, SQLite only).** `session_transcript_cold_cleanup_marks` records which file-backed cold archives need no cleanup, so later maintenance passes can skip them. SQLite creates it on first use. Older same-version builds ignore the table and do not clear a mark when their own partial restoration writes rows back. Leftover rows can then stay until the seven-day re-verification or a completed restoration. No transcript data is lost.

### Agent schema 46

When PostgreSQL cannot fit a message into its full-text index, OpenClaw still saves the whole message. You can read it in chat history, but transcript search does not find it. If a message failed to save before the upgrade, send it again; the migration cannot recover it. A compatible schema-45 build can reopen the migrated store without a backup restore. The store stays at schema 46.

### Agent schema 45

Adds the nullable `session_nodes.archive_undo_marker` column, with no backfill. An already-open connection from an older build is not fenced, so concurrent older writers are unsupported.

A development preview used version 44 for this marker without invitation levels. Automatic upgrade from that preview is unsupported: keep writers stopped, preserve the preview store, and restore a verified pre-preview backup with its matching build.

### Agent schema 39

Keeps compact navigation for cold transcripts, so bounded history pages load without restoring the transcript. This increases the working database's size.

Doctor backfills existing archives within a ten-minute budget shared across databases, not counting backup time. Pending archives keep working through cold restore; the warning does not fail or roll back an update. Every update-time Doctor pass continues the backfill. Run `openclaw doctor --fix` to continue sooner. Ordinary Gateway restarts do not schedule it, so run Doctor before startup after a direct package replacement. Rollback needs both the database and archive backups.

<a id="session-deletion-indexes-same-version-additive-index-lead-approved-2026-10-31" />

**Session deletion indexes (same version, SQLite only).** Adds indexes on `session_input_completions(session_key)` and `conversation_deliveries(source_session_key, operation_id)`. Older same-version builds accept them, and a downgrade leaves them in place.

### Agent schema 38

PostgreSQL full-text search now splits punctuation-joined words as SQLite FTS5 does, so `server.py` matches `server` and `py`. The migration reparses existing rows once for transcripts and every stored search extension. SQLite advances metadata only.

### Agent schema 37

Adds `session_transcript_cold_archive_chunks`, which records one immutable file per chunk of a large cold transcript. Existing single-file archives keep their format, and no rows are rewritten. See [cold transcript storage](/reference/session-management-compaction/maintenance#cold-transcript-storage).

<a id="agent-schema-36" /><a id="agent-schemas-34-and-35" /><a id="agent-schema-33" /><a id="agent-schema-32" />

### PostgreSQL index and search versions (32-36)

SQLite advances metadata only for these versions. For PostgreSQL, the [upgrade rules](#upgrade-and-rollback-rules) apply: stop writers and back up, then let Gateway startup or Doctor migrate.

| Version | PostgreSQL change                                                                                                                                                                                                                                                                                                                 |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 36      | Three indexes speed up exact-path memory keyword search. Results, order, and scores are unchanged.                                                                                                                                                                                                                                |
| 34, 35  | Rebuilds affected indexes with native null ordering. See the [ordering migration contract](https://github.com/openclaw/openclaw/blob/main/contributing/reference/database-schemas/storage-changes.md#postgresql-index-ordering-migrations).                                                                                       |
| 33      | Memory vector search becomes approximate by default: binary sketches select candidates, then exact cosine distance reranks them. Requires pgvector 0.7 or newer. Existing projections are backfilled. Stores without optional vector search keep it absent, and zero vectors remain ineligible. SQLite keeps exact vector search. |
| 32      | Replaces the vector decoder. Embeddings, indexes, and results are unchanged.                                                                                                                                                                                                                                                      |

### Agent schema 31

Removes six memory index revision triggers on `memory_index_sources` and `memory_index_chunks`. The writer now advances `memory_index_state.revision` once per committed batch. Content, embeddings, and revision values are unchanged.

<a id="trajectory-payload-storage" />

### Agent schema 30

Adds nullable `event_utf8_bytes`, `event_payload`, and `event_codec` columns to `trajectory_runtime_events`. New UTF-8 SQLite writes compress suitable events with Brotli, marked `br`, with a 256 KiB output bound per event. Small or incompressible events, UTF-16 databases, and PostgreSQL keep text. Existing rows stay readable, are not backfilled, and age out through normal retention. Retention and read budgets count logical bytes; UTF-16 SQLite keeps native-byte global retention accounting.

### Agent schema 29

Removes `idx_agent_session_nodes_last_interaction_at` and `idx_agent_session_reactions_message`. No rows are rewritten.

### Agent schema 28

Removes the unused transcript-parent index, narrows the conversation index on `session_windows`, and stores SQLite `memory_entry_origins` as `STRICT, WITHOUT ROWID`. Rows, keys, and lookups are unchanged.

<a id="context-engine-outbox-fifo-sequence" />

### Agent schema 27

Gives `context_engine_turn_outbox` an `enqueue_sequence INTEGER PRIMARY KEY` and keeps `advancement_key` unique. The sequence preserves FIFO order for live rows across rebuilds and engine ports. The rebuild copies every row, including blocked ones, and takes time proportional to retained rows.

<a id="json-predicate-columns" />

### Agent schema 26

Promotes session, transcript, and outbox query fields from JSON into `TEXT` and `INTEGER` columns; the JSON stays canonical. Session nodes and existing outbox rows are backfilled during the migration. Older SQLite transcript rows are classified when read. Migration time scales with retained data and the number of databases on the host.

<a id="canonical-writer-validation" /><a id="session-writer-validation" />

### Agent schema 25

Session writers validate their own rows, so the validation triggers are removed. The migration queues every existing session for validation at the next admission; invalid rows still need Doctor repair. External imports and repairs require the Gateway to be stopped. Session and transcript payloads are unchanged.

<a id="session-hot-facts-and-snapshots" />

### Agent schema 24

Keeps hot session facts in `session_nodes.entry_json` and moves `sessionDiffBaseline`, `skillsSnapshot`, and `systemPromptReport` into `session_entry_snapshots`, keyed by session key and field. Malformed or identity-mismatched entries stay unchanged for Doctor repair. Deleting a session, or clearing its entry, removes its snapshots.

<a id="compact-agent-payload-storage" />

### Agent schema 23

Changes how transcripts and memory are stored. Schemas 21 and 22 migrate directly to 23; the unpublished compressed schema-22 draft is not a supported predecessor.

- **Transcripts:** each event keeps its original JSON as `TEXT` or as a checksummed Zstd `BLOB`. Only UTF-8 events from 1 KiB through 4 MiB are compressed, and only when that saves at least 64 bytes and 10 percent. A runtime without Zstd can write uncompressed rows but refuses to decode a compressed one.
- **Memory:** chunks and embedding caches use little-endian Float64 vectors. Malformed vectors keep the chunk text and are queued for rebuild. Cached embeddings that are invalid JSON or larger than 1 MiB are skipped and rebuilt on demand. Doctor warns with their count and first eight row IDs; they do not block the update.
- **Search:** existing full-text content and row IDs are kept, with no retokenizing.
- **Usage caches:** rebuilt when obsolete or invalid.

The migration needs temporary disk space for old and new tables, the journal or WAL, and the backup. It refuses unknown columns or dependencies that a rebuild would discard. Earlier prerequisite migrations can already be committed when a conversion is interrupted; resume Doctor with the compatible build. If the 2026.9.2 updater refuses, follow its [manual recovery instructions](/install/updating#updating-from-2026.9.2-across-a-schema-bump).

<a id="transcript-fts-row-ownership" />

### Agent schema 22

Adds `session_transcript_fts_rows` and the nullable `session_transcript_index_state.fts_row_count`, so deleting a session's search rows no longer scans the whole index. Existing index state is marked for rebuild on the next reconcile. Until that first rebuild finishes, deletion can still scan.

<a id="incremental-canonical-session-validation" /><a id="incremental-stored-session-validation" />

### Agent schema 21

Adds `session_canonical_validation_pending`, the set of session keys that still need validation. The migration marks every existing session pending without parsing or repairing it. Validation then runs at admission. Keep malformed rows for Doctor.

<a id="cold-transcript-storage" />

### Agent schema 20

Adds `session_transcript_cold_archives`, which records each cold transcript's archive name, compressed SHA-256, event and byte counts, last sequence, and archive time. On disk, rows use `storage: "file"`; supported backups embed the compressed bytes as `storage: "sqlite"`. The migration extracts nothing: extraction stays off until `session.maintenance.coldStorage.enabled` is set. Restoring cold events does not make the store readable by an older build.

After an interrupted update, the agent database maintenance lease can stay valid for up to 60 seconds. If Doctor reports a maintenance lease timeout, keep writers stopped, let the lease expire, then run [`openclaw update repair`](/cli/update/repair-and-recovery#update-repair) from the compatible installation. The package may already have been replaced even when the schema transaction rolled back. Do not delete lease records or change schema markers.

See [cold transcript storage](/reference/session-management-compaction/maintenance#cold-transcript-storage) for retention and missing-file recovery, and [cold transcript backups](/install/backups#cold-transcript-backups) for portable restoration.

### Creator namespace migration

Agent schema 19 and shared-state schema 14 record the source of each human session and cron creator.

| Historical creator                                                      | Becomes   |
| ----------------------------------------------------------------------- | --------- |
| Stamped directly by `operator` or `run` creation                        | `profile` |
| Created from a channel                                                  | `channel` |
| Origin-losing cron, inherited spawn or Talk, legacy `createdBy`, others | `unknown` |

IDs, attribution, creation times, content, and sandbox restrictions are preserved. Unknown history cannot be recovered from the stored ID alone. Administrators keep sharing management access; assigning responsibility does not restore an implicit creator grant.

Shared-state and agent databases migrate in separate transactions. If one fails, keep writers stopped and rerun Doctor before starting the Gateway.

Sandbox resources keep their keys for proven profile creators. Channel and unknown creators get isolation by session identity instead. Their old resources are left untouched, not adopted or copied: recover files you need before ordinary retention or cleanup removes them. See [sandbox scope and recovery](/gateway/sandboxing#modes-scope-and-backend).

### Participant identity migration

Agent schema 18 rebuilds `session_participants` with the unique key `(session_key, identity_namespace, actor_id)`. It is not a same-version additive change.

- Ordinary runtime opens refuse the old participant schema. Gateway startup or `openclaw doctor --fix` migrates it. Active writers, unknown table shapes, and database-local dependents block the migration.
- Doctor exits nonzero if a configured, default-layout, or registered database still fails schema readiness. Archive migration warnings are advisory.
- Membership and contribution counts survive. Historical profile timestamps and unresolved channel domains become or stay unknown; the migration does not inspect transcripts to reconstruct them.
- Admission stays limited to 32 identities. Histories already above that limit are kept. Reset keeps participation; deleting the session removes it.
