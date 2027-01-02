import type { DatabaseSync } from "node:sqlite";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { invalidateSqliteSchemaFacts } from "../infra/sqlite-schema-facts.js";
import { readSqliteUserVersion, writeSqliteUserVersion } from "../infra/sqlite-user-version.js";
import {
  OPENCLAW_STATE_SCHEMA_VERSION,
  WITHDRAWN_STATE_SCHEMA_VERSION,
} from "./openclaw-schema-versions.js";
import { publishStateSchemaVersionAdmission } from "./openclaw-state-db-admission.js";
import { tableExists } from "./openclaw-state-db-schema-helpers.js";
import {
  CONTENT_VERSION_KEY,
  readStateSchemaContentVersion,
} from "./openclaw-state-db-schema-version.js";
import type { DB } from "./openclaw-state-db.generated.js";

export function withdrawStateSchemaVersion(db: DatabaseSync): void {
  if (readStateSchemaContentVersion(db) !== WITHDRAWN_STATE_SCHEMA_VERSION) {
    return;
  }
  if (tableExists(db, "meeting_transcript_sessions")) {
    // sqlite-allow-raw -- Transactional index DDL belongs to the version withdrawal.
    db.exec(`CREATE INDEX IF NOT EXISTS idx_meeting_transcript_sessions_id
      ON meeting_transcript_sessions(session_id, started_at DESC);`);
  }
  const kysely = getNodeSqliteKysely<Pick<DB, "config_machine_state" | "schema_meta">>(db);
  executeSqliteQuerySync(
    db,
    kysely
      .updateTable("schema_meta")
      .set({ schema_version: OPENCLAW_STATE_SCHEMA_VERSION })
      .where("meta_key", "=", "primary")
      .where("schema_version", "=", WITHDRAWN_STATE_SCHEMA_VERSION),
  );
  executeSqliteQuerySync(
    db,
    kysely
      .updateTable("config_machine_state")
      .set({ value_json: String(OPENCLAW_STATE_SCHEMA_VERSION) })
      .where("state_key", "=", CONTENT_VERSION_KEY)
      .where("value_json", "=", String(WITHDRAWN_STATE_SCHEMA_VERSION)),
  );
  const userVersion = Math.min(readSqliteUserVersion(db), OPENCLAW_STATE_SCHEMA_VERSION);
  writeSqliteUserVersion(db, userVersion);
  invalidateSqliteSchemaFacts(db);
  publishStateSchemaVersionAdmission(db, {
    userVersion,
    contentVersion: OPENCLAW_STATE_SCHEMA_VERSION,
  });
}
