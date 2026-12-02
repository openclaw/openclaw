/** Capabilities exposed together by Codex native code mode. */
export const CODEX_NATIVE_TOOL_REQUIREMENTS = [
  "exec",
  "process",
  "read",
  "write",
  "edit",
  "apply_patch",
] as const;

/** OpenClaw tools whose denial is enforced by disabling Codex native delegation. */
const CODEX_NATIVE_DELEGATION_DENY_NAMES = [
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

const CODEX_NATIVE_DELEGATION_DENY_SET: ReadonlySet<string> = new Set(
  CODEX_NATIVE_DELEGATION_DENY_NAMES,
);

/** OpenClaw goal tools whose denial is enforced by keeping Codex native goals disabled. */
const CODEX_NATIVE_GOAL_DENY_NAMES = ["get_goal", "create_goal", "update_goal"] as const;

const CODEX_NATIVE_GOAL_DENY_SET: ReadonlySet<string> = new Set(CODEX_NATIVE_GOAL_DENY_NAMES);

/** True when a safe-denied tool requires native delegation to be disabled for the run. */
export function deniesCodexNativeDelegation(
  safeDeniedTools: readonly string[] | undefined,
): boolean {
  return safeDeniedTools?.some((name) => CODEX_NATIVE_DELEGATION_DENY_SET.has(name)) === true;
}

/** Codex native feature flags that must not be pinned on by managed config when safe-denied. */
export function collectCodexSafeDenyRequiredDisabledFeatures(
  safeDeniedTools: readonly string[] | undefined,
): string[] {
  if (!safeDeniedTools?.length) {
    return [];
  }
  const features = new Set<string>();
  if (safeDeniedTools.includes("image_generate")) {
    features.add("image_generation");
  }
  if (deniesCodexNativeDelegation(safeDeniedTools)) {
    features.add("multi_agent");
    features.add("multi_agent_v2");
  }
  if (safeDeniedTools.some((name) => CODEX_NATIVE_GOAL_DENY_SET.has(name))) {
    features.add("goals");
  }
  if (safeDeniedTools.includes("plugins")) {
    features.add("tool_suggest");
    features.add("recommended_plugins");
  }
  return [...features];
}

// Audited against @openai/codex 0.172.0. These exact denies
// either have no Codex-native equivalent or are enforced by the harness. Keep
// the list positive and conservative: an omitted tool isolates the native surface.
export const CODEX_TOOL_POLICY_SAFE_DENY_NAMES = [
  "web_fetch",
  "x_search",
  "code_execution",
  "memory_search",
  "memory_get",
  // These OpenClaw memory stores/vaults have no Codex-native counterpart.
  "intent",
  "memory_forget",
  "memory_recall",
  "memory_store",
  "wiki_apply",
  "wiki_get",
  "wiki_lint",
  "wiki_search",
  "wiki_status",
  // OpenClaw operator UI and Gateway tools have no Codex-native counterpart.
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
  // OpenClaw plugin management; Codex plugin discovery/suggestions stay disabled on managed threads.
  "plugins",
  // OpenClaw admin, credential, GitHub, and operator-UI suggestion tools have no native counterpart.
  "agents_list",
  "openclaw",
  "secrets",
  "github_identity_status",
  "github_publish",
  "suggest_task",
  "dismiss_task",
  "session_status",
  "progress_card",
  "skill_workshop",
  "skill_library",
  // OpenClaw goal tools; Codex native goals stay disabled on managed threads.
  ...CODEX_NATIVE_GOAL_DENY_NAMES,
  "image_generate",
  "music_generate",
  "video_generate",
  "tts",
  // Session, conversation and delegation tools. Their native counterparts are
  // Codex collaboration tools (spawn_agent, send_input, resume_agent, wait_agent, v2),
  // which can address other threads. A deny here enforces that native delegation
  // cannot be re-enabled by managed config instead of restricting the whole surface.
  ...CODEX_NATIVE_DELEGATION_DENY_NAMES,
] as const;
