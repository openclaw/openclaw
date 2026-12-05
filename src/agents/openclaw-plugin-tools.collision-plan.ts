/** Paired-node and manifest collision planning for narrowed tool construction caps. */
import { getRuntimeConfigSnapshot, selectLiveRuntimeConfig } from "../config/config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { listConnectedNodePluginTools } from "../gateway/node-plugin-tool-snapshot.js";
import { NODE_MCP_TOOLS_CALL_COMMAND } from "../infra/node-commands.js";
import { getPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { getPluginRuntimeLoadContext } from "../plugins/runtime/load-context.js";
import {
  createPluginToolAllowlist,
  createPluginToolConstructionCap,
  isPolicyGroupWitnessPluginId,
  type CompiledPluginToolConstructionCap,
  type PluginToolConstructionCap,
} from "../plugins/tool-grant-allowlist.js";
import { resolvePluginToolLoadState } from "../plugins/tool-load-state.js";
import { sanitizeNodeIdFragment } from "./agent-bundle-mcp-names.js";
import { compileGlobPatterns, matchesAnyGlobPattern } from "./glob-pattern.js";
import {
  resolveOpenClawPluginToolInputs,
  type OpenClawPluginToolOptions,
} from "./openclaw-tools.plugin-context.js";
import type { PreparedModelRuntimeSnapshot } from "./prepared-model-runtime.types.js";
import { normalizeToolPolicyName } from "./tool-policy.js";

export const NODE_PLUGIN_TOOL_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
export const NODE_PLUGIN_TOOL_NAME_MAX_LENGTH = 64;
export const NODE_MCP_PLUGIN_ID = "node-mcp";

export type MaterializedNodeToolEntry = ReturnType<typeof listConnectedNodePluginTools>[number] & {
  command: string;
  normalizedName: string;
};

export type ConnectedNodePluginToolSnapshot = {
  entries: MaterializedNodeToolEntry[];
  nameCounts: Map<string, number>;
};

export function formatNodePrefixedToolCandidate(
  nodeId: string,
  rawToolName: string,
  index: number,
): string {
  const prefix = `${sanitizeNodeIdFragment(nodeId)}_`;
  const suffix = index === 0 ? "" : `_${index + 1}`;
  const maxBaseLength = Math.max(
    1,
    NODE_PLUGIN_TOOL_NAME_MAX_LENGTH - prefix.length - suffix.length,
  );
  return `${prefix}${rawToolName.slice(0, maxBaseLength)}${suffix}`;
}

export function collectConnectedNodePluginTools(): ConnectedNodePluginToolSnapshot {
  const entries: MaterializedNodeToolEntry[] = [];
  const nameCounts = new Map<string, number>();
  for (const entry of listConnectedNodePluginTools()) {
    const descriptor = entry.descriptor;
    const command = descriptor.command?.trim();
    const normalizedName = normalizeToolPolicyName(descriptor.name);
    if (!command || !normalizedName) {
      continue;
    }
    entries.push({ ...entry, command, normalizedName });
    nameCounts.set(normalizedName, (nameCounts.get(normalizedName) ?? 0) + 1);
  }
  return { entries, nameCounts };
}

export function computeNodeCollisionWatchPlan(params: {
  entries: readonly MaterializedNodeToolEntry[];
  nameCounts: ReadonlyMap<string, number>;
  allowlist: ReturnType<typeof createPluginToolAllowlist>;
  denylist: ReturnType<typeof compileGlobPatterns>;
  constructionCap: CompiledPluginToolConstructionCap | undefined;
  extraActiveToolNames?: ReadonlySet<string>;
}): {
  hasMatchedNode: boolean;
  watchedNames: Set<string>;
  activeNodeToolNames: Set<string>;
  collisionWatchMatcher: ((normalizedToolName: string) => boolean) | undefined;
} {
  const { entries, nameCounts, allowlist, denylist, constructionCap, extraActiveToolNames } =
    params;
  const watchedNames = new Set<string>();
  const activeNodeToolNames = new Set<string>();
  const combinedActiveToolNames = new Set<string>(extraActiveToolNames);
  if (
    !constructionCap ||
    !constructionCap.isNarrowing ||
    constructionCap.isEmpty ||
    entries.length === 0
  ) {
    return {
      hasMatchedNode: false,
      watchedNames,
      activeNodeToolNames,
      collisionWatchMatcher: undefined,
    };
  }
  let hasMatchedNode = false;
  // Fixed-point reverse closure across paired-node tools: record every bare name
  // and prefixed candidate slot whose occupancy in `existingNormalized` can alter
  // the exposed name of a cap-allowed or policy-group-witness paired-node tool.
  let changed: boolean;
  do {
    changed = false;
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i]!;
      const descriptor = entry.descriptor;
      const pluginId = normalizeToolPolicyName(descriptor.pluginId);
      if (
        matchesAnyGlobPattern(pluginId, denylist) ||
        matchesAnyGlobPattern(entry.normalizedName, denylist) ||
        matchesAnyGlobPattern("group:plugins", denylist)
      ) {
        continue;
      }
      const mcpTool =
        descriptor.command === NODE_MCP_TOOLS_CALL_COMMAND ? descriptor.mcp : undefined;
      const isNodeMcp = pluginId === NODE_MCP_PLUGIN_ID && Boolean(mcpTool?.server && mcpTool.tool);
      const pluginIdTrusted = entry.registered || isNodeMcp;
      const isUncappedEligible = (exposedToolName: string) =>
        !matchesAnyGlobPattern(exposedToolName, denylist) &&
        (allowlist.includesDefaults ||
          (pluginIdTrusted && allowlist.allowsPlugin(pluginId)) ||
          allowlist.allowsToolName(entry.normalizedName) ||
          allowlist.allowsToolName(exposedToolName));
      const isWitness = isPolicyGroupWitnessPluginId({
        rawPluginId: descriptor.pluginId,
        constructionCap,
        activeToolNames: combinedActiveToolNames,
      });
      const allowsBare = (nameCounts.get(entry.normalizedName) ?? 1) === 1;
      let bareMatched = false;
      if (allowsBare && isUncappedEligible(entry.normalizedName)) {
        if (
          constructionCap.allowsTool(pluginId, entry.normalizedName, { pluginIdTrusted }) ||
          isWitness
        ) {
          hasMatchedNode = true;
          bareMatched = true;
          if (!activeNodeToolNames.has(entry.normalizedName)) {
            activeNodeToolNames.add(entry.normalizedName);
            combinedActiveToolNames.add(entry.normalizedName);
            changed = true;
          }
        } else if (watchedNames.has(entry.normalizedName)) {
          bareMatched = true;
        }
      }
      let maxMatchedPrefixIndex = -1;
      const prefixCandidates: string[] = [];
      for (let index = 0; index < 100; index += 1) {
        const candidate = formatNodePrefixedToolCandidate(entry.nodeId, descriptor.name, index);
        const normalized = normalizeToolPolicyName(candidate);
        if (!NODE_PLUGIN_TOOL_NAME_RE.test(candidate) || !normalized) {
          continue;
        }
        prefixCandidates.push(normalized);
        if (!isUncappedEligible(normalized)) {
          continue;
        }
        if (constructionCap.allowsTool(pluginId, normalized, { pluginIdTrusted }) || isWitness) {
          hasMatchedNode = true;
          maxMatchedPrefixIndex = prefixCandidates.length - 1;
          if (!activeNodeToolNames.has(normalized)) {
            activeNodeToolNames.add(normalized);
            combinedActiveToolNames.add(normalized);
            changed = true;
          }
        } else if (watchedNames.has(normalized)) {
          maxMatchedPrefixIndex = prefixCandidates.length - 1;
        }
      }
      if (!bareMatched && maxMatchedPrefixIndex < 0) {
        continue;
      }
      if (allowsBare && !watchedNames.has(entry.normalizedName)) {
        watchedNames.add(entry.normalizedName);
        changed = true;
      }
      for (let idx = 0; idx <= maxMatchedPrefixIndex; idx += 1) {
        const candidate = prefixCandidates[idx]!;
        if (!watchedNames.has(candidate)) {
          watchedNames.add(candidate);
          changed = true;
        }
      }
    }
  } while (changed);
  return {
    hasMatchedNode,
    watchedNames,
    activeNodeToolNames,
    collisionWatchMatcher:
      watchedNames.size > 0 ? (normalized: string) => watchedNames.has(normalized) : undefined,
  };
}

export function resolveJointNodeCollisionPlan(params: {
  entries: readonly MaterializedNodeToolEntry[];
  nameCounts: ReadonlyMap<string, number>;
  allowlist: ReturnType<typeof createPluginToolAllowlist>;
  denylist: ReturnType<typeof compileGlobPatterns>;
  constructionCap: CompiledPluginToolConstructionCap | undefined;
  resolveLocalLoadState: (input: {
    collisionWatchMatcher?: (normalizedToolName: string) => boolean;
    extraActiveToolNames?: ReadonlySet<string>;
  }) => ReturnType<typeof resolvePluginToolLoadState>;
}): {
  nodePlan: ReturnType<typeof computeNodeCollisionWatchPlan>;
  loadState: ReturnType<typeof resolvePluginToolLoadState>;
} {
  const { entries, nameCounts, allowlist, denylist, constructionCap, resolveLocalLoadState } =
    params;
  let nodePlan = computeNodeCollisionWatchPlan({
    entries,
    nameCounts,
    allowlist,
    denylist,
    constructionCap,
  });
  if (
    !constructionCap ||
    !constructionCap.isNarrowing ||
    constructionCap.isEmpty ||
    entries.length === 0
  ) {
    return {
      nodePlan,
      loadState: resolveLocalLoadState({
        collisionWatchMatcher: nodePlan.collisionWatchMatcher,
      }),
    };
  }
  const extraNodeActiveNames = new Set<string>();
  let loadState: ReturnType<typeof resolvePluginToolLoadState>;
  for (;;) {
    loadState = resolveLocalLoadState({
      collisionWatchMatcher: nodePlan.collisionWatchMatcher,
      extraActiveToolNames:
        nodePlan.activeNodeToolNames.size > 0 ? nodePlan.activeNodeToolNames : undefined,
    });
    let grew = false;
    for (const name of loadState?.activeToolNames ?? []) {
      if (!nodePlan.activeNodeToolNames.has(name) && !extraNodeActiveNames.has(name)) {
        extraNodeActiveNames.add(name);
        grew = true;
      }
    }
    if (!grew) {
      break;
    }
    const nextNodePlan = computeNodeCollisionWatchPlan({
      entries,
      nameCounts,
      allowlist,
      denylist,
      constructionCap,
      extraActiveToolNames: extraNodeActiveNames,
    });
    const nodeChanged =
      nextNodePlan.hasMatchedNode !== nodePlan.hasMatchedNode ||
      nextNodePlan.watchedNames.size !== nodePlan.watchedNames.size ||
      nextNodePlan.activeNodeToolNames.size !== nodePlan.activeNodeToolNames.size ||
      [...nextNodePlan.watchedNames].some((name) => !nodePlan.watchedNames.has(name)) ||
      [...nextNodePlan.activeNodeToolNames].some((name) => !nodePlan.activeNodeToolNames.has(name));
    nodePlan = nextNodePlan;
    if (!nodeChanged) {
      break;
    }
  }
  return { nodePlan, loadState };
}

export type PluginCoreCollisionInspectOptions = OpenClawPluginToolOptions & {
  preparedModelRuntime?: PreparedModelRuntimeSnapshot;
  pluginToolAllowlist?: string[];
  pluginToolDenylist?: string[];
  pluginToolConstructionCap?: PluginToolConstructionCap;
};

/**
 * Manifest-only inspection (zero plugin loading) identifying whether any plugin
 * or paired node matches a narrowing construction cap, and which core tools must
 * still be constructed as collision witnesses so plugin/node naming matches
 * uncapped resolution.
 */
export function inspectPluginCoreCollisionCandidates(params: {
  options?: PluginCoreCollisionInspectOptions;
  resolvedConfig?: OpenClawConfig;
  coreToolNames: readonly string[];
  connectedNodeTools?: ConnectedNodePluginToolSnapshot;
}): {
  hasSelectedPluginOrNode: boolean;
  collidingCoreToolNames: Set<string>;
  connectedNodeTools?: ConnectedNodePluginToolSnapshot;
} {
  const cap = params.options?.pluginToolConstructionCap;
  const constructionCap = cap ? createPluginToolConstructionCap(cap) : undefined;
  if (!constructionCap || !constructionCap.isNarrowing) {
    return {
      hasSelectedPluginOrNode: true,
      collidingCoreToolNames: new Set(),
      connectedNodeTools: params.connectedNodeTools,
    };
  }
  if (constructionCap.isEmpty) {
    return {
      hasSelectedPluginOrNode: false,
      collidingCoreToolNames: new Set(),
      connectedNodeTools: params.connectedNodeTools,
    };
  }
  const allowlist = createPluginToolAllowlist(params.options?.pluginToolAllowlist);
  const denylist = compileGlobPatterns({
    raw: params.options?.pluginToolDenylist,
    normalize: normalizeToolPolicyName,
  });
  const connectedNodeTools = params.connectedNodeTools ?? collectConnectedNodePluginTools();
  const inputConfig = params.resolvedConfig ?? params.options?.config;
  const availabilityConfig = selectLiveRuntimeConfig(inputConfig);
  const followsRuntimeConfig =
    inputConfig === undefined || availabilityConfig === getRuntimeConfigSnapshot();
  const resolveCurrentRuntimeConfig = () =>
    followsRuntimeConfig ? selectLiveRuntimeConfig() : availabilityConfig;
  const pluginToolInputs = resolveOpenClawPluginToolInputs({
    options: params.options,
    resolvedConfig: params.resolvedConfig,
    runtimeConfig: availabilityConfig,
    getRuntimeConfig: resolveCurrentRuntimeConfig,
  });
  const preparedModelRuntime = params.options?.preparedModelRuntime;
  const requestRegistry = getPluginRuntimeGatewayRequestScope()?.pluginRegistry;
  const preparedRegistry = preparedModelRuntime
    ? preparedModelRuntime.pluginRegistry
    : requestRegistry;
  const loadContext = getPluginRuntimeLoadContext(preparedRegistry);
  const metadataSnapshot = preparedModelRuntime?.metadataSnapshot ?? loadContext?.metadataSnapshot;
  const { nodePlan, loadState } = resolveJointNodeCollisionPlan({
    entries: connectedNodeTools.entries,
    nameCounts: connectedNodeTools.nameCounts,
    allowlist,
    denylist,
    constructionCap,
    resolveLocalLoadState: ({ collisionWatchMatcher, extraActiveToolNames }) =>
      resolvePluginToolLoadState({
        ...pluginToolInputs,
        toolAllowlist: params.options?.pluginToolAllowlist,
        toolDenylist: params.options?.pluginToolDenylist,
        toolConstructionCap: cap,
        collisionWatchMatcher,
        extraActiveToolNames,
        // Conservative auth predicate avoids loading auth stores during planning;
        // actual plugin resolution still enforces real provider auth availability.
        hasAuthForProvider: () => true,
        ...(metadataSnapshot
          ? {
              preparedRuntime: {
                loadContext,
                metadataSnapshot,
                registry: preparedRegistry,
              },
            }
          : {}),
      }),
  });
  const combinedWatchedNames = new Set<string>(nodePlan.watchedNames);
  if (loadState) {
    for (const name of loadState.watchedNames) {
      combinedWatchedNames.add(name);
    }
  }
  const collidingCoreToolNames = new Set<string>();
  for (const coreToolName of params.coreToolNames) {
    const normalized = normalizeToolPolicyName(coreToolName);
    if (normalized && combinedWatchedNames.has(normalized)) {
      collidingCoreToolNames.add(normalized);
    }
  }
  return {
    hasSelectedPluginOrNode: nodePlan.hasMatchedNode || (loadState?.onlyPluginIds.length ?? 0) > 0,
    collidingCoreToolNames,
    connectedNodeTools,
  };
}
