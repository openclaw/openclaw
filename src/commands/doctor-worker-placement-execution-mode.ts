import { sql } from "kysely";
import {
  jsonFirstStringValue,
  jsonNativeFieldsValid,
  jsonSetPath,
} from "../infra/database-engine/json-values.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import type { MigrationMessages } from "../infra/state-migrations.types.js";
import { withExistingOpenClawStateDatabaseArtifactPreservingReadOnlyAsync } from "../state/openclaw-state-db-readonly.js";
import { tableExists } from "../state/openclaw-state-db-schema-helpers.js";
import type { DB as StateDatabase } from "../state/openclaw-state-db.generated.js";
import { runOpenClawStateWriteTransaction } from "../state/openclaw-state-db.js";

type MigrationDatabase = Pick<StateDatabase, "worker_session_placements" | "worker_environments">;

const legacyPlacementMode = sql<boolean>`(execution_mode = 'worker-turn' OR execution_mode IS NULL)`;
const environmentPinnedByClaim = (environmentId: ReturnType<typeof sql.ref>) =>
  sql<boolean>`EXISTS (
    SELECT 1 FROM worker_session_placements AS claimed
    WHERE claimed.environment_id = ${environmentId}
      AND claimed.turn_claim_owner IS NOT NULL
      AND (claimed.execution_mode = 'worker-turn' OR claimed.execution_mode IS NULL)
  )`;
const migratablePlacement = sql<boolean>`(turn_claim_owner IS NULL AND ${legacyPlacementMode} AND (
  environment_id IS NULL OR NOT ${environmentPinnedByClaim(sql.ref("worker_session_placements.environment_id"))}
))`;
type MigrationConnection = Parameters<typeof jsonFirstStringValue>[0];
const executionModePath = sql<string>`${"$.executionMode"}`;
const migratableEnvironment = (db: MigrationConnection) =>
  sql<boolean>`(${jsonFirstStringValue(db, sql.ref("profile_snapshot_json"), ["executionMode"])} = 'worker-turn'
  AND NOT ${environmentPinnedByClaim(sql.ref("worker_environments.environment_id"))})`;

async function countMigratableRows(env: NodeJS.ProcessEnv): Promise<number> {
  const count = await withExistingOpenClawStateDatabaseArtifactPreservingReadOnlyAsync(
    ({ db }) => {
      if (!tableExists(db, "worker_session_placements")) {
        return 0;
      }
      const kysely = getNodeSqliteKysely<MigrationDatabase>(db);
      const placements = executeSqliteQuerySync(
        db,
        kysely
          .selectFrom("worker_session_placements")
          .select((eb) => eb.fn.countAll<number>().as("count"))
          .where(migratablePlacement),
      ).rows[0]!.count;
      const environments = tableExists(db, "worker_environments")
        ? executeSqliteQuerySync(
            db,
            kysely
              .selectFrom("worker_environments")
              .select((eb) => eb.fn.countAll<number>().as("count"))
              .where(migratableEnvironment(db)),
          ).rows[0]!.count
        : 0;
      return Number(placements) + Number(environments);
    },
    { env },
  );
  return count ?? 0;
}

export async function hasWorkerPlacementExecutionModeWork(
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  return (await countMigratableRows(env)) > 0;
}

export async function migrateWorkerPlacementExecutionMode(
  env: NodeJS.ProcessEnv,
): Promise<MigrationMessages> {
  if ((await countMigratableRows(env)) === 0) {
    return { changes: [], warnings: [] };
  }
  const rewritten = runOpenClawStateWriteTransaction(
    ({ db }) => {
      const kysely = getNodeSqliteKysely<MigrationDatabase>(db);
      const update = () =>
        kysely
          .updateTable("worker_session_placements")
          .set({ execution_mode: "remote-exec" })
          .where(migratablePlacement);
      const workerTurn = executeSqliteQuerySync(
        db,
        update().where("execution_mode", "=", "worker-turn"),
      ).numAffectedRows;
      const unset = executeSqliteQuerySync(
        db,
        update().where("execution_mode", "is", null),
      ).numAffectedRows;
      const environments = tableExists(db, "worker_environments")
        ? executeSqliteQuerySync(
            db,
            kysely
              .updateTable("worker_environments")
              .set({
                profile_snapshot_json: jsonSetPath(
                  db,
                  sql.ref("profile_snapshot_json"),
                  executionModePath,
                  sql<string>`${"remote-exec"}`,
                ),
              })
              .where(migratableEnvironment(db)),
          ).numAffectedRows
        : 0;
      const malformed = tableExists(db, "worker_environments")
        ? executeSqliteQuerySync(
            db,
            kysely
              .selectFrom("worker_environments")
              .select((eb) => eb.fn.countAll<number>().as("count"))
              .where(
                sql<boolean>`NOT ${jsonNativeFieldsValid(db, sql.ref("profile_snapshot_json"))}`,
              ),
          ).rows[0]!.count
        : 0;
      return {
        workerTurn: Number(workerTurn),
        unset: Number(unset),
        environments: Number(environments),
        malformed: Number(malformed),
      };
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
      ...(rewritten.environments > 0
        ? [
            `Moved ${rewritten.environments} worker environment profile snapshot(s) from execution mode worker-turn to remote-exec.`,
          ]
        : []),
    ],
    warnings:
      rewritten.malformed > 0
        ? [
            `Left ${rewritten.malformed} worker environment(s) with an unreadable profile snapshot unchanged; reclaim or destroy them from the session placement.`,
          ]
        : [],
  };
}
