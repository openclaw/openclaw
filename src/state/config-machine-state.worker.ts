import { loadOrCreateConfigRevisionKeyInDatabase } from "../gateway/config-revision-key.worker.js";
import { sqlPublicationAnchor } from "../infra/sql-connection.js";
import { deferSqliteWorkerCommitReceipt } from "../infra/sqlite-worker-operation-admission.js";
import { normalizeConfigMachineStateKey } from "./config-machine-state-row.js";
import {
  updateConfigMachineStateInDatabase,
  writeConfigMachineStateInDatabase,
} from "./config-machine-state-write.js";
import {
  decodeShellWrites,
  RESTRICTED_SHELL_WRITES,
  type ShellWriteChange,
} from "./restricted-shell-write.js";
import { authProfileCredentialPublication } from "./user-model-account-authority.js";
import type { WorkerOperations, WorkerWriteOperationContext } from "./worker-operation-registry.js";

export const machineStateOperations = {
  "machineState.restrictedShellWrite": (
    input: ShellWriteChange,
    context: WorkerWriteOperationContext,
  ) =>
    context.write(
      ({ db }) => {
        updateConfigMachineStateInDatabase<unknown>(
          db,
          RESTRICTED_SHELL_WRITES,
          (value) => {
            const writes = decodeShellWrites(value);
            if (
              input.add &&
              input.remove.length &&
              !writes.some((write) => input.remove.includes(write.id))
            ) {
              return value;
            }
            const retained = writes.filter(
              (write) =>
                !input.remove.includes(write.id) &&
                (write.pending ||
                  input.previous?.linked ||
                  write.object !== input.previous?.object) &&
                !(
                  input.add &&
                  !input.add.pending &&
                  !write.pending &&
                  write.location === input.add.location &&
                  write.object === input.add.object
                ),
            );
            if (input.previous?.linked && input.add) {
              for (const write of retained) {
                if (
                  !write.pending &&
                  write.object === input.previous.object &&
                  input.add.object !== write.object
                ) {
                  write.aliased = true;
                }
              }
            }
            if (input.add) {
              retained.push(input.add);
            }
            return retained.length ? retained : undefined;
          },
          Date.now(),
        );
      },
      { operationLabel: "config-machine-state.restricted-shell-write" },
    ),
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
    input: { key: string; value: unknown },
    context: WorkerWriteOperationContext,
  ) => {
    const key = normalizeConfigMachineStateKey(input.key);
    return context.write(
      ({ db }) => {
        if (key !== "authProfiles.store") {
          return writeConfigMachineStateInDatabase(db, key, input.value);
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
        singleStatement: key === "authProfiles.store" ? undefined : true,
      },
    );
  },
};

export type MachineStateWorkerOperations = WorkerOperations<typeof machineStateOperations>;
