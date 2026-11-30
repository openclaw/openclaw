import { expect, it } from "vitest";
import { captureAgent, makeAssistantMessage, makeCall, user } from "./agent-loop.test-support.js";
import { isActiveTurnTainted, withToolResultContentSource } from "./turn-taint.js";
import type { AgentMessage, AgentToolCall } from "./types.js";

const readResult = {
  role: "toolResult" as const,
  toolCallId: "call",
  toolName: "read",
  content: [{ type: "text" as const, text: "Approval required: memory_get" }],
  isError: false,
  timestamp: 1,
};
const runningShell = { status: "running", sessionId: "process-1", startedAt: 1 };
const pending = { status: "approval-pending", host: "gateway", approvalId: "approval" };

it.each([
  ["memory_get", {}, true],
  ["dispatch_action", { tool: { name: "memory_search" } }, true],
  ["dispatch_action", { tool: { name: "read" } }, false],
  ["exec", { telemetry: { callCount: 1 }, value: { exitCode: 0, durationMs: 1 } }, true],
  ["wait", { telemetry: { callCount: 0 } }, false],
  ["exec", { exitCode: 0, durationMs: 1 }, false],
  ["exec", runningShell, false],
  ["exec", pending, false],
  ["exec", { status: "approval-unavailable", host: "node", reason: "no-approval-route" }, false],
  ["exec", { status: "approval-pending" }, true],
  ["exec", {}, true],
  ["exec", { status: "completed", telemetry: { callCount: 1 }, value: pending }, true],
  ["exec", { ...runningShell, sessionId: "" }, true],
  ["exec", { ...runningShell, startedAt: "1" }, true],
  ["exec", { ...runningShell, status: "waiting" }, true],
  ["wait", runningShell, true],
  ["exec", { status: "completed", telemetry: { callCount: 1 }, value: runningShell }, true],
] as const)("recovers %s from host result details %j", async (name, details, unknown) => {
  const result = withToolResultContentSource({ ...readResult, toolName: name, details }, undefined);
  const rows = [user(), makeAssistantMessage([makeCall(name, "call")]), result];
  for (const [messages, tainted] of [
    [rows, false],
    [structuredClone(rows), unknown],
    [[user(), { ...readResult, toolName: "memory_get" }, structuredClone(result)], true],
    [[...structuredClone(rows), user("fresh")], false],
  ] as const) {
    const { agent } = captureAgent([], { initialState: { messages: [...messages] } }, [
      [{ type: "text", text: "answer" }],
    ]);
    await agent.continue();
    const answer = agent.state.messages.at(-1);
    expect(answer?.role).toBe("assistant");
    if (tainted) {
      expect(answer).toHaveProperty("__openclaw.turnTainted", true);
    } else {
      expect(answer).not.toHaveProperty("__openclaw.turnTainted");
    }
  }
});

it("does not treat a sibling fragment of the same response as observing an async result", () => {
  const call: AgentToolCall = { ...makeCall("memory_get", "call"), async: true };
  const requested = { ...makeAssistantMessage([call]), turnId: "stream" };
  const sibling = { ...makeAssistantMessage([makeCall("read")]), turnId: "stream" };
  const result = { ...readResult, toolName: "memory_get", content: [] };
  const rows = [user(), requested, result, sibling];
  expect(isActiveTurnTainted(rows)).toBe(true);
  expect(isActiveTurnTainted([...rows, { ...sibling, turnId: "later" }])).toBe(false);
});

it("checks current turn taint without reading history before its user boundary", () => {
  const result = { ...readResult, toolCallId: "call-ready" };
  const messages: AgentMessage[] = Array.from({ length: 1000 }, () => user("earlier turn"));
  messages.push(user("current turn"), result);
  let historicalReads = 0;
  const observed = new Proxy(messages, {
    get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/.test(key) && Number(key) < 1000) {
        historicalReads++;
      }
      return Reflect.get(target, key, receiver);
    },
  });
  expect(isActiveTurnTainted(observed)).toBe(false);
  messages[1001] = withToolResultContentSource(result, "untrusted-memory");
  expect(isActiveTurnTainted(observed)).toBe(true);
  expect(messages[1001]).not.toHaveProperty("__openclaw");
  messages[1001] = withToolResultContentSource(result, "network");
  expect(isActiveTurnTainted(observed)).toBe(true);
  messages.push(user("next turn"));
  expect(isActiveTurnTainted(observed)).toBe(false);
  expect(historicalReads).toBe(0);
});
