import { iterateSqliteQuerySync, prepareSqliteQuerySync } from "../../infra/kysely-sync.js";
import {
  sqliteSessionIdWriteScope,
  withSqliteDatabaseWriteScope,
} from "../../infra/sqlite-database-admission.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { tableExists } from "../../state/openclaw-state-db-schema-helpers.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope-helpers.js";

type OwnerLineages = ReadonlyMap<string, string>;

function hasOwnerLineage(database: Pick<OpenClawAgentDatabase, "db">): boolean {
  return tableExists(database.db, "transcript_event_owner_lineage");
}

export function readTranscriptOwnerLineages(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  fromSeq = 0,
): OwnerLineages {
  if (!hasOwnerLineage(database)) {
    return new Map();
  }
  return new Map(
    Array.from(
      iterateSqliteQuerySync(
        database.db,
        getSessionKysely(database.db)
          .selectFrom("transcript_event_owner_lineage as lineage")
          .innerJoin("transcript_event_identities as identity", (join) =>
            join
              .onRef("identity.session_id", "=", "lineage.session_id")
              .onRef("identity.seq", "=", "lineage.seq"),
          )
          .select(["identity.event_id", "lineage.owner_lineage_id"])
          .where("lineage.session_id", "=", sessionId)
          .where("lineage.seq", ">=", fromSeq),
      ),
      (row) => [row.event_id, row.owner_lineage_id] as const,
    ),
  );
}

export function restoreTranscriptOwnerLineagesInTransaction(
  database: OpenClawAgentDatabase,
  sessionId: string,
  lineages: OwnerLineages,
): void {
  if (lineages.size === 0) {
    return;
  }
  const db = getSessionKysely(database.db);
  const restore = prepareSqliteQuerySync<{ eventId: string; ownerLineageId: string }>(
    database.db,
    (parameter) =>
      db
        .insertInto("transcript_event_owner_lineage")
        .columns(["session_id", "seq", "owner_lineage_id"])
        .expression(
          db
            .selectFrom("transcript_event_identities")
            .select([
              "session_id",
              "seq",
              parameter((row) => row.ownerLineageId).as("owner_lineage_id"),
            ])
            .where("session_id", "=", sessionId)
            .where(
              "event_id",
              "=",
              parameter((row) => row.eventId),
            ),
        )
        .onConflict((conflict) =>
          conflict
            .columns(["session_id", "seq"])
            .doUpdateSet((eb) => ({ owner_lineage_id: eb.ref("excluded.owner_lineage_id") })),
        ),
  );
  withSqliteDatabaseWriteScope(database.db, [sqliteSessionIdWriteScope(sessionId)], () => {
    for (const [eventId, ownerLineageId] of lineages) {
      restore({ eventId, ownerLineageId });
    }
  });
}
