import { normalizeLowercaseStringOrEmpty as normalizeConcreteToolName } from "@openclaw/normalization-core/string-coerce";
import {
  createExactToolMatcher,
  exactToolGrant,
  isExactToolGrant,
  type ToolGrant,
} from "../../../shared/tool-grant.js";
import { TOOL_NAME_SEPARATOR } from "../../agent-bundle-mcp-names.js";
import { resolveCoreToolFactoryFamily } from "../../tool-catalog.js";
import { restrictToolOperations } from "../../tool-operation-policy.js";
import {
  applyEmbeddedAttemptToolsAllow,
  resolveEmbeddedAttemptToolConstructionPlan,
  shouldCreateBundleLspRuntimeForAttempt as shouldCreateLspForPolicy,
  shouldCreateBundleMcpRuntimeForAttempt as shouldCreateMcpForPolicy,
} from "./attempt-tool-construction-plan.js";

export function applyEmbeddedToolGrant<T extends { name: string }>(
  tools: T[],
  grant?: ToolGrant,
  options?: Parameters<typeof applyEmbeddedAttemptToolsAllow<T>>[2],
): T[] {
  if (!isExactToolGrant(grant)) {
    return applyEmbeddedAttemptToolsAllow(tools, grant, options);
  }
  const matches = createExactToolMatcher(grant);
  return tools.flatMap(
    (tool) => restrictToolOperations(tool, matches) ?? options?.onDenied?.(tool) ?? [],
  );
}

type HostParams<T> = Omit<T, "toolsAllow"> & { toolsAllow?: ToolGrant };

export function resolveHostToolConstructionPlan({
  toolsAllow,
  ...params
}: HostParams<Parameters<typeof resolveEmbeddedAttemptToolConstructionPlan>[0]>) {
  if (!isExactToolGrant(toolsAllow)) {
    return resolveEmbeddedAttemptToolConstructionPlan({ ...params, toolsAllow });
  }
  if (params.disableTools || params.isRawModelRun || params.toolsEnabled === false) {
    return resolveEmbeddedAttemptToolConstructionPlan(params);
  }
  const names = toolsAllow.allow.map(normalizeConcreteToolName).filter(Boolean);
  const families = new Set(
    names.filter((name) => name !== "bundle-mcp").map(resolveCoreToolFactoryFamily),
  );
  const includePluginTools = families.has(undefined);
  const includeCoreTools =
    families.has("base-coding") || families.has("shell") || families.has("openclaw");
  return {
    constructTools: includeCoreTools || includePluginTools,
    includeCoreTools,
    runtimeToolAllowlist: exactToolGrant([...toolsAllow.allow]),
    codingToolConstructionPlan: {
      includeBaseCodingTools: families.has("base-coding"),
      includeShellTools: families.has("shell"),
      includeChannelTools: includePluginTools,
      includeOpenClawTools: families.has("openclaw"),
      includePluginTools,
    },
  };
}

function hasConcreteTool(names: readonly string[], matches: (name: string) => boolean) {
  return names.some((entry) => {
    const name = normalizeConcreteToolName(entry);
    return !name.includes("*") && matches(name);
  });
}

export function shouldCreateBundleMcpRuntimeForAttempt({
  toolsAllow,
  ...params
}: HostParams<Parameters<typeof shouldCreateMcpForPolicy>[0]>): boolean {
  if (!isExactToolGrant(toolsAllow)) {
    return shouldCreateMcpForPolicy({ ...params, toolsAllow });
  }
  let namespaces: string[] | undefined;
  return (
    params.toolsEnabled &&
    !params.disableTools &&
    hasConcreteTool(toolsAllow.allow, (name) => {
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
    })
  );
}

export function shouldCreateBundleLspRuntimeForAttempt({
  toolsAllow,
  ...params
}: HostParams<Parameters<typeof shouldCreateLspForPolicy>[0]>): boolean {
  return isExactToolGrant(toolsAllow)
    ? params.toolsEnabled &&
        !params.disableTools &&
        hasConcreteTool(toolsAllow.allow, (name) => name.startsWith("lsp_"))
    : shouldCreateLspForPolicy({ ...params, toolsAllow });
}
