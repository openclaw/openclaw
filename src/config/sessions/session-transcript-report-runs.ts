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
  through: number | undefined;
  runs: { seq: number; runId: string }[];
};

const INSERT_BATCH_SIZE = 256;
const reportRunsKysely = (database: Pick<OpenClawAgentDatabase, "db">) =>
  getNodeSqliteKysely<Pick<DB, "transcript_report_runs" | "transcript_report_run_coverage">>(
    database.db,
  );

export function readTranscriptReportRunCoverage(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  generation: string,
): number | undefined {
  const coverage = executeSqliteQueryTakeFirstSync(
    database.db,
    reportRunsKysely(database)
      .selectFrom("transcript_report_run_coverage")
      .select(["seq", "generation"])
      .where("session_id", "=", sessionId),
  );
  return coverage?.generation === generation ? coverage.seq : undefined;
}

export function selectTranscriptReportRunSequences(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  runId: string,
) {
  return reportRunsKysely(database)
    .selectFrom("transcript_report_runs")
    .select("seq")
    .where("session_id", "=", sessionId)
    .where("run_id", "=", runId);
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
        db.deleteFrom("transcript_report_run_coverage").where("session_id", "=", sessionId),
      );
      executeSqliteQuerySync(
        database.db,
        db.deleteFrom("transcript_report_runs").where("session_id", "=", sessionId),
      );
    }
    if (index.through === undefined) {
      return;
    }
    const runs = index.runs.toSorted((left, right) => left.seq - right.seq);
    for (let offset = 0; offset < runs.length; offset += INSERT_BATCH_SIZE) {
      executeSqliteQuerySync(
        database.db,
        db
          .insertInto("transcript_report_runs")
          .values(
            runs.slice(offset, offset + INSERT_BATCH_SIZE).map(({ seq, runId }) => ({
              session_id: sessionId,
              seq,
              run_id: runId,
            })),
          )
          .onConflict((conflict) =>
            conflict
              .columns(["session_id", "seq"])
              .doUpdateSet((eb) => ({ run_id: eb.ref("excluded.run_id") })),
          ),
      );
    }
    executeSqliteQuerySync(
      database.db,
      db
        .insertInto("transcript_report_run_coverage")
        .values({ session_id: sessionId, seq: index.through, generation: index.generation })
        .onConflict((conflict) =>
          conflict.column("session_id").doUpdateSet((eb) => ({
            seq: eb.ref("excluded.seq"),
            generation: eb.ref("excluded.generation"),
          })),
        ),
    );
  });
}
