import { isDeepStrictEqual } from "node:util";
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
} from "./config-reload-recovery.js";

function modelAliasInputs(config: OpenClawConfig) {
  const { defaults, ...agents } = config.agents ?? {};
  const { models = {}, ...otherDefaults } = defaults ?? {};
  return { models, agents: { ...agents, defaults: otherDefaults } };
}

function isModelAliasOnlyReload(
  paths: readonly string[],
  before: OpenClawConfig,
  after: OpenClawConfig,
): boolean {
  if (
    !paths.every(
      (path) =>
        path === "meta" ||
        path.startsWith("meta.") ||
        path === "agents" ||
        path === "agents.defaults" ||
        path === "agents.defaults.models" ||
        path.startsWith("agents.defaults.models."),
    )
  ) {
    return false;
  }
  const previous = modelAliasInputs(before);
  const next = modelAliasInputs(after);
  if (!isDeepStrictEqual(previous.agents, next.agents)) {
    return false;
  }
  let changed = false;
  for (const ref of new Set([...Object.keys(previous.models), ...Object.keys(next.models)])) {
    const left = previous.models[ref];
    const right = next.models[ref];
    if (isDeepStrictEqual(left, right)) {
      continue;
    }
    const { alias: previousAlias, ...previousOptions } = left ?? {};
    const { alias, ...options } = right ?? {};
    if (alias === previousAlias || !isDeepStrictEqual(previousOptions, options)) {
      return false;
    }
    changed = true;
  }
  return changed;
}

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
      const changedPaths = [...plan.changedPaths, ...diffConfigPaths(baseline.config, nextConfig)];
      const retainNativeInventory =
        !pluginCapabilitiesChanged &&
        isModelAliasOnlyReload(changedPaths, baseline.config, nextConfig);
      const preservePluginGenerations =
        retainNativeInventory ||
        (!pluginCapabilitiesChanged &&
          changedPaths.every(
            (path) =>
              !isProviderAuthRelevantReloadPath(path) ||
              path === "auth" ||
              path.startsWith("auth."),
          ));
      const agentIds = pluginCapabilitiesChanged ? undefined : resolveReloadAgentIds(changedPaths);
      return {
        required:
          pending !== undefined || doesReloadAffectProviderAuth(plan, previousConfig, nextConfig),
        refreshContextWindows: pending !== undefined || shouldRefreshContextWindowCache(plan),
        agentIds,
        scope: {
          ...(agentIds ? { agentIds } : {}),
          ...(retainNativeInventory ? { retainNativeInventory: true } : {}),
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

/** Returns agent-local model/auth changes; undefined requires a global refresh. */
function resolveReloadAgentIds(changedPaths: readonly string[]): ReadonlySet<string> | undefined {
  const agentIds = new Set<string>();
  for (const path of changedPaths) {
    if (!isProviderAuthRelevantReloadPath(path)) {
      continue;
    }
    const match = /^agents\.entries\.([^.]+)(?:\.|$)/.exec(path);
    if (!match?.[1]) {
      return undefined;
    }
    agentIds.add(normalizeAgentId(match[1]));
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

export function refreshModelRuntimeAfterHotReload({
  config,
  ...options
}: {
  config: OpenClawConfig;
  agentIds?: ReadonlySet<string>;
  retainNativeInventory?: boolean;
  preservePluginGenerations?: boolean;
  pluginMetadataSnapshot: PluginMetadataSnapshot | undefined;
  isPublicationCurrent?: () => boolean;
}): Promise<void> {
  return refreshPreparedModelRuntimeSnapshots(config, {
    ...options,
    catalogMode: "static",
    joinSupersedingPublication: true,
    retryRetiredPluginGeneration: true,
    allowGatewaySubagentBinding: true,
  });
}
