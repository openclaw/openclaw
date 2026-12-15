import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../infra/sql-connection.js";
import type { DB } from "../state/openclaw-agent-db.generated.js";
import { hasTrajectoryLog } from "./runtime-log.js";
import { readTrajectoryPayload } from "./runtime-payload.js";

export const TRAJECTORY_SETTLE_MS = 2 * 60 * 60 * 1000;
const BACKFILL_BATCH = 32;
const REGISTER_BATCH = 128;

function archiveDb(database: EngineConnection) {
  return getNodeSqliteKysely<
    Pick<DB, "trajectory_archive_runs" | "trajectory_archive_state" | "trajectory_runtime_events">
  >(database);
}

function archiveState(database: EngineConnection) {
  return executeSqliteQueryTakeFirstSync(
    database,
    archiveDb(database)
      .selectFrom("trajectory_archive_state")
      .selectAll()
      .where("singleton", "=", 1),
  );
}

export function hasTrajectoryArchiveState(database: EngineConnection): boolean {
  return archiveState(database) !== undefined;
}

export function recordTrajectoryArchiveActivity(
  database: EngineConnection,
  row: { session_id: string; run_id: string; seq: number; created_at: number },
  type: string | undefined,
  observedAt: number,
) {
  const db = archiveDb(database);
  const changes = {
    tail_seq: row.seq,
    archive_cursor: null,
    ready_at: observedAt + TRAJECTORY_SETTLE_MS,
  };
  const completedAt = type === "session.ended" ? row.created_at : null;
  executeSqliteQuerySync(
    database,
    db
      .insertInto("trajectory_archive_runs")
      .values({
        session_id: row.session_id,
        run_id: row.run_id,
        ...changes,
        completed_at: completedAt,
        ready_at: completedAt === null ? null : changes.ready_at,
      })
      .onConflict((conflict) =>
        conflict
          .columns(["session_id", "run_id"])
          .doUpdateSet((eb) => ({
            ...changes,
            completed_at:
              completedAt !== null || type === "session.started"
                ? completedAt
                : eb.ref("trajectory_archive_runs.completed_at"),
            ready_at:
              completedAt !== null
                ? changes.ready_at
                : type === "session.started"
                  ? null
                  : eb
                      .case()
                      .when("trajectory_archive_runs.completed_at", "is not", null)
                      .then(changes.ready_at)
                      .else(null)
                      .end(),
          }))
          .where("trajectory_archive_runs.tail_seq", "<", row.seq),
      ),
  );
}

export function advanceTrajectoryArchive(database: EngineConnection, now: number, logRuns = 0) {
  const db = archiveDb(database);
  const state = archiveState(database);
  if (!state) {
    executeSqliteQuerySync(
      database,
      db.insertInto("trajectory_archive_state").values({ singleton: 1 }),
    );
  }
  if (!state?.backfill_complete) {
    const after = state?.legacy_session_id;
    const afterSeq = state?.legacy_seq;
    const rows = executeSqliteQuerySync(
      database,
      db
        .selectFrom("trajectory_runtime_events")
        .select([
          "session_id",
          "run_id",
          "seq",
          "created_at",
          "event_json",
          "event_payload",
          "event_codec",
          "event_utf8_bytes",
        ])
        .$call((query) =>
          after != null && afterSeq != null
            ? query.where((eb) =>
                eb(eb.refTuple("session_id", "seq"), ">", eb.tuple(after, afterSeq)),
              )
            : query,
        )
        .orderBy("session_id")
        .orderBy("seq")
        .limit(BACKFILL_BATCH),
    ).rows;
    for (const row of rows) {
      if (row.run_id !== null) {
        const event: unknown = JSON.parse(readTrajectoryPayload(row));
        const type =
          typeof event === "object" &&
          event !== null &&
          "type" in event &&
          typeof event.type === "string"
            ? event.type
            : undefined;
        recordTrajectoryArchiveActivity(
          database,
          { ...row, run_id: row.run_id },
          type,
          row.created_at,
        );
      }
    }
    const last = rows.at(-1);
    const complete = rows.length < BACKFILL_BATCH;
    executeSqliteQuerySync(
      database,
      db
        .updateTable("trajectory_archive_state")
        .set({
          legacy_session_id: complete ? null : last!.session_id,
          legacy_seq: complete ? null : last!.seq,
          backfill_complete: Number(complete),
        })
        .where("singleton", "=", 1),
    );
    if (!complete) {
      return { backfillComplete: false, more: true };
    }
  }
  const ready = executeSqliteQuerySync(
    database,
    db
      .selectFrom("trajectory_archive_runs")
      .select(["session_id", "run_id"])
      .where("archive_cursor", "is", null)
      .where("ready_at", "is not", null)
      .where("ready_at", "<=", now)
      .orderBy("ready_at")
      .orderBy("completed_at")
      .orderBy("session_id")
      .orderBy("run_id")
      .limit(REGISTER_BATCH),
  ).rows;
  let through = (state?.registered_through ?? 0) + logRuns;
  for (const run of ready) {
    executeSqliteQuerySync(
      database,
      db
        .updateTable("trajectory_archive_runs")
        .set({ archive_cursor: ++through })
        .where("session_id", "=", run.session_id)
        .where("run_id", "=", run.run_id),
    );
  }
  if (ready.length > 0 || logRuns > 0) {
    executeSqliteQuerySync(
      database,
      db
        .updateTable("trajectory_archive_state")
        .set({ registered_through: through })
        .where("singleton", "=", 1),
    );
  }
  return { backfillComplete: true, more: ready.length === REGISTER_BATCH };
}

export function readTrajectoryArchiveStatusInDatabase(database: EngineConnection, now: number) {
  const state = archiveState(database);
  const acknowledgedThrough = state?.acknowledged_through ?? 0;
  const first = executeSqliteQueryTakeFirstSync(
    database,
    archiveDb(database)
      .selectFrom("trajectory_archive_runs")
      .select("completed_at")
      .where("archive_cursor", ">", acknowledgedThrough)
      .orderBy("archive_cursor")
      .limit(1),
  );
  return {
    acknowledgedThrough,
    registeredThrough: state?.registered_through ?? 0,
    backfillComplete: state?.backfill_complete === 1,
    oldestUnacknowledgedAgeMs:
      first?.completed_at == null ? null : Math.max(0, now - first.completed_at),
  };
}

export function acknowledgeTrajectoryArchive(
  database: EngineConnection,
  cursor: number,
  now: number,
  logged = false,
) {
  const status = readTrajectoryArchiveStatusInDatabase(database, now);
  if (cursor <= status.acknowledgedThrough) {
    return status;
  }
  const db = archiveDb(database);
  const current = executeSqliteQueryTakeFirstSync(
    database,
    db
      .selectFrom("trajectory_archive_runs")
      .select("session_id")
      .where("archive_cursor", "=", cursor),
  );
  const location = !logged && current && !isPostgresSqlConnection(database) && database.location();
  if (
    !status.backfillComplete ||
    cursor > status.registeredThrough ||
    (!logged && !current) ||
    (location && current && hasTrajectoryLog(location, current.session_id))
  ) {
    throw new Error(
      "Trajectory archive cursor is not current; relist and archive the current completed runs before acknowledging.",
    );
  }
  executeSqliteQuerySync(
    database,
    db
      .updateTable("trajectory_archive_state")
      .set({ acknowledged_through: cursor })
      .where("singleton", "=", 1),
  );
  return readTrajectoryArchiveStatusInDatabase(database, now);
}

export function readTrajectoryArchiveAcknowledgedThrough(database: EngineConnection) {
  return archiveState(database)?.acknowledged_through ?? 0;
}
