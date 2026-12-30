import type { DatabaseSync } from "node:sqlite";
import { invalidateSqliteSchemaFacts } from "../infra/sqlite-schema-facts.js";
import { readSqliteUserVersion, writeSqliteUserVersion } from "../infra/sqlite-user-version.js";
import {
  OPENCLAW_STATE_SCHEMA_VERSION,
  WITHDRAWN_STATE_SCHEMA_VERSION,
} from "./openclaw-schema-versions.js";
import { publishStateSchemaVersionAdmission } from "./openclaw-state-db-admission.js";
import { tableExists } from "./openclaw-state-db-schema-helpers.js";
import { readStateSchemaContentVersion } from "./openclaw-state-db-schema-version.js";

export function withdrawStateSchemaVersion(db: DatabaseSync): void {
  if (readStateSchemaContentVersion(db) !== WITHDRAWN_STATE_SCHEMA_VERSION) {
    return;
  }
  if (tableExists(db, "meeting_transcript_sessions")) {
    // sqlite-allow-raw -- Transactional index DDL belongs to the version withdrawal.
    db.exec(`CREATE INDEX IF NOT EXISTS idx_meeting_transcript_sessions_id
      ON meeting_transcript_sessions(session_id, started_at DESC);`);
  }
  for (const statement of [
    "UPDATE schema_meta SET schema_version = ? WHERE meta_key = 'primary' AND schema_version = ?",
    "UPDATE config_machine_state SET value_json = CAST(? AS TEXT) WHERE state_key = 'state.schema.contentVersion' AND value_json = CAST(? AS TEXT)",
  ]) {
    db.prepare(statement).run(OPENCLAW_STATE_SCHEMA_VERSION, WITHDRAWN_STATE_SCHEMA_VERSION);
  }
  const userVersion = Math.min(readSqliteUserVersion(db), OPENCLAW_STATE_SCHEMA_VERSION);
  writeSqliteUserVersion(db, userVersion);
  invalidateSqliteSchemaFacts(db);
  publishStateSchemaVersionAdmission(db, {
    userVersion,
    contentVersion: OPENCLAW_STATE_SCHEMA_VERSION,
  });
}
