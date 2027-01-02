import { resolveClaudeFable5ModelIdentity } from "@openclaw/llm-core";
import { buildModelCatalogMergeKey } from "@openclaw/model-catalog-core/model-catalog-refs";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isDiagnosticFlagEnabled } from "../infra/diagnostic-flags.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { planEffectiveModelCatalogRows } from "../model-catalog/index.js";
import { getActiveRemoteModelCatalog } from "../model-catalog/remote-overlay.js";
import { getCurrentPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-snapshot.js";
import { resolvePluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { isProviderCatalogSourceAllowed } from "../plugins/provider-config-owner.js";
import { prepareProviderModelPolicySurfaces } from "../plugins/provider-model-routes.js";
import { augmentModelCatalogWithProviderPlugins } from "../plugins/provider-runtime.runtime.js";
import { createLazyPromise } from "../shared/lazy-promise.js";
import { modelCatalogRowToEntry } from "./model-catalog-entry.js";
import { resolveEligibleManifestCatalogPlugins } from "./model-catalog-manifest.js";
import { overlayCatalogMetadata } from "./model-catalog-metadata.js";
import { assignProviderModelOrder, compareModelCatalogEntries } from "./model-catalog-order.js";
import { createPreparedModelCatalogProviderNormalizer } from "./model-catalog-provider-normalizer.js";
import type { ModelCatalogEntry, ModelCatalogSnapshot } from "./model-catalog.types.js";
import { normalizeCatalogRouteBaseUrl } from "./model-compat-catalog.js";
import { createConfiguredProviderCatalogModelIdNormalizer } from "./model-selection-normalize.js";
import { buildConfiguredModelCatalog } from "./model-selection-shared.js";
import { createModelCatalogIdentityKeyResolver } from "./openai-model-routes.js";
import type { AuthStorageData } from "./sessions/index.js";

const log = createSubsystemLogger("model-catalog");

export type BuildPreparedModelCatalogParams = {
  agentDir: string;
  authCredentials: Readonly<AuthStorageData>;
  selectedProfileIds?: ReadonlyMap<string, string>;
  config: OpenClawConfig;
  models: ReadonlyArray<Parameters<typeof modelCatalogRowToEntry>[0]>;
  readOnly?: boolean;
  includeProviderPluginAugmentation?: boolean;
  providerIds?: readonly string[];
  metadataSnapshot: PluginMetadataSnapshot;
  providerOutcomes?: ModelCatalogSnapshot["providerOutcomes"];
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
};

type ManifestModelCatalogCacheEntry = {
  snapshot: PluginMetadataSnapshot;
  rowsBySource: WeakMap<object, ModelCatalogEntry[]>;
};
let manifestModelCatalogCache = new WeakMap<OpenClawConfig, ManifestModelCatalogCacheEntry>();
const loadModelSuppression = createLazyPromise(() => import("./model-suppression.js"));
const loadProviderApiKeyResolver = createLazyPromise(
  () => import("./models-config.providers.secrets.js"),
);

function resetModelCatalogBuilderCacheForTest() {
  manifestModelCatalogCache = new WeakMap();
}

if (process.env.VITEST || process.env.NODE_ENV === "test") {
  Reflect.set(globalThis, Symbol.for("openclaw.modelCatalogTestApi"), {
    resetModelCatalogBuilderCacheForTest,
  });
}

function normalizeCatalogEntryContract(entry: ModelCatalogEntry): ModelCatalogEntry {
  if (
    entry.api === "anthropic-messages" &&
    resolveClaudeFable5ModelIdentity({ id: entry.id, params: entry.params })
  ) {
    return { ...entry, reasoning: true };
  }
  return entry;
}

function mergeCatalogEntries(
  models: ModelCatalogEntry[],
  entries: ModelCatalogEntry[],
  options?: {
    identityKeyOf?: ReturnType<typeof createModelCatalogIdentityKeyResolver>;
    catalogRoutes?: ModelCatalogRouteVariantCollector;
    routeVariantIndex?: Map<string, number>;
    preserveBaseCompat?: boolean;
    matchSupplementalRoutes?: boolean;
  },
): void {
  const identityKeyOf = options?.identityKeyOf ?? createModelCatalogIdentityKeyResolver();
  const keyOf = options?.routeVariantIndex
    ? (entry: ModelCatalogEntry) => catalogRouteVariantKey(entry, identityKeyOf(entry))
    : identityKeyOf;
  const indexByKey = options?.routeVariantIndex ?? new Map<string, number>();
  let earlierRoutes: Map<string, number> | undefined;
  if (!options?.routeVariantIndex) {
    for (const [index, model] of models.entries()) {
      const key = keyOf(model);
      const previous = options?.matchSupplementalRoutes ? indexByKey.get(key) : undefined;
      if (previous !== undefined) {
        const earlier = models.at(previous);
        if (earlier) {
          earlierRoutes ??= new Map();
          earlierRoutes.set(catalogRouteVariantKey(earlier, key), previous);
        }
      }
      indexByKey.set(key, index);
    }
  }
  for (const entry of entries) {
    const key = keyOf(entry);
    let existingIndex = indexByKey.get(key);
    if (earlierRoutes && entry.api && entry.baseUrl && existingIndex !== undefined) {
      const route = catalogRouteVariantKey(entry, key);
      const earlier = earlierRoutes.get(route);
      const last = models.at(existingIndex);
      if (earlier !== undefined && last && catalogRouteVariantKey(last, key) !== route) {
        existingIndex = earlier;
      }
    }
    if (existingIndex === undefined) {
      models.push(entry);
      indexByKey.set(key, models.length - 1);
      continue;
    }
    const existing = models.at(existingIndex);
    if (existing) {
      const routes = options?.catalogRoutes;
      const routeIndex = options?.preserveBaseCompat
        ? routes?.indexByKey.get(catalogRouteVariantKey(entry, key))
        : undefined;
      const catalogRoute = routeIndex === undefined ? undefined : routes?.entries[routeIndex];
      models[existingIndex] = overlayCatalogMetadata(catalogRoute ?? existing, entry, options);
    }
  }
}

function catalogRouteVariantKey(entry: ModelCatalogEntry, identityKey: string): string {
  return [identityKey, entry.api ?? "", normalizeCatalogRouteBaseUrl(entry.baseUrl) ?? ""].join(
    "\u0000",
  );
}

type ModelCatalogRouteVariantCollector = {
  entries: ModelCatalogEntry[];
  indexByKey: Map<string, number>;
};

function createModelCatalogSnapshot(
  entries: ModelCatalogEntry[],
  routeVariants: ModelCatalogRouteVariantCollector,
  providerOutcomes?: ModelCatalogSnapshot["providerOutcomes"],
): ModelCatalogSnapshot {
  const keyOf = createModelCatalogIdentityKeyResolver();
  const orders = new Map<string, Map<string, number>>();
  for (const outcome of providerOutcomes ?? []) {
    if (outcome.status !== "ready" || !outcome.modelOrder?.length) {
      continue;
    }
    const provider = normalizeProviderId(outcome.provider);
    const order = new Map<string, number>();
    for (const id of outcome.modelOrder) {
      const key = keyOf({ provider, id });
      if (!order.has(key)) {
        order.set(key, order.size);
      }
    }
    orders.set(provider, order);
  }
  const rankEntry = (entry: ModelCatalogEntry): ModelCatalogEntry => {
    const order = orders.get(normalizeProviderId(entry.provider));
    if (!order) {
      return entry;
    }
    const rank = order.get(keyOf(entry));
    return {
      ...entry,
      providerOrder:
        rank ?? (entry.providerOrder === undefined ? undefined : order.size + entry.providerOrder),
    };
  };
  const sortRows = (rows: ModelCatalogEntry[]) =>
    sortModelCatalogEntries(orders.size === 0 ? rows : rows.map(rankEntry));
  return { entries: sortRows(entries), routeVariants: sortRows(routeVariants.entries) };
}

export function loadManifestModelCatalog(params: {
  config: OpenClawConfig;
  workspaceDir?: string;
  fallbackToMetadataScan?: boolean;
  metadataSnapshot?: PluginMetadataSnapshot;
}): ModelCatalogEntry[] {
  if (params.config.models?.mode === "replace") {
    return [];
  }
  const resolvedSnapshot =
    params.metadataSnapshot ??
    (params.fallbackToMetadataScan === false
      ? getCurrentPluginMetadataSnapshot({
          config: params.config,
          ...(params.workspaceDir !== undefined ? { workspaceDir: params.workspaceDir } : {}),
          ...(params.workspaceDir === undefined ? { allowWorkspaceScopedSnapshot: true } : {}),
        })
      : resolvePluginMetadataSnapshot({
          config: params.config,
          ...(params.workspaceDir !== undefined ? { workspaceDir: params.workspaceDir } : {}),
          env: process.env,
          allowWorkspaceScopedCurrent: params.workspaceDir === undefined,
        }));
  return resolvedSnapshot ? loadManifestModelCatalogRows(params.config, resolvedSnapshot) : [];
}

export function overlayConfiguredModelCatalog(params: {
  catalog: readonly ModelCatalogEntry[];
  config: OpenClawConfig;
  workspaceDir?: string;
}): ModelCatalogEntry[] {
  const models = params.config.models?.mode === "replace" ? [] : [...params.catalog];
  mergeCatalogEntries(
    models,
    buildConfiguredModelCatalog({
      cfg: params.config,
      catalog: models,
      workspaceDir: params.workspaceDir,
    }),
    { preserveBaseCompat: true },
  );
  return models;
}

function loadManifestModelCatalogRows(
  config: OpenClawConfig,
  snapshot: PluginMetadataSnapshot,
  preparedPlan?: ReturnType<typeof planEffectiveModelCatalogRows>,
): ModelCatalogEntry[] {
  if (config.models?.mode === "replace") {
    return [];
  }
  const source = getActiveRemoteModelCatalog(config) ?? snapshot;
  const cached = manifestModelCatalogCache.get(config);
  const cachedRows = cached?.snapshot === snapshot ? cached.rowsBySource.get(source) : undefined;
  if (cachedRows) {
    return cachedRows;
  }
  const plugins = resolveEligibleManifestCatalogPlugins(snapshot, config);
  const plan =
    preparedPlan ??
    planEffectiveModelCatalogRows({
      registry: { plugins },
      config,
    });
  const providerOrderByKey = new Map<string, number>();
  for (const plugin of plugins) {
    for (const [provider, providerCatalog] of Object.entries(
      plugin.modelCatalog?.providers ?? {},
    )) {
      providerCatalog.models.forEach((model, providerOrder) => {
        const key = buildModelCatalogMergeKey(provider, model.id);
        if (!providerOrderByKey.has(key)) {
          providerOrderByKey.set(key, providerOrder);
        }
      });
    }
  }
  const rows = plan.rows.map((row) => {
    const entry = modelCatalogRowToEntry(row);
    const providerOrder = providerOrderByKey.get(buildModelCatalogMergeKey(row.provider, row.id));
    if (providerOrder !== undefined) {
      entry.providerOrder = providerOrder;
    }
    return entry;
  });
  manifestModelCatalogCache.set(config, { snapshot, rowsBySource: new WeakMap([[source, rows]]) });
  return rows;
}

function sortModelCatalogEntries(entries: ModelCatalogEntry[]): ModelCatalogEntry[] {
  return entries.map(normalizeCatalogEntryContract).toSorted(compareModelCatalogEntries);
}

export async function buildPreparedModelCatalogSnapshot(
  params: BuildPreparedModelCatalogParams,
): Promise<ModelCatalogSnapshot> {
  const models: ModelCatalogEntry[] = [];
  const routeVariants: ModelCatalogRouteVariantCollector = { entries: [], indexByKey: new Map() };
  const cfg = params.config;
  const env = params.env ?? process.env;
  const timingEnabled = isDiagnosticFlagEnabled("ingress.timing", cfg);
  const startMs = timingEnabled ? Date.now() : 0;
  const logStage = (stage: string, extra?: string) => {
    if (!timingEnabled) {
      return;
    }
    const suffix = extra ? ` ${extra}` : "";
    log.info(`model-catalog stage=${stage} elapsedMs=${Date.now() - startMs}${suffix}`);
  };
  const workspaceDir = params.workspaceDir;
  const manifestMetadataSnapshot = params.metadataSnapshot;
  const normalizeModelId = createConfiguredProviderCatalogModelIdNormalizer({
    manifestPlugins: manifestMetadataSnapshot,
  });
  const normalizeProvider = createPreparedModelCatalogProviderNormalizer(
    manifestMetadataSnapshot,
    cfg,
    env,
  );
  const observedProviders = new Set(
    params.providerOutcomes?.map((outcome) => normalizeProvider(outcome.provider)),
  );
  const { buildShouldSuppressBuiltInModelCore } = await loadModelSuppression();
  await prepareProviderModelPolicySurfaces();
  logStage("catalog-deps-ready");
  const entries = params.models;
  const manifestPlan = planEffectiveModelCatalogRows({
    registry: {
      plugins: resolveEligibleManifestCatalogPlugins(manifestMetadataSnapshot, cfg),
    },
    config: cfg,
  });
  const declaredManifestModels = loadManifestModelCatalogRows(
    cfg,
    manifestMetadataSnapshot,
    manifestPlan,
  );
  logStage("registry-read", `entries=${entries.length}`);

  const shouldSuppressBuiltInModel = buildShouldSuppressBuiltInModelCore({
    config: cfg,
    metadataSnapshot: manifestMetadataSnapshot,
  });
  logStage("suppress-resolver-ready");

  for (const entry of entries) {
    const id = entry.id.trim();
    if (!id) {
      continue;
    }
    const rawProvider = entry.provider.trim();
    if (!rawProvider) {
      continue;
    }
    const provider = normalizeProvider(rawProvider);
    const baseUrl = entry.baseUrl?.trim();
    if (shouldSuppressBuiltInModel({ provider, id, baseUrl })) {
      continue;
    }
    const model = modelCatalogRowToEntry({
      ...entry,
      id,
      name: entry.name.trim() || id,
      provider,
      baseUrl,
    });
    models.push(model);
  }
  const manifestKeyOf = createModelCatalogIdentityKeyResolver();
  const orderedRegistryModels = assignProviderModelOrder(models, declaredManifestModels, {
    appendUnknown: false,
    identityKeyOf: manifestKeyOf,
  });
  models.splice(0, models.length, ...orderedRegistryModels);
  mergeCatalogEntries(routeVariants.entries, orderedRegistryModels, {
    identityKeyOf: manifestKeyOf,
    routeVariantIndex: routeVariants.indexByKey,
  });
  const dynamicManifestKeys = new Set(
    manifestPlan.entries.flatMap((entry) =>
      entry.discovery === "runtime" || entry.discovery === "refreshable"
        ? entry.rows.map((row) => buildModelCatalogMergeKey(row.provider, row.id))
        : [],
    ),
  );
  const runtimeDiscoveryProviders = new Set([
    ...observedProviders,
    ...manifestPlan.entries.flatMap((entry) =>
      entry.discovery === "runtime" || entry.discovery === "refreshable"
        ? [normalizeProviderId(entry.provider)]
        : [],
    ),
  ]);
  const discoveredKeys = new Set(models.map(manifestKeyOf));
  const discoveredByRoute = new Map(
    orderedRegistryModels.map((entry) => [
      catalogRouteVariantKey(entry, manifestKeyOf(entry)),
      entry,
    ]),
  );
  const manifestModels = declaredManifestModels.filter(
    (entry) =>
      (params.includeProviderPluginAugmentation === false ||
        !dynamicManifestKeys.has(buildModelCatalogMergeKey(entry.provider, entry.id))) &&
      (!observedProviders.has(entry.provider) || discoveredKeys.has(manifestKeyOf(entry))),
  );
  const enrichedManifestModels = manifestModels.map((entry) => {
    const discovered = discoveredByRoute.get(catalogRouteVariantKey(entry, manifestKeyOf(entry)));
    if (!discovered) {
      return entry;
    }
    const patch: Partial<ModelCatalogEntry> = {};
    if (discovered.inference) {
      patch.inference = discovered.inference;
    }
    if (discovered.input && entry.input) {
      if (discovered.inference?.audioInput === false && entry.input.includes("audio")) {
        const filtered = entry.input.filter((modality) => modality !== "audio");
        patch.input = filtered.length > 0 ? filtered : ["text"];
      } else if (
        discovered.inference?.audioInput !== false &&
        discovered.inference?.chat !== false &&
        entry.api !== "anthropic-messages" &&
        discovered.input.includes("audio") &&
        !entry.input.includes("audio")
      ) {
        patch.input = [...entry.input, "audio"];
      }
    }
    return Object.keys(patch).length > 0 ? Object.assign({}, entry, patch) : entry;
  });
  mergeCatalogEntries(routeVariants.entries, enrichedManifestModels, {
    identityKeyOf: manifestKeyOf,
    routeVariantIndex: routeVariants.indexByKey,
  });
  mergeCatalogEntries(models, enrichedManifestModels, { identityKeyOf: manifestKeyOf });
  logStage("manifest-models-merged", `entries=${models.length}`);
  const configuredCatalogParams = {
    cfg,
    catalog: orderedRegistryModels,
    manifestPlugins: manifestMetadataSnapshot,
  };
  const configuredModels = buildConfiguredModelCatalog(configuredCatalogParams);
  logStage("configured-models-prepared", `entries=${models.length}`);

  const augmentProviders =
    cfg.models?.mode !== "replace" &&
    !params.readOnly &&
    params.includeProviderPluginAugmentation !== false;
  if (augmentProviders) {
    const augmentEntries = [...models];
    if (configuredModels.length > 0) {
      mergeCatalogEntries(augmentEntries, configuredModels, {
        catalogRoutes: routeVariants,
        preserveBaseCompat: true,
      });
    }
    const { createProviderApiKeyResolverFromPreparedCredentials } =
      await loadProviderApiKeyResolver();
    const resolveProviderApiKeyForProvider = createProviderApiKeyResolverFromPreparedCredentials(
      env,
      params.authCredentials,
      cfg,
      workspaceDir,
      params.selectedProfileIds,
    );
    const resolveProviderApiKey = (providerId?: string) =>
      providerId?.trim()
        ? resolveProviderApiKeyForProvider(providerId)
        : { apiKey: undefined, discoveryApiKey: undefined };
    const supplemental = await augmentModelCatalogWithProviderPlugins({
      providerOutcomes: params.providerOutcomes,
      providerIds: params.providerIds,
      config: cfg,
      workspaceDir,
      env,
      metadataSnapshot: manifestMetadataSnapshot,
      context: {
        config: cfg,
        agentDir: params.agentDir,
        workspaceDir,
        env,
        resolveProviderApiKey,
        entries: augmentEntries,
      },
    });
    if (supplemental.length > 0) {
      const keyOf = createModelCatalogIdentityKeyResolver();
      const accountVisibleModelKeys = new Set([...models, ...configuredModels].map(keyOf));
      const normalizedSupplemental: ModelCatalogEntry[] = [];
      for (const entry of supplemental) {
        const provider = normalizeProvider(entry.provider);
        const owners = manifestMetadataSnapshot.owners;
        const pluginIds =
          owners.modelCatalogProviders.get(provider) ?? owners.providers.get(provider);
        const pluginId = pluginIds?.length === 1 ? pluginIds[0] : undefined;
        const plugin = pluginId ? manifestMetadataSnapshot.byPluginId.get(pluginId) : undefined;
        if (!isProviderCatalogSourceAllowed({ provider, config: cfg, plugin })) {
          continue;
        }
        const id = normalizeModelId(provider, entry.id);
        if (
          runtimeDiscoveryProviders.has(normalizeProviderId(provider)) &&
          !accountVisibleModelKeys.has(keyOf({ provider, id }))
        ) {
          continue;
        }
        normalizedSupplemental.push({
          ...entry,
          provider,
          id,
        });
      }
      const orderedSupplemental = assignProviderModelOrder(normalizedSupplemental, [
        ...declaredManifestModels,
        ...models,
      ]);
      mergeCatalogEntries(routeVariants.entries, orderedSupplemental, {
        routeVariantIndex: routeVariants.indexByKey,
      });
      mergeCatalogEntries(models, orderedSupplemental, { matchSupplementalRoutes: true });
    }
  }
  logStage("plugin-models-merged", `entries=${models.length}`);

  if (configuredModels.length > 0) {
    // Only provider augmentation crosses an async boundary that can change provider policies.
    const configuredOverrides = augmentProviders
      ? buildConfiguredModelCatalog(configuredCatalogParams)
      : configuredModels;
    routeVariants.indexByKey.clear();
    const keyOf = createModelCatalogIdentityKeyResolver();
    routeVariants.entries.forEach((entry, index) => {
      const key = catalogRouteVariantKey(entry, keyOf(entry));
      if (!routeVariants.indexByKey.has(key)) {
        routeVariants.indexByKey.set(key, index);
      }
    });
    mergeCatalogEntries(models, configuredOverrides, {
      identityKeyOf: keyOf,
      catalogRoutes: routeVariants,
      preserveBaseCompat: true,
    });
    mergeCatalogEntries(routeVariants.entries, configuredOverrides, {
      identityKeyOf: keyOf,
      routeVariantIndex: routeVariants.indexByKey,
      preserveBaseCompat: true,
    });
  }
  logStage("configured-models-finalized", `entries=${models.length}`);

  const snapshot = createModelCatalogSnapshot(models, routeVariants, params.providerOutcomes);
  logStage("complete", `entries=${snapshot.entries.length}`);
  return params.providerOutcomes
    ? {
        ...snapshot,
        authoritative: params.providerOutcomes.every((outcome) => outcome.status === "ready"),
      }
    : snapshot;
}
