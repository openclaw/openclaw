import { sql, type Expression, type Kysely, type RawBuilder, type SqlBool } from "kysely";
import { admitStoreSearch } from "../../infra/database-engine/adapters.js";
import {
  createSqliteQueryCache,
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

type TranscriptFtsWrite = { sessionId: string; entries: readonly TranscriptFtsEntry[] };
type TranscriptFtsWriter = (input: TranscriptFtsWrite) => void;
const sqliteFtsWrites = createSqliteQueryCache(() => new Map<number, TranscriptFtsWriter>());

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
    const insertContent = prepareSqliteQuerySync<TranscriptFtsWrite>(db, (parameter) => {
      if (search && count === 1) {
        return kysely.insertInto("session_transcript_fts").values({
          rowid: search.fullText!.allocatedIdentity(search.text.transcript!),
          text: parameter(({ entries }) => entries[0]!.text),
          session_id: parameter((input) => input.sessionId),
          message_id: parameter(({ entries }) => entries[0]!.messageId),
          role: parameter(({ entries }) => entries[0]!.role),
          timestamp: parameter(({ entries }) => entries[0]!.timestamp),
        });
      }
      const source =
        /* kysely-allow-raw: A bounded VALUES relation carries entry order with the content. */
        sql<SessionTranscriptFtsSourceRow>`(values ${sql.join(indexes.map((index) => sql`(${sql.lit(index)}, ${parameter(({ entries }) => entries[index]!.messageId)}, ${parameter(({ entries }) => entries[index]!.text)}, ${parameter(({ entries }) => entries[index]!.role)}, ${parameter(({ entries }) => entries[index]!.timestamp)})`))})`;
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
      const lastId = kysely.selectNoFrom(
        search!.fullText!.allocatedIdentity(search!.text.transcript!).as("last_id"),
      );
      return entries
        .insertInto("session_transcript_fts")
        .columns(["rowid", "text", "session_id", "message_id", "role", "timestamp"])
        .expression((query) =>
          query
            .selectFrom("entries")
            .select((eb) => [
              eb(eb(lastId, "-", sql.lit(count - 1)), "+", eb.ref("entries.position")).as("rowid"),
              "entries.text",
              parameter((input) => input.sessionId).as("session_id"),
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
    const insertIdentities = prepareSqliteQuerySync<TranscriptFtsWrite>(db, (parameter) => {
      if (condition) {
        return kysely
          .with(
            "input(position, message_id)",
            () =>
              /* kysely-allow-raw: bounded FTS identities are the VALUES input to the conditional insert. */
              sql<{
                position: number;
                message_id: string | null;
              }>`(values ${sql.join(indexes.map((i) => sql`(${sql.lit(i)}, ${parameter(({ entries }) => entries[i]!.messageId)})`))})`,
          )
          .insertInto("session_transcript_fts_rows")
          .columns(["session_id", "message_id"])
          .expression((q) =>
            q
              .selectFrom("input")
              .select([parameter((input) => input.sessionId).as("session_id"), "message_id"])
              .where(condition)
              .orderBy("position"),
          );
      }
      const session = parameter((input) => input.sessionId);
      return kysely.insertInto("session_transcript_fts_rows").values(
        indexes.map((index) => ({
          session_id: session,
          message_id: parameter(({ entries }) => entries[index]!.messageId),
        })),
      );
    });
    return (input: TranscriptFtsWrite) => {
      if (insertIdentities(input).numAffectedRows !== 0n) {
        insertContent(input);
      }
    };
  };
  const shared = postgres || condition ? undefined : sqliteFtsWrites(db);
  const local = new Map<number, TranscriptFtsWriter>();
  return (entries: readonly TranscriptFtsEntry[]): void => {
    withSqliteDatabaseWriteScope(db, [sqliteSessionIdWriteScope(sessionId)], () => {
      for (let offset = 0; offset < entries.length; offset += TRANSCRIPT_INSERT_BATCH_SIZE) {
        const chunk = entries.slice(offset, offset + TRANSCRIPT_INSERT_BATCH_SIZE);
        const inserts =
          shared && (chunk.length === 1 || chunk.length === TRANSCRIPT_INSERT_BATCH_SIZE)
            ? shared
            : local;
        let write = inserts.get(chunk.length);
        if (!write) {
          write = prepare(chunk.length);
          inserts.set(chunk.length, write);
        }
        write({ sessionId, entries: chunk });
      }
    });
  };
}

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

export function readSearchOpenings(
  db: EngineConnection,
  sessions: readonly { sessionKey: string; sessionId: string }[],
) {
  const kysely = getNodeSqliteKysely<
    TranscriptFtsDatabase &
      Pick<
        DB,
        "session_windows" | "session_transcript_index_state" | "session_transcript_cold_archives"
      >
  >(db);
  const openings = new Map<string, string>();
  for (let offset = 0; offset < sessions.length; offset += TRANSCRIPT_INSERT_BATCH_SIZE) {
    const batch = sessions.slice(offset, offset + TRANSCRIPT_INSERT_BATCH_SIZE);
    const query = kysely
      .selectFrom("session_windows as w")
      .innerJoin("session_transcript_index_state as s", "s.session_id", "w.session_id")
      .leftJoin("session_transcript_cold_archives as c", "c.session_id", "w.session_id")
      .where("c.session_id", "is", null)
      .where("s.needs_rebuild", "=", 0)
      .where((eb) =>
        eb(
          eb.refTuple("w.session_id", "w.session_key"),
          "in",
          batch.map(({ sessionId, sessionKey }) => eb.tuple(sessionId, sessionKey)),
        ),
      )
      .select((eb) => {
        const message = (position: number) =>
          eb
            .selectFrom("session_transcript_fts_rows as f")
            .crossJoin("session_transcript_fts as t")
            .whereRef("f.session_id", "=", "w.session_id")
            .whereRef("t.rowid", "=", "f.id")
            .orderBy("f.id")
            .limit(1)
            .offset(position)
            .select((row) =>
              row
                .case()
                .when("t.role", "in", ["user", "assistant"])
                .then(row.ref("t.text"))
                .end()
                .as("text"),
            );
        return ["w.session_id", message(0).as("first"), message(1).as("second")];
      });
    for (const row of executeSqliteQuerySync(db, query).rows) {
      openings.set(
        row.session_id,
        [row.first, row.second]
          .map((text) => text?.slice(0, 1024))
          .filter(Boolean)
          .join("\n"),
      );
    }
  }
  return sessions.map(({ sessionId }) => openings.get(sessionId) ?? "");
}
