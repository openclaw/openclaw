import type { ChatHistoryResetReason } from "../infra/diagnostic-rpc-types.js";

const resetReasons = new WeakMap<object, ChatHistoryResetReason>();

/** Creates the reset reply; its reason is for metrics only and never reaches the client. */
export function createChatHistoryReset(reason: ChatHistoryResetReason): { kind: "reset" } {
  const reset = { kind: "reset" as const };
  resetReasons.set(reset, reason);
  return reset;
}

export function getChatHistoryResetReason(result: object): ChatHistoryResetReason {
  return resetReasons.get(result) ?? "unknown";
}
