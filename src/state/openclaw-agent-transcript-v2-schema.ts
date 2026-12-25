import type { DatabaseSync } from "node:sqlite";
import { newTranscriptStorage } from "../config/sessions/transcript-storage-policy.js";
import type { PostgresSchemaFragment } from "../infra/database-engine/contract.js";
import { installPostgresSchemaFragment } from "../infra/database-engine/postgres-schema-fragment.js";
import { isPostgresSqlConnection, type EngineConnection } from "../infra/sql-connection.js";
import { createSqliteSchemaEnsurer } from "../infra/sqlite-schema-ensure.js";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import { persistAgentSchemaMetadata } from "./openclaw-agent-db-metadata-write.js";
import { readExistingAgentSchemaMeta } from "./openclaw-agent-db-metadata.js";
import { stageOpenClawAgentDatabaseSchemaExtension } from "./openclaw-agent-db-schema-extension.worker.js";
import { agentReaderFloor } from "./openclaw-schema-versions.js";
import { tableExists } from "./openclaw-state-db-schema-helpers.js";

export type TranscriptV2Database = {
  transcript_v2_heads: { session_id: string };
  transcript_v2_gaps: { session_id: string; first_seq: number; end_seq: number };
  transcript_v2_ranges: {
    session_id: string;
    first_seq: number;
    end_seq: number;
    owner_id: string;
    first_active: number | null;
    last_active: number | null;
  };
};

export const TRANSCRIPT_V2_HEADS = "transcript_v2_heads";

/** The first agent schema version whose builds resolve shared transcript history. */
export const TRANSCRIPT_V2_MIN_READER = 49;

const TRANSCRIPT_V2_TABLES = [
  TRANSCRIPT_V2_HEADS,
  "transcript_v2_ranges",
  "transcript_v2_gaps",
] as const;

export const TRANSCRIPT_V2_SQLITE_SQL = `
CREATE TABLE IF NOT EXISTS transcript_v2_heads (
  session_id TEXT PRIMARY KEY REFERENCES session_windows(session_id) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS transcript_v2_ranges (
  session_id TEXT NOT NULL REFERENCES session_windows(session_id) ON DELETE CASCADE,
  first_seq INTEGER NOT NULL CHECK(first_seq > 0),
  end_seq INTEGER NOT NULL CHECK(end_seq > first_seq),
  owner_id TEXT NOT NULL REFERENCES session_windows(session_id),
  first_active INTEGER,
  last_active INTEGER,
  PRIMARY KEY(session_id, first_seq),
  CHECK(owner_id != session_id)
) STRICT, WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS transcript_v2_gaps (
  session_id TEXT NOT NULL REFERENCES session_windows(session_id) ON DELETE CASCADE,
  first_seq INTEGER NOT NULL CHECK(first_seq > 0),
  end_seq INTEGER NOT NULL CHECK(end_seq > first_seq),
  PRIMARY KEY(session_id, first_seq)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_transcript_v2_range_owner
  ON transcript_v2_ranges(owner_id, first_seq, end_seq);
`;

const install = createSqliteSchemaEnsurer(() => TRANSCRIPT_V2_SQLITE_SQL, {
  tables: TRANSCRIPT_V2_TABLES,
  indexes: ["idx_transcript_v2_range_owner"],
});

export const TRANSCRIPT_V2_POSTGRES_TABLES_SQL = `
CREATE TABLE transcript_v2_heads (
  session_id text COLLATE "C" NOT NULL,
  PRIMARY KEY (session_id)
);
CREATE TABLE transcript_v2_ranges (
  session_id text COLLATE "C" NOT NULL,
  first_seq bigint NOT NULL,
  end_seq bigint NOT NULL,
  owner_id text COLLATE "C" NOT NULL,
  first_active bigint,
  last_active bigint,
  PRIMARY KEY (session_id, first_seq),
  CHECK (first_seq > 0),
  CHECK (end_seq > first_seq),
  CHECK (owner_id != session_id)
);
CREATE TABLE transcript_v2_gaps (
  session_id text COLLATE "C" NOT NULL,
  first_seq bigint NOT NULL,
  end_seq bigint NOT NULL,
  PRIMARY KEY (session_id, first_seq),
  CHECK (first_seq > 0),
  CHECK (end_seq > first_seq)
);
`;

export const TRANSCRIPT_V2_POSTGRES_KEYS_SQL = `
CREATE INDEX idx_transcript_v2_range_owner
  ON transcript_v2_ranges (owner_id, first_seq, end_seq);
ALTER TABLE transcript_v2_heads
  ADD FOREIGN KEY (session_id) REFERENCES session_windows (session_id) ON DELETE CASCADE;
ALTER TABLE transcript_v2_ranges
  ADD FOREIGN KEY (session_id) REFERENCES session_windows (session_id) ON DELETE CASCADE;
ALTER TABLE transcript_v2_ranges
  ADD FOREIGN KEY (owner_id) REFERENCES session_windows (session_id);
ALTER TABLE transcript_v2_gaps
  ADD FOREIGN KEY (session_id) REFERENCES session_windows (session_id) ON DELETE CASCADE;
`;

export const TRANSCRIPT_V2_POSTGRES_FRAGMENT: PostgresSchemaFragment = {
  id: "transcript_v2",
  tables: TRANSCRIPT_V2_TABLES,
  dependencies: [],
  activation: "first-use",
  minReader: TRANSCRIPT_V2_MIN_READER,
  sql: TRANSCRIPT_V2_POSTGRES_TABLES_SQL + TRANSCRIPT_V2_POSTGRES_KEYS_SQL,
};

function refuseOlderReaders(db: DatabaseSync): void {
  const metadata = readExistingAgentSchemaMeta(db);
  if (!metadata?.agentId || metadata.schemaVersion === null) {
    throw new Error("Shared transcript storage requires an admitted agent database");
  }
  const { agentId, schemaVersion: version } = metadata;
  const minReader = Math.max(metadata.minReader ?? version, TRANSCRIPT_V2_MIN_READER);
  persistAgentSchemaMetadata(
    db,
    agentId,
    version,
    agentReaderFloor({ version, minReader }, version),
  );
}

export function ensureTranscriptV2Schema(db: EngineConnection) {
  if (!db.isTransaction) {
    throw new Error("Transcript storage must be initialized in the owning transaction");
  }
  if (isPostgresSqlConnection(db)) {
    installPostgresSchemaFragment(db, TRANSCRIPT_V2_POSTGRES_FRAGMENT.id);
    return;
  }
  install(db, (apply) => {
    apply(db);
    refuseOlderReaders(db);
    stageOpenClawAgentDatabaseSchemaExtension(db);
  });
}

export function prepareTranscriptV2Storage(db: EngineConnection): boolean {
  if (newTranscriptStorage() !== "v2" || tableExists(db, TRANSCRIPT_V2_HEADS)) {
    return false;
  }
  runSqliteImmediateTransactionSync(db, () => ensureTranscriptV2Schema(db), {
    operationLabel: "agent.transcript-v2.prepare",
  });
  return true;
}
