import { isDeepStrictEqual } from "node:util";
import { collectConfiguredModelRefs } from "@openclaw/model-catalog-core/configured-model-refs";
import { listAgentIds } from "../agents/agent-roster.js";
import {
  resolveAgentDir,
  tryResolveAmbientOwnerAgentId,
  tryResolveLegacyCompatibilityAgentId,
  withAgentRosterFactsBatch,
} from "../agents/agent-scope-config.js";
import { resolveLegacyInheritedAuthAgentId } from "../agents/legacy-inherited-auth-dir.js";
import { normalizeProviderMapKeys } from "../agents/models-config.merge.js";
import { pruneRemovedProviderPluginModelCatalogs } from "../agents/plugin-model-catalog.js";
import { refreshPreparedModelRuntimeSnapshots } from "../agents/prepared-model-runtime.js";
import { projectConfigOntoRuntimeSourceSnapshot } from "../config/io.js";
import {
  resolveAgentModelPrimaryValue,
  resolveSelectedModelFallbacksOverride,
} from "../config/model-input.js";
import { compareCatalogInputs } from "../config/model-runtime-inputs.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { collectConfiguredProviderIds } from "../plugins/gateway-startup-plugin-config.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { normalizeAgentId } from "../routing/session-key.js";
import type { GatewayReloadPlan } from "./config-reload-plan.js";
import {
  doesReloadAffectPluginCapabilities,
  doesReloadAffectProviderAuth,
  isProviderAuthRelevantReloadPath,
  resolveModelRuntimeReloadPaths,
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

function haveSamePluginInputs(
  paths: readonly string[],
  before: OpenClawConfig,
  after: OpenClawConfig,
) {
  if (
    paths.every(
      (path) =>
        !isProviderAuthRelevantReloadPath(path) || path === "auth" || path.startsWith("auth."),
    )
  ) {
    return true;
  }
  return (
    paths.every((path) => /^(?:agents|meta|ui)(?:\.|$)/.test(path)) &&
    isDeepStrictEqual(collectConfiguredProviderIds(before), collectConfiguredProviderIds(after))
  );
}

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
      const changedPaths = resolveModelRuntimeReloadPaths(plan, baseline.config, nextConfig);
      const { selectionChanged, sameCatalogInputs } = compareCatalogInputs(
        baseline.config,
        nextConfig,
      );
      const retainNativeInventory =
        !selectionChanged &&
        !pluginCapabilitiesChanged &&
        isModelAliasOnlyReload(changedPaths, baseline.config, nextConfig);
      const rawAgentIds = pluginCapabilitiesChanged
        ? undefined
        : resolveReloadAgentIds(changedPaths);
      const {
        removedAgentIds,
        activeAgentIds,
        defaultAgentChanged,
        addedImplicitAgent,
        inheritedAuthAgentRemoved,
      } = withAgentRosterFactsBatch(baseline.config, () =>
        withAgentRosterFactsBatch(nextConfig, () => {
          const previousAgentIds = new Set(listAgentIds(baseline.config));
          const nextAgentIds = new Set(listAgentIds(nextConfig));
          const previousExplicitAgentIds = new Set(
            Object.keys(baseline.config.agents?.entries ?? {}).map(normalizeAgentId),
          );
          const removed = new Set<string>();
          const active = rawAgentIds ? new Set<string>() : undefined;
          if (rawAgentIds && active) {
            for (const id of rawAgentIds) {
              if (previousExplicitAgentIds.has(id) && !nextAgentIds.has(id)) {
                removed.add(id);
              } else {
                active.add(id);
              }
            }
          }
          const inheritedAuthAgentId = baseline.config.agents?.defaults?.authInheritance?.agentId;
          const normalizedInheritedAuthAgentId =
            typeof inheritedAuthAgentId === "string" && inheritedAuthAgentId.trim()
              ? normalizeAgentId(inheritedAuthAgentId)
              : undefined;
          return {
            removedAgentIds: removed,
            activeAgentIds: active,
            defaultAgentChanged:
              tryResolveAmbientOwnerAgentId(baseline.config) !==
                tryResolveAmbientOwnerAgentId(nextConfig) ||
              tryResolveLegacyCompatibilityAgentId(baseline.config) !==
                tryResolveLegacyCompatibilityAgentId(nextConfig) ||
              resolveLegacyInheritedAuthAgentId(baseline.config) !==
                resolveLegacyInheritedAuthAgentId(nextConfig),
            addedImplicitAgent: [...nextAgentIds].some((id) => !previousAgentIds.has(id)),
            inheritedAuthAgentRemoved:
              normalizedInheritedAuthAgentId !== undefined &&
              removed.has(normalizedInheritedAuthAgentId),
          };
        }),
      );
      const removalOnly =
        pending === undefined &&
        !pluginCapabilitiesChanged &&
        !selectionChanged &&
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
        activeAgentIds === undefined || defaultAgentChanged
          ? undefined
          : removalOnly
            ? activeAgentIds
            : removedAgentIds.size > 0 &&
                (addedImplicitAgent || inheritedAuthAgentRemoved || activeAgentIds.size === 0)
              ? undefined
              : activeAgentIds;
      const agentId = agentIds?.size === 1 ? agentIds.values().next().value : undefined;
      const before = agentId && baseline.config.agents?.entries?.[agentId]?.model;
      const after = agentId && nextConfig.agents?.entries?.[agentId]?.model;
      const primaryEdit =
        agentId !== undefined &&
        resolveAgentModelPrimaryValue(before) !== resolveAgentModelPrimaryValue(after) &&
        isDeepStrictEqual(
          resolveSelectedModelFallbacksOverride(before),
          resolveSelectedModelFallbacksOverride(after),
        ) &&
        changedPaths.every(
          (path) =>
            /^agents\.entries\.[^.]+\.model(?:\.primary)?$/.test(path) ||
            path === "meta" ||
            path.startsWith("meta."),
        );
      const preservePluginGenerations =
        !pluginCapabilitiesChanged &&
        (retainNativeInventory ||
          ((sameCatalogInputs || primaryEdit) &&
            haveSamePluginInputs(changedPaths, baseline.config, nextConfig)));
      const required =
        !removalOnly &&
        (pending !== undefined ||
          defaultAgentChanged ||
          doesReloadAffectProviderAuth(plan, previousConfig, nextConfig));
      const refreshContextWindows =
        pending !== undefined ||
        (!removalOnly &&
          (selectionChanged || shouldRefreshContextWindowCache(plan, sameCatalogInputs)));
      return {
        required,
        refreshContextWindows,
        agentIds,
        removedAgentIds,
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

function isRemovedAgentConfigPath(path: string, removedAgentIds: ReadonlySet<string>): boolean {
  const match = /^agents\.entries\.([^.]+)(?:\.|$)/.exec(path);
  return match?.[1] !== undefined && removedAgentIds.has(normalizeAgentId(match[1]));
}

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
