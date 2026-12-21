import { beforeEach, expect, it } from "vitest";
import { prepareChatHistoryRecoveryMessages } from "../gateway/chat-display-projection.core.js";
import {
  createAgentEventHandler,
  createChatRunState,
  createSessionEventSubscriberRegistry,
  createSessionMessageSubscriberRegistry,
} from "../gateway/server-chat.js";
import {
  emitAgentEvent,
  emitAgentEventWithAssistantSourceIfCurrent,
  onAgentEvent,
} from "../infra/agent-events.js";
import { createNestedToolActivity } from "../sessions/nested-tool-activity.js";
import { createPromptScenario } from "./translator.scenario.test-support.js";

async function createHarness() {
  const harness = createPromptScenario({ send: () => ({}) });
  const { result: prompt, sent } = harness.start();
  const runId = await sent;
  const send = (event: string, payload: Record<string, unknown>) =>
    harness.event(event, { runId, ...payload });
  const chat = (text: string, options: Record<string, unknown> = {}) =>
    send("chat", { state: "delta", message: { content: [{ type: "text", text }] }, ...options });
  const preamble = (itemId: string, progressText: string, options: Record<string, unknown> = {}) =>
    send("agent", {
      stream: "item",
      data: { kind: "preamble", itemId, progressText },
      preamble: { retainedText: "" },
      ...options,
    });
  let toolSeq = 0;
  const tool = (toolCallId: string, phase: "start" | "result", textLengthBeforeTool?: number) =>
    send("agent", {
      seq: ++toolSeq,
      stream: "tool",
      data: { phase, name: "read", toolCallId, textLengthBeforeTool },
    });
  const round = async (id = "read") => {
    await tool(id, "start");
    await tool(id, "result");
  };
  const finish = async (text = "Done.") => {
    await chat(text, { state: "final" });
    return prompt;
  };
  const answer = async (text: string) => {
    await chat(text);
    await chat("", { replace: true });
    return finish(text);
  };
  const updates = () =>
    harness.sessionUpdate.mock.calls.flatMap(([{ update }]) => {
      if (update.sessionUpdate === "agent_message_chunk") {
        return ["text" in update.content ? update.content.text : undefined];
      }
      return update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update"
        ? [`${update.toolCallId}:${update.status}`]
        : [];
    });
  return { ...harness, prompt, answer, chat, preamble, tool, round, finish, updates, runId };
}

let h: Awaited<ReturnType<typeof createHarness>>;
const readUpdates = ["read:in_progress", "read:completed"];
beforeEach(async () => {
  h = await createHarness();
});

it("preserves narration and the answer when the replacement is deferred", async () => {
  const answer = "OK.";
  const narration = "I will read the sample now.";
  await h.chat("I will");
  await h.preamble("commentary", narration);
  await h.preamble("commentary", narration);
  await h.round();
  await h.chat("", { replace: true });
  await h.answer(answer);
  expect(h.updates()).toEqual(["I will", " read the sample now.", ...readUpdates, answer]);
});

it("delivers the complete answer after two tool rounds", async () => {
  const answer = "Verified.";
  const expected: string[] = [];
  for (let round = 0; round < 2; round++) {
    const narration = round === 0 ? "I will read the sample now." : "Checking again.";
    await h.chat(narration);
    await h.chat("", { replace: true });
    await h.preamble(`commentary-${round}`, narration);
    await h.preamble(`commentary-${round}`, narration);
    await h.round(`read-${round}`);
    expected.push(narration, `read-${round}:in_progress`, `read-${round}:completed`);
  }
  await expect(h.answer(answer)).resolves.toEqual({ stopReason: "end_turn" });
  expect(h.updates()).toEqual([...expected, answer]);
});

it("finishes a partially streamed answer when the final omits the pre-tool text", async () => {
  await h.chat("Checking.");
  await h.tool("read", "start", "Checking.".length);
  await h.tool("read", "result");
  await h.chat("Checking.\n\nIt's");
  await h.chat("", { replace: true });
  await expect(h.finish("It's noon.")).resolves.toEqual({ stopReason: "end_turn" });
  expect(h.updates()).toEqual(["Checking.", ...readUpdates, "\n\nIt's", " noon."]);
});

it("delivers missed tool calls and results once before ending a reconnected prompt", async () => {
  const { runId, sessionKey } = h;
  await h.tool("reused", "start");
  await h.tool("read", "start");
  const result = { content: [{ type: "text", text: "File not found" }] };
  const event = (seq: number, data: Record<string, unknown>) => ({
    sessionKey,
    runId,
    seq,
    stream: "tool",
    data,
  });
  const events = [
    event(3, { phase: "result", toolCallId: "reused", isError: true, result }),
    event(4, { phase: "result", toolCallId: "read", isError: true, result }),
    event(5, { phase: "start", toolCallId: "offline", name: "read" }),
    event(6, { phase: "result", toolCallId: "offline", result: "file contents" }),
  ];
  const history = Promise.withResolvers<unknown>();
  h.request.mockImplementation(async (method) =>
    method === "chat.history" ? history.promise : {},
  );
  h.agent.handleGatewayDisconnect("closed");
  h.agent.handleGatewayReconnect();
  await h.tool("reused", "result");
  await h.tool("reused", "start");
  const final = h.finish("Finished.");
  history.resolve({ inFlightRun: { runId, text: "", events } });
  await expect(final).resolves.toEqual({ stopReason: "end_turn" });
  expect(h.updates()).toEqual([
    "reused:in_progress",
    "read:in_progress",
    "reused:completed",
    "reused:in_progress",
    "read:failed",
    "offline:in_progress",
    "offline:completed",
    "Finished.",
  ]);
  expect(h.sessionUpdate).toHaveBeenCalledWith(
    expect.objectContaining({
      update: expect.objectContaining({ toolCallId: "read", status: "failed", rawOutput: result }),
    }),
  );
});

it("restores a running tool from history when its events have left the live snapshot", async () => {
  await h.tool("read", "start");
  const content = [{ type: "text", text: "File contents" }];
  const metadata = { runId: h.runId };
  const later = {
    ...metadata,
    sessionKey: h.sessionKey,
    stream: "tool",
    data: { phase: "start", toolCallId: "later", name: "read" },
  };
  h.request.mockImplementation(async (method, params) => {
    if (method !== "chat.history") {
      return {};
    }
    return params?.limit === 1
      ? { inFlightRun: { ...metadata, text: "", events: [later] } }
      : {
          messages: [
            {
              role: "assistant",
              content: [{ type: "toolCall", id: "read", name: "read" }],
              __openclaw: metadata,
            },
            { role: "toolResult", toolCallId: "read", content, __openclaw: metadata },
          ],
        };
  });
  h.agent.handleGatewayDisconnect("closed");
  h.agent.handleGatewayReconnect();
  await expect.poll(h.updates).toContain("read:completed");
  await h.finish();
});

it.each([false, true])(
  "recovers the post-tool answer from saved history (cumulative=%s)",
  async (cumulative) => {
    const narration = "Reading the file.";
    const answer = "The file names two colors.";
    await h.chat(narration);
    await h.tool("read", "start", narration.length);
    await h.tool("read", "result");
    await h.chat(narration + "\n\nThe file");
    h.request.mockImplementation(async (method) => {
      if (method === "agent.wait") {
        return { status: "ok", terminalReply: { disposition: "visible" } };
      }
      return method === "chat.history"
        ? {
            messages: [
              {
                role: "assistant",
                content: cumulative ? narration + "\n\n" + answer : answer,
                __openclaw: { runId: h.runId },
              },
            ],
          }
        : {};
    });
    h.agent.handleGatewayDisconnect("closed");
    h.agent.handleGatewayReconnect();
    await expect(h.prompt).resolves.toEqual({ stopReason: "end_turn" });
    expect(h.updates()).toEqual([narration, ...readUpdates, "\n\nThe file", " names two colors."]);
  },
);

it.each(["complete", "error", "partial", "omitted", "nested", "nested-offline"])(
  "finishes a tool from committed history after its turn ended offline (%s)",
  async (outcome) => {
    const isError = outcome === "error";
    const partial = outcome === "partial";
    const omitted = outcome === "omitted";
    if (outcome !== "nested-offline") {
      await h.tool("read", "start");
    }
    const content = [{ type: "text", text: isError ? "File not found" : "File contents" }];
    const metadata = { runId: h.runId };
    let savedResult: unknown = isError
      ? { role: "toolResult", toolCallId: "read", isError, content, __openclaw: metadata }
      : {
          role: partial || omitted ? "user" : "assistant",
          content: [
            {
              type: "tool_result",
              tool_use_id: "read",
              content: omitted ? "Omitted by the importer" : content,
              is_error: isError,
              ...(omitted ? { __openclaw: { truncated: true, reason: "oversized" } } : {}),
            },
          ],
          __openclaw: partial ? { ...metadata, id: "result", truncated: true } : metadata,
        };
    if (outcome.startsWith("nested")) {
      [savedResult] = prepareChatHistoryRecoveryMessages([
        createNestedToolActivity({
          runId: h.runId,
          scopeId: "cell",
          afterEntryId: null,
          startOrder: 0,
          parentToolCallId: "exec",
          toolCallId: "read",
          toolName: "read",
          input: { path: "colors.txt" },
          result: { content },
          isError,
          startedAt: 1,
          timestamp: 2,
        }),
      ]);
    }
    h.request.mockImplementation(async (method) => {
      if (method === "agent.wait") {
        return { status: "ok", terminalReply: { disposition: isError ? "silent" : "visible" } };
      }
      return method === "chat.history"
        ? {
            messages: [
              { role: "user", __openclaw: { idempotencyKey: h.runId + ":user" } },
              savedResult,
              { role: "assistant", content: "Finished.", __openclaw: metadata },
            ],
          }
        : {};
    });
    h.agent.handleGatewayDisconnect("closed");
    h.agent.handleGatewayReconnect();
    await expect(h.prompt).resolves.toEqual({ stopReason: "end_turn" });
    expect(h.updates()).toEqual([
      "read:in_progress",
      isError ? "read:failed" : "read:completed",
      ...(isError ? [] : ["Finished."]),
    ]);
    const displayed = omitted ? [] : [...content];
    if (partial || omitted) {
      displayed.push({ type: "text", text: "The full output is unavailable." });
    }
    expect(h.sessionUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          toolCallId: "read",
          ...(partial || omitted ? { rawOutput: undefined } : {}),
          content: displayed.map((block) => ({ type: "content", content: block })),
        }),
      }),
    );
  },
);

it("replays tools completed offline from committed history without duplicating live tools", async () => {
  const narration = "Reading the file.";
  const answer = "The file names two colors.";
  const content = [{ type: "text", text: "blue and green" }];
  const args = { path: "colors.txt" };
  const metadata = { runId: h.runId };
  const toolStart = (id: string) => ({ type: "toolCall", id, name: "read", arguments: args });
  const toolResult = (toolCallId: string) => ({
    role: "toolResult",
    toolCallId,
    content,
    __openclaw: metadata,
  });
  await h.round("live");
  await h.chat(narration);
  h.request.mockImplementation(async (method, params) => {
    if (method === "agent.wait") {
      return { status: "ok", terminalReply: { disposition: "visible" } };
    }
    if (method === "chat.history" && params?.limit === 200) {
      return {
        messages: [
          { role: "user", __openclaw: { idempotencyKey: h.runId + ":user" } },
          {
            role: "assistant",
            content: [toolStart("foreign")],
            __openclaw: { runId: "another-run" },
          },
          {
            role: "assistant",
            content: [toolStart("live"), toolStart("offline"), toolStart("parallel")],
            __openclaw: metadata,
          },
          toolResult("live"),
          toolResult("offline"),
          toolResult("parallel"),
          toolResult("foreign"),
          { role: "assistant", content: narration + "\n\n" + answer, __openclaw: metadata },
        ],
      };
    }
    return {};
  });
  h.agent.handleGatewayDisconnect("closed");
  h.agent.handleGatewayReconnect();

  await expect(h.prompt).resolves.toEqual({ stopReason: "end_turn" });
  expect(h.updates()).toEqual([
    "live:in_progress",
    "live:completed",
    narration,
    "offline:in_progress",
    "parallel:in_progress",
    "offline:completed",
    "parallel:completed",
    "\n\n" + answer,
  ]);
  expect(h.sessionUpdate).toHaveBeenCalledWith(
    expect.objectContaining({
      update: expect.objectContaining({
        sessionUpdate: "tool_call",
        toolCallId: "offline",
        rawInput: args,
      }),
    }),
  );
  expect(h.sessionUpdate).toHaveBeenCalledWith(
    expect.objectContaining({
      update: expect.objectContaining({
        toolCallId: "offline",
        status: "completed",
        content: [{ type: "content", content: content[0] }],
      }),
    }),
  );
});

it("finishes an offline tool before reporting an empty timeout", async () => {
  await h.tool("read", "start");
  const result = { type: "tool_result", tool_use_id: "read", content: "File contents" };
  h.request.mockImplementation(async (method) =>
    method === "agent.wait"
      ? { status: "timeout", endedAt: 1, terminalReply: { disposition: "empty" } }
      : { messages: [{ role: "assistant", content: [result], __openclaw: { runId: h.runId } }] },
  );
  h.agent.handleGatewayDisconnect("closed");
  h.agent.handleGatewayReconnect();
  await expect(h.prompt).resolves.toEqual({ stopReason: "cancelled" });
  expect(h.updates()).toEqual([
    ...readUpdates,
    "[OpenClaw interruption] The run timed out before replying.",
  ]);
});

it("finishes the answer after reconnecting during an unseen tool call", async () => {
  const text = "Reading the file.";
  const { runId } = h;
  const start = { runId, stream: "tool", data: { phase: "start", bufferEnd: text.length } };
  const next = { runId, stream: "tool", data: { phase: "start" } };
  h.request.mockImplementation(async (method) =>
    method === "chat.history" ? { inFlightRun: { runId, text, events: [start, next] } } : {},
  );
  await h.chat(text);
  h.agent.handleGatewayDisconnect("closed");
  h.agent.handleGatewayReconnect();
  await h.chat(text + "\n\nThe file");
  await expect(h.finish("The file names two colors.")).resolves.toEqual({ stopReason: "end_turn" });
  expect(h.updates()).toEqual([text, "\n\nThe file", " names two colors."]);
});

it("delivers the answer after disconnecting partway through narration", async () => {
  const { runId } = h;
  const narration = "Reading the file.";
  const answer = "The file names two colors.";
  await h.chat("Reading");
  h.agent.handleGatewayDisconnect("closed");
  const events = [{ runId, stream: "tool", data: { phase: "start", bufferEnd: narration.length } }];
  h.request.mockImplementation(async (method) =>
    method === "chat.history"
      ? { inFlightRun: { runId, text: narration + "\n\nThe file", events } }
      : { status: "timeout" },
  );
  h.agent.handleGatewayReconnect();
  await expect(h.finish(answer)).resolves.toEqual({ stopReason: "end_turn" });
  expect(h.updates()).toEqual(["Reading", answer]);
});

it("ignores an incompatible final when a live tool offset exceeds the displayed text", async () => {
  await h.chat("Earlier answer.");
  await h.tool("read", "start", 40);
  await h.tool("read", "result");
  await expect(h.finish("Rewritten answer.")).resolves.toEqual({ stopReason: "end_turn" });
  expect(h.updates()).toEqual(["Earlier answer.", ...readUpdates]);
});

it("streams preamble-only snapshots once per item before the tool", async () => {
  const pending = [
    h.preamble("first", "Checking"),
    h.preamble("first", "Checking again."),
    h.preamble("first", "Checking again."),
    h.tool("read-1", "start"),
    h.tool("read-1", "result"),
    h.preamble("second", "Checking again."),
    h.tool("read-2", "start"),
    h.tool("read-2", "result"),
  ];
  await Promise.all(pending);
  await h.finish();
  expect(h.updates()).toEqual([
    "Checking",
    " again.",
    "read-1:in_progress",
    "read-1:completed",
    "Checking again.",
    "read-2:in_progress",
    "read-2:completed",
    "Done.",
  ]);
});

it("resumes commentary from the last emitted snapshot after a divergent snapshot", async () => {
  await h.preamble("commentary", "Checking files");
  await h.preamble("commentary", "Reading files");
  await h.preamble("commentary", "Checking files now");
  await h.finish();
  expect(h.updates()).toEqual(["Checking files", " now", "Done."]);
});

it("advances an item's boundary within an already displayed multi-item preview", async () => {
  await h.chat("Checking files.\nReading config.");
  await h.preamble("first", "Checking");
  await h.preamble("first", "Checking files.", { preamble: {} });
  await h.preamble("second", "Reading config.", { preamble: {} });
  await h.finish();
  expect(h.updates()).toEqual(["Checking files.\nReading config.", "Done."]);
});

it.each([
  { deferred: false, held: false },
  { deferred: true, held: false },
  { deferred: false, held: true },
])(
  "keeps an earlier answer prefix (deferred=$deferred, held=$held)",
  async ({ deferred, held }) => {
    if (!held) {
      await h.chat("First answer.");
      await h.chat("First answer.\n\nChecking again.");
      if (!deferred) {
        await h.chat("First answer.", { replace: true });
      }
    }
    await h.preamble("commentary", "Checking again.", {
      preamble: { retainedText: "First answer." },
    });
    if (deferred && !held) {
      await h.chat("First answer.", { replace: true });
    }
    await h.round();
    await h.finish("First answer.\n\nDone.");
    const prefix = held
      ? ["First answer.\n\nChecking again."]
      : ["First answer.", "\n\nChecking again."];
    expect(h.updates()).toEqual([...prefix, ...readUpdates, "\n\nDone."]);
  },
);

it("keeps a distinct preamble with identical text and ignores unprojected or foreign events", async () => {
  await h.chat("Answer.");
  await h.chat("", { replace: true });
  await h.preamble("legacy", "Checking.", { preamble: undefined });
  await h.preamble("foreign", "Answer.", { runId: "other-run" });
  await h.preamble("unrelated", "Answer.", { preamble: {} });
  await h.finish("Answer.");
  expect(h.updates()).toEqual(["Answer.", "Answer."]);
});

it("delivers replaced ACPX post-tool answers through Gateway event projection and retires live text", async () => {
  const sessionKey = "agent:main:main";
  const scenario = createPromptScenario({ send: () => ({}) });
  const { result: prompt, sent } = scenario.start();
  const runId = await sent;
  const itemId = `${runId}:acp:assistant`;
  const chatRunState = createChatRunState();
  chatRunState.registry.add(runId, { sessionKey, clientRunId: runId });
  chatRunState.toolEventRecipients.add(runId, "acp-conn");
  const pendingDeliveries: Array<Promise<void>> = [];
  const forward = (event: string, payload: unknown) => {
    if (event === "chat" || event === "agent") {
      pendingDeliveries.push(scenario.event(event, payload as Record<string, unknown>));
    }
  };
  const handler = createAgentEventHandler({
    broadcast: forward,
    broadcastToConnIds: forward,
    nodeSendToSession: () => {},
    nodeHasSessionSubscribers: () => false,
    agentRunSeq: new Map(),
    chatRunState,
    resolveSessionKeyForRun: () => sessionKey,
    clearAgentRunContext: () => {},
    toolEventRecipients: chatRunState.toolEventRecipients,
    sessionEventSubscribers: createSessionEventSubscriberRegistry(),
    sessionMessageSubscribers: createSessionMessageSubscriberRegistry(),
    loadGatewaySessionLifecycleSnapshotForEvent: () => ({ row: null }),
    persistGatewaySessionLifecycleEventForEvent: async () => undefined,
  });
  const unsubscribe = onAgentEvent((evt) => {
    if (evt.runId === runId) {
      pendingDeliveries.push(Promise.resolve(handler(evt)));
    }
  });
  try {
    emitAgentEvent({
      runId,
      sessionKey,
      stream: "assistant",
      data: {
        itemId,
        text: "Checking reminders...",
        delta: "Checking reminders...",
        replaceable: true,
      },
    });
    emitAgentEvent({
      runId,
      sessionKey,
      stream: "tool",
      data: {
        phase: "start",
        name: "read",
        toolCallId: "t-1",
        args: {},
        followsAssistantText: true,
      },
    });
    emitAgentEvent({
      runId,
      sessionKey,
      stream: "tool",
      data: { phase: "result", name: "read", toolCallId: "t-1", result: "ok" },
    });
    emitAgentEventWithAssistantSourceIfCurrent(
      {
        runId,
        sessionKey,
        stream: "item",
        data: {
          kind: "preamble",
          itemId: `${runId}:acp:commentary:1`,
          phase: "end",
          progressText: "Checking reminders...",
        },
      },
      undefined,
      { itemId, text: "", replace: true },
    );
    emitAgentEvent({
      runId,
      sessionKey,
      stream: "assistant",
      data: {
        itemId,
        text: "Adding reminder...",
        delta: "",
        replace: true,
        replaceable: true,
      },
    });
    emitAgentEvent({
      runId,
      sessionKey,
      stream: "tool",
      data: {
        phase: "start",
        name: "write",
        toolCallId: "t-2",
        args: {},
        followsAssistantText: true,
      },
    });
    emitAgentEvent({
      runId,
      sessionKey,
      stream: "tool",
      data: { phase: "result", name: "write", toolCallId: "t-2", result: "ok" },
    });
    emitAgentEventWithAssistantSourceIfCurrent(
      {
        runId,
        sessionKey,
        stream: "item",
        data: {
          kind: "preamble",
          itemId: `${runId}:acp:commentary:2`,
          phase: "end",
          progressText: "Adding reminder...",
        },
      },
      undefined,
      { itemId, text: "", replace: true },
    );
    emitAgentEvent({
      runId,
      sessionKey,
      stream: "assistant",
      data: {
        itemId,
        text: "Set for ",
        delta: "",
        replace: true,
        replaceable: true,
      },
    });
    emitAgentEvent({
      runId,
      sessionKey,
      stream: "assistant",
      data: {
        itemId,
        text: "Set for 8:00 AM.",
        delta: "8:00 AM.",
        replaceable: true,
      },
    });
    chatRunState.flushPendingText(runId);
    chatRunState.retireBuffer(runId, [itemId]);
    expect(chatRunState.resolveBuffer(runId)).toMatchObject({ text: "", suppress: true });
    expect(chatRunState.resolveBuffer(runId, { final: true })).toMatchObject({
      text: "Set for 8:00 AM.",
      displayText: "",
    });
    emitAgentEvent({
      runId,
      sessionKey,
      stream: "lifecycle",
      data: { phase: "end" },
    });
    await Promise.all(pendingDeliveries);
    await expect(prompt).resolves.toEqual({ stopReason: "end_turn" });
    const updates = scenario.sessionUpdate.mock.calls.flatMap(([{ update }]) => {
      if (update.sessionUpdate === "agent_message_chunk") {
        return ["text" in update.content ? update.content.text : undefined];
      }
      return update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update"
        ? [`${update.toolCallId}:${update.status}`]
        : [];
    });
    expect(updates).toEqual([
      "Checking reminders...",
      "t-1:in_progress",
      "t-1:completed",
      "Adding reminder...",
      "t-2:in_progress",
      "t-2:completed",
      "Set for",
      " 8:00 AM.",
    ]);
  } finally {
    unsubscribe();
    await handler.dispose();
    chatRunState.clear();
  }
});

it("streams between-tool updates inline when the live buffer retires each turn", async () => {
  await h.chat("Checking skills.");
  await h.round("t-1");
  await h.chat("Checking repo.", { replace: true });
  await h.round("t-2");
  await h.chat("Done.", { replace: true });
  await expect(h.finish("Done.")).resolves.toEqual({ stopReason: "end_turn" });
  expect(h.updates()).toEqual([
    "Checking skills.",
    "t-1:in_progress",
    "t-1:completed",
    "Checking repo.",
    "t-2:in_progress",
    "t-2:completed",
    "Done.",
  ]);
});

it("avoids replaying retired between-tool updates during committed reply recovery", async () => {
  h.request.mockImplementation(async (method) =>
    method === "chat.history"
      ? {
          messages: [
            {
              role: "assistant",
              content: [{ type: "text", text: "Checking skills." }],
              __openclaw: { runId: h.runId },
            },
            {
              role: "assistant",
              content: [{ type: "text", text: "Checking repo." }],
              __openclaw: { runId: h.runId },
            },
          ],
        }
      : {},
  );
  await h.chat("Checking skills.");
  await h.chat("", { replace: true });
  await h.round("t-1");
  await h.chat("Checking repo.");
  await h.round("t-2");
  await h.event("chat", { runId: h.runId, state: "final" });
  await expect(h.prompt).resolves.toEqual({ stopReason: "end_turn" });
  expect(h.updates()).toEqual([
    "Checking skills.",
    "t-1:in_progress",
    "t-1:completed",
    "Checking repo.",
    "t-2:in_progress",
    "t-2:completed",
  ]);
});

it("streams retired non-commentary turns inline through Gateway event projection", async () => {
  const sessionKey = "agent:main:main";
  const scenario = createPromptScenario({ send: () => ({}) });
  const { result: prompt, sent } = scenario.start();
  const runId = await sent;
  const chatRunState = createChatRunState();
  chatRunState.registry.add(runId, { sessionKey, clientRunId: runId });
  chatRunState.toolEventRecipients.add(runId, "acp-conn");
  const pendingDeliveries: Array<Promise<void>> = [];
  const forward = (event: string, payload: unknown) => {
    if (event === "chat" || event === "agent") {
      pendingDeliveries.push(scenario.event(event, payload as Record<string, unknown>));
    }
  };
  const handler = createAgentEventHandler({
    broadcast: forward,
    broadcastToConnIds: forward,
    nodeSendToSession: () => {},
    nodeHasSessionSubscribers: () => false,
    agentRunSeq: new Map(),
    chatRunState,
    resolveSessionKeyForRun: () => sessionKey,
    clearAgentRunContext: () => {},
    toolEventRecipients: chatRunState.toolEventRecipients,
    sessionEventSubscribers: createSessionEventSubscriberRegistry(),
    sessionMessageSubscribers: createSessionMessageSubscriberRegistry(),
    loadGatewaySessionLifecycleSnapshotForEvent: () => ({ row: null }),
    persistGatewaySessionLifecycleEventForEvent: async () => undefined,
  });
  const unsubscribe = onAgentEvent((evt) => {
    if (evt.runId === runId) {
      pendingDeliveries.push(Promise.resolve(handler(evt)));
    }
  });
  try {
    emitAgentEvent({
      runId,
      sessionKey,
      stream: "assistant",
      data: { itemId: `${runId}:turn:1`, text: "Checking skills.", delta: "Checking skills." },
    });
    chatRunState.flushPendingText(runId);
    emitAgentEvent({
      runId,
      sessionKey,
      stream: "tool",
      data: { phase: "start", name: "read", toolCallId: "t-1", args: {} },
    });
    chatRunState.retireBuffer(runId, [`${runId}:turn:1`]);
    emitAgentEvent({
      runId,
      sessionKey,
      stream: "tool",
      data: { phase: "result", name: "read", toolCallId: "t-1", result: "ok" },
    });
    emitAgentEvent({
      runId,
      sessionKey,
      stream: "assistant",
      data: { itemId: `${runId}:turn:2`, text: "Checking repo.", delta: "Checking repo." },
    });
    chatRunState.flushPendingText(runId);
    emitAgentEvent({
      runId,
      sessionKey,
      stream: "tool",
      data: { phase: "start", name: "exec", toolCallId: "t-2", args: {} },
    });
    chatRunState.retireBuffer(runId, [`${runId}:turn:2`]);
    emitAgentEvent({
      runId,
      sessionKey,
      stream: "tool",
      data: { phase: "result", name: "exec", toolCallId: "t-2", result: "ok" },
    });
    emitAgentEvent({
      runId,
      sessionKey,
      stream: "assistant",
      data: { itemId: `${runId}:turn:3`, text: "All done.", delta: "All done." },
    });
    chatRunState.flushPendingText(runId);
    emitAgentEvent({
      runId,
      sessionKey,
      stream: "lifecycle",
      data: { phase: "end" },
    });
    await Promise.all(pendingDeliveries);
    await expect(prompt).resolves.toEqual({ stopReason: "end_turn" });
    const updates = scenario.sessionUpdate.mock.calls.flatMap(([{ update }]) => {
      if (update.sessionUpdate === "agent_message_chunk") {
        return ["text" in update.content ? update.content.text : undefined];
      }
      return update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update"
        ? [`${update.toolCallId}:${update.status}`]
        : [];
    });
    expect(updates).toEqual([
      "Checking skills.",
      "t-1:in_progress",
      "t-1:completed",
      "Checking repo.",
      "t-2:in_progress",
      "t-2:completed",
      "All done.",
    ]);
  } finally {
    unsubscribe();
    await handler.dispose();
    chatRunState.clear();
  }
});

it("emits only the unsent final answer during committed reply recovery after retired turns", async () => {
  h.request.mockImplementation(async (method) =>
    method === "chat.history"
      ? {
          messages: [
            {
              role: "assistant",
              content: [{ type: "text", text: "Checking skills." }],
              __openclaw: { runId: h.runId },
            },
            {
              role: "assistant",
              content: [{ type: "text", text: "Checking repo." }],
              __openclaw: { runId: h.runId },
            },
            {
              role: "assistant",
              content: [{ type: "text", text: "All done." }],
              __openclaw: { runId: h.runId },
            },
          ],
        }
      : {},
  );
  await h.chat("Checking skills.");
  await h.round("t-1");
  await h.chat("Checking repo.", { replace: true });
  await h.round("t-2");
  await h.event("chat", { runId: h.runId, state: "final" });
  await expect(h.prompt).resolves.toEqual({ stopReason: "end_turn" });
  expect(h.updates()).toEqual([
    "Checking skills.",
    "t-1:in_progress",
    "t-1:completed",
    "Checking repo.",
    "t-2:in_progress",
    "t-2:completed",
    "\n\nAll done.",
  ]);
});

it("avoids duplicating repeated retired turns when the final snapshot is cumulative", async () => {
  await h.chat("Checking.");
  await h.round("t-1");
  await h.chat("", { replace: true });
  await h.chat("Checking.");
  await expect(h.finish("Checking.\n\nChecking.")).resolves.toEqual({ stopReason: "end_turn" });
  expect(h.updates()).toEqual(["Checking.", "t-1:in_progress", "t-1:completed", "Checking."]);
});

it("keeps delivery credit on cumulative replacement snapshots after a tool", async () => {
  await h.chat("Checking.");
  await h.round("t-1");
  await h.chat("Checking.\n\nDone.", { replace: true });
  await expect(h.finish("Checking.\n\nDone.")).resolves.toEqual({ stopReason: "end_turn" });
  expect(h.updates()).toEqual(["Checking.", "t-1:in_progress", "t-1:completed", "\n\nDone."]);
});

it("preserves tool-boundary reconciliation for answer-only finals after retired turns", async () => {
  await h.chat("Checking repo.");
  await h.round("t-1");
  await h.chat("Checking deps.", { replace: true });
  await h.tool("t-2", "start", "Checking deps.".length);
  await h.tool("t-2", "result");
  await expect(h.finish("Done.")).resolves.toEqual({ stopReason: "end_turn" });
  expect(h.updates()).toEqual([
    "Checking repo.",
    "t-1:in_progress",
    "t-1:completed",
    "Checking deps.",
    "t-2:in_progress",
    "t-2:completed",
    "Done.",
  ]);
});

it("completes a partially streamed answer-only final after retired turns", async () => {
  await h.chat("Checking repo.");
  await h.round("t-1");
  await h.chat("Checking deps.", { replace: true });
  await h.tool("t-2", "start", "Checking deps.".length);
  await h.tool("t-2", "result");
  await h.chat("Checking deps.\n\nIt's");
  await h.chat("", { replace: true });
  await expect(h.finish("It's noon.")).resolves.toEqual({ stopReason: "end_turn" });
  expect(h.updates()).toEqual([
    "Checking repo.",
    "t-1:in_progress",
    "t-1:completed",
    "Checking deps.",
    "t-2:in_progress",
    "t-2:completed",
    "\n\nIt's",
    " noon.",
  ]);
});

it("matches retired turns with trailing whitespace during committed reply recovery", async () => {
  h.request.mockImplementation(async (method) =>
    method === "chat.history"
      ? {
          messages: [
            {
              role: "assistant",
              content: [{ type: "text", text: "First. " }],
              __openclaw: { runId: h.runId },
            },
            {
              role: "assistant",
              content: [{ type: "text", text: "Second. " }],
              __openclaw: { runId: h.runId },
            },
            {
              role: "assistant",
              content: [{ type: "text", text: "Done." }],
              __openclaw: { runId: h.runId },
            },
          ],
        }
      : {},
  );
  await h.chat("First. ");
  await h.round("t-1");
  await h.chat("Second. ", { replace: true });
  await h.round("t-2");
  await h.event("chat", { runId: h.runId, state: "final" });
  await expect(h.prompt).resolves.toEqual({ stopReason: "end_turn" });
  expect(h.updates()).toEqual([
    "First.",
    "t-1:in_progress",
    "t-1:completed",
    "Second.",
    "t-2:in_progress",
    "t-2:completed",
    "\n\nDone.",
  ]);
});

it("reconciles cumulative replacement deltas against retired delivery credit", async () => {
  await h.chat("Checking skills.");
  await h.round("t-1");
  await h.chat("Checking repo.", { replace: true });
  await h.round("t-2");
  await h.chat("Checking skills.\n\nChecking repo.\n\nDone.", { replace: true });
  await expect(h.finish("Checking skills.\n\nChecking repo.\n\nDone.")).resolves.toEqual({
    stopReason: "end_turn",
  });
  expect(h.updates()).toEqual([
    "Checking skills.",
    "t-1:in_progress",
    "t-1:completed",
    "Checking repo.",
    "t-2:in_progress",
    "t-2:completed",
    "\n\nDone.",
  ]);
});

it("preserves delivery credit across partial buffer retirement", async () => {
  await h.chat("First.\n\nSecond.");
  await h.round("t-1");
  await h.chat("Second.", { replace: true });
  await h.chat("Done.", { replace: true });
  await expect(h.finish("First.\n\nSecond.\n\nDone.")).resolves.toEqual({
    stopReason: "end_turn",
  });
  expect(h.updates()).toEqual(["First.\n\nSecond.", "t-1:in_progress", "t-1:completed", "Done."]);
});

it("preserves next-turn indentation when matching retired prefixes during recovery", async () => {
  h.request.mockImplementation(async (method) =>
    method === "chat.history"
      ? {
          messages: [
            {
              role: "assistant",
              content: [{ type: "text", text: "First. " }],
              __openclaw: { runId: h.runId },
            },
            {
              role: "assistant",
              content: [{ type: "text", text: "    Second. " }],
              __openclaw: { runId: h.runId },
            },
            {
              role: "assistant",
              content: [{ type: "text", text: "Done." }],
              __openclaw: { runId: h.runId },
            },
          ],
        }
      : {},
  );
  await h.chat("First. ");
  await h.round("t-1");
  await h.chat("    Second. ", { replace: true });
  await h.round("t-2");
  await h.event("chat", { runId: h.runId, state: "final" });
  await expect(h.prompt).resolves.toEqual({ stopReason: "end_turn" });
  expect(h.updates()).toEqual([
    "First.",
    "t-1:in_progress",
    "t-1:completed",
    "    Second.",
    "t-2:in_progress",
    "t-2:completed",
    "\n\nDone.",
  ]);
});

it("matches contiguous retired spans during final reconciliation", async () => {
  await h.chat("First.");
  await h.round("t-1");
  await h.chat("Second.", { replace: true });
  await expect(h.finish("First.Second.Done.")).resolves.toEqual({ stopReason: "end_turn" });
  expect(h.updates()).toEqual(["First.", "t-1:in_progress", "t-1:completed", "Second.", "Done."]);
});

it("rebases textLengthBeforeTool when partial buffer retirement preserves a surviving suffix", async () => {
  await h.chat("First.\n\nSecond.");
  await h.tool("t-1", "start", "First.\n\nSecond.".length);
  await h.tool("t-1", "result");
  await h.chat("Second.", { replace: true });
  await expect(h.finish("Done.")).resolves.toEqual({ stopReason: "end_turn" });
  expect(h.updates()).toEqual(["First.\n\nSecond.", "t-1:in_progress", "t-1:completed", "Done."]);
});

it("preserves delivery credit when retirement removes a middle item", async () => {
  await h.chat("First.\n\nSecond.\n\nThird.");
  await h.round("t-1");
  await h.chat("First.\n\nThird.", { replace: true });
  await h.chat("First.\n\nThird.\n\nDone");
  await h.chat("First.\n\nThird.\n\nDone.");
  await expect(h.finish("First.\n\nSecond.\n\nThird.\n\nDone.")).resolves.toEqual({
    stopReason: "end_turn",
  });
  expect(h.updates()).toEqual([
    "First.\n\nSecond.\n\nThird.",
    "t-1:in_progress",
    "t-1:completed",
    "\n\nDone",
    ".",
  ]);
});

it("preserves a retired turn's leading newline during committed reply recovery", async () => {
  h.request.mockImplementation(async (method) =>
    method === "chat.history"
      ? {
          messages: [
            {
              role: "assistant",
              content: [{ type: "text", text: "First." }],
              __openclaw: { runId: h.runId },
            },
            {
              role: "assistant",
              content: [{ type: "text", text: "\nSecond." }],
              __openclaw: { runId: h.runId },
            },
            {
              role: "assistant",
              content: [{ type: "text", text: "Done." }],
              __openclaw: { runId: h.runId },
            },
          ],
        }
      : {},
  );
  await h.chat("First.");
  await h.round("t-1");
  await h.chat("\nSecond.", { replace: true });
  await h.round("t-2");
  await h.event("chat", { runId: h.runId, state: "final" });
  await expect(h.prompt).resolves.toEqual({ stopReason: "end_turn" });
  expect(h.updates()).toEqual([
    "First.",
    "t-1:in_progress",
    "t-1:completed",
    "\nSecond.",
    "t-2:in_progress",
    "t-2:completed",
    "\n\nDone.",
  ]);
});

it("preserves delivery credit when new text follows a retired trailing item", async () => {
  await h.chat("First.\n\nSecond.\n\nThird.");
  await h.round("t-1");
  await h.chat("First.\n\nSecond.", { replace: true });
  await h.chat("First.\n\nSecond.\n\nDone");
  await expect(h.finish("First.\n\nSecond.\n\nThird.\n\nDone. The answer is 42.")).resolves.toEqual(
    { stopReason: "end_turn" },
  );
  expect(h.updates()).toEqual([
    "First.\n\nSecond.\n\nThird.",
    "t-1:in_progress",
    "t-1:completed",
    "\n\nDone",
    ". The answer is 42.",
  ]);
});

it("matches a shorter inline separator before an indented retired span", async () => {
  await h.chat("First. ");
  await h.round("t-1");
  await h.chat("  Second.", { replace: true });
  await expect(h.finish("First.   Second.Done.")).resolves.toEqual({ stopReason: "end_turn" });
  expect(h.updates()).toEqual(["First.", "t-1:in_progress", "t-1:completed", "  Second.", "Done."]);
});

it("preserves delivery credit when only the first item survives trailing retirement", async () => {
  await h.chat("Ok\n\nDone.");
  await h.round("t-1");
  await h.chat("Ok", { replace: true });
  await h.chat("Ok\n\nSecond.");
  await expect(h.finish("Ok\n\nDone.\n\nSecond. Third.")).resolves.toEqual({
    stopReason: "end_turn",
  });
  expect(h.updates()).toEqual([
    "Ok\n\nDone.",
    "t-1:in_progress",
    "t-1:completed",
    "\n\nSecond.",
    " Third.",
  ]);
});
