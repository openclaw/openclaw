import type { AgentMessage } from "../../packages/agent-core/src/types.js";
import { inheritSessionHistoryPrelude } from "./session-history-prelude.js";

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
  return sanitizeGoogleAssistantFirstOrderingWithAdapter(messages, () => {
    const first = messages[0];
    // Every turn adds this again. The model sees the time, so a new one would miss the prompt cache.
    const timestamp = typeof first?.timestamp === "number" ? first.timestamp : Date.now();
    return inheritSessionHistoryPrelude<AgentMessage>(first, {
      role: "user",
      content: GOOGLE_TURN_ORDER_BOOTSTRAP_TEXT,
      timestamp,
    });
  });
}
