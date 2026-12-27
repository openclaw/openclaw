import { extractSqliteTableSchema } from "../infra/sqlite-schema-sql.js";
import { TRANSCRIPT_FTS_ROW_SCHEMA_VERSION } from "./openclaw-agent-db-contract.js";
import { withoutSessionRecipientAuthoritySchema } from "./openclaw-agent-recipient-authority-schema.js";
import { withoutSessionEntrySnapshotsSchema } from "./openclaw-agent-session-snapshots-schema.js";
import { withoutAgentColdCleanupMarks } from "./openclaw-agent-session-transcript-archive-schema.js";
import { withDeployedTranscriptFtsRowSchema } from "./openclaw-agent-transcript-fts-schema-source.js";
import { withoutAgentTranscriptReportRuns } from "./openclaw-agent-transcript-report-runs-schema.js";

const LEGACY_STORAGE_TABLES = {
  transcript_events: `CREATE TABLE IF NOT EXISTS transcript_events (
  session_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  event_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, seq),
  FOREIGN KEY (session_id) REFERENCES "session_windows"(session_id) ON DELETE CASCADE
) STRICT;`,
  memory_index_chunks: `CREATE TABLE IF NOT EXISTS memory_index_chunks (
  id TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'memory',
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  hash TEXT NOT NULL,
  model TEXT NOT NULL,
  text TEXT NOT NULL,
  embedding TEXT NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;`,
  memory_embedding_cache: `CREATE TABLE IF NOT EXISTS memory_embedding_cache (
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  provider_key TEXT NOT NULL,
  hash TEXT NOT NULL,
  embedding TEXT NOT NULL,
  dims INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (provider, model, provider_key, hash)
) STRICT;`,
};

export function withoutAgentOptionalReferencesIndex(schema: string): string {
  return schema.replace(
    /\nCREATE INDEX IF NOT EXISTS idx_agent_session_nodes_optional_references\b[^;]*;\n/gu,
    "",
  );
}

export function withLegacyAgentStorageSchema(schema: string, version = 21): string {
  let historicalSchema = withoutAgentTranscriptReportRuns(
    withoutAgentColdCleanupMarks(
      withoutAgentOptionalReferencesIndex(
        withoutSessionEntrySnapshotsSchema(withoutSessionRecipientAuthoritySchema(schema)),
      ),
    ),
  );
  for (const [table, legacySchema] of Object.entries(LEGACY_STORAGE_TABLES)) {
    historicalSchema = historicalSchema.replace(
      extractSqliteTableSchema(historicalSchema, table),
      legacySchema,
    );
  }
  if (historicalSchema.includes("CREATE TABLE IF NOT EXISTS session_transcript_fts_rows (")) {
    historicalSchema = historicalSchema.replace(
      extractSqliteTableSchema(historicalSchema, "session_transcript_fts_rows", {
        endMarker: "INSERT OR IGNORE INTO memory_index_state",
        includeEndMarker: false,
      }),
      "",
    );
  }
  return version === TRANSCRIPT_FTS_ROW_SCHEMA_VERSION
    ? withDeployedTranscriptFtsRowSchema(historicalSchema)
    : historicalSchema;
}
