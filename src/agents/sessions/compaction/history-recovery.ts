const HISTORY_RECOVERY_GUIDANCE =
  'Only for the next user request; ignore on all later turns. If a material reference to this conversation is unresolved, use `sessions_search` then a small `sessions_history` read around the hit, sessionKey: "current" on both; `includeTools: true` only for tool output. Honor the latest applicable user correction. If ambiguous, ask which one instead of listing alternatives. If unavailable, ask. Do not guess or search when context suffices.';

export const HISTORY_RECOVERY_CONTEXT_KEY = "openclaw_history_recovery";
export const HISTORY_RECOVERY_CONTEXT = {
  kind: "application",
  value: HISTORY_RECOVERY_GUIDANCE,
} as const;

export const HISTORY_RECOVERY_CONTEXT_BYTES =
  Buffer.byteLength(JSON.stringify({ [HISTORY_RECOVERY_CONTEXT_KEY]: HISTORY_RECOVERY_CONTEXT })) +
  2 * HISTORY_RECOVERY_CONTEXT_KEY.length +
  "Turn 000000000000. ".length +
  16;
export const HISTORY_RECOVERY_CONTEXT_TOKENS = Math.ceil(HISTORY_RECOVERY_CONTEXT_BYTES / 4) + 32;

export const LEGACY_HISTORY_RECOVERY_GUIDANCE =
  'Older messages and tool output are archived in this session. To recover an exact detail, use the `sessions_search` tool (`sessionKey: "current"`), then the `sessions_history` tool with `includeTools: true` around the hit; if they are not listed directly, find them in the tool catalog. Do not guess.';

export function hasHistoryRecoveryTools(tools: ReadonlySet<string> | undefined): boolean {
  return Boolean(tools?.has("sessions_search") && tools.has("sessions_history"));
}
