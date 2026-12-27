import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { sortUniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { splitTrailingAuthProfile } from "../agents/model-ref-profile.js";
import { compileSafeRegex } from "../security/safe-regex.js";
import { resolveEffectivePluginActivationState } from "./config-state.js";
import { getCurrentPluginMetadataSnapshot } from "./current-plugin-metadata-snapshot.js";
import { isPluginEnabledByDefaultForPlatform } from "./default-enablement.js";
import type { PluginLoadOptions } from "./loader-types.js";
import {
  isActivatedManifestOwner,
  passesManifestOwnerBasePolicy,
} from "./manifest-owner-policy.js";
import { loadPluginManifestRegistryForInstalledIndex } from "./manifest-registry-installed.js";
import type { PluginManifestRecord, PluginManifestRegistry } from "./manifest-registry.js";
import type { PluginMetadataSnapshot } from "./plugin-metadata-snapshot.types.js";
import {
  loadPluginRegistrySnapshot,
  loadPluginRegistrySnapshotWithMetadata,
  normalizePluginsConfigWithRegistry,
  type PluginRegistryRecord,
  type PluginRegistrySnapshot,
} from "./plugin-registry.js";
import { createPluginIdScopeSet } from "./plugin-scope.js";
import { getProviderOwnerIndex } from "./provider-owner-index.js";

type ProviderManifestLoadParams = {
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
  registry?: PluginRegistrySnapshot;
  manifestRegistry?: PluginManifestRegistry;
  metadataSnapshot?: Pick<PluginMetadataSnapshot, "manifestRegistry"> &
    Partial<Pick<PluginMetadataSnapshot, "owners" | "byPluginId">>;
};
type NormalizedPluginsConfig = ReturnType<typeof normalizePluginsConfigWithRegistry>;
type ProviderRegistryLoadParams = ProviderManifestLoadParams & {
  onlyPluginIds?: readonly string[];
};
type ProviderRefOwnership =
  | { status: "unowned" }
  | { status: "owned"; pluginIds: readonly string[] }
  | { status: "ambiguous"; pluginIds: readonly string[] };
type ProviderOwnershipLookupParams = {
  provider: string;
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
  manifestRegistry?: PluginManifestRegistry;
  metadataSnapshot?: Pick<PluginMetadataSnapshot, "manifestRegistry">;
};

function loadProviderRegistrySnapshot(params: ProviderManifestLoadParams): PluginRegistrySnapshot {
  if (params.registry) {
    return params.registry;
  }
  return loadPluginRegistrySnapshot({
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
  });
}

function loadScopedProviderRegistry(params: ProviderRegistryLoadParams): {
  registry: PluginRegistrySnapshot;
  onlyPluginIdSet: ReturnType<typeof createPluginIdScopeSet>;
} {
  return {
    registry: loadProviderRegistrySnapshot(params),
    onlyPluginIdSet: createPluginIdScopeSet(params.onlyPluginIds),
  };
}

function listRegistryPluginIds(
  registry: PluginRegistrySnapshot,
  predicate: (plugin: PluginRegistryRecord) => boolean,
): string[] {
  return registry.plugins
    .filter(predicate)
    .map((plugin) => plugin.pluginId)
    .toSorted((left, right) => left.localeCompare(right));
}

function resolveProviderSurfacePluginIdSet(
  params: ProviderManifestLoadParams & {
    registry: PluginRegistrySnapshot;
  },
): ReadonlySet<string> {
  return new Set(
    resolveManifestRegistry(params).plugins.flatMap((plugin) =>
      plugin.providers.length > 0 ? [plugin.id] : [],
    ),
  );
}

export function manifestPluginResolvesRuntimeModelCatalogAugment(
  plugin: PluginManifestRecord,
): boolean {
  return (
    plugin.modelCatalog?.runtimeAugment === true ||
    (plugin.origin !== "bundled" && plugin.providers.length > 0)
  );
}

function resolveProviderOwnerPluginIds(
  params: ProviderRegistryLoadParams & {
    pluginIds?: readonly string[];
    isEligible: (
      plugin: PluginRegistryRecord,
      normalizedConfig: NormalizedPluginsConfig,
    ) => boolean;
  },
): string[] {
  if (params.pluginIds?.length === 0) {
    return [];
  }
  const registry = loadProviderRegistrySnapshot(params);
  const pluginIdSet = params.pluginIds
    ? new Set(params.pluginIds)
    : resolveProviderSurfacePluginIdSet({ ...params, registry });
  const scope = params.pluginIds ? null : createPluginIdScopeSet(params.onlyPluginIds);
  const normalizedConfig = normalizePluginsConfigWithRegistry(params.config?.plugins, registry, {
    manifestRegistry: params.manifestRegistry,
  });
  return listRegistryPluginIds(
    registry,
    (plugin) =>
      pluginIdSet.has(plugin.pluginId) &&
      (!scope || scope.has(plugin.pluginId)) &&
      params.isEligible(plugin, normalizedConfig),
  );
}

function resolveEffectiveRegistryPluginActivation(params: {
  plugin: PluginRegistryRecord;
  normalizedConfig: NormalizedPluginsConfig;
  rootConfig?: PluginLoadOptions["config"];
}) {
  return resolveEffectivePluginActivationState({
    id: params.plugin.pluginId,
    origin: params.plugin.origin,
    channelIds: params.plugin.contributions?.channels,
    config: params.normalizedConfig,
    rootConfig: params.rootConfig,
    enabledByDefault: isPluginEnabledByDefaultForPlatform(params.plugin),
  });
}

function toManifestOwnerRecord(plugin: PluginRegistryRecord) {
  return {
    id: plugin.pluginId,
    origin: plugin.origin,
    enabledByDefault: isPluginEnabledByDefaultForPlatform(plugin),
  };
}

export function resolveBundledProviderCompatPluginIds(
  params: Omit<ProviderRegistryLoadParams, "registry" | "metadataSnapshot">,
): string[] {
  if (params.manifestRegistry) {
    const onlyPluginIdSet = createPluginIdScopeSet(params.onlyPluginIds);
    return params.manifestRegistry.plugins
      .filter(
        (plugin) =>
          plugin.origin === "bundled" &&
          plugin.providers.length > 0 &&
          (!onlyPluginIdSet || onlyPluginIdSet.has(plugin.id)),
      )
      .map((plugin) => plugin.id)
      .toSorted((left, right) => left.localeCompare(right));
  }
  const { registry, onlyPluginIdSet } = loadScopedProviderRegistry(params);
  const providerSurfacePluginIds = resolveProviderSurfacePluginIdSet({ ...params, registry });
  return listRegistryPluginIds(
    registry,
    (plugin) =>
      plugin.origin === "bundled" &&
      providerSurfacePluginIds.has(plugin.pluginId) &&
      (!onlyPluginIdSet || onlyPluginIdSet.has(plugin.pluginId)),
  );
}

export function resolveEnabledProviderPluginIds(params: ProviderRegistryLoadParams): string[] {
  return resolveProviderOwnerPluginIds({
    ...params,
    isEligible: (plugin, normalizedConfig) =>
      resolveEffectiveRegistryPluginActivation({
        plugin,
        normalizedConfig,
        rootConfig: params.config,
      }).activated,
  });
}

export function resolveExternalAuthProfileProviderPluginIds(
  params: Omit<ProviderManifestLoadParams, "registry" | "metadataSnapshot">,
): string[] {
  return resolveManifestRegistry({
    ...params,
    registry: loadProviderRegistrySnapshot(params),
  })
    .plugins.filter((plugin) => (plugin.contracts?.externalAuthProviders?.length ?? 0) > 0)
    .map((plugin) => plugin.id)
    .toSorted((left, right) => left.localeCompare(right));
}

export function resolveDiscoveredProviderPluginIds(
  params: Omit<ProviderRegistryLoadParams, "metadataSnapshot"> & {
    includeUntrustedWorkspacePlugins?: boolean;
  },
): string[] {
  return resolveProviderOwnerPluginIds({
    ...params,
    isEligible: (plugin, normalizedConfig) =>
      isProviderPluginEligibleForSetupDiscovery({
        plugin,
        shouldFilterUntrustedWorkspacePlugins: params.includeUntrustedWorkspacePlugins !== true,
        normalizedConfig,
        rootConfig: params.config,
      }),
  });
}

function isProviderPluginEligibleForSetupDiscovery(params: {
  plugin: PluginRegistryRecord;
  shouldFilterUntrustedWorkspacePlugins: boolean;
  normalizedConfig: NormalizedPluginsConfig;
  rootConfig?: PluginLoadOptions["config"];
}): boolean {
  if (params.plugin.origin === "workspace" && !params.shouldFilterUntrustedWorkspacePlugins) {
    return true;
  }
  if (
    !passesManifestOwnerBasePolicy({
      plugin: toManifestOwnerRecord(params.plugin),
      normalizedConfig: params.normalizedConfig,
    })
  ) {
    return false;
  }
  if (params.plugin.origin === "bundled") {
    return true;
  }
  return isActivatedManifestOwner({
    plugin: toManifestOwnerRecord(params.plugin),
    normalizedConfig: params.normalizedConfig,
    rootConfig: params.rootConfig,
  });
}

export function resolveDiscoverableProviderOwnerPluginIds(
  params: Omit<ProviderManifestLoadParams, "metadataSnapshot"> & {
    pluginIds: readonly string[];
    includeUntrustedWorkspacePlugins?: boolean;
  },
): string[] {
  const shouldFilterUntrustedWorkspacePlugins = params.includeUntrustedWorkspacePlugins !== true;
  return resolveProviderOwnerPluginIds({
    ...params,
    isEligible: (plugin, normalizedConfig) =>
      isProviderPluginEligibleForSetupDiscovery({
        plugin,
        shouldFilterUntrustedWorkspacePlugins,
        normalizedConfig,
        rootConfig: params.config,
      }),
  });
}

function isProviderPluginEligibleForRuntimeOwnerActivation(params: {
  plugin: PluginRegistryRecord;
  normalizedConfig: NormalizedPluginsConfig;
  rootConfig?: PluginLoadOptions["config"];
}): boolean {
  return (
    passesManifestOwnerBasePolicy({
      plugin: toManifestOwnerRecord(params.plugin),
      normalizedConfig: params.normalizedConfig,
    }) &&
    (params.plugin.origin !== "workspace" ||
      isActivatedManifestOwner({
        plugin: toManifestOwnerRecord(params.plugin),
        normalizedConfig: params.normalizedConfig,
        rootConfig: params.rootConfig,
      }))
  );
}

export function resolveActivatableProviderOwnerPluginIds(
  params: Omit<ProviderManifestLoadParams, "metadataSnapshot"> & {
    pluginIds: readonly string[];
  },
): string[] {
  return resolveProviderOwnerPluginIds({
    ...params,
    isEligible: (plugin, normalizedConfig) =>
      isProviderPluginEligibleForRuntimeOwnerActivation({
        plugin,
        normalizedConfig,
        rootConfig: params.config,
      }),
  });
}
function resolveManifestRegistry(params: {
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
  metadataSnapshot?: Pick<PluginMetadataSnapshot, "manifestRegistry">;
  manifestRegistry?: PluginManifestRegistry;
  registry?: PluginRegistrySnapshot;
}): PluginManifestRegistry {
  if (params.manifestRegistry) {
    return params.manifestRegistry;
  }
  if (params.metadataSnapshot) {
    return params.metadataSnapshot.manifestRegistry;
  }
  if (!params.registry) {
    const currentSnapshot = getCurrentPluginMetadataSnapshot({
      config: params.config,
      env: params.env,
      ...(params.workspaceDir !== undefined ? { workspaceDir: params.workspaceDir } : {}),
      allowWorkspaceScopedSnapshot: true,
    });
    if (currentSnapshot) {
      return currentSnapshot.manifestRegistry;
    }
  }
  const registry = params.registry ?? loadProviderRegistrySnapshot(params);
  return loadPluginManifestRegistryForInstalledIndex({
    index: registry,
    config: params.config,
    workspaceDir: params.workspaceDir,
    env: params.env,
    includeDisabled: true,
  });
}

function splitExplicitModelRef(rawModel: string): { provider?: string; modelId: string } | null {
  const trimmed = rawModel.trim();
  if (!trimmed) {
    return null;
  }
  const slash = trimmed.indexOf("/");
  if (slash === -1) {
    const modelId = splitTrailingAuthProfile(trimmed).model;
    return modelId ? { modelId } : null;
  }
  const provider = normalizeProviderId(trimmed.slice(0, slash));
  const modelId = splitTrailingAuthProfile(trimmed.slice(slash + 1)).model;
  if (!provider || !modelId) {
    return null;
  }
  return { provider, modelId };
}

function matchesModelPattern(plugin: PluginManifestRecord, modelId: string): boolean {
  return (plugin.modelSupport?.modelPatterns ?? []).some((pattern) =>
    compileSafeRegex(pattern, "u")?.test(modelId),
  );
}

function classifyProviderRefOwnership(
  pluginIds: readonly string[] | undefined,
): ProviderRefOwnership {
  return pluginIds?.length
    ? { status: pluginIds.length === 1 ? "owned" : "ambiguous", pluginIds }
    : { status: "unowned" };
}

function resolvePreferredManifestPluginIds(
  registry: PluginManifestRegistry,
  matchedPluginIds: readonly string[],
): string[] | undefined {
  if (matchedPluginIds.length === 0) {
    return undefined;
  }
  const uniquePluginIds = sortUniqueStrings(matchedPluginIds);
  if (uniquePluginIds.length <= 1) {
    return uniquePluginIds;
  }
  const nonBundledPluginIds = uniquePluginIds.filter((pluginId) => {
    const plugin = registry.plugins.find((entry) => entry.id === pluginId);
    return plugin?.origin !== "bundled";
  });
  return nonBundledPluginIds.length === 1 ? nonBundledPluginIds : undefined;
}

function resolveProviderOwnershipIndex(
  params: ProviderOwnershipLookupParams,
): ReturnType<typeof getProviderOwnerIndex> {
  const metadataSnapshot =
    params.metadataSnapshot ??
    (params.manifestRegistry
      ? undefined
      : getCurrentPluginMetadataSnapshot({
          config: params.config,
          env: params.env,
          ...(params.workspaceDir !== undefined ? { workspaceDir: params.workspaceDir } : {}),
          allowWorkspaceScopedSnapshot: true,
        }));
  const manifestRegistry = params.manifestRegistry ?? metadataSnapshot?.manifestRegistry;
  if (manifestRegistry) {
    return getProviderOwnerIndex(manifestRegistry);
  }
  const registryParams = {
    config: params.config ?? {},
    workspaceDir: params.workspaceDir,
    env: params.env ?? process.env,
  };
  const loaded = loadPluginRegistrySnapshotWithMetadata(registryParams);
  return getProviderOwnerIndex(
    loadPluginManifestRegistryForInstalledIndex({
      ...registryParams,
      index: loaded.snapshot,
      manifestRegistry: loaded.manifestRegistry,
      includeDisabled: true,
    }),
  );
}

export function resolveOwningPluginIdsForProvider(
  params: ProviderOwnershipLookupParams,
): readonly string[] | undefined {
  if (!params.provider.trim()) {
    return undefined;
  }
  const owners = resolveProviderOwnershipIndex(params).providers;
  return owners.get(params.provider) ?? owners.get(normalizeProviderId(params.provider));
}

export function resolveOwningPluginIdsForProviderRef(
  params: ProviderOwnershipLookupParams,
): readonly string[] | undefined {
  if (!params.provider.trim()) {
    return undefined;
  }
  const owners = resolveProviderOwnershipIndex(params).refs;
  return owners.get(params.provider) ?? owners.get(normalizeProviderId(params.provider));
}

export function resolveProviderRefOwnership(
  params: ProviderOwnershipLookupParams,
): ProviderRefOwnership {
  return classifyProviderRefOwnership(resolveOwningPluginIdsForProviderRef(params));
}

export function resolveOwningPluginIdsForModelRef(
  params: Omit<ProviderManifestLoadParams, "metadataSnapshot"> & {
    model: string;
  },
): readonly string[] | undefined {
  const parsed = splitExplicitModelRef(params.model);
  if (!parsed) {
    return undefined;
  }

  if (parsed.provider) {
    return resolveOwningPluginIdsForProviderRef({
      provider: parsed.provider,
      config: params.config,
      workspaceDir: params.workspaceDir,
      env: params.env,
      manifestRegistry: params.manifestRegistry,
    });
  }

  const manifestRegistry = resolveManifestRegistry(params);
  const matchedByPattern = manifestRegistry.plugins.filter((plugin) =>
    matchesModelPattern(plugin, parsed.modelId),
  );
  const preferredPatternPluginIds = resolvePreferredManifestPluginIds(
    manifestRegistry,
    matchedByPattern.map((plugin) => plugin.id),
  );
  if (preferredPatternPluginIds) {
    return preferredPatternPluginIds;
  }

  const patternMatches = new Set(matchedByPattern);
  return resolvePreferredManifestPluginIds(
    manifestRegistry,
    manifestRegistry.plugins
      .filter(
        (plugin) =>
          !patternMatches.has(plugin) &&
          plugin.modelSupport?.modelPrefixes?.some((prefix) => parsed.modelId.startsWith(prefix)),
      )
      .map((plugin) => plugin.id),
  );
}

export function resolveOwningPluginIdsForModelRefs(
  params: Omit<ProviderManifestLoadParams, "registry" | "metadataSnapshot"> & {
    models: readonly string[];
  },
): string[] {
  const manifestRegistry =
    params.manifestRegistry ??
    resolveManifestRegistry({
      ...params,
      registry: loadProviderRegistrySnapshot(params),
    });
  return sortUniqueStrings(
    params.models.flatMap(
      (model) =>
        resolveOwningPluginIdsForModelRef({
          model,
          config: params.config,
          workspaceDir: params.workspaceDir,
          env: params.env,
          manifestRegistry,
        }) ?? [],
    ),
  );
}

function resolveHookProviderPluginIds(
  params: ProviderManifestLoadParams & {
    registry: PluginRegistrySnapshot;
    manifestRegistry: PluginManifestRegistry;
  },
  hasHook: (pluginId: string) => boolean,
  normalizedConfig: NormalizedPluginsConfig,
): string[] {
  const enabledPluginIds = listRegistryPluginIds(
    params.registry,
    (plugin) =>
      hasHook(plugin.pluginId) &&
      resolveEffectiveRegistryPluginActivation({
        plugin,
        normalizedConfig,
        rootConfig: params.config,
      }).activated,
  );
  const bundledCompatPluginIds = resolveBundledProviderCompatPluginIds(params).filter(hasHook);
  return sortUniqueStrings([...enabledPluginIds, ...bundledCompatPluginIds]);
}

export function resolveCatalogHookProviderPluginIds(
  params: Pick<ProviderManifestLoadParams, "config" | "workspaceDir" | "env" | "metadataSnapshot">,
): string[] {
  const registry = loadProviderRegistrySnapshot(params);
  const manifestRegistry = resolveManifestRegistry({
    ...params,
    registry,
  });
  const providerSurfacePluginIds = new Set(
    manifestRegistry.plugins.flatMap((plugin) => (plugin.providers.length > 0 ? [plugin.id] : [])),
  );
  const runtimeAugmentPluginIds = new Set(
    manifestRegistry.plugins.flatMap((plugin) =>
      manifestPluginResolvesRuntimeModelCatalogAugment(plugin) ? [plugin.id] : [],
    ),
  );
  return resolveHookProviderPluginIds(
    { ...params, registry, manifestRegistry },
    (pluginId) => providerSurfacePluginIds.has(pluginId) && runtimeAugmentPluginIds.has(pluginId),
    normalizePluginsConfigWithRegistry(params.config?.plugins, registry),
  );
}

type UsageHookProviderPluginContract = {
  pluginId: string;
  providerIds: string[];
  profileTypes?: Record<string, string[]>;
};

function usageProfileTypes(
  manifest: PluginManifestRecord | undefined,
  config: ProviderManifestLoadParams["config"],
) {
  const types = manifest?.providerUsageProfileTypes;
  const policies = manifest?.providerRequest?.providers;
  if (!types || !policies) {
    return types;
  }
  // A shared transport credential cannot identify any one saved account.
  return Object.fromEntries(
    Object.entries(types).filter(([id]) => {
      if (!policies[id]?.appliesToUsage) {
        return true;
      }
      const request = config?.models?.providers?.[id]?.request;
      return (
        (!request?.auth || request.auth.mode === "provider-default") &&
        !Object.keys(request?.headers ?? {}).some((name) => name.toLowerCase() === "authorization")
      );
    }),
  );
}

export function resolveUsageHookProviderPluginContracts(
  params: Pick<ProviderManifestLoadParams, "config" | "workspaceDir" | "env">,
): UsageHookProviderPluginContract[] {
  const { snapshot: registry, manifestRegistry: preparedManifestRegistry } =
    loadPluginRegistrySnapshotWithMetadata(params);
  const manifestRegistry = resolveManifestRegistry({
    ...params,
    registry,
    manifestRegistry: preparedManifestRegistry,
  });
  const usagePluginIds = new Set(
    manifestRegistry.plugins.flatMap((plugin) =>
      plugin.contracts?.usageProviders?.length ? [plugin.id] : [],
    ),
  );
  const pluginIds = resolveHookProviderPluginIds(
    { ...params, registry, manifestRegistry },
    (pluginId) => usagePluginIds.has(pluginId),
    normalizePluginsConfigWithRegistry(params.config?.plugins, registry, { manifestRegistry }),
  );
  const manifestsById = new Map(manifestRegistry.plugins.map((plugin) => [plugin.id, plugin]));
  return pluginIds.flatMap((pluginId) => {
    const manifest = manifestsById.get(pluginId);
    const providerIds = sortUniqueStrings(
      (manifest?.contracts?.usageProviders ?? []).map(normalizeProviderId).filter(Boolean),
    );
    return providerIds.length > 0
      ? [{ pluginId, providerIds, profileTypes: usageProfileTypes(manifest, params.config) }]
      : [];
  });
}
