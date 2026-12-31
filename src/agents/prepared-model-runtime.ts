import { toStringifiedError } from "@openclaw/normalization-core/error-coercion";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { materializeErrorStack, throwSettledAggregate } from "../infra/error-graph-internal.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { enqueueKeyedTask } from "../plugin-sdk/keyed-async-queue.js";
import { runOutsidePluginCache } from "../plugins/plugin-cache.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { getPreparedSharedAuthStoreOwnership } from "./auth-profiles/path-resolve.js";
import { registerRuntimeAuthProfileStoreMutationListener } from "./auth-profiles/runtime-snapshots.js";
import type { ModelCatalogSnapshot } from "./model-catalog.types.js";
import { assertPreparedModelRuntimeAdmissionCanWait } from "./prepared-model-runtime-admission.js";
import {
  PreparedModelRuntimeAuthPublicationOwner,
  invalidatePreparedModelRuntimeOwnersForAuthMutation,
  type PreparedModelRuntimeAuthMutation,
  type PreparedModelRuntimeAuthTransaction,
} from "./prepared-model-runtime-auth-publication.js";
import { acquirePreparedModelRuntimeLeaseFromOwners } from "./prepared-model-runtime-lease.js";
import {
  configuredOwnersAreRequestVisible,
  bindPreparedRuntimeAuthMaterializationPublisher,
} from "./prepared-model-runtime-materializations.js";
import { createPreparedModelRuntimeOAuthRenewal } from "./prepared-model-runtime-oauth-renewal.js";
import * as configuredRefresh from "./prepared-model-runtime.configured-refresh.js";
import { PreparedModelRuntimePluginGenerationRetiredError } from "./prepared-model-runtime.errors.js";
import {
  capturePreparedModelRuntimeLifetime,
  closePreparedModelRuntimeSnapshots,
  isPreparedModelRuntimeClosing,
  registerPreparedModelRuntimeClose,
  createPreparedModelRuntimeReplacement,
  createPreparedModelRuntimePluginDrain,
  retirePreparedModelRuntimeGeneration,
} from "./prepared-model-runtime.lifecycle.js";
import {
  PreparedModelRuntimePublicationSupersededError,
  hasSameLifecycleInput,
  normalizePreparedModelRuntimeInput,
  normalizeOptionalDir,
  prepareModelRuntimeInput,
  ownerKey,
  publishPreparedModelRuntimeOwnerBatch,
  publishModelRuntimeSnapshot,
  recordPreparedModelRuntimeFailure,
  resolveConfiguredOwner,
  resolvePublishedOwner,
  isPreparedModelRuntimeGatewayLifecycleActive,
  setPreparedModelRuntimeGatewayLifecycleActive,
  readPublishedModelRuntimeSnapshot,
  resolvePreparedModelRuntimeOwnerBySnapshot,
  preparedModelRuntimeConfigsMatch,
  type PreparedModelRuntimeBuildDeadline,
  type PreparedModelRuntimeOwner,
  type PreparedModelRuntimeInput,
  type PreparedModelRuntimePublicationOptions,
  type PreparedModelRuntimeRefreshOptions,
  type PreparedModelRuntimeLease,
  type PreparedModelRuntimeReplacement,
  type PreparedModelRuntimeReplacementGateId,
  type PreparedModelRuntimeSnapshot,
} from "./prepared-model-runtime.owner.js";
import { releasePreparedPluginPublication } from "./prepared-model-runtime.plugin-lifetime.js";
import {
  failInvalidatedModelRuntimePublication,
  notifyPreparedModelRuntimePublication,
} from "./prepared-model-runtime.publication-events.js";
import { PreparedModelRuntimePublicationQueue } from "./prepared-model-runtime.publication-queue.js";
import {
  createPublishedModelRuntimeAccess,
  loadPreparedModelRuntimeOwner,
  refreshPublishedModelRuntimeCatalog,
  retainPublishedModelRuntimeOwner,
} from "./prepared-model-runtime.published-owner.js";
import {
  collectConfiguredRefreshOwners,
  refreshCommittedProviderCatalogs,
  createPreparedModelRuntimeRecovery,
  isPreparedModelRuntimeOwnerInRefreshScope,
  resolveSafeRefreshAgentIds,
  updateOwnersForScopedRefresh,
} from "./prepared-model-runtime.refresh-scope.js";
import { closeEphemeralPreparedModelRuntimeResources } from "./prepared-model-runtime.resources.js";
import {
  acquireRetainedAgentRuntimeCleanupRegistries,
  PreparedModelRuntimeOwnerRetention,
  retirePreparedModelRuntimeAgentOwners,
  type AgentRuntimeRetirement,
} from "./prepared-model-runtime.retention.js";
import {
  getPreparedModelRuntimeStartupStatus,
  setPreparedModelRuntimeStartupStatus,
} from "./prepared-model-runtime.startup-status.js";
import { PreparedModelRuntimeStartup } from "./prepared-model-runtime.startup.js";
import type {
  PreparedModelCatalogRefreshOptions,
  PreparedModelRuntimeLeaseOptions,
} from "./prepared-model-runtime.types.js";
import { PreparedReplyDispatchPublicationOwner } from "./prepared-reply-dispatch-runtime.js";
export {
  PreparedModelRuntimeOwnerNotPublishedError,
  preparedModelRuntimeConfigsMatch,
} from "./prepared-model-runtime.owner.js";
export type { PreparedModelRuntimeReplacementGateId } from "./prepared-model-runtime.owner.js";
export { registerPreparedModelRuntimePublicationListener } from "./prepared-model-runtime.publication-events.js";
export type {
  PreparedModelRuntimeInput,
  PreparedModelRuntimeLease,
  PreparedReplyDispatchRuntime,
  PreparedModelRuntimeSnapshot,
  PreparedModelRuntimeStores,
} from "./prepared-model-runtime.owner.js";
export type { PreparedModelCatalogRefreshOptions } from "./prepared-model-runtime.types.js";

const log = createSubsystemLogger("agents/prepared-model-runtime");
const DEFAULT_MODEL_RUNTIME_BUILD_TIMEOUT_MS = 120_000;
let modelRuntimeBuildTimeoutMs = DEFAULT_MODEL_RUNTIME_BUILD_TIMEOUT_MS;

const owners = new Map<string, PreparedModelRuntimeOwner>();
const agentBuildCompletions = new Map<string, Promise<void>>();
const standaloneActivationTails = new Map<string, Promise<void>>();
const retainedDirectRunOwners = new PreparedModelRuntimeOwnerRetention(1);
const retainedGatewayRunOwners = new PreparedModelRuntimeOwnerRetention(8);
const publicationQueue = new PreparedModelRuntimePublicationQueue();
let refreshRequestEpoch = 0;
let refreshCancellation = new AbortController();
let profileLifetime = new AbortController();
let pendingModelRuntimeReplacement: PreparedModelRuntimeReplacement | undefined;
const modelRuntimeDrain = createPreparedModelRuntimePluginDrain(
  () => {
    captureModelRuntimeLifetime();
    return refreshCancellation.signal;
  },
  () => pendingModelRuntimeReplacement !== undefined || authPublication.hasPendingPublication,
);
const authPublication = new PreparedModelRuntimeAuthPublicationOwner();
const getBlockingReplacement = (input?: PreparedModelRuntimeInput) => {
  const replacement = pendingModelRuntimeReplacement;
  if (replacement?.degraded) {
    return undefined;
  }
  const agentIds = replacement?.agentIds;
  const owner =
    agentIds && input && !input.readOnly ? resolveConfiguredOwner(owners, input) : undefined;
  return agentIds &&
    owner?.input.agentId &&
    !agentIds.has(owner.input.agentId) &&
    owner.snapshot &&
    !owner.needsRefresh &&
    !owner.pending
    ? undefined
    : replacement;
};
const getAdmissionReplacement = (input?: PreparedModelRuntimeInput) =>
  modelRuntimeDrain.pending ?? getBlockingReplacement(input);

const replyDispatchPublication = new PreparedReplyDispatchPublicationOwner({
  retainOwner: retainPublishedModelRuntimeOwner,
  isGatewayLifecycleActive: isPreparedModelRuntimeGatewayLifecycleActive,
  getConfiguredOwner: (agentId) =>
    resolveConfiguredOwner(owners, { agentId, agentDir: ".", config: {} }),
  getPendingReplacement: (agentId) =>
    getAdmissionReplacement({ agentId, agentDir: ".", config: {} })?.promise,
  isStartupPending: () => pendingModelRuntimeReplacement?.degraded === true,
  ensureReady: (params) => ensureGatewayPreparedModelRuntimeReady(params),
});
export const loadPublishedGatewayReplyDispatchRuntime = replyDispatchPublication.load;

let releaseProcessLifetime: (() => void) | undefined;
function captureModelRuntimeLifetime(): () => void {
  const assertCurrent = capturePreparedModelRuntimeLifetime();
  if (!releaseProcessLifetime) {
    refreshCancellation = new AbortController();
    profileLifetime = new AbortController();
    releaseProcessLifetime = registerPreparedModelRuntimeClose(closeModelRuntime);
  }
  return assertCurrent;
}

export function cancelPreparedModelRuntimeRefresh(): void {
  if (
    isPreparedModelRuntimeClosing() ||
    (releaseProcessLifetime && refreshCancellation.signal.aborted)
  ) {
    return;
  }
  captureModelRuntimeLifetime();
  refreshRequestEpoch += 1;
  const error = new Error("prepared model runtime acquisition stopped for shutdown");
  refreshCancellation.abort(error);
  profileLifetime.abort(error);
}

async function closeModelRuntime(error: Error): Promise<void> {
  refreshRequestEpoch += 1;
  authPublication.reset(error);
  pendingModelRuntimeReplacement?.reject(error);
  pendingModelRuntimeReplacement = undefined;
  setPreparedModelRuntimeStartupStatus(undefined);
  void closeEphemeralPreparedModelRuntimeResources().catch(() => {});
  const closingOwners = [...owners.values()];
  owners.clear();
  closingOwners.forEach(retirePreparedModelRuntimeGeneration);
  retainedDirectRunOwners.clear(owners);
  retainedGatewayRunOwners.clear(owners);
  setPreparedModelRuntimeGatewayLifecycleActive(false);
  replyDispatchPublication.clear();
  refreshCancellation.abort(error);
  profileLifetime.abort(error);
  const results = await Promise.allSettled([
    publicationQueue.settle(),
    ...agentBuildCompletions.values(),
    ...standaloneActivationTails.values(),
  ]);
  closingOwners.forEach(releasePreparedPluginPublication);
  releaseProcessLifetime?.();
  releaseProcessLifetime = undefined;
  throwSettledAggregate(results, "Prepared model work failed to close");
}

export async function retirePreparedModelRuntimeAgent(
  target: AgentRuntimeRetirement,
): Promise<void> {
  await retirePreparedModelRuntimeAgentOwners(target, preparedModelRuntimeLeaseContext);
}

export async function loadPreparedModelRuntimeSnapshot(
  rawInput: PreparedModelRuntimeInput,
): Promise<PreparedModelRuntimeSnapshot> {
  return await loadPreparedModelRuntimeOwner(
    rawInput,
    preparedModelRuntimeLeaseContext,
    activateStandalonePreparedModelRuntime,
    (_owner, snapshot) => snapshot,
  );
}

export async function acquirePublishedPreparedModelRuntime(
  rawInput: PreparedModelRuntimeInput,
): Promise<PreparedModelRuntimeLease> {
  return await loadPreparedModelRuntimeOwner(
    rawInput,
    preparedModelRuntimeLeaseContext,
    activateStandalonePreparedModelRuntime,
    retainPublishedModelRuntimeOwner,
  );
}

export async function acquireAgentRuntimeCleanupRegistries(agentDir: string) {
  return await acquireRetainedAgentRuntimeCleanupRegistries(
    normalizeOptionalDir(agentDir),
    preparedModelRuntimeLeaseContext,
  );
}

export function getPreparedModelRuntimeSnapshot(
  rawInput: PreparedModelRuntimeInput,
): PreparedModelRuntimeSnapshot | undefined {
  return getBlockingReplacement(rawInput)
    ? undefined
    : readPublishedModelRuntimeSnapshot(owners, rawInput);
}

export function getPreparedInboundPluginRegistry(input: PreparedModelRuntimeInput) {
  const snapshot = getPreparedModelRuntimeSnapshot(input);
  const owner = snapshot && resolvePreparedModelRuntimeOwnerBySnapshot(snapshot);
  return owner && preparedModelRuntimeConfigsMatch(owner.input.config, input.config)
    ? owner.pluginGeneration?.inboundPluginRegistry
    : undefined;
}

export function getPendingPreparedModelRuntimeReplacement(
  rawInput?: PreparedModelRuntimeInput,
): Promise<void> | undefined {
  const replacement = getBlockingReplacement(rawInput)?.promise;
  if (replacement || !rawInput) {
    return replacement;
  }
  return resolvePublishedOwner(owners, normalizePreparedModelRuntimeInput(rawInput), {
    allowConfiguredWorkspaceFallback:
      rawInput.workspaceDir === undefined ||
      rawInput.agentId === undefined ||
      rawInput.runtimePluginSelections === undefined,
  })?.pending?.then(() => undefined);
}

export const beginPreparedModelRuntimePluginDrain = modelRuntimeDrain.begin;

export async function publishPreparedModelRuntimeSnapshot(
  rawInput: PreparedModelRuntimeInput,
  options: PreparedModelRuntimePublicationOptions = {},
): Promise<PreparedModelRuntimeSnapshot> {
  const assertLifetime = captureModelRuntimeLifetime();
  const acquisitionSignal = refreshCancellation.signal;
  const input = getPreparedSharedAuthStoreOwnership(rawInput.env ?? process.env)
    ? normalizePreparedModelRuntimeInput(rawInput)
    : await prepareModelRuntimeInput(rawInput);
  assertLifetime();
  acquisitionSignal.throwIfAborted();
  const existing = owners.get(ownerKey(input));
  if (existing?.buildCompletion && !existing.pending) {
    throw (
      existing.refreshError ??
      new Error(`prepared model runtime build is still settling for ${input.agentDir}`)
    );
  }
  if (existing && !options.force && hasSameLifecycleInput(existing.input, input)) {
    if (existing.pending) {
      assertPreparedModelRuntimeAdmissionCanWait(existing);
      return await existing.pending;
    }
    if (existing.snapshot && !existing.needsRefresh) {
      return existing.snapshot;
    }
  }
  return await publishModelRuntimeSnapshot(
    input,
    owners,
    agentBuildCompletions,
    options.providerDiscoveryTimeoutMs === undefined
      ? modelRuntimeBuildTimeoutMs
      : modelRuntimeBuildTimeoutMs + options.providerDiscoveryTimeoutMs,
    existing,
    options.provenance,
    options.catalogMode,
    undefined,
    undefined,
    options.providerDiscoveryTimeoutMs,
  );
}

export async function activateStandalonePreparedModelRuntime(
  rawInput: PreparedModelRuntimeInput,
  options: Pick<
    PreparedModelRuntimePublicationOptions,
    "catalogMode" | "force" | "providerDiscoveryTimeoutMs"
  > = {},
): Promise<PreparedModelRuntimeSnapshot | undefined> {
  const assertLifetime = captureModelRuntimeLifetime();
  const input = await prepareModelRuntimeInput(rawInput);
  assertLifetime();
  return await enqueueKeyedTask({
    tails: standaloneActivationTails,
    key: ownerKey(input),
    task: async () => {
      assertLifetime();
      const overlapsConfiguredOwner = [...owners.values()].some(
        (owner) =>
          owner.provenance === "configured" &&
          owner.input.agentDir === input.agentDir &&
          (input.agentId === undefined || owner.input.agentId === input.agentId) &&
          (input.workspaceDir === undefined || owner.input.workspaceDir === input.workspaceDir),
      );
      if (
        isPreparedModelRuntimeGatewayLifecycleActive() &&
        (!input.readOnly || overlapsConfiguredOwner)
      ) {
        return undefined;
      }
      return await publishPreparedModelRuntimeSnapshot(
        {
          ...input,
          preserveWorkspaceDirOnRefresh: input.workspaceDir !== undefined,
        },
        { ...options, provenance: "standalone" },
      );
    },
  });
}

const preparedModelRuntimeLeaseContext = {
  captureLifetime: captureModelRuntimeLifetime,
  owners,
  agentBuildCompletions,
  retainedDirectRunOwners,
  retainedGatewayRunOwners,
  replyDispatchPublication,
  getBuildTimeoutMs: () => modelRuntimeBuildTimeoutMs,
  getGatewayLifecycleActive: isPreparedModelRuntimeGatewayLifecycleActive,
  getPendingReplacement: getAdmissionReplacement,
  ensureReady: (params: { agentId: string; abortSignal?: AbortSignal }) =>
    ensureGatewayPreparedModelRuntimeReady(params),
};
const publishedModelRuntime = createPublishedModelRuntimeAccess(
  preparedModelRuntimeLeaseContext,
  getBlockingReplacement,
);
export const acquirePreparedModelRuntimeSnapshot = publishedModelRuntime.acquire;
export const prepareModelRuntimeSnapshot = publishedModelRuntime.prepare;

export async function acquireAgentRunPreparedModelRuntime(
  rawInput: PreparedModelRuntimeInput,
  options: PreparedModelRuntimeLeaseOptions = {},
): Promise<PreparedModelRuntimeLease> {
  return await acquirePreparedModelRuntimeLeaseFromOwners(
    rawInput,
    "run",
    preparedModelRuntimeLeaseContext,
    { ...options, catalogMode: options.catalogMode ?? "static" },
  );
}

export async function acquireReadOnlyPreparedModelRuntime(
  rawInput: PreparedModelRuntimeInput,
  options: PreparedModelRuntimeLeaseOptions = {},
): Promise<PreparedModelRuntimeLease> {
  return await acquirePreparedModelRuntimeLeaseFromOwners(
    { ...rawInput, readOnly: true },
    "ephemeral",
    preparedModelRuntimeLeaseContext,
    { ...options, catalogMode: options.catalogMode ?? "live" },
  );
}

export async function refreshPreparedModelRuntimeCatalog(
  snapshot: PreparedModelRuntimeSnapshot,
  options: PreparedModelCatalogRefreshOptions = {},
): Promise<ModelCatalogSnapshot | undefined> {
  return await refreshPublishedModelRuntimeCatalog(snapshot, owners, options);
}

export function markPreparedModelRuntimeSnapshotsStale(
  reason = "prepared model runtime owner is stale after config publication",
  options: {
    waitForReplacement?: boolean;
    preserveReplacementWait?: boolean;
    agentIds?: ReadonlySet<string>;
    preservePluginGenerations?: boolean;
  } = {},
): PreparedModelRuntimeReplacementGateId | undefined {
  captureModelRuntimeLifetime();
  refreshCancellation.signal.throwIfAborted();
  const previousCancellation = refreshCancellation;
  const previousReplacement = pendingModelRuntimeReplacement;
  refreshCancellation = new AbortController();
  setPreparedModelRuntimeStartupStatus(undefined);
  if (options.agentIds) {
    replyDispatchPublication.remove(options.agentIds);
  } else {
    replyDispatchPublication.clear();
  }
  const requestEpoch = ++refreshRequestEpoch;
  if (options.waitForReplacement) {
    const replacement = createPreparedModelRuntimeReplacement(options.agentIds);
    pendingModelRuntimeReplacement = replacement;
    publicationQueue.admit(replacement.promise, () => requestEpoch === refreshRequestEpoch);
    authPublication.adopt(replacement.gateId);
    previousReplacement?.resolve();
  } else if (!options.preserveReplacementWait && pendingModelRuntimeReplacement) {
    const cancelled = pendingModelRuntimeReplacement;
    pendingModelRuntimeReplacement = undefined;
    authPublication.rejectReplacement(
      cancelled,
      new PreparedModelRuntimePublicationSupersededError(reason),
    );
    cancelled.resolve();
  }
  const staleError = new Error(reason);
  updateOwnersForScopedRefresh(owners, options.agentIds, staleError, {
    retireStandalone: true,
    resetPluginGeneration: !options.preservePluginGenerations,
  });
  previousCancellation.abort(new PreparedModelRuntimePublicationSupersededError(reason));
  materializeErrorStack(previousCancellation.signal.reason);
  previousReplacement?.checkBuildExtension?.();
  const replacement = getBlockingReplacement();
  notifyPreparedModelRuntimePublication({
    phase: "invalidated",
    ...(replacement ? { replacement: replacement.promise } : {}),
  });
  if (!pendingModelRuntimeReplacement) {
    notifyPreparedModelRuntimePublication({ phase: "failed", error: staleError });
  }
  return pendingModelRuntimeReplacement?.gateId;
}

export function rejectPendingPreparedModelRuntimeReplacement(
  gateId: PreparedModelRuntimeReplacementGateId | undefined,
  error: unknown,
): void {
  const replacement = pendingModelRuntimeReplacement;
  if (!replacement || !gateId || replacement.gateId !== gateId) {
    return;
  }
  pendingModelRuntimeReplacement = undefined;
  const replacementError = toStringifiedError(error);
  authPublication.rejectReplacement(replacement, replacementError);
  replacement.reject(replacementError);
  notifyPreparedModelRuntimePublication({ phase: "failed", error: replacementError });
}

const modelRuntimeRecovery = createPreparedModelRuntimeRecovery({
  owners,
  canRecover: () =>
    isPreparedModelRuntimeGatewayLifecycleActive() && !refreshCancellation.signal.aborted,
  getReplacement: () => pendingModelRuntimeReplacement,
  getAdmissionReplacement: () => modelRuntimeDrain.pending ?? pendingModelRuntimeReplacement,
  captureLifetime: captureModelRuntimeLifetime,
  publish: async (config, options) => {
    const replacement = pendingModelRuntimeReplacement;
    const { agentIds } = options;
    if (!agentIds?.size || !replacement?.degraded || !replacement.deferredAgentIds?.size) {
      return refreshPreparedModelRuntimeSnapshots(config, options);
    }
    if (options.isPublicationCurrent?.() === false) {
      return;
    }
    const recovering = collectConfiguredRefreshOwners(owners.values(), agentIds);
    updateOwnersForScopedRefresh(
      recovering,
      agentIds,
      new Error("prepared model catalog recovery"),
      {
        resetPluginGeneration: true,
      },
    );
    const affected = [...recovering.values()];
    enqueueOwnerRefresh(affected, agentIds);
    await Promise.all(affected.flatMap(({ pending }) => pending ?? []));
  },
});
export const recoverPreparedModelRuntimeCatalogWorker = modelRuntimeRecovery.recoverCatalog;
export const ensureGatewayPreparedModelRuntimeReady = modelRuntimeRecovery.ensureReady;
const remoteCatalogPublication = configuredRefresh.createRemoteCatalogPublication({
  ...preparedModelRuntimeLeaseContext,
  publicationQueue,
  replyDispatchPublication,
  getCancellationSignal: () => refreshCancellation.signal,
  getPendingReplacement: () =>
    (modelRuntimeDrain.pending ?? pendingModelRuntimeReplacement)?.promise,
  onPluginGenerationRetired: modelRuntimeRecovery.recoverPlugin,
});
export const { applyRemoteModelCatalogUpdate } = remoteCatalogPublication;

export function recheckPreparedModelRuntimeBuild(): void {
  pendingModelRuntimeReplacement?.checkBuildExtension?.();
}

export function advancePreparedModelRuntimeConfig(config: OpenClawConfig): void {
  remoteCatalogPublication.advancePreparedModelRuntimeConfig(config);
  recheckPreparedModelRuntimeBuild();
}

export function refreshPreparedModelRuntimeSnapshots(
  config: OpenClawConfig | (() => OpenClawConfig | Promise<OpenClawConfig>),
  options: PreparedModelRuntimeRefreshOptions = {},
): Promise<void> {
  if (options.isPublicationCurrent?.() === false) {
    return Promise.resolve();
  }
  const requestedScopedRefresh = options.agentIds !== undefined;
  const initialAgentIds =
    typeof config === "function" ? undefined : resolveSafeRefreshAgentIds(config, options, owners);
  const forceFullRefresh = requestedScopedRefresh && initialAgentIds === undefined;
  markPreparedModelRuntimeSnapshotsStale(undefined, {
    waitForReplacement: true,
    agentIds: initialAgentIds,
    preservePluginGenerations: options.preservePluginGenerations,
  });
  if (options.gatewayLifecycle === true) {
    setPreparedModelRuntimeGatewayLifecycleActive(true);
  }
  const requestEpoch = refreshRequestEpoch;
  const acquisitionSignal = refreshCancellation.signal;
  const replacement = pendingModelRuntimeReplacement;
  let publicationAgentIds = initialAgentIds;
  const isPublicationCurrent = () =>
    requestEpoch === refreshRequestEpoch && options.isPublicationCurrent?.() !== false;
  const background = options.startup === "background";
  const deferredAgentIds = background ? options.agentIds : undefined;
  const extension = deferredAgentIds?.size ? new AbortController() : undefined;
  const stagedAdmissions: Array<() => void> = [];
  if (replacement) {
    replacement.deferredAgentIds = deferredAgentIds;
  }
  const startup =
    options.startup && options.catalogMode === "static" && replacement
      ? new PreparedModelRuntimeStartup({
          replacement,
          background,
          owners: () => owners.values(),
          isCurrent: () =>
            pendingModelRuntimeReplacement === replacement &&
            requestEpoch === refreshRequestEpoch &&
            (options.isStartupCurrent ?? options.isPublicationCurrent)?.() !== false,
          refreshCatalogs: refreshCommittedProviderCatalogs,
          timeoutMs: modelRuntimeBuildTimeoutMs,
          warn: (message) => log.warn(message),
          publish: (readyOwners) => {
            replyDispatchPublication.rebuild(readyOwners);
            notifyPreparedModelRuntimePublication({ phase: "published" });
          },
          onDegraded: (publish) => {
            const transaction = authPublication.releaseAdopted(replacement.gateId);
            if (!transaction) {
              return;
            }
            void publicationQueue
              .enqueue(async () => {
                if (
                  requestEpoch !== refreshRequestEpoch ||
                  !authPublication.isCurrent(transaction)
                ) {
                  return;
                }
                await drainPendingAuthMutations((failure) => {
                  if (requestEpoch === refreshRequestEpoch) {
                    commitAuthPublication(
                      transaction,
                      failure,
                      pendingModelRuntimeReplacement === replacement ? publish : undefined,
                    );
                  }
                }, options.pluginMetadataSnapshot);
              })
              .catch((error: unknown) => log.warn(`startup auth refresh failed: ${String(error)}`));
          },
        })
      : undefined;
  if (startup && replacement && extension) {
    void startup.release.then(() => {
      replacement.checkBuildExtension = () => {
        if (
          acquisitionSignal.reason instanceof PreparedModelRuntimePublicationSupersededError ||
          (replacement.degraded && !isPublicationCurrent())
        ) {
          extension.abort();
        }
      };
      replacement.checkBuildExtension();
    });
  }
  const rejectReplacement = (error: Error) => {
    if (replacement && pendingModelRuntimeReplacement !== replacement) {
      return;
    }
    if (requestEpoch === refreshRequestEpoch) {
      if (replacement) {
        if (deferredAgentIds?.size) {
          for (const [key, owner] of owners) {
            if (owner.provenance !== "configured") {
              continue;
            }
            if (owner.input.agentId && deferredAgentIds.has(owner.input.agentId)) {
              owners.delete(key);
              owner.generation += 1;
              retirePreparedModelRuntimeGeneration(owner);
              releasePreparedPluginPublication(owner);
            } else if (
              replacement.degraded &&
              isPreparedModelRuntimeOwnerInRefreshScope(owner, publicationAgentIds) &&
              owner.needsRefresh &&
              !owner.pending &&
              !owner.refreshError
            ) {
              recordPreparedModelRuntimeFailure(owner, error);
            }
          }
          replyDispatchPublication.remove(deferredAgentIds);
        }
        if (replacement.degraded) {
          const settledProfiles = authPublication.rejectReplacement(replacement, error);
          const restored = startup?.update("rejected", settledProfiles);
          pendingModelRuntimeReplacement = undefined;
          if (settledProfiles && !restored) {
            failInvalidatedModelRuntimePublication(error);
          }
          return;
        }
      }
      updateOwnersForScopedRefresh(owners, publicationAgentIds, error, {
        clearPending: true,
        resetPluginGeneration: !options.preservePluginGenerations,
      });
    }
    rejectPendingPreparedModelRuntimeReplacement(replacement?.gateId, error);
    if (requestEpoch === refreshRequestEpoch) {
      startup?.update("rejected");
    }
  };
  const commitReplacement = (configuredOwners: readonly PreparedModelRuntimeOwner[]) => {
    if (!replacement || pendingModelRuntimeReplacement !== replacement) {
      return;
    }
    if (!isPublicationCurrent()) {
      rejectReplacement(
        new PreparedModelRuntimePublicationSupersededError(
          "prepared model runtime publication was superseded",
        ),
      );
      return;
    }
    const adoptedAuthTransaction = authPublication.prepareAdoptedCommit(replacement);
    for (const publish of stagedAdmissions) {
      publish();
    }
    if (deferredAgentIds?.size) {
      for (const owner of configuredOwners) {
        const id = owner.input.agentId;
        if (
          id &&
          deferredAgentIds.has(id) &&
          !readPublishedModelRuntimeSnapshot(owners, owner.input)
        ) {
          throw owner.refreshError ?? new Error(`Agent ${id} model preparation has not published`);
        }
      }
    }
    const ready =
      deferredAgentIds?.size && replacement.degraded
        ? PreparedModelRuntimeStartup.updateRemaining(owners.values(), true)
        : undefined;
    replyDispatchPublication.rebuild(ready ?? owners.values());
    pendingModelRuntimeReplacement = undefined;
    if (!ready) {
      startup?.complete();
    }
    const authOwners =
      adoptedAuthTransaction && authPublication.finishPublication(adoptedAuthTransaction, owners);
    replacement.resolve();
    notifyPreparedModelRuntimePublication({ phase: "published" });
    refreshCommittedProviderCatalogs(
      authOwners?.size ? new Set([...configuredOwners, ...authOwners]) : configuredOwners,
    );
  };
  const publication = publicationQueue
    .enqueue(async () => {
      if (!isPublicationCurrent()) {
        return;
      }
      const currentConfig = typeof config === "function" ? await config() : config;
      if (!isPublicationCurrent()) {
        return;
      }
      publicationAgentIds = forceFullRefresh
        ? undefined
        : resolveSafeRefreshAgentIds(currentConfig, options, owners);
      retainedGatewayRunOwners.clear(owners);
      // The queue retains isPublicationCurrent. Keep the batch local to this task so a
      // surviving owner cannot pin its retired siblings after publication.
      let refreshOptions = { ...options, agentIds: publicationAgentIds };
      const deadline = {
        buildTimeoutMs: !startup
          ? modelRuntimeBuildTimeoutMs
          : background
            ? resolveTimeoutMs("gateway.deferred-model-build", 600_000, currentConfig)
            : undefined,
        extension: startup &&
          extension && { signal: extension.signal, afterMs: modelRuntimeBuildTimeoutMs },
      };
      const prepare = () =>
        configuredRefresh.refreshPreparedModelRuntimeSnapshotsNow(currentConfig, refreshOptions, {
          owners,
          agentBuildCompletions,
          gatewayLifecycleActive: isPreparedModelRuntimeGatewayLifecycleActive(),
          isPublicationCurrent,
          ...deadline,
          progress: startup && {
            ...startup.progress,
            admission: deferredAgentIds && { agentIds: deferredAgentIds, staged: stagedAdmissions },
          },
          acquisitionSignal,
          onPluginGenerationRetired: modelRuntimeRecovery.recoverPlugin,
        });
      const configuredOwners = await prepare().catch((error: unknown) => {
        if (
          !options.retryRetiredPluginGeneration ||
          !(error instanceof PreparedModelRuntimePluginGenerationRetiredError) ||
          !isPublicationCurrent() ||
          acquisitionSignal.aborted
        ) {
          throw error;
        }
        refreshOptions = {
          ...refreshOptions,
          preservePluginGenerations: false,
          pluginMetadataSnapshot: undefined,
        };
        // Leave the retired operation scope; the process owns the current cache.
        return runOutsidePluginCache(prepare);
      });
      if (!isPublicationCurrent()) {
        return;
      }
      const drain = () =>
        drainPendingAuthMutations(
          () => {
            if (
              deferredAgentIds?.size &&
              replacement?.degraded &&
              pendingModelRuntimeReplacement === replacement
            ) {
              authPublication.adopt(replacement.gateId);
            }
            try {
              commitReplacement(configuredOwners);
            } catch (error) {
              rejectReplacement(toStringifiedError(error));
              throw error;
            }
          },
          refreshOptions.pluginMetadataSnapshot,
          replacement && { replacement, deadline },
        );
      if (replacement?.degraded) {
        await publicationQueue.enqueue(drain);
      } else {
        await drain();
      }
    }, startup?.release)
    .then(
      () => commitReplacement([]),
      (error: unknown) => {
        const refreshError = toStringifiedError(error);
        rejectReplacement(refreshError);
        throw refreshError;
      },
    );
  return publicationQueue.complete(publication, isPublicationCurrent, options, startup);
}

function commitAuthPublication(
  transaction: PreparedModelRuntimeAuthTransaction,
  failure?: Error,
  publishStartup?: () => void,
): void {
  if (profileLifetime.signal.aborted || !authPublication.isCurrent(transaction)) {
    return;
  }
  const replacement = getBlockingReplacement();
  if (replacement) {
    authPublication.adoptTransaction(transaction, replacement.gateId);
    return;
  }
  const publishedOwners = authPublication.finishPublication(transaction, owners);
  if (failure) {
    if (!pendingModelRuntimeReplacement?.restoreReadyProfiles?.()) {
      failInvalidatedModelRuntimePublication(failure);
    }
  } else if (publishStartup) {
    publishStartup();
  } else if (!publishedOwners) {
    pendingModelRuntimeReplacement?.restoreReadyProfiles?.();
  } else if (
    pendingModelRuntimeReplacement?.degraded ||
    (getPreparedModelRuntimeStartupStatus()?.pendingAgents.length &&
      [...publishedOwners].some((owner) => owner.provenance === "configured")) ||
    configuredOwnersAreRequestVisible(owners)
  ) {
    notifyPreparedModelRuntimePublication({ phase: "published" });
  }
  if (publishedOwners?.size) {
    refreshCommittedProviderCatalogs(publishedOwners);
  }
}

async function drainPendingAuthMutations(
  commit?: (failure?: Error) => void,
  pluginMetadataSnapshot?: PreparedModelRuntimeRefreshOptions["pluginMetadataSnapshot"],
  completion?: {
    replacement: PreparedModelRuntimeReplacement;
    deadline: PreparedModelRuntimeBuildDeadline;
  },
): Promise<void> {
  const completing = completion?.replacement;
  let componentFailure: Error | undefined;
  const acquisitionSignal = profileLifetime.signal;
  await authPublication.drain({
    holdUntilCommit: completing?.deferredAgentIds,
    deferredAgentIds: () =>
      pendingModelRuntimeReplacement === completing
        ? undefined
        : pendingModelRuntimeReplacement?.deferredAgentIds,
    owners,
    publish: async (
      ownersToPublish,
      includeCredentialProviders,
      reuseGenerations,
      isBuildCurrent,
      heldForAdmission,
    ) =>
      await publishPreparedModelRuntimeOwnerBatch({
        ownersToPublish,
        isBuildCurrent,
        acquisitionSignal,
        isPublicationCurrent: () => !acquisitionSignal.aborted,
        owners,
        agentBuildCompletions,
        ...(heldForAdmission && completion
          ? completion.deadline
          : { buildTimeoutMs: modelRuntimeBuildTimeoutMs }),
        pluginMetadataSnapshot,
        ...(includeCredentialProviders ? { includeCredentialProviders: true } : {}),
        selectPluginGeneration: reuseGenerations ? (owner) => owner.pluginGeneration : undefined,
      }),
    publishOwners: (publishedOwners) => {
      acquisitionSignal.throwIfAborted();
      replyDispatchPublication.replace(publishedOwners);
      if (!getBlockingReplacement()) {
        PreparedModelRuntimeStartup.updateRemaining(
          owners.values(),
          !pendingModelRuntimeReplacement,
        );
      }
    },
    onComponentPublished: () => {
      if (completing?.degraded && pendingModelRuntimeReplacement === completing) {
        notifyPreparedModelRuntimePublication({ phase: "published" });
      }
    },
    commit: () => commit?.(componentFailure),
    onOwnerFailure: (error) => {
      const refreshError = toStringifiedError(error);
      if (pendingModelRuntimeReplacement?.degraded) {
        if (!completing) {
          componentFailure ??= refreshError;
        } else if (completing === pendingModelRuntimeReplacement && !acquisitionSignal.aborted) {
          completing.restoreReadyProfiles?.();
        }
      } else {
        failInvalidatedModelRuntimePublication(refreshError);
      }
      log.warn(`auth-triggered model runtime refresh failed: ${String(refreshError)}`);
    },
  });
}

const renewOwnersForOAuth = createPreparedModelRuntimeOAuthRenewal({
  owners,
  track: publicationQueue.track,
  replace: remoteCatalogPublication.replaceOwnersAfterOAuthRenewal,
  invalidate: invalidateForAuthMutation,
});

function handleAuthMutation(event: PreparedModelRuntimeAuthMutation): void {
  if (event.oauthRenewal === "settled") {
    renewOwnersForOAuth(event);
  } else if (!event.oauthRenewal) {
    invalidateForAuthMutation(event);
  }
}

function invalidateForAuthMutation(event: PreparedModelRuntimeAuthMutation): void {
  const { invalidatedOwners, invalidatedConfiguredAgentIds } =
    invalidatePreparedModelRuntimeOwnersForAuthMutation(owners, event);
  enqueueOwnerRefresh(invalidatedOwners, invalidatedConfiguredAgentIds, event.profileSetChanged);
}

function enqueueOwnerRefresh(
  invalidatedOwners: readonly PreparedModelRuntimeOwner[],
  invalidatedConfiguredAgentIds: ReadonlySet<string>,
  profileSetChanged = false,
): void {
  if (invalidatedOwners.length === 0) {
    return;
  }
  replyDispatchPublication.remove(invalidatedConfiguredAgentIds);
  const transaction = authPublication.enqueue(invalidatedOwners, profileSetChanged);
  const deferred = pendingModelRuntimeReplacement?.degraded
    ? pendingModelRuntimeReplacement.deferredAgentIds
    : undefined;
  if (
    deferred?.size &&
    invalidatedOwners.every(({ input }) => input.agentId && deferred.has(input.agentId))
  ) {
    return;
  }
  if (getBlockingReplacement()) {
    authPublication.adoptTransaction(transaction, getBlockingReplacement()!.gateId);
    notifyPreparedModelRuntimePublication({ phase: "invalidated" });
    return;
  }
  if (!authPublication.claimPublication(transaction)) {
    notifyPreparedModelRuntimePublication({ phase: "invalidated" });
    return;
  }
  const publish = async () => {
    if (getBlockingReplacement()) {
      authPublication.adoptTransaction(transaction, getBlockingReplacement()!.gateId);
      return;
    }
    await drainPendingAuthMutations((failure) => commitAuthPublication(transaction, failure));
  };
  const publication = runInDetachedAsyncContext(() =>
    modelRuntimeDrain.runAfter(publicationQueue, publish),
  );
  notifyPreparedModelRuntimePublication({ phase: "invalidated" });
  void publication.catch((error: unknown) => {
    if (!authPublication.isCurrent(transaction)) {
      return;
    }
    if (getBlockingReplacement()) {
      authPublication.adoptTransaction(transaction, getBlockingReplacement()!.gateId);
      return;
    }
    if (error instanceof PreparedModelRuntimePublicationSupersededError) {
      return;
    }
    const refreshError = toStringifiedError(error);
    authPublication.reject(transaction, refreshError);
    notifyPreparedModelRuntimePublication({ phase: "failed", error: refreshError });
    log.warn(`auth-triggered model runtime refresh failed: ${String(refreshError)}`);
  });
}

registerRuntimeAuthProfileStoreMutationListener(handleAuthMutation);
bindPreparedRuntimeAuthMaterializationPublisher(owners, notifyPreparedModelRuntimePublication);

async function resetPreparedModelRuntimeSnapshotsForTest(): Promise<void> {
  await closePreparedModelRuntimeSnapshots();
  modelRuntimeBuildTimeoutMs = DEFAULT_MODEL_RUNTIME_BUILD_TIMEOUT_MS;
}

if (process.env.VITEST || process.env.NODE_ENV === "test") {
  (globalThis as Record<PropertyKey, unknown>)[Symbol.for("openclaw.preparedModelRuntimeTestApi")] =
    {
      resetPreparedModelRuntimeSnapshotsForTest,
      getPreparedModelRuntimeOwnerCountForTest: () => owners.size,
      setModelRuntimeBuildTimeoutMsForTest: (timeoutMs: number) => {
        modelRuntimeBuildTimeoutMs = timeoutMs;
      },
    };
}
