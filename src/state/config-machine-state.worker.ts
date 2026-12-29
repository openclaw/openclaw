import { loadOrCreateConfigRevisionKeyInDatabase } from "../gateway/config-revision-key.worker.js";
import { sqlPublicationAnchor } from "../infra/sql-connection.js";
import { stageSqliteTransactionState } from "../infra/sqlite-post-commit.js";
import {
  deferSqliteWorkerCommitReceipt,
  requestSqliteWorkerOperationAdmission,
  takeSqliteWorkerOperationAdmissionAttachment,
} from "../infra/sqlite-worker-operation-admission.js";
import { normalizeConfigMachineStateKey } from "./config-machine-state-row.js";
import { writeConfigMachineStateInDatabase } from "./config-machine-state-write.js";
import { authProfileCredentialPublication } from "./user-model-account-authority.js";
import type { WorkerOperations, WorkerWriteOperationContext } from "./worker-operation-registry.js";

export const machineStateOperations = {
  "machineState.configRevisionKey": (
    input: { candidateKey: Uint8Array },
    context: WorkerWriteOperationContext,
  ) =>
    loadOrCreateConfigRevisionKeyInDatabase(
      context.open(),
      input.candidateKey,
      context.stateOptions(),
    ),
  "machineState.write": (
    input: { key: string; value: unknown; guarded?: boolean },
    context: WorkerWriteOperationContext,
  ) => {
    const key = normalizeConfigMachineStateKey(input.key);
    return context.write(
      ({ db }) => {
        if (key !== "authProfiles.store") {
          const result = writeConfigMachineStateInDatabase(db, key, input.value);
          if (input.guarded) {
            const buffer = takeSqliteWorkerOperationAdmissionAttachment();
            if (!(buffer instanceof SharedArrayBuffer)) {
              throw new Error("Missing machine state commit decision");
            }
            const decision = new Int32Array(buffer);
            deferSqliteWorkerCommitReceipt(sqlPublicationAnchor(db), true);
            stageSqliteTransactionState(db, {
              prepareCommit() {
                requestSqliteWorkerOperationAdmission({ stage: "commit", facts: undefined });
                if (Atomics.compareExchange(decision, 0, 0, 1) !== 0) {
                  throw new Error("Machine state write cancelled");
                }
              },
              commit() {},
            });
          }
          return result;
        }
        const { result, receipt } = authProfileCredentialPublication.capture(
          sqlPublicationAnchor(db),
          () => writeConfigMachineStateInDatabase(db, key, input.value),
        );
        deferSqliteWorkerCommitReceipt(sqlPublicationAnchor(db), {
          authCredentials: authProfileCredentialPublication.bound(receipt),
        });
        return result;
      },
      {
        operationLabel: "config-machine-state.write",
        singleStatement: key === "authProfiles.store" || input.guarded ? undefined : true,
      },
    );
  },
};

export type MachineStateWorkerOperations = WorkerOperations<typeof machineStateOperations>;
