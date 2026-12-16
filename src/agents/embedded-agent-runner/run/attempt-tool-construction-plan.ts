import { normalizeLowercaseStringOrEmpty as normalizeConcreteToolName } from "@openclaw/normalization-core/string-coerce";
import { type ToolGrant, isExactToolGrant, toolGrantNames } from "../../../shared/tool-grant.js";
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
import { copyToolGrant } from "../../tool-policy-shared.js";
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
  return normalized === "bundle-mcp" || normalized.includes(TOOL_NAME_SEPARATOR);
}

function hasWildcardToolAllowlist(toolsAllow: readonly string[]): boolean {
  return toolsAllow.some((entry) => normalizeToolPolicyName(entry) === "*");
}

export function applyEmbeddedAttemptToolsAllow<T extends { name: string }>(
  tools: T[],
  toolsAllow?: ToolGrant,
  options?: {
    toolMeta?: (tool: T) => { pluginId: string } | undefined;
    toolAliases?: (tool: T) => readonly string[];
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
    return copyToolGrant(toolsAllow);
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
    ? toolsAllow.allow.map(normalizeConcreteToolName)
    : normalizeToolList(expandToolGroups(expandShippedCoreToolPolicyNames(constructionEntries)));
  const constructionMatchers = (restrictions ?? [toolsAllow]).map((restriction) =>
    createRuntimeToolMatcher(
      isExactToolGrant(restriction) ? restriction : expandShippedCoreToolPolicyNames(restriction),
      false,
    ),
  );
  const coreFamilies = new Set<CoreToolFactoryFamily>(
    listCoreToolFactoryDescriptors()
      .filter(({ name }) => constructionMatchers.every((matches) => matches(name)))
      .map(({ family }) => family),
  );
  const includePluginTools = normalized.some(
    (name) => !resolveCoreToolFactoryFamily(name) && name !== "bundle-mcp",
  );

  return {
    includeBaseCodingTools: coreFamilies.has("base-coding"),
    includeShellTools: coreFamilies.has("shell"),
    includeChannelTools: includePluginTools,
    includeOpenClawTools: coreFamilies.has("openclaw"),
    includePluginTools,
  };
}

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

export function resolveEmbeddedAttemptToolConstructionPlan<Options extends ConstructionOptions>(
  params: Options,
): ConstructionPlan<
  Options extends ConstructionOptions & { toolsAllow?: string[] } ? string[] : ToolGrant
>;
export function resolveEmbeddedAttemptToolConstructionPlan(
  params: ConstructionOptions & { toolsAllow?: string[] },
): ConstructionPlan<string[]>;
export function resolveEmbeddedAttemptToolConstructionPlan(
  params: ConstructionOptions,
): ConstructionPlan<ToolGrant> {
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
  matchesConcreteName: (name: string) => boolean,
  matchesAllowlist: (normalizedToolNames: string[]) => boolean,
): boolean {
  if (!params.toolsEnabled || params.disableTools === true) {
    return false;
  }
  if (!params.toolsAllow) {
    return true;
  }
  if (isExactToolGrant(params.toolsAllow)) {
    return params.toolsAllow.allow.some((entry) => {
      const name = normalizeConcreteToolName(entry);
      return !name.includes("*") && matchesConcreteName(name);
    });
  }
  const restrictions = readToolAllowlistIntersection(params.toolsAllow) ?? [params.toolsAllow];
  return restrictions.every(
    (allow) =>
      allow.length > 0 &&
      (hasWildcardToolAllowlist(allow) || matchesAllowlist(allow.map(normalizeToolPolicyName))),
  );
}

export function shouldCreateBundleMcpRuntimeForAttempt(
  params: BundleRuntimeParams & { resolveConfiguredMcpNamespaces?: () => string[] },
): boolean {
  let namespaces: string[] | undefined;
  return shouldCreateBundleRuntimeForAttempt(
    params,
    (name) => {
      if (!name.includes(TOOL_NAME_SEPARATOR)) {
        return false;
      }
      if (!params.resolveConfiguredMcpNamespaces) {
        return true;
      }
      namespaces ??= params.resolveConfiguredMcpNamespaces();
      return namespaces.some(
        (prefix) => name.length > prefix.length && name.startsWith(prefix.toLowerCase()),
      );
    },
    (names) => {
      if (names.some((name) => isBundleMcpAllowlistName(name) || name === "group:plugins")) {
        return true;
      }
      const globs = names.filter((name) => name.includes("*"));
      return (
        globs.length > 0 &&
        (params.resolveConfiguredMcpNamespaces?.() ?? []).some((namespace) =>
          globs.some((glob) => mayMatchGlobWithPrefix(glob, namespace.toLowerCase())),
        )
      );
    },
  );
}

export function shouldCreateBundleLspRuntimeForAttempt(params: BundleRuntimeParams): boolean {
  return shouldCreateBundleRuntimeForAttempt(
    params,
    (name) => name.startsWith("lsp_"),
    (names) =>
      names.some(
        (name) =>
          name === "bundle-lsp" ||
          name === "group:plugins" ||
          name.startsWith("lsp_") ||
          mayMatchGlobWithPrefix(name, "lsp_"),
      ),
  );
}
