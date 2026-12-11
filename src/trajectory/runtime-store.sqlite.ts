// SQLite trajectory runtime store owns session-scoped runtime event rows.

import { parseDateStringTimestampMs } from "@openclaw/normalization-core/number-coercion";
import {
  resolveSqliteReadScope,
  toDatabaseOptions,
} from "../config/sessions/session-accessor.sqlite-scope.js";
import { withSessionActorStorage } from "../config/sessions/session-actor-storage-acquisition.js";
import {
  captureSessionActorStorageOwner,
  type SessionActorStorageBinding,
} from "../config/sessions/session-actor-storage-binding.js";
import { withSessionHistoryWorkerDatabase } from "../config/sessions/session-transcript-worker-runtime.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
} from "../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../infra/sql-connection.js";
import { withSqliteDatabaseWriteScope } from "../infra/sqlite-database-admission.js";
import { assertSqliteJsonlReadBudget } from "../infra/sqlite-jsonl-budget.js";
import { coerceRequiredSqliteNumber as sqliteNumber } from "../infra/sqlite-number.js";
import { runSqliteReadSnapshotSync } from "../infra/sqlite-transaction.js";
import { withOpenClawAgentDatabaseReadOnly } from "../state/openclaw-agent-db-readonly.js";
import type { DB as OpenClawAgentKyselyDatabase } from "../state/openclaw-agent-db.generated.js";
import type { OpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { TRAJECTORY_RUNTIME_CAPTURE_MAX_BYTES } from "./paths.js";
import {
  hasTrajectoryArchiveState,
  readTrajectoryArchiveAcknowledgedThrough,
  recordTrajectoryArchiveActivity,
} from "./runtime-archive.sqlite.js";
import {
  prepareTrajectoryPayload,
  readTrajectoryPayload,
  readTrajectoryStorageEncoding,
} from "./runtime-payload.js";
import type {
  SqliteTrajectoryRuntimeAppend,
  SqliteTrajectoryRuntimeReadScope,
  TrajectoryRuntimeWindowFacts,
} from "./runtime-store.contract.js";
import type { TrajectoryEvent } from "./types.js";

export type {
  SqliteTrajectoryRuntimeAppend,
  SqliteTrajectoryRuntimeReadScope,
  SqliteTrajectoryRuntimeScope,
} from "./runtime-store.contract.js";

type SqliteTrajectoryRuntimeDatabase = Pick<
  OpenClawAgentKyselyDatabase,
  "trajectory_runtime_events" | "trajectory_archive_runs"
>;

const TRAJECTORY_RUNTIME_INSERT_BATCH_SIZE = 32;

type SqliteTrajectoryRuntimeEventRow = {
  event: TrajectoryEvent;
  seq: number;
};

type TrajectoryRuntimeAppendResult = {
  database: OpenClawAgentDatabase;
  receipt: {
    kind: "trajectory-runtime-append";
    sessionId: string;
    windowFacts: TrajectoryRuntimeWindowFacts;
  };
};

type TrajectoryRuntimeWriter = (
  label: string,
  write: (database: OpenClawAgentDatabase) => TrajectoryRuntimeAppendResult,
  /** Present only when write executes one terminal INSERT with no post-statement work. */
  receipt?: TrajectoryRuntimeAppendResult["receipt"],
) => TrajectoryRuntimeAppendResult;

export function appendSqliteTrajectoryRuntimeEventsWithWriter(
  input: SqliteTrajectoryRuntimeAppend,
  sourceDatabase: OpenClawAgentDatabase,
  write: TrajectoryRuntimeWriter,
) {
  const { sessionId } = input;
  const encoding = readTrajectoryStorageEncoding(sourceDatabase.db);
  const rows = input.events.map((event) => ({
    session_id: sessionId,
    run_id: event.runId ?? null,
    ...prepareTrajectoryPayload(sourceDatabase.db, event.line, encoding),
    created_at: parseDateStringTimestampMs(event.ts) ?? Date.now(),
    seq: 0,
  }));
  const maxRuntimeBytes = Math.max(
    1,
    Math.floor(input.maxRuntimeBytes ?? TRAJECTORY_RUNTIME_CAPTURE_MAX_BYTES),
  );
  let retainedBytes = 0;
  let expiredThroughIndex = -1;
  const guard = input.trajectoryArchiveGuard === true;
  for (const [index, row] of rows.toReversed().entries()) {
    const rowBytes = (row.event_utf8_bytes ?? Buffer.byteLength(row.event_json, "utf8")) + 1;
    if (!guard && !(retainedBytes + rowBytes <= maxRuntimeBytes)) {
      expiredThroughIndex = rows.length - index - 1;
      break;
    }
    retainedBytes += rowBytes;
  }
  const postgres = isPostgresSqlConnection(sourceDatabase.db);
  if (guard && postgres) {
    throw new Error("Trajectory archive guard requires SQLite; disable it for PostgreSQL agents.");
  }
  const trackArchive =
    !postgres &&
    (guard ||
      (rows.some((row) => row.run_id !== null) && hasTrajectoryArchiveState(sourceDatabase.db)));
  const known = input.windowFacts;
  if (
    !postgres &&
    !trackArchive &&
    known &&
    rows.length > 0 &&
    rows.length <= TRAJECTORY_RUNTIME_INSERT_BATCH_SIZE &&
    !input.discardPrevious &&
    expiredThroughIndex < 0 &&
    known.retainedBytes + retainedBytes <= maxRuntimeBytes
  ) {
    for (const [index, row] of rows.entries()) {
      row.seq = known.nextSeq + index;
    }
    const result: TrajectoryRuntimeAppendResult = {
      database: sourceDatabase,
      receipt: {
        kind: "trajectory-runtime-append",
        sessionId,
        windowFacts: {
          nextSeq: known.nextSeq + rows.length,
          retainedBytes: known.retainedBytes + retainedBytes,
        },
      },
    };
    const insert = getTrajectoryKysely(sourceDatabase.db)
      .insertInto("trajectory_runtime_events")
      .values(rows);
    return write(
      "trajectory.runtime.append",
      (database) =>
        withSqliteDatabaseWriteScope(database.db, [], () => {
          executeSqliteQuerySync(database.db, insert);
          return result;
        }),
      result.receipt,
    );
  }
  return write("trajectory.runtime.append", (database) =>
    // Runtime event rows do not change session entries or transcript projections.
    withSqliteDatabaseWriteScope(database.db, [], () => {
      const db = getTrajectoryKysely(database.db);
      const window = prepareSqliteTrajectoryRuntimeWindow(database, sessionId, {
        maxRuntimeBytes: guard ? Number.MAX_SAFE_INTEGER : maxRuntimeBytes,
        retainedBytes,
        expiredThroughIndex,
        discardPrevious: !guard && input.discardPrevious,
        windowFacts: input.windowFacts,
      });
      let seq = window.nextSeq;
      for (const row of rows) {
        row.seq = seq++;
      }
      for (let index = 0; index < rows.length; index += TRAJECTORY_RUNTIME_INSERT_BATCH_SIZE) {
        executeSqliteQuerySync(
          database.db,
          db
            .insertInto("trajectory_runtime_events")
            .values(rows.slice(index, index + TRAJECTORY_RUNTIME_INSERT_BATCH_SIZE)),
        );
      }
      if (trackArchive) {
        const observedAt = Date.now();
        const activities = new Map<
          string,
          { tail: (typeof rows)[number]; marker?: { type: string; at: number } }
        >();
        for (const [index, row] of rows.entries()) {
          if (row.run_id === null) {
            continue;
          }
          const type = input.events[index]!.type;
          const marker =
            type === "session.started" || type === "session.ended"
              ? { type, at: row.created_at }
              : activities.get(row.run_id)?.marker;
          activities.set(row.run_id, { tail: row, marker });
        }
        for (const [runId, { tail, marker }] of activities) {
          recordTrajectoryArchiveActivity(
            database.db,
            {
              session_id: sessionId,
              run_id: runId,
              seq: tail.seq,
              created_at: marker?.at ?? tail.created_at,
            },
            marker?.type,
            observedAt,
          );
        }
        if (guard && (window.retainedBytes > maxRuntimeBytes || input.discardPrevious)) {
          window.retainedBytes = trimGuardedTrajectoryWindow(database.db, {
            sessionId,
            maxRuntimeBytes,
            retainedBytes: window.retainedBytes,
            activeRunIds: activities.keys(),
          });
        }
      }
      if (!guard && window.removeThroughSeq !== undefined) {
        executeSqliteQuerySync(
          database.db,
          db
            .deleteFrom("trajectory_runtime_events")
            .where("session_id", "=", sessionId)
            .where("seq", "<=", window.removeThroughSeq),
        );
      }
      return {
        database,
        receipt: {
          kind: "trajectory-runtime-append" as const,
          sessionId,
          windowFacts: {
            nextSeq: window.retainedBytes === 0 ? 0 : seq,
            retainedBytes: window.retainedBytes,
          },
        },
      };
    }),
  );
}

/** Loads runtime trajectory events from per-agent SQLite rows in storage order. */
export async function loadSqliteTrajectoryRuntimeEvents(
  scope: SqliteTrajectoryRuntimeReadScope & { sessionActor?: SessionActorStorageBinding },
): Promise<TrajectoryEvent[]> {
  const authority = { assertCurrent() {}, authorize() {} };
  const memory = captureSessionActorStorageOwner(scope, authority);
  if (memory) {
    return (
      (await withSessionActorStorage(
        scope,
        {
          authority,
          lifetime: { assertCurrent() {}, assertReadable() {} },
        },
        ({ actor, authority: current }) =>
          actor.storage.read(
            {
              type: "session.trajectory.read",
              input: {
                sessionId: scope.sessionId,
                maxEventBytes: scope.maxEventBytes,
                maxEventCount: scope.maxEventCount,
              },
            },
            current,
          ),
      )) ?? []
    );
  }
  const options = toDatabaseOptions(resolveSqliteReadScope(scope));
  return withSessionHistoryWorkerDatabase(options, (reader) =>
    reader.readTrajectoryEvents({ scope }),
  );
}

/** Loads runtime trajectory event rows with storage seqs for follow/export cursors. */
export function loadSqliteTrajectoryRuntimeEventRowsSync(
  scope: SqliteTrajectoryRuntimeReadScope & {
    sessionActor?: SessionActorStorageBinding;
    afterSeq?: number;
    maxEvents?: number;
    tailEvents?: number;
  },
): SqliteTrajectoryRuntimeEventRow[] {
  const source = captureSessionActorStorageOwner(scope, { assertCurrent() {}, authorize() {} });
  if (source) {
    const query = {
      type: "session.trajectory.rows" as const,
      input: {
        sessionId: scope.sessionId,
        maxEventBytes: scope.maxEventBytes,
        maxEventCount: scope.maxEventCount,
        afterSeq: scope.afterSeq,
        maxEvents: scope.maxEvents,
        tailEvents: scope.tailEvents,
      },
    };
    if (!source.owner) {
      return source.binding?.actor.storage?.readCurrent(query, source.authority) ?? [];
    }
    const session = source.owner.readSessionById(scope.sessionId, source.authority);
    return session
      ? (source.owner.readStorage(session.sessionKey, query, source.authority) ?? [])
      : [];
  }
  const read = withOpenClawAgentDatabaseReadOnly(
    (database) => {
      const db = getTrajectoryKysely(database.db);
      const tailEvents =
        scope.tailEvents !== undefined && Number.isFinite(scope.tailEvents)
          ? Math.max(0, Math.floor(scope.tailEvents))
          : undefined;
      const afterSeq = scope.afterSeq;
      const events = db
        .selectFrom("trajectory_runtime_events")
        .where("session_id", "=", scope.sessionId)
        .$if(afterSeq !== undefined && Number.isFinite(afterSeq), (query) =>
          query.where("seq", ">", Math.floor(afterSeq!)),
        );
      // Budget checks and payload reads must share one snapshot so a concurrent
      // writer cannot cross the budget between admission and materialization.
      return runSqliteReadSnapshotSync(
        database.db,
        () => {
          if (
            tailEvents === undefined &&
            scope.maxEventCount !== undefined &&
            Number.isFinite(scope.maxEventCount) &&
            scope.maxEventCount >= 0
          ) {
            const eventLimit = Math.floor(scope.maxEventCount);
            const countRow: { event_count: number | null } | undefined =
              executeSqliteQueryTakeFirstSync(
                database.db,
                events.select((eb) => [eb.fn.countAll<number>().as("event_count")]),
              );
            const eventCount = countRow?.event_count ?? 0;
            if (eventCount > eventLimit) {
              throw new Error(
                `Trajectory runtime store has too many events to export (${eventCount}; limit ${eventLimit})`,
              );
            }
          }
          if (
            scope.maxEventBytes !== undefined &&
            Number.isFinite(scope.maxEventBytes) &&
            scope.maxEventBytes >= 0 &&
            tailEvents === undefined
          ) {
            assertSqliteJsonlReadBudget(
              database.db,
              events.select(["event_json", "event_utf8_bytes"]).as("events"),
              Math.floor(scope.maxEventBytes),
              "Trajectory runtime store",
            );
          }
          let query = events
            .select(["seq", "event_json", "event_payload", "event_codec", "event_utf8_bytes"])
            .orderBy("seq", tailEvents === undefined ? "asc" : "desc");
          const normalizedMaxEvents =
            scope.maxEvents !== undefined && Number.isFinite(scope.maxEvents)
              ? Math.max(0, Math.floor(scope.maxEvents))
              : undefined;
          const maxEvents =
            tailEvents === undefined
              ? normalizedMaxEvents
              : normalizedMaxEvents === undefined
                ? tailEvents
                : Math.min(tailEvents, normalizedMaxEvents);
          if (maxEvents !== undefined) {
            query = query.limit(maxEvents);
          }
          const rows = executeSqliteQuerySync(database.db, query).rows.map((row) => ({
            event: JSON.parse(readTrajectoryPayload(row)) as TrajectoryEvent,
            seq: row.seq,
          }));
          return tailEvents === undefined ? rows : rows.toReversed();
        },
        {
          databaseLabel: database.path,
          operationLabel: "trajectory runtime budget read",
        },
      );
    },
    toDatabaseOptions(resolveSqliteReadScope(scope)),
  );
  return read.found ? read.value : [];
}

function getTrajectoryKysely(database: EngineConnection) {
  return getNodeSqliteKysely<SqliteTrajectoryRuntimeDatabase>(database);
}

function trimGuardedTrajectoryWindow(
  database: EngineConnection,
  input: {
    sessionId: string;
    maxRuntimeBytes: number;
    retainedBytes: number;
    activeRunIds: Iterable<string>;
  },
) {
  const { sessionId, maxRuntimeBytes } = input;
  const db = getTrajectoryKysely(database);
  let { retainedBytes } = input;
  const acknowledged = readTrajectoryArchiveAcknowledgedThrough(database);
  const disposableRuns =
    acknowledged === 0
      ? []
      : executeSqliteQuerySync(
          database,
          db
            .selectFrom("trajectory_archive_runs")
            .select("run_id")
            .where("session_id", "=", sessionId)
            .where("archive_cursor", "<=", acknowledged)
            .orderBy("tail_seq"),
        ).rows;
  for (const runId of [null, ...disposableRuns.map((run) => run.run_id)]) {
    if (retainedBytes <= maxRuntimeBytes) {
      break;
    }
    const bytes = trajectoryWindowBytes(database, sessionId, runId);
    if (bytes > 0) {
      executeSqliteQuerySync(
        database,
        db
          .deleteFrom("trajectory_runtime_events")
          .where("session_id", "=", sessionId)
          .where("run_id", runId === null ? "is" : "=", runId),
      );
      retainedBytes -= bytes;
    }
  }
  for (const runId of input.activeRunIds) {
    if (retainedBytes <= maxRuntimeBytes) {
      break;
    }
    const size = trajectoryWindowBytes(database, sessionId, runId);
    if (size <= maxRuntimeBytes) {
      continue;
    }
    let retained = 0;
    let trimThrough: number | undefined;
    const rows = db
      .selectFrom("trajectory_runtime_events")
      .where("session_id", "=", sessionId)
      .where("run_id", "=", runId)
      .select("seq")
      .select((eb) =>
        eb.fn
          .coalesce("event_utf8_bytes", eb.fn<number>("octet_length", ["event_json"]))
          .as("bytes"),
      )
      .orderBy("seq", "desc");
    for (const row of iterateSqliteQuerySync(database, rows)) {
      const bytes = sqliteNumber(row.bytes) + 1;
      if (retained + bytes > maxRuntimeBytes) {
        trimThrough = row.seq;
        break;
      }
      retained += bytes;
    }
    if (trimThrough !== undefined) {
      executeSqliteQuerySync(
        database,
        db
          .deleteFrom("trajectory_runtime_events")
          .where("session_id", "=", sessionId)
          .where("run_id", "=", runId)
          .where("seq", "<=", trimThrough),
      );
      retainedBytes -= size - retained;
    }
  }
  return retainedBytes;
}

function trajectoryWindowBytes(
  database: EngineConnection,
  sessionId: string,
  runId: string | null,
) {
  const row = executeSqliteQueryTakeFirstSync(
    database,
    getTrajectoryKysely(database)
      .selectFrom("trajectory_runtime_events")
      .where("session_id", "=", sessionId)
      .where("run_id", runId === null ? "is" : "=", runId)
      .select((eb) =>
        eb.fn
          .sum<number>(
            eb(
              eb.fn.coalesce("event_utf8_bytes", eb.fn<number>("octet_length", ["event_json"])),
              "+",
              1,
            ),
          )
          .as("bytes"),
      ),
  );
  return sqliteNumber(row?.bytes ?? 0);
}

function prepareSqliteTrajectoryRuntimeWindow(
  database: OpenClawAgentDatabase,
  sessionId: string,
  input: {
    maxRuntimeBytes: number;
    retainedBytes: number;
    expiredThroughIndex: number;
    discardPrevious?: boolean;
    windowFacts?: TrajectoryRuntimeWindowFacts;
  },
) {
  const db = getTrajectoryKysely(database.db);
  const events = db.selectFrom("trajectory_runtime_events").where("session_id", "=", sessionId);
  const utf8 = readTrajectoryStorageEncoding(database.db) === "UTF-8";
  let known = input.windowFacts;
  if (!known && utf8 && !input.discardPrevious && input.expiredThroughIndex < 0) {
    // Separate aggregates use the sequence PK and the covering run-byte index.
    // Combining MAX(seq) with SUM would force a payload-table lookup per event.
    const window = executeSqliteQueryTakeFirstSync(
      database.db,
      db.selectNoFrom([
        events.select((row) => row.fn.max<number>("seq").as("seq")).as("lastSeq"),
        events
          .select((row) =>
            row.fn
              .sum<number>(
                row(
                  row.fn.coalesce(
                    "event_utf8_bytes",
                    row.fn<number>("octet_length", ["event_json"]),
                  ),
                  "+",
                  1,
                ),
              )
              .as("bytes"),
          )
          .as("bytes"),
      ]),
    )!;
    known = {
      nextSeq: sqliteNumber(window.lastSeq ?? -1) + 1,
      retainedBytes: sqliteNumber(window.bytes ?? 0),
    };
  }
  if (
    known &&
    (input.discardPrevious ||
      input.expiredThroughIndex >= 0 ||
      known.retainedBytes + input.retainedBytes <= input.maxRuntimeBytes)
  ) {
    const removeThroughSeq =
      input.expiredThroughIndex >= 0
        ? known.nextSeq + input.expiredThroughIndex
        : input.discardPrevious
          ? known.nextSeq - 1
          : undefined;
    return {
      nextSeq: known.nextSeq,
      removeThroughSeq,
      retainedBytes:
        removeThroughSeq === undefined
          ? known.retainedBytes + input.retainedBytes
          : input.retainedBytes,
    };
  }
  const rows = iterateSqliteQuerySync(
    database.db,
    events
      .select("seq")
      .select((eb) => {
        // octet_length reads stored byte sizes without loading overflow pages. Only
        // UTF-8 stores match the capture budget; preserve text decoding for UTF-16.
        return [
          (utf8
            ? eb.fn.coalesce("event_utf8_bytes", eb.fn<number>("octet_length", ["event_json"]))
            : eb.val(0)
          ).as("event_bytes"),
          utf8 ? eb.val(null).as("event_json") : eb.ref("event_json").as("event_json"),
        ];
      })
      .orderBy("seq", known ? "asc" : "desc"),
  );
  let nextSeq = known?.nextSeq;
  let retainedBytes = input.retainedBytes + (known?.retainedBytes ?? 0);
  let removeThroughSeq: number | undefined;
  // Committed window facts let overflow read only the prefix it expires. A cold
  // UTF-16 window still decodes backward to recover its UTF-8 retained suffix.
  for (const row of rows) {
    nextSeq ??= sqliteNumber(row.seq) + 1;
    if (input.discardPrevious || input.expiredThroughIndex >= 0) {
      break;
    }
    const rowBytes =
      (row.event_json === null
        ? sqliteNumber(row.event_bytes)
        : Buffer.byteLength(row.event_json, "utf8")) + 1;
    if (known) {
      retainedBytes -= rowBytes;
      removeThroughSeq = row.seq;
      if (retainedBytes <= input.maxRuntimeBytes) {
        break;
      }
    } else if (!(retainedBytes + rowBytes <= input.maxRuntimeBytes)) {
      removeThroughSeq = row.seq;
      break;
    } else {
      retainedBytes += rowBytes;
    }
  }
  nextSeq ??= 0;
  if (input.expiredThroughIndex >= 0) {
    removeThroughSeq = nextSeq + input.expiredThroughIndex;
  } else if (input.discardPrevious) {
    // An evicted queued prefix also expires every row preceding this batch.
    removeThroughSeq = nextSeq - 1;
  }
  return { nextSeq, removeThroughSeq, retainedBytes };
}
