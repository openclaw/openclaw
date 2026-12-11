import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import {
  normalizeTrimmedStringList,
  uniqueStrings,
} from "@openclaw/normalization-core/string-normalization";
import { sanitizeServerName, TOOL_NAME_SEPARATOR } from "./agent-bundle-mcp-names.js";
import { IMPLICIT_ALLOW_ALL_FROM_ALSO_ALLOW } from "./sandbox-tool-policy.js";
import { toolPolicyNames } from "./tool-operation-identity.js";
import {
  attachToolAllowlistIntersection,
  expandToolGroups,
  attachToolExecutionAllowlist,
  isToolExecutionAllowlist,
  normalizeToolList,
  normalizeToolPolicyName,
  readToolAllowlistIntersection,
} from "./tool-policy-shared.js";
export {
  attachToolAllowlistIntersection,
  attachToolExecutionAllowlist,
  isToolExecutionAllowlist,
  couldNormalizeToolNamePrefixToAllowedTool,
  expandToolGroups,
  normalizeToolList,
  normalizeToolPolicyName,
  readToolAllowlistIntersection,
  resolveToolProfilePolicy,
} from "./tool-policy-shared.js";

/** Tool allow/deny policy shape accepted by agent and sandbox config. */
export type ToolPolicyLike = {
  allow?: string[];
  deny?: string[];
  [IMPLICIT_ALLOW_ALL_FROM_ALSO_ALLOW]?: true;
};

/** Plugin-owned tool group expansion state. */
export type PluginToolGroups = {
  all: string[];
  /** Claimed owners still match deny entries. */
  byPlugin: Map<string, string[]>;
  /** Only verified owners can grant plugin-scoped access. */
  allowByPlugin: Map<string, string[]>;
};

/** Analysis of an allowlist after matching core and plugin tool ids. */
type AllowlistResolution = {
  unknownAllowlist: string[];
};

export type DeclaredToolAllowlistContext = {
  pluginToolNames?: Iterable<string>;
  pluginIds?: Iterable<string>;
  mcpServerNames?: Iterable<string>;
};

/** Synthetic allowlist entry that means "use default plugin tools". */
export const DEFAULT_PLUGIN_TOOLS_ALLOWLIST_ENTRY = "__openclaw_default_plugin_tools__";

const SHIPPED_PLUGIN_POLICY_FAMILY_CORE_TOOLS = new Map<string, readonly string[]>([
  // `canvas` is a shipped operator policy family. Keep promoted `show_widget`
  // in that family so existing allow/deny configs retain their old surface.
  ["canvas", ["show_widget"]],
]);

const SHIPPED_CORE_POLICY_RENAMES = new Map<string, string>([
  // Mirror the shipped plugin-family mapping above without renaming runtime events:
  // old update_plan allow/deny entries now govern the replacement progress_card tool.
  ["update_plan", "progress_card"],
]);

/** Expands shipped policy names into their current tool families. */
export function expandShippedCoreToolPolicyNames(list: string[] | undefined): string[] | undefined {
  if (!list) {
    return undefined;
  }
  const expandNames = (entries: string[]) =>
    isToolExecutionAllowlist(entries)
      ? entries
      : uniqueStrings(
          entries.flatMap((entry) => {
            const normalized = normalizeToolPolicyName(entry);
            return [
              SHIPPED_CORE_POLICY_RENAMES.get(normalized) ?? normalized,
              ...(SHIPPED_PLUGIN_POLICY_FAMILY_CORE_TOOLS.get(normalized) ?? []),
            ];
          }),
        );
  const expanded = expandNames(list);
  const restrictions = readToolAllowlistIntersection(list);
  return restrictions
    ? attachToolAllowlistIntersection(expanded, restrictions.map(expandNames))
    : expanded;
}

/** Returns true when an allow policy is narrower than all/default plugin tools. */
export function hasRestrictiveAllowPolicy(policy?: { allow?: string[] }): boolean {
  if (!policy?.allow) {
    return false;
  }
  if (isToolExecutionAllowlist(policy.allow)) {
    return true;
  }
  const restrictions = readToolAllowlistIntersection(policy.allow);
  if (restrictions) {
    return restrictions.some((allow) => allow.length === 0 || hasRestrictiveAllowPolicy({ allow }));
  }
  const normalizedAllow = policy.allow.map((entry) => normalizeToolPolicyName(entry));
  // A wildcard remains allow-all when additive entries are present. Treating
  // those extras as restrictive would unnecessarily cap delegated sessions.
  if (normalizedAllow.includes("*")) {
    return false;
  }
  return normalizedAllow.some(
    (entry) => Boolean(entry) && entry !== DEFAULT_PLUGIN_TOOLS_ALLOWLIST_ENTRY,
  );
}

/** Returns whether a policy removes at least one tool from the default surface. */
export function toolPolicyRestrictsTools(policy?: ToolPolicyLike): boolean {
  if (!policy) {
    return false;
  }
  if (isToolExecutionAllowlist(policy.allow) || expandToolGroups(policy.deny).length > 0) {
    return true;
  }
  const restrictions = policy.allow && readToolAllowlistIntersection(policy.allow);
  return restrictions
    ? restrictions.some((allow) => allow.length === 0 || toolPolicyRestrictsTools({ allow }))
    : Boolean(policy.allow?.length) && !expandToolGroups(policy.allow).includes("*");
}

/** Replaces an allowlist with the normalized names of an effective tool array. */
export function replaceWithEffectiveToolAllowlist(
  target: string[],
  tools: ReadonlyArray<{ name: string }>,
): void {
  target.length = 0;
  for (const name of uniqueStrings(normalizeToolList(tools.flatMap(toolPolicyNames)))) {
    target.push(name);
  }
}

export function collectExplicitAllowlist(policies: Array<ToolPolicyLike | undefined>): string[] {
  const entries: string[] = [];
  for (const policy of policies) {
    if (!policy?.allow) {
      continue;
    }
    for (const value of readToolAllowlistIntersection(policy.allow)?.flat() ?? policy.allow) {
      const trimmed = value.trim();
      if (trimmed === "*" && policy[IMPLICIT_ALLOW_ALL_FROM_ALSO_ALLOW] === true) {
        // alsoAllow implicitly injects "*" for sandbox compatibility; do not
        // report that implicit wildcard as an explicit operator allow entry.
        continue;
      }
      if (trimmed) {
        entries.push(trimmed);
      }
    }
    if (policy[IMPLICIT_ALLOW_ALL_FROM_ALSO_ALLOW] === true) {
      entries.push(DEFAULT_PLUGIN_TOOLS_ALLOWLIST_ENTRY);
    }
  }
  return uniqueStrings(entries);
}

export function collectExplicitDenylist(policies: Array<ToolPolicyLike | undefined>): string[] {
  return policies.flatMap((policy) => normalizeTrimmedStringList(policy?.deny));
}

export function buildPluginToolGroups<T extends { name: string }>(params: {
  tools: T[];
  toolMeta: (tool: T) => { pluginId: string; ownerUnverified?: boolean } | undefined;
}): PluginToolGroups {
  const all: string[] = [];
  const byPlugin = new Map<string, string[]>();
  const allowByPlugin = new Map<string, string[]>();
  for (const tool of params.tools) {
    const meta = params.toolMeta(tool);
    if (!meta) {
      continue;
    }
    const names = toolPolicyNames(tool).map(normalizeToolPolicyName);
    all.push(...names);
    const pluginId = normalizeOptionalLowercaseString(meta.pluginId);
    if (!pluginId) {
      continue;
    }
    const list = byPlugin.get(pluginId) ?? [];
    list.push(...names);
    byPlugin.set(pluginId, list);
    if (!meta.ownerUnverified) {
      const allowed = allowByPlugin.get(pluginId) ?? [];
      allowed.push(...names);
      allowByPlugin.set(pluginId, allowed);
    }
  }
  return { all, byPlugin, allowByPlugin };
}

/** Expands group:plugins and plugin-id entries into concrete plugin tool names. */
function expandPluginGroups(
  list: string[] | undefined,
  groups: PluginToolGroups,
  mode: "allow" | "deny",
): string[] | undefined {
  if (isToolExecutionAllowlist(list)) {
    return list;
  }
  const renamed = expandShippedCoreToolPolicyNames(list);
  if (!renamed || renamed.length === 0) {
    return renamed;
  }
  const expanded: string[] = [];
  const byPlugin = mode === "allow" ? groups.allowByPlugin : groups.byPlugin;
  for (const entry of renamed) {
    const tools = entry === "group:plugins" ? groups.all : byPlugin.get(entry);
    expanded.push(...(tools?.length ? tools : [entry]));
  }
  return uniqueStrings(expanded);
}

/** Expands plugin groups in a policy while preserving undefined policies. */
export function expandPolicyWithPluginGroups(
  policy: ToolPolicyLike | undefined,
  groups: PluginToolGroups,
): ToolPolicyLike | undefined {
  if (!policy) {
    return undefined;
  }
  const allow = expandPluginGroups(policy.allow, groups, "allow");
  const restrictions = policy.allow && readToolAllowlistIntersection(policy.allow);
  return {
    allow:
      allow && restrictions
        ? attachToolAllowlistIntersection(
            allow,
            restrictions.map(
              (restriction) => expandPluginGroups(restriction, groups, "allow") ?? [],
            ),
          )
        : allow,
    deny: expandPluginGroups(policy.deny, groups, "deny"),
  };
}

function buildDeclaredMcpToolPrefixes(serverNames?: Iterable<string>): Set<string> {
  const prefixes = new Set<string>();
  const usedNames = new Set<string>();
  for (const serverName of serverNames ?? []) {
    const safeName = sanitizeServerName(serverName, usedNames);
    const prefix = normalizeToolPolicyName(safeName + TOOL_NAME_SEPARATOR);
    if (prefix) {
      prefixes.add(prefix);
    }
  }
  return prefixes;
}

function isDeclaredMcpAllowlistEntry(entry: string, prefixes: Set<string>): boolean {
  if (prefixes.size === 0) {
    return false;
  }
  if (entry === "bundle-mcp") {
    return true;
  }
  for (const prefix of prefixes) {
    if (entry.length > prefix.length && entry.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

/** Finds allowlist entries that match neither core nor declared plugin tools. */
export function analyzeAllowlistByToolType(
  policy: ToolPolicyLike | undefined,
  groups: PluginToolGroups,
  coreTools: Set<string>,
  declaredTools?: DeclaredToolAllowlistContext,
): AllowlistResolution {
  if (!policy?.allow || policy.allow.length === 0) {
    return { unknownAllowlist: [] };
  }
  const normalized = expandShippedCoreToolPolicyNames(policy.allow)?.filter(Boolean) ?? [];
  if (normalized.length === 0) {
    return { unknownAllowlist: [] };
  }
  const pluginIds = new Set(groups.byPlugin.keys());
  for (const value of declaredTools?.pluginIds ?? []) {
    const pluginId = normalizeOptionalLowercaseString(value);
    if (pluginId) {
      pluginIds.add(pluginId);
    }
  }
  const pluginTools = new Set(groups.all);
  for (const value of declaredTools?.pluginToolNames ?? []) {
    const toolName = normalizeToolPolicyName(value);
    if (toolName) {
      pluginTools.add(toolName);
    }
  }
  const mcpToolPrefixes = buildDeclaredMcpToolPrefixes(declaredTools?.mcpServerNames);
  const unknownAllowlist: string[] = [];
  for (const entry of normalized) {
    if (entry === "*") {
      continue;
    }
    const isPluginEntry =
      entry === "group:plugins" ||
      pluginIds.has(entry) ||
      pluginTools.has(entry) ||
      isDeclaredMcpAllowlistEntry(entry, mcpToolPrefixes);
    const expanded = expandToolGroups([entry]);
    const isCoreEntry = expanded.some((tool) => coreTools.has(tool));
    if (!isCoreEntry && !isPluginEntry) {
      unknownAllowlist.push(entry);
    }
  }
  return {
    unknownAllowlist: uniqueStrings(unknownAllowlist),
  };
}

export function mergeAlsoAllowPolicy<TPolicy extends { allow?: string[] }>(
  policy: TPolicy | undefined,
  alsoAllow?: readonly string[] | "source-bound-message",
): TPolicy | undefined {
  const additions = alsoAllow === "source-bound-message" ? ["message"] : alsoAllow;
  if (!policy?.allow?.length || !additions?.length) {
    return policy;
  }
  const extend = (allow: string[]) => {
    if (isToolExecutionAllowlist(allow)) {
      return alsoAllow === "source-bound-message"
        ? attachToolExecutionAllowlist(uniqueStrings([...allow, "message"]))
        : allow;
    }
    return uniqueStrings([...allow, ...additions]);
  };
  const allow = extend(policy.allow);
  const restrictions = readToolAllowlistIntersection(policy.allow);
  return {
    ...policy,
    allow: restrictions
      ? attachToolAllowlistIntersection(
          allow,
          restrictions.map((restriction) => (restriction.length ? extend(restriction) : [])),
        )
      : allow,
  };
}
