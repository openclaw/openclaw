import type { OllamaChatResponse as AssistantResponse } from "./stream-ndjson.js";

export type AssistantResponseMessage = AssistantResponse["message"];

export function createAssistantResponse(
  message: Omit<AssistantResponseMessage, "role">,
  overrides: Partial<Omit<AssistantResponse, "message">> = {},
): AssistantResponse {
  return {
    model: "qwen3:32b",
    created_at: "2026-01-01T00:00:00Z",
    message: { role: "assistant", ...message },
    done: true,
    ...overrides,
  };
}

export function ndjson(
  message: Partial<AssistantResponseMessage> = {},
  response: Partial<Omit<AssistantResponse, "message">> = {},
): string {
  return JSON.stringify(
    createAssistantResponse({ content: "", ...message }, { done: false, ...response }),
  );
}
