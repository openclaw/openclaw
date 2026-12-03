import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { WorkerProvider } from "../../plugins/types.js";
import { isTerminalWorkerEnvironmentState } from "./state.js";
import type { WorkerEnvironmentRecord, WorkerEnvironmentStore } from "./store.js";

const log = createSubsystemLogger("gateway/worker-environments");

export function noteWorkerLeaseActivity(provider: WorkerProvider | undefined, leaseId: string) {
  // A notification failure must not interrupt committed placement or desktop access.
  if (provider?.noteLeaseActivity) {
    void Promise.resolve()
      .then(() => provider.noteLeaseActivity?.(leaseId))
      .catch(() => log.warn("Worker lease activity notification failed for " + leaseId));
  }
}

export type UnassignedWorkerActivityReader = (
  environmentId: string,
  ownerEpoch: number,
  signal: AbortSignal,
) => Promise<boolean>;

export function createWorkerLeaseActivity(
  options: {
    store: WorkerEnvironmentStore;
    now?: () => number;
    hasUnassignedWorkerActivity?: UnassignedWorkerActivityReader;
    ownerSignal: AbortSignal;
  },
  isRefreshing: (id: string) => boolean,
  requireCurrentOwner: (record: WorkerEnvironmentRecord) => unknown,
  resourceLease: (
    record: WorkerEnvironmentRecord,
    leaseId: string,
  ) => Parameters<WorkerProvider["inspect"]>[0],
) {
  const { store, now = Date.now } = options;
  const idleProtection =
    (environmentId: string) =>
    async (signal: AbortSignal): Promise<boolean> => {
      if (options.ownerSignal.aborted) {
        return false;
      }
      const current = store.get(environmentId);
      if (!current || isTerminalWorkerEnvironmentState(current.state)) {
        return false;
      }
      if (current.state !== "ready" && current.state !== "idle") {
        return true;
      }
      return (
        current.attachedSessionIds.length > 0 ||
        current.preparation?.consumedAtMs === null ||
        current.destroyRequestedAtMs !== null ||
        isRefreshing(environmentId) ||
        store
          .listSessionAttachmentRecords()
          .some((row) => row.environmentId === environmentId && row.closedAtMs === null) ||
        (await options.hasUnassignedWorkerActivity?.(environmentId, current.ownerEpoch, signal)) ===
          true
      );
    };
  const expirePrepared = async (record: WorkerEnvironmentRecord) =>
    record.preparation?.consumedAtMs === null && record.preparation.expiresAtMs <= now()
      ? store.requestDestroy({
          environmentId: record.environmentId,
          state: record.state,
          lastError: "Unused prepared worker expired",
          assertCurrent: () => requireCurrentOwner(record),
        })
      : record;

  return {
    idleProtection,
    expirePrepared,
    lifecycleLease: (record: WorkerEnvironmentRecord, leaseId: string) => ({
      ...resourceLease(record, leaseId),
      needsIdleProtection: idleProtection(record.environmentId),
    }),
  };
}
