import type { EngineConnection } from "./sql-connection.js";
import { runSqliteReadSnapshotSync } from "./sqlite-transaction.js";
import { readActiveUpdateRun, readLatestUpdateRun } from "./update-run-read.kernel.js";

export function readUpdateRunStatusSnapshot(db: EngineConnection) {
  return {
    type: "updateRuns.status" as const,
    status: runSqliteReadSnapshotSync(db, () => ({
      activeRun: readActiveUpdateRun(db),
      lastRun: readLatestUpdateRun(db),
    })),
  };
}
