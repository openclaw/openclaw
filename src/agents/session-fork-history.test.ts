import { expect, it } from "vitest";
import { estimateTokens } from "../../packages/agent-core/src/harness/compaction/compaction-cut-point.js";
import type { SessionForkRequest } from "./embedded-agent-runner/session-fork-request.js";
import { prepareSessionForkHistory } from "./session-fork-history.js";
import { SessionManager } from "./sessions/session-manager.js";
import {
  makeAgentAssistantMessage,
  makeAgentUserMessage,
} from "./test-helpers/agent-message-fixtures.js";

const request: SessionForkRequest = {
  ownOutputLimit: false,
  trimHistory: true,
  pin: { prefix: "Pinned prompt", tools: [], sessionId: "synthetic-parent", boundaryCount: 0 },
};
const budget = 4_000;
const assistant = (text: string) =>
  makeAgentAssistantMessage({ content: [{ type: "text", text }] });
async function turn(manager: SessionManager, content: string) {
  const id = await manager.appendMessageAsync(makeAgentUserMessage({ content }));
  if (!id) {
    throw new Error("Missing appended user message");
  }
  await manager.appendMessageAsync(assistant("Completed."));
  return id;
}
const prepare = (manager: SessionManager, forkRequest = request) =>
  prepareSessionForkHistory({ manager, request: forkRequest, contextTokenBudget: budget });

it("retains complete recent turns and the reviewed entry under the resolved budget", async () => {
  const manager = SessionManager.inMemory();
  await turn(manager, "old ".repeat(6_000));
  await turn(manager, "recent evidence");
  const last = manager.buildSessionContext().messages.at(-1);
  expect(await prepare(manager)).toEqual({ ...request, pin: undefined });
  const messages = manager.buildSessionContext().messages;
  expect(messages[0]?.role).toBe("compactionSummary");
  expect(messages[1]).toMatchObject({ role: "user", content: "recent evidence" });
  expect(messages.at(-1)).toEqual(last);
  expect(messages.reduce((total, message) => total + estimateTokens(message), 0)).toBeLessThan(
    budget,
  );
});

it("preserves a fitting history and its prompt pin", async () => {
  const manager = SessionManager.inMemory();
  await turn(manager, "recent evidence");
  const before = manager.getBranch();
  expect(await prepare(manager)).toBe(request);
  expect(manager.getBranch()).toEqual(before);
});

it.each(["no opt-in", "live replay", "cache prewarm"])("does not trim %s", async (kind) => {
  const manager = SessionManager.inMemory();
  await turn(manager, "old ".repeat(6_000));
  await turn(manager, "recent evidence");
  const forkRequest = {
    ...request,
    ...(kind === "no opt-in"
      ? { trimHistory: undefined }
      : kind === "live replay"
        ? { preparedRequest: { input: [] } }
        : { cachePrewarm: true as const }),
  };
  const before = manager.getBranch();
  expect(await prepare(manager, forkRequest)).toBe(forkRequest);
  expect(manager.getBranch()).toEqual(before);
});

it.each([false, true])(
  "keeps tool pairs intact when an oversized turn has a later user turn: %s",
  async (hasLaterTurn) => {
    const manager = SessionManager.inMemory();
    await manager.appendMessageAsync(makeAgentUserMessage({ content: "Start work" }));
    await manager.appendMessageAsync(
      makeAgentAssistantMessage({
        content: [{ type: "toolCall", id: "synthetic-call", name: "read", arguments: {} }],
      }),
    );
    await manager.appendMessageAsync({
      role: "toolResult",
      toolCallId: "synthetic-call",
      toolName: "read",
      content: [{ type: "text", text: "result ".repeat(4_000) }],
      isError: false,
      timestamp: 0,
    });
    await manager.appendMessageAsync(assistant("Completed oversized turn."));
    if (hasLaterTurn) {
      await turn(manager, "recent evidence");
    }
    const before = manager.getBranch();
    const result = await prepare(manager);
    if (hasLaterTurn) {
      expect(result.pin).toBeUndefined();
      expect(manager.buildSessionContext().messages.map((message) => message.role)).toEqual([
        "compactionSummary",
        "user",
        "assistant",
      ]);
    } else {
      expect(result).toBe(request);
      expect(manager.getBranch()).toEqual(before);
    }
  },
);

it("counts custom context and retained history before an existing compaction", async () => {
  const manager = SessionManager.inMemory();
  const kept = await turn(manager, "old ".repeat(6_000));
  await manager.appendCompactionAsync("Previous summary", kept, 8_000);
  await manager.appendCustomMessageEntryAsync("review-context", "context ".repeat(3_000), true);
  await turn(manager, "recent evidence");
  expect((await prepare(manager)).pin).toBeUndefined();
  expect(manager.buildSessionContext().messages[1]).toMatchObject({
    role: "user",
    content: "recent evidence",
  });
});

it("does not resurrect history omitted by a reset", async () => {
  const manager = SessionManager.inMemory();
  await turn(manager, "forgotten ".repeat(6_000));
  await manager.appendResetBoundaryAsync("new");
  await turn(manager, "recent evidence");
  const before = manager.getBranch();
  expect(await prepare(manager)).toBe(request);
  expect(manager.getBranch()).toEqual(before);
});

it("does not restore reset-excluded messages when trimming a retained tail", async () => {
  const manager = SessionManager.inMemory();
  const kept = await turn(manager, "old ".repeat(6_000));
  await turn(manager, "retained earlier turn");
  await manager.appendCustomMessageEntryAsync("review-context", "reset-excluded evidence", true);
  await manager.appendResetBoundaryAsync("new", kept);
  await turn(manager, "current evidence");
  expect((await prepare(manager)).pin).toBeUndefined();
  const messages = manager.buildSessionContext().messages;
  expect(messages[1]).toMatchObject({ role: "user", content: "current evidence" });
  expect(JSON.stringify(messages)).not.toContain("reset-excluded evidence");
});

it("does not cut a tool pair across an intervening user message", async () => {
  const manager = SessionManager.inMemory();
  await turn(manager, "old ".repeat(6_000));
  await manager.appendMessageAsync(makeAgentUserMessage({ content: "Start work" }));
  await manager.appendMessageAsync(
    makeAgentAssistantMessage({
      content: [{ type: "toolCall", id: "synthetic-call", name: "read", arguments: {} }],
    }),
  );
  await manager.appendMessageAsync(makeAgentUserMessage({ content: "Steering input" }));
  await manager.appendMessageAsync({
    role: "toolResult",
    toolCallId: "synthetic-call",
    toolName: "read",
    content: [{ type: "text", text: "result ".repeat(2_000) }],
    isError: false,
    timestamp: 0,
  });
  await manager.appendMessageAsync(assistant("Completed."));
  const before = manager.getBranch();
  expect(await prepare(manager)).toBe(request);
  expect(manager.getBranch()).toEqual(before);
});
