import { randomUUID } from "node:crypto";
import { engineTextHexSql } from "../infra/database-engine/text-bytes.js";
import { registerNodeSqliteDisposeCallback } from "../infra/kysely-sync-cache-state.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../infra/sql-connection.js";
import {
  readSqliteDatabaseSiblingWriteRevision,
  withSqliteDatabaseWriteScope,
} from "../infra/sqlite-database-admission.js";
import { coerceRequiredSqliteNumber as sqliteNumber } from "../infra/sqlite-number.js";
import { deferSqlitePostCommitPublication } from "../infra/sqlite-post-commit.js";
import { installSqliteTempTrackingSchema } from "../infra/sqlite-schema-facts.js";
import { groupPluginRecords as groupRecords } from "../plugins/record-groups.js";
import type { OpenClawAgentDatabase } from "../state/openclaw-agent-db-contract.js";
import type { DB } from "../state/openclaw-agent-db.generated.js";
import type { AgentDatabaseExecutionFileIdentity } from "../state/openclaw-agent-execution-contract.js";
import { TRAJECTORY_RUNTIME_CAPTURE_MAX_BYTES } from "./paths.js";
import { readTrajectoryArchiveAcknowledgedThrough } from "./runtime-archive.sqlite.js";
import type {
  TrajectoryRuntimeRetentionInput,
  TrajectoryRuntimeRetentionPlan,
  TrajectoryRuntimeRetentionPolicy,
} from "./runtime-retention.contract.js";

const RETENTION_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1_000;
const GLOBAL_MAX_BYTES = 512 * 1024 * 1024;
const SWEEP_INTERVAL_MS = 60 * 60 * 1_000;
const DELETE_RUN_BATCH_SIZE = 16;
type Run = TrajectoryRuntimeRetentionPlan["runs"][number];
type RetentionState = {
  sweptAt?: number;
  retryAt?: number;
  archiveRetryAt?: number;
  sweptPolicy?: TrajectoryRuntimeRetentionPolicy;
  archiveAcknowledgedThrough?: number;
  sweptAcknowledgedThrough?: number;
  pending?: Promise<void>;
};
type RetentionOwner = OpenClawAgentDatabase | AgentDatabaseExecutionFileIdentity;
const states = new WeakMap<RetentionOwner, RetentionState>();
type Sweep = {
  id: string;
  lease: Int32Array;
  version: number | undefined;
  plan?: TrajectoryRuntimeRetentionPlan;
  sessions: Map<string, Map<string | null, Run>>;
  queue: Run[];
  cursor: number;
  additions: Run[];
  totalBytes: number;
  expiredRuns: number;
  unprotectedRuns: number;
};
const sweeps = new WeakMap<EngineConnection, Sweep>();
const observedConnections = new WeakSet<EngineConnection>();
const pendingTable = "openclaw_trajectory_retention_pending";
type PendingDatabase = { [pendingTable]: { session_id: string; state: number } };

export function trajectoryRuntimeRetentionState(owner: RetentionOwner) {
  let state = states.get(owner);
  if (!state) {
    state = {};
    states.set(owner, state);
  }
  return state;
}

export function trajectoryRuntimeRetentionDue(state: RetentionState, now: number): boolean {
  return (
    !state.pending &&
    (state.sweptAt === undefined ||
      now < state.sweptAt ||
      now >= (state.retryAt ?? state.sweptAt + SWEEP_INTERVAL_MS))
  );
}

function compareRuns(left: Run, right: Run): number {
  return (
    left.newest - right.newest ||
    left.sessionId.localeCompare(right.sessionId) ||
    (left.runId ?? "").localeCompare(right.runId ?? "") ||
    // SQL supplies native-encoding BINARY keys; JS code-unit order differs for Unicode ties.
    (left.order < right.order ? -1 : left.order > right.order ? 1 : 0)
  );
}

function readRuns(
  database: EngineConnection,
  sessionId?: string,
  runId?: string | null,
  guard = false,
): Run[] {
  const db =
    getNodeSqliteKysely<Pick<DB, "trajectory_runtime_events" | "trajectory_archive_runs">>(
      database,
    );
  let query = db
    .selectFrom("trajectory_runtime_events")
    .select(["session_id as sessionId", "run_id as runId"])
    .select((eb) => [
      eb.fn.max<number>("created_at").as("newest"),
      eb.fn
        .sum<number>(
          eb(
            eb.fn.coalesce("event_utf8_bytes", eb.fn<number>("octet_length", ["event_json"])),
            "+",
            1,
          ),
        )
        .as("bytes"),
      eb.fn.countAll<number>().as("events"),
      engineTextHexSql(database, eb.ref("session_id")).as("sessionOrder"),
      engineTextHexSql(database, eb.ref("run_id")).as("runOrder"),
    ])
    .groupBy(["session_id", "run_id"]);
  if (sessionId !== undefined) {
    query = query.where("session_id", "=", sessionId);
  }
  if (runId !== undefined) {
    query = runId === null ? query.where("run_id", "is", null) : query.where("run_id", "=", runId);
  }
  return executeSqliteQuerySync(
    database,
    query.$if(guard, (guarded) =>
      guarded.select((eb) =>
        eb
          .selectFrom("trajectory_archive_runs")
          .select("archive_cursor")
          .whereRef(
            "trajectory_archive_runs.session_id",
            "=",
            "trajectory_runtime_events.session_id",
          )
          .whereRef("trajectory_archive_runs.run_id", "=", "trajectory_runtime_events.run_id")
          .as("archiveCursor"),
      ),
    ),
  ).rows.map((row) => ({
    sessionId: row.sessionId,
    runId: row.runId,
    newest: sqliteNumber(row.newest),
    bytes: sqliteNumber(row.bytes),
    events: sqliteNumber(row.events),
    archiveCursor: row.archiveCursor,
    order: `${row.sessionOrder}/${row.runId === null ? "0" : `1${row.runOrder}`}`,
  }));
}

/** The read worker performs the sweep's only full-store aggregate. */
export function prepareTrajectoryRuntimeRetention(
  database: EngineConnection,
  input: TrajectoryRuntimeRetentionInput,
  now: number,
): TrajectoryRuntimeRetentionPlan {
  return {
    sessionId: input.sessionId,
    cutoff: now - RETENTION_MAX_AGE_MS,
    maxBytes: Math.max(1, Math.floor(input.maxGlobalRuntimeBytes ?? GLOBAL_MAX_BYTES)),
    archiveAcknowledgedThrough: input.trajectoryArchiveGuard
      ? readTrajectoryArchiveAcknowledgedThrough(database)
      : undefined,
    runs: readRuns(database, undefined, undefined, input.trajectoryArchiveGuard),
  };
}

function pendingSessions(database: EngineConnection) {
  return getNodeSqliteKysely<PendingDatabase>(database).withSchema("temp");
}

function clearPendingSessions(database: EngineConnection) {
  executeSqliteQuerySync(database, pendingSessions(database).deleteFrom(pendingTable));
}

/** The shared lease is revoked by the coordinator before releasing its native owner. */
export function beginTrajectoryRuntimeRetention(
  database: EngineConnection,
  lease: Int32Array,
): string {
  if (isPostgresSqlConnection(database)) {
    throw new Error("SQLite trajectory retention requires a SQLite writer");
  }
  installSqliteTempTrackingSchema(database, {
    statusTable: "openclaw_trajectory_retention_status",
    pendingTable,
    pendingIndex: "openclaw_trajectory_retention_pending_state",
    observedTables: ["trajectory_runtime_events"],
  });
  clearPendingSessions(database);
  if (!observedConnections.has(database)) {
    observedConnections.add(database);
    registerNodeSqliteDisposeCallback(database, () => {
      const active = sweeps.get(database);
      if (active) {
        Atomics.store(active.lease, 0, 0);
        sweeps.delete(database);
      }
    });
  }
  const sweep: Sweep = {
    id: randomUUID(),
    lease,
    version: readSqliteDatabaseSiblingWriteRevision(database),
    sessions: new Map(),
    queue: [],
    cursor: 0,
    additions: [],
    totalBytes: 0,
    expiredRuns: 0,
    unprotectedRuns: 0,
  };
  sweeps.set(database, sweep);
  return sweep.id;
}

function currentSweep(database: EngineConnection): Sweep | undefined {
  const sweep = sweeps.get(database);
  if (
    sweep &&
    (Atomics.load(sweep.lease, 0) !== 1 ||
      !database.isOpen ||
      sweep.version === undefined ||
      readSqliteDatabaseSiblingWriteRevision(database) !== sweep.version)
  ) {
    sweeps.delete(database);
    return undefined;
  }
  return sweep;
}

function account(sweep: Sweep, run: Run, sign: number) {
  sweep.totalBytes += sign * run.bytes;
  if (eligibleRun(sweep.plan!, run)) {
    sweep.unprotectedRuns += sign;
    sweep.expiredRuns += sign * Number(run.newest < sweep.plan!.cutoff);
  }
}

function eligibleRun(plan: TrajectoryRuntimeRetentionPlan, run: Run) {
  return (
    run.sessionId !== plan.sessionId &&
    (plan.archiveAcknowledgedThrough === undefined ||
      run.runId === null ||
      (run.archiveCursor != null && run.archiveCursor <= plan.archiveAcknowledgedThrough))
  );
}

function replaceSession(sweep: Sweep, sessionId: string, rows: Run[]) {
  const previous = sweep.sessions.get(sessionId);
  const next = new Map<string | null, Run>();
  for (const row of rows) {
    const old = previous?.get(row.runId);
    const run =
      old &&
      old.newest === row.newest &&
      old.bytes === row.bytes &&
      old.events === row.events &&
      old.archiveCursor === row.archiveCursor
        ? old
        : row;
    next.set(run.runId, run);
    if (run !== old) {
      account(sweep, run, 1);
      if (eligibleRun(sweep.plan!, run)) {
        sweep.additions.push(run);
      }
    }
  }
  for (const old of previous?.values() ?? []) {
    if (next.get(old.runId) !== old) {
      account(sweep, old, -1);
    }
  }
  sweep.sessions.set(sessionId, next);
}

/** Reconcile receipts and advance the sorted cursor before acquiring the writer lock. */
export function selectTrajectoryRuntimeRetentionBatch(
  database: EngineConnection,
  input: { sweepId: string; snapshot?: TrajectoryRuntimeRetentionPlan },
) {
  const sweep = currentSweep(database);
  const runs: Run[] = [];
  if (!sweep || sweep.id !== input.sweepId) {
    return { sweepId: input.sweepId, runs, refresh: true as const };
  }
  const changed = executeSqliteQuerySync(
    database,
    pendingSessions(database).selectFrom(pendingTable).select("session_id"),
  ).rows;
  const receipts = new Map(
    changed.map(({ session_id }) => [
      session_id,
      readRuns(
        database,
        session_id,
        undefined,
        (sweep.plan ?? input.snapshot)?.archiveAcknowledgedThrough !== undefined,
      ),
    ]),
  );
  if (changed.length) {
    clearPendingSessions(database);
  }
  if (input.snapshot && !sweep.plan) {
    sweep.plan = { ...input.snapshot, runs: [] };
    const sessions = groupRecords(input.snapshot.runs, (run) => run.sessionId);
    for (const [sessionId, rows] of sessions) {
      replaceSession(sweep, sessionId, receipts.get(sessionId) ?? rows);
    }
    for (const [sessionId, rows] of receipts) {
      if (!sessions.has(sessionId)) {
        replaceSession(sweep, sessionId, rows);
      }
    }
    sweep.queue = sweep.additions.toSorted(compareRuns);
    sweep.additions = [];
  } else if (sweep.plan) {
    for (const [sessionId, rows] of receipts) {
      replaceSession(sweep, sessionId, rows);
    }
  }
  sweep.additions.sort(compareRuns);
  let bytes = 0;
  while (runs.length < DELETE_RUN_BATCH_SIZE) {
    const queued = sweep.queue[sweep.cursor];
    const added = sweep.additions[0];
    const useAdded = added && (!queued || compareRuns(added, queued) < 0);
    const run = useAdded ? added : queued;
    if (!run) {
      break;
    }
    if (sweep.sessions.get(run.sessionId)?.get(run.runId) !== run) {
      if (useAdded) {
        sweep.additions.shift();
      } else {
        sweep.cursor++;
      }
      continue;
    }
    if (runs.length && bytes + run.bytes > TRAJECTORY_RUNTIME_CAPTURE_MAX_BYTES) {
      break;
    }
    if (useAdded) {
      sweep.additions.shift();
    } else {
      sweep.cursor++;
    }
    runs.push(run);
    bytes += run.bytes;
  }
  return { sweepId: input.sweepId, runs };
}

/** Only the handed-off batch is queried under the writer lock. */
export function deleteTrajectoryRuntimeRetention(
  database: OpenClawAgentDatabase,
  batch: ReturnType<typeof selectTrajectoryRuntimeRetentionBatch>,
) {
  const sweep = batch.refresh ? undefined : currentSweep(database.db);
  if (!sweep?.plan || sweep.id !== batch.sweepId) {
    return {
      complete: false,
      refresh: true,
      deleted: 0,
      deletedBytes: 0,
      invalidated: 0,
      totalBytes: 0,
      archiveHeadroom: undefined,
    };
  }
  const db = getNodeSqliteKysely<Pick<DB, "trajectory_runtime_events">>(database.db);
  const guard = sweep.plan.archiveAcknowledgedThrough !== undefined;
  const currentPlan = guard
    ? {
        ...sweep.plan,
        archiveAcknowledgedThrough: readTrajectoryArchiveAcknowledgedThrough(database.db),
      }
    : sweep.plan;
  let totalBytes = sweep.totalBytes;
  let expiredRuns = sweep.expiredRuns;
  const deleted: Run[] = [];
  let invalidated = 0;
  for (const run of batch.runs) {
    if (
      run.sessionId === sweep.plan.sessionId ||
      (run.newest >= sweep.plan.cutoff && totalBytes <= sweep.plan.maxBytes)
    ) {
      continue;
    }
    const current = readRuns(database.db, run.sessionId, run.runId, guard)[0];
    if (
      current?.newest !== run.newest ||
      current.bytes !== run.bytes ||
      current.events !== run.events ||
      !eligibleRun(currentPlan, current)
    ) {
      invalidated++;
      break;
    }
    // Retention removes runtime events only; session/transcript facts remain current.
    withSqliteDatabaseWriteScope(database.db, [], () =>
      executeSqliteQuerySync(
        database.db,
        db
          .deleteFrom("trajectory_runtime_events")
          .where("session_id", "=", run.sessionId)
          .where("run_id", run.runId === null ? "is" : "=", run.runId),
      ),
    );
    totalBytes -= run.bytes;
    expiredRuns -= Number(run.newest < sweep.plan.cutoff);
    deleted.push(run);
  }
  if (deleted.length) {
    clearPendingSessions(database.db);
  }
  const deletedBytes = sweep.totalBytes - totalBytes;
  deferSqlitePostCommitPublication(database.db, () => {
    for (const run of deleted) {
      sweep.sessions.get(run.sessionId)?.delete(run.runId);
      account(sweep, run, -1);
    }
    if (invalidated) {
      sweeps.delete(database.db);
    }
  });
  const complete =
    expiredRuns === 0 &&
    (totalBytes <= sweep.plan.maxBytes || deleted.length === sweep.unprotectedRuns);
  return {
    complete,
    refresh: invalidated > 0,
    deleted: deleted.length,
    deletedBytes,
    invalidated,
    totalBytes,
    archiveHeadroom: guard ? sweep.plan.maxBytes - totalBytes : undefined,
  };
}
