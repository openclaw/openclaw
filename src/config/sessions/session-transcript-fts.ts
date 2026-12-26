import {
  expressionBuilder,
  sql,
  type Expression,
  type Kysely,
  type RawBuilder,
  type SqlBool,
} from "kysely";
import { admitStoreSearch } from "../../infra/database-engine/adapters.js";
import {
  createSqliteQueryCache,
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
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

const TEXT_PENDING_ID = "openclaw:text-pending";
const TEXT_COMPLETE_ID = "openclaw:text-complete";

export function lacksSessionTranscriptText(db: EngineConnection, sessionId: Expression<string>) {
  const complete = getNodeSqliteKysely<TranscriptFtsDatabase>(db)
    .selectFrom("session_transcript_fts_rows")
    .select("id")
    .where("session_id", "=", sessionId)
    .where("message_id", "=", TEXT_COMPLETE_ID);
  const eb = expressionBuilder<TranscriptFtsDatabase>();
  return eb.not(eb.exists(complete));
}

function insertOlderIdentities(
  db: EngineConnection,
  sessionId: string,
  messageIds: readonly (string | null)[],
): number {
  const kysely = getNodeSqliteKysely<TranscriptFtsDatabase>(db);
  const lowest = executeSqliteQueryTakeFirstSync(
    db,
    kysely
      .selectFrom("session_transcript_fts_rows")
      .select((eb) => eb.fn.min<number | string | null>("id").as("id")),
  )?.id;
  const firstId = Math.min(1, Number(lowest ?? 1)) - messageIds.length;
  executeSqliteQuerySync(
    db,
    kysely.insertInto("session_transcript_fts_rows").values(
      messageIds.map((message_id, index) => ({
        id: firstId + index,
        session_id: sessionId,
        message_id,
      })),
    ),
  );
  return firstId;
}

export function clearSessionTranscriptTextInTransaction(
  db: EngineConnection,
  sessionId: string,
  maxRows: number,
): number {
  const eb = expressionBuilder<TranscriptFtsDatabase, "session_transcript_fts_rows">();
  const deleted = deleteSessionTranscriptFtsRowsInTransaction(db, sessionId, {
    maxRows,
    condition: eb.or([eb("message_id", "is", null), eb("message_id", "!=", TEXT_PENDING_ID)]),
  });
  withSqliteDatabaseWriteScope(db, [sqliteSessionIdWriteScope(sessionId)], () => {
    const pending = executeSqliteQueryTakeFirstSync(
      db,
      getNodeSqliteKysely<TranscriptFtsDatabase>(db)
        .selectFrom("session_transcript_fts_rows")
        .select("id")
        .where("session_id", "=", sessionId)
        .where("message_id", "=", TEXT_PENDING_ID),
    );
    if (!pending) {
      insertOlderIdentities(db, sessionId, [TEXT_PENDING_ID]);
    }
  });
  return deleted;
}

export function insertOlderSessionTranscriptTextInTransaction(
  db: EngineConnection,
  sessionId: string,
  entries: readonly TranscriptFtsEntry[],
): void {
  const kysely = getNodeSqliteKysely<TranscriptFtsDatabase>(db);
  withSqliteDatabaseWriteScope(db, [sqliteSessionIdWriteScope(sessionId)], () => {
    for (let offset = 0; offset < entries.length; offset += TRANSCRIPT_INSERT_BATCH_SIZE) {
      const batch = entries.slice(offset, offset + TRANSCRIPT_INSERT_BATCH_SIZE);
      const firstId = insertOlderIdentities(
        db,
        sessionId,
        batch.map((entry) => entry.messageId),
      );
      executeSqliteQuerySync(
        db,
        kysely.insertInto("session_transcript_fts").values(
          batch.map((entry, index) => ({
            rowid: firstId + index,
            text: entry.text,
            session_id: sessionId,
            message_id: entry.messageId,
            role: entry.role,
            timestamp: entry.timestamp,
          })),
        ),
      );
    }
  });
}

export function completeSessionTranscriptTextInTransaction(
  db: EngineConnection,
  sessionId: string,
): void {
  deleteSessionTranscriptFtsRowsInTransaction(db, sessionId, { messageIds: [TEXT_PENDING_ID] });
  withSqliteDatabaseWriteScope(db, [sqliteSessionIdWriteScope(sessionId)], () => {
    const complete = executeSqliteQueryTakeFirstSync(
      db,
      getNodeSqliteKysely<TranscriptFtsDatabase>(db)
        .selectFrom("session_transcript_fts_rows")
        .select("id")
        .where("session_id", "=", sessionId)
        .where("message_id", "=", TEXT_COMPLETE_ID),
    );
    if (!complete) {
      insertOlderIdentities(db, sessionId, [TEXT_COMPLETE_ID]);
    }
  });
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
