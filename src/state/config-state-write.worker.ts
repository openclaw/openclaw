import type { EngineConnection } from "../infra/sql-connection.js";
import { requestSqliteWorkerOperationAdmission } from "../infra/sqlite-worker-operation-admission.js";
import { getSqliteWorkerStateContext } from "../infra/sqlite-worker-state-context.js";
import { runExistingOpenClawStateWriteTransaction } from "./openclaw-state-db-existing-write.js";
import { getOpenClawStateFeatureSchemaSql } from "./openclaw-state-feature-schema.js";
import type { WorkerWriteOperationContext } from "./worker-operation-registry.js";

export function writeConfigState<T>(
  context: WorkerWriteOperationContext,
  table: "config_health_entries" | "config_machine_state" | "diagnostic_events",
  operation: (db: EngineConnection) => T,
  options: { admitted?: true; operationLabel?: string; singleStatement?: true } = {},
): T {
  if (getSqliteWorkerStateContext().configWriteSchema !== "existing") {
    return options.admitted
      ? context.writeAdmitted(({ db }) => operation(db))
      : context.write(({ db }) => operation(db), options);
  }
  if (options.admitted) {
    requestSqliteWorkerOperationAdmission({ stage: "transaction", facts: undefined });
  }
  return runExistingOpenClawStateWriteTransaction(
    ({ db }) => {
      const result = operation(db);
      if (options.admitted) {
        requestSqliteWorkerOperationAdmission({ stage: "commit", facts: undefined });
      }
      return result;
    },
    context.stateOptions(),
    {
      schemaSql: getOpenClawStateFeatureSchemaSql(table),
      operationLabel: options.operationLabel ?? table,
    },
  );
}
