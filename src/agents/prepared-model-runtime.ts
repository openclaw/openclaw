/** Lifecycle-owned auth/model discovery snapshots for agent runs. */
import { toStringifiedError } from "@openclaw/normalization-core/error-coercion";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { materializeErrorStack, throwSettledAggregate } from "../infra/error-graph-internal.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { enqueueKeyedTask } from "../plugin-sdk/keyed-async-queue.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { getPreparedSharedAuthStoreOwnership } from "./auth-profiles/path-resolve.js";
import { registerRuntimeAuthProfileStoreMutationListener } from "./auth-profiles/runtime-snapshots.js";
import type { ModelCatalogSnapshot } from "./model-catalog.types.js";
import { assertPreparedModelRuntimeAdmissionCanWait } from "./prepared-model-runtime-admission.js";
import {
  PreparedModelRuntimeAuthPublicationOwner,
  invalidatePreparedModelRuntimeOwnersForAuthMutation,
  type PreparedModelRuntimeAuthMutation,
} from "./prepared-model-runtime-auth-publication.js";
import { acquirePreparedModelRuntimeLeaseFromOwners } from "./prepared-model-runtime-lease.js";
import {
  configuredOwnersAreRequestVisible,
  bindPreparedRuntimeAuthMaterializationPublisher,
} from "./prepared-model-runtime-materializations.js";
import * as configuredRefresh from "./prepared-model-runtime.configured-refresh.js";
import {
  capturePreparedModelRuntimeLifetime,
  closePreparedModelRuntimeSnapshots,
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
  resolveConfiguredOwner,
  resolvePublishedOwner,
  isPreparedModelRuntimeGatewayLifecycleActive,
  setPreparedModelRuntimeGatewayLifecycleActive,
  readPublishedModelRuntimeSnapshot,
  resolvePreparedModelRuntimeOwnerBySnapshot,
  preparedModelRuntimeConfigsMatch,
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
import { notifyPreparedModelRuntimePublication } from "./prepared-model-runtime.publication-events.js";
import { PreparedModelRuntimePublicationQueue } from "./prepared-model-runtime.publication-queue.js";
import {
  createPublishedModelRuntimeAccess,
  loadPreparedModelRuntimeOwner,
  refreshPublishedModelRuntimeCatalog,
  retainPublishedModelRuntimeOwner,
} from "./prepared-model-runtime.published-owner.js";
import {
  refreshCommittedProviderCatalogs,
  createPreparedModelRuntimeRecovery,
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
import { setPreparedModelRuntimeStartupStatus } from "./prepared-model-runtime.startup-status.js";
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
// Match channel startup grace. Startup releases its foreground wait at this
// deadline; the completion chain continues to own acquisition and serialization.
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
    // Completed process teardown ends the previous refresh admission fence.
    refreshCancellation = new AbortController();
    releaseProcessLifetime = registerPreparedModelRuntimeClose(closeModelRuntime);
  }
  return assertCurrent;
}

/** Seal refresh admission and cancel acquisition after every Gateway fences admission. */
export function cancelPreparedModelRuntimeRefresh(): void {
  if (releaseProcessLifetime && refreshCancellation.signal.aborted) {
    return;
  }
  captureModelRuntimeLifetime();
  // Fence pending publications before cancellation can reenter a provider callback.
  refreshRequestEpoch += 1;
  refreshCancellation.abort(new Error("prepared model runtime acquisition stopped for shutdown"));
}

async function closeModelRuntime(error: Error): Promise<void> {
  refreshRequestEpoch += 1;
  authPublication.reset(error);
  pendingModelRuntimeReplacement?.reject(error);
  pendingModelRuntimeReplacement = undefined;
  setPreparedModelRuntimeStartupStatus(undefined);
  // The final generation owner observes failures after all build and caller joins.
  void closeEphemeralPreparedModelRuntimeResources().catch(() => {});
  const closingOwners = [...owners.values()];
  owners.clear();
  closingOwners.forEach(retirePreparedModelRuntimeGeneration);
  retainedDirectRunOwners.clear(owners);
  retainedGatewayRunOwners.clear(owners);
  setPreparedModelRuntimeGatewayLifecycleActive(false);
  replyDispatchPublication.clear();
  refreshCancellation.abort(error);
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

/** Retire deleted-agent publications before closing readers that their builds can reopen. */
export async function retirePreparedModelRuntimeAgent(
  target: AgentRuntimeRetirement,
): Promise<void> {
  await retirePreparedModelRuntimeAgentOwners(target, preparedModelRuntimeLeaseContext);
}

/** Resolves a published owner or activates a standalone lifecycle owner. */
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

/** Borrows the selected publication without changing its activation or retention policy. */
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

/** Retains existing execution owners, including switched-away models, without loading plugins. */
export async function acquireAgentRuntimeCleanupRegistries(agentDir: string) {
  return await acquireRetainedAgentRuntimeCleanupRegistries(
    normalizeOptionalDir(agentDir),
    preparedModelRuntimeLeaseContext,
  );
}

/** Returns an already-published generation without starting discovery. */
export function getPreparedModelRuntimeSnapshot(
  rawInput: PreparedModelRuntimeInput,
): PreparedModelRuntimeSnapshot | undefined {
  return getBlockingReplacement(rawInput)
    ? undefined
    : readPublishedModelRuntimeSnapshot(owners, rawInput);
}

/** Cleanup borrows the workspace's published inbound registrations without rebuilding a run. */
export function getPreparedInboundPluginRegistry(input: PreparedModelRuntimeInput) {
  const snapshot = getPreparedModelRuntimeSnapshot(input);
  const owner = snapshot && resolvePreparedModelRuntimeOwnerBySnapshot(snapshot);
  return owner && preparedModelRuntimeConfigsMatch(owner.input.config, input.config)
    ? owner.pluginGeneration?.inboundPluginRegistry
    : undefined;
}

/** Reads replacement or selected-owner publication without starting catalog acquisition. */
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

/** Fence new execution while plugin work drains, without withdrawing the active catalog. */
export const beginPreparedModelRuntimePluginDrain = modelRuntimeDrain.begin;

/** Publishes one owner from an explicit startup/activation lifecycle boundary. */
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
  // Explicit discovery gets its full deadline in addition to normal generation preparation.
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

/** Activates lifecycle publication for direct embedded runtimes without a gateway startup. */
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
  // One writer per owner key prevents conflicting config activations from alternately
  // superseding each other's generation while preserving each caller's requested snapshot.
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
        // Gateway startup/reload owns configured identities. Isolated read-only drafts may publish
        // separately, but stale drafts must never replace an overlapping configured generation.
        return undefined;
      }
      // A crossing reload fails this standalone request; the next request selects its new owner.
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
/** Retains the selected publication without activating an unpublished owner. */
export const acquirePreparedModelRuntimeSnapshot = publishedModelRuntime.acquire;
/** Returns the published snapshot; only passive catalog reads may bypass execution drainage. */
export const prepareModelRuntimeSnapshot = publishedModelRuntime.prepare;

/** Acquires a run generation from configured facts; full catalog discovery is explicit. */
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

/** Acquires an exact read-only generation scoped to the returned lease. */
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

/** Initializes or refreshes inventory on catalog demand; turn admission remains static. */
export async function refreshPreparedModelRuntimeCatalog(
  snapshot: PreparedModelRuntimeSnapshot,
  options: PreparedModelCatalogRefreshOptions = {},
): Promise<ModelCatalogSnapshot | undefined> {
  return await refreshPublishedModelRuntimeCatalog(snapshot, owners, options);
}

/** Invalidates every published generation before config/plugin runtime replacement. */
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
  refreshCancellation = new AbortController();
  setPreparedModelRuntimeStartupStatus(undefined);
  if (options.agentIds) {
    replyDispatchPublication.remove(options.agentIds);
  } else {
    replyDispatchPublication.clear();
  }
  const requestEpoch = ++refreshRequestEpoch;
  if (options.waitForReplacement) {
    const superseded = pendingModelRuntimeReplacement;
    const replacement = createPreparedModelRuntimeReplacement(options.agentIds);
    pendingModelRuntimeReplacement = replacement;
    // Admission precedes queued work; retain its failure before retiring acquisition.
    publicationQueue.admit(replacement.promise, () => requestEpoch === refreshRequestEpoch);
    authPublication.adopt(replacement.gateId);
    // Superseded readers retry against the newer replacement gate.
    superseded?.resolve();
  } else if (!options.preserveReplacementWait && pendingModelRuntimeReplacement) {
    const cancelled = pendingModelRuntimeReplacement;
    pendingModelRuntimeReplacement = undefined;
    cancelled.resolve();
  }
  const staleError = new Error(reason);
  updateOwnersForScopedRefresh(owners, options.agentIds, staleError, {
    retireStandalone: true,
    resetPluginGeneration: !options.preservePluginGenerations,
  });
  // Fence epochs and admission before cancellation can reenter a plugin callback.
  previousCancellation.abort(new PreparedModelRuntimePublicationSupersededError(reason));
  materializeErrorStack(previousCancellation.signal.reason);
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

/** Rejects readers waiting for a replacement when its owning reload cannot continue. */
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
  authPublication.rejectAdopted(replacement.gateId, replacementError);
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
  publish: refreshPreparedModelRuntimeSnapshots,
});
export const recoverPreparedModelRuntimeCatalogWorker = modelRuntimeRecovery.recoverCatalog;
export const ensureGatewayPreparedModelRuntimeReady = modelRuntimeRecovery.ensureReady;
const remoteCatalogPublication = configuredRefresh.createRemoteCatalogPublication({
  ...preparedModelRuntimeLeaseContext,
  publicationQueue,
  replyDispatchPublication,
  getCancellationSignal: () => refreshCancellation.signal,
  // Catalog adoption also waits for a degraded startup's final publication.
  getPendingReplacement: () =>
    (modelRuntimeDrain.pending ?? pendingModelRuntimeReplacement)?.promise,
  onPluginGenerationRetired: modelRuntimeRecovery.recoverPlugin,
});
export const { applyRemoteModelCatalogUpdate, advancePreparedModelRuntimeConfig } =
  remoteCatalogPublication;

/** Serializes config/plugin publications so only the latest completed refresh retires owners. */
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
  // Admit replacement and Gateway lifetime synchronously before this task can be superseded.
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
  const startup =
    options.startup === true && options.catalogMode === "static" && replacement
      ? new PreparedModelRuntimeStartup({
          replacement,
          owners: () => owners.values(),
          isCurrent: () => pendingModelRuntimeReplacement === replacement && isPublicationCurrent(),
          timeoutMs: modelRuntimeBuildTimeoutMs,
          warn: (message) => log.warn(message),
          publish: (readyOwners) => {
            replyDispatchPublication.rebuild(readyOwners);
            notifyPreparedModelRuntimePublication({ phase: "published" });
          },
          onDegraded: (publish) => {
            authPublication.releaseAdopted(replacement.gateId);
            void publicationQueue
              .enqueue(async () => {
                if (isPublicationCurrent()) {
                  await drainPendingAuthMutations(publish, options.pluginMetadataSnapshot);
                }
              })
              .catch((error: unknown) => log.warn(`startup auth refresh failed: ${String(error)}`));
          },
        })
      : undefined;
  const rejectReplacement = (error: Error) => {
    if (requestEpoch === refreshRequestEpoch) {
      // A lost external claim can leave partially built owners; fence them even without a successor.
      updateOwnersForScopedRefresh(owners, publicationAgentIds, error, {
        clearPending: true,
        resetPluginGeneration: !options.preservePluginGenerations,
      });
    }
    rejectPendingPreparedModelRuntimeReplacement(replacement?.gateId, error);
  };
  const commitReplacement = () => {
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
    const adoptedAuthTransaction = authPublication.prepareAdoptedCommit(replacement.gateId);
    replyDispatchPublication.rebuild(owners.values());
    pendingModelRuntimeReplacement = undefined;
    startup?.complete();
    if (adoptedAuthTransaction) {
      authPublication.resolve(adoptedAuthTransaction, owners);
    }
    replacement.resolve();
    // Publication listeners may synchronously read the committed owner. Clear the lifecycle
    // gate before announcing availability so they cannot observe a false missing generation.
    notifyPreparedModelRuntimePublication({ phase: "published" });
    // Auth mutations adopted into this replacement were rebuilt by it as well.
    refreshCommittedProviderCatalogs(
      owners.values(),
      publicationAgentIds && adoptedAuthTransaction
        ? new Set([...publicationAgentIds, ...adoptedAuthTransaction.rebuiltAgentIds])
        : publicationAgentIds,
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
      await configuredRefresh.refreshPreparedModelRuntimeSnapshotsNow(
        currentConfig,
        { ...options, agentIds: publicationAgentIds },
        {
          owners,
          agentBuildCompletions,
          gatewayLifecycleActive: isPreparedModelRuntimeGatewayLifecycleActive(),
          isPublicationCurrent,
          buildTimeoutMs: modelRuntimeBuildTimeoutMs,
          progress: startup?.progress,
          acquisitionSignal,
          onPluginGenerationRetired: modelRuntimeRecovery.recoverPlugin,
        },
      );
      if (!isPublicationCurrent()) {
        return;
      }
      const drain = () =>
        drainPendingAuthMutations(
          // The final queue check, dispatch rebuild, and replacement resolution are one synchronous
          // commit. A mutation before it is adopted; a mutation after it starts a new auth transaction.
          commitReplacement,
          options.pluginMetadataSnapshot,
        );
      if (replacement?.degraded) {
        await publicationQueue.enqueue(drain);
      } else {
        await drain();
      }
    }, startup?.release)
    .then(commitReplacement, (error: unknown) => {
      const refreshError = toStringifiedError(error);
      if (replacement?.degraded && isPublicationCurrent()) {
        startup?.update(true);
        if (pendingModelRuntimeReplacement === replacement) {
          pendingModelRuntimeReplacement = undefined;
        }
      } else {
        rejectReplacement(refreshError);
      }
      throw refreshError;
    });
  return publicationQueue.complete(publication, isPublicationCurrent, options, startup);
}

async function drainPendingAuthMutations(
  commit?: () => void,
  pluginMetadataSnapshot?: PreparedModelRuntimeRefreshOptions["pluginMetadataSnapshot"],
): Promise<void> {
  await authPublication.drain({
    owners,
    publish: async (ownersToPublish, includeCredentialProviders, reuseGenerations) =>
      await publishPreparedModelRuntimeOwnerBatch({
        ownersToPublish,
        owners,
        agentBuildCompletions,
        buildTimeoutMs: modelRuntimeBuildTimeoutMs,
        pluginMetadataSnapshot,
        ...(includeCredentialProviders ? { includeCredentialProviders: true } : {}),
        selectPluginGeneration: reuseGenerations ? (owner) => owner.pluginGeneration : undefined,
      }),
    publishOwners: (publishedOwners) => replyDispatchPublication.replace(publishedOwners),
    commit,
    onOwnerFailure: (error) => {
      const refreshError = toStringifiedError(error);
      notifyPreparedModelRuntimePublication({ phase: "failed", error: refreshError });
      log.warn(`auth-triggered model runtime refresh failed: ${String(refreshError)}`);
    },
  });
}

function invalidateForAuthMutation(event: PreparedModelRuntimeAuthMutation): void {
  const { invalidatedOwners, invalidatedConfiguredAgentIds } =
    invalidatePreparedModelRuntimeOwnersForAuthMutation(owners, event);
  if (invalidatedOwners.length === 0) {
    // A first owner reads the already-published auth snapshot while it builds. Replaying an earlier
    // mutation would immediately stale that initial generation even though no prior owner existed.
    return;
  }
  replyDispatchPublication.remove(invalidatedConfiguredAgentIds);
  const transaction = authPublication.enqueue(invalidatedOwners, event.profileSetChanged);
  if (getBlockingReplacement()) {
    // The active config transaction drains this event before its atomic dispatch commit. Retire
    // the superseded build gate; queuing another task would make this commit depend on future work.
    authPublication.adoptTransaction(transaction, getBlockingReplacement()!.gateId);
    notifyPreparedModelRuntimePublication({ phase: "invalidated" });
    return;
  }
  if (!authPublication.claimPublication(transaction)) {
    notifyPreparedModelRuntimePublication({ phase: "invalidated" });
    return;
  }
  const publish = async () => {
    // A pending replacement gate means a queued config publication owns the next generation:
    // it drains queued auth mutations against the new config and rebuilds/announces the
    // dispatch publication. Rebuilding here would revive stale owners with the old config or
    // throw on them, emitting a spurious failed/published event that wedges chat metadata.
    if (getBlockingReplacement()) {
      authPublication.adoptTransaction(transaction, getBlockingReplacement()!.gateId);
      return;
    }
    await drainPendingAuthMutations(() => {
      // Admission waits only for static publication; account discovery owns a separate lifetime.
      if (getBlockingReplacement()) {
        authPublication.adoptTransaction(transaction, getBlockingReplacement()!.gateId);
        return;
      }
      if (!authPublication.resolve(transaction, owners)) {
        return;
      }
      if (pendingModelRuntimeReplacement?.degraded || configuredOwnersAreRequestVisible(owners)) {
        notifyPreparedModelRuntimePublication({ phase: "published" });
        // Coalesced mutations share this transaction but queue only its first publisher.
        refreshCommittedProviderCatalogs(owners.values(), transaction.rebuiltAgentIds);
      }
    });
  };
  // Wait for plugin replacement without occupying its queue. Publication owns its reads
  // and must outlive the auth emitter's temporary SQLite and plugin invocation scopes.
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

registerRuntimeAuthProfileStoreMutationListener(invalidateForAuthMutation);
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
