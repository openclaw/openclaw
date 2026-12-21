import { projectConfigOntoRuntimeSourceSnapshot } from "../config/runtime-source-projection.js";
import { projectRuntimeChangesOntoSource } from "../config/source-value-projection.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { adoptRuntimeContextEngineRegistrations } from "../context-engine/registry.js";
import { adoptRuntimeDecisionProviders } from "../decisions/registry-adoption.js";
import {
  listLoadedRuntimePluginIds,
  listRuntimePluginIdsFromRegistry,
  registryContainsRuntimePluginIds,
} from "../plugins/active-runtime-registry.js";
import {
  adoptRuntimeChannelRegistrations,
  captureRuntimeChannelSource,
} from "../plugins/channel-registry-adoption.js";
import { withPluginMetadataSnapshotScope } from "../plugins/current-plugin-metadata-snapshot.js";
import { ensureGlobalHookRunner } from "../plugins/hook-runner-global.js";
import { extractPluginInstallRecordsFromInstalledPluginIndex } from "../plugins/installed-plugin-index-install-records.js";
import {
  acquirePluginRegistryForInspection,
  loadOpenClawPluginsAsync,
  loadPluginRegistryHandle,
  type PluginLoadOptions,
} from "../plugins/loader.js";
import { adoptRuntimeMemoryRegistrations } from "../plugins/memory-state.js";
import {
  collectRegistryInvocationInstances,
  PluginInvocationScope,
} from "../plugins/plugin-invocation-scope.js";
import { loadPluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { inheritPreparedSyntheticAuthScope } from "../plugins/provider-synthetic-auth.js";
import { getPluginRegistryInspectionResources } from "../plugins/registry-inspection-resources.js";
import {
  bindPluginRegistryGatewayOwner,
  bindPluginRegistryResourceOwner,
  getPluginRegistryGatewayOwner,
} from "../plugins/registry-lifecycle.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import {
  getActivePluginRegistry,
  getActivePluginRegistryWorkspaceDir,
} from "../plugins/runtime.js";
import {
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeRegistryScope,
} from "../plugins/runtime/gateway-request-scope.js";
import { adoptRuntimeToolRegistrations } from "../plugins/tool-registry-adoption.js";
import { adoptRuntimeWidgetPresenterRegistrations } from "../plugins/widget-presenters.js";
import { resolveUserPath } from "../utils.js";
import {
  resolveAgentRuntimePluginLoadPlan,
  resolveAgentRuntimePluginSelections,
  type AgentHarnessPluginSelection,
  type RuntimePluginLoadPurpose,
} from "./harness/runtime-plugin-load-plan.js";
import { releaseRuntimePluginWork, retainRuntimePluginWork } from "./runtime-plugin-work.js";

type AgentRuntimePluginRegistryParams = {
  config?: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  workspaceDir?: string | null;
  allowGatewaySubagentBinding?: boolean;
  basePluginIds?: readonly string[];
  reusableRegistry?: PluginRegistry;
  borrowRegistry?: PluginRegistry;
  selections?: readonly AgentHarnessPluginSelection[];
  getConfiguredHarnessRuntimes?: () => readonly string[];
  preferBuiltPluginArtifacts?: boolean;
  metadataSnapshot?: PluginMetadataSnapshot;
  purpose?: RuntimePluginLoadPurpose;
};

function resolveAgentRuntimePluginRegistryLoad(
  params: AgentRuntimePluginRegistryParams,
): PluginLoadOptions {
  const loadOptions: PluginLoadOptions = {
    config: params.config,
    metadataSnapshot: params.metadataSnapshot,
    activationSourceConfig: params.config && projectConfigOntoRuntimeSourceSnapshot(params.config),
    env: params.env,
    workspaceDir: params.workspaceDir?.trim() ? resolveUserPath(params.workspaceDir) : undefined,
    runtimeOptions: params.allowGatewaySubagentBinding
      ? { allowGatewaySubagentBinding: true }
      : undefined,
  };
  if (params.config?.plugins?.enabled === false) {
    return { ...loadOptions, onlyPluginIds: [] };
  }
  const metadataSnapshot =
    params.metadataSnapshot ??
    loadPluginMetadataSnapshot({
      config: params.config ?? {},
      env: params.env ?? process.env,
      workspaceDir: loadOptions.workspaceDir,
    });
  const workspaceDir = metadataSnapshot.workspaceDir ?? loadOptions.workspaceDir;
  const requestPluginRegistry = getPluginRuntimeGatewayRequestScope()?.pluginRegistry;
  const activePluginIds = listLoadedRuntimePluginIds();
  const startupPluginIds =
    params.purpose === "isolated-completion"
      ? []
      : params.purpose === "model-catalog"
        ? (params.basePluginIds ?? [])
        : (params.basePluginIds ??
          (requestPluginRegistry
            ? listRuntimePluginIdsFromRegistry(requestPluginRegistry)
            : (metadataSnapshot.pluginIds ??
              (activePluginIds.length > 0 ? activePluginIds : undefined))));
  const plan = resolveAgentRuntimePluginLoadPlan({
    config: params.config,
    activationSourceConfig: loadOptions.activationSourceConfig,
    workspaceDir: workspaceDir ?? process.cwd(),
    basePluginIds: startupPluginIds,
    selections: resolveAgentRuntimePluginSelections(
      params.config,
      params.selections ?? [],
      params.purpose === "model-catalog" || params.purpose === "isolated-completion"
        ? []
        : params.getConfiguredHarnessRuntimes?.(),
    ),
    metadataSnapshot,
    ...(params.purpose ? { purpose: params.purpose } : {}),
  });
  let activationSourceConfig = loadOptions.activationSourceConfig;
  if (plan.config !== params.config) {
    const projectedSource =
      params.config && activationSourceConfig
        ? projectRuntimeChangesOntoSource(activationSourceConfig, params.config, plan.config)
        : plan.config;
    // SAFETY: Typed config inputs project only the planner's plugin-policy edits onto authored config.
    activationSourceConfig = projectedSource as OpenClawConfig;
  }
  inheritPreparedSyntheticAuthScope(params.config, plan.config);
  return {
    ...loadOptions,
    config: plan.config,
    activationSourceConfig,
    workspaceDir,
    metadataSnapshot,
    discovery: metadataSnapshot.discovery,
    installRecords: extractPluginInstallRecordsFromInstalledPluginIndex(metadataSnapshot.index),
    manifestRegistry: metadataSnapshot.manifestRegistry,
    preferBuiltPluginArtifacts: params.preferBuiltPluginArtifacts,
    onlyPluginIds: startupPluginIds === undefined ? undefined : plan.pluginIds,
    channelPluginLoadIntent: startupPluginIds === undefined ? undefined : "full",
    borrowRegistry: params.borrowRegistry,
    previousRegistry: params.purpose === "model-catalog" ? params.reusableRegistry : undefined,
  };
}

function reusableAgentRuntimeRegistry(
  params: AgentRuntimePluginRegistryParams,
  loadOptions: PluginLoadOptions,
): PluginRegistry | undefined {
  const pluginIds = loadOptions.onlyPluginIds;
  return params.reusableRegistry &&
    pluginIds !== undefined &&
    ((params.purpose !== "model-catalog" && params.purpose !== "isolated-completion") ||
      listRuntimePluginIdsFromRegistry(params.reusableRegistry).every((pluginId) =>
        pluginIds.includes(pluginId),
      )) &&
    registryContainsRuntimePluginIds(params.reusableRegistry, pluginIds)
    ? params.reusableRegistry
    : undefined;
}

function adoptAgentRuntimeRegistrations(
  pluginRegistry: PluginRegistry,
  params: AgentRuntimePluginRegistryParams,
  config: OpenClawConfig | undefined,
  channelSource: ReturnType<typeof captureRuntimeChannelSource>,
): {
  registry: PluginRegistry;
  donor?: PluginRegistry;
  toolDonor?: PluginRegistry;
} {
  const activeRegistry = getActivePluginRegistry();
  if (params.purpose === "model-catalog" || params.purpose === "isolated-completion") {
    return { registry: pluginRegistry };
  }
  const canAdoptGatewayRegistrations =
    params.allowGatewaySubagentBinding === true &&
    (params.env === undefined || params.env === process.env);
  const channelRegistry = canAdoptGatewayRegistrations
    ? adoptRuntimeChannelRegistrations(pluginRegistry, channelSource)
    : pluginRegistry;
  const requestRegistry = getPluginRuntimeGatewayRequestScope()?.pluginRegistry;
  const toolDonor = requestRegistry && getPluginRegistryGatewayOwner(requestRegistry)?.current();
  const toolRegistry =
    toolDonor && config && canAdoptGatewayRegistrations
      ? adoptRuntimeToolRegistrations(channelRegistry, toolDonor, config)
      : channelRegistry;
  let registry = toolRegistry;
  if (activeRegistry) {
    const memoryRegistry =
      params.metadataSnapshot &&
      params.workspaceDir &&
      config &&
      getActivePluginRegistryWorkspaceDir() === resolveUserPath(params.workspaceDir)
        ? adoptRuntimeMemoryRegistrations(toolRegistry, activeRegistry, config)
        : toolRegistry;
    registry = adoptRuntimeWidgetPresenterRegistrations(
      adoptRuntimeContextEngineRegistrations(
        config && canAdoptGatewayRegistrations
          ? adoptRuntimeDecisionProviders(memoryRegistry, activeRegistry, config)
          : memoryRegistry,
        activeRegistry,
      ),
      activeRegistry,
    );
  }
  bindPluginRegistryResourceOwner(registry, pluginRegistry);
  return {
    registry: bindAdmittingGateway(registry),
    ...(activeRegistry && registry !== pluginRegistry ? { donor: activeRegistry } : {}),
    ...(toolRegistry !== channelRegistry ? { toolDonor } : {}),
  };
}

function bindAdmittingGateway(registry: PluginRegistry): PluginRegistry {
  const requestRegistry = getPluginRuntimeGatewayRequestScope()?.pluginRegistry;
  const admittingGateway = requestRegistry && getPluginRegistryGatewayOwner(requestRegistry);
  if (admittingGateway) {
    bindPluginRegistryGatewayOwner(registry, admittingGateway, requestRegistry);
  }
  return registry;
}

export type AcquiredAgentRuntimePluginRegistry =
  | { registry: PluginRegistry; primaryRegistry: PluginRegistry }
  | {
      registry: PluginRegistry;
      primaryRegistry: PluginRegistry;
      resources: NonNullable<ReturnType<typeof getPluginRegistryInspectionResources>>;
      releaseRegistry: () => Promise<void>;
      releaseWork: () => void;
    };

export async function acquireAgentRuntimePluginRegistry(
  params: AgentRuntimePluginRegistryParams,
): Promise<AcquiredAgentRuntimePluginRegistry> {
  const loadOptions = resolveAgentRuntimePluginRegistryLoad(params);
  const reusable = reusableAgentRuntimeRegistry(params, loadOptions);
  if (reusable) {
    return { registry: bindAdmittingGateway(reusable), primaryRegistry: reusable };
  }
  const acquire = () => acquirePluginRegistryForInspection(loadOptions);
  const channelSource = captureRuntimeChannelSource(getActivePluginRegistry());
  const acquired = await (params.metadataSnapshot
    ? withPluginMetadataSnapshotScope(params.metadataSnapshot, acquire)
    : acquire());
  let releaseWork = () => {};
  try {
    const { registry, donor, toolDonor } = adoptAgentRuntimeRegistrations(
      acquired.registry,
      params,
      loadOptions.config,
      channelSource,
    );
    releaseWork = retainRuntimePluginWork([registry], "registry-construction");
    const primaryResources = getPluginRegistryInspectionResources(acquired.registry);
    if (!primaryResources) {
      throw new Error("Acquired prepared registry has no registration resource owner");
    }
    if (registry !== acquired.registry) {
      primaryResources.attach(registry);
    }
    if (donor || toolDonor) {
      primaryResources.adoptInvocations(registry, donor);
      const toolResources = toolDonor && getPluginRegistryInspectionResources(toolDonor);
      if (toolResources && toolDonor !== donor) {
        primaryResources.retainDependency(toolResources);
      }
    }
    return {
      registry,
      primaryRegistry: acquired.registry,
      resources: primaryResources,
      releaseRegistry: acquired.release,
      releaseWork,
    };
  } catch (error) {
    try {
      await releaseRuntimePluginWork(acquired.release, releaseWork);
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "Prepared registry acquisition and cleanup failed",
        { cause: cleanupError },
      );
    }
    throw error;
  }
}

export function loadAgentRuntimePluginRegistryHandle(
  params: AgentRuntimePluginRegistryParams,
  onPrimaryRegistry?: (registry: PluginRegistry) => void,
): PluginRegistry {
  const loadOptions = resolveAgentRuntimePluginRegistryLoad(params);
  const reusable = reusableAgentRuntimeRegistry(params, loadOptions);
  if (reusable) {
    onPrimaryRegistry?.(reusable);
    return bindAdmittingGateway(reusable);
  }
  const load = () => loadPluginRegistryHandle(loadOptions);
  const channelSource = captureRuntimeChannelSource(getActivePluginRegistry());
  const pluginRegistry = params.metadataSnapshot
    ? withPluginMetadataSnapshotScope(params.metadataSnapshot, load)
    : load();
  onPrimaryRegistry?.(pluginRegistry);
  return adoptAgentRuntimeRegistrations(pluginRegistry, params, loadOptions.config, channelSource)
    .registry;
}

export async function loadAgentRuntimePluginRegistryHandleAsync(
  params: AgentRuntimePluginRegistryParams,
  onPrimaryRegistry?: (registry: PluginRegistry) => void,
  retainCachedRegistry?: (registry: PluginRegistry) => void,
): Promise<PluginRegistry> {
  const loadOptions = resolveAgentRuntimePluginRegistryLoad(params);
  const reusable = reusableAgentRuntimeRegistry(params, loadOptions);
  if (reusable) {
    onPrimaryRegistry?.(reusable);
    return bindAdmittingGateway(reusable);
  }
  const borrowedGatewayRegistry =
    !loadOptions.borrowRegistry &&
    params.allowGatewaySubagentBinding === true &&
    (params.env === undefined || params.env === process.env) &&
    loadOptions.manifestRegistry !== undefined &&
    !loadOptions.manifestRegistry.plugins.some((plugin) => plugin.origin === "workspace")
      ? (() => {
          const candidate =
            getPluginRuntimeGatewayRequestScope()?.pluginRegistry ?? getActivePluginRegistry();
          return candidate && getPluginRegistryGatewayOwner(candidate)?.current();
        })()
      : undefined;
  const effectiveLoadOptions = borrowedGatewayRegistry
    ? { ...loadOptions, borrowRegistry: borrowedGatewayRegistry }
    : loadOptions;
  const load = () =>
    loadOpenClawPluginsAsync({ ...effectiveLoadOptions, activate: false }, retainCachedRegistry);
  const channelSource = captureRuntimeChannelSource(getActivePluginRegistry());
  const releaseLender = borrowedGatewayRegistry
    ? retainRuntimePluginWork([borrowedGatewayRegistry], "registry-construction")
    : undefined;
  let pluginRegistry: PluginRegistry;
  try {
    pluginRegistry = await (params.metadataSnapshot
      ? withPluginMetadataSnapshotScope(params.metadataSnapshot, load)
      : load());
  } finally {
    releaseLender?.();
  }
  onPrimaryRegistry?.(pluginRegistry);
  return adoptAgentRuntimeRegistrations(
    pluginRegistry,
    params,
    effectiveLoadOptions.config,
    channelSource,
  ).registry;
}

export async function withAgentPluginRegistry<T>(params: {
  config: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  selections?: readonly AgentHarnessPluginSelection[];
  workspaceDir: string;
  run: (pluginRegistry: PluginRegistry) => Promise<T>;
}): Promise<T> {
  const requestPluginRegistry = getPluginRuntimeGatewayRequestScope()?.pluginRegistry;
  if (requestPluginRegistry && params.selections === undefined) {
    return await params.run(requestPluginRegistry);
  }
  const [{ setPluginRuntimeLoadContext }, { resolvePluginRuntimeLoadContext }] = await Promise.all([
    import("../plugins/runtime/load-context.js"),
    import("../plugins/runtime/load-context.resolve.js"),
  ]);
  const context = resolvePluginRuntimeLoadContext({
    config: params.config,
    activationSourceConfig: projectConfigOntoRuntimeSourceSnapshot(params.config),
    env: params.env,
    workspaceDir: params.workspaceDir,
    ...(params.config.plugins?.enabled === false
      ? { manifestRegistry: { plugins: [], diagnostics: [] } }
      : { metadataSnapshot: loadPluginMetadataSnapshot(params) }),
  });
  const pluginRegistry = await loadAgentRuntimePluginRegistryHandleAsync({
    config: params.config,
    env: context.env,
    metadataSnapshot: context.metadataSnapshot,
    selections: params.selections,
    workspaceDir: params.workspaceDir,
  });
  setPluginRuntimeLoadContext(pluginRegistry, context);
  ensureGlobalHookRunner();
  const invocations = new PluginInvocationScope(
    pluginRegistry,
    collectRegistryInvocationInstances(pluginRegistry),
  );
  return await withPluginRuntimeRegistryScope(pluginRegistry, () =>
    invocations.run(() => params.run(pluginRegistry)),
  );
}
