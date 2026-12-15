import { createHash } from "node:crypto";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../infra/sql-connection.js";
import type { DB } from "../state/openclaw-agent-db.generated.js";
import { MIGRATION_SESSION_BATCH } from "./paths.js";
import {
  readTrajectoryArchiveStatusInDatabase,
  TRAJECTORY_SETTLE_MS,
} from "./runtime-archive.sqlite.js";
import type { LogRecord, TrajectoryLog } from "./runtime-log.js";
import { readTrajectoryPayload } from "./runtime-payload.js";

export function readTrajectoryLogSource(database: EngineConnection, sessionId?: string) {
  if (isPostgresSqlConnection(database)) {
    throw new Error("Local trajectory logs require SQLite");
  }
  const db =
    getNodeSqliteKysely<
      Pick<DB, "trajectory_runtime_events" | "trajectory_archive_runs" | "session_windows">
    >(database);
  if (sessionId === undefined) {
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
      sessions,
      ...readTrajectoryArchiveStatusInDatabase(database, Date.now()),
    };
  }
  const window = executeSqliteQueryTakeFirstSync(
    database,
    db.selectFrom("session_windows").where("session_id", "=", sessionId).select("session_id"),
  );
  if (!window) {
    return { kind: "missing" as const };
  }
  const cursors = new Map(
    executeSqliteQuerySync(
      database,
      db.selectFrom("trajectory_archive_runs").where("session_id", "=", sessionId).selectAll(),
    ).rows.map((row) => [row.tail_seq, row]),
  );
  const digest = createHash("sha256");
  const records = executeSqliteQuerySync(
    database,
    db
      .selectFrom("trajectory_runtime_events")
      .where("session_id", "=", sessionId)
      .selectAll()
      .orderBy("seq"),
  ).rows.map((row): LogRecord => {
    const archive = cursors.get(row.seq);
    const line = readTrajectoryPayload(row);
    digest
      .update(JSON.stringify([row.seq, row.run_id, row.created_at]))
      .update(line)
      .update("\n");
    const event: { type?: string } = JSON.parse(line);
    const compressed = row.event_codec === "br" && row.event_payload;
    const multiline = !compressed && line.includes("\n");
    return {
      seq: row.seq,
      runId: row.run_id,
      at: row.created_at,
      observed:
        archive?.ready_at == null ? row.created_at : archive.ready_at - TRAJECTORY_SETTLE_MS,
      cursor: archive?.archive_cursor ?? undefined,
      marker:
        event.type === "session.started" || event.type === "session.ended" ? event.type : undefined,
      bytes: Buffer.byteLength(line) + 1,
      compressed: compressed ? true : undefined,
      escaped: multiline || undefined,
      payload: compressed
        ? Buffer.from(compressed).toString("base64")
        : multiline
          ? JSON.stringify(line)
          : line,
    };
  });
  const log: TrajectoryLog = {
    sessionId,
    records,
    importedDigest: records.length ? digest.digest("hex") : undefined,
  };
  return { kind: "session" as const, log };
}

export function retireTrajectoryLogSource(
  database: EngineConnection,
  sessionId: string,
  through: number,
) {
  const db = getNodeSqliteKysely<Pick<DB, "trajectory_runtime_events">>(database);
  executeSqliteQuerySync(
    database,
    db
      .deleteFrom("trajectory_runtime_events")
      .where("session_id", "=", sessionId)
      .where("seq", "<=", through),
  );
}
