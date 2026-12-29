import { isDeepStrictEqual } from "node:util";
import { createRuntimeConfigReader, readRuntimeConfig } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { prepareModelPricingContext } from "../model-catalog/pricing.js";
import {
  captureRemoteModelCatalogStartupSnapshot,
  publishRemoteModelCatalogSnapshot,
  readRemoteModelCatalogUpdate,
  runOutsideRemoteModelCatalogSnapshot,
  withRemoteModelCatalogSnapshot,
  type ActiveRemoteModelCatalog,
  type RemoteCatalogPublicationResult,
} from "../model-catalog/remote-overlay.js";
import {
  listRuntimePluginIdsFromRegistry,
  registryContainsRuntimePluginIds,
} from "../plugins/active-runtime-registry.js";
import { hasConfiguredActivationPath } from "../plugins/gateway-startup-plugin-config.js";
import {
  AgentDeletionPendingError,
  getPendingAgentDeletionWorkAdmissionReason,
} from "../sessions/session-agent-work-admission.js";
import { listAgentIds } from "./agent-scope.js";
import { prepareSharedAuthStoreOwnership } from "./auth-profiles/path-resolve.async.js";
import { resolveAuthProfileDatabaseOwnerId } from "./auth-profiles/sqlite.js";
import {
  resolveAgentRuntimePluginLoadPlan,
  resolveAgentRuntimePluginSelections,
} from "./harness/runtime-plugin-load-plan.js";
import {
  collectPreparedModelRuntimeConfiguredRefs,
  customContextProviderIds,
} from "./prepared-model-runtime.configured.js";
import {
  capturePreparedModelRuntimeRefreshError,
  PreparedModelRuntimePublicationSupersededError,
} from "./prepared-model-runtime.errors.js";
import {
  recordPreparedModelCatalogReplacement,
  retirePreparedModelRuntimeGeneration,
} from "./prepared-model-runtime.lifecycle.js";
import {
  advancePreparedModelRuntimeOwnerConfig,
  ownerKey,
  prepareModelRuntimeOwner,
  publishPreparedModelRuntimeOwnerBatch,
} from "./prepared-model-runtime.owner.js";
import {
  discardPreparedPluginGeneration,
  releasePreparedPluginPublication,
} from "./prepared-model-runtime.plugin-lifetime.js";
import { notifyPreparedModelRuntimePublication } from "./prepared-model-runtime.publication-events.js";
import type { PreparedModelRuntimePublicationQueue } from "./prepared-model-runtime.publication-queue.js";
import {
  collectConfiguredRefreshOwners,
  isPreparedModelRuntimeOwnerInRefreshScope,
  listConfiguredRefreshInputs,
  resolveConfiguredRefreshInput,
  shouldDeferPreparedModelCatalogInventory,
  updateOwnersForScopedRefresh,
} from "./prepared-model-runtime.refresh-scope.js";
import type {
  PreparedModelRuntimeInput,
  PreparedModelRuntimeOwner,
  PreparedModelRuntimeRefreshOptions,
} from "./prepared-model-runtime.types.js";
import type { PreparedReplyDispatchPublicationOwner } from "./prepared-reply-dispatch-runtime.js";

export type PreparedModelRuntimeCatalogPublicationHost = {
  owners: Map<string, PreparedModelRuntimeOwner>;
  agentBuildCompletions: Map<string, Promise<void>>;
  publicationQueue: PreparedModelRuntimePublicationQueue;
  replyDispatchPublication: PreparedReplyDispatchPublicationOwner;
  captureLifetime: () => () => void;
  getCancellationSignal: () => AbortSignal;
  getPendingReplacement: () => Promise<void> | undefined;
  getBuildTimeoutMs: () => number;
  onPluginGenerationRetired: (owner: PreparedModelRuntimeOwner) => void;
  pending?: Promise<RemoteCatalogPublicationResult>;
};

export function createRemoteCatalogPublication(host: PreparedModelRuntimeCatalogPublicationHost) {
  return {
    applyRemoteModelCatalogUpdate: applyRemoteModelCatalogUpdateNow.bind(null, host),
    advancePreparedModelRuntimeConfig: advancePreparedModelRuntimeConfigNow.bind(null, host),
  };
}

function advancePreparedModelRuntimeConfigNow(
  host: PreparedModelRuntimeCatalogPublicationHost,
  config: OpenClawConfig,
): void {
  for (const owner of host.owners.values()) {
    if (!owner.input.readOnly) {
      advancePreparedModelRuntimeOwnerConfig(owner, config);
    }
  }
  host.replyDispatchPublication.advanceConfig(config);
}

function applyRemoteModelCatalogUpdateNow(
  host: PreparedModelRuntimeCatalogPublicationHost,
  getConfig: () => OpenClawConfig,
  signal?: AbortSignal,
): Promise<RemoteCatalogPublicationResult> {
  signal?.throwIfAborted();
  const assertLifetime = host.captureLifetime();
  if (host.pending) {
    return racePromiseWithAbortSignal(host.pending, signal);
  }
  const completion: Promise<RemoteCatalogPublicationResult> = host.publicationQueue.track(
    runOutsideRemoteModelCatalogSnapshot(async (): Promise<RemoteCatalogPublicationResult> => {
      const config = getConfig();
      const update = await readRemoteModelCatalogUpdate(config);
      assertLifetime();
      const replacement = update ? host.getPendingReplacement() : undefined;
      if (replacement) {
        await replacement;
        assertLifetime();
      }
      if (!update) {
        return "unchanged";
      }
      const catalog = update;
      const previous = captureRemoteModelCatalogStartupSnapshot();
      if (previous?.sourceUrl === catalog.sourceUrl) {
        if (previous.revision === catalog.revision) {
          return "unchanged";
        }
        if (previous.generatedAt > catalog.generatedAt) {
          return "superseded";
        }
      }
      try {
        if (
          !(await withRemoteModelCatalogSnapshot(catalog, () =>
            publishPreparedModelRuntimeCatalogReplacement(host, catalog, previous),
          ))
        ) {
          return "superseded";
        }
        notifyPreparedModelRuntimePublication({ phase: "published" });
        return "published";
      } catch (error) {
        if (
          error instanceof PreparedModelRuntimePublicationSupersededError ||
          host.getCancellationSignal().aborted
        ) {
          return "superseded";
        }
        throw error;
      }
    }).finally(() => {
      host.pending = undefined;
    }),
  );
  host.pending = completion;
  return racePromiseWithAbortSignal(completion, signal);
}

function canTransferPluginGeneration(
  owner: PreparedModelRuntimeOwner,
  input: PreparedModelRuntimeInput,
  options: PreparedModelRuntimeRefreshOptions,
): boolean {
  const generation = owner.pluginGeneration;
  const metadataSnapshot = options.pluginMetadataSnapshot;
  const workspaceDir = metadataSnapshot?.workspaceDir ?? input.workspaceDir;
  if (
    !metadataSnapshot ||
    generation?.pluginMetadataSnapshot !== metadataSnapshot ||
    !generation.pluginRegistry ||
    !generation.inboundPluginRegistry ||
    !owner.snapshot ||
    owner.pending ||
    owner.catalogMode !== options.catalogMode ||
    !workspaceDir ||
    !input.runtimePluginSelections?.length ||
    !owner.input.runtimePluginSelections?.length
  ) {
    return false;
  }
  // A provider enabled for another workspace does not prove this workspace prepared the model.
  const prepared = new Set(
    collectPreparedModelRuntimeConfiguredRefs(owner.input.config, input.agentId).map(
      (ref) => ref.value,
    ),
  );
  if (
    !input.runtimePluginSelections.every(({ provider, modelId }) =>
      prepared.has(`${provider}/${modelId}`),
    )
  ) {
    return false;
  }
  const basePluginIds = listRuntimePluginIdsFromRegistry(generation.inboundPluginRegistry);
  const plan = (
    config: OpenClawConfig,
    selections: NonNullable<PreparedModelRuntimeInput["runtimePluginSelections"]>,
  ) =>
    resolveAgentRuntimePluginLoadPlan({
      config,
      workspaceDir,
      basePluginIds,
      selections: resolveAgentRuntimePluginSelections(config, selections),
      metadataSnapshot,
    });
  const previous = plan(owner.input.config, owner.input.runtimePluginSelections);
  const next = plan(input.config, input.runtimePluginSelections);
  return (
    next.pluginIds !== undefined &&
    isDeepStrictEqual(previous.pluginIds, next.pluginIds) &&
    isDeepStrictEqual(previous.config?.plugins, next.config?.plugins) &&
    registryContainsRuntimePluginIds(generation.pluginRegistry, next.pluginIds)
  );
}

function getInputDeletionPendingReason(
  input: PreparedModelRuntimeInput,
): AgentDeletionPendingError | undefined {
  const agentId = input.agentId ?? resolveAuthProfileDatabaseOwnerId(input.agentDir);
  return getPendingAgentDeletionWorkAdmissionReason({ agentId, env: input.env });
}

function retainDeletionPendingOwner(
  owners: Map<string, PreparedModelRuntimeOwner>,
  key: string,
  owner: PreparedModelRuntimeOwner,
  reason: AgentDeletionPendingError,
  pluginMetadataSnapshot: PreparedModelRuntimeRefreshOptions["pluginMetadataSnapshot"],
): void {
  const existing = owners.get(key);
  if (existing !== owner) {
    owners.set(key, owner);
    if (existing) {
      retirePreparedModelRuntimeGeneration(existing);
      releasePreparedPluginPublication(existing);
    }
  }
  const refreshError = capturePreparedModelRuntimeRefreshError(reason);
  owner.needsRefresh = true;
  owner.refreshError = refreshError;
  owner.catalogRecovery = {
    error: refreshError,
    scheduledAttempted: false,
    retryAfter: 0,
    pluginMetadataSnapshot,
  };
}

export async function refreshPreparedModelRuntimeSnapshotsNow(
  config: OpenClawConfig,
  options: PreparedModelRuntimeRefreshOptions,
  context: {
    owners: Map<string, PreparedModelRuntimeOwner>;
    agentBuildCompletions: Map<string, Promise<void>>;
    buildTimeoutMs: number;
    gatewayLifecycleActive: boolean;
    isPublicationCurrent: () => boolean;
    acquisitionSignal: AbortSignal;
    onPluginGenerationRetired: (owner: PreparedModelRuntimeOwner) => void;
    progress?: Parameters<typeof publishPreparedModelRuntimeOwnerBatch>[0]["progress"];
  },
): Promise<PreparedModelRuntimeOwner[]> {
  const readPolicyConfig = context.gatewayLifecycleActive
    ? readRuntimeConfig
    : createRuntimeConfigReader(config);
  await prepareSharedAuthStoreOwnership();
  const { owners, agentBuildCompletions, gatewayLifecycleActive, isPublicationCurrent, progress } =
    context;
  const catalogMode = options.catalogMode ?? "live";
  const staleError = new Error("prepared model runtime owner is stale after config publication");
  const configured = collectConfiguredRefreshOwners(owners.values(), options.agentIds);
  updateOwnersForScopedRefresh(owners, options.agentIds, staleError, {
    retainedConfig: config,
  });
  const entries: Array<{ owner?: PreparedModelRuntimeOwner; input: PreparedModelRuntimeInput }> =
    [];
  const knownKeys = new Set<string>();
  for (const input of listConfiguredRefreshInputs(config, options, owners)) {
    if (options.agentIds && input.agentId && !options.agentIds.has(input.agentId)) {
      continue;
    }
    const key = ownerKey(input);
    if (knownKeys.has(key)) {
      continue;
    }
    knownKeys.add(key);
    const deletionReason = getInputDeletionPendingReason(input);
    if (deletionReason) {
      const existing = owners.get(key);
      const skipped = prepareModelRuntimeOwner(
        { ...input, readPolicyConfig },
        "configured",
        catalogMode,
        existing?.provenance === "configured" ? existing : undefined,
      );
      skipped.onPluginGenerationRetired = context.onPluginGenerationRetired.bind(
        undefined,
        skipped,
      );
      retainDeletionPendingOwner(
        owners,
        key,
        skipped,
        deletionReason,
        options.pluginMetadataSnapshot,
      );
      continue;
    }
    let owner = owners.get(key);
    if (!owner && options.preservePluginGenerations && options.agentIds?.size === 1) {
      const previous = configured.get(ownerKey({ ...input, runtimePluginSelections: undefined }));
      if (previous && canTransferPluginGeneration(previous, input, options)) {
        // Keep the full selection key for readers, including during replacement.
        owners.delete(ownerKey(previous.input));
        owners.set(key, previous);
        owner = previous;
      }
    }
    entries.push({ owner, input: { ...input, readPolicyConfig } });
  }
  let configuredAgentIdSet: Set<string> | undefined;
  for (const [key, owner] of owners) {
    if (!isPreparedModelRuntimeOwnerInRefreshScope(owner, options.agentIds)) {
      continue;
    }
    if (!knownKeys.has(key) && (gatewayLifecycleActive || owner.provenance === "configured")) {
      const deletionReason =
        owner.provenance === "configured" ? getInputDeletionPendingReason(owner.input) : undefined;
      const agentId = owner.input.agentId;
      if (deletionReason && agentId) {
        configuredAgentIdSet ??= new Set(listAgentIds(config));
        if (configuredAgentIdSet.has(agentId)) {
          const nextInput = resolveConfiguredRefreshInput(config, agentId, options, owners);
          const nextKey = ownerKey(nextInput);
          knownKeys.add(nextKey);
          if (nextKey !== key) {
            owners.delete(key);
          }
          const retained = prepareModelRuntimeOwner(
            { ...nextInput, readPolicyConfig },
            "configured",
            catalogMode,
            owner,
          );
          retained.onPluginGenerationRetired = context.onPluginGenerationRetired.bind(
            undefined,
            retained,
          );
          retainDeletionPendingOwner(
            owners,
            nextKey,
            retained,
            deletionReason,
            options.pluginMetadataSnapshot,
          );
          continue;
        }
      }
      owners.delete(key);
      retirePreparedModelRuntimeGeneration(owner);
      releasePreparedPluginPublication(owner);
    }
  }
  const candidates = entries.map(({ owner: existing, input }) => {
    const previousEnvironment = existing?.environmentFingerprint;
    const owner = prepareModelRuntimeOwner(
      input,
      "configured",
      catalogMode,
      existing?.provenance === "configured" ? existing : undefined,
    );
    if (options.preservePluginGenerations && owner.pluginGeneration) {
      const metadata = owner.pluginGeneration.pluginMetadataSnapshot;
      const previous = owner.snapshot?.config;
      if (
        !previous ||
        previousEnvironment !== owner.environmentFingerprint ||
        (options.pluginMetadataSnapshot && metadata !== options.pluginMetadataSnapshot) ||
        metadata.plugins.some(
          (manifest) =>
            manifest.activation?.onConfigPaths?.length &&
            hasConfiguredActivationPath({ manifest, config: previous }) !==
              hasConfiguredActivationPath({ manifest, config }),
        )
      ) {
        owner.pluginGeneration = undefined;
        releasePreparedPluginPublication(owner);
      }
    }
    owner.onPluginGenerationRetired = context.onPluginGenerationRetired.bind(undefined, owner);
    owner.catalogInventory ??= configured.get(
      ownerKey({ ...input, runtimePluginSelections: undefined }),
    )?.catalogInventory;
    return owner;
  });
  let remaining = candidates;
  while (remaining.length > 0) {
    try {
      await publishPreparedModelRuntimeOwnerBatch({
        ownersToPublish: remaining,
        owners,
        agentBuildCompletions,
        buildTimeoutMs: progress ? undefined : context.buildTimeoutMs,
        isPublicationCurrent,
        isBuildCurrent: isPublicationCurrent,
        onBuildStats: options.onBuildStats,
        retainNativeInventory: options.retainNativeInventory,
        selectPluginGeneration: options.preservePluginGenerations
          ? (owner) => owner.pluginGeneration
          : undefined,
        pluginMetadataSnapshot: options.pluginMetadataSnapshot,
        registerEntriesAfterBuildStart: true,
        progress,
        acquisitionSignal: context.acquisitionSignal,
      });
      break;
    } catch (error) {
      if (!(error instanceof AgentDeletionPendingError)) {
        throw error;
      }
      const next: PreparedModelRuntimeOwner[] = [];
      for (const owner of remaining) {
        const deletionReason = getInputDeletionPendingReason(owner.input);
        if (deletionReason) {
          retainDeletionPendingOwner(
            owners,
            ownerKey(owner.input),
            owner,
            deletionReason,
            options.pluginMetadataSnapshot,
          );
          continue;
        }
        next.push(owner);
      }
      if (next.length === remaining.length) {
        throw error;
      }
      remaining = next;
    }
  }
  return remaining;
}

function createCatalogReplacementCallbacks(
  owners: Map<string, PreparedModelRuntimeOwner>,
  signal: AbortSignal,
  recover: (owner: PreparedModelRuntimeOwner) => void,
) {
  const staged = new Map<string, PreparedModelRuntimeOwner>();
  const state = { committed: false };
  return {
    staged,
    state,
    isPublicationCurrent: () => state.committed || !signal.aborted,
    isOwnerRegistered: (key: string, owner: PreparedModelRuntimeOwner) =>
      (state.committed ? owners : staged).get(key) === owner,
    onPluginGenerationRetired: (owner: PreparedModelRuntimeOwner) => {
      if (state.committed) {
        recover(owner);
      }
    },
  };
}

async function publishPreparedModelRuntimeCatalogReplacement(
  host: PreparedModelRuntimeCatalogPublicationHost,
  catalog: ActiveRemoteModelCatalog,
  previous: ActiveRemoteModelCatalog | null,
): Promise<boolean> {
  const claims = [...host.owners.values()]
    .filter((owner) => owner.provenance === "configured")
    .map((owner) => ({ owner, generation: owner.generation, input: owner.input }));
  if (
    !claims.length ||
    claims.some(({ owner }) => !owner.snapshot || owner.needsRefresh || owner.pending !== undefined)
  ) {
    return false;
  }
  const signal = host.getCancellationSignal();
  const buildTimeoutMs = host.getBuildTimeoutMs();
  const publication = createCatalogReplacementCallbacks(
    host.owners,
    signal,
    host.onPluginGenerationRetired,
  );
  const candidates = claims.map(({ owner, input, generation }) => {
    const candidate = prepareModelRuntimeOwner(input, "configured", "static");
    const inventory = owner.catalogInventory;
    if (inventory) {
      const custom = customContextProviderIds(
        input.config,
        owner.pluginGeneration?.pluginMetadataSnapshot,
      );
      if (custom.some((id) => inventory.providers.has(id))) {
        candidate.catalogInventory = { ...inventory, fullProviderDiscovery: undefined };
      }
    }
    candidate.generation = generation;
    candidate.onPluginGenerationRetired = publication.onPluginGenerationRetired.bind(
      undefined,
      candidate,
    );
    return candidate;
  });
  const retireCandidates = () => {
    for (const owner of candidates) {
      owner.generation += 1;
      retirePreparedModelRuntimeGeneration(owner);
    }
  };
  signal.addEventListener("abort", retireCandidates, { once: true });
  try {
    await publishPreparedModelRuntimeOwnerBatch({
      ownersToPublish: candidates,
      owners: publication.staged,
      agentBuildCompletions: host.agentBuildCompletions,
      buildTimeoutMs,
      registerEntriesAfterBuildStart: true,
      acquisitionSignal: signal,
      isPublicationCurrent: publication.isPublicationCurrent,
      isOwnerRegistered: publication.isOwnerRegistered,
    });
    const pricingDeadline = new AbortController();
    const pricingTimer = setTimeout(
      () =>
        pricingDeadline.abort(
          new DOMException("The operation was aborted due to timeout", "TimeoutError"),
        ),
      buildTimeoutMs,
    );
    pricingTimer.unref();
    try {
      const pricingSignal = AbortSignal.any([signal, pricingDeadline.signal]);
      for (const config of new Set(candidates.map((owner) => owner.input.config))) {
        await racePromiseWithAbortSignal(() => prepareModelPricingContext(config), pricingSignal);
      }
    } finally {
      clearTimeout(pricingTimer);
    }
    await racePromiseWithAbortSignal(
      Promise.allSettled(
        candidates.map(async (owner, index) => {
          if (shouldDeferPreparedModelCatalogInventory(claims[index]!.owner)) {
            return;
          }
          await owner.snapshot?.loadFullModelCatalog?.({
            refresh: true,
            changedOnly: true,
            wait: true,
          });
        }),
      ),
      signal,
    );
    await host.publicationQueue.enqueue(async () => {
      signal.throwIfAborted();
      if (
        claims.some(
          ({ owner, generation, input }) =>
            host.owners.get(ownerKey(input)) !== owner ||
            owner.generation !== generation ||
            owner.needsRefresh ||
            owner.pending !== undefined,
        ) ||
        candidates.some((owner) => owner.needsRefresh || !owner.pluginGeneration)
      ) {
        throw new PreparedModelRuntimePublicationSupersededError(
          "A remote catalog owner retired before publication",
        );
      }
      for (const [index, candidate] of candidates.entries()) {
        advancePreparedModelRuntimeOwnerConfig(candidate, claims[index]!.owner.input.config);
      }
      const commitDispatch = host.replyDispatchPublication.stage(candidates);
      if (!publishRemoteModelCatalogSnapshot(catalog, previous)) {
        throw new PreparedModelRuntimePublicationSupersededError(
          "Remote catalog publication lost its accepted predecessor",
        );
      }
      commitDispatch();
      for (const owner of candidates) {
        host.owners.set(ownerKey(owner.input), owner);
      }
      publication.state.committed = true;
      signal.removeEventListener("abort", retireCandidates);
      for (const owner of host.owners.values()) {
        if (owner.provenance !== "configured") {
          owner.needsRefresh = true;
        }
      }
      for (const [index, { owner }] of claims.entries()) {
        const previousSnapshot = owner.snapshot!;
        const replacement = candidates[index]!.snapshot!;
        const providerIds = previousSnapshot.readPendingScopedNativeRefresh?.();
        recordPreparedModelCatalogReplacement(previousSnapshot, replacement);
        owner.generation += 1;
        retirePreparedModelRuntimeGeneration(owner);
        releasePreparedPluginPublication(owner);
        if (providerIds?.length) {
          void replacement
            .loadFullModelCatalog?.({
              providerIds,
              refresh: true,
              requireNativeProviderOwnership: true,
            })
            .catch(() => undefined);
        }
      }
      publication.staged.clear();
    });
    return true;
  } finally {
    signal.removeEventListener("abort", retireCandidates);
    if (!publication.state.committed) {
      retireCandidates();
      await Promise.all(
        candidates.map(async (owner) => {
          releasePreparedPluginPublication(owner);
          if (owner.pluginGeneration) {
            await discardPreparedPluginGeneration(owner.pluginGeneration);
          }
        }),
      );
    }
  }
}
