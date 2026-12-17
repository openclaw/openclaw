import type { AssistantMessage } from "openclaw/plugin-sdk/llm";
import { makeAgentAssistantMessage } from "./agent-message-fixtures.js";

export function makeAssistantMessageFixture(
  overrides: Partial<AssistantMessage> = {},
): AssistantMessage {
  const errorText = typeof overrides.errorMessage === "string" ? overrides.errorMessage : "error";
  return makeAgentAssistantMessage({
    stopReason: "error",
    errorMessage: errorText,
    content: [{ type: "text", text: errorText }],
    ...overrides,
  });
}
