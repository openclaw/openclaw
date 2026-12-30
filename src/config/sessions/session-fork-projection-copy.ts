import type { Kysely } from "kysely";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
} from "../../infra/kysely-sync.js";
import {
  sqliteSessionIdWriteScope,
  withSqliteDatabaseWriteScope,
} from "../../infra/sqlite-database-admission.js";
import type { OpenClawAgentReadOnlyDatabase } from "../../state/openclaw-agent-db-readonly-open.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { selectSessionTranscriptProjectionState } from "./session-transcript-index.js";
import { readTranscriptInOrder } from "./transcript-v2-ranges.js";
import { getTranscriptKysely } from "./transcript-v2-reads.js";

type ForkProjectionDatabase = Pick<
  DB,
  | "session_transcript_active_events"
  | "session_transcript_cold_archives"
  | "session_transcript_index_state"
  | "session_transcript_fts_rows"
  | "transcript_events"
  | "transcript_event_identities"
>;

function getForkProjectionKysely(database: OpenClawAgentReadOnlyDatabase) {
  return getTranscriptKysely<ForkProjectionDatabase>(database.db);
}

export function canCopySessionForkProjection(
  database: OpenClawAgentReadOnlyDatabase,
  sourceId: string,
  lastSeq: number,
): boolean {
  if (!Number.isSafeInteger(lastSeq) || lastSeq < 0) {
    return false;
  }
  const db = getForkProjectionKysely(database);
  const state = executeSqliteQueryTakeFirstSync(
    database.db,
    db
      .selectFrom(selectSessionTranscriptProjectionState(database.db, sourceId).as("state"))
      .selectAll("state")
      .select((eb) => [
        eb
          .selectFrom("transcript_events")
          .select("seq")
          .where("session_id", "=", sourceId)
          .orderBy("seq", "desc")
          .limit(1)
          .as("last_seq"),
        eb
          .exists(
            eb
              .selectFrom("session_transcript_cold_archives")
              .select("session_id")
              .where("session_id", "=", sourceId),
          )
          .as("cold"),
      ]),
  );
  return Boolean(
    state &&
    state.needs_rebuild === 0 &&
    state.indexed_seq === lastSeq &&
    state.last_seq === lastSeq &&
    !state.has_unclassified &&
    !state.cold,
  );
}

function hasHeaderOnlyProjection(database: OpenClawAgentDatabase, targetId: string): boolean {
  const db = getForkProjectionKysely(database);
  return (
    executeSqliteQueryTakeFirstSync(
      database.db,
      db
        .selectFrom("session_transcript_index_state")
        .select("session_id")
        .where("session_id", "=", targetId)
        .where("indexed_seq", "=", 0)
        .where("needs_rebuild", "=", 0)
        .where("active_event_count", "=", 0)
        .where("active_message_count", "=", 0)
        .where("leaf_event_id", "is", null)
        .where((eb) =>
          eb.and([
            eb.not(
              eb.exists(
                eb
                  .selectFrom("session_transcript_fts_rows")
                  .select("id")
                  .where("session_id", "=", targetId),
              ),
            ),
            eb.not(
              eb.exists(
                eb
                  .selectFrom("session_transcript_cold_archives")
                  .select("session_id")
                  .where("session_id", "=", targetId),
              ),
            ),
          ]),
        ),
    ) !== undefined
  );
}

/** Positions are consecutive from zero, so the last one gives the count without reading the rest. */
function countActive(
  database: OpenClawAgentDatabase,
  sessionId: string,
  position: "active_position" | "message_position",
): number {
  const [last] = readTranscriptInOrder(
    database.db,
    sessionId,
    { by: "position", descending: true, limit: 1 },
    (stored: Kysely<ForkProjectionDatabase>, { ownerId, first, last: end }) =>
      stored
        .selectFrom("session_transcript_active_events")
        .select(position)
        .where("session_id", "=", ownerId)
        .where("active_position", ">=", first)
        .where("active_position", "<=", end)
        .where(position, "is not", null)
        .orderBy("active_position", "desc"),
  );
  return (last?.[position] ?? -1) + 1;
}

export function copySessionForkProjection(
  database: OpenClawAgentDatabase,
  sourceId: string,
  targetId: string,
  sourceHead: number,
  lastSeq: number,
  leafEventId: string,
): void {
  if (!database.db.isTransaction) {
    throw new Error("Session fork projection copy requires a write transaction");
  }
  if (
    sourceId === targetId ||
    lastSeq > sourceHead ||
    !canCopySessionForkProjection(database, sourceId, sourceHead) ||
    !hasHeaderOnlyProjection(database, targetId)
  ) {
    throw new Error("Session fork projections are not equivalent and ready for copying");
  }
  const db = getForkProjectionKysely(database);
  const prefix = lastSeq < sourceHead;
  withSqliteDatabaseWriteScope(database.db, [sqliteSessionIdWriteScope(targetId)], () => {
    if (prefix) {
      executeSqliteQuerySync(
        database.db,
        db
          .updateTable("session_transcript_index_state")
          .set({
            indexed_seq: lastSeq,
            leaf_event_id: leafEventId,
            active_event_count: countActive(database, targetId, "active_position"),
            active_message_count: countActive(database, targetId, "message_position"),
          })
          .where("session_id", "=", targetId),
      );
      return;
    }
    executeSqliteQuerySync(
      database.db,
      db
        .insertInto("session_transcript_index_state")
        .columns([
          "session_id",
          "indexed_seq",
          "leaf_event_id",
          "needs_rebuild",
          "active_event_count",
          "active_message_count",
          "updated_at",
        ])
        .expression((query) =>
          query
            .selectFrom("session_transcript_index_state as source")
            .innerJoin("session_transcript_index_state as target", (join) =>
              join.on("target.session_id", "=", targetId),
            )
            .select([
              "target.session_id",
              "source.indexed_seq",
              "source.leaf_event_id",
              "source.needs_rebuild",
              "source.active_event_count",
              "source.active_message_count",
              "target.updated_at",
            ])
            .where("source.session_id", "=", sourceId),
        )
        .onConflict((conflict) =>
          conflict.column("session_id").doUpdateSet((eb) => ({
            indexed_seq: eb.ref("excluded.indexed_seq"),
            leaf_event_id: eb.ref("excluded.leaf_event_id"),
            needs_rebuild: eb.ref("excluded.needs_rebuild"),
            active_event_count: eb.ref("excluded.active_event_count"),
            active_message_count: eb.ref("excluded.active_message_count"),
          })),
        ),
    );
  });
}
