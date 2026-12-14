import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import type { MigrationMessages } from "../infra/state-migrations.types.js";
import { withExistingOpenClawStateDatabaseArtifactPreservingReadOnlyAsync } from "../state/openclaw-state-db-readonly.js";
import { tableExists } from "../state/openclaw-state-db-schema-helpers.js";
import type { DB as StateDatabase } from "../state/openclaw-state-db.generated.js";
import { runOpenClawStateWriteTransaction } from "../state/openclaw-state-db.js";

type PlacementDatabase = Pick<StateDatabase, "worker_session_placements">;

async function countUnclaimedWorkerTurnPlacements(env: NodeJS.ProcessEnv): Promise<number> {
  const count = await withExistingOpenClawStateDatabaseArtifactPreservingReadOnlyAsync(
    ({ db }) => {
      if (!tableExists(db, "worker_session_placements")) {
        return 0;
      }
      return executeSqliteQuerySync(
        db,
        getNodeSqliteKysely<PlacementDatabase>(db)
          .selectFrom("worker_session_placements")
          .select((eb) => eb.fn.countAll<number>().as("count"))
          .where("turn_claim_owner", "is", null)
          .where((eb) =>
            eb.or([eb("execution_mode", "=", "worker-turn"), eb("execution_mode", "is", null)]),
          ),
      ).rows[0]!.count;
    },
    { env },
  );
  return Number(count ?? 0);
}

export async function hasWorkerPlacementExecutionModeWork(
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  return (await countUnclaimedWorkerTurnPlacements(env)) > 0;
}

export async function migrateWorkerPlacementExecutionMode(
  env: NodeJS.ProcessEnv,
): Promise<MigrationMessages> {
  if ((await countUnclaimedWorkerTurnPlacements(env)) === 0) {
    return { changes: [], warnings: [] };
  }
  const rewritten = runOpenClawStateWriteTransaction(
    ({ db }) => {
      const update = () =>
        getNodeSqliteKysely<PlacementDatabase>(db)
          .updateTable("worker_session_placements")
          .set({ execution_mode: "remote-exec" })
          .where("turn_claim_owner", "is", null);
      const workerTurn = executeSqliteQuerySync(
        db,
        update().where("execution_mode", "=", "worker-turn"),
      ).numAffectedRows;
      const unset = executeSqliteQuerySync(
        db,
        update().where("execution_mode", "is", null),
      ).numAffectedRows;
      return { workerTurn: Number(workerTurn), unset: Number(unset) };
    },
    { env },
    { operationLabel: "doctor.worker-placement-execution-mode" },
  );
  return {
    changes: [
      ...(rewritten.workerTurn > 0
        ? [
            `Moved ${rewritten.workerTurn} unclaimed worker session placement(s) from execution_mode worker-turn to remote-exec.`,
          ]
        : []),
      ...(rewritten.unset > 0
        ? [
            `Moved ${rewritten.unset} unclaimed worker session placement(s) without an execution_mode to remote-exec.`,
          ]
        : []),
    ],
    warnings: [],
  };
}
