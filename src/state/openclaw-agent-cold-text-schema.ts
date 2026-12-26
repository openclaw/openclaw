import type { DatabaseSync } from "node:sqlite";
import { ensureColumn } from "./openclaw-state-db-schema-helpers.js";

export { AGENT_COLD_TEXT_SCHEMA_VERSION } from "./openclaw-schema-versions.js";

const coldTextColumn = "text_indexed_at INTEGER";

export function withoutAgentColdTextState(schema: string): string {
  return schema.replace(`  archive_blob BLOB,\n  ${coldTextColumn},\n`, "  archive_blob BLOB,\n");
}

export function withoutAgentPostgresColdTextState(schema: string): string {
  return schema.replace(
    '  "archive_blob" bytea,\n  "text_indexed_at" bigint,\n',
    '  "archive_blob" bytea,\n',
  );
}

export function migrateAgentColdTextStateInTransaction(database: DatabaseSync): void {
  ensureColumn(database, "session_transcript_cold_archives", coldTextColumn);
}

export const AGENT_COLD_TEXT_POSTGRES_MIGRATION_SQL =
  "ALTER TABLE session_transcript_cold_archives ADD COLUMN text_indexed_at BIGINT;";
