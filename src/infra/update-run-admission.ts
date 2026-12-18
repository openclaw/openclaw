import { ensureStatePostgresFragment, isStatePostgres } from "../state/openclaw-state-db-engine.js";
import { runExistingOpenClawStateWriteTransaction } from "../state/openclaw-state-db-existing-write.js";
import { hasOrphanTaskDeliveryRows } from "../state/openclaw-state-db-task-delivery-recovery-preservation.js";
import {
  runOpenClawStateWriteTransaction,
  withOpenClawStateStartupMigrationCheckpointDatabase,
} from "../state/openclaw-state-db.js";
import { isOpenClawStateWriteContentionError } from "../state/openclaw-state-ownership.js";
import { formatErrorMessage } from "./errors.js";
import type { EngineConnection } from "./sql-connection.js";
import { isPostgresSqlConnection } from "./sql-connection.js";
import type { UpdateRunLedgerOptions } from "./update-run-codec.js";
import { withUpdateRunRead } from "./update-run-read-admission.js";
import { updateRunLedgerSchema, updateRunSchemaCompatibility } from "./update-run-write.js";

export class UpdateRunAdmissionBusyError extends Error {
  readonly reason = "update-ledger-busy";
}

export function runUpdateRunAdmission<T>(
  operation: (db: EngineConnection, recoveryChanges: string[]) => T,
  options: UpdateRunLedgerOptions,
  recoverTaskDeliveryOrphans: boolean,
  assertCurrent?: (stage: "transaction" | "commit") => void,
): T {
  if (options.database) {
    throw new Error("Update run admission requires its own writable connection");
  }
  const admitted = (db: EngineConnection, recoveryChanges: string[]) => {
    const result = operation(db, recoveryChanges);
    assertCurrent?.("commit");
    return result;
  };
  const inspection = withUpdateRunRead(
    ({ db }) => ({ repairable: !isPostgresSqlConnection(db) && hasOrphanTaskDeliveryRows(db) }),
    options,
  );
  assertCurrent?.("transaction");
  const orphanHint =
    "Update history has orphaned task delivery rows. Run openclaw doctor --fix before retrying.";
  if (inspection) {
    if (inspection.repairable && !recoverTaskDeliveryOrphans) {
      throw new Error(orphanHint);
    }
    try {
      return runExistingOpenClawStateWriteTransaction(
        ({ db, recoveryChanges }) => admitted(db, recoveryChanges),
        options,
        {
          schemaSql: updateRunLedgerSchema,
          schemaCompatibility: updateRunSchemaCompatibility,
          operationLabel: "update.run",
          busyTimeoutMs: options.busyTimeoutMs,
          initializeAdditiveSchema: true,
          ...(inspection.repairable ? { recoverTaskDeliveryOrphans: true } : {}),
        },
      );
    } catch (error) {
      if (inspection.repairable) {
        throw new Error(
          `${orphanHint} Update admission could not recover them: ${formatErrorMessage(error)}`,
          { cause: error },
        );
      }
      if (isOpenClawStateWriteContentionError(error)) {
        throw new UpdateRunAdmissionBusyError(
          "Update history is busy. Admission was deferred; previous history is unchanged. Retry `openclaw update` after the current database writer finishes.",
          { cause: error },
        );
      }
      throw error;
    }
  }
  if (isStatePostgres()) {
    return withOpenClawStateStartupMigrationCheckpointDatabase((db) => {
      if (!isPostgresSqlConnection(db)) {
        throw new Error("PostgreSQL update admission requires its selected engine");
      }
      ensureStatePostgresFragment(db, "update_runs");
      return admitted(db, []);
    }, options);
  }
  return runOpenClawStateWriteTransaction(
    ({ db }) => {
      db.exec(updateRunLedgerSchema); // sqlite-allow-raw -- Canonical first-use ledger DDL in its write transaction.
      return admitted(db, []);
    },
    options,
    { operationLabel: "update.run" },
  );
}
