import { Value } from "typebox/value";
import { expect, it, vi } from "vitest";
import { ChatEventSchema } from "../../packages/gateway-protocol/src/schema/logs-chat.js";
import { extractText } from "../../ui/src/lib/chat/message-extract.ts";
import { handleChatGatewayEvent } from "../../ui/src/pages/chat/chat-gateway.ts";
import {
  activeHistory,
  createState,
  type TestState,
} from "../../ui/src/pages/chat/chat-history.inflight.test-support.ts";
import { loadChatHistory } from "../../ui/src/pages/chat/chat-history.ts";
import { buildChatItems } from "../../ui/src/pages/chat/chat-thread-build.ts";
import { applySessionMessagePayload } from "../../ui/src/pages/chat/session-message-apply.ts";
import { handleAgentEvent } from "../../ui/src/pages/chat/tool-stream.ts";
import { createSubscribedSessionHarness } from "../agents/embedded-agent-subscribe.e2e-harness.js";
import { emitAgentEvent, type AgentEventPayload } from "../infra/agent-events.js";
import { claimAgentRunContext, releaseAgentRunContext } from "../infra/agent-run-registry.js";
import { resolveTerminalAssistantTranscriptRunId } from "../sessions/transcript-events.js";
import { projectInFlightRunSnapshot } from "./chat-inflight-snapshot.js";
import {
  createAgentEventTestHarness,
  widgetResult,
} from "./server-chat.agent-events.test-harness.js";
import { subscribeAgentEvents } from "./server-chat.agent-events.test-helpers.js";
import { projectSessionMessagePayload } from "./session-transcript-message.js";

function renderedItems(state: TestState, showActivity = true) {
  return buildChatItems({
    paneId: "commentary-history",
    sessionKey: state.sessionKey,
    runId: state.chatRunId,
    messages: state.chatMessages,
    toolMessages: state.chatToolMessages,
    streamSegments: state.chatStreamSegments,
    stream: state.chatStream,
    streamStartedAt: state.chatStreamStartedAt,
    showToolCalls: showActivity,
    persistCommentary: showActivity,
  });
}

function renderedText(state: TestState, showActivity = true) {
  return renderedItems(state, showActivity)
    .flatMap((item) =>
      item.kind === "group" && item.role !== "tool"
        ? item.messages.flatMap(({ message }) => extractText(message) || [])
        : item.kind === "stream"
          ? [item.text]
          : [],
    )
    .join("\n");
}

function renderedOrder(state: TestState) {
  return [...renderedText(state).matchAll(/Step (\d+):/gu)].map((match) => Number(match[1]));
}

it("restores only the unowned tail with bounded commentary replay and continues live deltas", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(new Date("2026-05-09T00:00:00.000Z"));
  vi.stubGlobal("window", globalThis);
  const startedAtMs = Date.now();
  const runId = "run-commentary-history";
  const gateway = createAgentEventTestHarness();
  gateway.register(runId, "main", runId);
  const history = activeHistory(runId);
  const live = createState(history);
  live.chatRunId = runId;
  const clients = [live];
  gateway.broadcast.mockImplementation((event: string, payload: unknown) => {
    if (event === "chat" && Value.Check(ChatEventSchema, payload)) {
      for (const client of clients) {
        handleChatGatewayEvent(client, payload);
      }
    }
  });
  const unsubscribe = subscribeAgentEvents(async (event) => {
    if (event.runId !== runId) {
      return;
    }
    await gateway.handler(event);
    for (const client of clients) {
      handleAgentEvent(client, { ...event, sessionKey: "main" });
    }
  });
  const deliver = (stream: AgentEventPayload["stream"], data: AgentEventPayload["data"]) =>
    emitAgentEvent({ runId, sessionKey: "main", stream, data });
  const { emit, subscription } = createSubscribedSessionHarness({ runId });
  const tool = (toolCallId: string, completed: boolean) => {
    deliver("tool", { phase: "start", toolCallId, name: "exec", args: {} });
    if (completed) {
      deliver("tool", { phase: "result", toolCallId, name: "exec", result: "done" });
    }
    deliver("item", {
      kind: "tool",
      itemId: `tool:${toolCallId}`,
      toolCallId,
      name: "exec",
      title: "Execute",
      phase: completed ? "end" : "start",
      status: completed ? "completed" : "running",
    });
  };
  const paragraphs = Array.from(
    { length: 22 },
    (_, index) =>
      `Step ${index + 1}: I will inspect the workspace.${index % 2 ? " " : "\n"}The configuration and tool results need another check before continuing. I will compare each tool output to the saved result.${index === 0 ? " Then I can move." : ""}`,
  );
  const textMessage = (text: string) => ({
    role: "assistant",
    api: "openai-completions",
    content: [{ type: "text", text }],
  });
  const updateText = (text: string, delta: string) => {
    emit({
      type: "message_update",
      message: textMessage(text),
      assistantMessageEvent: { type: "text_delta", delta },
    });
  };
  try {
    for (const [index, text] of paragraphs.entries()) {
      vi.advanceTimersByTime(250);
      emit({ type: "message_start", message: textMessage("") });
      updateText(text, text);
      await subscription.waitForPendingEvents();
      await unsubscribe.drain();
      const itemId = `commentary-0-step-${index}`;
      const commentary = {
        ...textMessage(text),
        stopReason: "toolUse",
        content: [
          {
            type: "text",
            text,
            textSignature: JSON.stringify({ v: 1, id: itemId, phase: "commentary" }),
          },
          { type: "toolCall", id: "exec_0", name: "exec", arguments: {} },
        ],
      };
      emit({
        type: "message_update",
        message: commentary,
        assistantMessageEvent: { type: "toolcall_start", contentIndex: 1, partial: commentary },
      });
      emit({ type: "message_end", message: commentary });
      await subscription.waitForPendingEvents();
      await unsubscribe.drain();
      expect
        .soft(renderedOrder(live))
        .toEqual(Array.from({ length: index + 1 }, (_, step) => step + 1));
      tool("exec_0", true);
      if (index === 20) {
        tool("tool_call:exec_0:exec:old", true);
      }
      if (index >= 18) {
        history.messages!.push(
          {
            role: "assistant",
            content: [{ type: "text", text }],
            timestamp: Date.now(),
            __openclaw: { id: `step-${index}`, seq: index * 10 + 2, runId },
            openclawStreamFallback: { source: "segment", itemId, replacementText: text },
          },
          {
            role: "assistant",
            content: [commentary.content[1]],
            timestamp: Date.now(),
            __openclaw: { id: `step-${index}`, seq: index * 10 + 2, runId },
          },
          ...Array.from({ length: 8 }, (_, nested) => ({
            role: "toolResult",
            toolCallId: nested ? `tool_call:exec_0:exec:${index * 8 + nested}` : "exec_0",
            content: [{ type: "text", text: `result-${index}-${nested}` }],
            timestamp: Date.now(),
            __openclaw: { id: `result-${index}-${nested}`, seq: index * 10 + 3 + nested, runId },
          })),
        );
      }
    }
    for (let index = 0; index < 15; index++) {
      tool(`tool_call:exec_0:exec:${index}`, true);
    }
    tool("exec_0", false);
    deliver("usage", { outputTokens: 1000 });
    await unsubscribe.drain();
    history.hasMore = true;
    history.nextOffset = 40;
    history.totalMessages = 220;
    history.inFlightRun = projectInFlightRunSnapshot({
      chatRunState: gateway.chatRunState,
      runId,
      startedAtMs,
    });
    expect(history.messages).toHaveLength(40);
    expect(history.inFlightRun.events).toHaveLength(49);
    expect(
      history.inFlightRun.events?.filter((event) => event.data.kind === "preamble"),
    ).toMatchObject([{ data: { itemId: "commentary-0-step-21", phase: "end" } }]);
    await loadChatHistory(live);
    expect(live.chatRunId).toBe(runId);
    expect(renderedOrder(live)).toEqual(Array.from({ length: 22 }, (_, index) => index + 1));
    const normalized = renderedText(live).replace(/\s+/gu, " ");
    expect(
      paragraphs.map((text) => normalized.split(text.replace(/\s+/gu, " ")).length - 1),
    ).toEqual(paragraphs.map(() => 1));

    const pending = "Step 23: Still investigating.";
    vi.advanceTimersByTime(250);
    emit({ type: "message_start", message: textMessage("") });
    updateText(pending, pending);
    await subscription.waitForPendingEvents();
    await unsubscribe.drain();
    history.inFlightRun = projectInFlightRunSnapshot({
      chatRunState: gateway.chatRunState,
      runId,
      startedAtMs,
    });
    const restored = createState(history);
    clients.push(restored);
    await loadChatHistory(restored);
    expect(renderedOrder(restored)).toEqual([19, 20, 21, 22, 23]);
    expect(restored.chatStream).toBe(pending);

    vi.advanceTimersByTime(250);
    updateText(`${pending} Continuing after switch-back.`, " Continuing after switch-back.");
    await subscription.waitForPendingEvents();
    await unsubscribe.drain();
    vi.advanceTimersByTime(250);
    expect(renderedOrder(live)).toEqual(Array.from({ length: 23 }, (_, index) => index + 1));
    expect(renderedOrder(restored)).toEqual([19, 20, 21, 22, 23]);
    expect(restored.chatStream).toBe(`${pending} Continuing after switch-back.`);
    expect(restored.chatRunId).toBe(runId);
  } finally {
    subscription.unsubscribe();
    await unsubscribe();
    await gateway.handler.dispose();
    gateway.chatRunState.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it.each([
  {
    name: "without steer",
    reload: false,
    tail: "Live B.",
    canvas: false,
    includeSteer: false,
  },
  {
    name: "saved after steer",
    reload: false,
    tail: "Live B.",
    canvas: false,
    steerFirst: true,
  },
  { name: "live", reload: false, tail: "Live B.", canvas: false },
  { name: "restored", reload: true, tail: "Live B.", canvas: false },
  {
    name: "identical later occurrence",
    reload: false,
    tail: "Saved A.",
    canvas: false,
  },
  { name: "literal terminal tail", reload: false, tail: "[", canvas: false },
  {
    name: "canvas-only display tail",
    reload: false,
    tail: "Live B.",
    canvas: true,
  },
])(
  "displays each occurrence once when a run finishes ($name)",
  async ({ reload, tail, canvas, includeSteer = true, steerFirst = false }) => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(new Date("2026-05-09T00:00:00.000Z"));
    vi.stubGlobal("window", globalThis);
    const runId = "steered-final";
    const gateway = createAgentEventTestHarness();
    gateway.register(runId, "main", runId);
    const history = activeHistory(runId);
    const original = {
      role: "user",
      content: "Original prompt",
      timestamp: Date.now(),
      __openclaw: { id: "prompt", seq: 1, idempotencyKey: `${runId}:user` },
    };
    const saved = {
      role: "assistant",
      stopReason: "toolUse",
      content: [
        { type: "text", text: "Saved A." },
        { type: "toolCall", id: "exec-a", name: "exec", arguments: { command: "pwd" } },
      ],
      timestamp: Date.now() + (steerFirst ? 2 : 1),
      __openclaw: { id: "saved-a", seq: steerFirst ? 3 : 2, runId, idempotencyKey: "item-a" },
    };
    const steer = {
      role: "user",
      content: "Steer prompt",
      timestamp: Date.now() + (steerFirst ? 1 : 2),
      __openclaw: {
        id: "steer",
        seq: steerFirst ? 2 : 3,
        idempotencyKey: "steer:user",
        steerTargetRunId: runId,
      },
    };
    history.messages = [original];
    const state = createState(history);
    gateway.broadcast.mockImplementation((event: string, payload: unknown) => {
      if (event === "chat" && Value.Check(ChatEventSchema, payload)) {
        handleChatGatewayEvent(state, payload);
      }
    });
    const applySteer = () =>
      applySessionMessagePayload(state, { message: steer, clientRunId: runId }, true, {
        kind: "live",
        activeRunId: runId,
      });
    try {
      await loadChatHistory(state);
      if (includeSteer && steerFirst) {
        applySteer();
      }
      await gateway.emit(runId, "assistant", { itemId: "item-a", text: "Saved A." });
      gateway.chatRunState.flushPendingText(runId);
      gateway.handler.retireTranscript({
        sessionKey: "main",
        message: { ...saved, idempotencyKey: "item-a" },
      });
      expect(gateway.chatRunState.resolveBuffer(runId).text).toBe("");
      const publication = projectSessionMessagePayload({
        sessionKey: "main",
        message: saved,
        messageId: saved["__openclaw"].id,
        messageSeq: saved["__openclaw"].seq,
        runId: resolveTerminalAssistantTranscriptRunId(saved, runId),
        sessionSnapshot: { hasActiveRun: true, activeRunIds: [runId] },
        projectCurrentUserProfile: (message) => message,
      });
      expect(publication.payload).not.toHaveProperty("runId");
      expect(publication.payload).toMatchObject({ message: { __openclaw: { runId } } });
      applySessionMessagePayload(state, publication.payload, true, {
        kind: "live",
        activeRunId: runId,
      });
      expect(state.chatRunId).toBe(runId);
      expect(renderedText(state, false)).toBe(
        [
          "Original prompt",
          ...(includeSteer && steerFirst ? ["Steer prompt"] : []),
          "Saved A.",
        ].join("\n"),
      );
      if (includeSteer && !steerFirst) {
        applySteer();
      }
      await gateway.emit(runId, "assistant", { itemId: "item-b", text: tail }, { seq: 2 });
      gateway.chatRunState.flushPendingText(runId);
      if (reload) {
        history.messages = [
          original,
          ...(includeSteer && steerFirst ? [steer] : []),
          saved,
          ...(includeSteer && !steerFirst ? [steer] : []),
        ];
        history.inFlightRun = projectInFlightRunSnapshot({
          chatRunState: gateway.chatRunState,
          runId,
        });
        await loadChatHistory(state);
      }
      expect(renderedText(state)).toBe(
        [
          "Original prompt",
          ...(includeSteer && steerFirst ? ["Steer prompt"] : []),
          "Saved A.",
          ...(includeSteer && !steerFirst ? ["Steer prompt"] : []),
          ...(tail === "[" ? [] : [tail]),
        ].join("\n"),
      );
      if (canvas) {
        const savedTail = {
          role: "assistant",
          content: [{ type: "text", text: tail }],
          timestamp: Date.now() + 3,
          __openclaw: { id: "saved-b", seq: 4, runId, idempotencyKey: "item-b" },
        };
        gateway.handler.retireTranscript({
          sessionKey: "main",
          message: { ...savedTail, idempotencyKey: "item-b" },
        });
        applySessionMessagePayload(state, { message: savedTail, runId }, true, {
          kind: "live",
          activeRunId: runId,
        });
        gateway.toolEventRecipients.add(runId, "control-ui");
        await gateway.emit(
          runId,
          "tool",
          {
            phase: "result",
            toolCallId: "widget",
            name: "show_widget",
            result: widgetResult("final-widget"),
          },
          { seq: 3 },
        );
        handleAgentEvent(state, gateway.targetedAgent().at(-1)?.[1]);
      }
      await gateway.end(runId, 4);
      expect(gateway.chat().at(-1)?.[1]).toMatchObject({
        state: "final",
        message: {
          content: expect.arrayContaining([{ type: "text", text: `Saved A.\n\n${tail}` }]),
        },
      });
      expect(renderedText(state)).toBe(
        [
          "Original prompt",
          ...(includeSteer && steerFirst ? ["Steer prompt"] : []),
          "Saved A.",
          ...(includeSteer && !steerFirst ? ["Steer prompt"] : []),
          tail,
        ].join("\n"),
      );
      if (canvas) {
        const widget = expect.objectContaining({
          type: "canvas",
          preview: expect.objectContaining({ title: "final-widget" }),
        });
        expect(gateway.chat().at(-1)?.[1]).toMatchObject({
          message: {
            content: expect.arrayContaining([widget]),
            openclawDisplayContent: expect.arrayContaining([widget]),
          },
        });
        expect(
          renderedItems(state).flatMap((item) =>
            item.kind === "group" ? item.messages.map(({ message }) => message) : [],
          ),
        ).toContainEqual(
          expect.objectContaining({
            content: expect.arrayContaining([
              expect.objectContaining({
                type: "canvas",
                preview: expect.objectContaining({ title: "final-widget" }),
              }),
            ]),
          }),
        );
      }
      expect(state.chatRunId).toBeNull();
    } finally {
      await gateway.handler.dispose();
      gateway.chatRunState.clear();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  },
);

it.each([
  { name: "cli end without transcript key", endKey: undefined },
  { name: "embedded end carrying hidden row key", endKey: "cli-assistant:cron-live-handoff" },
])(
  "keeps a scheduled job answer visible across hidden transcript retirement and visible completion ($name)",
  async ({ endKey }) => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(new Date("2026-05-09T00:00:00.000Z"));
    vi.stubGlobal("window", globalThis);
    const runId = "cron-live-handoff";
    const gateway = createAgentEventTestHarness();
    gateway.register(runId, "main", runId);
    const claim = claimAgentRunContext(
      runId,
      {
        sessionKey: "main",
        cronRunsByJobId: new Map([
          [
            "job-1",
            {
              nextCheckEnabled: false,
              sameChatCompletionIdempotencyKey: `cron-current-completion:${runId}`,
              assertCurrent: () => {},
            },
          ],
        ]),
      },
      { trackOwner: true, ownsContext: true },
    );
    const history = activeHistory(runId);
    const original = {
      role: "user",
      content: "Earlier question",
      timestamp: Date.now(),
      __openclaw: { id: "earlier", seq: 1, idempotencyKey: "earlier:user" },
    };
    history.messages = [original];
    const state = createState(history);
    gateway.broadcast.mockImplementation((event: string, payload: unknown) => {
      if (event === "chat" && Value.Check(ChatEventSchema, payload)) {
        handleChatGatewayEvent(state, payload);
      }
    });
    try {
      await loadChatHistory(state);

      // Hidden tool-call commentary before the final answer must still be retired.
      await gateway.emit(
        runId,
        "assistant",
        { itemId: "tool-step", text: "Checking..." },
        { seq: 1 },
      );
      gateway.chatRunState.flushPendingText(runId);
      gateway.handler.retireTranscript({
        sessionKey: "main",
        message: {
          role: "assistant",
          display: false,
          stopReason: "toolUse",
          content: [
            { type: "text", text: "Checking..." },
            { type: "toolCall", id: "exec-1", name: "exec", arguments: { command: "date" } },
          ],
          __openclaw: { runId, idempotencyKey: "tool-step" },
          idempotencyKey: "tool-step",
        },
      });
      expect(gateway.chatRunState.resolveBuffer(runId).text).toBe("");

      // Hidden interim narration before the final answer must still be retired.
      await gateway.emit(
        runId,
        "assistant",
        { itemId: "narration-step", text: "Still checking..." },
        { seq: 2 },
      );
      gateway.chatRunState.flushPendingText(runId);
      gateway.handler.retireTranscript({
        sessionKey: "main",
        message: {
          role: "assistant",
          display: false,
          endTurn: false,
          content: [{ type: "text", text: "Still checking..." }],
          __openclaw: { runId, idempotencyKey: "narration-step" },
          idempotencyKey: "narration-step",
        },
      });
      expect(gateway.chatRunState.resolveBuffer(runId).text).toBe("");

      // Stream the final scheduled answer, then persist its hidden execution-only row.
      const answer = "Scheduled answer ready.";
      const hiddenKey = `cli-assistant:${runId}`;
      await gateway.emit(runId, "assistant", { itemId: hiddenKey, text: answer }, { seq: 3 });
      gateway.chatRunState.flushPendingText(runId);
      expect(renderedText(state, false)).toBe(`Earlier question\n${answer}`);

      const chatsBeforeHidden = gateway.chat().length;
      gateway.handler.retireTranscript({
        sessionKey: "main",
        message: {
          role: "assistant",
          display: false,
          stopReason: "stop",
          content: [{ type: "text", text: answer }],
          __openclaw: { runId, idempotencyKey: hiddenKey },
          idempotencyKey: hiddenKey,
        },
      });
      expect(gateway.chat().slice(chatsBeforeHidden)).toEqual([]);
      expect(renderedText(state, false)).toBe(`Earlier question\n${answer}`);

      // Emit lifecycle end before the visible cron-current-completion row is committed.
      await gateway.emit(
        runId,
        "lifecycle",
        {
          phase: "end",
          ...(endKey ? { assistantTranscriptIdempotencyKey: endKey } : {}),
        },
        { seq: 4 },
      );
      expect(gateway.chat().at(-1)?.[1]).toMatchObject({
        state: "final",
        message: {
          __openclaw: { runId, idempotencyKey: `cron-current-completion:${runId}` },
          openclawDisplayContent: [{ type: "text", text: answer }],
        },
      });
      expect(renderedText(state, false)).toBe(`Earlier question\n${answer}`);

      // History reload before the visible completion row lands must keep the live terminal answer.
      history.inFlightRun = undefined;
      await loadChatHistory(state);
      expect(renderedText(state, false)).toBe(`Earlier question\n${answer}`);

      // Commit and publish the visible cron-current-completion row.
      const visibleKey = `cron-current-completion:${runId}`;
      const visibleRow = {
        role: "assistant",
        content: [{ type: "text", text: answer }],
        timestamp: Date.now() + 10,
        idempotencyKey: visibleKey,
        excludeFromContext: true,
        openclawAutomation: { kind: "cron", jobId: "job-1", runId },
        __openclaw: { id: "cron-visible-1", seq: 2, idempotencyKey: visibleKey },
      };
      const publication = projectSessionMessagePayload({
        sessionKey: "main",
        message: visibleRow,
        messageId: visibleRow["__openclaw"].id,
        messageSeq: visibleRow["__openclaw"].seq,
        sessionSnapshot: { hasActiveRun: false, activeRunIds: [] },
        projectCurrentUserProfile: (message) => message,
      });
      applySessionMessagePayload(state, publication.payload, false, {
        kind: "live",
        activeRunId: state.chatRunId,
      });
      expect(renderedText(state, false)).toBe(`Earlier question\n${answer}`);

      // Reload history containing the saved visible row; answer must stay shown once.
      history.messages = [original, visibleRow];
      history.inFlightRun = undefined;
      await loadChatHistory(state);
      expect(renderedText(state, false)).toBe(`Earlier question\n${answer}`);
    } finally {
      releaseAgentRunContext(runId, claim);
      await gateway.handler.dispose();
      gateway.chatRunState.clear();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  },
);

it.each([
  { name: "no_change recorded before hidden write", mode: "quiet-before-write" as const },
  { name: "no_change recorded after hidden write", mode: "quiet-after-write" as const },
  { name: "yielded waiting run", mode: "yielded" as const },
  { name: "silent terminal reply", mode: "silent" as const },
])(
  "leaves no text on the page when a scheduled run finishes without a visible row ($name)",
  async ({ mode }) => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(new Date("2026-05-09T00:00:00.000Z"));
    vi.stubGlobal("window", globalThis);
    const runId = `cron-suppressed-${mode}`;
    const gateway = createAgentEventTestHarness();
    gateway.register(runId, "main", runId);
    const invocation: {
      nextCheckEnabled: boolean;
      sameChatCompletionIdempotencyKey: string;
      assertCurrent: () => void;
      result?: { outcome: "no_change" };
    } = {
      nextCheckEnabled: false,
      sameChatCompletionIdempotencyKey: `cron-current-completion:${runId}`,
      assertCurrent: () => {},
      ...(mode === "quiet-before-write" ? { result: { outcome: "no_change" } } : {}),
    };
    const claim = claimAgentRunContext(
      runId,
      {
        sessionKey: "main",
        cronRunsByJobId: new Map([["job-1", invocation]]),
      },
      { trackOwner: true, ownsContext: true },
    );
    const history = activeHistory(runId);
    const original = {
      role: "user",
      content: "Earlier question",
      timestamp: Date.now(),
      __openclaw: { id: "earlier", seq: 1, idempotencyKey: "earlier:user" },
    };
    history.messages = [original];
    const state = createState(history);
    gateway.broadcast.mockImplementation((event: string, payload: unknown) => {
      if (event === "chat" && Value.Check(ChatEventSchema, payload)) {
        handleChatGatewayEvent(state, payload);
      }
    });
    try {
      await loadChatHistory(state);
      const hiddenKey = `cli-assistant:${runId}`;
      await gateway.emit(
        runId,
        "assistant",
        { itemId: hiddenKey, text: "Internal scheduled status." },
        { seq: 1 },
      );
      gateway.chatRunState.flushPendingText(runId);
      gateway.handler.retireTranscript({
        sessionKey: "main",
        message: {
          role: "assistant",
          display: false,
          stopReason: "stop",
          content: [{ type: "text", text: "Internal scheduled status." }],
          __openclaw: { runId, idempotencyKey: hiddenKey },
          idempotencyKey: hiddenKey,
        },
      });
      if (mode === "quiet-after-write") {
        invocation.result = { outcome: "no_change" };
      }
      await gateway.emit(
        runId,
        "lifecycle",
        {
          phase: "end",
          ...(mode === "yielded"
            ? { yielded: true, livenessState: "paused", stopReason: "end_turn" }
            : {}),
          ...(mode === "silent" ? { terminalReply: { disposition: "silent" } } : {}),
        },
        { seq: 2 },
      );
      expect(renderedText(state, false)).toBe("Earlier question");
      expect(state.chatRunId).toBeNull();
    } finally {
      releaseAgentRunContext(runId, claim);
      await gateway.handler.dispose();
      gateway.chatRunState.clear();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  },
);

it("retires hidden execution rows and avoids same-chat completion keys on detached isolated cron runs", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(new Date("2026-05-09T00:00:00.000Z"));
  const runId = "cron-detached-isolated";
  const sessionKey = "agent:main:cron:job-detached:run:1";
  const gateway = createAgentEventTestHarness();
  gateway.register(runId, sessionKey, runId);
  const claim = claimAgentRunContext(
    runId,
    {
      sessionKey,
      cronRunsByJobId: new Map([
        ["job-detached", { nextCheckEnabled: false, assertCurrent: () => {} }],
      ]),
    },
    { trackOwner: true, ownsContext: true },
  );
  try {
    const hiddenKey = `cli-assistant:${runId}`;
    await gateway.emit(
      runId,
      "assistant",
      { itemId: hiddenKey, text: "Detached answer." },
      { seq: 1 },
    );
    gateway.chatRunState.flushPendingText(runId);
    gateway.handler.retireTranscript({
      sessionKey,
      message: {
        role: "assistant",
        display: false,
        stopReason: "stop",
        content: [{ type: "text", text: "Detached answer." }],
        __openclaw: { runId, idempotencyKey: hiddenKey },
        idempotencyKey: hiddenKey,
      },
    });
    expect(gateway.chatRunState.resolveBuffer(runId).text).toBe("");

    await gateway.emit(runId, "lifecycle", { phase: "end" }, { seq: 2 });
    const finalMessage = gateway.chat().at(-1)?.[1]?.message as
      | { __openclaw?: { idempotencyKey?: string } }
      | undefined;
    expect(finalMessage?.["__openclaw"]?.idempotencyKey).not.toBe(
      `cron-current-completion:${runId}`,
    );
  } finally {
    releaseAgentRunContext(runId, claim);
    await gateway.handler.dispose();
    gateway.chatRunState.clear();
    vi.useRealTimers();
  }
});

it.each([
  { name: "canvas-only silent reply", streamText: false, silent: true },
  { name: "streamed text with canvas and silent reply", streamText: true, silent: true },
  {
    name: "canvas-only non-silent reply without display override",
    streamText: false,
    silent: false,
  },
])(
  "preserves assistant-message canvas widgets without stamping completion keys ($name)",
  async ({ streamText, silent }) => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(new Date("2026-05-09T00:00:00.000Z"));
    vi.stubGlobal("window", globalThis);
    const runId = `cron-canvas-${streamText ? "text" : "only"}-${silent ? "silent" : "visible"}`;
    const gateway = createAgentEventTestHarness();
    gateway.register(runId, "main", runId);
    const claim = claimAgentRunContext(
      runId,
      {
        sessionKey: "main",
        cronRunsByJobId: new Map([
          [
            "job-1",
            {
              nextCheckEnabled: false,
              sameChatCompletionIdempotencyKey: `cron-current-completion:${runId}`,
              assertCurrent: () => {},
            },
          ],
        ]),
      },
      { trackOwner: true, ownsContext: true },
    );
    const history = activeHistory(runId);
    const original = {
      role: "user",
      content: "Earlier question",
      timestamp: Date.now(),
      __openclaw: { id: "earlier", seq: 1, idempotencyKey: "earlier:user" },
    };
    history.messages = [original];
    const state = createState(history);
    gateway.broadcast.mockImplementation((event: string, payload: unknown) => {
      if (event === "chat" && Value.Check(ChatEventSchema, payload)) {
        handleChatGatewayEvent(state, payload);
      }
    });
    try {
      await loadChatHistory(state);
      let seq = 1;
      await gateway.emit(
        runId,
        "tool",
        {
          phase: "result",
          toolCallId: "canvas-1",
          name: "canvas",
          isError: false,
          result: widgetResult("scheduled-widget"),
        },
        { seq: seq++ },
      );
      if (streamText) {
        const hiddenKey = `cli-assistant:${runId}`;
        await gateway.emit(
          runId,
          "assistant",
          { itemId: hiddenKey, text: "Internal silent status." },
          { seq: seq++ },
        );
        gateway.chatRunState.flushPendingText(runId);
        gateway.handler.retireTranscript({
          sessionKey: "main",
          message: {
            role: "assistant",
            display: false,
            stopReason: "stop",
            content: [{ type: "text", text: "Internal silent status." }],
            __openclaw: { runId, idempotencyKey: hiddenKey },
            idempotencyKey: hiddenKey,
          },
        });
      }
      await gateway.emit(
        runId,
        "lifecycle",
        {
          phase: "end",
          ...(silent ? { terminalReply: { disposition: "silent" } } : {}),
        },
        { seq: seq++ },
      );
      const finalPayload = gateway.chat().at(-1)?.[1] as
        | { state?: string; message?: Record<string, unknown> }
        | undefined;
      expect(finalPayload?.state).toBe("final");
      expect(JSON.stringify(finalPayload?.message)).toContain("scheduled-widget");
      expect(
        (finalPayload?.message?.["__openclaw"] as { idempotencyKey?: string } | undefined)
          ?.idempotencyKey,
      ).not.toBe(`cron-current-completion:${runId}`);
      expect(renderedText(state, false)).toBe("Earlier question");
      const renderedCanvasBlocks = renderedItems(state, false).flatMap((item) =>
        item.kind === "group" && item.role === "assistant"
          ? item.messages.flatMap(({ message }) =>
              Array.isArray((message as { content?: unknown[] }).content)
                ? (message as { content: Array<{ type?: string }> }).content.filter(
                    (block) => block.type === "canvas",
                  )
                : [],
            )
          : [],
      );
      expect(renderedCanvasBlocks).toHaveLength(1);
    } finally {
      releaseAgentRunContext(runId, claim);
      await gateway.handler.dispose();
      gateway.chatRunState.clear();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  },
);
