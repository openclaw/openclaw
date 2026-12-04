import { normalizeCapabilityProviderId } from "../../plugins/provider-registry-shared.js";
import type { WorkerProvider } from "../../plugins/types.js";
import type { WorkerProviderPreparedIntent } from "./preparation-identity.js";
import {
  readWorkerPreparation,
  workerPreparationSourceKey,
  type WorkerProjectPreparationIdentity,
} from "./preparation-identity.schema.js";
import {
  type createPreparedPoolPresence,
  isSupersededPresenceReserve,
  matchingPreparedPoolPresenceDemand,
  preparedDemandSourceKey,
  type PreparedPoolPresenceOptions,
} from "./prepared-pool-presence.js";
import { readWorkerProjectSnapshot } from "./project-preparation.js";
import type {
  createWorkerProviderIntent,
  WorkerProviderIntentPreparationOptions,
} from "./provider-intent.js";
import type { WorkerEnvironmentRecord as Environment } from "./store.js";
import { boundedWorkerError } from "./worker-error.js";
export type Generation = {
  source: Environment;
  preparation: WorkerProjectPreparationIdentity;
  demandAtMs: number;
  expiresAtMs: number;
  retention?: { isCurrent: () => boolean };
  deferred?: boolean;
  activationEligible?: boolean;
  presenceOwned?: boolean;
  intent?: WorkerProviderPreparedIntent;
  assertImagePolicyCurrent?: () => void;
  slots?: number;
};
export const DEFAULT_MAX_TOTAL = 4;
/** Explicit repository builds have no service-owned user credential after their RPC closes. */
export function isRequestScopedRepositoryBuild(record: Environment): boolean {
  if (record.preparation?.purpose !== "build") {
    return false;
  }
  const project = readWorkerProjectSnapshot(record.profileSnapshot.project);
  return Boolean(project && "source" in project);
}
export type PoolOptions = Omit<PreparedPoolPresenceOptions, "schedule" | "prepareIntent"> & {
  resolveProvider: (providerId: string) => WorkerProvider | undefined;
  prepareIntent: (
    profileId: string,
    options: WorkerProviderIntentPreparationOptions,
  ) => Promise<WorkerProviderPreparedIntent>;
  prepareRetention: ReturnType<typeof createWorkerProviderIntent>["prepareRetention"];
  reconcile: (record: Environment, signal: AbortSignal, before: () => void) => Promise<void>;
  warn: (message: string) => void;
};
export const groupKey = (record: Environment) => {
  const sourceKey = workerPreparationSourceKey(record.profileSnapshot);
  return sourceKey ? JSON.stringify([record.providerId, record.profileId, sourceKey]) : undefined;
};
// Failed claims inherit only the original preparation window; success records
// a separate fact that survives teardown and placement retirement.
export const demandAt = (record: Environment) =>
  record.lastActivatedAtMs ?? record.preparation?.demandAtMs;
export const snapshotSettings = (record: Environment) => {
  const settings = record.profileSnapshot.settings;
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    throw new Error("Prepared worker profile settings are unavailable");
  }
  return settings;
};
export function poolPolicy(options: PoolOptions, profileId: string, providerId?: string) {
  const config = options.getConfig().cloudWorkers;
  const profile = config?.profiles?.[profileId];
  const configuredProvider = profile ? normalizeCapabilityProviderId(profile.provider) : undefined;
  const configured = providerId === undefined || configuredProvider === providerId;
  const target =
    profile && configured && profile.workspaceDurability?.mode !== "retained-disk"
      ? (profile.readyWorkers ?? 1)
      : 0;
  return { configured, target, maxTotal: config?.preparedPool?.maxTotal ?? DEFAULT_MAX_TOTAL };
}
export function retirePoolRecord(
  options: PoolOptions,
  record: Environment,
  reason: "expired" | "invalidated",
  authorize?: () => void,
) {
  if (!record.preparation) {
    return undefined;
  }
  return options.store.requestPreparedDestroy({
    environmentId: record.environmentId,
    ownerEpoch: record.ownerEpoch,
    preparationKey: record.preparation.key,
    reason,
    assertCurrent: () => {
      options.signal.throwIfAborted();
      if (options.store.get(record.environmentId)?.destroyRequestedAtMs == null) {
        authorize?.();
      }
    },
  });
}
export type Generations = Map<string, Generation>;
export type PassContext = Readonly<{
  options: Readonly<PoolOptions>;
  presence: ReturnType<typeof createPreparedPoolPresence>;
  preparations: Map<string, AbortController>;
  isAdmitted: () => boolean;
  activeDemand: ReturnType<PassContext["presence"]["current"]>;
  // The demand read failed: an undefined activeDemand means unknown, not none.
  demandUnavailable: boolean;
  presenceDeferred: boolean;
  preserveReconstructing: ReturnType<PassContext["presence"]["captureReconstruction"]>;
  inventory: readonly Environment[];
  oldestFirst: readonly Environment[];
  reportRefill: (message: string) => void;
}>;
export function skipRefill(ctx: PassContext, source: Environment, reason: string): void {
  ctx.reportRefill(
    `Prepared worker refill skipped (${source.profileId}, ${source.environmentId}): ${reason}`,
  );
}
export function deferGeneration(ctx: PassContext, generation: Generation, error: unknown): void {
  generation.deferred = true;
  ctx.reportRefill(
    `Prepared worker maintenance deferred (${generation.source.profileId}, ${generation.source.environmentId}); retaining unused capacity until its original expiry: ${boundedWorkerError(error)}`,
  );
}
export function admitSources(ctx: PassContext): Generations {
  const { options, inventory: rows, activeDemand: demand, presenceDeferred: deferred } = ctx;
  const { signal, now } = options;
  const sources = new Map<
    string,
    { record: Environment; preparation: WorkerProjectPreparationIdentity; demandAtMs: number }
  >();
  const activationByGeneration = new Map<string, number>();
  const buildingKeys = new Set<string>();
  for (const record of rows) {
    const demandAtMs = demandAt(record);
    const key = groupKey(record);
    const build =
      record.preparation?.purpose === "build" &&
      record.preparation.consumedAtMs === null &&
      record.destroyRequestedAtMs === null &&
      record.state !== "failed" &&
      record.state !== "destroyed";
    if (key && build && record.state !== "ready") {
      buildingKeys.add(key);
    }
    // Exclude superseded presence generations before choosing the newest
    // demand, so a later old-base activation cannot hide current reserves.
    // Consumed workers remain owned by their active placements.
    if (
      demand &&
      (demand.retireAtMs ?? Infinity) > now() &&
      demand.profileId === record.profileId &&
      preparedDemandSourceKey(demand) === workerPreparationSourceKey(record.profileSnapshot) &&
      demand.preparationKey !== record.preparation?.key
    ) {
      continue;
    }
    if (!ctx.demandUnavailable && isSupersededPresenceReserve(record, demand)) {
      continue;
    }
    const preparation = readWorkerPreparation(record.profileSnapshot);
    if (key && demandAtMs !== undefined && preparation) {
      if (record.lastActivatedAtMs !== null) {
        const generationKey = JSON.stringify([key, preparation.key]);
        activationByGeneration.set(
          generationKey,
          Math.max(
            activationByGeneration.get(generationKey) ?? record.lastActivatedAtMs,
            record.lastActivatedAtMs,
          ),
        );
      }
      const previous = sources.get(key);
      if (
        !previous ||
        demandAtMs > previous.demandAtMs ||
        (demandAtMs === previous.demandAtMs && build)
      ) {
        sources.set(key, { record, preparation, demandAtMs });
      }
    }
  }
  const eligible = new Map<string, Generation>();
  const retainUnavailableGeneration = (
    record: Environment,
    preparation: WorkerProjectPreparationIdentity,
    demandAtMs: number,
    key: string,
    error: unknown,
  ): void => {
    const expiresAtMs = rows.reduce((latest, reserved) => {
      const reservedPreparation = reserved.preparation;
      return reservedPreparation?.consumedAtMs === null &&
        reservedPreparation.key === preparation.key &&
        groupKey(reserved) === key &&
        reserved.destroyRequestedAtMs === null &&
        !["failed", "destroyed"].includes(reserved.state)
        ? Math.max(latest, reservedPreparation.expiresAtMs)
        : latest;
    }, 0);
    const generation = { source: record, preparation, demandAtMs, expiresAtMs };
    deferGeneration(ctx, generation, error);
    if (expiresAtMs > now()) {
      eligible.set(key, generation);
    }
  };
  for (const [key, { record, preparation, demandAtMs }] of sources) {
    const limits = poolPolicy(options, record.profileId, record.providerId);
    if (
      !limits.configured ||
      (limits.target === 0 && !buildingKeys.has(key)) ||
      limits.maxTotal === 0
    ) {
      skipRefill(
        ctx,
        record,
        `profile removed or capacity disabled (readyWorkers=${limits.target}, maxTotal=${limits.maxTotal})`,
      );
      continue;
    }
    const preparationKey = preparation.key;
    try {
      const provider = options.resolveProvider(record.providerId);
      if (!provider) {
        throw new Error(`Worker provider is unavailable (${record.providerId})`);
      }
      const assertImagePolicyCurrent =
        workerPreparationSourceKey(record.profileSnapshot) === "image"
          ? ctx.presence.captureImagePolicy()
          : undefined;
      const timeout = provider.resolvePreparedIdleTimeoutMs?.(snapshotSettings(record));
      const presenceOwned = matchingPreparedPoolPresenceDemand(record, demand);
      const presenceExpiresAtMs = demand?.retireAtMs ?? Number.MAX_SAFE_INTEGER;
      // A newer spare may supply the snapshot, but only this exact generation's
      // real activation can supply its independent foreground demand deadline.
      // An image reserve's creation timestamp is not independent session demand.
      const activationDemandAtMs =
        presenceOwned || workerPreparationSourceKey(record.profileSnapshot) === "image"
          ? activationByGeneration.get(JSON.stringify([key, preparationKey]))
          : demandAtMs;
      const activationExpiresAtMs =
        activationDemandAtMs !== undefined &&
        Number.isSafeInteger(timeout) &&
        timeout &&
        timeout > 0
          ? activationDemandAtMs + timeout
          : undefined;
      const activationEligible =
        activationExpiresAtMs !== undefined && activationExpiresAtMs > now();
      if ((presenceOwned && presenceExpiresAtMs > now()) || activationEligible) {
        eligible.set(key, {
          source: record,
          preparation,
          assertImagePolicyCurrent,
          demandAtMs: presenceOwned
            ? Math.max(presenceOwned.lastPresentAtMs, demandAtMs)
            : demandAtMs,
          expiresAtMs: Math.max(
            presenceOwned ? presenceExpiresAtMs : 0,
            activationExpiresAtMs ?? 0,
          ),
          presenceOwned: Boolean(presenceOwned),
          deferred:
            isRequestScopedRepositoryBuild(record) ||
            Boolean(presenceOwned && deferred && !activationEligible),
          activationEligible,
        });
      } else if (ctx.demandUnavailable) {
        // Demand could not be read (not "no demand"): keep this generation's inventory
        // until its original expiry, never authorizing refill.
        retainUnavailableGeneration(
          record,
          preparation,
          demandAtMs,
          key,
          new Error("Prepared capacity demand is unavailable"),
        );
      } else {
        skipRefill(ctx, record, "activation demand expired or provider idle policy is ineligible");
      }
    } catch (error) {
      signal.throwIfAborted();
      // Unknown provider policy cannot renew demand or invalidate an already owned lease.
      retainUnavailableGeneration(record, preparation, demandAtMs, key, error);
    }
  }
  return eligible;
}
export function assertGenerationCurrent(ctx: PassContext, generation: Generation): void {
  const { options, presence, isAdmitted } = ctx;
  options.signal.throwIfAborted();
  generation.assertImagePolicyCurrent?.();
  if (generation.presenceOwned && !generation.activationEligible) {
    if (!isAdmitted() || !presence.isDemandActive()) {
      throw new Error("Prepared capacity demand is unavailable for preparation");
    }
  }
  if (!generation.retention?.isCurrent()) {
    throw new Error("Prepared worker contents changed before allocation");
  }
  if (generation.intent) {
    options.assertIntentCurrent(generation.source.profileId, generation.intent);
  }
}
