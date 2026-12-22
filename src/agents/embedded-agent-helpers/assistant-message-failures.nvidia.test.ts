import { expect, it } from "vitest";
import type { AssistantMessage } from "../../llm/types.js";
import { classifyAssistantFailoverReason } from "./assistant-message-failures.js";
const detail =
  "Function id '00000000-0000-4000-8000-000000000001': DEGRADED function cannot be invoked";
const body = JSON.stringify({ detail });
it.each([
  ["nvidia", body, body, "", "server_error"],
  ["nvidia", body, body, "; Retry-After: 1 seconds", "server_error"],
  ["openai", body, body, "", "format"],
  ["nvidia", body, JSON.stringify({ detail, param: "mode" }), "", "format"],
  ["nvidia", body, "{}", "", "format"],
  [
    "nvidia",
    JSON.stringify({ detail: "invalid schema" }),
    JSON.stringify({ detail: "invalid schema" }),
    "",
    "format",
  ],
] as const)("classifies %s 400 %s %s %s", (provider, text, errorBody, suffix, expected) => {
  expect(
    classifyAssistantFailoverReason({
      provider,
      stopReason: "error",
      errorMessage: `400 ${text}${suffix}`,
      errorCode: "400",
      errorBody,
    } as AssistantMessage),
  ).toBe(expected);
});
