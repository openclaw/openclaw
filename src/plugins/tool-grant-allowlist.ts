import { normalizeUniqueStringEntries } from "@openclaw/normalization-core/string-normalization";
import {
  collectCoreToolAvailabilityCompanions,
  CORE_TOOL_GROUPS,
  resolveCoreToolFacts,
  TOOL_CALL_RAW_TOOL_NAME,
} from "../agents/core-tool-facts.js";
import { compileGlobPatterns, matchesAnyGlobPattern } from "../agents/glob-pattern.js";
import { createRuntimeToolMatcher } from "../agents/tool-policy-match.js";
import {
  DEFAULT_PLUGIN_TOOLS_ALLOWLIST_ENTRY,
  expandShippedCoreToolPolicyNames,
  expandToolGroups,
  normalizeToolPolicyName,
  readToolAllowlistIntersection,
} from "../agents/tool-policy.js";
import type { RuntimePluginToolGrant } from "./runtime/tool-grant.js";

const RUNTIME_PLUGIN_TOOL_GRANT_PREFIX = "__openclaw_runtime_plugin_tool_grant__";

function runtimePluginToolGrantKey(pluginId: string, toolName: string): string {
  return `${RUNTIME_PLUGIN_TOOL_GRANT_PREFIX}:${pluginId.trim().toLowerCase()}:${normalizeToolPolicyName(toolName)}`;
}

export function appendRuntimePluginToolGrant(
  allowlist: string[],
  grant: RuntimePluginToolGrant | undefined,
): string[] {
  return grant
    ? [
        ...allowlist,
        ...grant.toolNames.map((toolName) => runtimePluginToolGrantKey(grant.pluginId, toolName)),
      ]
    : allowlist;
}

export function createPluginToolAllowlist(list?: string[]) {
  const entries = new Set(normalizeUniqueStringEntries((list ?? []).map(normalizeToolPolicyName)));
  // Runtime grants attest exact owner/tool pairs. Never compile their encoded
  // entries as patterns, which could grant a different tool or plugin.
  const patterns = compileGlobPatterns({
    raw: [...entries].filter((entry) => !entry.startsWith(`${RUNTIME_PLUGIN_TOOL_GRANT_PREFIX}:`)),
    normalize: normalizeToolPolicyName,
  });
  const allowsPlugin = (pluginId: string) =>
    entries.has("*") ||
    entries.has("group:plugins") ||
    entries.has(normalizeToolPolicyName(pluginId));
  const allowsToolName = (toolName: string) =>
    entries.has("group:plugins") ||
    matchesAnyGlobPattern(normalizeToolPolicyName(toolName), patterns);
  return {
    size: entries.size,
    includesDefaults: entries.size === 0 || entries.has(DEFAULT_PLUGIN_TOOLS_ALLOWLIST_ENTRY),
    allowsPlugin,
    allowsToolName,
    allowsTool: (pluginId: string, toolName: string) =>
      allowsPlugin(pluginId) ||
      allowsToolName(toolName) ||
      entries.has(runtimePluginToolGrantKey(pluginId, toolName)),
  };
}

/**
 * Narrowing-only construction cap derived from a runtime `toolsAllow` list.
 * Mirrors the final grant (`exact`) or policy (`policy`) filter so excluded
 * tool families and plugin factories are skipped before construction without
 * widening profiles or opting in optional plugin tools.
 */
export type PluginToolConstructionCap = {
  mode: "exact" | "policy";
  allowlist: readonly string[];
  extraPolicyWitnessTargets?: readonly string[];
  policyGroupWitnessPluginIds?: readonly string[];
};

export type CompiledPluginToolConstructionCap = {
  isEmpty: boolean;
  isNarrowing: boolean;
  allowsCoreTool: (toolName: string) => boolean;
  isCoreCompanionTool: (toolName: string) => boolean;
  allowsTool: (
    pluginId: string,
    toolName: string,
    options?: { pluginIdTrusted?: boolean },
  ) => boolean;
  hasExtraPolicyWitnessTarget: (toolName: string) => boolean;
  matchesPolicyGroupWitnessPluginId: (normalizedPluginId: string) => boolean;
};

// Mirrors cross-name compatibility rules in `createToolPolicyMatcher` where a
// literal allow/deny entry for one name also governs another tool name.
const POLICY_WITNESS_COMPAT_TARGETS: Readonly<Record<string, readonly string[]>> = {
  read: ["skills_read"],
  write: ["apply_patch"],
  tool_call: [TOOL_CALL_RAW_TOOL_NAME],
};

function isKnownCorePolicyWitnessTarget(target: string): boolean {
  return target === TOOL_CALL_RAW_TOOL_NAME || resolveCoreToolFacts(target) !== undefined;
}

export function isPolicyGroupWitnessPluginId(params: {
  rawPluginId: string;
  constructionCap: CompiledPluginToolConstructionCap;
  activeToolNames?: ReadonlySet<string>;
  collisionWatchMatcher?: (normalizedToolName: string) => boolean;
}): boolean {
  const policyId = params.rawPluginId.trim().toLowerCase();
  if (!policyId) {
    return false;
  }
  if (!params.constructionCap.matchesPolicyGroupWitnessPluginId(policyId)) {
    return false;
  }
  if (policyId.includes("*") || Object.hasOwn(CORE_TOOL_GROUPS, policyId)) {
    return true;
  }
  const matchesTarget = (target: string) =>
    (isKnownCorePolicyWitnessTarget(target) &&
      (params.constructionCap.allowsCoreTool(target) ||
        params.constructionCap.isCoreCompanionTool(target))) ||
    params.constructionCap.hasExtraPolicyWitnessTarget(target) ||
    params.activeToolNames?.has(target) === true ||
    params.collisionWatchMatcher?.(target) === true;
  if (matchesTarget(policyId)) {
    return true;
  }
  const compatTargets = Object.hasOwn(POLICY_WITNESS_COMPAT_TARGETS, policyId)
    ? POLICY_WITNESS_COMPAT_TARGETS[policyId]
    : undefined;
  return compatTargets?.some(matchesTarget) === true;
}

export function createPluginToolConstructionCap(
  cap: PluginToolConstructionCap,
): CompiledPluginToolConstructionCap {
  const extraPolicyWitnessTargets = new Set(
    (cap.extraPolicyWitnessTargets ?? []).map(normalizeToolPolicyName).filter(Boolean),
  );
  const hasExtraPolicyWitnessTarget = (toolName: string) =>
    extraPolicyWitnessTargets.has(normalizeToolPolicyName(toolName));
  const policyGroupWitnessPluginIdSet =
    cap.policyGroupWitnessPluginIds !== undefined
      ? new Set(
          cap.policyGroupWitnessPluginIds
            .map((entry) => entry.trim().toLowerCase())
            .filter(Boolean),
        )
      : undefined;
  const matchesPolicyGroupWitnessPluginId = (normalizedPluginId: string) =>
    policyGroupWitnessPluginIdSet === undefined ||
    policyGroupWitnessPluginIdSet.has(normalizedPluginId);
  if (cap.mode === "exact") {
    const exactNames = new Set(cap.allowlist.map(normalizeToolPolicyName).filter(Boolean));
    const isEmpty = exactNames.size === 0;
    const matchesExact = (toolName: string) =>
      !isEmpty && exactNames.has(normalizeToolPolicyName(toolName));
    const coreCompanionTools = isEmpty
      ? new Set<string>()
      : collectCoreToolAvailabilityCompanions(matchesExact);
    return {
      isEmpty,
      isNarrowing: true,
      allowsCoreTool: matchesExact,
      isCoreCompanionTool: (toolName) => coreCompanionTools.has(normalizeToolPolicyName(toolName)),
      allowsTool: (_pluginId, toolName) => matchesExact(toolName),
      hasExtraPolicyWitnessTarget,
      matchesPolicyGroupWitnessPluginId,
    };
  }

  const rawRestrictions = readToolAllowlistIntersection(cap.allowlist) ?? [cap.allowlist];
  const compiled = rawRestrictions.map((restriction) => {
    if (restriction.length === 0) {
      return {
        matchesAll: false,
        matchesNothing: true,
        allowsCoreTool: () => false,
        allowsTool: () => false,
      };
    }
    if (restriction.some((entry) => normalizeToolPolicyName(entry) === "*")) {
      return {
        matchesAll: true,
        matchesNothing: false,
        allowsCoreTool: () => true,
        allowsTool: () => true,
      };
    }
    const expandedCore = expandShippedCoreToolPolicyNames([...restriction]) ?? [];
    const expandedEntries = new Set(expandedCore);
    const expandedGroups = expandToolGroups(expandedCore);
    // Non-empty allowlists whose entries normalize to blank compile to empty globs,
    // which `createToolPolicyMatcher` treats as allow-all.
    if (expandedGroups.length === 0 || expandedGroups.includes("*")) {
      return {
        matchesAll: true,
        matchesNothing: false,
        allowsCoreTool: () => true,
        allowsTool: () => true,
      };
    }
    const matcher = createRuntimeToolMatcher(expandedCore);
    return {
      matchesAll: false,
      matchesNothing: false,
      allowsCoreTool: (toolName: string) => matcher(toolName),
      allowsTool: (pluginId: string, toolName: string, options?: { pluginIdTrusted?: boolean }) => {
        if (expandedEntries.has("group:plugins")) {
          return true;
        }
        const normalizedPluginId = pluginId.trim().toLowerCase();
        if (
          options?.pluginIdTrusted !== false &&
          normalizedPluginId &&
          expandedEntries.has(normalizedPluginId)
        ) {
          return true;
        }
        return matcher(toolName);
      },
    };
  });
  const isEmpty = compiled.some((restriction) => restriction.matchesNothing);
  const isNarrowing = isEmpty || compiled.some((restriction) => !restriction.matchesAll);
  const allowsCoreTool = (toolName: string) =>
    !isEmpty &&
    compiled.every((restriction) => restriction.matchesAll || restriction.allowsCoreTool(toolName));
  const coreCompanionTools = isEmpty
    ? new Set<string>()
    : collectCoreToolAvailabilityCompanions(allowsCoreTool);
  return {
    isEmpty,
    isNarrowing,
    allowsCoreTool,
    isCoreCompanionTool: (toolName) => coreCompanionTools.has(normalizeToolPolicyName(toolName)),
    allowsTool: (pluginId, toolName, options) =>
      !isEmpty &&
      compiled.every(
        (restriction) =>
          restriction.matchesAll || restriction.allowsTool(pluginId, toolName, options),
      ),
    hasExtraPolicyWitnessTarget,
    matchesPolicyGroupWitnessPluginId,
  };
}
