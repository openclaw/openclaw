/** Lifecycle-owned model catalog access. */
import { getRuntimeConfig } from "../config/config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isAbortError } from "../infra/abort-signal.js";
import { prepareRemoteModelCatalogStartupSnapshot } from "../model-catalog/remote-overlay.js";
import { readRemoteModelCatalogStartupPublication } from "../model-catalog/remote-startup-snapshot.js";
import {
  listAgentIds,
  resolveAgentDir,
  resolveAgentWorkspaceDir,
  resolveAmbientOwnerAgentId,
  resolveNativeModelPrimary,
  tryResolveAmbientOwnerAgentId,
} from "./agent-scope.js";
import { prepareSharedAuthStoreOwnership } from "./auth-profiles/path-resolve.async.js";
import { getPreparedSharedAuthStoreOwnership } from "./auth-profiles/path-resolve.js";
import { isTimeoutError } from "./failover/error.js";
import { resolveLegacyInheritedAuthDir } from "./legacy-inherited-auth-dir.js";
import { findModelInCatalog } from "./model-catalog-lookup.js";
import { PREPARED_MODEL_CATALOG_WORKER_TIMEOUT_MS } from "./model-catalog-timeouts.js";
import type { ModelCatalogEntry, ModelCatalogSnapshot } from "./model-catalog.types.js";
import { modelTransportRoutesMatch } from "./model-compat-catalog.js";
import { resolveModelRuntimePolicy } from "./model-runtime-policy.js";
import { resolveDefaultModelForAgent } from "./model-selection-config.js";
import { resolvePublishedModelCatalogOwner } from "./prepared-model-catalog-owner.js";
import { PreparedModelCatalogConfigReplacedError } from "./prepared-model-catalog.errors.js";
import type { ResolvedPublishedModelCatalogOwner } from "./prepared-model-catalog.types.js";
import {
  getPreparedModelFullCatalogAuth,
  getPreparedModelRuntimeAuthMaterializations,
  loadPreparedModelRuntimeAuth,
  bindPreparedModelRuntimeAuth,
} from "./prepared-model-runtime-auth.js";
import {
  getPreparedModelRuntimeBorrowedSnapshot,
  getPreparedModelRuntimePluginGeneration,
} from "./prepared-model-runtime-generation-scope.js";
import { readCapturedPreparedModelRuntimeCatalog } from "./prepared-model-runtime.capture.js";
import {
  isPreparedModelRuntimeMissingOwnerError,
  PreparedModelRuntimePublicationSupersededError,
} from "./prepared-model-runtime.errors.js";
import { isPreparedModelCatalogFull } from "./prepared-model-runtime.full-catalog.js";
import {
  acquireAgentRunPreparedModelRuntime,
  acquirePreparedModelRuntimeSnapshot,
  acquireReadOnlyPreparedModelRuntime,
  activateStandalonePreparedModelRuntime,
  getPreparedModelRuntimeSnapshot,
  prepareModelRuntimeSnapshot,
  PreparedModelRuntimeOwnerNotPublishedError,
  preparedModelRuntimeConfigsMatch,
  refreshPreparedModelRuntimeCatalog,
  type PreparedModelRuntimeInput,
  type PreparedModelRuntimeSnapshot,
} from "./prepared-model-runtime.js";
import { hasCurrentPreparedModelCatalogReplacement } from "./prepared-model-runtime.lifecycle.js";
import { resolveInventoryInput } from "./prepared-model-runtime.owner.js";
import { prepareScopedReadOnlyModelCatalog } from "./prepared-model-runtime.scoped-catalog.js";
import {
  normalizeThinkingCatalogProviders,
  resolveEffectiveAgentRuntime,
} from "./thinking-runtime.js";
import { resolveDefaultAgentWorkspaceDir } from "./workspace-default-path.js";

export { withPreparedModelRuntimeReadBatch } from "./prepared-model-runtime.owner.js";
export { getPendingPreparedModelRuntimeReplacement } from "./prepared-model-runtime.js";

export type LoadPreparedModelCatalogParams = {
  agentId?: string;
  agentDir?: string;
  config?: OpenClawConfig;
  readOnly?: boolean;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  providerDiscoveryProviderIds?: readonly string[];
  /** Refresh inventory; `wait` also requires acquisition to settle for a writable read. */
  refreshFullCatalog?: boolean | "wait";
  /** Persist refreshed inventory only while the caller holds exclusive offline state custody. */
  persistOfflineRefresh?: boolean;
  /** Scoped read-only loads may run live discovery for the scoped providers only. */
  scopedLiveProviderDiscovery?: boolean;
  allowGatewaySubagentBinding?: boolean;
};

export type GetPublishedPreparedModelCatalogOwnerParams = Omit<
  LoadPreparedModelCatalogParams,
  "readOnly"
>;

type PreparedModelCatalogConfigPolicy = "exact" | "published";
type PreparedModelCatalogOwner = {
  snapshot: PreparedModelRuntimeSnapshot;
  run?: <T>(run: () => T) => T;
  release?: () => void | Promise<void>;
  refreshed?: boolean;
};

async function preparePublishedCatalogOwner(
  input: PreparedModelRuntimeInput,
): Promise<PreparedModelCatalogOwner> {
  return { snapshot: await prepareModelRuntimeSnapshot(input) };
}

async function materializeRequestedModelCatalog(
  snapshot: PreparedModelRuntimeSnapshot,
  readOnly: boolean | undefined,
  refreshFullCatalog: LoadPreparedModelCatalogParams["refreshFullCatalog"],
  providerIds?: readonly string[],
): Promise<PreparedModelRuntimeSnapshot> {
  if (!snapshot.loadFullModelCatalog) {
    return snapshot;
  }
  const wait = refreshFullCatalog === "wait" ? { wait: true } : {};
  const inventoryCatalog = refreshFullCatalog
    ? await refreshPreparedModelRuntimeCatalog(snapshot, {
        refresh: readOnly !== true,
        ...wait,
        ...(providerIds ? { providerIds } : {}),
      })
    : undefined;
  const modelCatalog =
    inventoryCatalog ??
    (readOnly === true
      ? snapshot.readFullModelCatalog?.()
      : await snapshot.loadFullModelCatalog({
          refresh: Boolean(refreshFullCatalog),
          ...wait,
          ...(providerIds ? { providerIds } : {}),
        }));
  if (!modelCatalog) {
    return snapshot;
  }
  return materializePreparedModelCatalogOwner(snapshot, modelCatalog);
}

/** Carries the published catalog and paired auth while expired inventory renews separately. */
export function materializePreparedModelCatalogOwner(
  snapshot: PreparedModelRuntimeSnapshot,
  modelCatalog: ModelCatalogSnapshot | undefined = snapshot.readFullModelCatalog?.(),
): PreparedModelRuntimeSnapshot {
  if (!modelCatalog) {
    return snapshot;
  }
  const fullAuth = getPreparedModelFullCatalogAuth(modelCatalog);
  if (!fullAuth) {
    throw new Error("prepared full model catalog omitted its auth generation");
  }
  const materialized = Object.freeze({
    ...snapshot,
    authModes: fullAuth.authModes,
    modelCatalog,
  });
  // Later explicit auth refreshes stay bound to the original owner generation. Ordinary reads
  // consume the full worker's paired auth without invoking this loader.
  bindPreparedModelRuntimeAuth(materialized, {
    store: fullAuth.authStore,
    labels: fullAuth.providerAuthLabels,
    load: async (scope) => (await loadPreparedModelRuntimeAuth(snapshot, scope)) ?? fullAuth,
    materializations: getPreparedModelRuntimeAuthMaterializations(snapshot),
  });
  return materialized;
}

function acceptsPreparedSnapshotConfig(
  snapshot: PreparedModelRuntimeSnapshot,
  input: PreparedModelRuntimeInput,
  policy: PreparedModelCatalogConfigPolicy,
): boolean {
  return policy === "published" || preparedModelRuntimeConfigsMatch(snapshot.config, input.config);
}

function resolveInputs(params: LoadPreparedModelCatalogParams = {}): {
  exact: PreparedModelRuntimeInput;
  full: PreparedModelRuntimeInput;
  activationExact: PreparedModelRuntimeInput;
  activationFull: PreparedModelRuntimeInput;
  inventory: PreparedModelRuntimeInput;
} {
  const config = params.config ?? getRuntimeConfig();
  const explicitOrDefaultAgentId =
    params.agentId ??
    (params.agentDir === undefined ? resolveAmbientOwnerAgentId(config) : undefined);
  const agentDir =
    params.agentDir ?? resolveAgentDir(config, explicitOrDefaultAgentId as string, params.env);
  const matchingAgentIds =
    explicitOrDefaultAgentId !== undefined
      ? []
      : listAgentIds(config).filter(
          (candidateAgentId) => resolveAgentDir(config, candidateAgentId, params.env) === agentDir,
        );
  const agentId =
    explicitOrDefaultAgentId ?? (matchingAgentIds.length === 1 ? matchingAgentIds[0] : undefined);
  const activationWorkspaceDir =
    params.workspaceDir ??
    (agentId ? resolveAgentWorkspaceDir(config, agentId, params.env) : undefined);
  const full: PreparedModelRuntimeInput = {
    ...(agentId ? { agentId } : {}),
    agentDir,
    config,
    ...(params.env ? { env: params.env } : {}),
    inheritedAuthDir: resolveLegacyInheritedAuthDir(config, params.env),
    ...(params.workspaceDir ? { workspaceDir: params.workspaceDir } : {}),
    ...(params.allowGatewaySubagentBinding ? { allowGatewaySubagentBinding: true } : {}),
  };
  const exact = params.readOnly ? { ...full, readOnly: true } : full;
  const activationFull =
    activationWorkspaceDir && activationWorkspaceDir !== full.workspaceDir
      ? { ...full, workspaceDir: activationWorkspaceDir }
      : full;
  return {
    exact,
    full,
    inventory: resolveInventoryInput(full),
    activationFull,
    activationExact:
      activationFull === full
        ? exact
        : params.readOnly
          ? { ...activationFull, readOnly: true }
          : activationFull,
  };
}

function findPreparedCatalogOwner(
  candidates: readonly PreparedModelRuntimeInput[],
  policy: PreparedModelCatalogConfigPolicy,
): PreparedModelRuntimeSnapshot | undefined {
  for (const candidate of new Set(candidates)) {
    const snapshot = getPreparedModelRuntimeSnapshot(candidate);
    if (snapshot && acceptsPreparedSnapshotConfig(snapshot, candidate, policy)) {
      return snapshot;
    }
  }
  return undefined;
}

/** Returns the configured lifecycle owner for the current generation without starting discovery. */
export function getPreparedModelCatalogOwnerSnapshot(
  params: LoadPreparedModelCatalogParams = {},
): PreparedModelRuntimeSnapshot | undefined {
  if (!getPreparedSharedAuthStoreOwnership(params.env ?? process.env)) {
    return undefined;
  }
  const { activationExact, activationFull, exact, full, inventory } = resolveInputs(params);
  return findPreparedCatalogOwner(
    [full, activationFull, exact, activationExact, inventory],
    "exact",
  );
}

/**
 * Returns the currently published lifecycle owner and its configured/static turn facts without
 * config hashing, fallback construction, or full control-plane catalog materialization.
 */
export function getPublishedPreparedModelCatalogOwnerSnapshot(
  params: GetPublishedPreparedModelCatalogOwnerParams = {},
): PreparedModelRuntimeSnapshot | undefined {
  if (!getPreparedSharedAuthStoreOwnership(params.env ?? process.env)) {
    return undefined;
  }
  const { activationFull, full, inventory } = resolveInputs(params);
  return findPreparedCatalogOwner([full, activationFull, inventory], "published");
}

/** Requests expiry renewal for an inventory consumer without waiting for discovery. */
export function refreshExpiredPreparedModelCatalog(
  params: LoadPreparedModelCatalogParams = {},
): ModelCatalogSnapshot | undefined {
  const owner = getPreparedModelCatalogOwnerSnapshot(params);
  owner?.refreshExpiredModelCatalog?.();
  return owner?.readFullModelCatalog?.() ?? owner?.modelCatalog;
}

/** Reads accepted inventory without starting acquisition from an observation. */
export function getPreparedModelCatalogSnapshot(
  params: LoadPreparedModelCatalogParams = {},
): ModelCatalogSnapshot | undefined {
  const owner = getPreparedModelCatalogOwnerSnapshot(params);
  return owner?.readFullModelCatalog?.() ?? owner?.modelCatalog;
}

async function resolveReadOnlyPublishedModelCatalogOwner(
  params: LoadPreparedModelCatalogParams,
  configPolicy: PreparedModelCatalogConfigPolicy,
  preparePublishedOwner = preparePublishedCatalogOwner,
  selection: "owner" | "completed-inventory" = "owner",
): Promise<PreparedModelCatalogOwner | undefined> {
  const { activationFull, full, inventory } = resolveInputs(params);
  for (const candidate of new Set([full, activationFull, inventory])) {
    try {
      // Full lifecycle owners include provider augmentation omitted by read-only fallback builds.
      const prepared = await preparePublishedOwner(candidate);
      const matches = acceptsPreparedSnapshotConfig(prepared.snapshot, candidate, configPolicy);
      if (
        matches &&
        (selection === "owner" || isPreparedModelCatalogFull(prepared.snapshot.modelCatalog))
      ) {
        return prepared;
      }
      await prepared.release?.();
      if (!matches && selection === "owner") {
        throw new PreparedModelCatalogConfigReplacedError(candidate.agentDir);
      }
    } catch (error) {
      if (!isPreparedModelRuntimeMissingOwnerError(error)) {
        throw error;
      }
    }
  }
  return undefined;
}

async function resolvePreparedModelCatalogOwnerSnapshotWithPolicy(
  params: LoadPreparedModelCatalogParams,
  configPolicy: PreparedModelCatalogConfigPolicy,
  preparePublishedOwner = preparePublishedCatalogOwner,
): Promise<PreparedModelCatalogOwner> {
  const { activationExact, activationFull, exact } = resolveInputs(params);
  if (params.readOnly) {
    const prepared = await resolveReadOnlyPublishedModelCatalogOwner(
      params,
      configPolicy,
      preparePublishedOwner,
    );
    if (prepared) {
      return prepared;
    }
    const lease = await acquireReadOnlyPreparedModelRuntime(activationExact);
    if (!acceptsPreparedSnapshotConfig(lease.snapshot, activationExact, configPolicy)) {
      await using _ = lease;
      throw new PreparedModelCatalogConfigReplacedError(activationExact.agentDir);
    }
    return {
      snapshot: lease.snapshot,
      run: lease.run,
      release: () => lease[Symbol.asyncDispose](),
    };
  }
  const persistOfflineRefresh = params.persistOfflineRefresh && Boolean(params.refreshFullCatalog);
  if (!persistOfflineRefresh) {
    try {
      const preparedExact = await preparePublishedOwner(exact);
      if (acceptsPreparedSnapshotConfig(preparedExact.snapshot, exact, configPolicy)) {
        return preparedExact;
      }
      await preparedExact.release?.();
    } catch (error) {
      if (!isPreparedModelRuntimeMissingOwnerError(error)) {
        throw error;
      }
    }
  }
  // Direct commands own a persistent standalone generation. During gateway lifetime, writable
  // publication belongs exclusively to startup/reload or agent-run admission.
  const activated = await activateStandalonePreparedModelRuntime(activationExact, {
    catalogMode: persistOfflineRefresh ? "live" : "static",
    ...(persistOfflineRefresh
      ? {
          force: true,
          providerDiscoveryTimeoutMs: PREPARED_MODEL_CATALOG_WORKER_TIMEOUT_MS,
        }
      : {}),
  });
  if (activated && acceptsPreparedSnapshotConfig(activated, activationExact, configPolicy)) {
    return { snapshot: activated, refreshed: persistOfflineRefresh };
  }
  if (activated) {
    throw new PreparedModelRuntimeOwnerNotPublishedError(
      `prepared model catalog owner was not published for the requested config (${activationExact.agentDir})`,
    );
  }
  // Gateway pre-run selection can name a spawned workspace before embedded-run admission.
  // Lease a complete exact generation so provider catalog hooks remain visible for this read.
  const lease = await acquireAgentRunPreparedModelRuntime(activationFull);
  if (!acceptsPreparedSnapshotConfig(lease.snapshot, activationFull, configPolicy)) {
    await using _ = lease;
    throw new PreparedModelRuntimeOwnerNotPublishedError(
      `prepared model catalog owner was not published for the requested config (${activationFull.agentDir})`,
    );
  }
  return { snapshot: lease.snapshot, run: lease.run, release: () => lease[Symbol.asyncDispose]() };
}

async function withPreparedModelCatalogOwnerPolicy<T>(
  params: LoadPreparedModelCatalogParams,
  configPolicy: PreparedModelCatalogConfigPolicy,
  read: (snapshot: PreparedModelRuntimeSnapshot) => T | Promise<T>,
  preparePublishedOwner = preparePublishedCatalogOwner,
): Promise<T> {
  if (!getPreparedSharedAuthStoreOwnership(params.env ?? process.env)) {
    await prepareSharedAuthStoreOwnership(params.env);
  }
  // Standalone readers describe listed models with the hosted catalog, as Gateway startup does.
  // Prepared processes stay synchronous so callers join the owner published at call time.
  if (readRemoteModelCatalogStartupPublication() === undefined) {
    await prepareRemoteModelCatalogStartupSnapshot({ env: params.env });
  }
  // Ordinary reads return published rows; explicit refresh keeps its writable default.
  const request = {
    ...params,
    readOnly: params.readOnly ?? !params.refreshFullCatalog,
  };
  // Published readers accept the owner after a config republish, so they must also find it here;
  // an exact lookup would miss it and leave them with configured rows instead of its inventory.
  const publishedReadOnlyOwner = request.readOnly
    ? configPolicy === "published"
      ? getPublishedPreparedModelCatalogOwnerSnapshot(request)
      : getPreparedModelCatalogOwnerSnapshot(request)
    : undefined;
  const { snapshot, run, release, refreshed } =
    await resolvePreparedModelCatalogOwnerSnapshotWithPolicy(
      request,
      configPolicy,
      preparePublishedOwner,
    );
  try {
    const project = async () => {
      // Only published owners expose generation caches; temporary reads use their prepared facts.
      let owner = snapshot;
      if (!refreshed && (!request.readOnly || publishedReadOnlyOwner)) {
        const materialize = (candidate: PreparedModelRuntimeSnapshot) =>
          materializeRequestedModelCatalog(
            candidate,
            request.readOnly,
            request.refreshFullCatalog,
            request.providerDiscoveryProviderIds,
          );
        try {
          owner = await materialize(snapshot);
        } catch (error) {
          if (
            configPolicy !== "published" ||
            request.readOnly ||
            !request.refreshFullCatalog ||
            !(error instanceof PreparedModelRuntimePublicationSupersededError)
          ) {
            throw error;
          }
          const replacement = getPublishedPreparedModelCatalogOwnerSnapshot(request);
          if (!replacement || !hasCurrentPreparedModelCatalogReplacement(snapshot, replacement)) {
            throw error;
          }
          // Hosted metadata changed without changing request authority. Retry acquisition once;
          // an interrupted second attempt or later account preparation still fails normally.
          owner = await materialize(replacement);
        }
      }
      // Projection must finish before releasing the selected generation's resources.
      return await read(owner);
    };
    return await (run ? run(project) : project());
  } finally {
    await release?.();
  }
}

async function loadScopedReadOnlyModelCatalog(
  params: LoadPreparedModelCatalogParams,
): Promise<ModelCatalogSnapshot> {
  if (!getPreparedSharedAuthStoreOwnership(params.env ?? process.env)) {
    await prepareSharedAuthStoreOwnership(params.env);
  }
  // Same hosted catalog preparation as withPreparedModelCatalogOwnerPolicy.
  if (readRemoteModelCatalogStartupPublication() === undefined) {
    await prepareRemoteModelCatalogStartupSnapshot({ env: params.env });
  }
  const { activationExact } = resolveInputs(params);
  const prepared = await resolveReadOnlyPublishedModelCatalogOwner(
    params,
    "exact",
    preparePublishedCatalogOwner,
    "completed-inventory",
  );
  if (prepared) {
    return prepared.snapshot.modelCatalog;
  }
  return prepareScopedReadOnlyModelCatalog(
    activationExact,
    params.providerDiscoveryProviderIds ?? [],
    params.scopedLiveProviderDiscovery === true ? "live" : "static",
  );
}

/** Reads only the generation retained by this exact, still-open turn. */
function resolveAdmittedModelCatalogOwner(params: LoadPreparedModelCatalogParams) {
  const generation = getPreparedModelRuntimePluginGeneration();
  const owner = generation && getPreparedModelRuntimeBorrowedSnapshot(generation);
  if (!generation || !owner || owner.metadataSnapshot !== generation.pluginMetadataSnapshot) {
    return undefined;
  }
  const { full, activationFull } = resolveInputs(params);
  const matches = [full, activationFull].some(
    (input) =>
      preparedModelRuntimeConfigsMatch(owner.config, input.config) &&
      owner.agentId === input.agentId &&
      owner.agentDir === input.agentDir &&
      owner.inheritedAuthDir === input.inheritedAuthDir &&
      owner.workspaceDir === input.workspaceDir,
  );
  return matches ? { generation, owner } : undefined;
}

/**
 * Missing turn-path capabilities do not authorize another inventory, even without a published
 * owner. Native harness observations keep their existing owner.
 */
export async function loadProviderScopedThinkingCatalog(params: {
  config: OpenClawConfig;
  provider: string;
  model: string;
  /** Concrete runtime selected by the turn owner, including session overrides. */
  agentRuntime?: string;
  agentId?: string;
  agentDir?: string;
  workspaceDir?: string;
  /** Input preparation must resolve modalities for this route, independently of reasoning. */
  requiredInputRoute?: Pick<ModelCatalogEntry, "api" | "baseUrl">;
}): Promise<ModelCatalogEntry[]> {
  await prepareSharedAuthStoreOwnership();
  const request = { ...params, readOnly: true };
  const admitted = resolveAdmittedModelCatalogOwner(request);
  let snapshot: ModelCatalogSnapshot;
  if (admitted) {
    // Replacement inventory may belong to another account on the very same URL.
    // A retained turn reads its captured facts without invoking retired owner callbacks.
    snapshot =
      readCapturedPreparedModelRuntimeCatalog(admitted.owner) ?? admitted.owner.modelCatalog;
    if (
      params.agentRuntime &&
      params.agentRuntime !== "openclaw" &&
      admitted.owner.loadNativeModelCatalog &&
      admitted.owner.isCurrent()
    ) {
      try {
        snapshot = await admitted.owner.loadNativeModelCatalog({
          provider: params.provider,
          modelId: params.model,
          runtime: params.agentRuntime,
        });
      } catch (error) {
        // A timed-out native capability read keeps the retained owner catalog, and
        // retirement during a native observation leaves only this turn's captured facts.
        // Cancellations still propagate, even when their message reads like a timeout.
        if (
          (isAbortError(error) || !isTimeoutError(error)) &&
          (!(error instanceof PreparedModelRuntimePublicationSupersededError) ||
            admitted.owner.isCurrent())
        ) {
          throw error;
        }
      }
    }
  } else {
    const owner = (await resolveReadOnlyPublishedModelCatalogOwner(request, "published"))?.snapshot;
    if (owner && !preparedModelRuntimeConfigsMatch(owner.config, params.config)) {
      // A caller without a matching admitted generation cannot borrow replacement facts.
      return [];
    }
    if (
      owner?.loadNativeModelCatalog &&
      params.agentRuntime &&
      params.agentRuntime !== "openclaw"
    ) {
      try {
        snapshot = await owner.loadNativeModelCatalog({
          provider: params.provider,
          modelId: params.model,
          runtime: params.agentRuntime,
        });
      } catch (error) {
        if (isAbortError(error) || !isTimeoutError(error)) {
          throw error;
        }
        // A timed-out native capability read keeps the owner's latest accepted catalog.
        snapshot = owner.readFullModelCatalog?.() ?? owner.modelCatalog;
      }
    } else {
      const catalog = owner
        ? (await materializeRequestedModelCatalog(owner, true, undefined)).modelCatalog
        : { entries: [], routeVariants: [] };
      const agentId = params.agentId ?? resolveAmbientOwnerAgentId(params.config);
      const { augmentModelCatalogWithAgentHarness } = await import("./harness/model-catalog.js");
      snapshot = await augmentModelCatalogWithAgentHarness({
        cfg: params.config,
        agentId,
        agentDir: params.agentDir ?? resolveAgentDir(params.config, agentId),
        workspaceDir:
          params.workspaceDir ??
          resolveAgentWorkspaceDir(params.config, agentId) ??
          resolveDefaultAgentWorkspaceDir(),
        defaultProvider: params.provider,
        defaultModel: `${params.provider}/${params.model}`,
        agentRuntime: params.agentRuntime,
        snapshot: catalog,
      });
    }
  }
  let entries = snapshot.entries;
  if (params.agentRuntime) {
    const entry = findModelInCatalog(entries, params.provider, params.model);
    if (entry) {
      // A logical row may belong to another picker runtime; retain only the selected donor.
      const { selectModelCatalogRuntimeEntry } = await import("./model-catalog-view.js");
      const selected = selectModelCatalogRuntimeEntry({
        entry,
        routeVariants: snapshot.routeVariants,
        runtimeId: params.agentRuntime,
      }).entry;
      entries = entries.map((candidate) => (candidate === entry ? selected : candidate));
    }
  }
  entries = normalizeThinkingCatalogProviders(entries);
  if (admitted && getPreparedModelRuntimeBorrowedSnapshot(admitted.generation) !== admitted.owner) {
    return [];
  }
  if (params.requiredInputRoute !== undefined) {
    const entry = findModelInCatalog(entries, params.provider, params.model);
    if (
      entry?.input === undefined ||
      !modelTransportRoutesMatch(entry, params.requiredInputRoute)
    ) {
      return [];
    }
  }
  return entries;
}

/**
 * Acquires the default agent's native harness catalog once the Gateway is ready, so the first
 * turn's thinking-level lookup reads it instead of starting a native app-server itself. Other
 * agents and session-selected models keep acquiring on their first turn.
 */
export async function prewarmDefaultNativeModelCatalog(config: OpenClawConfig): Promise<void> {
  // Rosters without one default agent pick theirs per turn.
  const agentId = tryResolveAmbientOwnerAgentId(config);
  if (!agentId) {
    return;
  }
  const defaultModel = resolveDefaultModelForAgent({ cfg: config, agentId });
  if (!defaultModel) {
    return;
  }
  const { provider, model } = defaultModel;
  const owner = getPublishedPreparedModelCatalogOwnerSnapshot({ config, agentId });
  // A built-in fallback is not startup demand. Keep warmup for configured models/runtimes and
  // signed-in defaults, without probing native auth or starting discovery to decide.
  if (
    !resolveNativeModelPrimary(config, agentId) &&
    !owner?.authModes[provider] &&
    !resolveModelRuntimePolicy({ config, agentId, provider, modelId: model }).policy
  ) {
    return;
  }
  // The turn chooses its runtime from the published row's transport; match it.
  const selected = findModelInCatalog(owner?.modelCatalog.entries ?? [], provider, model);
  const agentRuntime = resolveEffectiveAgentRuntime({
    cfg: config,
    provider,
    modelId: model,
    modelApi: selected?.api,
    modelBaseUrl: selected?.baseUrl,
    agentId,
  });
  if (agentRuntime === "openclaw") {
    return;
  }
  await loadProviderScopedThinkingCatalog({ config, agentId, provider, model, agentRuntime });
}

async function leasePreparedCatalogOwner(
  input: PreparedModelRuntimeInput,
): Promise<PreparedModelCatalogOwner> {
  const lease = await acquirePreparedModelRuntimeSnapshot(input);
  return {
    snapshot: lease.snapshot,
    run: lease.run,
    release: () => lease[Symbol.asyncDispose](),
  };
}

/** Retains published or temporary catalog resources through an asynchronous read. */
export async function withPreparedModelCatalogOwner<T>(
  params: LoadPreparedModelCatalogParams,
  read: (snapshot: PreparedModelRuntimeSnapshot) => T | Promise<T>,
): Promise<T> {
  return await withPreparedModelCatalogOwnerPolicy(
    params,
    "exact",
    read,
    leasePreparedCatalogOwner,
  );
}

/**
 * Retains the currently published owner through an asynchronous turn-path read, even when its
 * config generation differs from the caller's config, as agent-run admission does.
 */
export async function withPublishedPreparedModelCatalogOwner<T>(
  params: LoadPreparedModelCatalogParams,
  read: (snapshot: PreparedModelRuntimeSnapshot) => T | Promise<T>,
): Promise<T> {
  return await withPreparedModelCatalogOwnerPolicy(
    params,
    "published",
    read,
    leasePreparedCatalogOwner,
  );
}

/** Resolves the lifecycle owner for an exact caller-supplied config. */
export async function loadPreparedModelCatalogOwnerSnapshot(
  params: LoadPreparedModelCatalogParams = {},
): Promise<PreparedModelRuntimeSnapshot> {
  return await withPreparedModelCatalogOwnerPolicy(params, "exact", (snapshot) => snapshot);
}

/** Resolves the currently published owner when Gateway config changes during the read. */
export async function loadPublishedPreparedModelCatalogOwnerSnapshot(
  params: LoadPreparedModelCatalogParams = {},
): Promise<PreparedModelRuntimeSnapshot> {
  return await withPreparedModelCatalogOwnerPolicy(
    params,
    "published",
    (snapshot) => snapshot,
    async (input) => ({
      snapshot: await prepareModelRuntimeSnapshot(input, {
        readPublished: params.readOnly !== false && !params.refreshFullCatalog,
      }),
    }),
  );
}

/** Resolves a complete published owner for long-lived runtime consumers. */
export async function loadResolvedPublishedModelCatalogOwner(
  params: LoadPreparedModelCatalogParams = {},
): Promise<ResolvedPublishedModelCatalogOwner> {
  return resolvePublishedModelCatalogOwner(
    await loadPublishedPreparedModelCatalogOwnerSnapshot(params),
  );
}

/** Reads one atomic catalog generation, activating a lifecycle owner when needed. */
export async function loadPreparedModelCatalogSnapshot(
  params: LoadPreparedModelCatalogParams = {},
): Promise<ModelCatalogSnapshot> {
  const readOnly = params.readOnly ?? !params.refreshFullCatalog;
  if (readOnly && params.providerDiscoveryProviderIds) {
    return loadScopedReadOnlyModelCatalog({ ...params, readOnly });
  }
  return await withPreparedModelCatalogOwnerPolicy(
    params,
    "exact",
    async (owner) => (await owner.loadNativeModelCatalog?.()) ?? owner.modelCatalog,
  );
}

export async function readPreparedModelCatalog(
  params: LoadPreparedModelCatalogParams = {},
): Promise<ModelCatalogEntry[]> {
  return (await loadPreparedModelCatalogSnapshot(params)).entries;
}

/** Reads the committed owner generation for long-lived runtime work. */
export async function loadPublishedPreparedModelCatalog(
  params: LoadPreparedModelCatalogParams = {},
): Promise<ModelCatalogEntry[]> {
  return (await loadPublishedPreparedModelCatalogOwnerSnapshot(params)).modelCatalog.entries;
}
