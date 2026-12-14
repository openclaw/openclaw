import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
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
import { modelTransportRoutesPhysicallyMatch } from "./model-compat-catalog.js";
import {
  buildSourceModelFields,
  findUnwritableProviderReason,
  mergeProviderModels,
  mergeProviders,
  mergeWithExistingProviderSecrets,
  normalizeProviderMapKeys,
  type ExistingProviderConfig,
} from "./models-config.merge.js";
import {
  materializeConfiguredProviderCatalogModels,
  normalizeProviderCatalogModelsForConfig,
} from "./models-config.providers.catalog.js";
import { servingContextDiscoveryModels } from "./models-config.providers.discovery-scope.js";
import { resolveImplicitProviders } from "./models-config.providers.implicit.js";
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

type ModelsJsonPlan =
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
    };

async function resolveProvidersForModelsJson(params: {
  context: PreparedModelsConfigContext;
  authStore?: AuthProfileStore;
  discoveredProviderPluginIds: Map<string, string>;
  configuredOnlyModelIds: Map<string, Set<string>>;
}): Promise<Record<string, ProviderConfig>> {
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
  if (cfg.models?.mode === "replace") {
    return mergeProviders({ implicit: {}, explicit: explicitProviders });
  }
  for (const [id, provider] of Object.entries(normalizeProviderMapKeys(explicitProviders))) {
    if (provider.models?.length) {
      params.configuredOnlyModelIds.set(id, new Set(provider.models.map((model) => model.id)));
    }
  }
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
    onProviderCatalogOutcome: context.onProviderCatalogOutcome,
    discoveredProviderPluginIds: params.discoveredProviderPluginIds,
    configuredOnlyModelIds: params.configuredOnlyModelIds,
  });
  return mergeProviders({
    implicit: implicitProviders,
    explicit: explicitProviders,
    sourceModelFields,
  });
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
  const targets = new Set(servingContextDiscoveryModels(provider));
  return {
    ...provider,
    models: provider.models.map((model) => {
      const contextWindow = targets.has(model) && windows.get(model.id);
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
  previousOnly: Set<string>,
  configuredOnly: Set<string> | undefined,
) {
  const configured = new Map(current.models?.map((model) => [model.id, model]));
  const retained = saved.models.filter((row) => {
    if (!isRecord(row) || typeof row.id !== "string" || previousOnly.has(row.id)) {
      return false;
    }
    const model = configured.get(row.id);
    if (
      !modelTransportRoutesPhysicallyMatch(
        { api: row.api ?? saved.api, baseUrl: row.baseUrl ?? saved.baseUrl },
        { api: model?.api ?? current.api, baseUrl: model?.baseUrl ?? current.baseUrl },
      )
    ) {
      return false;
    }
    configuredOnly?.delete(row.id);
    return true;
  });
  const { models } = mergeProviderModels({ ...saved, models: retained }, current, {
    providerId: id,
    modelIdMatching: "exact",
  });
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
  const discoveredProviderPluginIds = new Map<string, string>();
  const configuredOnlyModelIds = new Map<string, Set<string>>();
  const providers = await resolveProvidersForModelsJson({
    context,
    ...(params.authStore ? { authStore: params.authStore } : {}),
    discoveredProviderPluginIds,
    configuredOnlyModelIds,
  });

  if (Object.keys(providers).length === 0) {
    if (cfg.models?.mode === "replace") {
      return {
        action: "write",
        contents: `${JSON.stringify({ providers: {} }, null, 2)}\n`,
        pluginCatalogWrites: {},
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
  const updates = selected ? { ...normalizedProviders } : normalizedProviders;
  const generatedCatalogProviders: Record<string, ExistingProviderConfig> = {};
  for (const { pluginId, contents } of params.pluginCatalogs ?? []) {
    const catalog = safeParseJsonRecord(contents);
    if (!catalog || !isRecord(catalog.providers)) {
      continue;
    }
    const accepted = filterGeneratedPluginModelCatalogProviders({
      catalogPluginId: pluginId,
      config: context.cfg,
      parsedCatalog: catalog,
      pluginMetadataSnapshot: context.pluginMetadataSnapshot,
      providers: readExistingProviders(catalog),
    });
    for (const [id, saved] of Object.entries(normalizeProviderMapKeys(accepted))) {
      generatedCatalogProviders[id] = saved;
      if (!Array.isArray(saved?.models)) {
        continue;
      }
      const current = updates[id];
      const prior = isRecord(catalog.configuredOnlyModelIds) && catalog.configuredOnlyModelIds[id];
      const previousOnly = new Set<string>(Array.isArray(prior) ? prior : []);
      if (!current && previousOnly.size) {
        const models = saved.models.filter((row) => !previousOnly.has(row?.id));
        generatedCatalogProviders[id] = { ...saved, models };
      } else if (
        current &&
        selected &&
        !selected.includes(id) &&
        !discoveredProviderPluginIds.has(id)
      ) {
        const models = reconcilePluginModels(
          id,
          saved,
          current,
          previousOnly,
          configuredOnlyModelIds.get(id),
        );
        updates[id] = { ...current, models };
      }
    }
  }
  const mergedProviders =
    mode === "merge"
      ? mergeWithExistingProviderSecrets({
          nextProviders: updates,
          existingProviders: generatedCatalogProviders,
          secretRefManagedProviders,
        })
      : updates;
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
  const providersByOwner = finalizeProviders(mergedProviders);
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
        : (discoveredProviderPluginIds.get(normalizedId) ??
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
  const pluginCatalogWrites = Object.fromEntries(
    Object.entries(pluginProviders).map(([pluginId, catalogProviders]) => {
      const origins: Record<string, string[]> = {};
      for (const id of Object.keys(catalogProviders)) {
        const ids = configuredOnlyModelIds.get(id);
        if (ids?.size) {
          origins[id] = [...ids];
        }
      }
      const catalog = {
        generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
        providers: catalogProviders,
        ...(Object.keys(origins).length ? { configuredOnlyModelIds: origins } : {}),
      };
      return [
        encodePluginModelCatalogRelativePath(pluginId),
        `${JSON.stringify(catalog, null, 2)}\n`,
      ];
    }),
  );
  const rootProviders =
    mode === "merge"
      ? mergeWithExistingProviderSecrets({
          nextProviders: splitRootProviders,
          existingProviders: readExistingProviders(params.existingParsed),
          secretRefManagedProviders,
        })
      : splitRootProviders;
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
  const nextContents = `${JSON.stringify(
    {
      providers: finalizeProviders(rootProviders),
    },
    null,
    2,
  )}\n`;

  if (params.existingRaw === nextContents && Object.keys(pluginCatalogWrites).length === 0) {
    return {
      action: "noop",
      pluginCatalogWrites,
      ...(skippedProviders.size > 0 ? { skippedProviders: [...skippedProviders] } : {}),
    };
  }

  return {
    action: "write",
    contents: nextContents,
    pluginCatalogWrites,
    skippedProviders: [...skippedProviders],
  };
}
