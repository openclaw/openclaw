import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
import { Value } from "typebox/value";
import { expect, it, vi } from "vitest";
import { GATEWAY_CLIENT_CAPS } from "../../packages/gateway-protocol/src/client-info.js";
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
import {
  bindAgentAssistantSource,
  emitAgentEvent,
  type AgentEventPayload,
} from "../infra/agent-events.js";
import { resolveTerminalAssistantTranscriptRunId } from "../sessions/transcript-events.js";
import { TuiStreamAssembler } from "../tui/tui-stream-assembler.js";
import { projectInFlightRunSnapshot } from "./chat-inflight-snapshot.js";
import legacyReceiptFrames from "./fixtures/chat-receipt-legacy.json" with { type: "json" };
import { MAX_LIVE_CHAT_BUFFER_CHARS } from "./live-chat-projector.js";
import { broadcastFor, createBroadcastPeer } from "./server-broadcast.test-support.js";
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

it.each(
  [true, false].flatMap((mixed) =>
    [true, false].flatMap((early) => {
      const cases = [{ mixed, early, keyed: false, retry: false, savedKey: true }];
      if (mixed) {
        cases.push({ mixed, early, keyed: false, retry: false, savedKey: false });
      }
      cases.push({ mixed, early, keyed: true, retry: true, savedKey: true });
      return cases;
    }),
  ),
)(
  "handles a corrected first receipt (mixed: $mixed, lifecycle key: $keyed, saved key: $savedKey, early: $early, retry: $retry)",
  async ({ mixed, keyed, early, retry, savedKey }) => {
    vi.stubGlobal("window", globalThis);
    const runId = "receipt-test";
    const gateway = createAgentEventTestHarness();
    gateway.register(runId, "main", runId);
    const history: { messages: unknown[] } = { messages: [] };
    const state = createState(history);
    state.chatRunId = runId;
    const intro = "Travel update.";
    const answer = "The train departs at noon.";
    const combined = intro + "\n\n" + answer;
    const corrected = keyed ? "The train departs at one." : answer;
    const message = (text: string) => ({
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text }],
      ...(savedKey ? { idempotencyKey: "saved-answer" } : {}),
      __openclaw: { runId },
    });
    const receive = (text: string) => {
      const row = projectSessionMessagePayload({
        sessionKey: "main",
        runId,
        message: message(text),
        messageId: "saved",
        messageSeq: 2,
      }).payload;
      expect(row).toBeDefined();
      if (row) {
        history.messages = [row.message];
        applySessionMessagePayload(state, row, Boolean(state.chatRunId), {
          kind: "live",
          activeRunId: state.chatRunId,
        });
      }
    };
    const tui = new TuiStreamAssembler();
    gateway.broadcast.mockImplementation((name: string, payload: unknown) => {
      if (name === "chat" && Value.Check(ChatEventSchema, payload)) {
        handleChatGatewayEvent(state, payload);
        if (payload.state === "delta") {
          tui.ingestDelta(runId, payload.message, false);
        }
      }
    });
    try {
      await gateway.emit(runId, "assistant", { itemId: mixed ? "intro" : "answer", text: intro });
      await gateway.emit(
        runId,
        "assistant",
        { itemId: "answer", text: mixed ? answer : combined },
        { seq: 2 },
      );
      gateway.chatRunState.flushPendingText(runId);
      const save = {
        sessionKey: "main",
        assistantItemIds: ["answer"],
        ...(!savedKey ? { messageId: "saved", messageSeq: 2 } : {}),
        message: message(mixed ? answer : combined),
      };
      if (retry) {
        const failed = Promise.resolve(false);
        gateway.handler.retireTranscript(save, failed);
        await failed;
        expect(gateway.inFlight(runId).text).toBe(combined);
      }
      const published = Promise.resolve(true);
      gateway.handler.retireTranscript(save, published);
      await published;
      expect(gateway.inFlight(runId).text).toBe(mixed ? intro : "");
      if (early) {
        receive(corrected);
      }
      await gateway.emit(
        runId,
        "lifecycle",
        { phase: "end", assistantTranscriptIdempotencyKey: keyed ? "saved-answer" : undefined },
        { seq: 3 },
      );
      const finals = gateway.chat().filter(([, payload]) => payload.state === "final");
      expect(finals).toHaveLength(1);
      const final = finals[0]?.[1];
      expect(final.message["__openclaw"].receiptStart).toBe(mixed ? intro.length + 2 : undefined);
      if (!savedKey) {
        expect(final.message["__openclaw"]).toEqual({
          runId,
          receiptId: "saved",
          receiptStart: intro.length + 2,
        });
      }
      expect(extractText(final.message)).toBe(combined);
      expect(tui.finalize(runId, final.message, false)).toBe(combined);
      if (!early) {
        expect(renderedText(state).split(/\n+/u)).toEqual([intro, answer]);
        receive(corrected);
      }
      expect(state.chatMessages).toContainEqual(
        expect.objectContaining({ __openclaw: expect.objectContaining({ id: "saved" }) }),
      );
      expect(renderedText(state).split(/\n+/u)).toEqual(mixed ? [intro, corrected] : [corrected]);
      handleChatGatewayEvent(state, final);
      expect(renderedText(state).split(/\n+/u)).toEqual(mixed ? [intro, corrected] : [corrected]);
      await loadChatHistory(state);
      expect(renderedText(state).split(/\n+/u)).toEqual(mixed ? [intro, corrected] : [corrected]);
    } finally {
      vi.unstubAllGlobals();
      await gateway.handler.dispose();
    }
  },
);

it.each([true, false].flatMap((early) => [true, false].map((keyed) => ({ early, keyed }))))(
  "does not let a superseded saved row consume the live correction (saved first: $early, keyed: $keyed)",
  async ({ early, keyed }) => {
    vi.stubGlobal("window", globalThis);
    const runId = "correction";
    const sessionKey = "main";
    const gateway = createAgentEventTestHarness();
    gateway.register(runId, sessionKey, runId);
    const itemId = "answer";
    const before = "The train departs at noon.";
    const after = "The train departs at one.";
    const message = {
      role: "assistant",
      content: [{ type: "text", text: before }],
      stopReason: "stop",
      ...(keyed ? { idempotencyKey: "original" } : {}),
      __openclaw: { runId },
    };
    const row = projectSessionMessagePayload({
      sessionKey,
      runId,
      message,
      messageId: "first",
      messageSeq: 2,
    }).payload;
    if (!row) {
      throw new Error("Missing saved answer");
    }
    const state = createState({ messages: [row.message] });
    state.chatRunId = runId;
    const receive = () =>
      applySessionMessagePayload(state, row, Boolean(state.chatRunId), {
        kind: "live",
        activeRunId: state.chatRunId,
      });
    gateway.broadcast.mockImplementation((name: string, payload: unknown) => {
      if (name === "chat" && Value.Check(ChatEventSchema, payload)) {
        handleChatGatewayEvent(state, payload);
      }
    });
    try {
      await gateway.emit(runId, "assistant", { itemId, text: before });
      const published = Promise.resolve(true);
      gateway.handler.retireTranscript(
        { sessionKey, message, assistantItemIds: [itemId] },
        published,
      );
      await published;
      if (early) {
        receive();
      }
      await gateway.emit(runId, "assistant", { itemId, text: after }, { seq: 2 });
      await gateway.emit(
        runId,
        "lifecycle",
        { phase: "end", assistantTranscriptIdempotencyKey: message.idempotencyKey },
        { seq: 3 },
      );
      if (!early) {
        receive();
      }
      expect(
        renderedText(state)
          .split(/\n+/u)
          .filter((text) => text === after),
      ).toEqual([after]);
      await loadChatHistory(state);
      expect(
        renderedText(state)
          .split(/\n+/u)
          .filter((text) => text === after),
      ).toEqual([after]);
    } finally {
      await gateway.handler.dispose();
      vi.unstubAllGlobals();
    }
  },
);

it.each(
  [true, false].flatMap((keyed) => [
    { early: true, keyed, delivery: "published" },
    { early: false, keyed, delivery: "published" },
    { early: false, keyed, delivery: "failed" },
    { early: false, keyed, delivery: "pending failure" },
    { early: false, keyed, delivery: "retained failure" },
  ]),
)(
  "keeps a distinct unsaved intro when the committed answer is transformed (early: $early, keyed: $keyed, $delivery)",
  async ({ early, keyed, delivery }) => {
    vi.stubGlobal("window", globalThis);
    const runId = "receipt-transform";
    const gateway = createAgentEventTestHarness();
    gateway.register(runId, "main", runId);
    const history: { messages: unknown[] } = { messages: [] };
    const state = createState(history);
    state.chatRunId = runId;
    const intro = "Travel update.";
    const answer = "The train departs at noon.";
    const transformed = "The train departs at one.";
    const source = { itemId: "answer", committedMessageSeq: 2, committedMessageId: "saved" };
    const message = {
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: transformed }],
      idempotencyKey: "saved-answer",
      __openclaw: { runId },
    };
    bindAgentAssistantSource(message, source);
    const row = projectSessionMessagePayload({
      sessionKey: "main",
      runId,
      message,
      messageId: "saved",
      messageSeq: 2,
    }).payload;
    expect(row).toBeDefined();
    const receive = () => {
      if (row) {
        history.messages = [row.message];
        applySessionMessagePayload(state, row, Boolean(state.chatRunId), {
          kind: "live",
          activeRunId: state.chatRunId,
        });
      }
    };
    gateway.broadcast.mockImplementation((name: string, payload: unknown) => {
      if (name === "chat" && Value.Check(ChatEventSchema, payload)) {
        handleChatGatewayEvent(state, payload);
      }
    });
    try {
      if (delivery === "retained failure") {
        gateway.chatRunState.updateBuffer(runId, {
          itemId: "earlier",
          text: "x".repeat(MAX_LIVE_CHAT_BUFFER_CHARS + 1),
        });
        gateway.chatRunState.retireBuffer(runId, ["earlier"]);
      }
      await gateway.emit(runId, "assistant", { itemId: "intro", text: intro });
      await gateway.handler({
        runId,
        seq: 2,
        ts: 2,
        stream: "assistant",
        data: { itemId: "answer", text: answer },
        assistantSource: source,
      });
      gateway.chatRunState.flushPendingText(runId);
      if (delivery === "retained failure") {
        expect(gateway.chatRunState.runs.get(runId)?.rawOffset).toBeGreaterThan(0);
      }
      const publication = Promise.withResolvers<boolean>();
      gateway.handler.retireTranscript(
        { sessionKey: "main", message, messageId: "saved", messageSeq: 2 },
        publication.promise,
      );
      if (delivery !== "pending failure") {
        publication.resolve(delivery === "published");
        await publication.promise;
      }
      if (early) {
        receive();
      }
      await gateway.emit(
        runId,
        "lifecycle",
        { phase: "end", assistantTranscriptIdempotencyKey: keyed ? "saved-answer" : undefined },
        { seq: 3 },
      );
      if (delivery === "pending failure") {
        expect(gateway.chat().some(([, payload]) => payload.state === "final")).toBe(false);
        publication.resolve(false);
        await publication.promise;
      }
      const final = gateway.chat().findLast(([, payload]) => payload.state === "final")?.[1];
      expect(final).toBeDefined();
      if (delivery !== "published" && row) {
        expect(renderedText(state).split(/\n+/u)).toEqual([intro, answer]);
        history.messages = [row.message];
        await loadChatHistory(state);
        expect(renderedText(state).split(/\n+/u)).toEqual([intro, transformed]);
      }
      if (!early) {
        receive();
      }
      expect(renderedText(state).split(/\n+/u)).toEqual([intro, transformed]);
    } finally {
      vi.unstubAllGlobals();
      await gateway.handler.dispose();
    }
  },
);

it.each([true, false].flatMap((mixed) => [true, false].map((early) => ({ mixed, early }))))(
  "retains a live canvas when an unkeyed saved row arrives (mixed: $mixed, early: $early)",
  async ({ mixed, early }) => {
    vi.stubGlobal("window", globalThis);
    const runId = "receipt-canvas";
    const gateway = createAgentEventTestHarness();
    gateway.register(runId, "main", runId);
    const history: { messages: unknown[] } = { messages: [] };
    const state = createState(history);
    state.chatRunId = runId;
    const intro = "Travel update.";
    const answer = "The train departs at noon.";
    const combined = `${intro}\n\n${answer}`;
    const source = { itemId: "answer", committedMessageSeq: 2, committedMessageId: "saved" };
    const message = {
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: mixed ? answer : combined }],
      idempotencyKey: "saved-answer",
      __openclaw: { runId },
    };
    bindAgentAssistantSource(message, source);
    const row = projectSessionMessagePayload({
      sessionKey: "main",
      runId,
      message,
      messageId: "saved",
      messageSeq: 2,
    }).payload;
    expect(row).toBeDefined();
    const receive = () => {
      if (row) {
        history.messages = [row.message];
        applySessionMessagePayload(state, row, Boolean(state.chatRunId), {
          kind: "live",
          activeRunId: state.chatRunId,
        });
      }
    };
    gateway.broadcast.mockImplementation((name: string, payload: unknown) => {
      if (name === "chat" && Value.Check(ChatEventSchema, payload)) {
        handleChatGatewayEvent(state, payload);
      }
    });
    const canvas = expect.objectContaining({
      type: "canvas",
      preview: expect.objectContaining({ title: "final-widget" }),
    });
    const renderedMessages = () =>
      renderedItems(state).flatMap((item) =>
        item.kind === "group" ? item.messages.map(({ message: itemMessage }) => itemMessage) : [],
      );
    try {
      await gateway.emit(runId, "assistant", { itemId: mixed ? "intro" : "answer", text: intro });
      await gateway.handler({
        runId,
        seq: 2,
        ts: 2,
        stream: "assistant",
        data: { itemId: "answer", text: mixed ? answer : combined },
        assistantSource: source,
      });
      gateway.chatRunState.flushPendingText(runId);
      const published = Promise.resolve(true);
      gateway.handler.retireTranscript(
        { sessionKey: "main", message, messageId: "saved", messageSeq: 2 },
        published,
      );
      await published;
      if (early) {
        receive();
      }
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
      await gateway.emit(runId, "lifecycle", { phase: "end" }, { seq: 4 });
      const finals = gateway.chat().filter(([, payload]) => payload.state === "final");
      expect(finals).toHaveLength(1);
      const final = finals[0]?.[1];
      if (!final) {
        throw new Error("Missing final event");
      }
      expect(final.message).toMatchObject({ content: expect.arrayContaining([canvas]) });
      if (!early) {
        receive();
      }
      expect(renderedText(state).split(/\n+/u)).toEqual([intro, answer]);
      expect(renderedMessages()).toContainEqual(
        expect.objectContaining({ content: expect.arrayContaining([canvas]) }),
      );
      handleChatGatewayEvent(state, final);
      expect(renderedMessages()).toContainEqual(
        expect.objectContaining({ content: expect.arrayContaining([canvas]) }),
      );
      await loadChatHistory(state);
      expect(renderedMessages()).toContainEqual(
        expect.objectContaining({ content: expect.arrayContaining([canvas]) }),
      );
    } finally {
      vi.unstubAllGlobals();
      await gateway.handler.dispose();
    }
  },
);

it.each(
  legacyReceiptFrames.flatMap((captured) => [true, false].map((early) => ({ captured, early }))),
)(
  "accepts captured legacy Gateway frames (keyed: $captured.keyed, early: $early)",
  async ({ captured, early }) => {
    vi.stubGlobal("window", globalThis);
    const state = createState({ messages: [captured.history] });
    state.sessionKey = captured.sessionKey;
    state.chatRunId = captured.runId;
    const receive = () =>
      applySessionMessagePayload(state, captured.row, Boolean(state.chatRunId), {
        kind: "live",
        activeRunId: state.chatRunId,
      });
    try {
      const final = captured.frames.at(-1);
      expect(final).toBeDefined();
      for (const frame of captured.frames.slice(0, -1)) {
        expect(Value.Check(ChatEventSchema, frame)).toBe(true);
        if (Value.Check(ChatEventSchema, frame)) {
          handleChatGatewayEvent(state, frame);
        }
      }
      if (early) {
        receive();
      }
      if (Value.Check(ChatEventSchema, final)) {
        handleChatGatewayEvent(state, final);
      }
      if (!early) {
        receive();
      }
      expect(
        renderedText(state)
          .split(/\n+/u)
          .filter((line) => line === captured.corrected),
      ).toHaveLength(1);
      expect(state.chatMessages).toContainEqual(
        expect.objectContaining({
          __openclaw: expect.objectContaining({ id: "saved-row" }),
        }),
      );
      if (Value.Check(ChatEventSchema, final)) {
        handleChatGatewayEvent(state, final);
      }
      await loadChatHistory(state);
      expect(
        renderedText(state)
          .split(/\n+/u)
          .filter((line) => line === captured.corrected),
      ).toHaveLength(1);
    } finally {
      vi.unstubAllGlobals();
    }
  },
);

function receiptWire(peers: Parameters<typeof broadcastFor>[0]) {
  const unused = (): never => {
    throw new Error("Chat finals do not project session rows");
  };
  return broadcastFor(peers, {
    prepareSessionEventProjection: (name, payload, scope) =>
      scope.prepareSessionProjection?.(name, payload, scope, {
        isCurrentProjection: unused,
        resolveAgentScope: unused,
        forgetAncestors: unused,
        references: unused,
        createRunProjector: unused,
      }),
  });
}

it.each(["row ID", "saved key", "lifecycle key"] as const)(
  "matches a whole answer by its %s instead of an earlier reply in the run",
  async (source) => {
    vi.stubGlobal("window", globalThis);
    const runId = "train";
    const sessionKey = "main";
    const current = createBroadcastPeer("current", true, {
      caps: [GATEWAY_CLIENT_CAPS.CHAT_RECEIPT_BOUNDARY],
    });
    const legacy = createBroadcastPeer("legacy", true);
    const gateway = createAgentEventTestHarness();
    gateway.register(runId, sessionKey, runId);
    gateway.broadcast.mockImplementation(receiptWire([current, legacy]).broadcast);
    const row = (text: string, id: string, seq: number) => ({
      role: "assistant",
      content: [{ type: "text", text }],
      stopReason: "stop",
      __openclaw: { runId, id, seq },
    });
    const prior = row("Earlier.", "prior", 1);
    const idempotencyKey = source === "row ID" ? undefined : "saved-key";
    const saved = { ...row("Noon.", "saved", 2), ...(idempotencyKey ? { idempotencyKey } : {}) };
    try {
      await gateway.emit(runId, "assistant", { itemId: "train-time", text: "Noon." });
      const published = Promise.resolve(true);
      gateway.handler.retireTranscript(
        {
          sessionKey,
          message: saved,
          messageId: "saved",
          messageSeq: 2,
          assistantItemIds: ["train-time"],
        },
        published,
      );
      await published;
      await gateway.emit(
        runId,
        "lifecycle",
        {
          phase: "end",
          ...(source === "lifecycle key"
            ? { assistantTranscriptIdempotencyKey: idempotencyKey }
            : {}),
        },
        { seq: 2 },
      );
      const final = current.frames.at(-1)?.payload;
      if (!Value.Check(ChatEventSchema, final) || final.state !== "final") {
        throw new Error("Expected the saved answer in the final chat event");
      }
      for (const loaded of [[prior], [prior, saved]]) {
        const state = createState({ messages: [prior, saved] });
        state.chatRunId = runId;
        state.chatMessages = loaded;
        handleChatGatewayEvent(state, final);
        expect.soft(renderedText(state)).toBe("Earlier.\nNoon.");
        await loadChatHistory(state);
        expect.soft(renderedText(state)).toBe("Earlier.\nNoon.");
      }
      expect(final.message).toHaveProperty(
        "__openclaw",
        idempotencyKey ? { runId, idempotencyKey, receiptStart: 0 } : { runId, receiptId: "saved" },
      );
      for (const older of [legacy.frames.at(-1)?.payload, gateway.nodeChat().at(-1)?.[2]]) {
        expect(older).toMatchObject({ state: "final", message: { content: saved.content } });
        if (idempotencyKey) {
          expect(older).toHaveProperty("message.__openclaw", { runId, idempotencyKey });
        } else {
          expect(older).not.toHaveProperty("message.__openclaw");
        }
        expect(older).not.toHaveProperty("message.openclawDisplayContent");
      }
    } finally {
      await gateway.handler.dispose();
      vi.unstubAllGlobals();
    }
  },
);

it.each(legacyReceiptFrames)(
  "keeps legacy receipt identity with a new Gateway (keyed: $keyed)",
  async (captured) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_700_000_000_000);
    vi.stubGlobal("window", globalThis);
    const { runId, sessionKey, intro, answer, keyed } = captured;
    const gateway = createAgentEventTestHarness();
    const peer = createBroadcastPeer("legacy", true);
    const wire = receiptWire([peer]);
    gateway.broadcast.mockImplementation(wire.broadcast);
    gateway.register(runId, sessionKey, runId);
    const source = { itemId: "answer", committedMessageSeq: 2, committedMessageId: "saved-row" };
    const message = {
      role: "assistant",
      content: [{ type: "text", text: answer }],
      idempotencyKey: "answer-receipt",
      stopReason: "stop",
      __openclaw: { runId },
    };
    bindAgentAssistantSource(message, source);
    try {
      await gateway.emit(runId, "assistant", { itemId: "intro", text: intro });
      await gateway.handler({
        runId,
        seq: 2,
        ts: 2,
        stream: "assistant",
        data: { itemId: "answer", text: answer },
        assistantSource: source,
      });
      gateway.chatRunState.flushPendingText(runId);
      const publication = Promise.resolve(true);
      gateway.handler.retireTranscript(
        { sessionKey, message, messageId: "saved-row", messageSeq: 2 },
        publication,
      );
      await publication;
      await gateway.emit(
        runId,
        "lifecycle",
        { phase: "end", assistantTranscriptIdempotencyKey: keyed ? "answer-receipt" : undefined },
        { seq: 3 },
      );
      const legacyFrames = gateway.nodeChat().map((call) => call[2]);
      const finals = legacyFrames.filter((payload) => payload.state === "final");
      expect(finals).toHaveLength(1);
      const actual = finals[0];
      expect(actual.message).not.toHaveProperty("__openclaw.receiptStart");
      const legacy = captured.frames.at(-1);
      expect(legacy).toBeDefined();
      const socketFinals = peer.frames
        .filter((frame) => frame.event === "chat")
        .map((frame) => frame.payload)
        .filter((frame) => Value.Check(ChatEventSchema, frame) && frame.state === "final");
      expect(socketFinals).toHaveLength(1);
      const socketFinal = socketFinals[0];
      if (!Value.Check(ChatEventSchema, socketFinal) || socketFinal.state !== "final" || !legacy) {
        throw new Error("Expected a legacy chat final");
      }
      expect(socketFinal.runId).toBe(legacy.runId);
      expect(socketFinal.message).toMatchObject({
        content: legacy.message.content,
        openclawDisplayContent: legacy.message.openclawDisplayContent,
      });
      expect(socketFinal.message).not.toHaveProperty("__openclaw.receiptStart");
      expect(socketFinal.message).not.toHaveProperty("__openclaw.idempotencyKey");
      if (keyed) {
        expect(socketFinal.message).toHaveProperty("__openclaw.runId", runId);
      }
      expect(extractText(actual.message)).toBe(extractText(legacy?.message));
      expect
        .soft(readSessionMessageIdentity(actual.message, actual)?.idempotencyKey)
        .toBe(readSessionMessageIdentity(legacy?.message, legacy)?.idempotencyKey);
      const withoutOptionalField = structuredClone(actual.message);
      if (withoutOptionalField["__openclaw"]) {
        delete withoutOptionalField["__openclaw"].receiptStart;
      }
      expect(readSessionMessageIdentity(withoutOptionalField, actual)).toEqual(
        readSessionMessageIdentity(actual.message, actual),
      );
      if (!keyed) {
        const legacyView = (frames: readonly unknown[]) => {
          const state = createState({ messages: [captured.history] });
          state.sessionKey = sessionKey;
          state.chatRunId = runId;
          for (const frame of frames) {
            if (Value.Check(ChatEventSchema, frame)) {
              handleChatGatewayEvent(state, frame);
            }
          }
          applySessionMessagePayload(state, captured.row, Boolean(state.chatRunId), {
            kind: "live",
            activeRunId: state.chatRunId,
          });
          return renderedText(state);
        };
        const strippedFrames = legacyFrames.map((frame) => structuredClone(frame));
        for (const frame of strippedFrames) {
          if (frame.state === "final") {
            frame.message = withoutOptionalField;
          }
        }
        expect.soft(legacyView(strippedFrames)).toBe(legacyView(captured.frames));
      }
    } finally {
      await gateway.handler.dispose();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  },
);
