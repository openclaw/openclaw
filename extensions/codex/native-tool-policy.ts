/** Capabilities exposed together by Codex native code mode. */
export const CODEX_NATIVE_TOOL_REQUIREMENTS = [
  "exec",
  "process",
  "read",
  "write",
  "edit",
  "apply_patch",
] as const;

/** OpenClaw goal tools whose denial is enforced by keeping Codex native goals disabled. */
const CODEX_NATIVE_GOAL_DENY_NAMES = ["get_goal", "create_goal", "update_goal"] as const;

/** Codex features a safe deny keeps off; managed config must not pin them back on. */
const CODEX_SAFE_DENY_NATIVE_FEATURES: ReadonlyMap<string, readonly string[]> = new Map<
  string,
  readonly string[]
>([
  ["image_generate", ["image_generation"]],
  ...CODEX_NATIVE_GOAL_DENY_NAMES.map((name): [string, readonly string[]] => [name, ["goals"]]),
  ["plugins", ["tool_suggest", "recommended_plugins"]],
]);

/** Codex native features that must stay disabled for these safe-denied tools. */
export function collectCodexSafeDenyRequiredDisabledFeatures(
  safeDeniedTools: readonly string[] | undefined,
): string[] {
  return [
    ...new Set(safeDeniedTools?.flatMap((name) => CODEX_SAFE_DENY_NATIVE_FEATURES.get(name) ?? [])),
  ];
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
  // Paired devices, Android UI and Gateway presence have no Codex-native
  // counterpart (checked against @openai/codex 0.174.0).
  "nodes",
  "mobile_ui",
  "presence",
  // Codex Computer Use: the harness skips provisioning and disables every installed
  // Computer Use plugin for the thread; shell, view_image and browser plugins stay.
  "computer",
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
  // Continuation's delegate tool has no Codex-native counterpart; leaf subagents deny it.
  "continue_delegate",
  // These tools address OpenClaw sessions, not Codex-native threads. Denying them
  // does not restrict native collaboration; hidden-child depth policy owns that.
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
