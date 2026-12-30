import type { AgentMessage } from "../../packages/agent-core/src/types.js";

const GOOGLE_TURN_ORDER_BOOTSTRAP_TEXT = "(session bootstrap)";

function needsGoogleAssistantFirstOrdering(messages: readonly { role?: string }[]): boolean {
  return messages[0]?.role === "assistant";
}

function sanitizeGoogleAssistantFirstOrderingWithAdapter<T extends { role?: string }>(
  messages: T[],
  bootstrap: () => T,
): T[] {
  return needsGoogleAssistantFirstOrdering(messages) ? [bootstrap(), ...messages] : messages;
}

export function sanitizeGoogleAssistantFirstOrdering(messages: AgentMessage[]): AgentMessage[] {
  return sanitizeGoogleAssistantFirstOrderingWithAdapter(messages, () => ({
    role: "user",
    content: GOOGLE_TURN_ORDER_BOOTSTRAP_TEXT,
    timestamp: Date.now(),
  }));
}
