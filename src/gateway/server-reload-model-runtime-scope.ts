import { isDeepStrictEqual } from "node:util";
import { collectConfiguredModelRefs } from "@openclaw/model-catalog-core/configured-model-refs";
import { listAgentIds } from "../agents/agent-roster.js";
import {
  resolveAgentDir,
  tryResolveAmbientOwnerAgentId,
  tryResolveLegacyCompatibilityAgentId,
} from "../agents/agent-scope-config.js";
import { resolveLegacyInheritedAuthAgentId } from "../agents/legacy-inherited-auth-dir.js";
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
      const preservePluginGenerations =
        !pluginCapabilitiesChanged &&
        changedPaths.every(
          (path) =>
            !isProviderAuthRelevantReloadPath(path) || path === "auth" || path.startsWith("auth."),
        );
      const rawAgentIds = pluginCapabilitiesChanged
        ? undefined
        : resolveReloadAgentIds(changedPaths);
      const previousAgentIds = new Set(listAgentIds(baseline.config));
      const nextAgentIds = new Set(listAgentIds(nextConfig));
      const previousExplicitAgentIds = new Set(
        Object.keys(baseline.config.agents?.entries ?? {}).map(normalizeAgentId),
      );
      const removedAgentIds = new Set<string>();
      const activeAgentIds = rawAgentIds ? new Set<string>() : undefined;
      if (rawAgentIds && activeAgentIds) {
        for (const agentId of rawAgentIds) {
          if (previousExplicitAgentIds.has(agentId) && !nextAgentIds.has(agentId)) {
            removedAgentIds.add(agentId);
          } else {
            activeAgentIds.add(agentId);
          }
        }
      }
      const inheritedAuthAgentId = baseline.config.agents?.defaults?.authInheritance?.agentId;
      const normalizedInheritedAuthAgentId =
        typeof inheritedAuthAgentId === "string" && inheritedAuthAgentId.trim()
          ? normalizeAgentId(inheritedAuthAgentId)
          : undefined;
      const defaultAgentChanged =
        tryResolveAmbientOwnerAgentId(baseline.config) !==
          tryResolveAmbientOwnerAgentId(nextConfig) ||
        tryResolveLegacyCompatibilityAgentId(baseline.config) !==
          tryResolveLegacyCompatibilityAgentId(nextConfig) ||
        resolveLegacyInheritedAuthAgentId(baseline.config) !==
          resolveLegacyInheritedAuthAgentId(nextConfig);
      const addedImplicitAgent = [...nextAgentIds].some((id) => !previousAgentIds.has(id));
      const inheritedAuthAgentRemoved =
        normalizedInheritedAuthAgentId !== undefined &&
        removedAgentIds.has(normalizedInheritedAuthAgentId);
      const removalOnly =
        pending === undefined &&
        !pluginCapabilitiesChanged &&
        activeAgentIds !== undefined &&
        activeAgentIds.size === 0 &&
        removedAgentIds.size > 0 &&
        !defaultAgentChanged &&
        !addedImplicitAgent &&
        !inheritedAuthAgentRemoved &&
        isDeepStrictEqual(
          collectConfiguredModelRefs(baseline.config).filter(
            (ref) => !isRemovedAgentConfigPath(ref.path, removedAgentIds),
          ),
          collectConfiguredModelRefs(nextConfig),
        );
      const agentIds =
        activeAgentIds === undefined
          ? undefined
          : removalOnly
            ? activeAgentIds
            : removedAgentIds.size > 0 &&
                (defaultAgentChanged ||
                  addedImplicitAgent ||
                  inheritedAuthAgentRemoved ||
                  activeAgentIds.size === 0)
              ? undefined
              : activeAgentIds;
      const required =
        !removalOnly &&
        (pending !== undefined || doesReloadAffectProviderAuth(plan, previousConfig, nextConfig));
      const refreshContextWindows =
        pending !== undefined || (!removalOnly && shouldRefreshContextWindowCache(plan));
      return {
        required,
        refreshContextWindows,
        agentIds,
        removedAgentIds,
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

function isRemovedAgentConfigPath(path: string, removedAgentIds: ReadonlySet<string>): boolean {
  const match = /^agents\.entries\.([^.]+)(?:\.|$)/.exec(path);
  return match?.[1] !== undefined && removedAgentIds.has(normalizeAgentId(match[1]));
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
    ...(params.preservePluginGenerations ? { preservePluginGenerations: true } : {}),
    ...(params.isPublicationCurrent ? { isPublicationCurrent: params.isPublicationCurrent } : {}),
    allowGatewaySubagentBinding: true,
    ...(params.agentIds ? { agentIds: params.agentIds } : {}),
    ...(params.pluginMetadataSnapshot
      ? { pluginMetadataSnapshot: params.pluginMetadataSnapshot }
      : {}),
  });
}
