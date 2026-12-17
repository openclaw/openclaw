import { expressionBuilder, type Expression, type ExpressionBuilder, type SqlBool } from "kysely";
import {
  jsonFirstStringValue,
  jsonNativeFieldsValid,
  jsonSetPath,
} from "../infra/database-engine/json-values.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { normalizeSqliteNumber } from "../infra/sqlite-number.js";
import type { MigrationMessages } from "../infra/state-migrations.types.js";
import { withExistingOpenClawStateDatabaseArtifactPreservingReadOnlyAsync } from "../state/openclaw-state-db-readonly.js";
import { tableExists } from "../state/openclaw-state-db-schema-helpers.js";
import type { DB as StateDatabase } from "../state/openclaw-state-db.generated.js";
import { runOpenClawStateWriteTransaction } from "../state/openclaw-state-db.js";

type MigrationDatabase = Pick<StateDatabase, "worker_session_placements" | "worker_environments">;
type PlacementBuilder = ExpressionBuilder<MigrationDatabase, "worker_session_placements">;
type EnvironmentBuilder = ExpressionBuilder<MigrationDatabase, "worker_environments">;
type EnvironmentPredicate = (eb: EnvironmentBuilder) => Expression<SqlBool>;
type MigrationConnection = Parameters<typeof jsonFirstStringValue>[0];

const LEGACY_EXECUTION_MODE = "worker-turn";
const UNSETTLED_ENVIRONMENT_STATES = ["requested", "provisioning"];

function environmentPinnedByClaim(environmentId: Expression<string | null>): Expression<SqlBool> {
  const eb = expressionBuilder<MigrationDatabase>();
  return eb.exists(
    eb
      .selectFrom("worker_session_placements as claimed")
      .select((inner) => inner.lit(1).as("one"))
      .where("claimed.environment_id", "=", environmentId)
      .where("claimed.turn_claim_owner", "is not", null)
      .where((inner) =>
        inner.or([
          inner("claimed.execution_mode", "=", LEGACY_EXECUTION_MODE),
          inner("claimed.execution_mode", "is", null),
        ]),
      ),
  );
}

function environmentHeld(
  environmentId: Expression<string | null>,
  hasEnvironments: boolean,
): Expression<SqlBool> {
  const pinned = environmentPinnedByClaim(environmentId);
  if (!hasEnvironments) {
    return pinned;
  }
  const eb = expressionBuilder<MigrationDatabase>();
  return eb.or([
    pinned,
    eb.exists(
      eb
        .selectFrom("worker_environments as pending")
        .select((inner) => inner.lit(1).as("one"))
        .where("pending.environment_id", "=", environmentId)
        .where("pending.state", "in", UNSETTLED_ENVIRONMENT_STATES),
    ),
  ]);
}

const migratablePlacement = (hasEnvironments: boolean) => (eb: PlacementBuilder) =>
  eb.and([
    eb("turn_claim_owner", "is", null),
    eb.or([eb("execution_mode", "=", LEGACY_EXECUTION_MODE), eb("execution_mode", "is", null)]),
    eb.or([
      eb("environment_id", "is", null),
      eb.not(environmentHeld(eb.ref("worker_session_placements.environment_id"), hasEnvironments)),
    ]),
  ]);

const migratableEnvironment =
  (db: MigrationConnection): EnvironmentPredicate =>
  (eb) =>
    eb.and([
      eb(
        jsonFirstStringValue(db, eb.ref("profile_snapshot_json"), ["executionMode"]),
        "=",
        LEGACY_EXECUTION_MODE,
      ),
      eb("state", "not in", UNSETTLED_ENVIRONMENT_STATES),
      eb.not(environmentPinnedByClaim(eb.ref("worker_environments.environment_id"))),
    ]);

const malformedEnvironment =
  (db: MigrationConnection): EnvironmentPredicate =>
  (eb) =>
    eb.not(jsonNativeFieldsValid(db, eb.ref("profile_snapshot_json")));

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
          .select((eb) => eb.fn.countAll<number | bigint>().as("count"))
          .where(migratablePlacement(hasEnvironments)),
      ).rows[0]!.count;
      const environmentCount = (predicate: EnvironmentPredicate) =>
        hasEnvironments
          ? (normalizeSqliteNumber(
              executeSqliteQuerySync(
                db,
                kysely
                  .selectFrom("worker_environments")
                  .select((eb) => eb.fn.countAll<number | bigint>().as("count"))
                  .where(predicate),
              ).rows[0]!.count,
            ) ?? 0)
          : 0;
      return {
        work:
          (normalizeSqliteNumber(placements) ?? 0) + environmentCount(migratableEnvironment(db)),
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
              .set((eb) => ({
                profile_snapshot_json: jsonSetPath(
                  db,
                  eb.ref("profile_snapshot_json"),
                  eb.val("$.executionMode"),
                  eb.val("remote-exec"),
                ),
              }))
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
