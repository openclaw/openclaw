import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { sortUniqueStrings } from "../../packages/normalization-core/src/string-normalization.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { planEffectiveModelCatalogRows } from "../model-catalog/index.js";
import { shouldRejectHardlinkedPluginFiles } from "./hardlink-policy.js";
import { loadManifestMetadataSnapshot } from "./manifest-contract-eligibility.js";
import type { PluginManifestRecord } from "./manifest-registry.js";
import { isJavaScriptModulePath } from "./native-module-require.js";
import { getPluginCache, getPluginMetadataSnapshotCache, withPluginCache } from "./plugin-cache.js";
import { withProfile } from "./plugin-load-profile.js";
import { preparePluginModule } from "./plugin-module-loader-cache.js";
import { resolvePluginRuntimeArtifact } from "./plugin-runtime-artifact-resolution.js";
import {
  prefersBuiltPluginArtifacts,
  resolvePluginRuntimeArtifactPreference,
} from "./plugin-runtime-artifact-selection.js";
import {
  getPluginSetupModuleLoader,
  PluginSetupPreparationRequiredError,
} from "./plugin-setup-module.js";
import { pluginProviderAuthUnavailable } from "./provider-auth-scope.js";
import { buildEffectiveManifestProviderConfig } from "./provider-catalog.js";
import type {
  ProviderDiscoveryPlan,
  ResolveRuntimePluginDiscoveryProvidersParams,
} from "./provider-discovery.js";
import { bindProviderManifestModelDefaults } from "./provider-manifest-defaults.js";
import { getProviderOwnerIndex } from "./provider-owner-index.js";
import { resolveDiscoveredProviderPluginIds } from "./providers.js";
import { resolvePluginProvidersCore } from "./providers.runtime.js";
import { loadValidatedPublicSurfaceModule } from "./public-surface-loader.js";
import { resolvePluginRuntimeRecord } from "./runtime-context.js";
import { getPluginRegistryForContext } from "./runtime/gateway-request-scope.js";
import { getPluginRuntimeGenerationRegistry } from "./runtime/generation-state.js";
import { getPluginRuntimeLoadContext } from "./runtime/load-context.js";
import type { ProviderPlugin } from "./types.js";

type ProviderDiscoveryModule =
  | ProviderPlugin
  | ProviderPlugin[]
  | {
      default?: ProviderPlugin | ProviderPlugin[];
      providers?: ProviderPlugin[];
      provider?: ProviderPlugin;
    };

type ProviderDiscoveryEntryResult = {
  providers: ProviderPlugin[];
  complete: boolean;
  pluginRecords: PluginManifestRecord[];
  entryPluginIds: Set<string>;
  runtimeManifestCatalogProviders: Map<string, Set<string>>;
};

function normalizeDiscoveryModule(value: ProviderDiscoveryModule): ProviderPlugin[] {
  const resolved =
    value && typeof value === "object" && "default" in value && value.default !== undefined
      ? value.default
      : value;
  if (Array.isArray(resolved)) {
    return resolved;
  }
  if (resolved && typeof resolved === "object" && "id" in resolved) {
    return [resolved];
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const record = value as { providers?: ProviderPlugin[]; provider?: ProviderPlugin };
    if (Array.isArray(record.providers)) {
      return record.providers;
    }
    if (record.provider) {
      return [record.provider];
    }
  }
  return [];
}

function loadProviderDiscoveryProviders(manifest: PluginManifestRecord): ProviderPlugin[] {
  const registry = getPluginRuntimeGenerationRegistry();
  const loadContext = getPluginRuntimeLoadContext(registry);
  const { source, rootDir } = registry
    ? resolvePluginRuntimeArtifact({
        pluginId: manifest.id,
        entryKind: "provider-discovery",
        source: manifest.providerDiscoverySource!,
        rootDir: manifest.rootDir,
        origin: manifest.origin,
        packageManifest: manifest.packageManifest,
        preferBuiltPluginArtifacts: prefersBuiltPluginArtifacts(
          resolvePluginRuntimeArtifactPreference(loadContext?.preferBuiltPluginArtifacts),
          manifest.origin,
        ),
        sourcePreferred: manifest.sourcePreferred,
        registry,
      })
    : { source: manifest.providerDiscoverySource!, rootDir: manifest.rootDir };
  const load = (modulePath: string, loadModule: () => ProviderDiscoveryModule) =>
    normalizeDiscoveryModule(
      withProfile(
        { pluginId: manifest.id, source: modulePath },
        "provider-discovery-entry",
        loadModule,
      ),
    ).map((provider) =>
      bindProviderManifestModelDefaults(
        Object.assign({}, provider, { pluginId: manifest.id, pluginRoot: rootDir }),
        manifest.manifestModelDefaults,
      ),
    );
  if (
    !(manifest.origin === "bundled" && isJavaScriptModulePath(source)) &&
    registry &&
    getPluginRegistryForContext() === registry &&
    resolvePluginRuntimeRecord({ pluginRoot: rootDir, pluginId: manifest.id })?.status === "loaded"
  ) {
    return load(source, () =>
      loadValidatedPublicSurfaceModule({
        modulePath: source,
        boundaryRoot: rootDir,
        surfaceLabel: `plugin provider discovery ${manifest.id}`,
        origin: manifest.origin,
        pluginId: manifest.id,
      }),
    );
  }
  const modulePath = registry
    ? preparePluginModule({
        modulePath: source,
        boundaryRoot: rootDir,
        boundaryLabel: "plugin root",
        surfaceLabel: `plugin provider discovery ${manifest.id}`,
        rejectHardlinks: shouldRejectHardlinkedPluginFiles({
          origin: manifest.origin,
          rootDir: manifest.rootDir,
          env: loadContext?.env,
        }),
      }).modulePath
    : source;
  const moduleLoader = getPluginSetupModuleLoader(manifest, modulePath, rootDir);
  return moduleLoader.initialize(() =>
    load(modulePath, () => moduleLoader(modulePath) as ProviderDiscoveryModule),
  );
}

function hasLiveProviderDiscoveryHook(provider: ProviderPlugin): boolean {
  return typeof provider.catalog?.run === "function";
}

function hasProviderCatalogHook(provider: ProviderPlugin): boolean {
  return (
    hasLiveProviderDiscoveryHook(provider) || typeof provider.staticCatalog?.run === "function"
  );
}

function hasProviderAuthEnvCredential(
  plugin: PluginManifestRecord,
  env: NodeJS.ProcessEnv,
): boolean {
  const envVars = (plugin.setup?.providers ?? []).flatMap((provider) => provider.envVars ?? []);
  return envVars.some((name) => {
    const value = env[name]?.trim();
    return value !== undefined && value !== "";
  });
}

function needsRuntimeCatalog(discovery: string | undefined): boolean {
  return discovery === "runtime" || discovery === "refreshable";
}

function prepareManifestCatalogDiscovery(
  pluginRecords: readonly PluginManifestRecord[],
  config: OpenClawConfig,
  includeProviders: boolean,
): Pick<ProviderDiscoveryEntryResult, "providers" | "runtimeManifestCatalogProviders"> {
  const providers: ProviderPlugin[] = [];
  const runtimeManifestCatalogProviders = new Map<string, Set<string>>();
  const requireRuntimeProvider = (pluginId: string, providerId: string) => {
    const providerIds = runtimeManifestCatalogProviders.get(pluginId) ?? new Set<string>();
    providerIds.add(normalizeProviderId(providerId));
    runtimeManifestCatalogProviders.set(pluginId, providerIds);
  };
  for (const plugin of pluginRecords) {
    const catalog = plugin.modelCatalog;
    if (!catalog) {
      continue;
    }
    const ownedProviders = new Set(
      plugin.providers.map((provider) => normalizeProviderId(provider)),
    );
    for (const [provider, discovery] of Object.entries(catalog.discovery ?? {})) {
      if (needsRuntimeCatalog(discovery) && ownedProviders.has(normalizeProviderId(provider))) {
        requireRuntimeProvider(plugin.id, provider);
      }
    }
    const required = runtimeManifestCatalogProviders.get(plugin.id);
    if (
      !catalog.providers ||
      (required &&
        Object.keys(catalog.providers).every((key) => {
          const id = normalizeProviderId(key);
          return required.has(id) && needsRuntimeCatalog(catalog.discovery?.[id]);
        }))
    ) {
      continue;
    }
    const plan = planEffectiveModelCatalogRows({ registry: { plugins: [plugin] }, config });
    const authScopes = getProviderOwnerIndex({ plugins: [plugin], diagnostics: [] }).authScopes;
    for (const entry of plan.entries) {
      if (needsRuntimeCatalog(entry.discovery)) {
        requireRuntimeProvider(plugin.id, entry.provider);
        continue;
      }
      if (!includeProviders || entry.rows.length === 0) {
        continue;
      }
      const providerConfig = buildEffectiveManifestProviderConfig(entry.rows);
      if (!providerConfig) {
        continue;
      }
      const authScope = authScopes.get(entry.provider);
      if (authScope === "conflict") {
        throw pluginProviderAuthUnavailable(entry.provider, "conflicting static credential owners");
      }
      providers.push({
        id: entry.provider,
        authScope: authScope ?? "agent",
        pluginId: plugin.id,
        label: entry.provider,
        auth: [],
        staticCatalog: {
          order: "simple",
          run: async () => ({ providers: { [entry.provider]: providerConfig } }),
        },
      });
    }
  }
  return { providers, runtimeManifestCatalogProviders };
}

export function resolveProviderDiscoveryMetadataSnapshot(
  params: Pick<
    ResolveRuntimePluginDiscoveryProvidersParams,
    "config" | "env" | "workspaceDir" | "pluginMetadataSnapshot"
  >,
) {
  return (
    params.pluginMetadataSnapshot ??
    loadManifestMetadataSnapshot({
      config: params.config ?? {},
      env: params.env ?? process.env,
      ...(params.workspaceDir ? { workspaceDir: params.workspaceDir } : {}),
    })
  );
}

function resolveProviderDiscoveryEntryPlugins(
  params: Omit<ResolveRuntimePluginDiscoveryProvidersParams, "includeSyntheticAuthProviders">,
): ProviderDiscoveryEntryResult {
  const metadataSnapshot = resolveProviderDiscoveryMetadataSnapshot(params);
  const registry = metadataSnapshot.index;
  const manifestRegistry = metadataSnapshot.manifestRegistry;
  const pluginIds = resolveDiscoveredProviderPluginIds({
    ...params,
    registry,
    manifestRegistry,
  });
  const pluginIdSet = new Set(pluginIds);
  const pluginRecords = manifestRegistry.plugins.filter((plugin) => pluginIdSet.has(plugin.id));
  const { providers: manifestProviders, runtimeManifestCatalogProviders } =
    prepareManifestCatalogDiscovery(
      params.discoveryEntriesOnly === true && params.includeManifestModelCatalogProviders === false
        ? []
        : pluginRecords,
      params.config ?? {},
      params.includeManifestModelCatalogProviders !== false,
    );
  const entryRecords = pluginRecords.filter((plugin) => plugin.providerDiscoverySource);
  const entryPluginIds = new Set(entryRecords.map((plugin) => plugin.id));
  const manifestEntryPluginIds = new Set<string>();
  for (const pluginId of manifestProviders.map((provider) => provider.pluginId)) {
    if (pluginId) {
      manifestEntryPluginIds.add(pluginId);
      if (!runtimeManifestCatalogProviders.has(pluginId)) {
        entryPluginIds.add(pluginId);
      }
    }
  }
  const complete = entryPluginIds.size === pluginIdSet.size;
  const result = {
    providers: manifestProviders,
    complete,
    pluginRecords,
    entryPluginIds,
    runtimeManifestCatalogProviders,
  };
  const entriesOnlyComplete =
    new Set([...entryPluginIds, ...manifestEntryPluginIds]).size === pluginIdSet.size;
  if (entryRecords.length === 0) {
    return result;
  }
  if (
    params.requireCompleteDiscoveryEntryCoverage &&
    !(params.discoveryEntriesOnly === true ? entriesOnlyComplete : complete)
  ) {
    return { ...result, providers: [], complete: false };
  }
  const providers: ProviderPlugin[] = [];
  const entryCache = getPluginMetadataSnapshotCache(metadataSnapshot);
  for (const manifest of entryRecords) {
    try {
      providers.push(
        ...withPluginCache(entryCache, () => loadProviderDiscoveryProviders(manifest)),
      );
    } catch (error) {
      if (
        params.prepareDiscoveryEntries === true &&
        error instanceof PluginSetupPreparationRequiredError
      ) {
        // Preparation lands in the reader's cache; a different entry cache would never satisfy the retry.
        if (entryCache !== getPluginCache()) {
          throw new Error(
            "Provider discovery preparation ran outside its metadata snapshot cache",
            {
              cause: error,
            },
          );
        }
        throw error;
      }
      return { ...result, complete: false, entryPluginIds: manifestEntryPluginIds };
    }
  }
  for (const provider of providers) {
    if (provider.pluginId && hasLiveProviderDiscoveryHook(provider)) {
      const required = runtimeManifestCatalogProviders.get(provider.pluginId);
      required?.delete(normalizeProviderId(provider.id));
      if (required?.size === 0) {
        runtimeManifestCatalogProviders.delete(provider.pluginId);
      }
    }
  }
  return { ...result, providers: [...manifestProviders, ...providers] };
}

function resolveRuntimeEntryProviders(entryResult: ProviderDiscoveryEntryResult): ProviderPlugin[] {
  return entryResult.providers.filter((provider) => {
    if (hasLiveProviderDiscoveryHook(provider)) {
      return true;
    }
    return Boolean(
      provider.pluginId &&
      entryResult.entryPluginIds.has(provider.pluginId) &&
      typeof provider.staticCatalog?.run === "function",
    );
  });
}

function retainSyntheticAuthProviders(
  providers: ProviderPlugin[],
  authProviders: ProviderPlugin[],
): ProviderPlugin[] {
  const retained = new Set(providers);
  const result = [...providers];
  for (const provider of authProviders) {
    if (!retained.has(provider)) {
      result.push({ ...provider, catalog: undefined, staticCatalog: undefined });
    }
  }
  return result;
}

export function planPluginDiscoveryRuntime(
  params: ResolveRuntimePluginDiscoveryProvidersParams,
): ProviderDiscoveryPlan {
  const env = params.env ?? process.env;
  const entryResult = resolveProviderDiscoveryEntryPlugins({ ...params, env });
  const entryProviders = entryResult.providers.filter(
    (provider) =>
      hasProviderCatalogHook(provider) ||
      (params.includeSyntheticAuthProviders === true &&
        (typeof provider.resolveSyntheticAuth === "function" ||
          typeof provider.prepareSyntheticAuth === "function")),
  );
  if (params.discoveryEntriesOnly === true) {
    return { kind: "entries", providers: entryProviders };
  }
  const runtimeEntryProviders = resolveRuntimeEntryProviders(entryResult);
  const authProviders = params.includeSyntheticAuthProviders
    ? entryProviders.filter(
        (provider) => provider.resolveSyntheticAuth || provider.prepareSyntheticAuth,
      )
    : [];
  if (
    entryResult.providers.length > 0 &&
    entryResult.complete &&
    runtimeEntryProviders.length === entryResult.providers.length &&
    entryResult.runtimeManifestCatalogProviders.size === 0
  ) {
    return {
      kind: "entries",
      providers: retainSyntheticAuthProviders(runtimeEntryProviders, authProviders),
    };
  }
  let fullPluginIds = params.onlyPluginIds;
  let retainedProviders: ProviderPlugin[] | undefined;
  if (runtimeEntryProviders.length > 0 || entryResult.runtimeManifestCatalogProviders.size > 0) {
    fullPluginIds = sortUniqueStrings([
      ...entryResult.pluginRecords
        .filter(
          (plugin) =>
            !entryResult.entryPluginIds.has(plugin.id) &&
            (params.onlyPluginIds !== undefined || hasProviderAuthEnvCredential(plugin, env)),
        )
        .map((plugin) => plugin.id),
      ...entryResult.runtimeManifestCatalogProviders.keys(),
    ]);
    if (fullPluginIds.length === 0) {
      return {
        kind: "entries",
        providers: retainSyntheticAuthProviders(runtimeEntryProviders, authProviders),
      };
    }
    retainedProviders = runtimeEntryProviders;
  } else if (entryProviders.length > 0) {
    const entryPluginIds = sortUniqueStrings(
      entryProviders
        .map((provider) => provider.pluginId)
        .filter((pluginId): pluginId is string => typeof pluginId === "string" && pluginId !== ""),
    );
    if (entryPluginIds.length > 0) {
      fullPluginIds = entryPluginIds;
    }
  }
  return {
    kind: "runtime",
    providers: retainSyntheticAuthProviders(retainedProviders ?? [], authProviders),
    pluginIds: fullPluginIds,
  };
}

export function resolvePluginDiscoveryProvidersRuntime(
  params: ResolveRuntimePluginDiscoveryProvidersParams,
): ProviderPlugin[] {
  return completePluginDiscoveryProviders(params, planPluginDiscoveryRuntime(params));
}

export function completePluginDiscoveryProviders(
  params: ResolveRuntimePluginDiscoveryProvidersParams,
  plan: ProviderDiscoveryPlan,
): ProviderPlugin[] {
  if (plan.kind === "entries" && params.discoveryEntriesOnly === true) {
    return plan.providers;
  }
  const onlyPluginIds =
    plan.kind === "entries"
      ? (params.onlyPluginIds ??
        sortUniqueStrings(plan.providers.flatMap(({ pluginId }) => (pluginId ? [pluginId] : []))))
      : plan.pluginIds;
  const fullProviders = resolvePluginProvidersCore({
    ...params,
    env: params.env ?? process.env,
    ...(onlyPluginIds ? { onlyPluginIds } : {}),
    ...(plan.kind === "entries" ? { registryScope: "loaded" } : {}),
  });
  const providers = [...plan.providers];
  const entryIndices = new Map(
    providers.map((provider, index) => [normalizeProviderId(provider.id), index]),
  );
  for (const provider of fullProviders) {
    const index = entryIndices.get(normalizeProviderId(provider.id));
    const entry = index === undefined ? undefined : providers[index];
    if (index !== undefined && entry && entry.pluginId === provider.pluginId) {
      providers[index] =
        !params.includeSyntheticAuthProviders ||
        provider.resolveSyntheticAuth ||
        provider.prepareSyntheticAuth
          ? provider
          : {
              ...provider,
              resolveSyntheticAuth: entry.resolveSyntheticAuth,
              prepareSyntheticAuth: entry.prepareSyntheticAuth,
            };
    } else if (hasProviderCatalogHook(provider)) {
      providers.push(provider);
    }
  }
  return providers;
}
