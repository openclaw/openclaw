import { normalizeResolvedPricing } from "@openclaw/llm-core";
import { canonicalModelKey } from "@openclaw/model-catalog-core";
import type { ModelCatalogRef as BundledStaticCatalogLookup } from "@openclaw/model-catalog-core/model-catalog-refs";
import type { NormalizedModelCatalogRow } from "@openclaw/model-catalog-core/model-catalog-types";
import {
  findNormalizedProviderValue,
  normalizeProviderId,
} from "@openclaw/model-catalog-core/provider-id";
import {
  findConfiguredProviderModel,
  projectModelProviderConfig,
} from "../../config/model-provider-config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { planEffectiveModelCatalogRows } from "../../model-catalog/index.js";
import { normalizePluginsConfig } from "../../plugins/config-state.js";
import { getCurrentPluginMetadataSnapshot } from "../../plugins/current-plugin-metadata-snapshot.js";
import { getGatewayPluginMetadataSnapshot } from "../../plugins/current-plugin-metadata-state.js";
import { listOpenClawPluginManifestMetadata } from "../../plugins/manifest-metadata-scan.js";
import { passesManifestOwnerBasePolicy } from "../../plugins/manifest-owner-policy.js";
import { loadPluginManifestRegistryCore } from "../../plugins/manifest-registry.js";
import { loadPluginManifest } from "../../plugins/manifest.js";
import { getPluginCache, getPluginMetadataSnapshotCache } from "../../plugins/plugin-cache.js";
import type { PluginMetadataSnapshot } from "../../plugins/plugin-metadata-snapshot.types.js";
import { isProviderCatalogSourceAllowed } from "../../plugins/provider-config-owner.js";
import {
  normalizePluginDiscoveryResult,
  resolveRuntimePluginDiscoveryProviders,
  runProviderStaticCatalog,
  type PreparedProviderStaticCatalog,
} from "../../plugins/provider-discovery.js";
import type { ProviderRuntimeModel } from "../../plugins/provider-runtime-model.types.js";
import {
  resolveActivatableProviderOwnerPluginIds,
  resolveBundledProviderCompatPluginIds,
  resolveOwningPluginIdsForProviderRef,
} from "../../plugins/providers.js";
import type { PluginRegistry } from "../../plugins/registry-types.js";
import { dedupeByKey } from "../../shared/dedupe-by-key.js";
import { getOrCreatePromise } from "../../shared/lazy-promise.js";
import { DEFAULT_CONTEXT_TOKENS } from "../defaults.js";
import { modelTransportRoutesMatch } from "../model-compat-catalog.js";
import { resolveBuiltInModelSuppressionFromManifest } from "../model-suppression.js";
import {
  buildInlineProviderModels,
  completeInlineProviderModel,
  resolveProviderModelInput,
} from "./model.inline-provider.js";
import { resolveProviderTransport } from "./model.provider-transport.js";
import type { BundledStaticCatalogState } from "./model.static-catalog.types.js";
import { createStaticModelIdMatcher, staticModelIdMatches } from "./model.static-id.js";

export { resolveManifestModelCatalogProviderAliasMetadata } from "./model.manifest-alias.js";
export type { ManifestModelCatalogProviderAliasMetadata } from "./model.manifest-alias.js";

function modelFromStaticCatalogRow(row: NormalizedModelCatalogRow): ProviderRuntimeModel {
  return {
    id: row.id,
    name: row.name || row.id,
    provider: row.provider,
    api: row.api ?? "openai-responses",
    baseUrl: row.baseUrl ?? "",
    reasoning: row.reasoning,
    input: resolveProviderModelInput({ input: row.input }),
    cost: normalizeResolvedPricing(row.cost ?? {}),
    contextWindow: row.contextWindow ?? DEFAULT_CONTEXT_TOKENS,
    contextWindows: row.contextWindows?.map((option) => ({ ...option })),
    contextWindowDefault: row.contextWindowDefault,
    contextTokens: row.contextTokens,
    ...(row.parameterCount !== undefined ? { parameterCount: row.parameterCount } : {}),
    ...(row.family ? { family: row.family } : {}),
    maxTokens: row.maxTokens ?? DEFAULT_CONTEXT_TOKENS,
    thinkingLevelMap: row.thinkingLevelMap ? { ...row.thinkingLevelMap } : undefined,
    headers: row.headers,
    compat: row.compat,
    mediaInput: row.mediaInput,
  };
}

type StaticCatalogPlugin = Parameters<
  typeof planEffectiveModelCatalogRows
>[0]["registry"]["plugins"][number];

type BundledStaticCatalogParams = {
  cfg?: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  metadataSnapshot?: PluginMetadataSnapshot;
  workspaceDir?: string;
};

const defaultBundledStaticCatalogConfig: OpenClawConfig = {};

function resolveBundledStaticCatalogMetadataSnapshot(
  params: BundledStaticCatalogParams,
): PluginMetadataSnapshot | undefined {
  // Lifecycle callers pin the catalog to the plugin generation they are publishing.
  // Rediscovery here can mix generations and repeat manifest work for every model lookup.
  if (params.metadataSnapshot) {
    return params.metadataSnapshot;
  }
  const gatewaySnapshot = getGatewayPluginMetadataSnapshot();
  if (gatewaySnapshot) {
    return gatewaySnapshot;
  }
  if (params.env !== process.env) {
    return undefined;
  }
  return getCurrentPluginMetadataSnapshot({
    config: params.cfg,
    env: params.env,
    workspaceDir: params.workspaceDir,
    ...(params.workspaceDir === undefined ? { allowWorkspaceScopedSnapshot: true } : {}),
    ...(params.cfg === undefined ? { requireDefaultDiscoveryContext: true } : {}),
  });
}

function listBundledStaticCatalogPlugins(
  params: BundledStaticCatalogParams,
  metadataSnapshot?: PluginMetadataSnapshot,
): StaticCatalogPlugin[] {
  const normalizedConfig = normalizePluginsConfig(params.cfg?.plugins);
  const plugins = metadataSnapshot
    ? metadataSnapshot.plugins.filter((plugin) => plugin.origin === "bundled")
    : listOpenClawPluginManifestMetadata(params.env).flatMap((record) => {
        if (record.origin !== "bundled") {
          return [];
        }
        const loaded = loadPluginManifest(record.pluginDir);
        return loaded.ok ? [loaded.manifest] : [];
      });
  return plugins
    .map(({ id, providers, modelCatalog, providerEndpoints }) => ({
      id,
      providers,
      modelCatalog,
      providerEndpoints,
    }))
    .filter(
      (plugin) =>
        Boolean(plugin.modelCatalog) && passesManifestOwnerBasePolicy({ plugin, normalizedConfig }),
    );
}

function resolveBundledStaticCatalogState(
  params: BundledStaticCatalogParams,
  metadataSnapshot?: PluginMetadataSnapshot,
): BundledStaticCatalogState {
  const cache = metadataSnapshot
    ? getPluginMetadataSnapshotCache(metadataSnapshot)
    : getPluginCache();
  const bundledStaticCatalogStatesByOwner = cache.metadata.staticCatalogStates;
  const owner = metadataSnapshot ?? params.env;
  let states = bundledStaticCatalogStatesByOwner.get(owner);
  if (!states) {
    states = new WeakMap();
    bundledStaticCatalogStatesByOwner.set(owner, states);
  }
  const config = params.cfg ?? defaultBundledStaticCatalogConfig;
  const cached = states.get(config);
  if (cached) {
    return cached;
  }
  const state = {
    plugins: listBundledStaticCatalogPlugins(params, metadataSnapshot),
    plans: new Map<string, ReturnType<typeof planEffectiveModelCatalogRows>>(),
    donorRows: new Map<string, NormalizedModelCatalogRow | null>(),
  };
  states.set(config, state);
  return state;
}

type BundledStaticCatalogContext = {
  contextWindow?: number;
  contextTokens?: number;
  contextWindowSource?: "synthetic";
};

type BundledStaticCatalogScopedLookup = {
  lookup: BundledStaticCatalogLookup;
  pluginIds: string[];
};

type BundledProviderStaticCatalogResolverParams = Partial<BundledStaticCatalogParams> & {
  preparedStaticProviderCatalog?: PreparedProviderStaticCatalog;
  providerIds?: readonly string[];
};

/**
 * Prepares a process-stable bundled manifest catalog lookup.
 * Manifest discovery runs once; provider-specific plans are cached on demand.
 */
export function createBundledStaticCatalogModelResolver(
  params?: Partial<BundledStaticCatalogParams> & { includeRuntimeDiscovery?: boolean },
): (lookup: BundledStaticCatalogLookup) => ProviderRuntimeModel | undefined {
  const catalogParams = {
    ...params,
    env: params?.env ?? process.env,
  };
  const matchesStaticModelId = params?.metadataSnapshot
    ? createStaticModelIdMatcher({ manifestPlugins: params.metadataSnapshot })
    : staticModelIdMatches;
  return (lookup) => {
    const provider = normalizeProviderId(lookup.provider);
    if (!provider || !lookup.modelId.trim()) {
      return undefined;
    }
    const metadataSnapshot = resolveBundledStaticCatalogMetadataSnapshot(catalogParams);
    const state = resolveBundledStaticCatalogState(catalogParams, metadataSnapshot);
    if (state.plugins.length === 0) {
      return undefined;
    }
    const getPlan = (providerFilter?: string) => {
      const key = providerFilter ?? "";
      let plan = state.plans.get(key);
      if (!plan) {
        plan = planEffectiveModelCatalogRows({
          registry: { plugins: state.plugins },
          config: params?.cfg ?? {},
          ...(providerFilter ? { providerFilter } : {}),
        });
        state.plans.set(key, plan);
      }
      return plan;
    };
    function* acceptedRows(plan: ReturnType<typeof getPlan>) {
      for (const entry of plan.entries) {
        if (
          entry.discovery === "static" ||
          (params?.includeRuntimeDiscovery &&
            (entry.discovery === "runtime" || entry.discovery === "refreshable"))
        ) {
          yield* entry.rows;
        }
      }
    }
    for (const row of acceptedRows(getPlan(provider))) {
      if (
        matchesStaticModelId({
          candidateId: row.id,
          provider,
          modelId: lookup.modelId,
          rowProvider: row.provider,
        })
      ) {
        return modelFromStaticCatalogRow(row);
      }
    }
    const configured = findNormalizedProviderValue(params?.cfg?.models?.providers, provider);
    if (
      !configured?.api ||
      !configured.baseUrl ||
      findConfiguredProviderModel(configured, provider, lookup.modelId) ||
      metadataSnapshot?.owners.providers.has(provider) ||
      state.plugins.some(
        (plugin) =>
          plugin.providers?.some((id) => normalizeProviderId(id) === provider) ||
          findNormalizedProviderValue(plugin.modelCatalog?.providers, provider) ||
          findNormalizedProviderValue(plugin.modelCatalog?.aliases, provider),
      )
    ) {
      return undefined;
    }
    const configuredRoute = { api: configured.api, baseUrl: configured.baseUrl };
    // Cache donor facts and misses with the same config/plugin generation as catalog plans.
    const donorKey = JSON.stringify([
      provider,
      lookup.modelId.trim(),
      params?.includeRuntimeDiscovery === true,
    ]);
    let donor = state.donorRows.get(donorKey);
    if (donor === undefined) {
      const donors = getPlan();
      donor = null;
      for (const row of acceptedRows(donors)) {
        if (row.id !== lookup.modelId.trim()) {
          continue;
        }
        const route = resolveProviderTransport({
          provider: row.provider,
          modelId: row.id,
          ...configuredRoute,
          cfg: projectModelProviderConfig(params?.cfg, row.provider, configuredRoute),
          workspaceDir: params?.workspaceDir,
        });
        if (!route.baseUrl || !modelTransportRoutesMatch(row, route)) {
          continue;
        }
        if (
          donor ||
          donors.conflicts.some(
            (conflict) => conflict.provider === row.provider && conflict.modelId === row.id,
          ) ||
          resolveBuiltInModelSuppressionFromManifest({
            provider: row.provider,
            id: row.id,
            baseUrl: route.baseUrl,
            config: projectModelProviderConfig(params?.cfg, row.provider, {
              api: row.api,
              baseUrl: route.baseUrl,
            }),
            workspaceDir: params?.workspaceDir,
            metadataSnapshot,
          })?.suppress
        ) {
          donor = null;
          break;
        }
        donor = row;
      }
      state.donorRows.set(donorKey, donor);
    }
    return donor ? { ...modelFromStaticCatalogRow(donor), provider } : undefined;
  };
}

/** Resolves one bundled static-catalog model row for provider/model lookup. */
export function resolveBundledStaticCatalogModel(
  params: BundledStaticCatalogLookup &
    Parameters<typeof createBundledStaticCatalogModelResolver>[0],
): ProviderRuntimeModel | undefined {
  return createBundledStaticCatalogModelResolver(params)(params);
}

function resolveBundledProviderStaticCatalogPluginIds(
  params: BundledStaticCatalogParams & { provider: string },
): string[] {
  const pluginIds = resolveOwningPluginIdsForProviderRef({
    provider: params.provider,
    config: params.cfg,
    workspaceDir: params.workspaceDir,
    env: params.env,
    ...(params.metadataSnapshot ? { metadataSnapshot: params.metadataSnapshot } : {}),
  });
  if (!pluginIds || pluginIds.length === 0) {
    return [];
  }
  const activatablePluginIds = resolveActivatableProviderOwnerPluginIds({
    pluginIds,
    config: params.cfg,
    workspaceDir: params.workspaceDir,
    env: params.env,
    ...(params.metadataSnapshot
      ? {
          registry: params.metadataSnapshot.index,
          manifestRegistry: params.metadataSnapshot.manifestRegistry,
          normalizePluginId: params.metadataSnapshot.normalizePluginId,
        }
      : {}),
  });
  if (activatablePluginIds.length === 0) {
    return [];
  }
  const bundledPluginIds = new Set(
    resolveBundledProviderCompatPluginIds({
      config: params.cfg,
      workspaceDir: params.workspaceDir,
      env: params.env,
      ...(params.metadataSnapshot
        ? { manifestRegistry: params.metadataSnapshot.manifestRegistry }
        : {}),
    }),
  );
  // oxlint-disable-next-line unicorn/no-array-sort -- filter creates a private array.
  return activatablePluginIds.filter((pluginId) => bundledPluginIds.has(pluginId)).sort();
}

async function loadBundledProviderStaticCatalogModels(
  params: BundledProviderStaticCatalogResolverParams & {
    pluginIds: string[];
    env: NodeJS.ProcessEnv;
  },
): Promise<Map<string, ProviderRuntimeModel[]>> {
  const pluginIds = new Set(params.pluginIds);
  const preparedProviders = (params.preparedStaticProviderCatalog?.providers ?? []).filter(
    (provider) => provider.pluginId !== undefined && pluginIds.has(provider.pluginId),
  );
  const preparedPluginIds = new Set(
    preparedProviders.flatMap((provider) => (provider.pluginId ? [provider.pluginId] : [])),
  );
  const missingPluginIds = params.pluginIds.filter((pluginId) => !preparedPluginIds.has(pluginId));
  // Prepared provider lists are complete only for the plugin ids they name. Full catalog reads
  // must still discover omitted plugins, while reusing cached hook results for covered providers.
  const discoveredProviders =
    missingPluginIds.length === 0
      ? []
      : await resolveRuntimePluginDiscoveryProviders({
          config: params.cfg,
          workspaceDir: params.workspaceDir,
          env: params.env,
          onlyPluginIds: missingPluginIds,
          includeUntrustedWorkspacePlugins: false,
          requireCompleteDiscoveryEntryCoverage: true,
          discoveryEntriesOnly: true,
          includeManifestModelCatalogProviders: false,
          ...(params.metadataSnapshot ? { pluginMetadataSnapshot: params.metadataSnapshot } : {}),
        });
  const providers = [...preparedProviders, ...discoveredProviders];
  const preparedEntries = params.preparedStaticProviderCatalog?.entries.filter(
    ({ provider }) => provider.pluginId !== undefined && pluginIds.has(provider.pluginId),
  );
  const preparedResults = preparedEntries
    ? new Map(
        preparedEntries.map(({ provider, providerConfigs }) => [
          `${provider.pluginId ?? ""}\0${normalizeProviderId(provider.id)}`,
          providerConfigs,
        ]),
      )
    : undefined;
  const modelsByProvider = new Map<string, ProviderRuntimeModel[]>();
  for (const catalogProvider of providers) {
    const plugin = params.metadataSnapshot?.manifestRegistry.plugins.find(
      (candidate) => candidate.id === (catalogProvider.pluginId ?? catalogProvider.id),
    );
    const includeProvider = (provider: string) =>
      isProviderCatalogSourceAllowed({ provider, plugin, config: params.cfg });
    const soleStaticCatalog =
      providers.filter(
        (candidate) =>
          (candidate.pluginId ?? normalizeProviderId(candidate.id)) ===
            (catalogProvider.pluginId ?? normalizeProviderId(catalogProvider.id)) &&
          candidate.staticCatalog,
      ).length === 1;
    const providerRefs = [
      catalogProvider.id,
      ...(catalogProvider.aliases ?? []),
      ...(catalogProvider.hookAliases ?? []),
      ...(soleStaticCatalog ? (plugin?.providers ?? []) : []),
    ];
    if (!providerRefs.some(includeProvider)) {
      continue;
    }
    const preparedResultKey = `${catalogProvider.pluginId ?? ""}\0${normalizeProviderId(catalogProvider.id)}`;
    const normalized =
      preparedResults?.get(preparedResultKey) ??
      normalizePluginDiscoveryResult({
        provider: catalogProvider,
        result: await runProviderStaticCatalog({ provider: catalogProvider }),
      });
    for (const [providerIdRaw, providerConfig] of Object.entries(normalized)) {
      const provider = normalizeProviderId(providerIdRaw);
      // Empty catalogs never resolve request secrets or transport settings.
      if (
        !provider ||
        !includeProvider(provider) ||
        !Array.isArray(providerConfig.models) ||
        providerConfig.models.length === 0
      ) {
        continue;
      }
      const models = modelsByProvider.get(provider) ?? [];
      models.push(
        ...buildInlineProviderModels(
          { [provider]: providerConfig },
          { providerMetadataOwners: params.metadataSnapshot?.owners },
        ).map((model) => completeInlineProviderModel(model, providerConfig)),
      );
      modelsByProvider.set(provider, models);
    }
  }
  return modelsByProvider;
}

/** Reads static rows from discovery entries and captured owners without activating runtimes. */
export async function loadBundledProviderStaticCatalogContextModels(
  params: BundledProviderStaticCatalogResolverParams & {
    registeredProviders?: Readonly<PluginRegistry["providers"]>;
  } = {},
): Promise<ProviderRuntimeModel[]> {
  const env = params.env ?? process.env;
  const metadataSnapshot = resolveBundledStaticCatalogMetadataSnapshot({
    ...params,
    env,
  });
  const preparedStaticProviderCatalog = {
    providers: dedupeByKey(
      [
        ...(params.preparedStaticProviderCatalog?.providers ?? []),
        ...(params.registeredProviders ?? []).map(({ pluginId, provider }) =>
          Object.assign({}, provider, { pluginId }),
        ),
      ],
      (provider) => `${provider.pluginId}\0${provider.id}`,
    ),
    entries: params.preparedStaticProviderCatalog?.entries ?? [],
  };
  const staticCatalogPluginIds = new Set(
    (
      metadataSnapshot?.manifestRegistry?.plugins ??
      loadPluginManifestRegistryCore({
        config: params.cfg,
        workspaceDir: params.workspaceDir,
        env,
      }).plugins
    ).flatMap((plugin) =>
      plugin.origin === "bundled" && plugin.providerDiscoverySource ? [plugin.id] : [],
    ),
  );
  for (const provider of preparedStaticProviderCatalog.providers) {
    if (provider.pluginId && provider.staticCatalog) {
      staticCatalogPluginIds.add(provider.pluginId);
    }
  }
  const providerScopedPluginIds = params.providerIds?.flatMap((provider) =>
    resolveBundledProviderStaticCatalogPluginIds({
      ...params,
      provider,
      env,
      metadataSnapshot,
    }),
  );
  const candidatePluginIds =
    providerScopedPluginIds === undefined
      ? resolveBundledProviderCompatPluginIds({
          config: params.cfg,
          workspaceDir: params.workspaceDir,
          env,
          ...(metadataSnapshot ? { manifestRegistry: metadataSnapshot.manifestRegistry } : {}),
        })
      : providerScopedPluginIds;
  const pluginIds = [...new Set(candidatePluginIds)]
    .filter((pluginId) => staticCatalogPluginIds.has(pluginId))
    // oxlint-disable-next-line unicorn/no-array-sort -- filter creates a private array.
    .sort((left, right) => left.localeCompare(right));
  if (pluginIds.length === 0) {
    return [];
  }
  const catalogs = await Promise.allSettled(
    pluginIds.map((pluginId) =>
      loadBundledProviderStaticCatalogModels({
        pluginIds: [pluginId],
        ...params,
        env,
        preparedStaticProviderCatalog,
        metadataSnapshot,
      }),
    ),
  );
  return catalogs.flatMap((result) =>
    result.status === "fulfilled" ? [...result.value.values()].flat() : [],
  );
}

function createScopedBundledProviderStaticCatalogModelResolver(
  params: BundledProviderStaticCatalogResolverParams = {},
): (
  lookup: BundledStaticCatalogLookup,
  scopedPluginIds?: string[],
) => Promise<ProviderRuntimeModel | undefined> {
  const env = params.env ?? process.env;
  const matchesStaticModelId = params.metadataSnapshot
    ? createStaticModelIdMatcher({ manifestPlugins: params.metadataSnapshot })
    : staticModelIdMatches;
  const pluginCatalogs = new Map<string, Promise<Map<string, ProviderRuntimeModel[]>>>();
  const providerPluginIds = new Map<string, string[]>();
  return async (lookup, scopedPluginIds) => {
    const provider = normalizeProviderId(lookup.provider);
    if (!provider || !lookup.modelId.trim()) {
      return undefined;
    }
    let pluginIds = scopedPluginIds ?? providerPluginIds.get(provider);
    if (!pluginIds) {
      pluginIds = resolveBundledProviderStaticCatalogPluginIds({
        ...params,
        provider,
        env,
      });
      providerPluginIds.set(provider, pluginIds);
    }
    if (pluginIds.length === 0) {
      return undefined;
    }
    const catalogKey = pluginIds.join("\0");
    const catalog = getOrCreatePromise(pluginCatalogs, catalogKey, () =>
      loadBundledProviderStaticCatalogModels({
        pluginIds,
        ...params,
        env,
      }),
    );
    return ((await catalog).get(provider) ?? []).find((candidate) =>
      matchesStaticModelId({
        candidateId: candidate.id,
        provider,
        modelId: lookup.modelId,
      }),
    );
  };
}

function resolveOwnedNestedProviderLookup(params: {
  lookup: BundledStaticCatalogLookup;
  resolverParams: BundledProviderStaticCatalogResolverParams;
  env: NodeJS.ProcessEnv;
}): BundledStaticCatalogScopedLookup | undefined {
  const provider = normalizeProviderId(params.lookup.provider);
  const modelId = params.lookup.modelId.trim();
  const slash = modelId.indexOf("/");
  if (!provider || slash <= 0 || slash >= modelId.length - 1) {
    return undefined;
  }
  const nestedProvider = normalizeProviderId(modelId.slice(0, slash));
  const nestedModelId = modelId.slice(slash + 1).trim();
  if (!nestedProvider || nestedProvider === provider || !nestedModelId) {
    return undefined;
  }
  const resolveBundledOwners = (candidateProvider: string) =>
    resolveBundledProviderStaticCatalogPluginIds({
      ...params.resolverParams,
      provider: candidateProvider,
      env: params.env,
    });
  const nestedProviderOwners = new Set(resolveBundledOwners(nestedProvider));
  const sharedPluginIds = resolveBundledOwners(provider).filter((pluginId) =>
    nestedProviderOwners.has(pluginId),
  );
  if (sharedPluginIds.length === 0) {
    return undefined;
  }
  return {
    lookup: { provider: nestedProvider, modelId: nestedModelId },
    pluginIds: sharedPluginIds,
  };
}

/**
 * Prepares context-only provider catalog lookup.
 * Nested provider refs may reuse metadata only when both providers have the same plugin owner.
 */
export function createBundledProviderStaticCatalogContextResolver(
  params: BundledProviderStaticCatalogResolverParams = {},
): (lookup: BundledStaticCatalogLookup) => Promise<BundledStaticCatalogContext | undefined> {
  const env = params.env ?? process.env;
  const resolveModel = createScopedBundledProviderStaticCatalogModelResolver(params);
  return async (lookup) => {
    const exactModel = await resolveModel(lookup);
    const nested = exactModel
      ? undefined
      : resolveOwnedNestedProviderLookup({ lookup, resolverParams: params, env });
    const model =
      exactModel ?? (nested ? await resolveModel(nested.lookup, nested.pluginIds) : undefined);
    if (!model) {
      return undefined;
    }
    return {
      ...(typeof model.contextWindow === "number" && model.contextWindow > 0
        ? { contextWindow: model.contextWindow }
        : {}),
      ...(typeof model.contextTokens === "number" && model.contextTokens > 0
        ? { contextTokens: model.contextTokens }
        : {}),
      ...(model.contextWindowSource ? { contextWindowSource: model.contextWindowSource } : {}),
    };
  };
}

/**
 * Resolves one bundled provider static-catalog model row for provider/model lookup.
 *
 * Some bundled providers expose their canonical offline rows through
 * `providerCatalogEntry` instead of manifest `modelCatalog`. This keeps the
 * skip-discovery fallback aligned with model list/inspect without running live
 * discovery or untrusted workspace plugins.
 */
export async function resolveBundledProviderStaticCatalogModel(
  params: BundledStaticCatalogLookup & Partial<BundledStaticCatalogParams>,
): Promise<ProviderRuntimeModel | undefined> {
  return createScopedBundledProviderStaticCatalogModelResolver(params)(params);
}

type BundledCatalogCanonicalRows = {
  vendor: { provider: string; id: string } | null | undefined;
  reasoning: boolean | null | undefined;
};

const canonicalRowsByState = new WeakMap<
  BundledStaticCatalogState,
  Map<string, BundledCatalogCanonicalRows>
>();

export function resolveBundledCatalogRowsByCanonicalKey(
  modelId: string,
): BundledCatalogCanonicalRows | undefined {
  const params = { env: process.env };
  const state = resolveBundledStaticCatalogState(
    params,
    resolveBundledStaticCatalogMetadataSnapshot(params),
  );
  let rows = canonicalRowsByState.get(state);
  if (!rows) {
    rows = new Map<string, BundledCatalogCanonicalRows>();
    for (const plugin of state.plugins) {
      for (const [provider, catalog] of Object.entries(plugin.modelCatalog?.providers ?? {})) {
        const vendor =
          catalog.family !== undefined &&
          normalizeProviderId(catalog.family) === normalizeProviderId(provider);
        for (const model of catalog.models ?? []) {
          const key = canonicalModelKey(model.id);
          const entry = rows.get(key) ?? { vendor: undefined, reasoning: undefined };
          if (vendor) {
            entry.vendor = entry.vendor === undefined ? { provider, id: model.id } : null;
          }
          if (typeof model.reasoning === "boolean") {
            entry.reasoning =
              entry.reasoning === undefined || entry.reasoning === model.reasoning
                ? model.reasoning
                : null;
          }
          rows.set(key, entry);
        }
      }
    }
    canonicalRowsByState.set(state, rows);
  }
  return rows.get(canonicalModelKey(modelId));
}
