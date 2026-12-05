import type { SearchSchema } from "../infra/database-engine/contract.js";

export const TRANSCRIPT_CJK_POSTINGS = "session_transcript_fts_cjk_postings";
export const TRANSCRIPT_CJK_POSTINGS_SINCE = 47;
export const TRANSCRIPT_CJK_PENDING_INDEX = "idx_session_transcript_fts_rows_cjk_pending";

/** Earlier SQLite row maps and all PostgreSQL catalogs keep their original shape. */
export function withoutTranscriptCjkRowCoverage(schema: string): string {
  return schema
    .replace(",\n  cjk_known_empty INTEGER", "")
    .replace(
      /\nCREATE INDEX IF NOT EXISTS idx_session_transcript_fts_rows_cjk_pending\b[^;]*;\n/u,
      "",
    );
}

export const agentTranscriptSearchSchema: SearchSchema = {
  text: {
    transcript: {
      table: "session_transcript_fts",
      fields: ["text"],
      postgres: { identity: "rowid" },
    },
  },
};

// PostgreSQL's derived content mirrors the native FTS columns without changing SQLite DDL.
export const AGENT_TRANSCRIPT_SEARCH_POSTGRES_SQL = `CREATE TABLE "session_transcript_fts" (
  "rowid" bigint PRIMARY KEY REFERENCES "session_transcript_fts_rows" ("id") ON DELETE CASCADE,
  "text" text COLLATE "C",
  "session_id" text COLLATE "C",
  "message_id" text COLLATE "C",
  "role" text COLLATE "C",
  "timestamp" double precision
);
`;
