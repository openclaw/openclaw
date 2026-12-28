import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { asPositiveFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { copyModelOutputLimit } from "../config/model-provider-rows.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { withPluginMetadataSnapshotScope } from "../plugins/current-plugin-metadata-snapshot.js";
import type { PluginManifestRegistry } from "../plugins/manifest-registry.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import {
  capturedServingLimits,
  getProviderCatalogRefresh,
} from "../plugins/provider-catalog-expiry.js";
import type { ProviderCatalogOutcome } from "../plugins/provider-catalog.types.js";
import type { PreparedProviderStaticCatalog } from "../plugins/provider-discovery.js";
import {
  normalizeProviderConfigWithPlugin,
  resolveProviderConfigApiKeyWithPlugin,
} from "../plugins/provider-runtime.js";
import { appendConfigPathSegment } from "../shared/dot-path.js";
import { isRecord } from "../utils.js";
import { ensureAuthProfileStoreAsync } from "./auth-profiles/store-runtime.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import {
  type ConfiguredModelSources,
  type InheritedRoutes,
  type PlannedModelCatalogSources,
  restorePluginModelSources,
} from "./model-catalog-json.js";
import { modelTransportRoutesPhysicallyMatch } from "./model-compat-catalog.js";
import { normalizeModelCostForCatalog } from "./model-cost-normalization.js";
import {
  buildSourceModelFields,
  findUnwritableProviderReason,
  mergeProviderModels,
  mergeProviders,
  mergeWithExistingProviderSecrets,
  preserveSavedOutputLimits,
  modelForChangedRoute,
  normalizeProviderMapKeys,
  type ExistingProviderConfig,
  type ProviderModelCatalog,
  type SourceModelFields,
} from "./models-config.merge.js";
import {
  materializeConfiguredProviderCatalogModels,
  normalizeProviderCatalogModelsForConfig,
} from "./models-config.providers.catalog.js";
import { customDiscoveryModels } from "./models-config.providers.discovery-scope.js";
import {
  type DiscoveredCatalogs,
  resolveImplicitProviders,
} from "./models-config.providers.implicit.js";
import { resolveProviderPluginLookupKey } from "./models-config.providers.policy.lookup.js";
import type { SecretDefaults } from "./models-config.providers.secret-helpers.js";
import {
  normalizeConfiguredProviderApiKey,
  normalizeHeaderValues,
  normalizeResolvedEnvApiKey,
  resolveApiKeyFromProfiles,
  resolveMissingProviderApiKey,
} from "./models-config.providers.secret-helpers.js";
import type { ProviderConfig } from "./models-config.providers.secrets.js";
import {
  enforceSourceManagedProviderSecrets,
  normalizeSourceProviderLookup,
} from "./models-config.providers.source-managed.js";
import {
  encodePluginModelCatalogRelativePath,
  filterGeneratedPluginModelCatalogProviders,
  PLUGIN_MODEL_CATALOG_GENERATED_BY,
  resolvePluginModelCatalogOwnerPluginId,
  type PersistedPluginModelCatalog,
} from "./plugin-model-catalog.js";

type ModelsConfig = NonNullable<OpenClawConfig["models"]>;

async function normalizeProviders(params: {
  providers: ModelsConfig["providers"];
  agentDir: string;
  env?: NodeJS.ProcessEnv;
  secretDefaults?: SecretDefaults;
  sourceConfigForSecrets?: OpenClawConfig;
  secretRefManagedProviders?: Set<string>;
  manifestRegistry?: Pick<PluginManifestRegistry, "plugins">;
}): Promise<ModelsConfig["providers"]> {
  const { providers } = params;
  if (!providers) {
    return providers;
  }
  const env = params.env ?? process.env;
  const sourceProviders = normalizeSourceProviderLookup(
    params.sourceConfigForSecrets?.models?.providers,
  );
  let authStore: Awaited<ReturnType<typeof ensureAuthProfileStoreAsync>> | undefined;
  const resolveProfileApiKey = async (providerKey: string) => {
    authStore ??= await ensureAuthProfileStoreAsync(params.agentDir, {
      allowKeychainPrompt: false,
    });
    return resolveApiKeyFromProfiles({
      provider: providerKey,
      store: authStore,
      env,
    });
  };
  let mutated = false;
  const next: Record<string, ProviderConfig> = {};

  for (const [key, provider] of Object.entries(providers)) {
    const normalizedKey = key.trim();
    if (!normalizedKey) {
      mutated = true;
      continue;
    }
    if (normalizedKey !== key) {
      mutated = true;
    }
    const sourceProvider = sourceProviders.get(normalizeProviderId(normalizedKey));
    const source =
      sourceProvider && params.sourceConfigForSecrets
        ? {
            config: params.sourceConfigForSecrets,
            providerKey: sourceProvider.providerKey,
          }
        : undefined;
    let normalizedProvider = provider;
    const normalizedHeaders = normalizeHeaderValues({
      headers: normalizedProvider.headers,
      secretDefaults: params.secretDefaults,
      source,
    });
    if (normalizedHeaders.mutated) {
      normalizedProvider = { ...normalizedProvider, headers: normalizedHeaders.headers };
    }
    const sourceInput =
      sourceProvider?.providerConfig.apiKey !== undefined
        ? {
            config: params.sourceConfigForSecrets,
            path: `${appendConfigPathSegment("models.providers", sourceProvider.providerKey)}.apiKey`,
            value: sourceProvider.providerConfig.apiKey,
            defaults: params.sourceConfigForSecrets?.secrets?.defaults,
          }
        : undefined;
    normalizedProvider = normalizeConfiguredProviderApiKey({
      providerKey: normalizedKey,
      sourceInput,
      provider: normalizedProvider,
      secretDefaults: params.secretDefaults,
      secretRefManagedProviders: params.secretRefManagedProviders,
    });

    normalizedProvider = normalizeResolvedEnvApiKey({
      providerKey: normalizedKey,
      provider: normalizedProvider,
      env,
      secretRefManagedProviders: params.secretRefManagedProviders,
    });

    const needsProfileApiKey = normalizedProvider.models?.length && !normalizedProvider.apiKey;
    const profileApiKey = needsProfileApiKey
      ? await resolveProfileApiKey(normalizedKey)
      : undefined;
    const runtimeProviderKey = needsProfileApiKey
      ? resolveProviderPluginLookupKey(normalizedKey).trim()
      : undefined;
    normalizedProvider = resolveMissingProviderApiKey({
      providerKey: normalizedKey,
      provider: normalizedProvider,
      env,
      profileApiKey,
      secretRefManagedProviders: params.secretRefManagedProviders,
      providerApiKeyResolver:
        runtimeProviderKey !== undefined
          ? (providerEnv) =>
              resolveProviderConfigApiKeyWithPlugin({
                provider: runtimeProviderKey,
                ...(params.manifestRegistry ? { manifestRegistry: params.manifestRegistry } : {}),
                context: { provider: normalizedKey, env: providerEnv },
              })
          : undefined,
    });

    normalizedProvider =
      normalizeProviderConfigWithPlugin({
        provider: resolveProviderPluginLookupKey(normalizedKey, normalizedProvider),
        ...(params.manifestRegistry ? { manifestRegistry: params.manifestRegistry } : {}),
        context: { provider: normalizedKey, providerConfig: normalizedProvider },
      }) ?? normalizedProvider;

    mutated ||= normalizedProvider !== provider;

    const existing = next[normalizedKey];
    if (existing) {
      mutated = true;
      next[normalizedKey] = {
        ...existing,
        ...normalizedProvider,
        models: normalizedProvider.models ?? existing.models,
      };
      continue;
    }
    next[normalizedKey] = normalizedProvider;
  }

  const normalizedProviders = mutated ? next : providers;
  return enforceSourceManagedProviderSecrets({
    providers: normalizedProviders,
    sourceConfigForSecrets: params.sourceConfigForSecrets,
    secretRefManagedProviders: params.secretRefManagedProviders,
  });
}

export type PreparedModelsConfigContext = Readonly<{
  cfg: OpenClawConfig;
  discoveryAuthConfig: OpenClawConfig;
  discoveryAuthEnv?: NodeJS.ProcessEnv;
  sourceConfigForSecrets: OpenClawConfig;
  agentDir: string;
  env: NodeJS.ProcessEnv;
  envFingerprint: NodeJS.ProcessEnv | string;
  workspaceDir?: string;
  pluginMetadataSnapshot?: PluginMetadataSnapshot;
  preparedStaticProviderCatalog?: PreparedProviderStaticCatalog;
  providerDiscoveryProviderIds?: readonly string[];
  providerDiscoveryTimeoutMs?: number;
  providerDiscoveryEntriesOnly?: boolean;
  onProviderCatalogOutcome?: (outcome: ProviderCatalogOutcome) => void;
}>;

type ModelsJsonPlan = { plannedCatalogs?: PlannedModelCatalogSources } & (
  | {
      action: "skip" | "noop";
      pluginCatalogWrites?: Record<string, string>;
      skippedProviders?: string[];
    }
  | {
      action: "write";
      contents: string;
      pluginCatalogWrites?: Record<string, string>;
      skippedProviders?: string[];
    }
);

async function resolveProvidersForModelsJson(params: {
  context: PreparedModelsConfigContext;
  authStore?: AuthProfileStore;
  discoveredCatalogs: DiscoveredCatalogs;
}) {
  const { context } = params;
  const { agentDir, env } = context;
  const explicitProviders = stripBlankProviderBaseUrls(
    materializeConfiguredProviderCatalogModels(context.cfg.models?.providers, {
      useListing: context.cfg.models?.mode !== "replace",
      manifestPlugins: context.pluginMetadataSnapshot,
    }) ?? {},
  );
  const cfg = context.cfg.models?.providers
    ? { ...context.cfg, models: { ...context.cfg.models, providers: explicitProviders } }
    : context.cfg;
  const sourceModelFields = buildSourceModelFields(explicitProviders);
  const declarations = normalizeProviderMapKeys(explicitProviders);
  if (cfg.models?.mode === "replace") {
    return { providers: declarations, declarations, sourceModelFields };
  }
  const unavailable = new Map<string, boolean>();
  const implicitProviders = await resolveImplicitProviders({
    agentDir,
    ...(params.authStore ? { authStore: params.authStore } : {}),
    config: cfg,
    discoveryAuthConfig: context.discoveryAuthConfig,
    discoveryAuthEnv: context.discoveryAuthEnv,
    sourceConfigForSecrets: context.sourceConfigForSecrets,
    env,
    ...(context.workspaceDir ? { workspaceDir: context.workspaceDir } : {}),
    explicitProviders,
    sourceModelFields,
    pluginMetadataSnapshot: context.pluginMetadataSnapshot,
    preparedStaticProviderCatalog: context.preparedStaticProviderCatalog,
    providerDiscoveryProviderIds: context.providerDiscoveryProviderIds,
    providerDiscoveryTimeoutMs: context.providerDiscoveryTimeoutMs,
    providerDiscoveryEntriesOnly: context.providerDiscoveryEntriesOnly === true,
    onProviderCatalogOutcome: (outcome) => {
      const id = normalizeProviderId(outcome.provider);
      unavailable.set(
        id,
        unavailable.get(id) !== false &&
          outcome.status === "unavailable" &&
          outcome.profileId === undefined,
      );
      context.onProviderCatalogOutcome?.(outcome);
    },
    discoveredCatalogs: params.discoveredCatalogs,
  });
  const providers = mergeProviders({
    implicit: implicitProviders,
    explicit: declarations,
    sourceModelFields,
    owners: context.pluginMetadataSnapshot?.owners,
  });
  return { providers, declarations, sourceModelFields, unavailable };
}

function stripBlankProviderBaseUrls(
  providers: Record<string, ProviderConfig>,
): Record<string, ProviderConfig> {
  let mutated = false;
  const next: Record<string, ProviderConfig> = {};
  for (const [key, provider] of Object.entries(providers)) {
    if (typeof provider?.baseUrl === "string" && provider.baseUrl.trim() === "") {
      const { baseUrl: _blank, ...rest } = provider;
      next[key] = rest as ProviderConfig;
      mutated = true;
      continue;
    }
    next[key] = provider;
  }
  return mutated ? next : providers;
}

function withCustomContextWindows(id: string, provider: ProviderConfig): ProviderConfig {
  const limits = capturedServingLimits(id);
  if (!limits?.length) {
    return provider;
  }
  const route = { api: "openai-completions", baseUrl: provider.baseUrl };
  const windows = new Map<string, number>();
  for (const limit of limits) {
    if (!windows.has(limit.id) && modelTransportRoutesPhysicallyMatch(route, limit)) {
      windows.set(limit.id, limit.tokens);
    }
  }
  if (!windows.size) {
    return provider;
  }
  const targets = new Set(customDiscoveryModels(provider));
  return {
    ...provider,
    models: provider.models.map((model) => {
      const contextWindow =
        model.contextWindow === undefined && targets.has(model) && windows.get(model.id);
      return contextWindow ? { ...model, contextWindow } : model;
    }),
  };
}

function readExistingProviders(parsed: unknown): Record<string, ExistingProviderConfig> {
  return isRecord(parsed) && isRecord(parsed.providers)
    ? (parsed.providers as Record<string, ExistingProviderConfig>)
    : {};
}

function reconcilePluginModels(
  id: string,
  saved: ProviderConfig,
  current: ProviderConfig,
  sources: ConfiguredModelSources,
  inheritedRoutes: InheritedRoutes,
  owners: PluginMetadataSnapshot["owners"] | undefined,
  fresh?: { config: ProviderConfig; sourceModelFields: SourceModelFields },
) {
  const configured = new Map((fresh?.config ?? current).models?.map((model) => [model.id, model]));
  const originals = sources.get(id);
  const retained = saved.models.flatMap((row) => {
    if (!isRecord(row) || typeof row.id !== "string") {
      return [];
    }
    const inherited = inheritedRoutes.get(row);
    const route = { api: row.api ?? saved.api, baseUrl: row.baseUrl ?? saved.baseUrl };
    if (inherited?.api) {
      delete row.api;
    }
    if (inherited?.baseUrl) {
      delete row.baseUrl;
    }
    const matches = (target: ProviderConfig["models"][number], provider = current) =>
      modelTransportRoutesPhysicallyMatch(route, {
        api: target.api ?? provider.api,
        baseUrl: target.baseUrl ?? provider.baseUrl,
      });
    let model = configured.get(row.id);
    const originalMatches = matches(row);
    if (model && (row.api || row.baseUrl)) {
      model = { ...model, api: model.api ?? row.api, baseUrl: model.baseUrl ?? row.baseUrl };
    }
    const modelMatches = model ? matches(model) : originalMatches;
    if (!originalMatches && !modelMatches) {
      if (!fresh || !matches(row, fresh.config)) {
        return [];
      }
      const {
        contextWindow: _window,
        contextTokens: _tokens,
        ...inventory
      } = modelForChangedRoute(row);
      if (model) {
        originals?.set(row.id, inventory);
        return [];
      }
      return [inventory];
    }
    if (!model) {
      return [row];
    }
    configured.set(row.id, model);
    if (originals?.get(row.id) === null) {
      const source = originalMatches
        ? row
        : {
            ...row,
            ...route,
            inheritedRoute: { api: !row.api, baseUrl: !row.baseUrl },
          };
      copyModelOutputLimit(row, source);
      originals.set(row.id, source);
    }
    return modelMatches ? [row] : [];
  });
  const { models } = mergeProviderModels(
    { ...saved, models: retained },
    { ...current, models: [...configured.values()] },
    {
      providerId: id,
      modelIdMatching: "exact",
      sourceModelFields: fresh?.sourceModelFields,
      owners,
    },
  );
  if (fresh) {
    return models;
  }
  const positions = new Map(saved.models.map((row, index) => [row?.id, index]));
  return models.toSorted(
    (a, b) => (positions.get(a.id) ?? Infinity) - (positions.get(b.id) ?? Infinity),
  );
}

export async function planOpenClawModelsJson(params: {
  context: PreparedModelsConfigContext;
  authStore?: AuthProfileStore;
  existingRaw: string;
  existingParsed: unknown;
  pluginCatalogs?: readonly PersistedPluginModelCatalog[];
}): Promise<ModelsJsonPlan> {
  const { context } = params;
  const { cfg, agentDir, env } = context;
  const discoveredCatalogs: DiscoveredCatalogs = new Map();
  const { providers, declarations, sourceModelFields, unavailable } =
    await resolveProvidersForModelsJson({
      context,
      ...(params.authStore ? { authStore: params.authStore } : {}),
      discoveredCatalogs,
    });

  if (Object.keys(providers).length === 0) {
    if (cfg.models?.mode === "replace") {
      return {
        action: "write",
        contents: `${JSON.stringify({ providers: {} }, null, 2)}\n`,
        pluginCatalogWrites: {},
        plannedCatalogs: { models: { providers: {} }, pluginCatalogs: [] },
      };
    }
    return { action: "skip" };
  }

  const mode = cfg.models?.mode ?? "merge";
  const secretRefManagedProviders = new Set<string>();
  const providerPolicyManifestRegistry =
    context.pluginMetadataSnapshot?.pluginIds === undefined
      ? context.pluginMetadataSnapshot?.manifestRegistry
      : undefined;
  const normalize = () =>
    normalizeProviders({
      providers,
      agentDir,
      env,
      secretDefaults: cfg.secrets?.defaults,
      sourceConfigForSecrets: context.sourceConfigForSecrets,
      secretRefManagedProviders,
      ...(providerPolicyManifestRegistry
        ? { manifestRegistry: providerPolicyManifestRegistry }
        : {}),
    });
  const normalizedProviders =
    (await (context.pluginMetadataSnapshot && providerPolicyManifestRegistry
      ? withPluginMetadataSnapshotScope(context.pluginMetadataSnapshot, normalize)
      : normalize())) ?? providers;
  const selected = mode === "merge" ? getProviderCatalogRefresh()?.providerIds : undefined;
  const inheritedRoutes: InheritedRoutes = new WeakMap();
  const generatedCatalogProviders: Record<string, ExistingProviderConfig> = {};
  for (const { pluginId, contents } of params.pluginCatalogs ?? []) {
    const catalog = safeParseJsonRecord(contents);
    if (!catalog || !isRecord(catalog.providers)) {
      continue;
    }
    restorePluginModelSources(catalog, declarations, inheritedRoutes);
    const accepted = filterGeneratedPluginModelCatalogProviders({
      catalogPluginId: pluginId,
      config: context.cfg,
      parsedCatalog: catalog,
      pluginMetadataSnapshot: context.pluginMetadataSnapshot,
      providers: readExistingProviders(catalog),
    });
    Object.assign(generatedCatalogProviders, normalizeProviderMapKeys(accepted));
  }
  function mergeSavedProviders(
    nextProviders: Record<string, ProviderConfig>,
    existingProviders: Record<string, ExistingProviderConfig>,
  ) {
    if (mode !== "merge") {
      return nextProviders;
    }
    return mergeWithExistingProviderSecrets({
      nextProviders,
      existingProviders,
      secretRefManagedProviders,
      declarations,
      owners: context.pluginMetadataSnapshot?.owners,
    });
  }
  const mergedProviders = mergeSavedProviders(normalizedProviders, generatedCatalogProviders);
  const configuredModelSources: ConfiguredModelSources = new Map();
  if (mode === "merge") {
    for (const [id, config] of Object.entries(declarations)) {
      const current = mergedProviders[id];
      if (!current) {
        continue;
      }
      if (config.models?.length) {
        configuredModelSources.set(id, new Map(config.models.map((model) => [model.id, null])));
      }
      const retained = unavailable?.get(id) ? generatedCatalogProviders[id] : undefined;
      const fresh = retained ? undefined : discoveredCatalogs.get(id)?.provider;
      const saved =
        retained ??
        fresh ??
        (selected && !selected.includes(id) ? generatedCatalogProviders[id] : undefined);
      if (!Array.isArray(saved?.models)) {
        continue;
      }
      const models = reconcilePluginModels(
        id,
        saved,
        current,
        configuredModelSources,
        inheritedRoutes,
        context.pluginMetadataSnapshot?.owners,
        fresh || retained ? { config, sourceModelFields } : undefined,
      );
      mergedProviders[id] = { ...current, api: current.api ?? saved.api, models };
    }
  }
  const finalizeProviders = (candidateProviders: Record<string, ProviderConfig>) => {
    const normalized =
      normalizeProviderCatalogModelsForConfig(candidateProviders) ?? candidateProviders;
    return (
      enforceSourceManagedProviderSecrets({
        providers: normalized,
        sourceConfigForSecrets: context.sourceConfigForSecrets,
        secretRefManagedProviders,
      }) ?? normalized
    );
  };
  const explicitProviderIds = new Set(
    Object.keys(cfg.models?.providers ?? {}).map((providerId) => normalizeProviderId(providerId)),
  );
  const providersByOwner = preserveSavedOutputLimits(
    finalizeProviders(mergedProviders),
    generatedCatalogProviders,
    "discovered",
    context.pluginMetadataSnapshot?.owners,
  );
  const skippedProviders = new Set<string>();
  const skippedRootProviderIds: string[] = [];
  const partitionMetadataSnapshot = context.pluginMetadataSnapshot;
  const splitRootProviders: Record<string, ProviderConfig> = {};
  const pluginProviders: Record<string, Record<string, ProviderConfig>> = {};
  for (const [providerId, provider] of Object.entries(providersByOwner)) {
    const normalizedId = normalizeProviderId(providerId);
    const pluginId =
      resolvePluginModelCatalogOwnerPluginId({
        providerId,
        pluginMetadataSnapshot: partitionMetadataSnapshot,
      }) ??
      (explicitProviderIds.has(normalizedId)
        ? undefined
        : (discoveredCatalogs.get(normalizedId)?.pluginId ??
          resolvePluginModelCatalogOwnerPluginId({
            providerId,
            pluginMetadataSnapshot: partitionMetadataSnapshot,
            includeCliBackends: true,
          })));
    const skipReason = findUnwritableProviderReason(providerId, provider);
    if (skipReason) {
      skippedProviders.add(skipReason);
      if (!pluginId) {
        skippedRootProviderIds.push(normalizedId);
      }
      continue;
    }
    if (!pluginId) {
      splitRootProviders[providerId] = provider;
      continue;
    }
    const pluginCatalog = (pluginProviders[pluginId] ??= {});
    pluginCatalog[providerId] = provider;
  }
  const plannedPluginCatalogs: { pluginId: string; catalog: unknown }[] = [];
  const pluginCatalogWrites = Object.fromEntries(
    Object.entries(pluginProviders).map(([pluginId, catalogProviders]) => {
      const configuredOnlyModelIds: Record<string, string[]> = {};
      const pluginModelDefaults: Record<string, Record<string, unknown>> = {};
      for (const id of Object.keys(catalogProviders)) {
        const defaults = new Map<string, NonNullable<ProviderModelCatalog["models"]>[number]>();
        for (const [modelId, source] of configuredModelSources.get(id) ?? []) {
          if (source === null) {
            (configuredOnlyModelIds[id] ??= []).push(modelId);
          } else {
            const { headers: _headers, ...metadata } = source;
            const normalized = normalizeModelCostForCatalog({
              ...metadata,
              name: metadata.name || undefined,
              contextWindow: asPositiveFiniteNumber(metadata.contextWindow),
              maxTokens: asPositiveFiniteNumber(metadata.maxTokens),
            });
            copyModelOutputLimit(source, normalized);
            defaults.set(modelId, normalized);
          }
        }
        if (defaults.size) {
          const retained = preserveSavedOutputLimits(
            { [id]: { ...catalogProviders[id], models: [...defaults.values()] } },
            generatedCatalogProviders,
            "discovered",
            context.pluginMetadataSnapshot?.owners,
          );
          pluginModelDefaults[id] = Object.fromEntries(
            Object.values(retained).flatMap(({ models }) =>
              models.map((model) => [model.id, model]),
            ),
          );
        }
      }
      const catalog = {
        generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
        providers: catalogProviders,
        ...(Object.keys(configuredOnlyModelIds).length ? { configuredOnlyModelIds } : {}),
        ...(Object.keys(pluginModelDefaults).length ? { pluginModelDefaults } : {}),
      };
      plannedPluginCatalogs.push({ pluginId, catalog });
      return [
        encodePluginModelCatalogRelativePath(pluginId),
        `${JSON.stringify(catalog, null, 2)}\n`,
      ];
    }),
  );
  const existingRootProviders = readExistingProviders(params.existingParsed);
  const rootProviders = mergeSavedProviders(splitRootProviders, existingRootProviders);
  if (mode === "merge") {
    for (const [id, declared] of Object.entries(splitRootProviders)) {
      const provider = rootProviders[id];
      if (provider && modelTransportRoutesPhysicallyMatch(declared, provider)) {
        rootProviders[id] = withCustomContextWindows(id, provider);
      }
    }
  }
  for (const providerId of skippedRootProviderIds) {
    delete rootProviders[providerId];
  }
  const plannedCatalogs = {
    models: {
      providers: preserveSavedOutputLimits(
        finalizeProviders(rootProviders),
        existingRootProviders,
        "configured",
        context.pluginMetadataSnapshot?.owners,
      ),
    },
    pluginCatalogs: plannedPluginCatalogs,
  };
  const nextContents = `${JSON.stringify(plannedCatalogs.models, null, 2)}\n`;
  if (params.existingRaw === nextContents && Object.keys(pluginCatalogWrites).length === 0) {
    return {
      action: "noop",
      pluginCatalogWrites,
      plannedCatalogs,
      ...(skippedProviders.size > 0 ? { skippedProviders: [...skippedProviders] } : {}),
    };
  }
  return {
    action: "write",
    contents: nextContents,
    pluginCatalogWrites,
    plannedCatalogs,
    skippedProviders: [...skippedProviders],
  };
}
