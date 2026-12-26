import type { ExpressionBuilder } from "kysely";
import { iterateSqliteQuerySync, sqliteStringSet } from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../../infra/sql-connection.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import { readLegacyCompactionHistory } from "./legacy-compaction-history.js";
import { parseCanonicalSqliteSessionEntry } from "./session-entry-json.js";
import { getTranscriptKysely } from "./transcript-v2-reads.js";
import type { InternalSessionEntry } from "./types.js";

export function readSessionColdNodeProtection(
  database: { db: EngineConnection },
  beforeMs: number,
  liveSessionKeys: ReadonlySet<string>,
  sessionIds?: readonly string[],
  assertCurrent?: () => void,
  previousPage?: { protectedIds: Set<string>; busyKeys: Set<string> },
) {
  const db = getTranscriptKysely<DB>(database.db);
  const postgres = isPostgresSqlConnection(database.db);
  const contains = (eb: ExpressionBuilder<DB, "session_nodes">, needle: string) =>
    eb(eb.fn<number>(postgres ? "strpos" : "instr", ["entry_json", eb.val(needle)]), ">", 0);
  const needsEntryJson = (eb: ExpressionBuilder<DB, "session_nodes">) =>
    eb.or([
      eb("entry_valid", "!=", 1),
      eb("has_optional_references", "!=", 0),
      contains(eb, "resumeAfterRestart"),
      contains(eb, "\\u"),
    ]);
  const protectedIds = previousPage?.protectedIds ?? new Set<string>();
  const busyKeys = previousPage?.busyKeys ?? new Set(liveSessionKeys);
  for (const row of iterateSqliteQuerySync(
    database.db,
    db
      .selectFrom("session_nodes")
      .select([
        "session_key",
        "current_session_id",
        "updated_at",
        "last_activity_at",
        "last_interaction_at",
      ])
      .select((eb) =>
        eb
          .case()
          .when(needsEntryJson(eb))
          .then(eb.ref("entry_json"))
          .else(null)
          .end()
          .as("entry_json"),
      )
      .$if(sessionIds === undefined, (query) =>
        query.where((eb) => {
          const relevant = eb.or([
            needsEntryJson(eb),
            eb("updated_at", ">=", beforeMs),
            eb("last_activity_at", ">=", beforeMs),
            eb("last_interaction_at", ">=", beforeMs),
          ]);
          return previousPage !== undefined
            ? eb.and([eb("has_optional_references", "!=", 1), relevant])
            : relevant;
        }),
      )
      .$if(sessionIds !== undefined, (query) =>
        query.where((eb) => {
          const owners = eb.or([
            eb("current_session_id", "in", sqliteStringSet(sessionIds!)),
            eb(
              "session_key",
              "in",
              db
                .selectFrom("session_windows")
                .select("session_key")
                .where("session_id", "in", sqliteStringSet(sessionIds!)),
            ),
          ]);
          return !previousPage
            ? eb.or([eb("has_optional_references", "=", eb.lit(1)), owners])
            : eb.and([eb("has_optional_references", "!=", 1), owners]);
        }),
      ),
  )) {
    assertCurrent?.();
    if (
      Math.max(row.updated_at, row.last_activity_at ?? 0, row.last_interaction_at ?? 0) >= beforeMs
    ) {
      protectedIds.add(row.current_session_id);
    }
    if (row.entry_json === null) {
      continue;
    }
    const entry: InternalSessionEntry | undefined =
      parseCanonicalSqliteSessionEntry({ ...row, entry_json: row.entry_json }) ?? undefined;
    if (!entry || entry.resumeAfterRestart) {
      busyKeys.add(row.session_key);
    }
    if (!entry) {
      continue;
    }
    if (entry.previousSessionId) {
      protectedIds.add(entry.previousSessionId);
    }
    for (const checkpoint of readLegacyCompactionHistory(entry)) {
      for (const id of [
        checkpoint.sessionId,
        checkpoint.preCompaction.sessionId,
        checkpoint.postCompaction.sessionId,
      ]) {
        if (id && id !== row.current_session_id) {
          protectedIds.add(id);
        }
      }
    }
  }
  return { protectedIds, busyKeys };
}

export function readSessionColdStorageProtection(
  database: { db: EngineConnection },
  beforeMs: number,
  liveSessionKeys: ReadonlySet<string>,
  sessionIds?: readonly string[],
  assertCurrent?: () => void,
): Set<string> {
  const db = getTranscriptKysely<DB>(database.db);
  const { protectedIds, busyKeys } = readSessionColdNodeProtection(
    database,
    beforeMs,
    liveSessionKeys,
    sessionIds,
    assertCurrent,
  );
  for (const row of iterateSqliteQuerySync(
    database.db,
    db
      .selectFrom("session_windows")
      .select("session_id")
      .$if(sessionIds !== undefined, (query) =>
        query.where("session_id", "in", sqliteStringSet(sessionIds!)),
      )
      .where((eb) =>
        eb.or([
          ...(busyKeys.size > 0 ? [eb("session_key", "in", sqliteStringSet([...busyKeys]))] : []),
          eb("updated_at", ">=", beforeMs),
          eb(eb.fn.coalesce("transcript_updated_at", eb.val(0)), ">=", beforeMs),
        ]),
      ),
  )) {
    assertCurrent?.();
    protectedIds.add(row.session_id);
  }

  return protectedIds;
}
