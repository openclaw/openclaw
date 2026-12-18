import { expect, it, vi } from "vitest";
import { createDeferred, nextEventLoopTurn } from "../../test/helpers/promise.js";
import { prepareChatHistoryRecoveryMessages } from "../gateway/chat-display-projection.core.js";
import { createNestedToolActivity } from "../sessions/nested-tool-activity.js";
import { createPromptScenario } from "./translator.scenario.test-support.js";

function spawn(parent: string, runId: string) {
  const receipt = {
    status: "accepted",
    runId,
    childSessionKey: "child:" + runId,
    expectsCompletionMessage: true,
  };
  return {
    role: "toolResult",
    toolName: "sessions_spawn",
    __openclaw: { runId: parent },
    content: [{ type: "text", text: JSON.stringify(receipt) }],
  };
}

function completion(runId: string, child: string) {
  return {
    role: "assistant",
    runId,
    __openclaw: { runId, continuation: { source: "subagent" } },
    content: [{ type: "subagent_completion" }],
    subagentCompletions: [{ runId: child, sessionKey: "child:" + child }],
  };
}

function answer(runId: string, text: string) {
  return { role: "assistant", __openclaw: { runId }, content: [{ type: "text", text }] };
}

it("follows a Code Mode spawn only under the yielded run's history envelope", async () => {
  const messages: unknown[] = [];
  const h = createPromptScenario({
    request: (method) => (method === "chat.history" ? { messages } : { status: "ok" }),
  });
  const { runId, result, settlement } = await h.active();
  const nested = (parent: string, child: string) =>
    createNestedToolActivity({
      runId: parent,
      scopeId: "cell",
      afterEntryId: null,
      startOrder: 0,
      parentToolCallId: "exec",
      toolCallId: child,
      toolName: "sessions_spawn",
      input: {},
      result: { content: spawn(parent, child).content },
      isError: false,
      startedAt: 1,
      timestamp: 2,
    });
  messages.push(
    ...prepareChatHistoryRecoveryMessages([nested("other", "a"), nested(runId, "b")]),
    completion("unrelated", "a"),
  );
  await h.chat(runId, { yielded: true });
  await nextEventLoopTurn();
  expect(settlement).not.toHaveBeenCalled();
  const receipt = completion("resume", "b");
  messages.push(receipt, answer("resume", "done"));
  await h.event("session.message", { message: receipt });
  await expect(result).resolves.toEqual({ stopReason: "end_turn" });
  expect(h.sessionUpdate.mock.calls.map(([{ update }]) => update)).toContainEqual(
    expect.objectContaining({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "done" },
    }),
  );
});

it("follows only the yielded prompt's children across a second yield and one missed receipt", async () => {
  const messages: unknown[] = [];
  const waits: unknown[] = [];
  const { active, chat, event, sessionUpdate } = createPromptScenario({
    request: (method, params) => {
      if (method === "chat.history") {
        return { messages };
      }
      if (method === "agent.wait") {
        waits.push(params?.runId);
        return { status: "ok", yielded: params?.runId === "first" };
      }
      return {};
    },
  });
  const { runId, result, settlement } = await active();
  messages.push(spawn(runId, "a"), spawn(runId, "b"));
  await chat(runId, { yielded: true });
  await event("agent", { stream: "lifecycle", data: { phase: "start" }, runId: "unrelated" });
  await event("session.message", { message: completion("other", "c") });
  await chat("unrelated", { message: answer("unrelated", "unrelated") });
  expect(settlement).not.toHaveBeenCalled();
  expect(waits).toEqual([]);
  const receipt = completion("first", "a");
  messages.push(receipt, completion("second", "b"), answer("second", "A=20100 B=29"));
  await event("session.message", { message: receipt });
  await event("session.message", { message: receipt });
  await vi.waitFor(() => expect(settlement).toHaveBeenCalledTimes(1));
  await expect(result).resolves.toEqual({ stopReason: "end_turn" });
  expect(waits).toEqual(["first", "second"]);
  expect(
    sessionUpdate.mock.calls.flatMap(([{ update }]) =>
      update.sessionUpdate === "agent_message_chunk" && update.content.type === "text"
        ? [update.content.text]
        : [],
    ),
  ).toEqual(["A=20100 B=29"]);
});

it("cancels a yielded prompt without following late session messages", async () => {
  const messages: unknown[] = [];
  const { active, chat, event, agent, request } = createPromptScenario({
    request: (method) => (method === "chat.history" ? { messages } : {}),
  });
  const { runId, result } = await active();
  messages.push(spawn(runId, "a"));
  await chat(runId, { yielded: true });
  await agent.cancel({ sessionId: "session-1" });
  await event("session.message", { message: completion("after-cancel", "a") });
  await nextEventLoopTurn();
  await expect(result).resolves.toEqual({ stopReason: "cancelled" });
  expect(request.mock.calls.map(([name]) => name)).not.toContain("agent.wait");
});

it("ignores the predecessor's reconnect result after its successor starts", async () => {
  const messages: unknown[] = [];
  const predecessor = createDeferred<Record<string, unknown>>();
  const successor = createDeferred<Record<string, unknown>>();
  const { active, chat, event, agent, request } = createPromptScenario({
    request: (method, params) => {
      if (method === "chat.history") {
        return { messages };
      }
      return method === "agent.wait"
        ? params?.runId === "resume"
          ? successor.promise
          : predecessor.promise
        : {};
    },
  });
  const { runId, result, settlement } = await active();
  messages.push(spawn(runId, "a"));
  await chat(runId, { yielded: true });
  agent.handleGatewayDisconnect("socket closed");
  agent.handleGatewayReconnect();
  await vi.waitFor(() =>
    expect(
      request.mock.calls.some(([name, args]) => name === "agent.wait" && args?.runId === runId),
    ).toBe(true),
  );
  await event("session.message", { message: completion("resume", "a") });
  predecessor.resolve({ status: "ok", yielded: true, terminalReply: { disposition: "empty" } });
  await nextEventLoopTurn();
  expect(settlement).not.toHaveBeenCalled();
  messages.push(answer("resume", "done"));
  successor.resolve({ status: "ok" });
  await expect(result).resolves.toEqual({ stopReason: "end_turn" });
});

it("recovers a paged spawn receipt and waits through queue admission", async () => {
  const messages: unknown[] = [];
  let polls = 0;
  const h = createPromptScenario({
    request: (method, params) => {
      if (method === "chat.history") {
        return params?.offset === 1
          ? { messages }
          : { messages: [completion("resume", "a")], hasMore: true, nextOffset: 1 };
      }
      if (method === "agent.wait") {
        if (++polls === 1) {
          return { status: "pending" };
        }
        messages.push(answer("resume", "finished"));
        return { status: "ok" };
      }
      return {};
    },
  });
  const { runId, result } = await h.active();
  messages.push(spawn(runId, "a"));
  await h.chat(runId, { yielded: true });
  await expect(result).resolves.toEqual({ stopReason: "end_turn" });
  expect(polls).toBe(2);
});

it("routes approvals and a stop only to the owned continuation", async () => {
  const messages: unknown[] = [];
  const requestPermission = vi.fn(async () => ({ outcome: { outcome: "cancelled" } }));
  const resumed = createDeferred<Record<string, unknown>>();
  const h = createPromptScenario({
    requestPermission,
    request: (method) => {
      if (method === "chat.history") {
        return { messages };
      }
      if (method === "agent.wait") {
        return resumed.promise;
      }
      if (method === "exec.approval.get") {
        return { commandText: "echo test", allowedDecisions: ["deny"], host: "gateway" };
      }
      return {};
    },
  });
  const { runId, result, settlement } = await h.active();
  messages.push(spawn(runId, "a"), spawn(runId, "b"));
  await h.chat(runId, { yielded: true });
  const request = { command: "echo test", host: "gateway", sessionKey: h.sessionKey };
  await h.event("exec.approval.requested", { id: "unrelated", request });
  await nextEventLoopTurn();
  expect(requestPermission).not.toHaveBeenCalled();
  await h.event("session.message", { message: completion("resume", "a") });
  await h.event("exec.approval.requested", {
    id: "owned",
    request: { ...request, runId: "resume" },
  });
  await vi.waitFor(() => expect(requestPermission).toHaveBeenCalledTimes(1));
  resumed.resolve({ status: "ok", yielded: true });
  await nextEventLoopTurn();
  await h.chat("other", { state: "aborted" });
  expect(settlement).not.toHaveBeenCalled();
  await h.chat("resume", { state: "aborted" });
  await expect(result).resolves.toEqual({ stopReason: "cancelled" });
});

it("recovers a missed follow-up and its tools after the yielded job leaves the Gateway cache", async () => {
  const messages: unknown[] = [];
  const h = createPromptScenario({
    request: (method, params) => {
      if (method === "chat.history") {
        return { messages };
      }
      if (method === "agent.wait") {
        return params?.runId === "resume" ? { status: "ok" } : { status: "timeout" };
      }
      return {};
    },
  });
  const { runId, result, settlement } = await h.active();
  messages.push(spawn(runId, "a"));
  await h.chat(runId, { yielded: true });
  h.agent.handleGatewayDisconnect("closed");
  const metadata = { runId: "resume" };
  messages.push(
    completion("resume", "a"),
    {
      role: "assistant",
      __openclaw: metadata,
      content: [{ type: "toolCall", id: "call", name: "read", arguments: { path: "note" } }],
    },
    {
      role: "toolResult",
      toolCallId: "call",
      toolName: "read",
      __openclaw: metadata,
      content: [{ type: "text", text: "data" }],
    },
    answer("resume", "done"),
  );
  h.agent.handleGatewayReconnect();
  await vi.waitFor(() => expect(settlement).toHaveBeenCalledTimes(1));
  await expect(result).resolves.toEqual({ stopReason: "end_turn" });
  expect(h.sessionUpdate.mock.calls.map(([{ update }]) => update)).toContainEqual(
    expect.objectContaining({
      sessionUpdate: "tool_call_update",
      toolCallId: "call",
      status: "completed",
    }),
  );
});
