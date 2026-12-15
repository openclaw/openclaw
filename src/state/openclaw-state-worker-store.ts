import { AsyncLocalStorage } from "node:async_hooks";
import type { DatabasePathIdentity } from "../infra/sqlite-worker-identity.js";
import type { SqliteWorkerStateContext } from "../infra/sqlite-worker-state-context.js";
import { runPluginSharedStateWork } from "../plugins/plugin-shared-state-admission.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  getOpenClawStateDatabaseTerminalFailureAsync,
  recordOpenClawStateDatabaseOpenFailure,
  openClawStateDatabaseCache,
} from "./openclaw-state-db-cache.js";
import { findOpenClawStateDatabaseFailure } from "./openclaw-state-db-failure.js";
import type { OpenClawDatabaseMaintenanceScope } from "./openclaw-state-maintenance-context.js";
import type { OpenClawStateWorkerContext } from "./openclaw-state-worker-context.types.js";
import type {
  OpenClawStateWorkerOperations,
  OpenClawStateWorkerOperationOptions as OperationOptions,
} from "./openclaw-state-worker-contract.js";
import { hydrateOpenClawStateWorkerError } from "./openclaw-state-worker-error.js";
import {
  retainOpenClawStateWorkerLease,
  type OpenClawStateWorkerLease,
} from "./openclaw-state-worker-lease.js";
import {
  runWithCapturedWorkerContext,
  runWithOpenClawStateWorkerStore,
} from "./openclaw-state-worker-operation.js";
import { getOpenClawStateWorkerOwner as owner } from "./openclaw-state-worker-owner.js";
import type { DomainScope } from "./openclaw-state-worker-store.types.js";

export type { OpenClawStateWorkerLease } from "./openclaw-state-worker-lease.js";

const configWriteSchema = resolveGlobalSingleton(
  Symbol.for("openclaw.configWriteSchema"),
  () => new AsyncLocalStorage<"existing">(),
);

export function withExistingConfigWriteSchema<T>(operation: () => T): T {
  return configWriteSchema.run("existing", operation);
}

export function openOpenClawStateWorkerCleanupStore(
  databasePath: string,
  context: SqliteWorkerStateContext,
  assertOwned: () => void,
  identity: DatabasePathIdentity,
  maintenanceScope?: OpenClawDatabaseMaintenanceScope,
) {
  return owner().openCleanup(databasePath, context, assertOwned, identity, maintenanceScope);
}

export async function executeOpenClawStateWorker<Key extends keyof OpenClawStateWorkerOperations>(
  context: OpenClawStateWorkerContext,
  command: { type: Key; input: OpenClawStateWorkerOperations[Key]["input"] },
): Promise<OpenClawStateWorkerOperations[Key]["output"]> {
  const result = await runOpenClawStateWorkerOperation(context, (scope) => scope.execute(command));
  context.admission.assertCurrent();
  return result;
}

export function createOpenClawStateWorkerLease(
  context: OpenClawStateWorkerContext,
  finalize?: (scope: DomainScope) => Promise<void>,
  onNativeLost?: () => void,
): OpenClawStateWorkerLease {
  return retainOpenClawStateWorkerLease(
    context,
    {
      open: (captured) => owner().open(captured),
      retainOperation: (store, listener) => owner().retainOperation(store, listener),
    },
    finalize,
    onNativeLost,
  );
}

export function runOpenClawStateWorkerOperation<T>(
  context: OpenClawStateWorkerContext,
  operation: (scope: DomainScope) => Promise<T>,
  options?: OperationOptions & { existingOnly?: false },
): Promise<T>;
export function runOpenClawStateWorkerOperation<T>(
  context: OpenClawStateWorkerContext,
  operation: (scope: DomainScope) => Promise<T>,
  options: OperationOptions & { existingOnly: boolean },
): Promise<T | undefined>;
export async function runOpenClawStateWorkerOperation<T>(
  context: OpenClawStateWorkerContext,
  operation: (scope: DomainScope) => Promise<T>,
  options?: OperationOptions,
): Promise<T | undefined> {
  return runPluginSharedStateWork(() =>
    runWithCapturedWorkerContext(context, async () => {
      try {
        options?.signal?.throwIfAborted();
        context.admission.assertCurrent();
        options?.assertCurrent?.();
        const failure = await getOpenClawStateDatabaseTerminalFailureAsync(
          context,
          options?.signal,
        );
        if (failure) {
          throw failure;
        }
        context.admission.assertCurrent();
        options?.assertCurrent?.();
        const preserveSchema =
          configWriteSchema.getStore() === "existing" &&
          context.admission.identity.key.startsWith("file:");
        const store = await owner().open(
          context,
          preserveSchema ? { ...options, existingOnly: true } : options,
        );
        if (!store) {
          options?.signal?.throwIfAborted();
          context.admission.assertCurrent();
          if (options?.existingOnly) {
            return undefined;
          }
          throw new Error("Canonical shared-state worker did not open its database");
        }
        const releaseOperation = owner().retainOperation(store);
        try {
          options?.signal?.throwIfAborted();
          context.admission.assertCurrent();
          options?.assertCurrent?.();
          return await runWithOpenClawStateWorkerStore(
            store,
            preserveSchema ? { ...context, configWriteSchema: "existing" } : context,
            operation,
            options?.assertCurrent,
            options?.createAdmission,
            options?.signal,
          );
        } finally {
          void releaseOperation();
        }
      } catch (error) {
        const hydrated = hydrateOpenClawStateWorkerError(error);
        const failure = findOpenClawStateDatabaseFailure(hydrated, context.admission.databasePath);
        if (
          failure &&
          !openClawStateDatabaseCache.getOpenClawStateDatabaseRecordedFailure(
            context.admission.databasePath,
          )
        ) {
          try {
            context.admission.assertCurrent();
          } catch {
            throw hydrated;
          }
          recordOpenClawStateDatabaseOpenFailure(context.admission.databasePath, failure);
        }
        throw hydrated;
      }
    }),
  );
}
