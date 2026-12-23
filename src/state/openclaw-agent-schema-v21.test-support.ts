import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { AGENT_CONTINUATION_LINEAGE_TABLES } from "./openclaw-agent-continuation-lineage-schema.js";
import { resolveOpenClawAgentSqlitePath } from "./openclaw-agent-db.paths.js";

export const OPENCLAW_AGENT_SCHEMA_V21_SQL = fs.readFileSync(
  new URL("../../test/fixtures/sqlite/openclaw-agent-schema-v21.sql", import.meta.url),
  "utf8",
);

export function seedOpenClawAgentSchemaV21(database: DatabaseSync, agentId = "main"): void {
  database.exec(OPENCLAW_AGENT_SCHEMA_V21_SQL);
  database.exec("PRAGMA user_version = 21");
  database
    .prepare(`INSERT INTO schema_meta
    (meta_key, role, schema_version, agent_id, app_version, created_at, updated_at)
    VALUES ('primary', 'agent', 21, ?, '2026.9.4', 1, 1)`)
    .run(agentId);
}

export function materializeV21WorkerAgentDatabase(stateDir: string): string {
  const databasePath = resolveOpenClawAgentSqlitePath({
    agentId: "worker-1",
    env: { OPENCLAW_STATE_DIR: stateDir },
  });
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  const database = new (requireNodeSqlite().DatabaseSync)(databasePath);
  try {
    seedOpenClawAgentSchemaV21(database, "worker-1");
  } finally {
    database.close();
  }
  return databasePath;
}

export function restoreEmptyV21StorageForHistoricalFixture(database: DatabaseSync): void {
  const tables = [
    "transcript_events",
    "memory_index_chunks",
    "memory_embedding_cache",
    "memory_entry_origins",
    "session_transcript_fts_rows",
    "session_entry_snapshots",
    "context_engine_turn_outbox",
    "trajectory_runtime_events",
    "session_pending_inputs",
    ...AGENT_CONTINUATION_LINEAGE_TABLES,
  ];
  for (const table of tables) {
    if (database.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()) {
      throw new Error(`Historical fixture must not discard ${table} data`);
    }
  }
  const foreignKeys = database.prepare("PRAGMA foreign_keys").get()?.foreign_keys;
  database.exec("PRAGMA foreign_keys = OFF; BEGIN IMMEDIATE");
  try {
    for (const table of tables) {
      database.exec(`DROP TABLE ${table}`);
    }
    database.exec("ALTER TABLE session_nodes DROP COLUMN snapshot_revision");
    database.exec(`
      DROP INDEX IF EXISTS idx_agent_session_nodes_optional_references;
      ALTER TABLE session_nodes DROP COLUMN session_started_at;
      ALTER TABLE session_nodes DROP COLUMN has_optional_references;
      ALTER TABLE session_nodes DROP COLUMN owner_lineage_id;
      ALTER TABLE session_members DROP COLUMN access;
    `);
    database.exec("DROP INDEX idx_agent_session_windows_conversation");
    database.exec(OPENCLAW_AGENT_SCHEMA_V21_SQL);
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  } finally {
    if (foreignKeys === 1) {
      database.exec("PRAGMA foreign_keys = ON");
    }
  }
}
