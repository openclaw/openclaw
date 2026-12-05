import { TOOL_NAME_SEPARATOR } from "../../agent-bundle-mcp-names.js";
import {
  gateAgentToolExecution,
  isAgentToolExecutionAvailable,
  markAgentToolExecutionUnavailable,
} from "../../agent-tool-availability.js";
import { copyAgentToolMetadata } from "../../agent-tool-metadata.js";
import type { AnyAgentTool } from "../../agent-tools.types.js";
import { mayMatchGlobWithPrefix } from "../../glob-pattern.js";
import {
  type CoreToolFactoryFamily,
  type OpenClawCodingToolConstructionPlan,
  listCoreToolFactoryDescriptors,
  resolveCoreToolFactoryFamily,
} from "../../tool-catalog.js";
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
  toolsAllow?: string[],
  options?: {
    toolMeta?: (tool: T) => { pluginId: string } | undefined;
    toolAliases?: (tool: T) => readonly string[];
  },
): T[] {
  if (!toolsAllow) {
    return tools;
  }
  const restrictions = readToolAllowlistIntersection(toolsAllow) ?? [toolsAllow];
  return restrictions.reduce<T[]>((currentTools, restriction) => {
    if (restriction.length === 0) {
      return [];
    }
    if (hasWildcardToolAllowlist(restriction)) {
      return currentTools;
    }
    if (currentTools.length === 0) {
      return [];
    }
    const pluginGroups = options?.toolMeta
      ? buildPluginToolGroups({ tools: currentTools, toolMeta: options.toolMeta })
      : undefined;
    const policy = pluginGroups
      ? expandPolicyWithPluginGroups({ allow: restriction }, pluginGroups)
      : { allow: expandShippedCoreToolPolicyNames(restriction) };
    const matches = createRuntimeToolMatcher(policy?.allow);
    return currentTools.filter(
      (tool) => matches(tool.name) || options?.toolAliases?.(tool).some(matches),
    );
  }, tools);
}

/**
 * A session lists one tool set: what a run allowlist omits stays listed and refuses its
 * calls. A tool another owner already refused keeps that refusal and its metadata.
 */
export function gateEmbeddedAttemptToolsAllow<T extends AnyAgentTool>(
  tools: T[],
  toolsAllow?: string[],
  options?: { toolMeta?: (tool: T) => { pluginId: string } | undefined },
): T[] {
  if (!toolsAllow) {
    return tools;
  }
  const allowed = new Set(applyEmbeddedAttemptToolsAllow(tools, toolsAllow, options));
  return tools.map((tool) => {
    if (allowed.has(tool) || !isAgentToolExecutionAvailable(tool)) {
      return tool;
    }
    const gated = gateAgentToolExecution(
      tool,
      `${tool.name} is outside the tools this run allows. Do not retry ${tool.name}.`,
    );
    // Plugin and MCP ownership keep the catalog id; copying it also copies availability, so re-mark.
    return markAgentToolExecutionUnavailable(copyAgentToolMetadata(tool, gated));
  });
}

/**
 * Adds host-required tools to a narrowed runtime allowlist. Wildcard and
 * undefined allowlists already cover every required tool.
 */
export function mergeForcedEmbeddedAttemptToolsAllow(
  toolsAllow: readonly string[] | undefined,
  params: { forceMessageTool?: boolean; forceToolNames?: readonly string[] },
): string[] | undefined {
  if (toolsAllow === undefined) {
    return undefined;
  }
  const required = [
    ...(params.forceMessageTool ? ["message"] : []),
    ...(params.forceToolNames ?? []),
  ];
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
  toolsAllow?: string[],
): OpenClawCodingToolConstructionPlan {
  if (!toolsAllow) {
    return createUniformCodingToolConstructionPlan(true);
  }
  const restrictions = readToolAllowlistIntersection(toolsAllow);
  if (!restrictions && toolsAllow.length === 0) {
    return createUniformCodingToolConstructionPlan(false);
  }
  if (!restrictions && hasWildcardToolAllowlist(toolsAllow)) {
    return createUniformCodingToolConstructionPlan(true);
  }
  const constructionEntries = restrictions?.flat() ?? toolsAllow;
  const expanded = expandToolGroups(expandShippedCoreToolPolicyNames(constructionEntries));
  const normalized = normalizeToolList(expanded);
  // Construction must not select a shell factory only through write -> apply_patch.
  const constructionMatchers = (restrictions ?? [toolsAllow]).map((restriction) =>
    createRuntimeToolMatcher(expandShippedCoreToolPolicyNames(restriction), false),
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
export function resolveEmbeddedAttemptToolConstructionPlan(params: {
  disableTools?: boolean;
  isRawModelRun?: boolean;
  toolsEnabled?: boolean;
  toolsAllow?: string[];
  forceMessageTool?: boolean;
}): {
  constructTools: boolean;
  includeCoreTools: boolean;
  runtimeToolAllowlist?: string[];
  codingToolConstructionPlan: OpenClawCodingToolConstructionPlan;
} {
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
  toolsAllow?: string[];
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
