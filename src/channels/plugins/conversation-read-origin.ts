export type ConversationReadInvocationOrigin = "delegated" | "direct-operator";

export function normalizeConversationReadInvocationOrigin(
  value: unknown,
): ConversationReadInvocationOrigin {
  return value === "direct-operator" ? "direct-operator" : "delegated";
}
