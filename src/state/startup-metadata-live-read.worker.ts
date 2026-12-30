import { configHealthReadOperations } from "../config/io.health-state.kernel.js";
import { assertStateDatabaseAccessAllowed } from "../infra/gateway-state-owner.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { runWithSqliteCleanup } from "../infra/sqlite-lifecycle-errors.js";
import { hasVerifiedLiveSqliteOwner } from "../infra/sqlite-live-owner.js";
import {
  requiresSqliteRollbackRecoveryInProcess,
  tryInspectSqliteReadOnlyInProcess,
} from "../infra/sqlite-readonly-inspection.js";
import type {
  SqliteReadOnlyOperationContext,
  SqliteReadOnlyOperationExecutionContext,
} from "../infra/sqlite-readonly-operation-types.js";
import {
  isUpdateRunAdmissionReadCommand,
  type UpdateRunAdmissionReadCommand,
} from "../infra/update-run-admission.types.js";
import { pluginMetadataReadOperations } from "../plugins/plugin-metadata-state.read.worker.js";
import { openDoctorStateSchemaReadAdmission } from "./openclaw-state-db-doctor-schema.js";
import {
  admitStateSchemaFacts,
  assertSupportedStateSchemaVersion,
} from "./openclaw-state-db-schema-version.js";
import { encodeOpenClawStateWorkerError } from "./openclaw-state-worker-error.js";

type StartupMetadataRead =
  | UpdateRunAdmissionReadCommand
  | { type: "config.health.read"; input: undefined }
  | {
      type: "plugins.metadata.read";
      input: Parameters<(typeof pluginMetadataReadOperations)["plugins.metadata.read"]>[0];
    };

export const startupMetadataReadOperations = {
  "startupMetadata.rollbackRecoveryRequired": (
    _input: undefined,
    context: SqliteReadOnlyOperationContext,
  ) => requiresSqliteRollbackRecoveryInProcess(context.path),
  "startupMetadata.readCurrent": async (
    command: StartupMetadataRead,
    context: SqliteReadOnlyOperationExecutionContext,
  ) => {
    const readMetadata = isUpdateRunAdmissionReadCommand(command)
      ? await import("../infra/update-run-admission.read.js").then(
          ({ prepareUpdateRunAdmissionRead }) => prepareUpdateRunAdmissionRead(command),
        )
      : command.type === "config.health.read"
        ? (db: EngineConnection) => configHealthReadOperations[command.type](command.input, db)
        : (db: EngineConnection) => pluginMetadataReadOperations[command.type](command.input, db);
    context.assertCurrent();
    assertStateDatabaseAccessAllowed(context.path);
    const inspect = (db: EngineConnection) => {
      let sourceAdmitted = false;
      try {
        const cohortRead =
          command.type === "updateRuns.recoveryAdmission" ||
          command.type === "updateRuns.pluginCohortRecovery";
        const release = cohortRead ? openDoctorStateSchemaReadAdmission(db) : undefined;
        return runWithSqliteCleanup({ release: () => release?.() }, "Current metadata read", () => {
          const schemaContext = cohortRead ? "doctor-maintenance" : "runtime";
          admitStateSchemaFacts(db, context.path, schemaContext);
          assertSupportedStateSchemaVersion(db, context.path, undefined, undefined, schemaContext);
          assertStateDatabaseAccessAllowed(context.path);
          sourceAdmitted = true;
          return { ok: true as const, result: readMetadata(db) };
        });
      } catch (error) {
        const failure = encodeOpenClawStateWorkerError(error, { includeOrdinary: true });
        if (!failure) {
          throw error;
        }
        return { ok: false as const, error: failure, sourceAdmitted };
      }
    };
    if (!hasVerifiedLiveSqliteOwner(context.path)) {
      return undefined;
    }
    return tryInspectSqliteReadOnlyInProcess(context.path, inspect);
  },
};
