import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { OPENCLAW_SQLITE_BUSY_TIMEOUT_MS } from "../state/openclaw-state-db-contract.js";
import {
  StateDatabaseAdmissionPendingError,
  StateDatabaseOfflineMaintenanceError,
} from "./gateway-state-owner-errors.js";
import { resolveIdentityPathViaExistingAncestorSync } from "./path-existence.js";
import { normalizeSqliteNonNegativeInteger } from "./sqlite-busy-timeout.js";

const maintenanceWait = resolveGlobalSingleton(
  Symbol.for("openclaw.stateMaintenanceWait"),
  () => new AsyncLocalStorage<{ remainingMs: number }>(),
);

export function withStateMaintenanceWait<T>(
  operation: () => T,
  remainingMs = OPENCLAW_SQLITE_BUSY_TIMEOUT_MS,
): T {
  return maintenanceWait.run({ remainingMs }, operation);
}

export function remainingStateMaintenanceWaitMs(): number {
  return maintenanceWait.getStore()?.remainingMs ?? 0;
}

export function assertAfterStateMaintenance(assertAllowed: () => void): void {
  const budget = maintenanceWait.getStore();
  for (;;) {
    const startedAt = performance.now();
    try {
      return assertAllowed();
    } catch (error) {
      if (
        !budget ||
        budget.remainingMs <= 0 ||
        !(error instanceof StateDatabaseOfflineMaintenanceError)
      ) {
        throw error;
      }
      Atomics.wait(
        new Int32Array(new SharedArrayBuffer(4)),
        0,
        0,
        Math.min(10, budget.remainingMs),
      );
      budget.remainingMs -= performance.now() - startedAt;
    }
  }
}

export type ColdAdmissionOptions = {
  databasePath: string;
  busyTimeoutMs: number;
  canRetry?: () => boolean;
};

export function createColdAdmissionBudget(params: ColdAdmissionOptions) {
  const budget = normalizeSqliteNonNegativeInteger(params.busyTimeoutMs, "busyTimeoutMs");
  const deadline = performance.now() + budget;
  const canonical = resolveIdentityPathViaExistingAncestorSync(params.databasePath);
  const remainingBusyTimeoutMs = () => Math.max(0, Math.ceil(deadline - performance.now()));
  const retryDelay = (error: unknown) => {
    if (
      !(error instanceof StateDatabaseAdmissionPendingError) ||
      resolveIdentityPathViaExistingAncestorSync(error.databasePath) !== canonical ||
      params.canRetry?.() === false
    ) {
      throw error;
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      throw error;
    }
    return Math.min(10, remaining);
  };
  return { remainingBusyTimeoutMs, retryDelay };
}

export async function withStateDatabaseColdAdmissionAsync<T>(
  params: ColdAdmissionOptions & { signal: AbortSignal },
  admit: () => Promise<T>,
): Promise<T> {
  const { retryDelay } = createColdAdmissionBudget(params);
  for (;;) {
    params.signal.throwIfAborted();
    try {
      return await admit();
    } catch (error) {
      await delay(retryDelay(error), undefined, { signal: params.signal });
    }
  }
}
