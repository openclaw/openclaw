import {
  createSqliteQueryCache,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../../infra/kysely-sync.js";
import { pruneMapToMaxSize } from "../../infra/map-size.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import {
  readSqliteDatabaseScopedWriteToken,
  sqliteSessionIdWriteScope,
} from "../../infra/sqlite-database-admission.js";
import { hasUncommittedSqliteWrites } from "../../infra/sqlite-schema-facts.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import {
  TRANSCRIPT_V2_HEADS,
  type TranscriptV2Database,
} from "../../state/openclaw-agent-transcript-v2-schema.js";
import { tableExists } from "../../state/openclaw-state-db-schema-helpers.js";

export function hasTranscriptV2Storage(database: EngineConnection): boolean {
  return tableExists(database, TRANSCRIPT_V2_HEADS);
}

export function isTranscriptV2(database: EngineConnection, sessionId: string): boolean {
  return (
    hasTranscriptV2Storage(database) &&
    executeSqliteQueryTakeFirstSync(
      database,
      getNodeSqliteKysely<TranscriptV2Database>(database)
        .selectFrom("transcript_v2_heads")
        .select("session_id")
        .where("session_id", "=", sessionId),
    ) !== undefined
  );
}

const MAX_WHOLE_CHATS = 512;
const wholeChats = createSqliteQueryCache(() => new Map<string, string>());

/**
 * Whether a chat stores every row of its history itself, as all V1 chats do. Only a new chat can
 * start out borrowing rows, so the answer holds until the chat is written again.
 */
export function storesWholeTranscript(database: EngineConnection, sessionId: string): boolean {
  const known = wholeChats(database);
  const token = readSqliteDatabaseScopedWriteToken(database, [
    sqliteSessionIdWriteScope(sessionId),
  ]);
  if (token !== undefined && known.get(sessionId) === token) {
    return true;
  }
  const whole =
    executeSqliteQueryTakeFirstSync(
      database,
      getNodeSqliteKysely<TranscriptV2Database & Pick<DB, "transcript_events">>(database)
        .selectFrom("transcript_events")
        .select("seq")
        .where("session_id", "=", sessionId)
        .where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom("transcript_v2_ranges as range")
                .select("range.first_seq")
                .where("range.session_id", "=", sessionId),
            ),
          ),
        )
        .limit(1),
    ) !== undefined;
  if (whole && token !== undefined && !hasUncommittedSqliteWrites(database)) {
    known.delete(sessionId);
    known.set(sessionId, token);
    pruneMapToMaxSize(known, MAX_WHOLE_CHATS);
  }
  return whole;
}

export function assertTranscriptV2Coverage(database: EngineConnection, sessionId: string): void {
  if (!hasTranscriptV2Storage(database)) {
    return;
  }
  const incomplete = executeSqliteQueryTakeFirstSync(
    database,
    getNodeSqliteKysely<TranscriptV2Database & Pick<DB, "transcript_events">>(database)
      .selectFrom("transcript_v2_ranges as range")
      .select("range.first_seq")
      .where("range.session_id", "=", sessionId)
      .where((eb) =>
        eb(
          eb
            .selectFrom("transcript_events as event")
            .select((count) => count.fn.countAll<number>().as("count"))
            .whereRef("event.session_id", "=", "range.owner_id")
            .whereRef("event.seq", ">=", "range.first_seq")
            .whereRef("event.seq", "<", "range.end_seq"),
          "!=",
          eb("range.end_seq", "-", eb.ref("range.first_seq")),
        ),
      )
      .limit(1),
  );
  if (incomplete) {
    throw new Error("Incomplete V2 transcript: missing shared history");
  }
  if (!isTranscriptV2(database, sessionId)) {
    return;
  }
  const own = executeSqliteQueryTakeFirstSync(
    database,
    getNodeSqliteKysely<
      TranscriptV2Database & Pick<DB, "transcript_events" | "session_transcript_index_state">
    >(database)
      .selectFrom("transcript_events")
      .select((eb) => [
        eb.fn.countAll<number>().as("count"),
        eb.fn.max("seq").as("last"),
        eb
          .selectFrom("transcript_v2_ranges")
          .select((range) =>
            range.fn
              .coalesce(
                range.fn.sum<number>(range("end_seq", "-", range.ref("first_seq"))),
                range.lit(0),
              )
              .as("inherited"),
          )
          .where("session_id", "=", sessionId)
          .as("inherited"),
        eb
          .selectFrom("transcript_v2_ranges")
          .select((range) => range.fn.max("end_seq").as("inherited_end"))
          .where("session_id", "=", sessionId)
          .as("inherited_end"),
        eb
          .selectFrom("transcript_v2_gaps")
          .select((gap) =>
            gap.fn
              .coalesce(gap.fn.sum<number>(gap("end_seq", "-", gap.ref("first_seq"))), gap.lit(0))
              .as("skipped"),
          )
          .where("session_id", "=", sessionId)
          .as("skipped"),
        eb
          .selectFrom("session_transcript_index_state")
          .select("indexed_seq")
          .where("session_id", "=", sessionId)
          .as("indexed"),
      ])
      .where("session_id", "=", sessionId),
  );
  const last = Math.max(own?.last ?? -1, (own?.inherited_end ?? 0) - 1);
  const covered = own ? own.count + Number(own.inherited) + Number(own.skipped) : 0;
  if (own && (covered !== last + 1 || (own.indexed ?? -1) > last)) {
    throw new Error("Incomplete V2 transcript: missing logical positions");
  }
}
