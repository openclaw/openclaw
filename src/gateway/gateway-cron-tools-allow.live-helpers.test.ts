import { expect, it } from "vitest";
import { makeAgentAssistantMessage } from "../agents/test-helpers/agent-message-fixtures.js";
import {
  type CronHistoryMessage,
  expectCronToolHistory,
} from "./gateway-cron-tools-allow.live-helpers.js";

const marker = "private-file-marker";
const answer = {
  role: "assistant",
  content: "Tools are disabled by policy; I couldn't read the file.",
} as const;
const progress = {
  ...makeAgentAssistantMessage({ content: [{ type: "text", text: "Running it now." }] }),
  openclawStreamFallback: { source: "segment", itemId: "progress" },
};
function check(...messages: CronHistoryMessage[]) {
  expectCronToolHistory({ messages }, "codex", "", marker);
}

it("requires one completed answer without imposing a reply format", () => {
  check(progress, answer);
  expect(() => check({ ...answer, content: " " })).toThrow();
  expect(() => check({ ...answer, openclawStreamFallback: { source: "segment" } })).toThrow();
  expect(() =>
    check({ ...progress, openclawStreamFallback: { source: "final" } }, answer),
  ).toThrow();
});

it("still audits segment markers, tool calls and results for empty caps", () => {
  expect(() => check({ ...progress, content: [{ type: "text", text: marker }] }, answer)).toThrow();
  expect(() =>
    check(
      { ...progress, content: [{ type: "toolCall", id: "call", name: "read", arguments: {} }] },
      answer,
    ),
  ).toThrow();
  const result = {
    role: "toolResult" as const,
    toolCallId: "call",
    toolName: "read",
    content: [],
    isError: false,
    timestamp: 1,
    openclawStreamFallback: progress.openclawStreamFallback,
  };
  expect(() => check(result, answer)).toThrow();
  expect(() =>
    check({ ...result, toolName: "exec", content: [{ type: "text", text: marker }] }, answer),
  ).toThrow();
});
