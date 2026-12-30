import { isPostgresSqlConnection, type EngineConnection } from "../infra/sql-connection.js";
import { createSqliteSchemaEnsurer } from "../infra/sqlite-schema-ensure.js";
import { extractSqliteTableSchema } from "../infra/sqlite-schema-sql.js";
import { OPENCLAW_AGENT_SCHEMA_SQL } from "./openclaw-agent-schema.js";

export const SESSION_TRANSCRIPT_ARCHIVES_TABLE = "session_transcript_archives";
export const SESSION_TRANSCRIPT_COLD_CLEANUP_MARKS_TABLE = "session_transcript_cold_cleanup_marks";

const ensureNativeSessionTranscriptArchiveSchema = createSqliteSchemaEnsurer(
  () =>
    extractSqliteTableSchema(OPENCLAW_AGENT_SCHEMA_SQL, SESSION_TRANSCRIPT_ARCHIVES_TABLE, {
      endMarker: "CREATE TABLE IF NOT EXISTS transcript_rewrite_watermarks (",
      includeEndMarker: false,
      errorMessage: "OpenClaw session transcript archive schema markers are missing.",
    }),
  {
    tables: [SESSION_TRANSCRIPT_ARCHIVES_TABLE, "session_transcript_cold_archives"],
    indexes: [
      "idx_agent_session_transcript_archives_pending",
      "idx_agent_session_transcript_archives_retention",
    ],
  },
);

const ensureNativeColdCleanupMarksSchema = createSqliteSchemaEnsurer(
  () =>
    extractSqliteTableSchema(
      OPENCLAW_AGENT_SCHEMA_SQL,
      SESSION_TRANSCRIPT_COLD_CLEANUP_MARKS_TABLE,
      {
        endMarker: "CREATE TABLE IF NOT EXISTS trajectory_runtime_events (",
        includeEndMarker: false,
        errorMessage: "OpenClaw cold cleanup mark schema markers are missing.",
      },
    ),
  { tables: [SESSION_TRANSCRIPT_COLD_CLEANUP_MARKS_TABLE] },
);

export function ensureSessionTranscriptArchiveSchema(database: EngineConnection): void {
  if (!isPostgresSqlConnection(database)) {
    ensureNativeSessionTranscriptArchiveSchema(database);
  }
}

export function ensureSessionTranscriptColdCleanupMarksSchema(database: EngineConnection): void {
  if (!isPostgresSqlConnection(database)) {
    ensureNativeColdCleanupMarksSchema(database);
  }
}

export function withoutAgentColdCleanupMarks(schema: string): string {
  return schema.replace(
    /CREATE TABLE IF NOT EXISTS session_transcript_cold_cleanup_marks \([\s\S]*?\n\) STRICT, WITHOUT ROWID;\n\n/u,
    "",
  );
}
