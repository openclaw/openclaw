export const CODEX_NATIVE_TOOL_REQUIREMENTS = [
  "exec",
  "process",
  "read",
  "write",
  "edit",
  "apply_patch",
] as const;

const SCHEDULED_HOSTED_APPS_DENY = "_openclaw_scheduled_hosted_apps";

const CODEX_NATIVE_GOAL_DENY_NAMES = ["get_goal", "create_goal", "update_goal"] as const;

const CODEX_SAFE_DENY_NATIVE_FEATURES: ReadonlyMap<string, readonly string[]> = new Map<
  string,
  readonly string[]
>([
  ["image_generate", ["image_generation"]],
  ...CODEX_NATIVE_GOAL_DENY_NAMES.map((name): [string, readonly string[]] => [name, ["goals"]]),
  ["plugins", ["tool_suggest", "recommended_plugins"]],
  ["ask_user", ["default_mode_request_user_input"]],
  ["web_search", ["standalone_web_search", "web_search_cached", "web_search_request"]],
]);

export function deniesCodexHostedApps(params: {
  trigger?: string;
  scheduledRuntimeAuthority?: unknown;
  pluginHarnessToolPolicySafeDeniedTools?: readonly string[];
}): boolean {
  return (
    (params.trigger === "cron" && !params.scheduledRuntimeAuthority) ||
    params.pluginHarnessToolPolicySafeDeniedTools?.includes(SCHEDULED_HOSTED_APPS_DENY) === true
  );
}

export function deniesCodexNativeWebSearch(
  safeDeniedTools: readonly string[] | undefined,
): boolean {
  return safeDeniedTools?.includes("web_search") === true;
}

export function deniesCodexNativeAskUser(safeDeniedTools: readonly string[] | undefined): boolean {
  return safeDeniedTools?.includes("ask_user") === true;
}

export function buildCodexSafeDenyThreadConfigPatch(
  safeDeniedTools: readonly string[] | undefined,
): Record<string, boolean | string> | undefined {
  if (!safeDeniedTools?.length) {
    return undefined;
  }
  const patch: Record<string, boolean | string> = {};
  if (safeDeniedTools.includes("image_generate")) {
    patch["features.image_generation"] = false;
  }
  if (deniesCodexNativeAskUser(safeDeniedTools)) {
    patch["features.default_mode_request_user_input"] = false;
    patch["tools.experimental_request_user_input.enabled"] = false;
  }
  if (deniesCodexNativeWebSearch(safeDeniedTools)) {
    patch.web_search = "disabled";
    patch["features.standalone_web_search"] = false;
    patch["features.web_search_cached"] = false;
    patch["features.web_search_request"] = false;
  }
  return Object.keys(patch).length > 0 ? patch : undefined;
}

export function collectCodexSafeDenyRequiredDisabledFeatures(
  safeDeniedTools: readonly string[] | undefined,
): string[] {
  return [
    ...new Set(safeDeniedTools?.flatMap((name) => CODEX_SAFE_DENY_NATIVE_FEATURES.get(name) ?? [])),
  ];
}

export const CODEX_TOOL_POLICY_SAFE_DENY_NAMES = [
  SCHEDULED_HOSTED_APPS_DENY,
  "web_search",
  "web_fetch",
  "x_search",
  "code_execution",
  "memory_search",
  "memory_get",
  "intent",
  "memory_forget",
  "memory_recall",
  "memory_store",
  "wiki_apply",
  "wiki_get",
  "wiki_lint",
  "wiki_search",
  "wiki_status",
  "dashboard",
  "canvas",
  "show_widget",
  "screen",
  "theme",
  "terminal",
  "portal",
  "message",
  "automations",
  "gateway",
  "nodes",
  "mobile_ui",
  "presence",
  "computer",
  "plugins",
  "agents_list",
  "openclaw",
  "secrets",
  "github_identity_status",
  "github_publish",
  "suggest_task",
  "dismiss_task",
  "session_status",
  "progress_card",
  "ask_user",
  "skill_workshop",
  "skill_library",
  ...CODEX_NATIVE_GOAL_DENY_NAMES,
  "image_generate",
  "music_generate",
  "video_generate",
  "tts",
  "agents_wait",
  "sessions",
  "sessions_send",
  "sessions_list",
  "sessions_history",
  "sessions_search",
  "sessions_spawn",
  "sessions_yield",
  "subagents",
  "conversations_list",
  "conversations_send",
  "conversations_turn",
] as const;
