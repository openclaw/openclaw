import { hasSetupAutoEnableRelevantConfig } from "../config/plugin-auto-enable.shared.js";
import { dedupeByKey } from "../shared/dedupe-by-key.js";
import { withActivatedPluginIds } from "./activation-context.js";
import {
  createRuntimePluginManifestLookup,
  registryContainsRuntimePluginIds,
} from "./active-runtime-registry.js";
import {
  createPluginActivationSource,
  normalizePluginId,
  normalizePluginsConfig,
  resolveEffectivePluginActivationState,
} from "./config-state.js";
import { getCurrentPluginMetadataSnapshot } from "./current-plugin-metadata-snapshot.js";
import { isPluginEnabledByDefaultForPlatform } from "./default-enablement.js";
import { createInstalledPluginEnabledPredicate } from "./installed-plugin-index.js";
import { loadOpenClawPlugins, loadOpenClawPluginsAsync } from "./loader.js";
import type { PluginLoadOptions } from "./loader.js";
import type { PluginManifestRecord } from "./manifest-registry.js";
import { hasCompletedPluginRuntimeRegistration } from "./plugin-runtime-artifact-binding.js";
import { hasExplicitPluginIdScope, normalizePluginIdScope } from "./plugin-scope.js";
import { withPreparedPluginSetupRead } from "./plugin-setup-module.js";
import type { PluginRegistry } from "./registry.js";
import { getActivePluginRegistryWorkspaceDir } from "./runtime.js";
import { getPluginRuntimeGatewayRequestScope } from "./runtime/gateway-request-scope.js";
import { getPluginRuntimeGenerationRegistry } from "./runtime/generation-state.js";
import {
  buildPluginRuntimeLoadOptions,
  getPluginRuntimeLoadContext,
  getReusablePluginRuntimeActivation,
  pluginRuntimeLoaderLogger,
} from "./runtime/load-context.js";
import { getCurrentPluginToolInspection, samePluginToolSource } from "./tool-inspection-state.js";
import type { WebProviderOrigin } from "./web-provider-resolution-shared.js";

export type ResolvePluginWebProvidersParams = {
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
  onlyPluginIds?: readonly string[];
  includeUnloadedCandidates?: boolean;
  providerId?: string;
  mode?: "runtime" | "setup" | "inspection";
  origin?: WebProviderOrigin;
  manifestRecords?: readonly PluginManifestRecord[];
  installRecords?: PluginLoadOptions["installRecords"];
  pendingStateMigrations?: PluginLoadOptions["pendingStateMigrations"];
};

export type ResolveRuntimeWebProvidersParams = Omit<ResolvePluginWebProvidersParams, "mode"> & {
  mode?: ResolvePluginWebProvidersParams["mode"];
};

export type WebProviderRuntimeResolution<TEntry> = {
  contract: "webSearchProviders" | "webFetchProviders";
  resolveBundledResolutionConfig: (
    params: Pick<
      ResolvePluginWebProvidersParams,
      "config" | "workspaceDir" | "env" | "manifestRecords"
    >,
  ) => {
    config: PluginLoadOptions["config"];
    activationSourceConfig?: PluginLoadOptions["config"];
    autoEnabledReasons: Record<string, string[]>;
    manifestRecords?: readonly PluginManifestRecord[];
  };
  resolveCandidatePluginIds: (
    params: Omit<ResolvePluginWebProvidersParams, "mode">,
  ) => string[] | undefined;
  mapRegistryProviders: (params: {
    registry: PluginRegistry;
    onlyPluginIds?: readonly string[];
  }) => TEntry[];
  resolveBundledPublicArtifactProviders?: (
    params: Pick<
      ResolvePluginWebProvidersParams,
      "config" | "workspaceDir" | "env" | "onlyPluginIds" | "manifestRecords"
    >,
  ) => TEntry[] | null;
};

export function resolvePluginWebProviders<TEntry>(
  params: ResolvePluginWebProvidersParams,
  deps: WebProviderRuntimeResolution<TEntry>,
): TEntry[] {
  return resolvePluginWebProvidersWithLoader(
    params,
    deps,
    loadOpenClawPlugins,
    (registry, select) => select(registry),
    (registries, select) => select(registries),
  );
}

export async function resolvePluginWebProvidersAsync<TEntry>(
  params: ResolveRuntimeWebProvidersParams,
  deps: WebProviderRuntimeResolution<TEntry>,
): Promise<TEntry[]> {
  let resolution = deps;
  if (params.config && hasSetupAutoEnableRelevantConfig(params.config)) {
    const activation = await withPreparedPluginSetupRead(() =>
      deps.resolveBundledResolutionConfig({
        ...params,
        env: params.env ?? process.env,
        workspaceDir: params.workspaceDir ?? getActivePluginRegistryWorkspaceDir(),
      }),
    );
    resolution = { ...deps, resolveBundledResolutionConfig: () => activation };
  }
  return resolvePluginWebProvidersWithLoader(
    params,
    resolution,
    loadOpenClawPluginsAsync,
    async (registry, select) => select(await registry),
    async (registries, select) => select(await Promise.all(registries)),
  );
}

function resolvePluginWebProvidersWithLoader<TEntry, TLoaded, TResult>(
  params: ResolvePluginWebProvidersParams,
  deps: WebProviderRuntimeResolution<TEntry>,
  loadRegistry: (options: PluginLoadOptions) => TLoaded,
  selectLoaded: (loaded: TLoaded, select: (registry: PluginRegistry) => TEntry[]) => TResult,
  selectEach: (loaded: TLoaded[], select: (registries: PluginRegistry[]) => TEntry[]) => TResult,
): TEntry[] | TResult {
  const env = params.env ?? process.env;
  const workspaceDir = params.workspaceDir ?? getActivePluginRegistryWorkspaceDir();
  if (params.mode === "setup" || params.mode === "inspection") {
    const setupCandidatePluginIds =
      params.mode === "setup"
        ? (deps.resolveCandidatePluginIds({
            config: params.config,
            workspaceDir,
            env,
            onlyPluginIds: params.onlyPluginIds,
            origin: params.origin,
            ...(params.manifestRecords ? { manifestRecords: params.manifestRecords } : {}),
          }) ?? [])
        : undefined;
    if (params.mode === "setup") {
      const bundledArtifactProviders = deps.resolveBundledPublicArtifactProviders?.({
        config: params.config,
        workspaceDir,
        env,
        onlyPluginIds: setupCandidatePluginIds,
        ...(params.manifestRecords ? { manifestRecords: params.manifestRecords } : {}),
      });
      if (bundledArtifactProviders) {
        return bundledArtifactProviders;
      }
    }
    const activation =
      params.mode === "setup"
        ? {
            config: params.config,
            activationSourceConfig: params.config,
            autoEnabledReasons: {},
            manifestRecords: params.manifestRecords,
          }
        : deps.resolveBundledResolutionConfig({
            config: params.config,
            workspaceDir,
            env,
            ...(params.manifestRecords ? { manifestRecords: params.manifestRecords } : {}),
          });
    const config = activation.config ?? params.config;
    const activationSourceConfig = activation.activationSourceConfig ?? params.config;
    const candidateConfig = params.mode === "setup" ? params.config : config;
    const candidateManifestRecords =
      params.mode === "setup"
        ? params.manifestRecords
        : (activation.manifestRecords ?? params.manifestRecords);
    const discoveredPluginIds =
      setupCandidatePluginIds ??
      deps.resolveCandidatePluginIds({
        config: candidateConfig,
        workspaceDir,
        env,
        onlyPluginIds: params.onlyPluginIds,
        origin: params.origin,
        ...(candidateManifestRecords ? { manifestRecords: candidateManifestRecords } : {}),
      }) ??
      [];
    const manifestRecords =
      activation.manifestRecords ??
      params.manifestRecords ??
      getCurrentPluginMetadataSnapshot({
        config,
        env,
        workspaceDir,
        allowWorkspaceScopedSnapshot: true,
      })?.plugins;
    const activationSource = createPluginActivationSource({ config: activationSourceConfig });
    const normalizedConfig = normalizePluginsConfig(config?.plugins);
    const manifests =
      manifestRecords && new Map(manifestRecords.map((manifest) => [manifest.id, manifest]));
    const pluginIds =
      params.mode === "setup"
        ? discoveredPluginIds
        : discoveredPluginIds.filter((pluginId) => {
            const manifest = manifests?.get(pluginId);
            if (!manifest) {
              return true;
            }
            return resolveEffectivePluginActivationState({
              id: manifest.id,
              origin: manifest.origin,
              channelIds: manifest.channels,
              config: normalizedConfig,
              rootConfig: activationSourceConfig,
              activationSource,
              autoEnabledReason: activation.autoEnabledReasons[manifest.id]?.[0],
              enabledByDefault: isPluginEnabledByDefaultForPlatform(manifest),
            }).enabled;
          });
    const loaded = loadRegistry(
      buildPluginRuntimeLoadOptions(
        {
          config: withActivatedPluginIds({ config, pluginIds }),
          activationSourceConfig,
          autoEnabledReasons: activation.autoEnabledReasons,
          workspaceDir,
          env,
          logger: pluginRuntimeLoaderLogger,
          installRecords: params.installRecords,
          ...(manifestRecords
            ? { manifestRegistry: { plugins: [...manifestRecords], diagnostics: [] } }
            : {}),
        },
        {
          onlyPluginIds: pluginIds,
          cache: true,
          activate: false,
          pendingStateMigrations: params.pendingStateMigrations,
        },
      ),
    );
    return selectLoaded(loaded, (registry) =>
      deps.mapRegistryProviders({ registry, onlyPluginIds: pluginIds }),
    );
  }

  const generationRegistry = getPluginRuntimeGenerationRegistry();
  const current = getCurrentPluginToolInspection(params.config, env, params.workspaceDir);
  const maySupplement =
    params.onlyPluginIds !== undefined || params.includeUnloadedCandidates === true;
  const activation =
    generationRegistry && !current && !maySupplement && params.config?.plugins?.allow === undefined
      ? undefined
      : deps.resolveBundledResolutionConfig({ ...params, workspaceDir, env });
  const { config, activationSourceConfig, autoEnabledReasons } = activation ?? {};
  const manifestRecords = activation
    ? activation.manifestRecords
    : (params.manifestRecords ??
      getCurrentPluginMetadataSnapshot({
        config: params.config,
        env,
        workspaceDir,
        allowWorkspaceScopedSnapshot: true,
      })?.plugins);
  const discoveredPluginIds = normalizePluginIdScope(
    deps.resolveCandidatePluginIds({
      config: params.config,
      workspaceDir,
      env,
      onlyPluginIds: params.onlyPluginIds,
      origin: params.origin,
      ...(manifestRecords ? { manifestRecords } : {}),
    }),
  );
  const allowedPluginIds = config?.plugins?.allow;
  const allowSet = allowedPluginIds?.length
    ? new Set(allowedPluginIds.map((pluginId) => normalizePluginId(pluginId)))
    : undefined;
  const allowlistedPluginIds = allowSet
    ? discoveredPluginIds?.filter((pluginId) => allowSet.has(normalizePluginId(pluginId)))
    : discoveredPluginIds;
  const candidatePluginIds = allowlistedPluginIds?.length
    ? allowlistedPluginIds
    : discoveredPluginIds;
  const onlyPluginIds =
    params.config !== undefined || params.onlyPluginIds !== undefined || params.origin !== undefined
      ? candidatePluginIds
      : undefined;
  const requestRegistry = getPluginRuntimeGatewayRequestScope()?.pluginRegistry;
  if (!current && generationRegistry) {
    const committed = getPluginRuntimeLoadContext(generationRegistry);
    const sameWorkspace =
      params.workspaceDir === undefined || params.workspaceDir === committed?.workspaceDir;
    if (committed && sameWorkspace && candidatePluginIds && maySupplement) {
      const supplemented = supplementGenerationProviders({
        params,
        deps,
        generationRegistry,
        committed,
        candidatePluginIds,
        allowSet,
        callerConfig: config,
        callerActivationSourceConfig: activationSourceConfig,
        onlyPluginIds,
        workspaceDir,
        env,
        loadRegistry,
        selectEach,
      });
      if (supplemented) {
        return supplemented.result;
      }
    }
    return deps.mapRegistryProviders({ registry: generationRegistry, onlyPluginIds });
  }
  if (!current && requestRegistry) {
    if (candidatePluginIds) {
      if (registryContainsRuntimePluginIds(requestRegistry, candidatePluginIds)) {
        return deps.mapRegistryProviders({ registry: requestRegistry, onlyPluginIds });
      }
    } else if (params.config && manifestRecords) {
      const snapshot = getPluginRuntimeLoadContext(requestRegistry)?.metadataSnapshot;
      if (
        snapshot &&
        snapshot.plugins === manifestRecords &&
        getReusablePluginRuntimeActivation(requestRegistry, {
          config: params.config,
          env,
          workspaceDir,
          metadataSnapshot: snapshot,
        })
      ) {
        const isEnabled = createInstalledPluginEnabledPredicate(
          snapshot.index.plugins,
          config,
          env,
        );
        const ids = manifestRecords.map(({ id }) => id).filter(isEnabled);
        const findOwner = createRuntimePluginManifestLookup(requestRegistry, manifestRecords);
        const complete = ids.every((id) => {
          const owner = findOwner(id);
          return owner && hasCompletedPluginRuntimeRegistration(owner);
        });
        if (complete) {
          return deps.mapRegistryProviders({ registry: requestRegistry, onlyPluginIds: ids });
        }
      }
    }
  }
  const loadOptions = buildPluginRuntimeLoadOptions(
    {
      config,
      activationSourceConfig,
      autoEnabledReasons,
      workspaceDir,
      env,
      logger: pluginRuntimeLoaderLogger,
      installRecords: params.installRecords,
      manifestRegistry: params.manifestRecords
        ? { plugins: [...params.manifestRecords], diagnostics: [] }
        : undefined,
    },
    {
      cache: true,
      activate: false,
      pendingStateMigrations: params.pendingStateMigrations,
      ...(hasExplicitPluginIdScope(candidatePluginIds)
        ? { onlyPluginIds: candidatePluginIds }
        : {}),
    },
  );
  const inspectedManifests = manifestRecords ?? current?.loadContext.manifestRegistry?.plugins;
  if (current && inspectedManifests) {
    const candidates = candidatePluginIds && new Set(candidatePluginIds);
    const retainedPluginIds = new Set(
      inspectedManifests
        .filter(
          (manifest) =>
            (!candidates || candidates.has(manifest.id)) &&
            samePluginToolSource(current.inspection.manifests.get(manifest.id), manifest),
        )
        .map((manifest) => manifest.id),
    );
    const missingPluginIds = (
      candidatePluginIds ?? inspectedManifests.map((manifest) => manifest.id)
    ).filter((id) => !retainedPluginIds.has(id));
    const supplementalOptions: PluginLoadOptions = {
      ...loadOptions,
      onlyPluginIds: missingPluginIds,
      manifestRegistry: {
        plugins: [...inspectedManifests],
        diagnostics: current.loadContext.manifestRegistry?.diagnostics ?? [],
      },
      installRecords: current.loadContext.installRecords ?? params.installRecords,
      preferBuiltPluginArtifacts: current.loadContext.preferBuiltPluginArtifacts,
      expectedSourceDigests: current.loadContext.expectedSourceDigests,
    };
    const selectInspected = (supplemental?: PluginRegistry) => {
      current.inspection.assertCurrent();
      const registry: PluginRegistry = {
        ...current.registry,
        plugins: [
          ...current.registry.plugins.filter((plugin) => retainedPluginIds.has(plugin.id)),
          ...(supplemental?.plugins ?? []),
        ],
        webSearchProviders: mergeInspectedProviderEntries(
          inspectedManifests,
          retainedPluginIds,
          current.registry.webSearchProviders,
          supplemental?.webSearchProviders ?? [],
        ),
        webFetchProviders: mergeInspectedProviderEntries(
          inspectedManifests,
          retainedPluginIds,
          current.registry.webFetchProviders,
          supplemental?.webFetchProviders ?? [],
        ),
      };
      return deps.mapRegistryProviders({ registry, onlyPluginIds });
    };
    return missingPluginIds.length
      ? selectLoaded(
          current.inspection.withSupplementalCache(() => loadRegistry(supplementalOptions)),
          selectInspected,
        )
      : selectInspected();
  }
  return selectLoaded(loadRegistry(loadOptions), (registry) =>
    deps.mapRegistryProviders({ registry, onlyPluginIds }),
  );
}

function supplementGenerationProviders<TEntry, TLoaded, TResult>(input: {
  params: ResolvePluginWebProvidersParams;
  deps: WebProviderRuntimeResolution<TEntry>;
  generationRegistry: PluginRegistry;
  committed: NonNullable<ReturnType<typeof getPluginRuntimeLoadContext>>;
  candidatePluginIds: readonly string[];
  allowSet: ReadonlySet<string> | undefined;
  callerConfig: PluginLoadOptions["config"];
  callerActivationSourceConfig: PluginLoadOptions["config"];
  onlyPluginIds: readonly string[] | undefined;
  workspaceDir: string | undefined;
  env: NodeJS.ProcessEnv;
  loadRegistry: (options: PluginLoadOptions) => TLoaded;
  selectEach: (loaded: TLoaded[], select: (registries: PluginRegistry[]) => TEntry[]) => TResult;
}): { result: TEntry[] | TResult } | undefined {
  const { params, deps, generationRegistry, committed } = input;
  const callerDisabled = params.config?.plugins?.enabled === false;
  const manifests = committed.manifestRegistry?.plugins ?? [];
  const manifestById = new Map(manifests.map((manifest) => [manifest.id, manifest]));
  const recorded = new Set(
    generationRegistry.plugins.map((plugin) => normalizePluginId(plugin.id)),
  );
  const committedPlugins = normalizePluginsConfig(committed.config.plugins);
  const committedActivation = createPluginActivationSource({
    config: committed.activationSourceConfig,
  });
  const caller = input.callerConfig && {
    plugins: normalizePluginsConfig(input.callerConfig.plugins),
    rootConfig: input.callerConfig,
    activationSource: createPluginActivationSource({
      config: input.callerActivationSourceConfig ?? input.callerConfig,
    }),
  };
  const declaredIds = (id: string) =>
    new Set(
      (manifestById.get(id)?.contracts?.[deps.contract] ?? []).map((value) =>
        value.trim().toLowerCase(),
      ),
    );
  const callerAdmits = (id: string) => {
    const pluginId = normalizePluginId(id);
    return (
      (!input.allowSet || input.allowSet.has(pluginId)) &&
      (caller === undefined ||
        (!caller.plugins.deny.some((entry) => normalizePluginId(entry) === pluginId) &&
          caller.plugins.entries[pluginId]?.enabled !== false))
    );
  };
  const enabledBy = (
    manifest: (typeof manifests)[number],
    policy: {
      plugins: ReturnType<typeof normalizePluginsConfig>;
      rootConfig: PluginLoadOptions["config"];
      activationSource: ReturnType<typeof createPluginActivationSource>;
    },
  ) =>
    resolveEffectivePluginActivationState({
      id: manifest.id,
      origin: manifest.origin,
      channelIds: manifest.channels,
      config: policy.plugins,
      rootConfig: policy.rootConfig,
      enabledByDefault: isPluginEnabledByDefaultForPlatform(manifest),
      activationSource: policy.activationSource,
    }).enabled;
  const eligible = (id: string) => {
    const manifest = manifestById.get(id);
    return (
      !callerDisabled &&
      manifest !== undefined &&
      declaredIds(id).size > 0 &&
      callerAdmits(id) &&
      !recorded.has(normalizePluginId(id)) &&
      !registryContainsRuntimePluginIds(generationRegistry, [id]) &&
      enabledBy(manifest, {
        plugins: committedPlugins,
        rootConfig: committed.config,
        activationSource: committedActivation,
      }) &&
      (!caller || enabledBy(manifest, caller))
    );
  };
  let candidates = input.candidatePluginIds.filter(callerAdmits);
  let scope = input.onlyPluginIds?.filter(callerAdmits);
  const providerId = params.providerId?.trim().toLowerCase();
  const owners = manifests
    .filter((manifest) => (providerId ? declaredIds(manifest.id).has(providerId) : true))
    .map((manifest) => manifest.id);
  const allowed = new Set(
    providerId
      ? (deps.resolveCandidatePluginIds({
          ...params,
          onlyPluginIds: owners,
          workspaceDir: input.workspaceDir,
          env: input.env,
        }) ?? [])
      : candidates,
  );
  const recordedStatus = new Map(
    generationRegistry.plugins.map((plugin) => [normalizePluginId(plugin.id), plugin.status]),
  );
  const claims = (id: string) => {
    const pluginId = normalizePluginId(id);
    return (
      allowed.has(id) &&
      callerAdmits(id) &&
      (recordedStatus.has(pluginId) ? recordedStatus.get(pluginId) !== "disabled" : eligible(id))
    );
  };
  const declaredBy = new Set<string>();
  const ownerById = new Map<string, string>();
  for (const id of owners) {
    for (const declared of declaredIds(id)) {
      if (providerId && declared !== providerId) {
        continue;
      }
      declaredBy.add(declared);
      if (!ownerById.has(declared) && claims(id)) {
        ownerById.set(declared, id);
      }
    }
  }
  const usable =
    (plugins: PluginRegistry["plugins"], lazy: boolean) =>
    ({ pluginId, provider }: { pluginId: string; provider: { id: string } }) => {
      const id = provider.id.trim().toLowerCase();
      return (
        !plugins.some((plugin) => plugin.id === pluginId && plugin.status === "error") &&
        (ownerById.get(id) === pluginId || (!lazy && !declaredBy.has(id)))
      );
    };
  const retains = usable(generationRegistry.plugins, false);
  if (providerId) {
    const owner = ownerById.get(providerId);
    if (!owner) {
      return declaredBy.size ? { result: [] } : undefined;
    }
    candidates = [owner];
    scope = [owner];
  }
  const chosen = new Set(ownerById.values());
  const pluginIds = candidates.filter((id) => chosen.has(id) && eligible(id));
  const filterContract = <T extends { pluginId: string; provider: { id: string } }>(
    contract: typeof deps.contract,
    entries: readonly T[],
    keep: (entry: T) => boolean,
  ) => (contract === deps.contract ? entries.filter(keep) : [...entries]);
  const preparedRegistry = {
    ...generationRegistry,
    webSearchProviders: filterContract(
      "webSearchProviders",
      generationRegistry.webSearchProviders,
      retains,
    ),
    webFetchProviders: filterContract(
      "webFetchProviders",
      generationRegistry.webFetchProviders,
      retains,
    ),
  };
  if (!pluginIds.length) {
    return {
      result: deps.mapRegistryProviders({ registry: preparedRegistry, onlyPluginIds: scope }),
    };
  }
  const options = buildPluginRuntimeLoadOptions(committed, {
    cache: true,
    activate: false,
    pendingStateMigrations: params.pendingStateMigrations,
  });
  const scopeSet = scope && new Set(scope.map(normalizePluginId));
  const recordedPluginIds = new Set(
    generationRegistry.plugins
      .filter(
        (plugin) =>
          callerAdmits(plugin.id) && (!scopeSet || scopeSet.has(normalizePluginId(plugin.id))),
      )
      .map((plugin) => plugin.id),
  );
  return {
    result: input.selectEach(
      pluginIds.map((id) => input.loadRegistry({ ...options, onlyPluginIds: [id] })),
      (supplements) => {
        const merge = <T extends { pluginId: string; provider: { id: string } }>(
          contract: typeof deps.contract,
          prepared: readonly T[],
          supplemental: readonly T[],
        ) =>
          mergeInspectedProviderEntries(
            manifests,
            recordedPluginIds,
            prepared,
            filterContract(
              contract,
              supplemental,
              usable(
                supplements.flatMap((registry) => registry.plugins),
                true,
              ),
            ),
          );
        return deps.mapRegistryProviders({
          registry: {
            ...generationRegistry,
            plugins: [
              ...generationRegistry.plugins,
              ...supplements.flatMap((registry) => registry.plugins),
            ],
            webSearchProviders: merge(
              "webSearchProviders",
              preparedRegistry.webSearchProviders,
              supplements.flatMap((registry) => registry.webSearchProviders),
            ),
            webFetchProviders: merge(
              "webFetchProviders",
              preparedRegistry.webFetchProviders,
              supplements.flatMap((registry) => registry.webFetchProviders),
            ),
          },
          onlyPluginIds: scope,
        });
      },
    ),
  };
}

function mergeInspectedProviderEntries<T extends { pluginId: string; provider: { id: string } }>(
  manifests: readonly PluginManifestRecord[],
  retainedPluginIds: ReadonlySet<string>,
  inspected: readonly T[],
  supplemental: readonly T[],
): T[] {
  const order = new Map(manifests.map((manifest, index) => [manifest.id, index]));
  const providers = [
    ...inspected.filter((entry) => retainedPluginIds.has(entry.pluginId)),
    ...supplemental,
  ].toSorted(
    (left, right) =>
      (order.get(left.pluginId) ?? Number.MAX_SAFE_INTEGER) -
      (order.get(right.pluginId) ?? Number.MAX_SAFE_INTEGER),
  );
  return dedupeByKey(providers, ({ provider }) => provider.id.trim());
}
