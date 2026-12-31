import type { RawBuilder } from "kysely";
import {
  createSqliteQueryCache,
  encodeSqliteStringSet,
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  prepareSqliteQuerySync,
  sqliteStringSetEntries,
} from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import { matchesDeletedSessionStateKey } from "./session-deleted-state-key.js";
import type { TranscriptIndexScanPage } from "./session-transcript-index-maintenance.js";
import { selectSessionTranscriptIndexStatus } from "./session-transcript-index.js";
import { getTranscriptKysely } from "./transcript-v2-reads.js";

export const TRANSCRIPT_INDEX_PAGE_SESSIONS = 128;
const SCAN_PAGES_PER_READ = 8;

export const projectionTables = [
  "session_transcript_active_events",
  "session_transcript_fts_rows",
  "session_transcript_index_state",
] as const;
const storedTables = ["session_windows", ...projectionTables] as const;

export type StatusDatabase = Pick<DB, "session_windows" | "transcript_events"> & {
  [Table in (typeof projectionTables)[number]]: DB[Table] & { rowid: number };
} & {
  openclaw_transcript_index_status: {
    id: number;
    sibling_write_revision: number;
    schema_version: number;
    complete: number;
    after_session: string | null;
    completed_traversals: number;
  };
  openclaw_transcript_index_pending: { session_id: string; state: number };
};

function createPageSeeks(db: EngineConnection, tables: readonly (keyof StatusDatabase)[]) {
  const kysely = getNodeSqliteKysely<StatusDatabase>(db);
  const selectBatch = (limit: number | RawBuilder<number>, after?: RawBuilder<string>) => {
    const [first, ...remaining] = tables.map((table) => {
      const source =
        table === "openclaw_transcript_index_pending" ? kysely.withSchema("temp") : kysely;
      // A range scan already yields distinct IDs on these three primary keys.
      // Event and FTS rows still need to skip over repeated IDs.
      if (
        table === "session_windows" ||
        table === "session_transcript_index_state" ||
        table === "openclaw_transcript_index_pending"
      ) {
        let page = source.selectFrom(table).select("session_id");
        if (after) {
          page = page.where("session_id", ">", after);
        }
        return kysely
          .selectFrom(page.orderBy("session_id").limit(limit).as("candidate"))
          .select("session_id");
      }
      const keys = source.withRecursive("session_keys", (query) => {
        let firstKey = query
          .selectFrom(table)
          .select((eb) => [
            eb.fn.min<string | null>("session_id").as("session_id"),
            eb.val(1).as("depth"),
          ]);
        if (after) {
          firstKey = firstKey.where("session_id", ">", after);
        }
        return firstKey.unionAll(
          query
            .selectFrom("session_keys")
            .select((eb) => [
              eb
                .selectFrom(table)
                .select((inner) => inner.fn.min<string | null>("session_id").as("session_id"))
                .whereRef(`${table}.session_id`, ">", "session_keys.session_id")
                .as("session_id"),
              eb("depth", "+", 1).as("depth"),
            ])
            .where("session_id", "is not", null)
            .where("depth", "<", limit),
        );
      });
      return kysely
        .selectFrom(keys.selectFrom("session_keys").select("session_id").as("candidate"))
        .select("session_id")
        .where("session_id", "is not", null);
    });
    return kysely
      .selectFrom(remaining.reduce((query, next) => query.union(next), first!).as("candidates"))
      .select("session_id")
      .orderBy("session_id")
      .limit(limit);
  };
  return {
    first: prepareSqliteQuerySync<void, { session_id: string }>(db, () =>
      selectBatch(TRANSCRIPT_INDEX_PAGE_SESSIONS),
    ),
    after: prepareSqliteQuerySync<{ after: string; limit: number }, { session_id: string }>(
      db,
      (parameter) =>
        selectBatch(
          parameter((input) => input.limit),
          parameter((input) => input.after),
        ),
    ),
  };
}

/** Pages for the writer connection, which also revisits sessions it already queued. */
export const trackedPageSeeks = createSqliteQueryCache((db) =>
  createPageSeeks(db, [...storedTables, "openclaw_transcript_index_pending"]),
);
const storedPageSeeks = createSqliteQueryCache((db) => createPageSeeks(db, storedTables));

export function classifyTranscriptIndexSessions(
  db: EngineConnection,
  sessionIds: readonly string[],
) {
  if (sessionIds.length === 0) {
    return [];
  }
  const kysely = getTranscriptKysely<StatusDatabase>(db);
  return executeSqliteQuerySync(
    db,
    kysely
      .selectFrom(sqliteStringSetEntries(encodeSqliteStringSet(sessionIds)).as("candidate"))
      .select("candidate.value as session_id")
      .select((eb) =>
        kysely
          .selectFrom(
            selectSessionTranscriptIndexStatus(db, eb.ref("candidate.value").$notNull(), {
              checkPositions: true,
            }).as("status"),
          )
          .select("needs_reconcile")
          .as("needs_reconcile"),
      )
      .where((eb) =>
        eb.not(
          eb.exists(
            kysely
              .selectFrom("session_windows")
              .select("session_id")
              .where("session_id", "=", eb.ref("candidate.value").$notNull())
              .where((window) => matchesDeletedSessionStateKey(window.ref("session_key"))),
          ),
        ),
      )
      .orderBy("candidate.value"),
  ).rows;
}

function listSessionsWithProjectionRows(db: EngineConnection, sessionIds: readonly string[]) {
  if (sessionIds.length === 0) {
    return [];
  }
  const kysely = getNodeSqliteKysely<StatusDatabase>(db);
  return executeSqliteQuerySync(
    db,
    kysely
      .selectFrom(sqliteStringSetEntries(encodeSqliteStringSet(sessionIds)).as("candidate"))
      .select("candidate.value as session_id")
      .where((eb) =>
        eb.or(
          projectionTables.map((table) =>
            eb.exists(
              kysely
                .selectFrom(table)
                .select("session_id")
                .whereRef("session_id", "=", eb.ref("candidate.value")),
            ),
          ),
        ),
      ),
  ).rows.map((row) => row.session_id!);
}

/** Finds sessions that need index work without entering the agent writer queue. */
export function scanTranscriptIndexPages(
  db: EngineConnection,
  after: string,
): TranscriptIndexScanPage {
  const seeks = storedPageSeeks(db);
  const sessionIds: string[] = [];
  let through = after;
  for (let page = 0; page < SCAN_PAGES_PER_READ; page++) {
    const ids = seeks
      .after({ after: through, limit: TRANSCRIPT_INDEX_PAGE_SESSIONS })
      .rows.map((row) => row.session_id);
    const classified = classifyTranscriptIndexSessions(db, ids);
    const withoutEvents = classified
      .filter((row) => row.needs_reconcile === null)
      .map((row) => row.session_id!);
    sessionIds.push(
      ...classified.filter((row) => row.needs_reconcile).map((row) => row.session_id!),
      ...listSessionsWithProjectionRows(db, withoutEvents),
    );
    through = ids.at(-1) ?? through;
    if (ids.length < TRANSCRIPT_INDEX_PAGE_SESSIONS) {
      return { sessionIds, through, end: true };
    }
    if (sessionIds.length >= TRANSCRIPT_INDEX_PAGE_SESSIONS) {
      break;
    }
  }
  return { sessionIds, through, end: false };
}
