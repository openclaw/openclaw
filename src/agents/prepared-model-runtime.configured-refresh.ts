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
import { normalizeAgentId } from "../routing/session-key.js";
import { prepareSharedAuthStoreOwnership } from "./auth-profiles/path-resolve.async.js";
import {
  resolveAgentRuntimePluginLoadPlan,
  resolveAgentRuntimePluginSelections,
} from "./harness/runtime-plugin-load-plan.js";
import { configuredOwnersAreRequestVisible } from "./prepared-model-runtime-materializations.js";
import {
  collectPreparedModelRuntimeConfiguredRefs,
  customContextProviderIds,
} from "./prepared-model-runtime.configured.js";
import { PreparedModelRuntimePublicationSupersededError } from "./prepared-model-runtime.errors.js";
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
  refreshCommittedProviderCatalogs,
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
    replaceOwnersAfterOAuthRenewal: replaceOwnersAfterOAuthRenewalNow.bind(null, host),
  };
}

async function replaceOwnersAfterOAuthRenewalNow(
  host: PreparedModelRuntimeCatalogPublicationHost,
  affected: ReadonlySet<PreparedModelRuntimeOwner>,
): Promise<boolean> {
  if (
    host.getPendingReplacement() ||
    [...affected].some(
      ({ pending, provenance }) =>
        pending !== undefined || provenance === "explicit" || provenance === "standalone",
    )
  ) {
    return false;
  }
  const replaced = await runOutsideRemoteModelCatalogSnapshot(() =>
    publishPreparedModelRuntimeReplacement(host, { affected }),
  );
  if (replaced && configuredOwnersAreRequestVisible(host.owners)) {
    notifyPreparedModelRuntimePublication({ phase: "published", modelFactsChanged: false });
    refreshCommittedProviderCatalogs(
      [...affected].flatMap(({ input }) => host.owners.get(ownerKey(input)) ?? []),
    );
  }
  return replaced;
}

function advancePreparedModelRuntimeConfigNow(
  host: PreparedModelRuntimeCatalogPublicationHost,
  config: OpenClawConfig,
  options?: { retireAgentIds?: ReadonlySet<string> },
): void {
  const retireAgentIds = options?.retireAgentIds;
  if (retireAgentIds?.size) {
    const retiredConfiguredIds = new Set<string>();
    for (const [key, owner] of host.owners) {
      if (owner.input.readOnly || owner.provenance === "ephemeral" || !owner.input.agentId) {
        continue;
      }
      const normalizedId = normalizeAgentId(owner.input.agentId);
      if (!retireAgentIds.has(normalizedId)) {
        continue;
      }
      host.owners.delete(key);
      owner.generation += 1;
      retirePreparedModelRuntimeGeneration(owner);
      releasePreparedPluginPublication(owner);
      if (owner.provenance === "configured") {
        retiredConfiguredIds.add(normalizedId);
      }
    }
    if (retiredConfiguredIds.size > 0) {
      host.replyDispatchPublication.remove(retiredConfiguredIds);
    }
  }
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
            publishPreparedModelRuntimeReplacement(host, { remote: { catalog, previous } }),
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
  for (const [key, owner] of owners) {
    if (!isPreparedModelRuntimeOwnerInRefreshScope(owner, options.agentIds)) {
      continue;
    }
    if (!knownKeys.has(key) && (gatewayLifecycleActive || owner.provenance === "configured")) {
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
  await publishPreparedModelRuntimeOwnerBatch({
    ownersToPublish: candidates,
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
  return candidates;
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

function inheritCatalogInventory(
  replacement: PreparedModelRuntimeOwner,
  { catalogInventory, catalogAttempt, catalogStale }: PreparedModelRuntimeOwner,
): void {
  Object.assign(replacement, { catalogInventory, catalogAttempt, catalogStale });
}

async function prepareReplacementCatalogs(
  claims: readonly { owner: PreparedModelRuntimeOwner }[],
  candidates: readonly PreparedModelRuntimeOwner[],
  signal: AbortSignal,
  buildTimeoutMs: number,
): Promise<void> {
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
}

async function publishPreparedModelRuntimeReplacement(
  host: PreparedModelRuntimeCatalogPublicationHost,
  {
    remote,
    affected,
  }: {
    remote?: { catalog: ActiveRemoteModelCatalog; previous: ActiveRemoteModelCatalog | null };
    affected?: ReadonlySet<PreparedModelRuntimeOwner>;
  },
): Promise<boolean> {
  const includesOwner = (owner: PreparedModelRuntimeOwner) => affected?.has(owner) ?? true;
  const claims = [...host.owners.values()]
    .filter((owner) => owner.provenance === "configured" && includesOwner(owner))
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
    const candidate = prepareModelRuntimeOwner(
      input,
      "configured",
      remote ? "static" : owner.catalogMode,
    );
    const inventory = owner.catalogInventory;
    if (!remote) {
      candidate.pluginGeneration = owner.pluginGeneration;
      inheritCatalogInventory(candidate, owner);
    } else if (inventory) {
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
      selectPluginGeneration: (candidate) => candidate.pluginGeneration,
    });
    if (remote) {
      await prepareReplacementCatalogs(claims, candidates, signal, buildTimeoutMs);
    }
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
          "A replaced model runtime owner retired before publication",
        );
      }
      for (const [index, candidate] of candidates.entries()) {
        advancePreparedModelRuntimeOwnerConfig(candidate, claims[index]!.owner.input.config);
        if (!remote) {
          inheritCatalogInventory(candidate, claims[index]!.owner);
        }
      }
      const commitDispatch = remote
        ? host.replyDispatchPublication.stage(candidates)
        : () => host.replyDispatchPublication.replace(candidates);
      if (remote && !publishRemoteModelCatalogSnapshot(remote.catalog, remote.previous)) {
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
        if (owner.provenance !== "configured" && includesOwner(owner)) {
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
