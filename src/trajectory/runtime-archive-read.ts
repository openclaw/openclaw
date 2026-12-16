import {
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  sqliteStringSet,
} from "../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../infra/sql-connection.js";
import { assertSqliteJsonlReadBudget } from "../infra/sqlite-jsonl-budget.js";
import { readSqliteTextEncoding } from "../infra/sqlite-schema-admission.js";
import { runSqliteReadSnapshotSync } from "../infra/sqlite-transaction.js";
import type { OpenClawAgentDatabaseOptions } from "../state/openclaw-agent-db-contract.js";
import { withOpenClawAgentDatabaseReadOnly } from "../state/openclaw-agent-db-readonly.js";
import type { DB } from "../state/openclaw-agent-db.generated.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import { TRAJECTORY_RUNTIME_FILE_MAX_BYTES } from "./paths.js";
import { readTrajectoryArchiveStatusInDatabase } from "./runtime-archive.sqlite.js";
import { scanTrajectoryLogs, trajectoryLogRuns } from "./runtime-log-store.js";
import {
  hasTrajectoryLog,
  readLogRecord,
  visitTrajectoryLog,
  type LogRecord,
  type TrajectoryLogRange,
  trajectoryLogPath,
} from "./runtime-log.js";
import { readTrajectoryPayload } from "./runtime-payload.js";

export type TrajectoryArchiveRun = {
  logRange?: TrajectoryLogRange;
  agentId: string;
  cursor: number;
  sessionId: string;
  sessionKey: string | null;
  runId: string;
  completedAtMs: number;
  firstEventAtMs: number;
  lastEventAtMs: number;
  firstSeq: number;
  lastSeq: number;
  logicalBytes: number;
};

function archiveDb(database: EngineConnection) {
  return getNodeSqliteKysely<
    Pick<DB, "trajectory_archive_runs" | "trajectory_runtime_events" | "session_windows">
  >(database);
}

function indexedArchiveRuns(database: EngineConnection, after: number) {
  return archiveDb(database)
    .selectFrom("trajectory_archive_runs")
    .innerJoin(
      "session_windows",
      "session_windows.session_id",
      "trajectory_archive_runs.session_id",
    )
    .select([
      "trajectory_archive_runs.session_id as sessionId",
      "session_windows.session_key as sessionKey",
      "run_id as runId",
      "archive_cursor as cursor",
      "completed_at as completedAtMs",
      "tail_seq as lastSeq",
    ])
    .where("archive_cursor", ">", after)
    .$narrowType<{ cursor: number; completedAtMs: number }>();
}

function eventsForRun(database: EngineConnection, run: { sessionId: string; runId: string }) {
  return archiveDb(database)
    .selectFrom("trajectory_runtime_events")
    .where("session_id", "=", run.sessionId)
    .where("run_id", "=", run.runId);
}

function readDescriptor(
  database: EngineConnection,
  agentId: string,
  run: Omit<
    TrajectoryArchiveRun,
    "agentId" | "firstSeq" | "firstEventAtMs" | "lastEventAtMs" | "logicalBytes"
  >,
): TrajectoryArchiveRun {
  const query = eventsForRun(database, run);
  const aggregate = executeSqliteQueryTakeFirstSync(
    database,
    query.select((eb) => [
      eb.fn.min<number>("seq").as("firstSeq"),
      eb.fn.max<number>("seq").as("lastSeq"),
      eb.fn
        .sum<number>(
          eb(
            eb.fn.coalesce("event_utf8_bytes", eb.fn<number>("octet_length", ["event_json"])),
            "+",
            1,
          ),
        )
        .as("logicalBytes"),
    ]),
  );
  if (
    aggregate?.firstSeq == null ||
    aggregate.lastSeq !== run.lastSeq ||
    aggregate.logicalBytes == null
  ) {
    throw new Error("Trajectory archive run changed; retry from the current archive listing.");
  }
  const first = executeSqliteQueryTakeFirstSync(
    database,
    query.select("created_at").where("seq", "=", aggregate.firstSeq),
  );
  const last = executeSqliteQueryTakeFirstSync(
    database,
    query.select("created_at").where("seq", "=", run.lastSeq),
  );
  return {
    ...run,
    agentId,
    firstSeq: aggregate.firstSeq,
    firstEventAtMs: first!.created_at,
    lastEventAtMs: last!.created_at,
    logicalBytes: aggregate.logicalBytes,
  };
}

export async function listTrajectoryArchiveRuns(
  input: OpenClawAgentDatabaseOptions & { after?: number; limit?: number },
) {
  const after = input.after ?? 0;
  const limit = input.limit ?? 32;
  if (
    !Number.isSafeInteger(after) ||
    after < 0 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 128
  ) {
    throw new Error(
      "Invalid trajectory archive page; use a nonnegative cursor and a page limit from 1 to 128.",
    );
  }
  const result = withOpenClawAgentDatabaseReadOnly(
    ({ db, path, agentId }) =>
      runSqliteReadSnapshotSync(
        db,
        () => {
          if (isPostgresSqlConnection(db)) {
            throw new Error("Trajectory archive reads require SQLite.");
          }
          const status = readTrajectoryArchiveStatusInDatabase(db, Date.now());
          const runs: TrajectoryArchiveRun[] = [];
          if (status.backfillComplete) {
            const query = indexedArchiveRuns(
              db,
              Math.max(after, status.acknowledgedThrough),
            ).orderBy("archive_cursor");
            for (const row of iterateSqliteQuerySync(db, query)) {
              if (!hasTrajectoryLog(path, row.sessionId)) {
                runs.push(readDescriptor(db, agentId, row));
                if (runs.length === limit) {
                  break;
                }
              }
            }
          }
          return { status: { ...status, runs }, encoding: readSqliteTextEncoding(db) };
        },
        { databaseLabel: path, operationLabel: "trajectory archive list" },
      ),
    input,
  );
  if (!result.found) {
    throw new Error(
      "Trajectory archive database is unavailable; open or upgrade the agent database with its Gateway.",
    );
  }
  const { status, encoding } = result.value;
  if (!status.backfillComplete) {
    return status;
  }
  const logged = (await scanTrajectoryLogs(resolveOpenClawAgentSqlitePath(input), encoding)).filter(
    (row) =>
      row.cursor !== undefined &&
      row.cursor > Math.max(after, status.acknowledgedThrough) &&
      row.cursor <= status.registeredThrough,
  );
  if (!logged.length) {
    return status;
  }
  const owners = withOpenClawAgentDatabaseReadOnly(
    ({ db }) =>
      new Map(
        executeSqliteQuerySync(
          db,
          archiveDb(db)
            .selectFrom("session_windows")
            .select(["session_id", "session_key"])
            .where(
              "session_id",
              "in",
              sqliteStringSet([...new Set(logged.map((row) => row.sessionId))]),
            ),
        ).rows.map((row) => [row.session_id, row.session_key]),
      ),
    input,
  );
  if (!owners.found) {
    throw new Error("Trajectory archive database is unavailable");
  }
  const runs = new Map(status.runs.map((run) => [run.cursor, run]));
  for (const row of logged) {
    const { runId, cursor, completedAtMs } = row;
    const sessionKey = owners.value.get(row.sessionId);
    if (
      runId !== null &&
      cursor !== undefined &&
      sessionKey !== undefined &&
      completedAtMs !== undefined
    ) {
      runs.set(cursor, {
        ...row,
        sessionKey,
        runId,
        cursor,
        completedAtMs,
        agentId: input.agentId,
      });
    }
  }
  return {
    ...status,
    runs: [...runs.values()].toSorted((a, b) => a.cursor - b.cursor).slice(0, limit),
  };
}

export async function readTrajectoryArchiveRun(
  input: OpenClawAgentDatabaseOptions & {
    cursor: number;
    sessionId?: string;
    runId?: string;
    logRange?: TrajectoryLogRange;
  },
) {
  if (!Number.isSafeInteger(input.cursor) || input.cursor < 1) {
    throw new Error("Invalid trajectory archive cursor.");
  }
  const candidate =
    input.sessionId && input.runId
      ? { sessionId: input.sessionId, runId: input.runId, logRange: input.logRange }
      : (
          await listTrajectoryArchiveRuns({ ...input, after: input.cursor - 1, limit: 1 })
        ).runs.find((run) => run.cursor === input.cursor);
  const records: LogRecord[] = [];
  let bytes = -1;
  const selected = new Set<string | null>(candidate ? [candidate.runId] : []);
  const log =
    candidate &&
    (await visitTrajectoryLog(
      trajectoryLogPath(resolveOpenClawAgentSqlitePath(input), candidate.sessionId),
      (_, record) => {
        if (selected.has(record.runId)) {
          bytes += record.bytes;
          if (bytes > TRAJECTORY_RUNTIME_FILE_MAX_BYTES) {
            throw new Error("Trajectory archive run is too large to export");
          }
          records.push(record);
        }
      },
      candidate.logRange,
    ));
  const result = withOpenClawAgentDatabaseReadOnly(
    ({ db, path, agentId }) =>
      runSqliteReadSnapshotSync(
        db,
        () => {
          if (isPostgresSqlConnection(db)) {
            throw new Error("Trajectory archive reads require SQLite.");
          }
          const status = readTrajectoryArchiveStatusInDatabase(db, Date.now());
          if (
            !status.backfillComplete ||
            input.cursor <= status.acknowledgedThrough ||
            input.cursor > status.registeredThrough
          ) {
            return null;
          }
          if (log) {
            const row = trajectoryLogRuns({ ...log, records }).find(
              (item) => item.cursor === input.cursor,
            );
            if (!row || row.runId === null || row.completedAtMs === undefined) {
              return null;
            }
            const owner = executeSqliteQueryTakeFirstSync(
              db,
              archiveDb(db)
                .selectFrom("session_windows")
                .select("session_key")
                .where("session_id", "=", row.sessionId),
            );
            if (!owner) {
              return null;
            }
            const lines = records.map(readLogRecord);
            const run: TrajectoryArchiveRun = {
              sessionKey: owner.session_key,
              ...row,
              logicalBytes:
                readSqliteTextEncoding(db) === "UTF-8"
                  ? row.logicalBytes
                  : lines.reduce((sum, line) => sum + line.length * 2 + 1, 0),
              agentId: input.agentId,
              runId: row.runId,
              cursor: input.cursor,
              completedAtMs: row.completedAtMs,
            };
            return { run, lines };
          }
          const row = executeSqliteQueryTakeFirstSync(
            db,
            indexedArchiveRuns(db, status.acknowledgedThrough).where(
              "archive_cursor",
              "=",
              input.cursor,
            ),
          );
          if (!row || hasTrajectoryLog(path, row.sessionId)) {
            return null;
          }
          const run = readDescriptor(db, agentId, row);
          const events = eventsForRun(db, row);
          assertSqliteJsonlReadBudget(
            db,
            events.select(["event_json", "event_utf8_bytes"]).as("events"),
            TRAJECTORY_RUNTIME_FILE_MAX_BYTES,
            "Trajectory archive run",
          );
          const lines = executeSqliteQuerySync(
            db,
            events
              .select(["event_json", "event_payload", "event_codec", "event_utf8_bytes"])
              .orderBy("seq"),
          ).rows.map(readTrajectoryPayload);
          return { run, lines };
        },
        { databaseLabel: path, operationLabel: "trajectory archive read run" },
      ),
    input,
  );
  if (!result.found) {
    throw new Error(
      "Trajectory archive database is unavailable; open or upgrade the agent database with its Gateway.",
    );
  }
  return result.value;
}
