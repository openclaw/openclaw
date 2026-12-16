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
const UNSETTLED_ENVIRONMENT_STATES = ["requested", "provisioning"] as const;
const environmentHeld = (environmentId: ReturnType<typeof sql.ref>, hasEnvironments: boolean) =>
  hasEnvironments
    ? sql<boolean>`(${environmentPinnedByClaim(environmentId)} OR EXISTS (
    SELECT 1 FROM worker_environments AS pending
    WHERE pending.environment_id = ${environmentId}
      AND pending.state IN (${sql.join(UNSETTLED_ENVIRONMENT_STATES)})
  ))`
    : environmentPinnedByClaim(environmentId);
const migratablePlacement = (hasEnvironments: boolean) =>
  sql<boolean>`(turn_claim_owner IS NULL AND ${legacyPlacementMode} AND (
  environment_id IS NULL OR NOT ${environmentHeld(sql.ref("worker_session_placements.environment_id"), hasEnvironments)}
))`;
type MigrationConnection = Parameters<typeof jsonFirstStringValue>[0];
const executionModePath = sql<string>`${"$.executionMode"}`;
const migratableEnvironment = (db: MigrationConnection) =>
  sql<boolean>`(${jsonFirstStringValue(db, sql.ref("profile_snapshot_json"), ["executionMode"])} = 'worker-turn'
  AND state NOT IN (${sql.join(UNSETTLED_ENVIRONMENT_STATES)})
  AND NOT ${environmentPinnedByClaim(sql.ref("worker_environments.environment_id"))})`;
const malformedEnvironment = (db: MigrationConnection) =>
  sql<boolean>`NOT ${jsonNativeFieldsValid(db, sql.ref("profile_snapshot_json"))}`;

async function inspectRows(env: NodeJS.ProcessEnv): Promise<{ work: number; malformed: number }> {
  const counts = await withExistingOpenClawStateDatabaseArtifactPreservingReadOnlyAsync(
    ({ db }) => {
      if (!tableExists(db, "worker_session_placements")) {
        return { work: 0, malformed: 0 };
      }
      const hasEnvironments = tableExists(db, "worker_environments");
      const kysely = getNodeSqliteKysely<MigrationDatabase>(db);
      const placements = executeSqliteQuerySync(
        db,
        kysely
          .selectFrom("worker_session_placements")
          .select((eb) => eb.fn.countAll<number>().as("count"))
          .where(migratablePlacement(hasEnvironments)),
      ).rows[0]!.count;
      const environmentCount = (predicate: ReturnType<typeof malformedEnvironment>) =>
        hasEnvironments
          ? Number(
              executeSqliteQuerySync(
                db,
                kysely
                  .selectFrom("worker_environments")
                  .select((eb) => eb.fn.countAll<number>().as("count"))
                  .where(predicate),
              ).rows[0]!.count,
            )
          : 0;
      return {
        work: Number(placements) + environmentCount(migratableEnvironment(db)),
        malformed: environmentCount(malformedEnvironment(db)),
      };
    },
    { env },
  );
  return counts ?? { work: 0, malformed: 0 };
}

function withMalformedWarnings(changes: string[], malformed: number): MigrationMessages {
  return malformed > 0
    ? {
        changes,
        warnings: [
          `Left ${malformed} worker environment(s) with an unreadable profile snapshot unchanged; reclaim or destroy them from the session placement.`,
        ],
        warningDisposition: "recoverable",
      }
    : { changes, warnings: [] };
}

export async function hasWorkerPlacementExecutionModeWork(
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  return (await inspectRows(env)).work > 0;
}

export async function migrateWorkerPlacementExecutionMode(
  env: NodeJS.ProcessEnv,
): Promise<MigrationMessages> {
  const inspected = await inspectRows(env);
  if (inspected.work === 0) {
    return withMalformedWarnings([], inspected.malformed);
  }
  const rewritten = runOpenClawStateWriteTransaction(
    ({ db }) => {
      const kysely = getNodeSqliteKysely<MigrationDatabase>(db);
      const hasEnvironments = tableExists(db, "worker_environments");
      const update = () =>
        kysely
          .updateTable("worker_session_placements")
          .set({ execution_mode: "remote-exec" })
          .where(migratablePlacement(hasEnvironments));
      const workerTurn = executeSqliteQuerySync(
        db,
        update().where("execution_mode", "=", "worker-turn"),
      ).numAffectedRows;
      const unset = executeSqliteQuerySync(
        db,
        update().where("execution_mode", "is", null),
      ).numAffectedRows;
      const environments = hasEnvironments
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
      return {
        workerTurn: Number(workerTurn),
        unset: Number(unset),
        environments: Number(environments),
      };
    },
    { env },
    { operationLabel: "doctor.worker-placement-execution-mode" },
  );
  return withMalformedWarnings(
    [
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
    inspected.malformed,
  );
}
