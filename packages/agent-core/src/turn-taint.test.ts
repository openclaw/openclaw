import { expect, it } from "vitest";
import { captureAgent, makeAssistantMessage, makeCall, user } from "./agent-loop.test-support.js";
import { buildExecResultUpdate } from "./operator-messages.js";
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

it("recovers ambiguous saved results while keeping observed clean results clean", () => {
  for (const [toolName, details, tainted] of [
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
  ] as const) {
    const live = withToolResultContentSource({ ...readResult, toolName, details }, undefined);
    expect(isActiveTurnTainted([live])).toBe(false);
    expect(isActiveTurnTainted([structuredClone(live)])).toBe(false);
    expect
      .soft(
        isActiveTurnTainted([{ ...readResult, toolName, details }]),
        JSON.stringify([toolName, details]),
      )
      .toBe(tainted);
  }
});

it("treats a turn started by an MCP job's result as outside content", () => {
  const job = { ...user(), provenance: { kind: "internal_system", mcpTask: true } };
  expect([[user()], [job]].map(isActiveTurnTainted)).toEqual([false, true]);
});

it("keeps a turn marked as outside content when a background result joins it", () => {
  const page = withToolResultContentSource(readResult, "network");
  const result = buildExecResultUpdate("exec:job", "Exec completed");
  expect(
    [
      [user(), page, result],
      [user(), result],
    ].map(isActiveTurnTainted),
  ).toEqual([true, false]);
});

const recall = { ...readResult, toolName: "memory_get" };
const approval = { ...readResult, toolName: "exec", toolCallId: "shell", details: pending };

async function resumedReply(results: (typeof readResult)[], ...followUp: AgentMessage[]) {
  const calls = results.map(({ toolName, toolCallId }) => makeCall(toolName, toolCallId));
  const messages = [user(), makeAssistantMessage(calls), ...results, ...followUp];
  const { agent } = captureAgent([], { initialState: { messages } }, [
    [{ type: "text", text: "answer" }],
  ]);
  await agent.continue();
  const answer = agent.state.messages.at(-1);
  expect(answer?.role).toBe("assistant");
  return answer;
}

const taintPath = "__openclaw.turnTainted";

it("recovers interrupted recall until the next user turn", async () => {
  expect(await resumedReply([recall])).toHaveProperty(taintPath, true);
  expect(await resumedReply([recall], user("fresh"))).not.toHaveProperty(taintPath);
});

it("keeps a shell approval clean unless an earlier result carried recall", async () => {
  expect(await resumedReply([approval])).not.toHaveProperty(taintPath);
  expect(await resumedReply([recall, approval])).toHaveProperty(taintPath, true);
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
  expect(messages[1001]).toHaveProperty("__openclaw.turnTainted", true);
  messages[1001] = withToolResultContentSource(result, "network");
  expect(isActiveTurnTainted(observed)).toBe(true);
  messages.push(user("next turn"));
  expect(isActiveTurnTainted(observed)).toBe(false);
  expect(historicalReads).toBe(0);
});

it("retains explicit untrusted recall across transcript restart", () => {
  const observedRecall = { ...readResult, toolName: "memory_search" };
  const clean = structuredClone([
    user("current turn"),
    withToolResultContentSource(observedRecall, undefined),
  ]);
  expect(isActiveTurnTainted(clean)).toBe(false);
  const restored = structuredClone([
    user("current turn"),
    withToolResultContentSource(observedRecall, "untrusted-memory"),
  ]);
  expect(isActiveTurnTainted(restored)).toBe(true);
  restored.push(user("next turn"));
  expect(isActiveTurnTainted(restored)).toBe(false);
});
