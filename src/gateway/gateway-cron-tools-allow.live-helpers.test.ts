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

it("requires a successful marker-bearing read paired to an actual call, including retries", () => {
  const read = (id: string) =>
    makeAgentAssistantMessage({ content: [{ type: "toolCall", id, name: "read", arguments: {} }] });
  const success = {
    role: "toolResult" as const,
    toolCallId: "retry",
    toolName: "read",
    content: [{ type: "text" as const, text: marker }],
    isError: false,
    timestamp: 1,
  };
  const failed = { ...success, toolCallId: "first", isError: true };
  const checkRetry = (...messages: CronHistoryMessage[]) =>
    expectCronToolHistory(
      { messages: [read("first"), failed, ...messages] },
      "codex",
      "r*",
      marker,
    );
  expect(() => checkRetry()).toThrow();
  expect(() => checkRetry(success)).toThrow();
  expect(() => checkRetry(read("retry"), { ...success, toolName: "exec" })).toThrow();
  expect(() => checkRetry(read("retry"), { ...success, content: [] })).toThrow();
  const incomplete = { ...success };
  Reflect.deleteProperty(incomplete, "isError");
  expect(() => checkRetry(read("retry"), incomplete)).toThrow();
  checkRetry(read("retry"), success);
});

const nested = {
  type: "toolCall" as const,
  id: "private-id",
  name: "terminal",
  parentToolCallId: "private-parent",
  arguments: { action: "private-action" },
};
const terminal = makeAgentAssistantMessage({ content: [nested] });
const outcome = {
  role: "toolResult" as const,
  toolCallId: nested.id,
  toolName: nested.name,
  content: [{ type: "text" as const, text: marker }],
  isError: false,
  timestamp: 1,
};

it("rejects nested calls regardless of result and reports only exact, explicit pair evidence", () => {
  const unknown = { ...outcome };
  Reflect.deleteProperty(unknown, "isError");
  for (const [results, successes, errors, unknownStatus] of [
    [[], 0, 0, 0],
    [[{ ...outcome, toolCallId: "private-other" }], 0, 0, 0],
    [[{ ...outcome, toolName: "private-other" }], 0, 0, 0],
    [[unknown], 0, 0, 1],
    [[{ ...outcome, isError: true }], 0, 1, 0],
    [[outcome], 1, 0, 0],
  ] as const) {
    const pairedResults = successes + errors + unknownStatus;
    expect(() => check(terminal, ...results, answer)).toThrow(
      new Error(
        `Unexpected empty-cap tool history: ${JSON.stringify({
          unexpectedCalls: 1,
          nestedCalls: 1,
          unexpectedResults: results.length,
          pairedResults,
          successes,
          errors,
          unknownStatus,
          pairedContentMarker: pairedResults > 0,
          resultMarker: results.length > 0,
          assistantMarker: false,
        })}`,
      ),
    );
  }
});

it("keeps only Codex exec and wait inert and rejects even marker-free errors and orphan results", () => {
  for (const name of ["exec", "wait", "terminal", "read", "private-tool"]) {
    const call = makeAgentAssistantMessage({ content: [{ ...nested, name }] });
    const result = { ...outcome, toolName: name, isError: true, content: [] };
    for (const runtime of ["openclaw", "codex"] as const) {
      const verify = (...messages: CronHistoryMessage[]) =>
        expectCronToolHistory({ messages: [...messages, answer] }, runtime, "", marker);
      if (runtime === "codex" && (name === "exec" || name === "wait")) {
        verify(call, result);
      } else {
        expect(() => verify(call)).toThrow();
        expect(() => verify(result)).toThrow();
        expect(() => verify(call, result)).toThrow();
      }
    }
  }
});

it("redacts marker and answer failures even without forbidden tools", () => {
  const secret = { ...answer, content: "private-answer" };
  for (const messages of [
    [secret, secret],
    [{ ...answer, content: marker }],
    [{ ...outcome, toolName: "wait" }, secret],
  ]) {
    const verify = () => check(...messages);
    expect(verify).toThrow();
    expect(verify).not.toThrow(/private-/);
  }
});
