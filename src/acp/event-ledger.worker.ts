import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { jsonNativeFieldsValid, jsonType } from "../infra/database-engine/json-values.js";
import { engineUnboundedRowLimit } from "../infra/database-engine/row-limit.js";
import { engineGreatest } from "../infra/database-engine/scalar.js";
import {
  createSqliteQueryCache,
  executeSqliteQuerySync,
  prepareSqliteQuerySync,
  getNodeSqliteKysely,
} from "../infra/kysely-sync.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { coerceRequiredSqliteNumber as sqliteNumber } from "../infra/sqlite-number.js";
import type { DB as OpenClawStateKyselyDatabase } from "../state/openclaw-state-db.generated.js";
import type {
  WorkerOperationHandlers,
  WorkerWriteOperationContext,
} from "../state/worker-operation-registry.js";
import { estimateAcpEventRowBytes, estimateAcpSessionRowBytes } from "./event-ledger-bytes.js";
import {
  normalizeAcpLedgerEvent,
  type AcpEventLedgerEntry,
  type AcpEventLedgerReplay,
  type AcpReplayBoundary,
  type AcpReplayLookup,
} from "./event-ledger.types.js";
import type { AcpReplayAppendInput, AcpReplayStartInput } from "./event-ledger.worker-contract.js";

const MAX_SESSIONS = 200;
const MAX_EVENTS_PER_SESSION = 5_000;
const MAX_SERIALIZED_BYTES = 16 * 1024 * 1024;

function normalizeSqliteInteger(value: number | bigint | null): number {
  return value === null ? 0 : sqliteNumber(value);
}

type AcpLedgerDatabase = Pick<
  OpenClawStateKyselyDatabase,
  "acp_replay_sessions" | "acp_replay_events"
>;
type AcpReplayEventRow = Pick<
  AcpLedgerDatabase["acp_replay_events"],
  "session_id" | "seq" | "at" | "session_key" | "run_id" | "update_json"
>;

type AcpReplaySessionRow = Pick<
  AcpLedgerDatabase["acp_replay_sessions"],
  "session_id" | "session_key" | "cwd" | "complete" | "next_seq"
>;

function createSqliteLedgerQueries(db: EngineConnection) {
  const query = getNodeSqliteKysely<AcpLedgerDatabase>(db);
  return {
    readSession: prepareSqliteQuerySync<string, AcpReplaySessionRow>(db, (parameter) =>
      sqliteSessionMetadataQuery(db).where(
        "session_id",
        "=",
        parameter((sessionId) => sessionId),
      ),
    ),
    deleteEvents: prepareSqliteQuerySync<string>(db, (parameter) =>
      query.deleteFrom("acp_replay_events").where(
        "session_id",
        "=",
        parameter((sessionId) => sessionId),
      ),
    ),
    upsertSession: prepareSqliteQuerySync<{
      sessionId: string;
      sessionKey: string;
      cwd: string;
      complete: number;
      now: number;
      updatedAt: number;
      nextSeq: number;
      rowBytes: number;
    }>(db, (parameter) =>
      query
        .insertInto("acp_replay_sessions")
        .values({
          session_id: parameter((params) => params.sessionId),
          session_key: parameter((params) => params.sessionKey),
          cwd: parameter((params) => params.cwd),
          complete: parameter((params) => params.complete),
          created_at: parameter((params) => params.now),
          updated_at: parameter((params) => params.updatedAt),
          next_seq: parameter((params) => params.nextSeq),
          estimated_bytes: parameter((params) => params.rowBytes),
        })
        .onConflict((conflict) =>
          conflict.column("session_id").doUpdateSet((eb) => ({
            session_key: eb.ref("excluded.session_key"),
            cwd: eb.ref("excluded.cwd"),
            complete: eb.ref("excluded.complete"),
            updated_at: eb.ref("excluded.updated_at"),
            next_seq: eb.ref("excluded.next_seq"),
            estimated_bytes: eb.ref("excluded.estimated_bytes"),
          })),
        ),
    ),
    updateSessionMetadata: prepareSqliteQuerySync<{
      sessionId: string;
      sessionKey: string;
      cwd: string;
      complete: number;
      now: number;
      metadataDelta: number;
      sequenceDelta: number;
    }>(db, (parameter) =>
      query
        .updateTable("acp_replay_sessions")
        .set((eb) => ({
          estimated_bytes: eb(
            "estimated_bytes",
            "+",
            parameter((params) => params.metadataDelta),
          ),
          session_key: parameter((params) => params.sessionKey),
          cwd: parameter((params) => params.cwd),
          complete: parameter((params) => params.complete),
          updated_at: parameter((params) => params.now),
          next_seq: eb(
            "next_seq",
            "+",
            parameter((params) => params.sequenceDelta),
          ),
        }))
        .where(
          "session_id",
          "=",
          parameter((params) => params.sessionId),
        ),
    ),
    insertEvent: prepareSqliteQuerySync<{
      sessionId: string;
      seq: number;
      at: number;
      sessionKey: string;
      runId: string | null;
      updateJson: string;
      eventBytes: number;
    }>(db, (parameter) =>
      query.insertInto("acp_replay_events").values({
        session_id: parameter((params) => params.sessionId),
        seq: parameter((params) => params.seq),
        at: parameter((params) => params.at),
        session_key: parameter((params) => params.sessionKey),
        run_id: parameter((params) => params.runId),
        update_json: parameter((params) => params.updateJson),
        estimated_bytes: parameter((params) => params.eventBytes),
      }),
    ),
    readEventCapCandidates: prepareSqliteQuerySync<
      number,
      { session_id: string; event_count: number }
    >(db, (parameter) =>
      query
        .selectFrom("acp_replay_sessions as s")
        .select("s.session_id")
        .select((eb) =>
          eb
            .selectFrom("acp_replay_events as e")
            .select((count) => count.fn.count<number>("e.seq").as("event_count"))
            .whereRef("e.session_id", "=", "s.session_id")
            .as("event_count"),
        )
        .where((eb) => {
          const events = eb
            .selectFrom("acp_replay_events as e")
            .whereRef("e.session_id", "=", "s.session_id");
          return eb(
            eb(
              events.select((endpoint) => endpoint.fn.max<number>("e.seq").as("seq")),
              "-",
              events.select((endpoint) => endpoint.fn.min<number>("e.seq").as("seq")),
            ),
            ">=",
            parameter((limit) => limit),
          );
        }),
    ),
    readExcessSessions: prepareSqliteQuerySync<number, { session_id: string }>(db, (parameter) =>
      query
        .selectFrom("acp_replay_sessions")
        .select("session_id")
        .orderBy("updated_at", "desc")
        .orderBy("session_id", "asc")
        .limit(engineUnboundedRowLimit(db))
        .offset(parameter((limit) => limit)),
    ),
    readTotalBytes: prepareSqliteQuerySync<void, { total: number }>(db, () =>
      query
        .selectFrom("acp_replay_sessions")
        .select((eb) =>
          eb.fn.coalesce(eb.fn.sum<number>("estimated_bytes"), eb.val(0)).as("total"),
        ),
    ),
    readOldestSessions: prepareSqliteQuerySync<
      void,
      { session_id: string; estimated_bytes: number }
    >(db, () =>
      query
        .selectFrom("acp_replay_sessions")
        .select(["session_id", "estimated_bytes"])
        .orderBy("updated_at", "asc")
        .orderBy("session_id", "asc"),
    ),
    deleteOldestEvents: prepareSqliteQuerySync<
      { sessionId: string; limit: number },
      { estimated_bytes: number }
    >(db, (parameter) => {
      const sessionId = parameter((params) => params.sessionId);
      return query
        .deleteFrom("acp_replay_events")
        .where("session_id", "=", sessionId)
        .where(
          "seq",
          "in",
          query
            .selectFrom("acp_replay_events")
            .select("seq")
            .where("session_id", "=", sessionId)
            .orderBy("seq", "asc")
            .limit(parameter((params) => params.limit)),
        )
        .returning("estimated_bytes");
    }),
    subtractSessionBytes: prepareSqliteQuerySync<{ sessionId: string; freed: number }>(
      db,
      (parameter) =>
        query
          .updateTable("acp_replay_sessions")
          .set((eb) => ({
            estimated_bytes: engineGreatest(db, [
              eb.val(0),
              eb(
                "estimated_bytes",
                "-",
                parameter((params) => params.freed),
              ),
            ]),
            complete: 0,
          }))
          .where(
            "session_id",
            "=",
            parameter((params) => params.sessionId),
          ),
    ),
    deleteSession: prepareSqliteQuerySync<string>(db, (parameter) =>
      query.deleteFrom("acp_replay_sessions").where(
        "session_id",
        "=",
        parameter((sessionId) => sessionId),
      ),
    ),
  };
}

// Native statements and their invalidation remain owned by the shared executor cache.
const getSqliteLedgerQueries = createSqliteQueryCache(createSqliteLedgerQueries);

function readLedgerRecord(row: {
  [Key in keyof AcpReplayEventRow]: AcpReplayEventRow[Key] | null;
}): AcpEventLedgerEntry | AcpReplayBoundary | undefined {
  let update: unknown;
  try {
    update = JSON.parse(row.update_json ?? "") as unknown;
  } catch {
    return undefined;
  }
  if (
    isRecord(update) &&
    (typeof update.gatewayHistoryThrough === "string" || update.gatewayHistoryThrough === null)
  ) {
    return {
      gatewayHistoryThrough: update.gatewayHistoryThrough,
      ...(typeof update.gatewaySessionId === "string"
        ? { gatewaySessionId: update.gatewaySessionId }
        : {}),
      ...(typeof update.gatewayLifecycleRevision === "string"
        ? { gatewayLifecycleRevision: update.gatewayLifecycleRevision }
        : {}),
    };
  }
  return normalizeAcpLedgerEvent({
    seq: normalizeSqliteInteger(row.seq),
    at: normalizeSqliteInteger(row.at),
    sessionId: row.session_id,
    sessionKey: row.session_key,
    ...(row.run_id ? { runId: row.run_id } : {}),
    update,
  });
}

function sqliteSessionMetadataQuery(db: EngineConnection) {
  return getNodeSqliteKysely<AcpLedgerDatabase>(db)
    .selectFrom("acp_replay_sessions")
    .select(["session_id", "session_key", "cwd", "complete", "next_seq"]);
}

function readSqliteSessionById(db: EngineConnection, sessionId: string) {
  return getSqliteLedgerQueries(db).readSession(sessionId).rows[0];
}

function upsertSqliteSession(
  db: EngineConnection,
  now: number,
  params: {
    sessionId: string;
    sessionKey: string;
    cwd: string;
    complete: boolean;
    reset?: boolean;
    ifMissing?: boolean;
  },
  append?: { eventBytes: number; at: number },
): number {
  const existing = params.reset ? undefined : readSqliteSessionById(db, params.sessionId);
  if (existing) {
    if (params.ifMissing) {
      return 0;
    }
    const cwd = params.cwd || existing.cwd;
    const complete = normalizeSqliteInteger(existing.complete) === 1 || params.complete ? 1 : 0;
    const metadataDelta =
      estimateAcpSessionRowBytes({ ...params, cwd }) -
      estimateAcpSessionRowBytes({
        sessionId: params.sessionId,
        sessionKey: existing.session_key,
        cwd: existing.cwd,
      });
    getSqliteLedgerQueries(db).updateSessionMetadata({
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
      cwd,
      complete,
      now: append?.at ?? now,
      metadataDelta: metadataDelta + (append?.eventBytes ?? 0),
      sequenceDelta: append ? 1 : 0,
    });
    return normalizeSqliteInteger(existing.next_seq);
  }

  if (params.reset) {
    getSqliteLedgerQueries(db).deleteEvents(params.sessionId);
  }
  // Missing sessions have no events; reset deletes them in this same transaction.
  const rowBytes = estimateAcpSessionRowBytes(params);
  getSqliteLedgerQueries(db).upsertSession({
    sessionId: params.sessionId,
    sessionKey: params.sessionKey,
    cwd: params.cwd,
    complete: params.complete ? 1 : 0,
    now,
    updatedAt: append?.at ?? now,
    nextSeq: append ? 2 : 1,
    rowBytes: rowBytes + (append?.eventBytes ?? 0),
  });
  return 1;
}

// Session rows carry a running footprint aggregate (row overhead plus their
// event rows), maintained at insert/trim time. The budget check therefore
// sums over at most maxSessions rows instead of scanning every event per
// append, which was O(events) per message and quadratic while trimming.
function estimateSqliteLedgerBytes(db: EngineConnection): number {
  const row = getSqliteLedgerQueries(db).readTotalBytes().rows[0];
  return normalizeSqliteInteger(row?.total ?? 0);
}

const LEDGER_TRIM_EVENT_BATCH = 64;

// Keep the session's byte aggregate in sync with the deletion in the same transaction.
function deleteOldestSqliteEvents(
  db: EngineConnection,
  sessionId: string,
  limit: number,
): { deleted: number; freed: number } {
  const queries = getSqliteLedgerQueries(db);
  const rows = queries.deleteOldestEvents({ sessionId, limit }).rows;
  if (rows.length === 0) {
    return { deleted: 0, freed: 0 };
  }
  const freed = rows.reduce((sum, row) => sum + normalizeSqliteInteger(row.estimated_bytes), 0);
  queries.subtractSessionBytes({ sessionId, freed });
  return { deleted: rows.length, freed };
}

function trimSqliteLedger(db: EngineConnection): void {
  // Indexed sequence endpoints bound the count even when retained sequences have
  // gaps. Only histories that could exceed the cap need an exact count.
  const queries = getSqliteLedgerQueries(db);
  const eventCapCandidates = queries.readEventCapCandidates(MAX_EVENTS_PER_SESSION).rows;
  for (const row of eventCapCandidates) {
    const overage = normalizeSqliteInteger(row.event_count) - MAX_EVENTS_PER_SESSION;
    if (overage > 0) {
      deleteOldestSqliteEvents(db, row.session_id, overage);
    }
  }

  const oldSessions = queries.readExcessSessions(MAX_SESSIONS).rows;
  for (const session of oldSessions) {
    queries.deleteSession(session.session_id);
  }

  // Byte budget: evict from the least-recently-updated session in bounded
  // batches, dropping the session row itself once its events are exhausted.
  // The writer owns the aggregates and eviction order for this transaction.
  let serializedBytes = estimateSqliteLedgerBytes(db);
  if (serializedBytes <= MAX_SERIALIZED_BYTES) {
    return;
  }
  for (const session of queries.readOldestSessions().rows) {
    if (serializedBytes <= MAX_SERIALIZED_BYTES) {
      break;
    }
    let sessionBytes = normalizeSqliteInteger(session.estimated_bytes);
    while (serializedBytes > MAX_SERIALIZED_BYTES) {
      const { deleted, freed } = deleteOldestSqliteEvents(
        db,
        session.session_id,
        LEDGER_TRIM_EVENT_BATCH,
      );
      if (deleted === 0) {
        queries.deleteSession(session.session_id);
        serializedBytes -= sessionBytes;
        break;
      }
      // Match the stored clamp; older aggregates can understate deleted bytes.
      const remaining = Math.max(0, sessionBytes - freed);
      serializedBytes -= sessionBytes - remaining;
      sessionBytes = remaining;
    }
  }
}

function appendSqliteUpdate(
  db: EngineConnection,
  params: {
    update: AcpReplayAppendInput["events"][number]["update"] | AcpReplayBoundary;
    at: number;
    createdAt: number;
    sessionId: string;
    sessionKey: string;
    runId?: string;
  },
): void {
  const updateJson = JSON.stringify(params.update);
  const eventBytes = estimateAcpEventRowBytes({
    sessionId: params.sessionId,
    sessionKey: params.sessionKey,
    ...(params.runId !== undefined ? { runId: params.runId } : {}),
    updateJson,
  });
  const nextSeq = upsertSqliteSession(
    db,
    params.createdAt,
    {
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
      cwd: "",
      complete: false,
    },
    { eventBytes, at: params.at },
  );
  getSqliteLedgerQueries(db).insertEvent({
    sessionId: params.sessionId,
    seq: nextSeq,
    at: params.at,
    sessionKey: params.sessionKey,
    runId: params.runId ?? null,
    updateJson,
    eventBytes,
  });
  trimSqliteLedger(db);
}

function readSqliteReplay(db: EngineConnection, input: AcpReplayLookup): AcpEventLedgerReplay {
  const query = getNodeSqliteKysely<AcpLedgerDatabase>(db);
  let selected = query
    .selectFrom("acp_replay_sessions")
    .select(["session_id", "session_key", "cwd"])
    .where("complete", "=", 1);
  if (input.sessionKey !== undefined) {
    selected = selected.where("session_key", "=", input.sessionKey);
  }
  if (input.sessionId !== undefined) {
    selected = selected.where("session_id", "=", input.sessionId);
  } else {
    selected = selected.orderBy("updated_at", "desc").orderBy("session_id", "asc");
  }
  // Eligibility and payload share one statement's snapshot; incomplete sessions
  // never join their history, and empty complete sessions retain their identity.
  const rows = executeSqliteQuerySync(
    db,
    query
      .selectFrom(selected.limit(1).as("session"))
      .leftJoin("acp_replay_events as event", (join) => {
        const bound = join.onRef("event.session_id", "=", "session.session_id");
        if (!input.checkpointOnly) {
          return bound;
        }
        // Resume needs only the latest checkpoint, not the recorded ACP updates.
        return bound.on("event.seq", "=", (eb) =>
          eb
            .selectFrom("acp_replay_events as marker")
            .select("marker.seq")
            .whereRef("marker.session_id", "=", "session.session_id")
            .where("marker.run_id", "is", null)
            .where((expr) => {
              const json = expr.ref("marker.update_json");
              return expr(
                expr
                  .case()
                  .when(jsonNativeFieldsValid(db, json))
                  .then(jsonType(db, json, expr.val("$.gatewayHistoryThrough")))
                  .end(),
                "is not",
                null,
              );
            })
            .orderBy("marker.seq", "desc")
            .limit(1),
        );
      })
      .select([
        "session.session_id as replay_session_id",
        "session.session_key as replay_session_key",
        "session.cwd",
        "event.session_id",
        "event.seq",
        "event.at",
        "event.session_key",
        "event.run_id",
        "event.update_json",
      ])
      .orderBy("event.seq", "asc"),
  ).rows;
  const session = rows[0];
  if (!session) {
    return { complete: false, events: [] };
  }
  const replay: AcpEventLedgerReplay = {
    complete: true,
    sessionId: session.replay_session_id,
    sessionKey: session.replay_session_key,
    cwd: session.cwd,
    events: [],
  };
  for (const row of rows) {
    const record = readLedgerRecord(row);
    if (record && "gatewayHistoryThrough" in record) {
      (replay.checkpoints ??= []).push({ ...record, seq: normalizeSqliteInteger(row.seq) });
    } else if (record) {
      replay.events.push(record);
    }
  }
  return replay;
}

export const acpReplayOperations = {
  "acpReplay.start": (input: AcpReplayStartInput, { write }) =>
    write(
      (database) => {
        if (!upsertSqliteSession(database.db, input.now, input.session)) {
          return;
        }
        const { sessionId, sessionKey, boundary } = input.session;
        if (boundary) {
          // Older bridges skip ledger records without a sessionUpdate. Keep this
          // boundary in the same transaction and retention budget as its session.
          appendSqliteUpdate(database.db, {
            sessionId,
            sessionKey,
            update: boundary,
            createdAt: input.now,
            at: input.now,
          });
        } else {
          trimSqliteLedger(database.db);
        }
      },
      { operationLabel: "acp.replay.start" },
    ),
  "acpReplay.append": (input: AcpReplayAppendInput, { write }) =>
    write(
      (database) => {
        for (const event of input.events) {
          appendSqliteUpdate(database.db, { ...event, ...input.session });
        }
      },
      { operationLabel: "acp.replay.append" },
    ),
  "acpReplay.incomplete": (
    input: { sessionId: string; sessionKey: string; now: number },
    { write },
  ) =>
    write(
      (database) => {
        executeSqliteQuerySync(
          database.db,
          getNodeSqliteKysely<AcpLedgerDatabase>(database.db)
            .updateTable("acp_replay_sessions")
            .set({ complete: 0, updated_at: input.now })
            .where("session_id", "=", input.sessionId)
            .where("session_key", "=", input.sessionKey),
        );
      },
      { operationLabel: "acp.replay.incomplete" },
    ),
  "acpReplay.read": (input: AcpReplayLookup, { open }) => readSqliteReplay(open().db, input),
  "acpReplay.sessionKey": (input: { sessionId: string }, { open }) =>
    readSqliteSessionById(open().db, input.sessionId)?.session_key,
} satisfies WorkerOperationHandlers<WorkerWriteOperationContext>;
