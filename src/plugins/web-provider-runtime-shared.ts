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

export type ResolvePluginWebProvidersParams = {
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
  onlyPluginIds?: readonly string[];
  includeUnloadedCandidates?: boolean;
  mode?: "runtime" | "setup";
  origin?: PluginManifestRecord["origin"];
  sandboxed?: boolean;
  manifestRecords?: readonly PluginManifestRecord[];
  installRecords?: PluginLoadOptions["installRecords"];
  pendingStateMigrations?: PluginLoadOptions["pendingStateMigrations"];
};

export type ResolveRuntimeWebProvidersParams = Omit<ResolvePluginWebProvidersParams, "mode">;

export type WebProviderRuntimeResolution<TEntry> = {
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
  if (params.mode === "setup") {
    const pluginIds =
      deps.resolveCandidatePluginIds({
        config: params.config,
        workspaceDir,
        env,
        onlyPluginIds: params.onlyPluginIds,
        origin: params.origin,
        sandboxed: params.sandboxed,
        ...(params.manifestRecords ? { manifestRecords: params.manifestRecords } : {}),
      }) ?? [];
    const bundledArtifactProviders = deps.resolveBundledPublicArtifactProviders?.({
      config: params.config,
      workspaceDir,
      env,
      onlyPluginIds: pluginIds,
      ...(params.manifestRecords ? { manifestRecords: params.manifestRecords } : {}),
    });
    if (bundledArtifactProviders) {
      return bundledArtifactProviders;
    }
    const loaded = loadRegistry(
      buildPluginRuntimeLoadOptions(
        {
          config: withActivatedPluginIds({ config: params.config, pluginIds }),
          activationSourceConfig: params.config,
          autoEnabledReasons: {},
          workspaceDir,
          env,
          logger: pluginRuntimeLoaderLogger,
          installRecords: params.installRecords,
          ...(params.manifestRecords
            ? { manifestRegistry: { plugins: [...params.manifestRecords], diagnostics: [] } }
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

  const { config, activationSourceConfig, autoEnabledReasons, manifestRecords } =
    deps.resolveBundledResolutionConfig({ ...params, workspaceDir, env });
  const discoveredPluginIds = normalizePluginIdScope(
    deps.resolveCandidatePluginIds({
      config: params.config,
      workspaceDir,
      env,
      onlyPluginIds: params.onlyPluginIds,
      origin: params.origin,
      sandboxed: params.sandboxed,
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
    params.config !== undefined ||
    params.onlyPluginIds !== undefined ||
    params.origin !== undefined ||
    params.sandboxed === true
      ? candidatePluginIds
      : undefined;
  const generationRegistry = getPluginRuntimeGenerationRegistry();
  const requestRegistry = getPluginRuntimeGatewayRequestScope()?.pluginRegistry;
  const current = getCurrentPluginToolInspection(params.config, env, params.workspaceDir);
  let unrecordedPluginIds: string[] = [];
  if (!current && generationRegistry) {
    const committed = getPluginRuntimeLoadContext(generationRegistry);
    if (
      committed &&
      candidatePluginIds &&
      (params.onlyPluginIds || params.includeUnloadedCandidates)
    ) {
      const recorded = new Set(
        generationRegistry.plugins.map((plugin) => normalizePluginId(plugin.id)),
      );
      const manifests = new Map(
        (manifestRecords ?? committed.manifestRegistry?.plugins ?? []).map((manifest) => [
          manifest.id,
          manifest,
        ]),
      );
      const committedPlugins = normalizePluginsConfig(committed.config.plugins);
      const committedActivation = createPluginActivationSource({
        config: committed.activationSourceConfig,
      });
      const enabledInGeneration = (id: string) => {
        const manifest = manifests.get(id);
        return (
          manifest !== undefined &&
          resolveEffectivePluginActivationState({
            id: manifest.id,
            origin: manifest.origin,
            channelIds: manifest.channels,
            config: committedPlugins,
            rootConfig: committed.config,
            enabledByDefault: isPluginEnabledByDefaultForPlatform(manifest),
            activationSource: committedActivation,
          }).enabled
        );
      };
      unrecordedPluginIds = candidatePluginIds.filter(
        (id) =>
          (!allowSet || allowSet.has(normalizePluginId(id))) &&
          !recorded.has(normalizePluginId(id)) &&
          !registryContainsRuntimePluginIds(generationRegistry, [id]) &&
          enabledInGeneration(id),
      );
    }
    if (!unrecordedPluginIds.length) {
      return deps.mapRegistryProviders({ registry: generationRegistry, onlyPluginIds });
    }
  } else if (!current && requestRegistry) {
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
  if (generationRegistry && unrecordedPluginIds.length) {
    const scope = onlyPluginIds && new Set(onlyPluginIds.map(normalizePluginId));
    const recordedPluginIds = new Set(
      generationRegistry.plugins
        .filter((plugin) => !scope || scope.has(normalizePluginId(plugin.id)))
        .map((plugin) => plugin.id),
    );
    return selectEach(
      unrecordedPluginIds.map((id) => loadRegistry({ ...loadOptions, onlyPluginIds: [id] })),
      (supplements) => {
        const merge = <T extends { pluginId: string; provider: { id: string } }>(
          recorded: readonly T[],
          supplemental: readonly T[],
        ) =>
          mergeInspectedProviderEntries(
            manifestRecords ?? [],
            recordedPluginIds,
            recorded,
            supplemental,
          );
        return deps.mapRegistryProviders({
          registry: {
            ...generationRegistry,
            plugins: [
              ...generationRegistry.plugins,
              ...supplements.flatMap((registry) => registry.plugins),
            ],
            webSearchProviders: merge(
              generationRegistry.webSearchProviders,
              supplements.flatMap((registry) => registry.webSearchProviders),
            ),
            webFetchProviders: merge(
              generationRegistry.webFetchProviders,
              supplements.flatMap((registry) => registry.webFetchProviders),
            ),
          },
          onlyPluginIds,
        });
      },
    );
  }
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
