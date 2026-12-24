import type {
  CodexAppServerConnectionClass,
  CodexDynamicToolsLoading,
  CodexPluginConfig,
} from "./config-contracts.js";

const CODEX_NATIVE_TOOLS = new Map<string, "workspace" | "shell" | "always">([
  ["read", "workspace"],
  ["write", "workspace"],
  ["edit", "workspace"],
  ["apply_patch", "workspace"],
  ["exec", "shell"],
  ["process", "shell"],
  ["update_plan", "always"],
  ["tool_call", "always"],
  ["dispatch_action", "always"],
  ["tool_describe", "always"],
  ["tool_search", "always"],
]);

const DYNAMIC_TOOL_NAME_ALIASES: Record<string, string> = {
  bash: "exec",
  "apply-patch": "apply_patch",
};

type CodexDynamicToolProfileEnv = {
  OPENCLAW_BUILD_PRIVATE_QA?: string;
  OPENCLAW_QA_FORCE_RUNTIME?: string;
};

export function normalizeCodexDynamicToolName(name: string): string {
  const normalized = name.trim().toLowerCase();
  return DYNAMIC_TOOL_NAME_ALIASES[normalized] ?? normalized;
}

export function isSystemAgentOnlyCodexDynamicToolAllowlist(
  toolsAllow: readonly string[] | undefined,
): boolean {
  return (
    toolsAllow?.length === 1 && normalizeCodexDynamicToolName(toolsAllow[0] ?? "") === "openclaw"
  );
}

export function isMessageOnlyCodexSourceReply(params: {
  toolsAllow?: readonly string[];
  sourceReplyDeliveryMode?: string;
}): boolean {
  return (
    params.sourceReplyDeliveryMode === "message_tool_only" &&
    params.toolsAllow?.length === 1 &&
    normalizeCodexDynamicToolName(params.toolsAllow[0] ?? "") === "message"
  );
}

export function isForcedPrivateQaCodexRuntime(
  env: CodexDynamicToolProfileEnv = process.env,
): boolean {
  return (
    env.OPENCLAW_BUILD_PRIVATE_QA === "1" &&
    env.OPENCLAW_QA_FORCE_RUNTIME?.trim().toLowerCase() === "codex"
  );
}

export function resolveCodexDynamicToolsLoading(
  config: Pick<CodexPluginConfig, "codexDynamicToolsLoading">,
  env: CodexDynamicToolProfileEnv = process.env,
): CodexDynamicToolsLoading {
  return isForcedPrivateQaCodexRuntime(env)
    ? "direct"
    : (config.codexDynamicToolsLoading ?? "searchable");
}

function shouldDisableCodexToolSearchForModel(modelId: string | undefined): boolean {
  return modelId?.trim().toLowerCase().split("/").at(-1) === "gpt-5.4-nano";
}

export type CodexDynamicToolPlacement =
  | CodexDynamicToolsLoading
  | { deferredNames: ReadonlySet<string> };

export function resolveCodexDynamicToolsLoadingForRuntime(
  config: Pick<CodexPluginConfig, "codexDynamicToolsLoading">,
  modelId: string | undefined,
  options: {
    connectionClass?: CodexAppServerConnectionClass;
    nativeToolSurfaceEnabled?: boolean;
    searchableMcpTools?: readonly { name: string }[];
  } = {},
): CodexDynamicToolPlacement {
  if (
    resolveCodexDynamicToolsLoading(config) === "direct" ||
    shouldDisableCodexToolSearchForModel(modelId) ||
    options.connectionClass === "remote"
  ) {
    return "direct";
  }
  if (options.nativeToolSurfaceEnabled === false) {
    return options.searchableMcpTools
      ? { deferredNames: new Set(options.searchableMcpTools.map((tool) => tool.name)) }
      : "direct";
  }
  return "searchable";
}

export function codexDynamicToolExclusions(
  config: Pick<CodexPluginConfig, "codexDynamicToolsExclude">,
  options: {
    disabledNativeSurface?: { preserveShell: boolean };
  } = {},
): Set<string> {
  const { disabledNativeSurface } = options;
  const excludes = new Set<string>();
  const privateQa = isForcedPrivateQaCodexRuntime();
  for (const [name, replacement] of CODEX_NATIVE_TOOLS) {
    if (privateQa) {
      if (name === "apply_patch") {
        excludes.add(name);
      }
      continue;
    }
    if (
      (replacement === "workspace" && disabledNativeSurface) ||
      (replacement === "shell" && disabledNativeSurface?.preserveShell)
    ) {
      continue;
    }
    excludes.add(name);
  }
  for (const name of config.codexDynamicToolsExclude ?? []) {
    const trimmed = normalizeCodexDynamicToolName(name);
    if (trimmed) {
      excludes.add(trimmed);
    }
  }
  return excludes;
}
