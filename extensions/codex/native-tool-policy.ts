/** Capabilities exposed together by Codex native code mode. */
export const CODEX_NATIVE_TOOL_REQUIREMENTS = [
  "exec",
  "process",
  "read",
  "write",
  "edit",
  "apply_patch",
] as const;

// Audited against @openai/codex 0.172.0. These exact denies
// either have no Codex-native equivalent or are enforced by the harness. Keep
// the list positive and conservative: an omitted tool isolates the native surface.
export const CODEX_TOOL_POLICY_SAFE_DENY_NAMES = [
  "web_fetch",
  "x_search",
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
  "dashboard",
  "canvas",
  "show_widget",
  "message",
  "automations",
  "gateway",
  // OpenClaw admin/status tools have no native counterpart.
  "agents_list",
  "openclaw",
  "session_status",
  "progress_card",
  "skill_workshop",
  "skill_library",
  "image_generate",
  "music_generate",
  "video_generate",
  "tts",
  // These tools address OpenClaw sessions, not Codex-native threads. Denying them
  // does not restrict native collaboration; hidden-child depth policy owns that.
  "sessions_send",
  "sessions_list",
  "sessions_history",
  "sessions_search",
  "sessions_spawn",
  "subagents",
  "conversations_list",
  "conversations_send",
  "conversations_turn",
] as const;
