import type { DatabaseSync } from "node:sqlite";

const retireMeetingIndex = "DROP INDEX IF EXISTS idx_meeting_transcript_sessions_id;";

export const stateIndexRetirementMigration = {
  version: 43,
  tables: ["meeting_transcript_sessions"],
  columns: [],
  migrate(db: DatabaseSync, previousVersion: number): boolean {
    if (
      previousVersion >= 43 ||
      !db // sqlite-allow-raw -- Only retire the historical index on its owning table.
        .prepare(
          "SELECT 1 FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'meeting_transcript_sessions' AND name = 'idx_meeting_transcript_sessions_id'",
        )
        .get()
    ) {
      return false;
    }
    db.exec(retireMeetingIndex); // sqlite-allow-raw -- Transactional index DDL belongs to the versioned migration.
    return true;
  },
  applied: "Retired the secondary meeting session ID index (v43)",
  postgres: `${retireMeetingIndex} DROP INDEX IF EXISTS idx_state_leases_expiry;`,
};

export function withLegacyStateIndexesV42(schema: string): string {
  return schema
    .replace(
      "CREATE INDEX IF NOT EXISTS idx_meeting_transcript_sessions_slug",
      `CREATE INDEX IF NOT EXISTS idx_meeting_transcript_sessions_id
  ON meeting_transcript_sessions(session_id, started_at DESC);

$&`,
    )
    .replace(
      'CREATE INDEX "idx_meeting_transcript_sessions_slug"',
      'CREATE INDEX "idx_meeting_transcript_sessions_id" ON "meeting_transcript_sessions" (("session_id") ASC, ("started_at") DESC);\n\n$&',
    )
    .replace(
      'CREATE INDEX "idx_state_leases_owner"',
      'CREATE INDEX "idx_state_leases_expiry" ON "state_leases" (("expires_at") ASC, ("scope") ASC, ("lease_key") ASC) WHERE "expires_at" IS NOT NULL;\n\n$&',
    );
}
