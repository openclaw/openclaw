import {
  createSqliteWorkerOperationAdmission,
  observeSqliteWorkerCommittedFacts,
} from "../infra/sqlite-worker-operation-admission.js";
import { createDeferredCore } from "../shared/deferred.js";
import { normalizeConfigMachineStateKey } from "./config-machine-state-row.js";
import type { OpenClawStateDatabaseOptions } from "./openclaw-state-db-contract.js";
import {
  executeExistingOpenClawStateRead,
  withArtifactPreservingStateReads,
} from "./openclaw-state-db-readonly.js";
import { captureOpenClawStateWorkerContext } from "./openclaw-state-worker-context.js";
import { createAuthProfileCredentialWriteAdmission } from "./user-model-account-authority.js";

export async function readConfigMachineStateAsync<T>(
  key: string,
  options: OpenClawStateDatabaseOptions = {},
  behavior: { artifactPreservingReadOnly?: boolean } = {},
): Promise<T | undefined> {
  const read = () =>
    executeExistingOpenClawStateRead(options, { type: "machineState.read", input: { key } });
  const result = await (behavior.artifactPreservingReadOnly
    ? withArtifactPreservingStateReads(read)
    : read());
  if (!result) {
    return undefined;
  }
  // SAFETY: Each key's owner defines its persisted JSON shape.
  return result.row ? (JSON.parse(result.row.value_json) as T) : undefined;
}

export async function readVoiceWakeMachineState(
  key: "voicewake.triggers" | "voicewake.routing",
  options: OpenClawStateDatabaseOptions = {},
): Promise<{ value: unknown; updatedAtMs: number } | undefined> {
  const result = await executeExistingOpenClawStateRead(options, { type: key });
  if (!result) {
    return undefined;
  }
  return result.row
    ? { value: JSON.parse(result.row.value_json) as unknown, updatedAtMs: result.row.updated_at_ms }
    : undefined;
}

export async function writeConfigMachineStateAsync(
  key: string,
  value: unknown,
  options: OpenClawStateDatabaseOptions = {},
  authority?: {
    signal: AbortSignal;
    assertCurrent: () => void;
    onCommitting?: (result: Promise<boolean | undefined>) => void;
  },
): Promise<number> {
  authority?.assertCurrent();
  const { runOpenClawStateWorkerOperation } = await import("./openclaw-state-worker-store.js");
  const stateKey = normalizeConfigMachineStateKey(key);
  const context = captureOpenClawStateWorkerContext(options);
  if (authority && stateKey !== "authProfiles.store") {
    const decision = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    const abort = () => {
      Atomics.compareExchange(decision, 0, 0, -1);
    };
    authority.signal.addEventListener("abort", abort, { once: true });
    try {
      return await runOpenClawStateWorkerOperation(
        context,
        (scope) =>
          scope.execute({
            type: "machineState.write",
            input: { key: stateKey, value, guarded: true },
          }),
        {
          ...authority,
          createAdmission(operation) {
            const result = createDeferredCore<boolean | undefined>();
            const admission = createSqliteWorkerOperationAdmission((request, grant) => {
              if (request.stage !== "commit") {
                throw new Error("Unexpected machine state admission");
              }
              grant(() => {
                authority.assertCurrent();
                authority.signal.throwIfAborted();
                authority.onCommitting?.(result.promise);
              });
            }, decision.buffer);
            observeSqliteWorkerCommittedFacts(admission, () => result.resolve(true));
            void operation.settled.then((outcome) =>
              result.resolve(
                admission.committed ? true : outcome.kind === "unknown" ? undefined : false,
              ),
            );
            return { admission, nativeLocations: [context.admission.databasePath] };
          },
        },
      );
    } finally {
      authority.signal.removeEventListener("abort", abort);
    }
  }
  return runOpenClawStateWorkerOperation(
    context,
    (scope) => scope.execute({ type: "machineState.write", input: { key: stateKey, value } }),
    stateKey === "authProfiles.store"
      ? { ...authority, createAdmission: createAuthProfileCredentialWriteAdmission(context) }
      : authority,
  );
}
