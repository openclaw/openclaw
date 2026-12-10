import { listAgentIds } from "../agents/agent-roster.js";
import { resolveAgentDir } from "../agents/agent-scope-config.js";
import { normalizeProviderMapKeys } from "../agents/models-config.merge.js";
import { pruneRemovedProviderPluginModelCatalogs } from "../agents/plugin-model-catalog.js";
import { refreshPreparedModelRuntimeSnapshots } from "../agents/prepared-model-runtime.js";
import { projectConfigOntoRuntimeSourceSnapshot } from "../config/io.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { diffConfigPaths } from "./config-diff.js";
import type { GatewayReloadPlan } from "./config-reload-plan.js";
import {
  doesReloadAffectPluginCapabilities,
  doesReloadAffectProviderAuth,
  isProviderAuthRelevantReloadPath,
  shouldRefreshContextWindowCache,
  splitModelReloadPath,
} from "./config-reload-recovery.js";

/** Retains unfinished model preparation across superseding config publications. */
export function createGatewayModelRuntimeReload() {
  let pending: { config: OpenClawConfig; sourceConfig: OpenClawConfig } | undefined;
  return {
    hasPending: () => pending !== undefined,
    prepare(plan: GatewayReloadPlan, previousConfig: OpenClawConfig, nextConfig: OpenClawConfig) {
      const baseline = pending ?? {
        config: previousConfig,
        sourceConfig: projectConfigOntoRuntimeSourceSnapshot(previousConfig),
      };
      const pluginCapabilitiesChanged = doesReloadAffectPluginCapabilities(
        plan,
        baseline.config,
        nextConfig,
      );
      const changedPaths = [
        ...plan.changedPaths,
        ...diffConfigPaths(baseline.config, nextConfig),
      ].map((path) => splitModelReloadPath(path, baseline.config, nextConfig));
      const preservePluginGenerations =
        !pluginCapabilitiesChanged &&
        changedPaths.every((path) => canKeepPluginGeneration(path, baseline.config, nextConfig));
      const agentIds = pluginCapabilitiesChanged ? undefined : resolveReloadAgentIds(changedPaths);
      return {
        required:
          pending !== undefined || doesReloadAffectProviderAuth(plan, previousConfig, nextConfig),
        refreshContextWindows: pending !== undefined || shouldRefreshContextWindowCache(plan),
        agentIds,
        scope: {
          ...(agentIds ? { agentIds } : {}),
          ...(preservePluginGenerations ? { preservePluginGenerations: true } : {}),
        },
        sourceConfig: baseline.sourceConfig,
        complete: () => {
          pending = undefined;
        },
        defer: () => {
          pending ??= baseline;
        },
      };
    },
  };
}

function canKeepPluginGeneration(
  path: readonly string[],
  previousConfig: OpenClawConfig,
  nextConfig: OpenClawConfig,
): boolean {
  const [root, section, id] = path;
  if (root === "auth" || root === "cron" || root === "logging" || root === "meta") {
    return true;
  }
  if (root !== "agents" || (section !== "defaults" && section !== "entries")) {
    return false;
  }
  const field = path.slice(section === "defaults" ? 2 : 3).join(".");
  if (/^(?:model|imageModel)(?:\.(?:primary|fallbacks))?$/.test(field)) {
    return true;
  }
  if (!field.startsWith("models.")) {
    return false;
  }
  const models = (config: OpenClawConfig) =>
    (section === "entries" && id ? config.agents?.entries?.[id] : config.agents?.defaults)
      ?.models ?? {};
  const before = models(previousConfig);
  const after = models(nextConfig);
  const key = field.slice("models.".length);
  if (Object.hasOwn(before, key) || Object.hasOwn(after, key)) {
    const removed = before[key];
    return (
      !Object.hasOwn(after, key) &&
      typeof removed?.alias === "string" &&
      Object.keys(removed).length === 1
    );
  }
  const model = /^(.+)\.alias$/.exec(key)?.[1];
  return Boolean(model && (Object.hasOwn(before, model) || Object.hasOwn(after, model)));
}

/** Returns agent-local model/auth changes; undefined requires a global refresh. */
function resolveReloadAgentIds(changedPaths: readonly string[][]): ReadonlySet<string> | undefined {
  const agentIds = new Set<string>();
  for (const path of changedPaths) {
    if (!isProviderAuthRelevantReloadPath(path)) {
      continue;
    }
    const [root, section, id] = path;
    if (root !== "agents" || section !== "entries" || !id) {
      return undefined;
    }
    agentIds.add(normalizeAgentId(id));
  }
  return agentIds;
}

/** Apply known endpoint removals before publishing the replacement model inventory. */
export async function pruneRemovedProviderModelCatalogs(
  previousConfig: OpenClawConfig,
  nextConfig: OpenClawConfig,
): Promise<void> {
  const previousProviders = normalizeProviderMapKeys(previousConfig.models?.providers);
  const nextProviders = normalizeProviderMapKeys(nextConfig.models?.providers);
  const removedProviderBaseUrls = Object.fromEntries(
    Object.entries(previousProviders).flatMap(([id, provider]) =>
      provider.baseUrl && !Object.hasOwn(nextProviders, id) ? [[id, provider.baseUrl]] : [],
    ),
  );
  if (Object.keys(removedProviderBaseUrls).length === 0) {
    return;
  }
  const agentDirs = new Set(
    listAgentIds(previousConfig).map((id) => resolveAgentDir(previousConfig, id)),
  );
  for (const agentDir of agentDirs) {
    await pruneRemovedProviderPluginModelCatalogs({ agentDir, removedProviderBaseUrls });
  }
}

export function refreshModelRuntimeAfterHotReload(params: {
  config: OpenClawConfig;
  agentIds: ReadonlySet<string> | undefined;
  preservePluginGenerations?: boolean;
  pluginMetadataSnapshot: PluginMetadataSnapshot | undefined;
  isPublicationCurrent?: () => boolean;
}): Promise<void> {
  return refreshPreparedModelRuntimeSnapshots(params.config, {
    catalogMode: "static",
    joinSupersedingPublication: true,
    refreshWarmNativeCatalogs: true,
    ...(params.preservePluginGenerations ? { preservePluginGenerations: true } : {}),
    ...(params.isPublicationCurrent ? { isPublicationCurrent: params.isPublicationCurrent } : {}),
    allowGatewaySubagentBinding: true,
    ...(params.agentIds ? { agentIds: params.agentIds } : {}),
    ...(params.pluginMetadataSnapshot
      ? { pluginMetadataSnapshot: params.pluginMetadataSnapshot }
      : {}),
  });
}
