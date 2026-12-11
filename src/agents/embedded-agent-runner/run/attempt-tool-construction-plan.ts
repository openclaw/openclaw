import {
  type ToolGrant,
  isExactToolGrant,
  exactToolGrant,
  toolGrantNames,
} from "../../../shared/tool-grant.js";
import { TOOL_NAME_SEPARATOR } from "../../agent-bundle-mcp-names.js";
import { mayMatchGlobWithPrefix } from "../../glob-pattern.js";
import {
  type CoreToolFactoryFamily,
  type OpenClawCodingToolConstructionPlan,
  listCoreToolFactoryDescriptors,
  resolveCoreToolFactoryFamily,
} from "../../tool-catalog.js";
import { filterToolEntries } from "../../tool-operation-policy.js";
import { createRuntimeToolMatcher } from "../../tool-policy-match.js";
import {
  attachToolAllowlistIntersection,
  buildPluginToolGroups,
  expandPolicyWithPluginGroups,
  expandShippedCoreToolPolicyNames,
  expandToolGroups,
  normalizeToolList,
  normalizeToolPolicyName,
  readToolAllowlistIntersection,
} from "../../tool-policy.js";

function createUniformCodingToolConstructionPlan(
  include: boolean,
): OpenClawCodingToolConstructionPlan {
  return {
    includeBaseCodingTools: include,
    includeShellTools: include,
    includeChannelTools: include,
    includeOpenClawTools: include,
    includePluginTools: include,
  };
}

function isBundleMcpAllowlistName(normalized: string): boolean {
  // Bundle MCP tools use the synthetic bundle name or `bundle__tool` separator form.
  return normalized === "bundle-mcp" || normalized.includes(TOOL_NAME_SEPARATOR);
}

function hasWildcardToolAllowlist(toolsAllow: readonly string[]): boolean {
  return toolsAllow.some((entry) => normalizeToolPolicyName(entry) === "*");
}

/**
 * Applies a runtime allowlist to a concrete tool list after expanding tool and
 * plugin groups. Undefined allowlists keep all tools; an explicit empty list
 * intentionally disables all runtime tools.
 */
export function applyEmbeddedAttemptToolsAllow<T extends { name: string }>(
  tools: T[],
  toolsAllow?: ToolGrant,
  options?: {
    toolMeta?: (tool: T) => { pluginId: string } | undefined;
    toolAliases?: (tool: T) => readonly string[];
    /** Stable listings may retain a refused definition instead of removing it. */
    onDenied?: (tool: T) => T | undefined;
  },
): T[] {
  if (toolsAllow && options?.onDenied) {
    const allowed = new Map(
      applyEmbeddedToolEntryCap(
        tools.map((tool) => [tool, tool] as const),
        toolsAllow,
        ([, tool]) => tool,
        ([source], tool) => [source, tool] as const,
        options,
      ),
    );
    const { onDenied } = options;
    return tools.flatMap((source) => allowed.get(source) ?? onDenied(source) ?? []);
  }
  return applyEmbeddedToolEntryCap(
    tools,
    toolsAllow,
    (tool) => tool,
    (_entry, tool) => tool,
    options,
  );
}

/** Keep the narrowed executable paired with its catalog identity (names can collide). */
export function applyEmbeddedToolEntryCap<E, T extends { name: string }>(
  entries: E[],
  toolsAllow: ToolGrant | undefined,
  toolOf: (entry: E) => T,
  withTool: (entry: E, tool: T) => E,
  options?: {
    toolMeta?: (tool: T) => { pluginId: string } | undefined;
    toolAliases?: (tool: T) => readonly string[];
  },
): E[] {
  if (!toolsAllow) {
    return entries;
  }
  if (isExactToolGrant(toolsAllow)) {
    return filterToolEntries(entries, toolOf, withTool, createRuntimeToolMatcher(toolsAllow));
  }
  const restrictions = readToolAllowlistIntersection(toolsAllow) ?? [toolsAllow];
  return restrictions.reduce<E[]>((current, restriction) => {
    if (!restriction.length || !current.length) {
      return [];
    }
    if (hasWildcardToolAllowlist(restriction)) {
      return current;
    }
    const pluginGroups = options?.toolMeta
      ? buildPluginToolGroups({ tools: current.map(toolOf), toolMeta: options.toolMeta })
      : undefined;
    const policy = pluginGroups
      ? expandPolicyWithPluginGroups({ allow: restriction }, pluginGroups)
      : { allow: expandShippedCoreToolPolicyNames(restriction) };
    const matches = createRuntimeToolMatcher(policy?.allow);
    return filterToolEntries(current, toolOf, withTool, matches, options?.toolAliases);
  }, entries);
}

type ForcedToolOptions = { forceMessageTool?: boolean; forceToolNames?: readonly string[] };

/**
 * Adds host-required tools to a narrowed runtime allowlist. Wildcard and
 * undefined allowlists already cover every required tool.
 */
export function mergeForcedEmbeddedAttemptToolsAllow(
  toolsAllow: readonly string[] | undefined,
  params: ForcedToolOptions,
): string[] | undefined;
export function mergeForcedEmbeddedAttemptToolsAllow(
  toolsAllow: ToolGrant<readonly string[]> | undefined,
  params: ForcedToolOptions,
): ToolGrant | undefined;
export function mergeForcedEmbeddedAttemptToolsAllow(
  toolsAllow: ToolGrant<readonly string[]> | undefined,
  params: ForcedToolOptions,
): ToolGrant | undefined {
  if (toolsAllow === undefined) {
    return undefined;
  }
  const required = [
    ...(params.forceMessageTool ? ["message"] : []),
    ...(params.forceToolNames ?? []),
  ];
  if (isExactToolGrant(toolsAllow)) {
    return exactToolGrant([...toolsAllow.allow]);
  }
  const merge = (allow: readonly string[]) => {
    const normalized = new Set(allow.map(normalizeToolPolicyName));
    return [
      ...allow,
      ...required.filter((name) => {
        const key = normalizeToolPolicyName(name);
        if (normalized.has("*") || normalized.has(key)) {
          return false;
        }
        normalized.add(key);
        return true;
      }),
    ];
  };
  const restrictions = readToolAllowlistIntersection(toolsAllow);
  const merged = merge(toolsAllow);
  return restrictions ? attachToolAllowlistIntersection(merged, restrictions.map(merge)) : merged;
}

function resolveCodingToolConstructionPlanForAllowlist(
  toolsAllow?: ToolGrant,
): OpenClawCodingToolConstructionPlan {
  if (!toolsAllow) {
    return createUniformCodingToolConstructionPlan(true);
  }
  const restrictions = readToolAllowlistIntersection(toolsAllow);
  if (!restrictions && toolGrantNames(toolsAllow).length === 0) {
    return createUniformCodingToolConstructionPlan(false);
  }
  if (!restrictions && !isExactToolGrant(toolsAllow) && hasWildcardToolAllowlist(toolsAllow)) {
    return createUniformCodingToolConstructionPlan(true);
  }
  const constructionEntries = restrictions?.flat() ?? toolGrantNames(toolsAllow);
  const normalized = isExactToolGrant(toolsAllow)
    ? toolsAllow.allow
    : normalizeToolList(expandToolGroups(expandShippedCoreToolPolicyNames(constructionEntries)));
  // Construction must not select a shell factory only through write -> apply_patch.
  const constructionMatchers = (restrictions ?? [toolsAllow]).map((restriction) =>
    createRuntimeToolMatcher(
      isExactToolGrant(restriction) ? restriction : expandShippedCoreToolPolicyNames(restriction),
      false,
    ),
  );
  // Construct every family containing a tool that the final runtime policy can retain.
  // Otherwise a valid glob can survive filtering after its factory was never run.
  const coreFamilies = new Set<CoreToolFactoryFamily>(
    listCoreToolFactoryDescriptors()
      .filter(({ name }) => constructionMatchers.every((matches) => matches(name)))
      .map(({ family }) => family),
  );
  // Only bundle-mcp is unambiguous; namespaced entries can belong to plugins.
  const includePluginTools = normalized.some(
    (name) => !resolveCoreToolFactoryFamily(name) && name !== "bundle-mcp",
  );

  return {
    includeBaseCodingTools: coreFamilies.has("base-coding"),
    includeShellTools: coreFamilies.has("shell"),
    // Channel delivery tools are constructed through plugin-capable runtime setup.
    includeChannelTools: includePluginTools,
    includeOpenClawTools: coreFamilies.has("openclaw"),
    includePluginTools,
  };
}

/**
 * Decides which tool families need to be constructed for an embedded attempt.
 * This keeps allowlisted plugin/channel tools available without forcing every
 * local core tool factory to run for narrow plugin-only configurations.
 */
type ConstructionOptions = {
  disableTools?: boolean;
  isRawModelRun?: boolean;
  toolsEnabled?: boolean;
  toolsAllow?: ToolGrant;
  forceMessageTool?: boolean;
};

type ConstructionPlan<Grant extends ToolGrant> = {
  constructTools: boolean;
  includeCoreTools: boolean;
  runtimeToolAllowlist?: Grant;
  codingToolConstructionPlan: OpenClawCodingToolConstructionPlan;
};

export function resolveEmbeddedAttemptToolConstructionPlan(
  params: ConstructionOptions & { toolsAllow?: string[] },
): ConstructionPlan<string[]>;
export function resolveEmbeddedAttemptToolConstructionPlan(
  params: ConstructionOptions,
): ConstructionPlan<ToolGrant>;
export function resolveEmbeddedAttemptToolConstructionPlan(
  params: ConstructionOptions,
): ConstructionPlan<ToolGrant> {
  // Model capability is authoritative: forced delivery cannot materialize a
  // tool the selected model cannot call.
  if (
    params.disableTools === true ||
    params.isRawModelRun === true ||
    params.toolsEnabled === false
  ) {
    return {
      constructTools: false,
      includeCoreTools: false,
      codingToolConstructionPlan: createUniformCodingToolConstructionPlan(false),
    };
  }
  const toolsAllow = mergeForcedEmbeddedAttemptToolsAllow(params.toolsAllow, {
    forceMessageTool: params.forceMessageTool,
  });
  const codingToolConstructionPlan = resolveCodingToolConstructionPlanForAllowlist(toolsAllow);
  const includeCoreTools =
    codingToolConstructionPlan.includeBaseCodingTools ||
    codingToolConstructionPlan.includeShellTools ||
    codingToolConstructionPlan.includeOpenClawTools;
  const constructTools =
    includeCoreTools ||
    codingToolConstructionPlan.includeChannelTools ||
    codingToolConstructionPlan.includePluginTools;

  return {
    constructTools,
    includeCoreTools,
    ...(toolsAllow ? { runtimeToolAllowlist: toolsAllow } : {}),
    codingToolConstructionPlan,
  };
}

type BundleRuntimeParams = {
  toolsEnabled: boolean;
  disableTools?: boolean;
  toolsAllow?: ToolGrant;
};

function shouldCreateBundleRuntimeForAttempt(
  params: BundleRuntimeParams,
  matchesAllowlist: (normalizedToolNames: string[]) => boolean,
): boolean {
  if (!params.toolsEnabled || params.disableTools === true) {
    return false;
  }
  if (!params.toolsAllow) {
    return true;
  }
  if (isExactToolGrant(params.toolsAllow)) {
    return matchesAllowlist(params.toolsAllow.allow);
  }
  const restrictions = readToolAllowlistIntersection(params.toolsAllow) ?? [params.toolsAllow];
  return restrictions.every(
    (allow) =>
      allow.length > 0 &&
      (hasWildcardToolAllowlist(allow) || matchesAllowlist(allow.map(normalizeToolPolicyName))),
  );
}

/**
 * Decides whether the bundled MCP runtime is needed for this attempt. Bundle
 * runtime creation follows explicit bundle/plugin names or globs that can reach
 * a configured server namespace. Final tool policy remains authoritative.
 */
export function shouldCreateBundleMcpRuntimeForAttempt(
  params: BundleRuntimeParams & { resolveConfiguredMcpNamespaces?: () => string[] },
): boolean {
  return shouldCreateBundleRuntimeForAttempt(params, (names) => {
    if (names.some((name) => isBundleMcpAllowlistName(name) || name === "group:plugins")) {
      return true;
    }
    // Discovery can start all enabled static servers, even if a later glob
    // constraint matches no tool. Only final full-name policy grants tools.
    const globs = names.filter((name) => name.includes("*"));
    return (
      globs.length > 0 &&
      (params.resolveConfiguredMcpNamespaces?.() ?? []).some((namespace) =>
        globs.some((glob) => mayMatchGlobWithPrefix(glob, namespace.toLowerCase())),
      )
    );
  });
}

export function shouldCreateBundleLspRuntimeForAttempt(params: BundleRuntimeParams): boolean {
  return shouldCreateBundleRuntimeForAttempt(params, (names) =>
    names.some(
      (name) =>
        name === "bundle-lsp" ||
        name === "group:plugins" ||
        name.startsWith("lsp_") ||
        mayMatchGlobWithPrefix(name, "lsp_"),
    ),
  );
}
