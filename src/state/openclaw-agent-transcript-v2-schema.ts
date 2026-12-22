import type { DatabaseSync } from "node:sqlite";
import { createSqliteSchemaEnsurer } from "../infra/sqlite-schema-ensure.js";
import { stageOpenClawAgentDatabaseSchemaExtension } from "./openclaw-agent-db-schema-extension.worker.js";

export type TranscriptV2Database = {
  transcript_v2_heads: { session_id: string; next_seq: number; tail_block: string };
  transcript_v2_spans: { session_id: string; first_seq: number; end_seq: number; block_id: string };
  transcript_v2_cells: {
    block_id: string;
    seq: number;
    event_json: string | null;
    event_zstd: Uint8Array | null;
    event_utf8_bytes: number;
  };
};

export const TRANSCRIPT_V2_HEADS = "transcript_v2_heads";

const install = createSqliteSchemaEnsurer(
  () => `
CREATE TABLE IF NOT EXISTS transcript_v2_heads (
  session_id TEXT PRIMARY KEY REFERENCES session_windows(session_id) ON DELETE CASCADE,
  next_seq INTEGER NOT NULL CHECK(next_seq >= 0),
  tail_block TEXT NOT NULL UNIQUE
) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS transcript_v2_cells (
  block_id TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK(seq >= 0),
  event_json TEXT,
  event_zstd BLOB,
  event_utf8_bytes INTEGER NOT NULL CHECK(event_utf8_bytes > 0),
  PRIMARY KEY(block_id, seq),
  CHECK ((event_json IS NULL) != (event_zstd IS NULL))
) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS transcript_v2_spans (
  session_id TEXT NOT NULL REFERENCES transcript_v2_heads(session_id) ON DELETE CASCADE,
  first_seq INTEGER NOT NULL CHECK(first_seq >= 0),
  end_seq INTEGER NOT NULL CHECK(end_seq > first_seq),
  block_id TEXT NOT NULL,
  PRIMARY KEY(session_id, first_seq)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_transcript_v2_owners ON transcript_v2_spans(block_id, first_seq, end_seq);
CREATE TRIGGER IF NOT EXISTS transcript_v2_release AFTER DELETE ON transcript_v2_spans BEGIN
  DELETE FROM transcript_v2_cells WHERE block_id = OLD.block_id
    AND seq >= OLD.first_seq AND seq < OLD.end_seq
    AND NOT EXISTS (SELECT 1 FROM transcript_v2_spans AS s WHERE s.block_id = OLD.block_id
      AND s.first_seq <= transcript_v2_cells.seq AND s.end_seq > transcript_v2_cells.seq);
END;
CREATE VIEW IF NOT EXISTS transcript_v2_logical_events AS
  SELECT e.session_id, e.seq, e.created_at,
    coalesce(e.event_json,c.event_json) AS event_json,
    coalesce(e.event_zstd,c.event_zstd) AS event_zstd,
    e.event_utf8_bytes, e.navigation_json, e.navigation_type, e.navigation_custom_type,
    e.navigation_display, e.message_role, e.navigation_last_type, e.navigation_last_custom_type,
    e.navigation_valid
  FROM transcript_events AS e
  LEFT JOIN transcript_v2_spans AS s ON s.session_id = e.session_id
    AND s.first_seq = (SELECT max(r.first_seq) FROM transcript_v2_spans AS r
      WHERE r.session_id = e.session_id AND r.first_seq <= e.seq)
    AND s.end_seq > e.seq AND e.event_json IS NULL AND e.event_zstd IS NULL
  LEFT JOIN transcript_v2_cells AS c ON c.block_id = s.block_id AND c.seq = e.seq
    AND c.event_utf8_bytes = e.event_utf8_bytes;
`,
  {
    tables: [TRANSCRIPT_V2_HEADS, "transcript_v2_spans", "transcript_v2_cells"],
    indexes: ["idx_transcript_v2_owners"],
  },
);

export function ensureTranscriptV2Schema(db: DatabaseSync) {
  if (!db.isTransaction) {
    throw new Error("Transcript storage must be initialized in the owning transaction");
  }
  install(db, (apply) => {
    apply(db);
    stageOpenClawAgentDatabaseSchemaExtension(db);
  });
}
