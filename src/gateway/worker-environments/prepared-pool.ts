import type { WorkerProviderPreparedIntent } from "./preparation-identity.js";
import { readWorkerPreparation } from "./preparation-identity.schema.js";
import * as pool from "./prepared-pool-admission.js";
import { runPreparedPoolPass } from "./prepared-pool-pass.js";
import {
  createPreparedPoolPresence,
  matchingPreparedPoolPresenceDemand,
} from "./prepared-pool-presence.js";
import { readWorkerProjectSnapshot } from "./project-preparation.js";
import type { WorkerEnvironmentRecord as Environment } from "./store.js";
import { boundedWorkerError } from "./worker-error.js";
import type { WorkerProjectSnapshot } from "./workspace-git-base.js";
/** Environment rows own inventory; activation, explicit builds, and standing policy establish demand. */
export function createPreparedWorkerPool(options: pool.PoolOptions) {
  const { store, signal, now } = options;
  let inFlight: Promise<void> | undefined;
  let requested = false;
  let presenceInFlight: Promise<void> | undefined;
  let presenceAdmitted = false;
  const preparations = new Map<string, AbortController>();
  // Targets live only while their refill is queued/running. They carry content,
  // never demand or caller credentials; the ordinary refill owner admits source.
  const refillProjects = new Map<string, WorkerProjectSnapshot>();
  let previousDiagnostics = new Set<string>();
  const maintenanceFailures = new Set<string>();
  const presence = createPreparedPoolPresence(
    { ...options, schedule: () => schedule() },
    refillProjects,
  );
  const runPass = async () => {
    const diagnostics = new Set<string>();
    try {
      await runPreparedPoolPass(
        options,
        presence,
        preparations,
        () => presenceAdmitted,
        (message) => {
          if (!diagnostics.has(message) && !previousDiagnostics.has(message)) {
            options.warn(message);
          }
          diagnostics.add(message);
        },
        refillProjects,
      );
    } finally {
      // Repeat only after recovery or a changed reason; retain at most one pass's diagnostics.
      previousDiagnostics = diagnostics;
    }
  };
  const scheduleInventory = () => {
    if (signal.aborted) {
      return Promise.resolve();
    }
    requested = true;
    return (inFlight ??= (async () => {
      try {
        while (requested && !signal.aborted) {
          requested = false;
          await runPass();
        }
      } finally {
        inFlight = undefined;
      }
    })());
  };
  const schedulePass = async () => {
    if (signal.aborted) {
      return;
    }
    await store.ready();
    await presence.ready();
    signal.throwIfAborted();
    // Repository admission has one owner and one in-flight operation, but cannot
    // hold inventory cleanup or independently authorized project refill hostage.
    const admission = (presenceInFlight ??= (async () => {
      presenceAdmitted = false;
      const previousDemand = presence.current();
      try {
        await presence.maintain();
        presenceAdmitted = true;
      } finally {
        presenceInFlight = undefined;
        if (previousDemand || presence.current()) {
          await scheduleInventory();
        }
      }
    })());
    const results = await Promise.allSettled([admission, scheduleInventory()]);
    for (const result of results) {
      if (result.status === "rejected") {
        throw result.reason;
      }
    }
  };
  const schedule = async () => {
    try {
      await schedulePass();
      maintenanceFailures.clear();
    } catch (error) {
      if (!signal.aborted) {
        const failure = boundedWorkerError(error);
        if (!maintenanceFailures.has(failure)) {
          options.warn(`Prepared worker maintenance will retry: ${failure}`);
        }
        maintenanceFailures.add(failure);
      }
    }
  };
  const noteDemand = async (environmentId: string) => {
    signal.throwIfAborted();
    const record = store.get(environmentId);
    const preparation = record && readWorkerPreparation(record.profileSnapshot);
    if (record?.state !== "attached" || !record.leaseId || !preparation) {
      return;
    }
    const demandAtMs = record.lastActivatedAtMs;
    if (demandAtMs === null) {
      return;
    }
    const provider = options.resolveProvider(record.providerId);
    await provider?.notePreparedDemand?.(
      { leaseId: record.leaseId, profile: pool.snapshotSettings(record) },
      { preparationKey: preparation.key, demandAtMs },
    );
  };
  const candidates = (intent: WorkerProviderPreparedIntent) => {
    const preparation =
      intent.profileSnapshot.runtimePreparation ?? intent.profileSnapshot.project?.preparation;
    return preparation
      ? store
          .list()
          .filter((record) => {
            const limits = pool.poolPolicy(options, record.profileId, record.providerId);
            return (
              limits.target > 0 &&
              limits.maxTotal > 0 &&
              record.state === "ready" &&
              record.providerId === intent.providerId &&
              record.preparation !== null &&
              record.preparation.key === preparation.key &&
              (readWorkerProjectSnapshot(record.profileSnapshot.project)?.baseCommit ===
                intent.profileSnapshot.project?.baseCommit ||
                options.resolveProvider(record.providerId)?.refreshPreparedProject !== undefined) &&
              record.preparation.consumedAtMs === null &&
              // Standing demand replenishes capacity; it cannot extend a restored finite deadline.
              record.preparation.expiresAtMs > now() &&
              record.destroyRequestedAtMs === null &&
              record.sharedHost === false &&
              record.nodeDeviceId !== null &&
              record.leaseId !== null
            );
          })
          .toSorted((a, b) => {
            const commit = intent.profileSnapshot.project?.baseCommit;
            return (
              Number(readWorkerProjectSnapshot(b.profileSnapshot.project)?.baseCommit === commit) -
              Number(readWorkerProjectSnapshot(a.profileSnapshot.project)?.baseCommit === commit)
            );
          })
      : [];
  };
  const maintain = async (environmentId?: string, intent?: WorkerProviderPreparedIntent) => {
    if (signal.aborted) {
      return;
    }
    const preparation = environmentId ? store.get(environmentId)?.preparation : undefined;
    const project = intent && readWorkerProjectSnapshot(intent.profileSnapshot.project);
    const key =
      preparation?.consumedAtMs != null &&
      preparation.key === intent?.profileSnapshot.project?.preparation?.key
        ? preparation.key
        : undefined;
    if (key && project) {
      refillProjects.set(key, project);
    }
    try {
      if (environmentId) {
        await noteDemand(environmentId).catch(() => {
          if (!signal.aborted) {
            options.warn("Prepared snapshot demand could not be recorded");
          }
        });
      }
      await schedule();
    } finally {
      if (key && refillProjects.get(key) === project) {
        refillProjects.delete(key);
      }
    }
  };
  const canPruneDemand = (record: Environment, nowMs: number): boolean => {
    const demandAtMs = pool.demandAt(record);
    if (demandAtMs === undefined || !readWorkerPreparation(record.profileSnapshot)) {
      return true;
    }
    const presenceDemand = matchingPreparedPoolPresenceDemand(record, presence.current());
    if (presenceDemand) {
      return presenceDemand.retireAtMs !== null && presenceDemand.retireAtMs <= nowMs;
    }
    // Unavailable policy cannot prove expiry. Retain metadata only; physical
    // cleanup is independent and must not wait for a provider to return.
    try {
      const timeout = options
        .resolveProvider(record.providerId)
        ?.resolvePreparedIdleTimeoutMs?.(pool.snapshotSettings(record));
      return (
        timeout !== undefined &&
        Number.isSafeInteger(timeout) &&
        timeout > 0 &&
        demandAtMs + timeout <= nowMs
      );
    } catch {
      return false;
    }
  };
  const cancelPreparation = async (environmentId: string, authorize?: () => void) => {
    await store.ready();
    const record = store.get(environmentId);
    const controller = preparations.get(environmentId);
    if (
      record?.preparation &&
      (await pool.retirePoolRecord(options, record, "invalidated", authorize))
    ) {
      // The durable cancellation fences readiness; the lifecycle retains provider
      // custody until its aborted operation and physical cleanup actually settle.
      controller?.abort();
    }
  };
  return {
    schedule,
    noteDemand,
    candidates,
    maintain,
    canPruneDemand,
    cancelPreparation,
    cancelActivePreparation: (environmentId: string, authorize?: () => void) =>
      preparations.has(environmentId) ? cancelPreparation(environmentId, authorize) : undefined,
    summary: () => ({
      maxTotal: options.getConfig().cloudWorkers?.preparedPool?.maxTotal ?? pool.DEFAULT_MAX_TOTAL,
      reservedEnvironmentIds: store.preparedReservationEnvironmentIds(),
    }),
    target: (profileId: string) => pool.poolPolicy(options, profileId).target,
    setHumanPresence: presence.set,
  };
}
