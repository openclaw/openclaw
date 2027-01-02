import { readdir } from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
} from "../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../infra/sql-connection.js";
import { withSqliteDatabaseWriteScope } from "../infra/sqlite-database-admission.js";
import { readSqliteTextEncoding } from "../infra/sqlite-schema-admission.js";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import { resolveDatabasePathKeyAsync } from "../infra/sqlite-worker-identity.js";
import type { DB } from "../state/openclaw-agent-db.generated.js";
import {
  readTrajectoryArchiveStatusInDatabase,
  TRAJECTORY_SETTLE_MS,
} from "./runtime-archive.sqlite.js";
import {
  decodeLogBrotli,
  encodeLogBrotli,
  readLogRecord,
  readTrajectoryLog,
  MIGRATION_SESSION_BATCH,
  trajectoryLogFiles,
  type LogRecord,
  type TrajectoryLog,
} from "./runtime-log.js";
import { createTrajectoryImportDigest } from "./runtime-payload.js";

function requireTrajectorySqlite(database: EngineConnection) {
  if (isPostgresSqlConnection(database)) {
    throw new Error("Local trajectory logs require SQLite");
  }
  return database;
}

export function readTrajectoryLogSource(connection: EngineConnection, sessionId?: string) {
  const database = requireTrajectorySqlite(connection);
  if (sessionId === undefined) {
    const db = getNodeSqliteKysely<Pick<DB, "trajectory_runtime_events">>(database);
    const sessions = executeSqliteQuerySync(
      database,
      db
        .selectFrom("trajectory_runtime_events")
        .select("session_id")
        .distinct()
        .limit(MIGRATION_SESSION_BATCH + 1),
    ).rows.map((row) => row.session_id);
    return {
      kind: "inventory" as const,
      encoding: readSqliteTextEncoding(database),
      sessions,
      ...readTrajectoryArchiveStatusInDatabase(database, Date.now()),
    };
  }
  const records: LogRecord[] = [];
  const source = scanTrajectorySource(database, sessionId, records);
  if (!source) {
    return { kind: "missing" as const };
  }
  const log: TrajectoryLog = { sessionId, records, importedDigest: source.importedDigest };
  return { kind: "session" as const, log };
}

function scanTrajectorySource(database: DatabaseSync, sessionId: string, records?: LogRecord[]) {
  const db =
    getNodeSqliteKysely<
      Pick<DB, "trajectory_runtime_events" | "trajectory_archive_runs" | "session_windows">
    >(database);
  const window = executeSqliteQueryTakeFirstSync(
    database,
    db.selectFrom("session_windows").where("session_id", "=", sessionId).select("session_id"),
  );
  if (!window) {
    return undefined;
  }
  const cursors = records
    ? new Map(
        executeSqliteQuerySync(
          database,
          db.selectFrom("trajectory_archive_runs").where("session_id", "=", sessionId).selectAll(),
        ).rows.map((row) => [row.tail_seq, row]),
      )
    : undefined;
  const digest = createTrajectoryImportDigest();
  const rows = iterateSqliteQuerySync(
    database,
    db
      .selectFrom("trajectory_runtime_events")
      .where("session_id", "=", sessionId)
      .selectAll()
      .orderBy("seq"),
  );
  for (const row of rows) {
    const line = digest.add(row);
    const event: { type?: string } = JSON.parse(line);
    const marker =
      event.type === "session.started" || event.type === "session.ended" ? event.type : undefined;
    if (!records) {
      continue;
    }
    const archive = cursors?.get(row.seq);
    const compressed = row.event_codec === "br" && row.event_payload;
    const multiline = !compressed && line.includes("\n");
    records.push({
      seq: row.seq,
      runId: row.run_id,
      at: row.created_at,
      observed:
        archive?.ready_at == null ? row.created_at : archive.ready_at - TRAJECTORY_SETTLE_MS,
      cursor: archive?.archive_cursor ?? undefined,
      completedAtMs: archive?.completed_at ?? undefined,
      marker,
      bytes: Buffer.byteLength(line) + 1,
      compressed: compressed ? "br" : undefined,
      escaped: multiline || undefined,
      payload: compressed ? encodeLogBrotli(compressed) : multiline ? JSON.stringify(line) : line,
    });
  }
  return { importedDigest: digest.finish() };
}

export function retireTrajectoryLogSource(
  database: EngineConnection,
  sessionId: string,
  digest: string,
) {
  const current = scanTrajectorySource(requireTrajectorySqlite(database), sessionId);
  if (!current || current.importedDigest !== digest) {
    throw new Error("The trajectory source does not match the imported events");
  }
  const db = getNodeSqliteKysely<Pick<DB, "trajectory_runtime_events">>(database);
  withSqliteDatabaseWriteScope(database, [], () =>
    executeSqliteQuerySync(
      database,
      db.deleteFrom("trajectory_runtime_events").where("session_id", "=", sessionId),
    ),
  );
}

export async function embedTrajectoryLogsInSnapshot(
  database: DatabaseSync,
  sourcePath: string,
  trajectoryDirectory?: string,
) {
  const files = trajectoryDirectory
    ? (await readdir(trajectoryDirectory))
        .filter((name) => /^[a-f0-9]{64}\.log$/.test(name))
        .toSorted()
        .map((name) => path.join(trajectoryDirectory, name))
    : await trajectoryLogFiles(await resolveDatabasePathKeyAsync(sourcePath));
  if (!files.length) {
    return;
  }
  const { trajectoryLogRuns } = await import("./runtime-log-store.js");
  const db =
    getNodeSqliteKysely<Pick<DB, "trajectory_runtime_events" | "trajectory_archive_runs">>(
      database,
    );
  const { registeredThrough } = readTrajectoryArchiveStatusInDatabase(database, Date.now());
  const utf8 = readSqliteTextEncoding(database) === "UTF-8";
  for (const file of files) {
    const log = await readTrajectoryLog(file);
    if (!log) {
      continue;
    }
    const sessionId = log.sessionId;
    const legacy = scanTrajectorySource(database, sessionId);
    if (!legacy) {
      continue;
    }
    if (legacy.importedDigest !== undefined && log.importedDigest !== legacy.importedDigest) {
      throw new Error("Trajectory log conflicts with the snapshot's existing events");
    }
    runSqliteImmediateTransactionSync(database, () => {
      executeSqliteQuerySync(
        database,
        db.deleteFrom("trajectory_archive_runs").where("session_id", "=", sessionId),
      );
      executeSqliteQuerySync(
        database,
        db.deleteFrom("trajectory_runtime_events").where("session_id", "=", sessionId),
      );
      for (let offset = 0; offset < log.records.length; offset += 32) {
        const records = log.records.slice(offset, offset + 32).map((record) => ({
          session_id: sessionId,
          seq: record.seq,
          run_id: record.runId,
          created_at: record.at,
          event_json: utf8 && record.compressed ? "" : readLogRecord(record),
          event_payload: utf8 && record.compressed ? decodeLogBrotli(record) : null,
          event_codec: utf8 && record.compressed ? "br" : null,
          event_utf8_bytes: utf8 ? record.bytes - 1 : null,
        }));
        executeSqliteQuerySync(
          database,
          db.insertInto("trajectory_runtime_events").values(records),
        );
      }
      for (const run of trajectoryLogRuns(log)) {
        if (run.runId === null || run.completedAtMs === undefined) {
          continue;
        }
        executeSqliteQuerySync(
          database,
          db.insertInto("trajectory_archive_runs").values({
            session_id: sessionId,
            run_id: run.runId,
            tail_seq: run.lastSeq,
            completed_at: run.completedAtMs,
            ready_at: run.readyAt,
            archive_cursor:
              run.cursor !== undefined && run.cursor <= registeredThrough ? run.cursor : null,
          }),
        );
      }
    });
  }
}
