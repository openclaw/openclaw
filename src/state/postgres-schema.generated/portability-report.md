# PostgreSQL portability report

- Readiness tooling only: SQLite remains the runtime store and canonical .sql files remain authoritative. No data migration or runtime SQL/concurrency conformance is proved.
- Agent runtime DDL represents one admitted store UUID per owner-supplied namespace. Agent PostgreSQL enablement remains blocked on the pending search capability and runtime cutover.
- Text uses C collation. PostgreSQL text rejects NUL; SQLite length(text) stops at NUL. Data validation and numeric/JSON representation differences need a separate migration contract.
- STRICT and WITHOUT ROWID options are removed. Identity sequences do not reproduce SQLite rowid/AUTOINCREMENT/sqlite_sequence allocation or rollback semantics; each rowid alias adds a PostgreSQL PK index absent from SQLite's index_list.
- Not covered: runtime-created memory FTS5 in src/infra/database-engine/sqlite-search-schema.ts; vec0 in src/infra/database-engine/sqlite-vector.ts.
- Not covered: plugin-owned databases, including extensions/workboard/src/sqlite-store-schema.ts, extensions/logbook/src/store-schema.ts and extensions/team-reports/src/store-schema.ts.
- Not covered: additive/startup repair DDL in src/state/*-schema.ts and _migration_.ts, including openclaw-agent-transcript-fts-schema.ts, openclaw-agent-board-schema.ts and openclaw-agent-canonical-validation-migration.ts.
- Agent runtime update: the preceding agent search/cutover limitation is superseded. The generated PostgreSQL-only transcript projection and engine search admission enable agent transcript text search. PostgreSQL memory search still awaits its owner cutover.

## Counts

| Database | Object        | Total | Translated | Reported |
| -------- | ------------- | ----: | ---------: | -------: |
| state    | table         |   141 |        141 |        0 |
| state    | column        |  1465 |       1463 |        2 |
| state    | index         |   304 |        304 |        0 |
| state    | foreignKey    |    34 |         34 |        0 |
| state    | check         |   305 |        305 |        0 |
| state    | trigger       |     0 |          0 |        0 |
| state    | virtualTable  |     0 |          0 |        0 |
| state    | internalTable |     1 |          0 |        1 |
| agent    | table         |    55 |         51 |        4 |
| agent    | column        |   480 |        429 |       51 |
| agent    | index         |   119 |        108 |       11 |
| agent    | foreignKey    |    34 |         31 |        3 |
| agent    | check         |    81 |         78 |        3 |
| agent    | trigger       |     9 |          5 |        4 |
| agent    | virtualTable  |     2 |          0 |        2 |
| agent    | internalTable |    10 |          0 |       10 |

## state: omissions and semantic notes

- audit_events.sequence: rowid alias becomes identity; AUTOINCREMENT/sqlite_sequence never-reuse semantics differ: PostgreSQL sequences are nontransactional and explicit values do not advance them.
- audit_identity_keys.id: rowid alias becomes identity; rowid reuse semantics differ: PostgreSQL sequences are nontransactional and explicit values do not advance them.
- capture_events.id: rowid alias becomes identity; rowid reuse semantics differ: PostgreSQL sequences are nontransactional and explicit values do not advance them.
- config_revision_keys.id: rowid alias becomes identity; rowid reuse semantics differ: PostgreSQL sequences are nontransactional and explicit values do not advance them.
- cron_job_runtime_authorities.recovery_required: 0/1 boolean candidate retained as bigint.
- macos_port_guardian_records.pid: rowid alias becomes identity; rowid reuse semantics differ: PostgreSQL sequences are nontransactional and explicit values do not advance them.
- managed_outgoing_image_records.cleanup_pending: 0/1 boolean candidate retained as bigint.
- meeting_transcript_utterances.final: 0/1 boolean candidate retained as bigint.
- operator_approvals.requested_by_device_token_auth: 0/1 boolean candidate retained as bigint.
- outbound_message_progress.sequence: rowid alias becomes identity; AUTOINCREMENT/sqlite_sequence never-reuse semantics differ: PostgreSQL sequences are nontransactional and explicit values do not advance them.
- session_inbox.id: rowid alias becomes identity; AUTOINCREMENT/sqlite_sequence never-reuse semantics differ: PostgreSQL sequences are nontransactional and explicit values do not advance them.
- session_repository_workspaces.run_setup_script: 0/1 boolean candidate retained as bigint.
- session_state_events.sequence: rowid alias becomes identity; AUTOINCREMENT/sqlite_sequence never-reuse semantics differ: PostgreSQL sequences are nontransactional and explicit values do not advance them.
- template_mcp_server_refs.independent_owner: 0/1 boolean candidate retained as bigint.
- template_package_refs.independent_owner: 0/1 boolean candidate retained as bigint.
- worker_guest_tickets.sequence: rowid alias becomes identity; rowid reuse semantics differ: PostgreSQL sequences are nontransactional and explicit values do not advance them.
- internalTable `sqlite_sequence.sqlite_sequence`: SQLite-owned storage is not translated. Source: `CREATE TABLE sqlite_sequence(name,seq)`
- column `sqlite_sequence.name`: Parent table omitted. Source: ``
- column `sqlite_sequence.seq`: Parent table omitted. Source: ``

## agent: omissions and semantic notes

- context_engine_turn_outbox.enqueue_sequence: rowid alias becomes identity; rowid reuse semantics differ: PostgreSQL sequences are nontransactional and explicit values do not advance them.
- memory_index_chunks.chunk_rowid: rowid alias becomes identity; rowid reuse semantics differ: PostgreSQL sequences are nontransactional and explicit values do not advance them.
- memory_index_sources.id: rowid alias becomes identity; rowid reuse semantics differ: PostgreSQL sequences are nontransactional and explicit values do not advance them.
- memory_index_state.id: rowid alias becomes identity; rowid reuse semantics differ: PostgreSQL sequences are nontransactional and explicit values do not advance them.
- message_tool_run_outcomes.id: rowid alias becomes identity; rowid reuse semantics differ: PostgreSQL sequences are nontransactional and explicit values do not advance them.
- session_input_completions.succeeded: 0/1 boolean candidate retained as bigint.
- session_key_contract.id: rowid alias becomes identity; rowid reuse semantics differ: PostgreSQL sequences are nontransactional and explicit values do not advance them.
- session_pending_inputs.seq: rowid alias becomes identity; AUTOINCREMENT/sqlite_sequence never-reuse semantics differ: PostgreSQL sequences are nontransactional and explicit values do not advance them.
- session_transcript_fts_rows.id: rowid alias becomes identity; rowid reuse semantics differ: PostgreSQL sequences are nontransactional and explicit values do not advance them.
- session_windows.session_entry_provenance: 0/1 boolean candidate retained as bigint.
- session_windows.acp_owned: 0/1 boolean candidate retained as bigint.
- standing_intents.intent_key: rowid alias becomes identity; rowid reuse semantics differ: PostgreSQL sequences are nontransactional and explicit values do not advance them.
- trajectory_archive_state.singleton: rowid alias becomes identity; rowid reuse semantics differ: PostgreSQL sequences are nontransactional and explicit values do not advance them.
- trajectory_archive_state.backfill_complete: 0/1 boolean candidate retained as bigint.
- Voice indexes: the sole writer (src/talk/client-voice-session-store.ts) uses JSON.stringify; agentId/sessionKey are strings, origin is client/relay, status is open/closed. src/talk/client-voice-session-lookup.worker.ts compares strings only. Non-string members cannot match; no boolean/numeric coercion is needed. Duplicate-key JSON is unreachable from writers: SQLite resolves first-wins, PostgreSQL last-wins. P3-6 preflight must refuse duplicate-key voice rows before copying, with row evidence. Canonical JSON remains text.
- index `cache_entries.idx_agent_cache_updated`: PostgreSQL uses the primary key for scope reads and indexes update time only for open voice records.; SQLite-only cache index. Source: `CREATE INDEX idx_agent_cache_updated   ON cache_entries(scope, updated_at DESC, key)`
- table `schema_floor_probe.schema_floor_probe`: SQLite index of report run IDs on indexed transcripts; PostgreSQL report reads use transcript navigation and never read it.; SQLite-only table. Source: `CREATE TABLE schema_floor_probe (   probe_key TEXT NOT NULL PRIMARY KEY,   note TEXT ) STRICT`
- column `schema_floor_probe.probe_key`: SQLite index of report run IDs on indexed transcripts; PostgreSQL report reads use transcript navigation and never read it.; SQLite-only table. Source: `TEXT`
- column `schema_floor_probe.note`: SQLite index of report run IDs on indexed transcripts; PostgreSQL report reads use transcript navigation and never read it.; SQLite-only table. Source: `TEXT`
- primaryKey `schema_floor_probe.pk`: SQLite index of report run IDs on indexed transcripts; PostgreSQL report reads use transcript navigation and never read it.; SQLite-only table. Source: `probe_key`
- index `schema_floor_probe.sqlite_autoindex_schema_floor_probe_1`: SQLite index of report run IDs on indexed transcripts; PostgreSQL report reads use transcript navigation and never read it.; SQLite-only table. Source: `probe_key`
- index `session_nodes.idx_agent_session_nodes_optional_references`: Additive SQLite partial index on session_nodes(has_optional_references, session_key) WHERE has_optional_references = 1; PostgreSQL adoption waits for the next agent migration so existing v48 catalog seals remain compatible.; same-version SQLite index. Source: `CREATE INDEX idx_agent_session_nodes_optional_references   ON session_nodes(has_optional_references, session_key)   WHERE has_optional_references = 1`
- table `session_transcript_cold_cleanup_marks.session_transcript_cold_cleanup_marks`: First-use SQLite cache of verified cold-archive cleanup scans; PostgreSQL cold cleanup never reads it, and adoption waits for the next agent migration so existing v48 catalog seals remain compatible.; same-version SQLite table. Source: `CREATE TABLE session_transcript_cold_cleanup_marks (   session_id TEXT NOT NULL PRIMARY KEY,   archive_sha256 TEXT NOT NULL CHECK (length(archive_sha256) = 64),   archived_at INTEGER NOT NULL,   epoch INTEGER NOT NULL DEFAULT 0 CHECK (epoch >= 0),   verified_rule INTEGER,   verified_at INTEGER,   verified_max_seq INTEGER,   FOREIGN KEY (session_id) REFERENCES session_transcript_cold_archives(session_id) ON DELETE CASCADE,   CHECK ((verified_rule IS NULL AND verified_at IS NULL AND verified_max_seq IS NULL) OR (verified_rule IS NOT NULL AND verified_at IS NOT NULL AND verified_max_seq IS NOT NULL)) ) STRICT, WITHOUT ROWID`
- column `session_transcript_cold_cleanup_marks.session_id`: First-use SQLite cache of verified cold-archive cleanup scans; PostgreSQL cold cleanup never reads it, and adoption waits for the next agent migration so existing v48 catalog seals remain compatible.; same-version SQLite table. Source: `TEXT`
- column `session_transcript_cold_cleanup_marks.archive_sha256`: First-use SQLite cache of verified cold-archive cleanup scans; PostgreSQL cold cleanup never reads it, and adoption waits for the next agent migration so existing v48 catalog seals remain compatible.; same-version SQLite table. Source: `TEXT`
- column `session_transcript_cold_cleanup_marks.archived_at`: First-use SQLite cache of verified cold-archive cleanup scans; PostgreSQL cold cleanup never reads it, and adoption waits for the next agent migration so existing v48 catalog seals remain compatible.; same-version SQLite table. Source: `INTEGER`
- default `session_transcript_cold_cleanup_marks.epoch`: First-use SQLite cache of verified cold-archive cleanup scans; PostgreSQL cold cleanup never reads it, and adoption waits for the next agent migration so existing v48 catalog seals remain compatible.; same-version SQLite table. Source: `0`
- column `session_transcript_cold_cleanup_marks.epoch`: First-use SQLite cache of verified cold-archive cleanup scans; PostgreSQL cold cleanup never reads it, and adoption waits for the next agent migration so existing v48 catalog seals remain compatible.; same-version SQLite table. Source: `INTEGER`
- column `session_transcript_cold_cleanup_marks.verified_rule`: First-use SQLite cache of verified cold-archive cleanup scans; PostgreSQL cold cleanup never reads it, and adoption waits for the next agent migration so existing v48 catalog seals remain compatible.; same-version SQLite table. Source: `INTEGER`
- column `session_transcript_cold_cleanup_marks.verified_at`: First-use SQLite cache of verified cold-archive cleanup scans; PostgreSQL cold cleanup never reads it, and adoption waits for the next agent migration so existing v48 catalog seals remain compatible.; same-version SQLite table. Source: `INTEGER`
- column `session_transcript_cold_cleanup_marks.verified_max_seq`: First-use SQLite cache of verified cold-archive cleanup scans; PostgreSQL cold cleanup never reads it, and adoption waits for the next agent migration so existing v48 catalog seals remain compatible.; same-version SQLite table. Source: `INTEGER`
- primaryKey `session_transcript_cold_cleanup_marks.pk`: First-use SQLite cache of verified cold-archive cleanup scans; PostgreSQL cold cleanup never reads it, and adoption waits for the next agent migration so existing v48 catalog seals remain compatible.; same-version SQLite table. Source: `session_id`
- check `session_transcript_cold_cleanup_marks.0`: First-use SQLite cache of verified cold-archive cleanup scans; PostgreSQL cold cleanup never reads it, and adoption waits for the next agent migration so existing v48 catalog seals remain compatible.; same-version SQLite table. Source: `length ( archive_sha256 ) = 64`
- check `session_transcript_cold_cleanup_marks.1`: First-use SQLite cache of verified cold-archive cleanup scans; PostgreSQL cold cleanup never reads it, and adoption waits for the next agent migration so existing v48 catalog seals remain compatible.; same-version SQLite table. Source: `epoch >= 0`
- check `session_transcript_cold_cleanup_marks.2`: First-use SQLite cache of verified cold-archive cleanup scans; PostgreSQL cold cleanup never reads it, and adoption waits for the next agent migration so existing v48 catalog seals remain compatible.; same-version SQLite table. Source: `( verified_rule IS NULL AND verified_at IS NULL AND verified_max_seq IS NULL ) OR ( verified_rule IS NOT NULL AND verified_at IS NOT NULL AND verified_max_seq IS NOT NULL )`
- index `session_transcript_cold_cleanup_marks.sqlite_autoindex_session_transcript_cold_cleanup_marks_1`: First-use SQLite cache of verified cold-archive cleanup scans; PostgreSQL cold cleanup never reads it, and adoption waits for the next agent migration so existing v48 catalog seals remain compatible.; same-version SQLite table. Source: `session_id`
- foreignKey `session_transcript_cold_cleanup_marks.0`: First-use SQLite cache of verified cold-archive cleanup scans; PostgreSQL cold cleanup never reads it, and adoption waits for the next agent migration so existing v48 catalog seals remain compatible.; same-version SQLite table. Source: `FOREIGN KEY ( session_id ) REFERENCES session_transcript_cold_archives ( session_id ) ON DELETE CASCADE`
- virtualTable `session_transcript_fts.session_transcript_fts`: FTS5 is not translated; pendingCapability: search; FTS sync; tsvector + GIN; preserve tokenizer/ranking semantics separately. Source: `CREATE VIRTUAL TABLE session_transcript_fts USING fts5(   text,   session_id UNINDEXED,   message_id UNINDEXED,   role UNINDEXED,   timestamp UNINDEXED,   tokenize = 'unicode61 remove_diacritics 2' )`
- column `session_transcript_fts.text`: Parent table omitted; pendingCapability: search. Source: ``
- column `session_transcript_fts.session_id`: Parent table omitted; pendingCapability: search. Source: ``
- column `session_transcript_fts.message_id`: Parent table omitted; pendingCapability: search. Source: ``
- column `session_transcript_fts.role`: Parent table omitted; pendingCapability: search. Source: ``
- column `session_transcript_fts.timestamp`: Parent table omitted; pendingCapability: search. Source: ``
- column `session_transcript_fts.session_transcript_fts`: Parent table omitted; pendingCapability: search. Source: ``
- column `session_transcript_fts.rank`: Parent table omitted; pendingCapability: search. Source: ``
- internalTable `session_transcript_fts_config.session_transcript_fts_config`: SQLite-owned storage is not translated; pendingCapability: search. Source: `CREATE TABLE 'session_transcript_fts_config'(k PRIMARY KEY, v) WITHOUT ROWID`
- column `session_transcript_fts_config.k`: Parent table omitted; pendingCapability: search. Source: ``
- column `session_transcript_fts_config.v`: Parent table omitted; pendingCapability: search. Source: ``
- primaryKey `session_transcript_fts_config.pk`: Parent table omitted; pendingCapability: search. Source: `k`
- index `session_transcript_fts_config.sqlite_autoindex_session_transcript_fts_config_1`: Parent table omitted; pendingCapability: search. Source: `k`
- internalTable `session_transcript_fts_content.session_transcript_fts_content`: SQLite-owned storage is not translated; pendingCapability: search. Source: `CREATE TABLE 'session_transcript_fts_content'(id INTEGER PRIMARY KEY, c0, c1, c2, c3, c4)`
- column `session_transcript_fts_content.id`: Parent table omitted; pendingCapability: search. Source: `INTEGER`
- column `session_transcript_fts_content.c0`: Parent table omitted; pendingCapability: search. Source: ``
- column `session_transcript_fts_content.c1`: Parent table omitted; pendingCapability: search. Source: ``
- column `session_transcript_fts_content.c2`: Parent table omitted; pendingCapability: search. Source: ``
- column `session_transcript_fts_content.c3`: Parent table omitted; pendingCapability: search. Source: ``
- column `session_transcript_fts_content.c4`: Parent table omitted; pendingCapability: search. Source: ``
- primaryKey `session_transcript_fts_content.pk`: Parent table omitted; pendingCapability: search. Source: `id`
- internalTable `session_transcript_fts_data.session_transcript_fts_data`: SQLite-owned storage is not translated; pendingCapability: search. Source: `CREATE TABLE 'session_transcript_fts_data'(id INTEGER PRIMARY KEY, block BLOB)`
- column `session_transcript_fts_data.id`: Parent table omitted; pendingCapability: search. Source: `INTEGER`
- column `session_transcript_fts_data.block`: Parent table omitted; pendingCapability: search. Source: `BLOB`
- primaryKey `session_transcript_fts_data.pk`: Parent table omitted; pendingCapability: search. Source: `id`
- internalTable `session_transcript_fts_docsize.session_transcript_fts_docsize`: SQLite-owned storage is not translated; pendingCapability: search. Source: `CREATE TABLE 'session_transcript_fts_docsize'(id INTEGER PRIMARY KEY, sz BLOB)`
- column `session_transcript_fts_docsize.id`: Parent table omitted; pendingCapability: search. Source: `INTEGER`
- column `session_transcript_fts_docsize.sz`: Parent table omitted; pendingCapability: search. Source: `BLOB`
- primaryKey `session_transcript_fts_docsize.pk`: Parent table omitted; pendingCapability: search. Source: `id`
- internalTable `session_transcript_fts_idx.session_transcript_fts_idx`: SQLite-owned storage is not translated; pendingCapability: search. Source: `CREATE TABLE 'session_transcript_fts_idx'(segid, term, pgno, PRIMARY KEY(segid, term)) WITHOUT ROWID`
- column `session_transcript_fts_idx.segid`: Parent table omitted; pendingCapability: search. Source: ``
- column `session_transcript_fts_idx.term`: Parent table omitted; pendingCapability: search. Source: ``
- column `session_transcript_fts_idx.pgno`: Parent table omitted; pendingCapability: search. Source: ``
- primaryKey `session_transcript_fts_idx.pk`: Parent table omitted; pendingCapability: search. Source: `segid, term`
- index `session_transcript_fts_idx.sqlite_autoindex_session_transcript_fts_idx_1`: Parent table omitted; pendingCapability: search. Source: `segid, term`
- internalTable `sqlite_sequence.sqlite_sequence`: SQLite-owned storage is not translated. Source: `CREATE TABLE sqlite_sequence(name,seq)`
- column `sqlite_sequence.name`: Parent table omitted. Source: ``
- column `sqlite_sequence.seq`: Parent table omitted. Source: ``
- virtualTable `standing_intents_fts.standing_intents_fts`: FTS5 is not translated; pendingCapability: search; FTS sync; tsvector + GIN; preserve tokenizer/ranking semantics separately. Source: `CREATE VIRTUAL TABLE standing_intents_fts USING fts5(   trigger_keywords,   content = 'standing_intents',   content_rowid = 'intent_key',   tokenize = 'unicode61 remove_diacritics 2' )`
- column `standing_intents_fts.trigger_keywords`: Parent table omitted; pendingCapability: search. Source: ``
- column `standing_intents_fts.standing_intents_fts`: Parent table omitted; pendingCapability: search. Source: ``
- column `standing_intents_fts.rank`: Parent table omitted; pendingCapability: search. Source: ``
- internalTable `standing_intents_fts_config.standing_intents_fts_config`: SQLite-owned storage is not translated; pendingCapability: search. Source: `CREATE TABLE 'standing_intents_fts_config'(k PRIMARY KEY, v) WITHOUT ROWID`
- column `standing_intents_fts_config.k`: Parent table omitted; pendingCapability: search. Source: ``
- column `standing_intents_fts_config.v`: Parent table omitted; pendingCapability: search. Source: ``
- primaryKey `standing_intents_fts_config.pk`: Parent table omitted; pendingCapability: search. Source: `k`
- index `standing_intents_fts_config.sqlite_autoindex_standing_intents_fts_config_1`: Parent table omitted; pendingCapability: search. Source: `k`
- internalTable `standing_intents_fts_data.standing_intents_fts_data`: SQLite-owned storage is not translated; pendingCapability: search. Source: `CREATE TABLE 'standing_intents_fts_data'(id INTEGER PRIMARY KEY, block BLOB)`
- column `standing_intents_fts_data.id`: Parent table omitted; pendingCapability: search. Source: `INTEGER`
- column `standing_intents_fts_data.block`: Parent table omitted; pendingCapability: search. Source: `BLOB`
- primaryKey `standing_intents_fts_data.pk`: Parent table omitted; pendingCapability: search. Source: `id`
- internalTable `standing_intents_fts_docsize.standing_intents_fts_docsize`: SQLite-owned storage is not translated; pendingCapability: search. Source: `CREATE TABLE 'standing_intents_fts_docsize'(id INTEGER PRIMARY KEY, sz BLOB)`
- column `standing_intents_fts_docsize.id`: Parent table omitted; pendingCapability: search. Source: `INTEGER`
- column `standing_intents_fts_docsize.sz`: Parent table omitted; pendingCapability: search. Source: `BLOB`
- primaryKey `standing_intents_fts_docsize.pk`: Parent table omitted; pendingCapability: search. Source: `id`
- internalTable `standing_intents_fts_idx.standing_intents_fts_idx`: SQLite-owned storage is not translated; pendingCapability: search. Source: `CREATE TABLE 'standing_intents_fts_idx'(segid, term, pgno, PRIMARY KEY(segid, term)) WITHOUT ROWID`
- column `standing_intents_fts_idx.segid`: Parent table omitted; pendingCapability: search. Source: ``
- column `standing_intents_fts_idx.term`: Parent table omitted; pendingCapability: search. Source: ``
- column `standing_intents_fts_idx.pgno`: Parent table omitted; pendingCapability: search. Source: ``
- primaryKey `standing_intents_fts_idx.pk`: Parent table omitted; pendingCapability: search. Source: `segid, term`
- index `standing_intents_fts_idx.sqlite_autoindex_standing_intents_fts_idx_1`: Parent table omitted; pendingCapability: search. Source: `segid, term`
- table `transcript_report_run_coverage.transcript_report_run_coverage`: SQLite index of report run IDs on indexed transcripts; PostgreSQL report reads use transcript navigation and never read it.; SQLite-only table. Source: `CREATE TABLE transcript_report_run_coverage (   session_id TEXT NOT NULL PRIMARY KEY,   seq INTEGER NOT NULL,   generation TEXT NOT NULL,   FOREIGN KEY (session_id, seq) REFERENCES transcript_events(session_id, seq) ON DELETE CASCADE ) STRICT, WITHOUT ROWID`
- column `transcript_report_run_coverage.session_id`: SQLite index of report run IDs on indexed transcripts; PostgreSQL report reads use transcript navigation and never read it.; SQLite-only table. Source: `TEXT`
- column `transcript_report_run_coverage.seq`: SQLite index of report run IDs on indexed transcripts; PostgreSQL report reads use transcript navigation and never read it.; SQLite-only table. Source: `INTEGER`
- column `transcript_report_run_coverage.generation`: SQLite index of report run IDs on indexed transcripts; PostgreSQL report reads use transcript navigation and never read it.; SQLite-only table. Source: `TEXT`
- primaryKey `transcript_report_run_coverage.pk`: SQLite index of report run IDs on indexed transcripts; PostgreSQL report reads use transcript navigation and never read it.; SQLite-only table. Source: `session_id`
- index `transcript_report_run_coverage.sqlite_autoindex_transcript_report_run_coverage_1`: SQLite index of report run IDs on indexed transcripts; PostgreSQL report reads use transcript navigation and never read it.; SQLite-only table. Source: `session_id`
- foreignKey `transcript_report_run_coverage.0`: SQLite index of report run IDs on indexed transcripts; PostgreSQL report reads use transcript navigation and never read it.; SQLite-only table. Source: `FOREIGN KEY ( session_id , seq ) REFERENCES transcript_events ( session_id , seq ) ON DELETE CASCADE`
- table `transcript_report_runs.transcript_report_runs`: SQLite index of report run IDs on indexed transcripts; PostgreSQL report reads use transcript navigation and never read it.; SQLite-only table. Source: `CREATE TABLE transcript_report_runs (   session_id TEXT NOT NULL,   seq INTEGER NOT NULL,   run_id TEXT NOT NULL,   PRIMARY KEY (session_id, seq),   FOREIGN KEY (session_id, seq) REFERENCES transcript_events(session_id, seq) ON DELETE CASCADE ) STRICT, WITHOUT ROWID`
- column `transcript_report_runs.session_id`: SQLite index of report run IDs on indexed transcripts; PostgreSQL report reads use transcript navigation and never read it.; SQLite-only table. Source: `TEXT`
- column `transcript_report_runs.seq`: SQLite index of report run IDs on indexed transcripts; PostgreSQL report reads use transcript navigation and never read it.; SQLite-only table. Source: `INTEGER`
- column `transcript_report_runs.run_id`: SQLite index of report run IDs on indexed transcripts; PostgreSQL report reads use transcript navigation and never read it.; SQLite-only table. Source: `TEXT`
- primaryKey `transcript_report_runs.pk`: SQLite index of report run IDs on indexed transcripts; PostgreSQL report reads use transcript navigation and never read it.; SQLite-only table. Source: `session_id, seq`
- index `transcript_report_runs.idx_agent_transcript_report_runs`: SQLite index of report run IDs on indexed transcripts; PostgreSQL report reads use transcript navigation and never read it.; SQLite-only table. Source: `CREATE INDEX idx_agent_transcript_report_runs   ON transcript_report_runs(session_id, run_id)`
- index `transcript_report_runs.sqlite_autoindex_transcript_report_runs_1`: SQLite index of report run IDs on indexed transcripts; PostgreSQL report reads use transcript navigation and never read it.; SQLite-only table. Source: `session_id, seq`
- foreignKey `transcript_report_runs.0`: SQLite index of report run IDs on indexed transcripts; PostgreSQL report reads use transcript navigation and never read it.; SQLite-only table. Source: `FOREIGN KEY ( session_id , seq ) REFERENCES transcript_events ( session_id , seq ) ON DELETE CASCADE`
- trigger `session_transcript_fts_rows.session_transcript_fts_rows_after_delete`: trigger is not translated; pendingCapability: search; FTS sync; plpgsql trigger; preserve atomicity and write authority. Source: `CREATE TRIGGER session_transcript_fts_rows_after_delete AFTER DELETE ON session_transcript_fts_rows BEGIN   DELETE FROM session_transcript_fts WHERE rowid = OLD.id; END`
- trigger `standing_intents.standing_intents_fts_after_delete`: trigger is not translated; pendingCapability: search; FTS sync; plpgsql trigger; preserve atomicity and write authority. Source: `CREATE TRIGGER standing_intents_fts_after_delete AFTER DELETE ON standing_intents BEGIN   INSERT INTO standing_intents_fts(standing_intents_fts, rowid, trigger_keywords)   VALUES ('delete', old.intent_key, old.trigger_keywords); END`
- trigger `standing_intents.standing_intents_fts_after_insert`: trigger is not translated; pendingCapability: search; FTS sync; plpgsql trigger; preserve atomicity and write authority. Source: `CREATE TRIGGER standing_intents_fts_after_insert AFTER INSERT ON standing_intents BEGIN   INSERT INTO standing_intents_fts(rowid, trigger_keywords)   VALUES (new.intent_key, new.trigger_keywords); END`
- trigger `standing_intents.standing_intents_fts_after_update`: trigger is not translated; pendingCapability: search; FTS sync; plpgsql trigger; preserve atomicity and write authority. Source: `CREATE TRIGGER standing_intents_fts_after_update AFTER UPDATE OF trigger_keywords ON standing_intents BEGIN   INSERT INTO standing_intents_fts(standing_intents_fts, rowid, trigger_keywords)   VALUES ('delete', old.intent_key, old.trigger_keywords);   INSERT INTO standing_intents_fts(rowid, trigger_keywords)   VALUES (new.intent_key, new.trigger_keywords); END`
