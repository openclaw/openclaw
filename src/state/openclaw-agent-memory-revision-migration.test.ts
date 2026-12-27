import type { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "./openclaw-agent-db-contract.js";
import { assertOpenClawMigrationWitnessPreserved as assertWitnessPreserved } from "./openclaw-migration-witness.js";
import {
  AGENT_CONTINUATION_BACKUP_TABLES,
  declareAgentContinuationBackupTablesForTest,
} from "./schema-migration-backup-tables.test-support.js";
import {
  agentWitness as captureWitness,
  migrationFixture,
  row,
  rows,
  seedAgentV30Schema,
} from "./schema-migration.test-support.js";

const predecessor = 30;
// Continuation (karmaterminal): recipient authority (51) is the step after upstream's 50 and
// creates its table, so a migration from 30 reaches it too.
const target = OPENCLAW_AGENT_SCHEMA_VERSION;
const scope = [
  ...AGENT_CONTINUATION_BACKUP_TABLES,
  "agent_tool_usage",
  "memory_index_chunks",
  "memory_index_sources",
  "schema_meta",
  "session_creation_operations",
  "session_members",
  "session_pending_inputs",
  "session_recipient_authority",
  "session_transcript_active_event_facts",
  "session_transcript_cold_archive_chunks",
  "trajectory_archive_runs",
  "trajectory_archive_state",
  "transcript_events",
  "transcript_report_run_coverage",
  "transcript_report_runs",
].toSorted();

const withFixture = migrationFixture({ seed, predecessor, target, scope, admission: true });

function seed(database: DatabaseSync): void {
  seedAgentV30Schema(database, predecessor);
  database.exec(`
    PRAGMA foreign_keys = ON;
    INSERT INTO memory_index_sources (path, source, hash, mtime, size)
      VALUES ('memory/retained.md', 'memory', 'source-hash', 1, 42);
    INSERT INTO memory_index_chunks
      (id, path, source, start_line, end_line, hash, model, text, embedding, updated_at)
      VALUES ('retained', 'memory/retained.md', 'memory', 1, 2, 'chunk-hash', 'model',
        'retained 日本語', X'0000803F', 1);
    INSERT INTO memory_index_chunk_recall_metadata (chunk_id, importance)
      VALUES ('retained', 7);
    INSERT INTO cache_entries (scope, key, blob, updated_at)
      VALUES ('unrelated', 'bytes', X'000100FF', 1);
    CREATE INDEX local_memory_source_hash ON memory_index_sources(hash);
    ANALYZE;
  `);
}

function layout(database: DatabaseSync) {
  return database
    .prepare(`SELECT type, name, sql FROM sqlite_schema
      WHERE tbl_name IN ('memory_index_sources', 'memory_index_chunks') ORDER BY type, name`)
    .all();
}

function retained(database: DatabaseSync) {
  return {
    sources: rows(database, "SELECT * FROM memory_index_sources ORDER BY path, source"),
    chunks: rows(database, "SELECT * FROM memory_index_chunks ORDER BY id"),
    revision: row(database, "SELECT revision FROM memory_index_state WHERE id = 1"),
    layout: layout(database),
    userVersion: row(database, "PRAGMA user_version")?.user_version,
    schemaVersion: row(database, "SELECT schema_version FROM schema_meta")?.schema_version,
  };
}

it.each(["commit", "rollback"] as const)(
  "preserves rows, sibling tables and atomic schema publication (%s)",
  async (outcome) => {
    await withFixture(
      "memory-revision.sqlite",
      async ({ database, migrate }) => {
        const before = retained(database);
        const witness = captureWitness(database);
        expect(before.layout.filter((entry) => entry.type === "trigger")).toHaveLength(6);
        await migrate(outcome);
        expect(assertWitnessPreserved(witness, captureWitness(database))).toEqual({
          warnings: [],
        });
        const expectedVersion = outcome === "rollback" ? predecessor : target;
        expect(retained(database)).toEqual({
          ...before,
          userVersion: expectedVersion,
          schemaVersion: expectedVersion,
          layout:
            outcome === "rollback"
              ? before.layout
              : before.layout.filter((entry) => entry.type !== "trigger"),
        });
        expect(rows(database, "PRAGMA foreign_key_check")).toEqual([]);
      },
      "state",
    );
  },
);

it("restores historical triggers while retaining later unrelated writes and statistics", async () => {
  declareAgentContinuationBackupTablesForTest();
  await withFixture(
    "memory-revision-restore.sqlite",
    async ({ database, restore }) => {
      expect(rows(database, "SELECT * FROM session_pending_inputs")).toEqual([]);
      database.exec("DROP TABLE session_pending_inputs");
      await restore(() => retained(database));
      expect(
        rows(database, "SELECT name FROM sqlite_schema WHERE name = 'session_pending_inputs'"),
      ).toEqual([]);
      database.exec("UPDATE memory_index_chunks SET text = 'old-writer-update'");
      expect(row(database, "SELECT revision FROM memory_index_state WHERE id = 1")).toEqual({
        revision: 3,
      });
    },
    "state",
  );
});
