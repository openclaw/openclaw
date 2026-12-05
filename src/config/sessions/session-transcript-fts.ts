import { sql, type Expression, type Kysely, type RawBuilder, type SqlBool } from "kysely";
import { admitStoreSearch } from "../../infra/database-engine/adapters.js";
import {
  executeSqliteQuerySync,
  getCompileOnlyPostgresKysely,
  getNodeSqliteKysely,
  prepareSqliteQuerySync,
  sqliteStringSet,
} from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../../infra/sql-connection.js";
import {
  sqliteSessionIdWriteScope,
  withSqliteDatabaseWriteScope,
} from "../../infra/sqlite-database-admission.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import { agentTranscriptSearchSchema } from "../../state/openclaw-agent-search-schema.js";
import { hasTranscriptCjkIndex } from "../../state/openclaw-agent-transcript-fts-schema.js";
import { indexTranscriptCjkRows } from "./session-transcript-cjk-index.js";
import { isTranscriptSearchSubstringTerm } from "./session-transcript-search-policy.js";
import { TRANSCRIPT_INSERT_BATCH_SIZE } from "./transcript-payload.js";

type TranscriptFtsDatabase = Pick<DB, "session_transcript_fts_rows"> & {
  session_transcript_fts: Omit<DB["session_transcript_fts"], "timestamp"> & {
    rowid: number;
    timestamp: number | string | null;
  };
};

type TranscriptFtsEntry = {
  messageId: string | null;
  text: string | null;
  role: string | null;
  timestamp: number | string | null;
};

export type SessionTranscriptFtsSourceRow = {
  position: number;
  message_id: string | null;
  text: string | null;
  role: string | null;
  timestamp: number | string | null;
};

/** Shared PG allocation: content consumes returned identities, never sibling-table reads. */
export function withPostgresSessionTranscriptFtsRows(
  db: EngineConnection,
  sessionId: string,
  source: RawBuilder<SessionTranscriptFtsSourceRow>,
) {
  return buildPostgresSessionTranscriptFtsRows(
    getNodeSqliteKysely<TranscriptFtsDatabase>(db),
    sessionId,
    source,
  );
}

/**
 * One statement writes a bounded batch for callers that run on an asynchronous PostgreSQL
 * connection (the offline port). Identities and content share the transcript owner's allocation.
 */
export function compilePostgresSessionTranscriptFtsBatch(
  sessionId: string,
  entries: readonly TranscriptFtsEntry[],
) {
  return buildPostgresSessionTranscriptFtsRows(
    getCompileOnlyPostgresKysely<TranscriptFtsDatabase>(),
    sessionId,
    /* kysely-allow-raw: A bounded VALUES relation carries entry order with the content. */
    sql<SessionTranscriptFtsSourceRow>`(values ${sql.join(
      entries.map(
        (entry, index) =>
          sql`(${sql.lit(index)}, ${entry.messageId}, ${entry.text}, ${entry.role}, ${entry.timestamp})`,
      ),
    )})`,
  )
    .selectNoFrom(sql.lit(1).as("written"))
    .compile();
}

function buildPostgresSessionTranscriptFtsRows(
  kysely: Kysely<TranscriptFtsDatabase>,
  sessionId: string,
  source: RawBuilder<SessionTranscriptFtsSourceRow>,
) {
  return kysely
    .with("entries(position, message_id, text, role, timestamp)", () => source)
    .with(
      (cte) => cte("ids").materialized(),
      (query) =>
        query
          .selectFrom("entries")
          // Allocate exactly once per entry, independent of evaluation order.
          .select((eb) =>
            eb
              .fn<number>("nextval", [
                eb.fn<string>("pg_get_serial_sequence", [
                  sql.lit("session_transcript_fts_rows"),
                  sql.lit("id"),
                ]),
              ])
              .as("id"),
          ),
    )
    .with(
      (cte) => cte("allocated").materialized(),
      (query) =>
        query
          .selectFrom(
            query
              .selectFrom("entries")
              .selectAll()
              .select((eb) =>
                eb.fn
                  .agg<number>("row_number", [])
                  .over((window) => window.orderBy("position"))
                  .as("rn"),
              )
              .as("ordered_entries"),
          )
          .innerJoin(
            query
              .selectFrom("ids")
              .select("id")
              .select((eb) =>
                eb.fn
                  .agg<number>("row_number", [])
                  .over((window) => window.orderBy("id"))
                  .as("rn"),
              )
              .as("ordered_ids"),
            "ordered_ids.rn",
            "ordered_entries.rn",
          )
          // Recent-search ties and cold export use IDs as chronology.
          .selectAll("ordered_entries")
          .select("ordered_ids.id"),
    )
    .with("inserted", (query) =>
      query
        .insertInto("session_transcript_fts_rows")
        .columns(["id", "session_id", "message_id"])
        .expression((insertSource) =>
          insertSource
            .selectFrom("allocated")
            .select((eb) => ["id", eb.val(sessionId).as("session_id"), "message_id"])
            .orderBy("position"),
        )
        .returning("id"),
    )
    .with("inserted_content", (query) =>
      query
        .insertInto("session_transcript_fts")
        .columns(["rowid", "text", "session_id", "message_id", "role", "timestamp"])
        .expression((contentSource) =>
          contentSource
            .selectFrom("inserted")
            .innerJoin("allocated", "allocated.id", "inserted.id")
            .select((eb) => [
              "allocated.id",
              "allocated.text",
              eb.val(sessionId).as("session_id"),
              "allocated.message_id",
              "allocated.role",
              eb.cast<number>("allocated.timestamp", "double precision").as("timestamp"),
            ])
            .orderBy("allocated.position"),
        )
        .returning("rowid"),
    );
}

/** Insert both projection records in the caller's synchronous write transaction. */
export function createSessionTranscriptFtsInserter(
  db: EngineConnection,
  sessionId: string,
  condition?: Expression<SqlBool>,
) {
  const kysely = getNodeSqliteKysely<TranscriptFtsDatabase>(db);
  const postgres = isPostgresSqlConnection(db);
  const search = postgres ? undefined : admitStoreSearch(db, agentTranscriptSearchSchema);
  if (search && !search.fullText) {
    throw new Error(search.diagnostics.join("; "));
  }
  const prepare = (count: number) => {
    const indexes = Array.from({ length: count }, (_, index) => index);
    const insertContent = prepareSqliteQuerySync<readonly TranscriptFtsEntry[]>(db, (parameter) => {
      const source =
        /* kysely-allow-raw: A bounded VALUES relation carries entry order with the content. */
        sql<SessionTranscriptFtsSourceRow>`(values ${sql.join(indexes.map((index) => sql`(${sql.lit(index)}, ${parameter((rows) => rows[index]!.messageId)}, ${parameter((rows) => rows[index]!.text)}, ${parameter((rows) => rows[index]!.role)}, ${parameter((rows) => rows[index]!.timestamp)})`))})`;
      if (postgres) {
        const admitted = condition
          ? /* kysely-allow-raw: filter the bound VALUES input before allocating either identity or content. */ sql<SessionTranscriptFtsSourceRow>`(select * from ${source} as input where ${condition})`
          : source;
        return withPostgresSessionTranscriptFtsRows(db, sessionId, admitted).selectNoFrom(
          sql.lit(1).as("written"),
        );
      }
      const entries = kysely.with(
        "entries(position, message_id, text, role, timestamp)",
        () => source,
      );
      return entries
        .with(
          (cte) => cte("allocated").materialized(),
          (query) =>
            query.selectNoFrom(
              search!.fullText!.allocatedIdentity(search!.text.transcript!).as("last_id"),
            ),
        )
        .insertInto("session_transcript_fts")
        .columns(["rowid", "text", "session_id", "message_id", "role", "timestamp"])
        .expression((query) =>
          query
            .selectFrom("entries")
            .crossJoin("allocated")
            .select((eb) => [
              // Below INT64_MAX, SQLite allocates consecutive IDs. Capture before FTS5
              // changes last_insert_rowid; all 64-bit arithmetic stays in SQLite.
              eb(
                eb("allocated.last_id", "-", sql.lit(count - 1)),
                "+",
                eb.ref("entries.position"),
              ).as("rowid"),
              "entries.text",
              eb.val(sessionId).as("session_id"),
              "entries.message_id",
              "entries.role",
              "entries.timestamp",
            ])
            .orderBy("entries.position"),
        );
    });
    if (postgres) {
      return insertContent;
    }
    // Offline ports can still rebuild the word index against a historical row map.
    const indexCjk = hasTranscriptCjkIndex(db);
    type Identity = { messageId: string | null; cjkKnownEmpty: 1 | null };
    const insertIdentities = prepareSqliteQuerySync<readonly Identity[]>(db, (parameter) => {
      const identities = indexes.map((i) => ({
        session_id: sessionId,
        message_id: parameter((rows) => rows[i]!.messageId),
        cjk_known_empty: indexCjk ? parameter((rows) => rows[i]!.cjkKnownEmpty) : undefined,
      }));
      if (!condition) {
        return kysely.insertInto("session_transcript_fts_rows").values(identities);
      }
      return kysely
        .with(
          "input(position, message_id, cjk_known_empty)",
          () =>
            /* kysely-allow-raw: bounded FTS identities are the VALUES input to the conditional insert. */
            sql<{
              position: number;
              message_id: string | null;
              cjk_known_empty: number | null;
            }>`(values ${sql.join(identities.map((row, i) => sql`(${sql.lit(i)}, ${row.message_id}, ${row.cjk_known_empty ?? sql.lit(null)})`))})`,
        )
        .insertInto("session_transcript_fts_rows")
        .columns(
          indexCjk ? ["session_id", "message_id", "cjk_known_empty"] : ["session_id", "message_id"],
        )
        .expression((q) =>
          q
            .selectFrom("input")
            .select((eb) => [eb.val(sessionId).as("session_id"), "message_id"])
            .$if(indexCjk, (input) => input.select("cjk_known_empty"))
            .where(condition)
            .orderBy("position"),
        );
    });
    return (entries: readonly TranscriptFtsEntry[]) => {
      const cjkOffsets: number[] = [];
      const identities: Identity[] = entries.map(({ messageId, text }, i) => {
        if (indexCjk && isTranscriptSearchSubstringTerm(text ?? "")) {
          cjkOffsets.push(i);
          return { messageId, cjkKnownEmpty: null };
        }
        return { messageId, cjkKnownEmpty: 1 };
      });
      const { insertId } = insertIdentities(identities);
      if (insertId !== undefined) {
        insertContent(entries);
        if (cjkOffsets.length) {
          const first = insertId - BigInt(entries.length - 1);
          indexTranscriptCjkRows(
            db,
            cjkOffsets.map((i) => ({ id: first + BigInt(i), text: entries[i]!.text })),
          );
        }
      }
    };
  };
  const inserts = new Map<number, ReturnType<typeof prepare>>();
  return (entries: readonly TranscriptFtsEntry[]): void => {
    withSqliteDatabaseWriteScope(db, [sqliteSessionIdWriteScope(sessionId)], () => {
      for (let offset = 0; offset < entries.length; offset += TRANSCRIPT_INSERT_BATCH_SIZE) {
        const chunk = entries.slice(offset, offset + TRANSCRIPT_INSERT_BATCH_SIZE);
        const write = inserts.get(chunk.length) ?? prepare(chunk.length);
        inserts.set(chunk.length, write);
        write(chunk);
      }
    });
  };
}

/** Indexed identities select the work; their delete trigger removes the matching FTS rows. */
export function deleteSessionTranscriptFtsRowsInTransaction(
  db: EngineConnection,
  sessionIds: string | readonly string[],
  options: {
    messageIds?: readonly string[];
    maxRows?: number;
    condition?: Expression<SqlBool>;
  } = {},
): number {
  const kysely = getNodeSqliteKysely<TranscriptFtsDatabase>(db);
  let selected = kysely.selectFrom("session_transcript_fts_rows").select("id");
  selected =
    typeof sessionIds === "string"
      ? selected.where("session_id", "=", sessionIds)
      : selected.where("session_id", "in", sqliteStringSet(sessionIds));
  if (options.messageIds) {
    selected = selected.where(
      "message_id",
      "in",
      options.messageIds.length <= 400 ? options.messageIds : sqliteStringSet(options.messageIds),
    );
  }
  if (options.maxRows !== undefined) {
    selected = selected.limit(options.maxRows);
  }
  if (options.condition) {
    selected = selected.where(options.condition);
  }
  return Number(
    withSqliteDatabaseWriteScope(
      db,
      (typeof sessionIds === "string" ? [sessionIds] : sessionIds).map(sqliteSessionIdWriteScope),
      () =>
        executeSqliteQuerySync(
          db,
          kysely.deleteFrom("session_transcript_fts_rows").where("id", "in", selected),
        ).numAffectedRows,
    ) ?? 0n,
  );
}

/** Stream only one session's FTS content without scanning other sessions' payloads. */
export function selectSessionTranscriptFtsRows(db: EngineConnection, sessionId: string) {
  const kysely = getNodeSqliteKysely<TranscriptFtsDatabase>(db);
  return kysely
    .selectFrom("session_transcript_fts")
    .select(["text", "message_id", "role", "timestamp"])
    .where(
      "rowid",
      "in",
      kysely
        .selectFrom("session_transcript_fts_rows")
        .select("id")
        .where("session_id", "=", sessionId),
    )
    .orderBy("rowid");
}
