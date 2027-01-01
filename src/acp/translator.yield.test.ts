import { expect, it, vi } from "vitest";
import { createDeferred, nextEventLoopTurn } from "../../test/helpers/promise.js";
import { SUBAGENT_KILL_TASK_ERROR } from "../agents/subagents/registry/subagent-control.types.js";
import {
  prepareChatHistoryRecoveryMessages,
  projectChatDisplayMessages,
} from "../gateway/chat-display-projection.core.js";
import { createNestedToolActivity } from "../sessions/nested-tool-activity.js";
import { createPromptScenario } from "./translator.scenario.test-support.js";

function messageChunks(sessionUpdate: ReturnType<typeof createPromptScenario>["sessionUpdate"]) {
  return sessionUpdate.mock.calls.flatMap(([{ update }]) =>
    update.sessionUpdate === "agent_message_chunk" && update.content.type === "text"
      ? [update.content.text]
      : [],
  );
}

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

it("keeps the full continuation answer when it starts like the previous run's narration", async () => {
  const messages: unknown[] = [];
  const h = createPromptScenario({
    request: (method) => (method === "chat.history" ? { messages } : { status: "ok" }),
  });
  const { runId, result } = await h.active();
  await h.chat(runId, { state: "delta", message: answer(runId, "Checking") });
  await h.chat(runId, { state: "delta", replace: true, message: answer(runId, "") });
  await h.event("agent", {
    runId,
    stream: "tool",
    data: { phase: "start", name: "sessions_yield", toolCallId: "yield" },
  });
  messages.push(
    spawn(runId, "a"),
    completion("resume", "a"),
    answer("resume", "Checking is done."),
  );
  await h.chat(runId, { yielded: true });
  await expect(result).resolves.toEqual({ stopReason: "end_turn" });
  expect(messageChunks(h.sessionUpdate)).toEqual(["Checking", "Checking is done."]);
});

it.each(["session.message", "chat.final"])(
  "follows only the yielded prompt's children across a second yield after %s",
  async (wake) => {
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
    if (wake === "chat.final") {
      await chat("first", { message: receipt });
    } else {
      await event("session.message", { message: receipt });
      await event("session.message", { message: receipt });
    }
    await vi.waitFor(() => expect(settlement).toHaveBeenCalledTimes(1));
    await expect(result).resolves.toEqual({ stopReason: "end_turn" });
    expect(waits).toEqual(["first", "second"]);
    expect(messageChunks(sessionUpdate)).toEqual(["A=20100 B=29"]);
  },
);

function pendingYield(child: string, overrides: Record<string, unknown> = {}) {
  const details = {
    status: "already_pending",
    pendingChildren: [
      {
        runId: child,
        childSessionKey: "child:" + child,
        state: "running",
        wakeArmed: true,
        ...overrides,
      },
    ],
  };
  return {
    role: "toolResult",
    toolName: "sessions_yield",
    __openclaw: { runId: "early" },
    content: [{ type: "text", text: JSON.stringify(details) }],
  };
}

async function staggeredPrompt(
  earlyMessages: unknown[],
  visible = false,
  beforeYield?: (parent: string) => unknown[],
) {
  const messages: unknown[] = [];
  const waits: unknown[] = [];
  const h = createPromptScenario({
    request: (method, params) => {
      if (method === "chat.history") {
        return { messages };
      }
      if (method === "agent.wait") {
        waits.push(params?.runId);
        if (params?.runId === "early" && !visible) {
          return { status: "ok", stopReason: "toolUse", terminalReply: { disposition: "silent" } };
        }
        return { status: "ok" };
      }
      return {};
    },
  });
  const active = await h.active();
  messages.push(
    spawn(active.runId, "a"),
    spawn(active.runId, "b"),
    ...(beforeYield?.(active.runId) ?? []),
  );
  await h.chat(active.runId, { yielded: true });
  const early = completion("early", "b");
  messages.push(early, ...earlyMessages);
  await h.event("session.message", { message: early });
  await nextEventLoopTurn();
  const chunks = () => messageChunks(h.sessionUpdate);
  return { ...h, ...active, messages, waits, chunks };
}

it("waits for the remaining child when a continuation quietly reports already_pending", async () => {
  const h = await staggeredPrompt([pendingYield("a"), ...readTool("early")]);
  expect(h.settlement).not.toHaveBeenCalled();
  const late = completion("late", "a");
  h.messages.push(late, answer("late", "both done"));
  await h.event("session.message", { message: late });
  await expect(h.result).resolves.toEqual({ stopReason: "end_turn" });
  expect(h.waits).toEqual(["early", "late"]);
  expect(h.chunks()).toEqual(["both done"]);
});

function readTool(runId: string, narration = "") {
  const metadata = { runId };
  return [
    {
      role: "assistant",
      __openclaw: metadata,
      content: [
        ...(narration ? [{ type: "text", text: narration }] : []),
        { type: "toolCall", id: "call", name: "read", arguments: { path: "note" } },
      ],
    },
    {
      role: "toolResult",
      toolCallId: "call",
      toolName: "read",
      __openclaw: metadata,
      content: [{ type: "text", text: "data" }],
    },
  ];
}

it.each(["", "Reading a note"])(
  "keeps waiting after a silent partial wake uses another tool (%s)",
  async (narration) => {
    const projected = projectChatDisplayMessages([
      ...readTool("early", narration),
      { ...answer("early", "NO_REPLY"), stopReason: "stop" },
    ]);
    if (narration) {
      expect(projected[0]).toMatchObject({
        content: expect.arrayContaining([{ type: "text", text: narration }]),
      });
    }
    const h = await staggeredPrompt(projected);
    expect(h.settlement).not.toHaveBeenCalled();
    const late = completion("late", "a");
    h.messages.push(late, answer("late", "both done"));
    await h.event("session.message", { message: late });
    await expect(h.result).resolves.toEqual({ stopReason: "end_turn" });
    expect(h.waits).toEqual(["early", "late"]);
    expect(h.chunks()).toEqual(["both done"]);
  },
);

it("waits through a silent partial wake when the next receipt arrives during agent.wait", async () => {
  const messages: unknown[] = [];
  const waits: unknown[] = [];
  const first = createDeferred<Record<string, unknown>>();
  const h = createPromptScenario({
    request: (method, params) => {
      if (method === "chat.history") {
        return { messages };
      }
      if (method === "agent.wait") {
        waits.push(params?.runId);
        return params?.runId === "early" ? first.promise : { status: "ok" };
      }
      return {};
    },
  });
  const { runId, result, settlement } = await h.active();
  messages.push(spawn(runId, "a"), spawn(runId, "b"));
  await h.chat(runId, { yielded: true });
  const early = completion("early", "a");
  const projected = projectChatDisplayMessages([
    { ...early, display: true, phase: "commentary" },
    { ...answer("early", "NO_REPLY"), stopReason: "stop" },
  ]);
  expect(projected).toMatchObject([{ subagentCompletions: early.subagentCompletions }]);
  messages.push(...projected);
  await h.event("session.message", { message: early });
  expect(waits).toEqual(["early"]);
  const late = completion("late", "b");
  messages.push(late, answer("late", "both done"));
  await h.event("session.message", { message: late });
  expect(settlement).not.toHaveBeenCalled();
  first.resolve({ status: "ok", terminalReply: { disposition: "silent" } });
  await expect(result).resolves.toEqual({ stopReason: "end_turn" });
  expect(waits).toEqual(["early", "late"]);
  expect(messageChunks(h.sessionUpdate)).toEqual(["both done"]);
  expect(settlement).toHaveBeenCalledOnce();
});

it.each([true, false])(
  "finishes a non-spawn yield after a lost history read (cached %s)",
  async (cached) => {
    const reading = createDeferred();
    const interrupted = createDeferred<never>();
    let reads = 0;
    const h = createPromptScenario({
      request: (method, params) => {
        if (method === "chat.history" && params?.limit !== 1) {
          if (++reads === 1) {
            reading.resolve();
            return interrupted.promise;
          }
          return { messages: [] };
        }
        if (method === "agent.wait") {
          return cached ? { status: "ok", yielded: true } : { status: "timeout" };
        }
        return {};
      },
    });
    const { runId, result, settlement } = await h.active();
    const event = h.chat(runId, { yielded: true, message: answer(runId, "Waiting") });
    await reading.promise;
    h.agent.handleGatewayDisconnect("closed");
    interrupted.reject(new Error("gateway closed (1006)"));
    await event;
    expect(settlement).not.toHaveBeenCalled();
    h.agent.handleGatewayReconnect();
    await vi.waitFor(() => expect(settlement).toHaveBeenCalledOnce());
    await expect(result).resolves.toEqual({ stopReason: "end_turn" });
    expect(messageChunks(h.sessionUpdate)).toEqual(["Waiting"]);
    expect(reads).toBe(2);
  },
);

it.each(["early", "late"])("ignores a stale wait when reconnect resumes %s", async (target) => {
  const messages: unknown[] = [];
  const predecessor = createDeferred<never>();
  const successor = createDeferred<Record<string, unknown>>();
  const following = createDeferred();
  let polls = 0;
  const h = createPromptScenario({
    request: (method, params) => {
      if (method === "chat.history") {
        return { messages };
      }
      if (method === "agent.wait") {
        if (params?.timeoutMs === 0) {
          return target === "early" ? { status: "pending" } : { status: "ok", yielded: true };
        }
        if (++polls === 2) {
          expect(params?.runId).toBe(target);
          following.resolve();
          return successor.promise;
        }
        return predecessor.promise;
      }
      return {};
    },
  });
  const { runId, result, settlement } = await h.active();
  messages.push(spawn(runId, "a"), spawn(runId, "b"));
  await h.chat(runId, { yielded: true });
  const early = completion("early", "a");
  messages.push(early);
  await h.event("session.message", { message: early });
  h.agent.handleGatewayDisconnect("closed");
  if (target === "late") {
    messages.push(completion("late", "b"));
  }
  h.agent.handleGatewayReconnect();
  await following.promise;
  predecessor.reject(new Error("old wait failed"));
  await nextEventLoopTurn();
  expect(settlement).not.toHaveBeenCalled();
  messages.push(answer(target, "done"));
  successor.resolve({ status: "ok" });
  await expect(result).resolves.toEqual({ stopReason: "end_turn" });
  expect(messageChunks(h.sessionUpdate)).toEqual(["done"]);
});

it.each(["parent", "continuation", "nested", "foreign", "wrong session", "descendant only"])(
  "retires only a confirmed cancellation before a silent wake (%s)",
  async (source) => {
    const receipt = {
      action: "cancel",
      runId: "a",
      sessionKey: source === "wrong session" ? "other" : "child:a",
      found: true,
      killed: true,
      cascadeKilled: source === "descendant only" ? 1 : 0,
      targetState:
        source === "descendant only"
          ? { state: "finalizing" }
          : { state: "terminal", task: { status: "cancelled", error: SUBAGENT_KILL_TASK_ERROR } },
    };
    const cancel = (runId: string) => ({
      role: "toolResult",
      toolName: "subagents",
      __openclaw: { runId },
      content: [{ type: "text", text: JSON.stringify(receipt) }],
    });
    const h =
      source === "continuation"
        ? await staggeredPrompt([cancel("early")])
        : await staggeredPrompt([], false, (runId) => {
            if (source !== "nested") {
              return [cancel(source === "foreign" ? "other" : runId)];
            }
            return prepareChatHistoryRecoveryMessages([
              createNestedToolActivity({
                runId,
                scopeId: "cell",
                afterEntryId: null,
                startOrder: 0,
                toolCallId: "cancel",
                toolName: "subagents",
                input: { action: "cancel", runId: "a" },
                result: { content: cancel(runId).content },
                isError: false,
                startedAt: 1,
                timestamp: 2,
              }),
            ]);
          });
    const retired = ["parent", "continuation", "nested"].includes(source);
    if (!retired) {
      expect(h.settlement).not.toHaveBeenCalled();
      const late = completion("late", "a");
      h.messages.push(late, answer("late", "both done"));
      await h.event("session.message", { message: late });
    }
    await vi.waitFor(() => expect(h.settlement).toHaveBeenCalledOnce());
    await expect(h.result).resolves.toEqual({ stopReason: "end_turn" });
    expect(h.chunks()).toEqual(retired ? [] : ["both done"]);
  },
);

it("delivers a finished answer even when another child is still running", async () => {
  const h = await staggeredPrompt([pendingYield("a"), answer("early", "enough")], true);
  await expect(h.result).resolves.toEqual({ stopReason: "end_turn" });
  expect(h.chunks()).toEqual(["enough"]);
});

it.each(["stable", "offset", "reset"])(
  "keeps a late completion during %s reconnect history recovery",
  async (paging) => {
    const h = await staggeredPrompt([pendingYield("a")]);
    const reading = createDeferred();
    const history = createDeferred<Record<string, unknown>>();
    const successor = createDeferred<{ status: string }>();
    const snapshot = h.messages.slice();
    h.request.mockImplementation(async (method, params) => {
      if (method === "agent.wait") {
        return params?.runId === "late"
          ? successor.promise
          : { status: "ok", terminalReply: { disposition: "silent" } };
      }
      if (method === "chat.history" && params?.limit !== 1) {
        if (params?.cursor === "delta") {
          return { kind: "reset" };
        }
        if (params?.offset === 1 || params?.cursor === "older") {
          return { messages: snapshot.slice(0, -1) };
        }
        if (h.messages.length === snapshot.length) {
          reading.resolve();
          return history.promise;
        }
        return { messages: h.messages };
      }
      return {};
    });
    h.agent.handleGatewayDisconnect("closed");
    h.agent.handleGatewayReconnect();
    await reading.promise;
    const late = completion("late", "a");
    h.messages.push(late, answer("late", "recovered"));
    const arrival = h.event("session.message", { message: late });
    await nextEventLoopTurn();
    history.resolve(
      paging === "stable"
        ? { messages: snapshot }
        : {
            messages: snapshot.slice(-1),
            hasMore: true,
            ...(paging === "reset"
              ? { olderCursor: "older", deltaCursor: "delta" }
              : { nextOffset: 1 }),
          },
    );
    await arrival;
    await nextEventLoopTurn();
    expect(h.settlement).not.toHaveBeenCalled();
    successor.resolve({ status: "ok" });
    await expect(h.result).resolves.toEqual({ stopReason: "end_turn" });
    expect(h.chunks()).toEqual(["recovered"]);
  },
);

it.each([
  { wakeArmed: false },
  { state: "paused" },
  { childSessionKey: "foreign" },
  { runId: "other" },
])("does not wait on an unrelated or inactive wake %j", async (overrides) => {
  const h = await staggeredPrompt([pendingYield("a", overrides), ...readTool("early")]);
  await expect(h.result).resolves.toEqual({ stopReason: "end_turn" });
  expect(h.waits).toEqual(["early"]);
});

it("honors a stop for the original yield while waiting on the remaining child", async () => {
  const h = await staggeredPrompt([pendingYield("a")]);
  await h.chat("unrelated", { state: "aborted" });
  expect(h.settlement).not.toHaveBeenCalled();
  await h.chat(h.runId, { state: "aborted" });
  await expect(h.result).resolves.toEqual({ stopReason: "cancelled" });
  await h.event("session.message", { message: completion("late", "a") });
  expect(h.waits).toEqual(["early"]);
});

it.each(["visible", "silent", "empty", "other run", "after tool"])(
  "uses only the active parent's recorded reply on a connected yield (%s)",
  async (outcome) => {
    const messages: unknown[] = [];
    const h = createPromptScenario({
      request: (method) => (method === "chat.history" ? { messages } : { status: "ok" }),
    });
    const { runId, result } = await h.active();
    const visible = outcome === "visible" || outcome === "after tool";
    const saved = "The job is queued.";
    const prefix = "I will check the running jobs.";
    if (outcome === "after tool") {
      await h.chat(runId, { state: "delta", message: answer(runId, prefix) });
      await h.event("agent", {
        runId,
        stream: "tool",
        data: {
          phase: "start",
          name: "read",
          toolCallId: "read",
          textLengthBeforeTool: prefix.length,
        },
      });
      await h.event("agent", {
        runId,
        stream: "tool",
        data: { phase: "result", name: "read", toolCallId: "read", result: "ok" },
      });
    }
    await h.event("agent", {
      runId: outcome === "other run" ? "other" : runId,
      stream: "lifecycle",
      data: {
        phase: "end",
        yielded: true,
        terminalReply:
          visible || outcome === "other run"
            ? { disposition: "visible", text: saved }
            : { disposition: outcome },
      },
    });
    messages.push(
      spawn(runId, "a"),
      visible
        ? {
            ...answer(runId, saved),
            openclawDeliveryMirror: {
              kind: "message-tool-source-reply",
              sourceTurnId: runId,
              final: true,
            },
          }
        : answer(runId, "Only tool narration"),
      completion("resume", "a"),
      answer("resume", "done"),
    );
    await h.chat(runId, { yielded: true });
    await expect(result).resolves.toEqual({ stopReason: "end_turn" });
    expect(messageChunks(h.sessionUpdate)).toEqual([
      ...(outcome === "after tool" ? [prefix] : []),
      ...(visible ? [saved] : []),
      "done",
    ]);
  },
);

it.each(["waiting", "disconnected", "interrupted"])(
  "delivers the missing part of a visible yield when %s before child adoption",
  async (phase) => {
    const messages: unknown[] = [];
    const checking = createDeferred();
    const reset = createDeferred<Record<string, unknown>>();
    const h = createPromptScenario({
      request: (method, params) => {
        if (method === "agent.wait") {
          return params?.runId === "resume"
            ? { status: "ok" }
            : {
                status: "ok",
                yielded: true,
                terminalReply: { disposition: "visible", text: "Waiting for the result." },
              };
        }
        if (method === "chat.history" && phase === "interrupted" && messages.length === 2) {
          if (params?.cursor === "delta") {
            checking.resolve();
            return reset.promise;
          }
          if (params?.offset === 1 || params?.cursor === "older") {
            return { messages: messages.slice(0, 1) };
          }
          return {
            messages: messages.slice(-1),
            hasMore: true,
            nextOffset: 1,
            olderCursor: "older",
            deltaCursor: "delta",
          };
        }
        return method === "chat.history" ? { messages } : {};
      },
    });
    const { runId, result } = await h.active();
    await h.chat(runId, { state: "delta", message: answer(runId, "Waiting") });
    messages.push(spawn(runId, "a"));
    if (phase !== "disconnected") {
      await h.chat(runId, { yielded: true });
    }
    h.agent.handleGatewayDisconnect("closed");
    messages.push(answer(runId, "Waiting for the result."));
    const receipt = completion("resume", "a");
    if (phase === "interrupted") {
      h.agent.handleGatewayReconnect();
      await checking.promise;
      messages.push(receipt, answer("resume", "Final answer"));
      const arrival = h.event("session.message", { message: receipt });
      await nextEventLoopTurn();
      reset.resolve({ kind: "reset" });
      await arrival;
    } else {
      messages.push(receipt, answer("resume", "Final answer"));
      h.agent.handleGatewayReconnect();
    }
    await expect(result).resolves.toEqual({ stopReason: "end_turn" });
    expect(messageChunks(h.sessionUpdate)).toEqual(["Waiting", " for the result.", "Final answer"]);
  },
);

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

it.each(["visible", "rewritten", "unavailable", "empty", "silent", "evicted", "pending"])(
  "holds a live child until the %s reconnect result is applied",
  async (outcome) => {
    const messages: unknown[] = [];
    const visible = outcome === "visible" || outcome === "unavailable" || outcome === "rewritten";
    const hasTool = outcome === "empty" || outcome === "silent";
    let failParentRead = false;
    let completionsAtHandoff: number | undefined;
    const predecessor = createDeferred<Record<string, unknown>>();
    const successor = createDeferred<Record<string, unknown>>();
    const { active, chat, event, agent, request, sessionUpdate } = createPromptScenario({
      request: (method, params) => {
        if (method === "chat.history") {
          if (failParentRead) {
            failParentRead = false;
            throw new Error("history unavailable");
          }
          return { messages };
        }
        if (hasTool && method === "agent.wait" && params?.runId === "resume") {
          completionsAtHandoff = completedTools();
        }
        return method === "agent.wait"
          ? params?.runId === "resume"
            ? successor.promise
            : predecessor.promise
          : {};
      },
    });
    const completedTools = (): number =>
      sessionUpdate.mock.calls.filter(
        ([{ update }]) =>
          update.sessionUpdate === "tool_call_update" &&
          update.toolCallId === "call" &&
          update.status === "completed",
      ).length;
    const { runId, result, settlement } = await active();
    if (visible) {
      await chat(runId, { state: "delta", message: answer(runId, "Waiting") });
    }
    if (hasTool) {
      await event("agent", {
        runId,
        stream: "tool",
        data: { phase: "start", name: "read", toolCallId: "call" },
      });
    }
    messages.push(spawn(runId, "a"));
    await chat(runId, { yielded: true });
    if (outcome === "pending") {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    }
    try {
      agent.handleGatewayDisconnect("socket closed");
      if (outcome === "visible") {
        messages.push(answer(runId, "Waiting for the result."));
      } else if (outcome === "rewritten") {
        messages.push(answer(runId, "Ready"));
      }
      if (hasTool) {
        const tool = readTool(runId, "Only tool narration");
        // A transcript hook can hide the assistant while leaving its result visible.
        if (outcome === "silent") {
          messages.push(...projectChatDisplayMessages([{ ...tool[0], display: false }, tool[1]]));
        } else {
          messages.push(...tool);
        }
      }
      agent.handleGatewayReconnect();
      await vi.waitFor(() =>
        expect(
          request.mock.calls.some(([name, args]) => name === "agent.wait" && args?.runId === runId),
        ).toBe(true),
      );
      await event("session.message", { message: completion("resume", "a") });
      await nextEventLoopTurn();
      const startedEarly = request.mock.calls.some(
        ([method, args]) => method === "agent.wait" && args?.runId === "resume",
      );
      failParentRead = outcome === "unavailable";
      predecessor.resolve(
        outcome === "pending"
          ? { status: "pending" }
          : outcome === "evicted"
            ? { status: "timeout" }
            : {
                status: "ok",
                yielded: true,
                terminalReply: visible ? { disposition: "visible" } : { disposition: outcome },
              },
      );
      await nextEventLoopTurn();
      if (outcome === "pending") {
        await vi.advanceTimersByTimeAsync(5_000);
      }
      expect(settlement).not.toHaveBeenCalled();
      messages.push(answer("resume", "done"));
      successor.resolve({ status: "ok" });
      await expect(result).resolves.toEqual({ stopReason: "end_turn" });
      const warning =
        outcome === "rewritten"
          ? "reply-rewritten"
          : outcome === "unavailable"
            ? "history-request-failed"
            : undefined;
      expect(messageChunks(sessionUpdate)).toEqual(
        warning
          ? [
              "Waiting",
              `[OpenClaw interruption] Full reply recovery unavailable (${warning}). Check the session history.`,
              "done",
            ]
          : visible
            ? ["Waiting", " for the result.", "done"]
            : ["done"],
      );
      expect(startedEarly).toBe(false);
      if (hasTool) {
        expect(completionsAtHandoff).toBe(1);
        expect(completedTools()).toBe(1);
      }
    } finally {
      if (outcome === "pending") {
        vi.useRealTimers();
      }
    }
  },
);

it.each(["offset", "cursor"])(
  "recovers a paged spawn by %s and waits through queue admission",
  async (paging) => {
    const messages: unknown[] = [];
    let polls = 0;
    const h = createPromptScenario({
      request: (method, params) => {
        if (method === "chat.history") {
          if (params?.offset === 1 || params?.cursor === "previous") {
            return { messages };
          }
          if (polls) {
            return { messages };
          }
          return {
            messages: [completion("resume", "a")],
            ...(paging === "cursor"
              ? { olderCursor: "previous" }
              : { hasMore: true, nextOffset: 1 }),
          };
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
  },
);

it("recovers a missed approval only after adopting its continuation", async () => {
  const history = createDeferred<{ messages: unknown[] }>();
  const reading = createDeferred();
  const adopted = createDeferred();
  const resumed = createDeferred<Record<string, unknown>>();
  const requestPermission = vi.fn(async () => ({ outcome: { outcome: "cancelled" } }));
  const messages: unknown[] = [];
  const h = createPromptScenario({
    requestPermission,
    request: (method) => (method === "chat.history" ? { messages } : {}),
  });
  const { runId, result } = await h.active();
  messages.push(spawn(runId, "a"));
  await h.chat(runId, { yielded: true });
  const request = { command: "echo test", host: "gateway", sessionKey: h.sessionKey };
  const missed = { id: "missed", request: { ...request, runId: "resume" } };
  const lookedUp: unknown[] = [];
  let scans = 0;
  h.request.mockImplementation(async (method, params) => {
    if (method === "exec.approval.list") {
      scans++;
      return [
        { id: "stale", request: { ...request, runId } },
        { id: "unbound", request },
        { id: "other", request: { ...missed.request, sessionKey: "agent:main:other" } },
        missed,
      ];
    }
    if (method === "exec.approval.get") {
      lookedUp.push(params?.id);
      return { commandText: request.command, allowedDecisions: ["deny"], host: request.host };
    }
    if (method === "agent.wait") {
      if (params?.runId === "resume") {
        adopted.resolve();
        return resumed.promise;
      }
      return { status: "timeout" };
    }
    if (method === "chat.history" && params?.limit !== 1) {
      reading.resolve();
      return history.promise;
    }
    return {};
  });
  h.agent.handleGatewayDisconnect("closed");
  h.agent.handleGatewayReconnect();
  await reading.promise;
  await nextEventLoopTurn();
  expect(scans).toBe(1);
  expect(lookedUp).toEqual([]);
  messages.push(completion("resume", "a"));
  history.resolve({ messages });
  await adopted.promise;
  await nextEventLoopTurn();
  expect(lookedUp).toEqual(["missed"]);
  await h.event("exec.approval.requested", missed);
  await nextEventLoopTurn();
  expect(requestPermission).toHaveBeenCalledOnce();
  messages.push(answer("resume", "done"));
  resumed.resolve({ status: "ok" });
  await expect(result).resolves.toEqual({ stopReason: "end_turn" });
  expect(messageChunks(h.sessionUpdate)).toEqual(["done"]);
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
  messages.push(completion("resume", "a"), ...readTool("resume"), answer("resume", "done"));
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

it.each(["saved", "unrelated", "wrong row", "narration", "silent", "active", "in-flight"])(
  "checks the continuation after a lost Gateway wait record (%s)",
  async (state) => {
    const messages: unknown[] = [];
    const live = createDeferred<{ status: string }>();
    const running = state === "active" || state === "in-flight";
    let polls = 0;
    const h = createPromptScenario({
      request: (method, params) => {
        if (method === "chat.history") {
          return {
            messages: params?.limit === 1 ? messages.slice(-1) : messages,
            inFlightRun:
              state === "in-flight" && polls < 3 ? { runId: "resume", text: "" } : undefined,
            sessionInfo: {
              hasActiveRun: state === "active",
              silentReplyRunId: state === "silent" ? "resume" : undefined,
              status: state === "active" ? "running" : "done",
              lastRunId: state === "unrelated" ? "other" : "resume",
            },
          };
        }
        if (method === "agent.wait") {
          if (params?.runId === "resume" && ++polls > 2) {
            return live.promise;
          }
          return { status: "timeout" };
        }
        return {};
      },
    });
    const { runId, result, settlement } = await h.active();
    messages.push(spawn(runId, "a"));
    await h.chat(runId, { yielded: true });
    h.agent.handleGatewayDisconnect("closed");
    messages.push(completion("resume", "a"));
    if (!running && state !== "silent") {
      messages.push({
        ...answer(state === "unrelated" || state === "wrong row" ? "other" : "resume", "saved"),
        stopReason: state === "narration" ? "toolUse" : "stop",
      });
    }
    h.agent.handleGatewayReconnect();
    if (running) {
      await vi.waitFor(() => expect(polls).toBe(3));
      expect(settlement).not.toHaveBeenCalled();
      messages.push(answer("resume", "live"));
      live.resolve({ status: "ok" });
    }
    await vi.waitFor(() => expect(settlement).toHaveBeenCalledOnce());
    await expect(result).resolves.toEqual({ stopReason: "end_turn" });
    const expected = running
      ? "live"
      : state === "saved"
        ? "saved"
        : expect.stringContaining("Check the session history");
    expect(messageChunks(h.sessionUpdate)).toEqual(state === "silent" ? [] : [expected]);
  },
);

it("shows a missed tool start before a live result when reconnect adopts a continuation", async () => {
  const messages: unknown[] = [];
  const snapshot = createDeferred<unknown>();
  const resumed = createDeferred<{ status: string }>();
  const adopted = createDeferred();
  const h = createPromptScenario({
    request: (method, params) => {
      if (method === "chat.history") {
        return params?.resumeToolEventsForRun === "resume" ? snapshot.promise : { messages };
      }
      if (method === "agent.wait" && params?.runId === "resume") {
        adopted.resolve();
        return resumed.promise;
      }
      return method === "agent.wait" ? { status: "timeout" } : {};
    },
  });
  const { runId, result } = await h.active();
  messages.push(spawn(runId, "a"));
  await h.chat(runId, { yielded: true });
  h.agent.handleGatewayDisconnect("closed");
  messages.push(completion("resume", "a"));
  h.agent.handleGatewayReconnect();
  await adopted.promise;
  const event = { sessionKey: h.sessionKey, runId: "resume", stream: "tool" };
  const tool = { toolCallId: "read", name: "read" };
  const finish = h.event("agent", {
    ...event,
    seq: 2,
    data: { ...tool, phase: "result", result: "ok" },
  });
  snapshot.resolve({
    inFlightRun: {
      runId: "resume",
      text: "",
      events: [{ ...event, seq: 1, data: { ...tool, phase: "start" } }],
    },
  });
  await finish;
  expect(
    h.sessionUpdate.mock.calls.flatMap(([{ update }]) =>
      update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update"
        ? [[update.toolCallId, update.status]]
        : [],
    ),
  ).toEqual([
    ["read", "in_progress"],
    ["read", "completed"],
  ]);
  messages.push(answer("resume", "done"));
  resumed.resolve({ status: "ok" });
  await expect(result).resolves.toEqual({ stopReason: "end_turn" });
  expect(messageChunks(h.sessionUpdate)).toEqual(["done"]);
});
