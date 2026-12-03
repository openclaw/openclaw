import { hasSetupAutoEnableRelevantConfig } from "../config/plugin-auto-enable.shared.js";
import { withActivatedPluginIds } from "./activation-context.js";
import { normalizePluginId } from "./config-state.js";
import { loadOpenClawPlugins, loadOpenClawPluginsAsync } from "./loader.js";
import type { PluginLoadOptions } from "./loader.js";
import type { PluginManifestRecord } from "./manifest-registry.js";
import { hasExplicitPluginIdScope, normalizePluginIdScope } from "./plugin-scope.js";
import { withPreparedPluginSetupRead } from "./plugin-setup-module.js";
import type { PluginRegistry } from "./registry.js";
import { getActivePluginRegistryWorkspaceDir } from "./runtime.js";
import { getPluginRuntimeGenerationRegistry } from "./runtime/generation-state.js";
import {
  buildPluginRuntimeLoadOptions,
  pluginRuntimeLoaderLogger,
} from "./runtime/load-context.js";

export type ResolvePluginWebProvidersParams = {
  config?: PluginLoadOptions["config"];
  workspaceDir?: string;
  env?: PluginLoadOptions["env"];
  onlyPluginIds?: readonly string[];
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

/** Resolves plugin web providers from setup artifacts, the turn's generation, or a scoped load. */
export function resolvePluginWebProviders<TEntry>(
  params: ResolvePluginWebProvidersParams,
  deps: WebProviderRuntimeResolution<TEntry>,
): TEntry[] {
  return resolvePluginWebProvidersWithLoader(
    params,
    deps,
    loadOpenClawPlugins,
    (registry, select) => select(registry),
  );
}

export async function resolvePluginWebProvidersAsync<TEntry>(
  params: ResolveRuntimeWebProvidersParams,
  deps: WebProviderRuntimeResolution<TEntry>,
): Promise<TEntry[]> {
  // Only auto-enable consults setup hooks. Keep runtime registration outside setup source custody.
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
  );
}

function resolvePluginWebProvidersWithLoader<TEntry, TLoaded, TResult>(
  params: ResolvePluginWebProvidersParams,
  deps: WebProviderRuntimeResolution<TEntry>,
  loadRegistry: (options: PluginLoadOptions) => TLoaded,
  selectLoaded: (loaded: TLoaded, select: (registry: PluginRegistry) => TEntry[]) => TResult,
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
  // Gateway turns run in a generation planned from the committed config; it owns the answer.
  const generationRegistry = getPluginRuntimeGenerationRegistry();
  if (generationRegistry) {
    return deps.mapRegistryProviders({ registry: generationRegistry, onlyPluginIds });
  }
  // Hosts without a generation (CLI, Doctor, secrets preparation) load the candidates.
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
  return selectLoaded(loadRegistry(loadOptions), (registry) =>
    deps.mapRegistryProviders({ registry, onlyPluginIds }),
  );
}
