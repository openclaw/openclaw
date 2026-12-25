import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import {
  sqliteSessionIdWriteScope,
  withSqliteDatabaseWriteScope,
} from "../../infra/sqlite-database-admission.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";

export type TranscriptReportRunIndex = {
  generation: string;
  replace: boolean;
  runs: { seq: number; runId: string | null }[];
};

const INSERT_BATCH_SIZE = 256;
const reportRunsKysely = (database: Pick<OpenClawAgentDatabase, "db">) =>
  getNodeSqliteKysely<Pick<DB, "transcript_report_runs">>(database.db);

export function readTranscriptReportRunCoverage(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  generation: string,
): { indexedThrough: number | undefined; replace: boolean } {
  const last = executeSqliteQueryTakeFirstSync(
    database.db,
    reportRunsKysely(database)
      .selectFrom("transcript_report_runs")
      .select(["seq", "generation"])
      .where("session_id", "=", sessionId)
      .orderBy("seq", "desc")
      .limit(1),
  );
  if (!last) {
    return { indexedThrough: undefined, replace: false };
  }
  return last.generation === generation
    ? { indexedThrough: last.seq, replace: false }
    : { indexedThrough: undefined, replace: true };
}

export function selectTranscriptReportRunSequences(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  generation: string,
  runId: string,
) {
  return reportRunsKysely(database)
    .selectFrom("transcript_report_runs")
    .select("seq")
    .where("session_id", "=", sessionId)
    .where("run_id", "=", runId)
    .where("generation", "=", generation);
}

export function writeTranscriptReportRunsInTransaction(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  index: TranscriptReportRunIndex,
): void {
  if (isPostgresSqlConnection(database.db)) {
    return;
  }
  const db = reportRunsKysely(database);
  withSqliteDatabaseWriteScope(database.db, [sqliteSessionIdWriteScope(sessionId)], () => {
    if (index.replace) {
      executeSqliteQuerySync(
        database.db,
        db.deleteFrom("transcript_report_runs").where("session_id", "=", sessionId),
      );
    }
    for (let offset = 0; offset < index.runs.length; offset += INSERT_BATCH_SIZE) {
      executeSqliteQuerySync(
        database.db,
        db
          .insertInto("transcript_report_runs")
          .values(
            index.runs.slice(offset, offset + INSERT_BATCH_SIZE).map(({ seq, runId }) => ({
              session_id: sessionId,
              seq,
              generation: index.generation,
              run_id: runId,
            })),
          )
          .onConflict((conflict) =>
            conflict.columns(["session_id", "seq"]).doUpdateSet((eb) => ({
              generation: eb.ref("excluded.generation"),
              run_id: eb.ref("excluded.run_id"),
            })),
          ),
      );
    }
  });
}
