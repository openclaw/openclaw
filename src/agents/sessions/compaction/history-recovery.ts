export const HISTORY_RECOVERY_GUIDANCE =
  'For this turn only: If a material reference to this conversation is unresolved, look up a small amount of history: use the `sessions_search` tool then `sessions_history` around the hit, with sessionKey: "current" on both. Check the latest applicable user correction. If ambiguous or unavailable, ask a focused question. Do not look up history when context suffices. Do not guess.';

export const HISTORY_RECOVERY_CONTEXT_KEY = "openclaw_history_recovery";
export const HISTORY_RECOVERY_CONTEXT = {
  kind: "application",
  value: HISTORY_RECOVERY_GUIDANCE,
} as const;

export const LEGACY_HISTORY_RECOVERY_GUIDANCE =
  'Older messages and tool output are archived in this session. To recover an exact detail, use the `sessions_search` tool (`sessionKey: "current"`), then the `sessions_history` tool with `includeTools: true` around the hit; if they are not listed directly, find them in the tool catalog. Do not guess.';

export function hasHistoryRecoveryTools(tools: ReadonlySet<string> | undefined): boolean {
  return Boolean(tools?.has("sessions_search") && tools.has("sessions_history"));
}
