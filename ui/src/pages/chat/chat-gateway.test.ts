import { reduceSessionProjection } from "@openclaw/gateway-client/browser";
// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { missingScopeErrorShape } from "../../../../packages/gateway-protocol/src/schema/error-codes.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { createRequireRecord } from "../../../../test/helpers/record.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { SessionsListResult } from "../../api/types.ts";
import { extractText } from "../../lib/chat/message-extract.ts";
import { normalizeMessage } from "../../lib/chat/message-normalizer.ts";
import { createTestSessionCapability } from "../../lib/sessions/session-capability.test-support.ts";
import { sessionListResult } from "../../test-helpers/chat-model.ts";
import { gatewayRequestError } from "../../test-helpers/gateway-errors.test-support.ts";
import { createState } from "./chat-gateway.test-support.ts";
import { handleChatGatewayEvent, type ChatEventPayload } from "./chat-gateway.ts";
import { commitCurrentChatHistorySnapshot } from "./chat-history-snapshot.ts";
import { getChatHistoryLoadState } from "./chat-history-state.ts";
import { createState as createInFlightState } from "./chat-history.inflight.test-support.ts";
import { loadChatHistory } from "./chat-history.ts";
import { activeChatRunStartupStatus, chatStartupStatusLabel } from "./chat-run-startup.ts";
import type { ChatHistoryHost, ChatState } from "./chat-state-contract.ts";
import { buildChatItems } from "./chat-thread-build.ts";
import { nativeMessage } from "./chat-thread-fixtures.test-support.ts";
import {
  getChatSessionProjection,
  publishChatSessionProjection,
  publishChatSessionProjectionMessages,
} from "./history-merge.ts";
import {
  reconcileChatRunAfterSessionStatePublication,
  type ChatRunUiStatus,
} from "./run-lifecycle.ts";
import { applySessionMessagePayload } from "./session-message-apply.ts";
import {
  applyChatCacheSnapshot,
  cacheChatSessionSnapshot,
  readChatMessagesFromCache,
  readChatSessionSnapshot,
} from "./session-message-cache.ts";
import { createSnapshotRecord, parseSnapshotRecord } from "./session-snapshot-record.ts";
import {
  visibleAssistantStreamParts,
  visibleCurrentAssistantStreamTail,
} from "./stream-reconciliation.ts";
import {
  authoritativeHistoryAppliedForRun,
  reconcileAuthoritativeTerminalHistory,
  rememberAuthoritativeTerminal,
  rememberLiveTerminalRun,
} from "./terminal-message-identity.ts";
import type { ToolStreamHost } from "./tool-stream-contract.ts";
import { buildToolStreamIdentity } from "./tool-stream-identity.ts";
import { handleAgentEvent } from "./tool-stream.ts";

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

function chatEvent(
  state: ChatEventPayload["state"],
  payload: Omit<ChatEventPayload, "state" | "sessionKey"> & { sessionKey?: string } = {},
): ChatEventPayload {
  return { runId: "run-1", sessionKey: "main", state, ...payload };
}

function receive(state: ChatState, ...args: Parameters<typeof chatEvent>) {
  return handleChatGatewayEvent(state, chatEvent(...args));
}

function visibleParts(state: ChatState, includeCurrent = false) {
  return visibleAssistantStreamParts(state, { includeCurrent, isHiddenStreamText: () => false });
}

function renderedMessageTexts(state: ChatState, paneId: string) {
  return buildChatItems({
    paneId,
    sessionKey: state.sessionKey,
    runId: state.chatRunId,
    messages: state.chatMessages,
    toolMessages: [],
    streamSegments: state.chatStreamSegments ?? [],
    stream: state.chatStream,
    streamStartedAt: state.chatStreamStartedAt,
    showToolCalls: true,
  }).flatMap((item) =>
    item.kind === "group"
      ? item.messages.map(({ message }) => extractText(message))
      : item.kind === "stream"
        ? [item.text.trim()]
        : [],
  );
}

function expectSettled(state: ChatState) {
  expect(state).toMatchObject({ chatRunId: null, chatStream: null, chatStreamStartedAt: null });
}

function expectTranscript(state: ChatState, ...rows: Array<[string, string]>) {
  expect(state.chatMessages.map(messageShape)).toEqual(
    rows.map(([role, text]) => ({ role, content: [{ type: "text", text }] })),
  );
}

function messageShape(message: unknown) {
  const { role, content } = requireRecord(message);
  return { role, content };
}

const expectAssistant = (state: ChatState, ...texts: string[]) =>
  expectTranscript(state, ...texts.map((text): [string, string] => ["assistant", text]));

const requireRecord = createRequireRecord("record", "expected-non-array-record");

it.each([true, false])(
  "keeps identical injected notes separate without adopting a run (persisted first=%s)",
  (persistedFirst) => {
    const user = userText("Previous question", { id: "user", seq: 1 });
    const reply = replyText("Previous reply", { id: "reply", seq: 2 });
    const state = createState({ chatMessages: [user, reply] });
    const ids = ["note-one", "note-two"];
    const notes = ids.map((id, index) =>
      replyText("Synthetic weekly report", { id, seq: index + 3 }),
    );
    for (const [index, saved] of notes.entries()) {
      if (persistedFirst) {
        applySessionMessagePayload(state, { message: saved }, false, { kind: "history-delta" });
      }
      const event = {
        runId: `inject-${ids[index]}`,
        seq: 0,
        message: replyText("Synthetic weekly report"),
      };
      receive(state, "final", event);
      receive(state, "final", event);
      if (!persistedFirst) {
        applySessionMessagePayload(state, { message: saved }, false, { kind: "history-delta" });
      }
      expect(state.chatMessages).toEqual([user, reply, ...notes.slice(0, index + 1)]);
      expectSettled(state);
      expect(Object.keys(getChatSessionProjection(state).runs)).toEqual([]);
    }
    expect(renderedMessageTexts(state, "injected-notes")).toEqual([
      "Previous question",
      "Previous reply",
      "Synthetic weekly report",
      "Synthetic weekly report",
    ]);
  },
);

it("replaces only the stopped reply when its saved row arrives after a browser reload", async () => {
  const runId = "stopped";
  const text = "The first section is ready.";
  const earlier = replyText(text, { id: "earlier", seq: 1, runId: "other" });
  const user = userText("Continue", { id: "prompt", seq: 2, runId });
  const live = createState({ chatRunId: runId, chatMessages: [earlier, user] });
  receive(live, "delta", { runId, seq: 1, message: replyText(text) });
  receive(live, "aborted", {
    runId,
    seq: 2,
    message: nativeMessage("assistant", [{ type: "text", text }], 123, {
      runId,
      idempotencyKey: "stopped:assistant",
    }),
  });
  expect(live.chatMessages).toHaveLength(3);
  const prepared = await createSnapshotRecord(live.sessionKey, {
    savedAt: 1,
    snapshot: {
      messages: live.chatMessages,
      sessionId: "s1",
      pagination: { hasMore: false },
      deltaCursor: "before-stop",
    },
  });
  const record = await parseSnapshotRecord(prepared?.record, live.sessionKey);
  if (!record) {
    throw new Error("Expected a restorable interrupted transcript");
  }
  const restored = createState();
  applyChatCacheSnapshot(restored, record.snapshot);
  const saved = {
    ...replyText(text, { id: "saved-partial", seq: 3, runId, idempotencyKey: "stopped:assistant" }),
    idempotencyKey: "stopped:assistant",
    openclawAbort: { aborted: true, origin: "rpc", runId },
  };
  expect(restored.chatMessages).toEqual(live.chatMessages);
  const other = replyText(text, { id: "later", seq: 4, runId, idempotencyKey: "other-key" });
  for (let replay = 0; replay < 2; replay++) {
    for (const message of [saved, other]) {
      applySessionMessagePayload(
        restored,
        { message, messageId: message["__openclaw"]?.id, messageSeq: message["__openclaw"]?.seq },
        false,
        { kind: "history-delta" },
      );
    }
    expect(restored.chatMessages).toEqual([earlier, user, saved, other]);
  }
});

it("settles a saved transformed interrupted partial once with both error emitters", () => {
  const runId = "interrupted-run";
  const text = "The saved partial reply should appear once.";
  const user = userText("Ask", { id: "user", seq: 1, runId });
  const saved = {
    role: "assistant",
    content: [
      { type: "text", text: "Saved transformed text" },
      { type: "image", source: { type: "url", url: "https://example.test/proof.png" } },
    ],
    stopReason: "error",
    __openclaw: {
      id: "saved",
      seq: 2,
      runId,
      mirrorOrigin: "codex-app-server",
      idempotencyKey: "saved-key",
    },
  };
  const state = createState({ chatMessages: [user], chatRunId: runId });
  receive(state, "delta", { runId, seq: 12, message: replyText(text) });
  const persist = () =>
    applySessionMessagePayload(state, { runId, message: saved }, true, { kind: "history-delta" });
  persist();
  receive(state, "error", {
    runId,
    seq: 13,
    errorMessage: "codex app-server client closed before turn completed",
    message: replyText(text, { runId, idempotencyKey: "saved-key" }),
  });
  receive(state, "error", { runId, seq: 1, errorMessage: "Outer returned failure" });
  expect(state.chatMessages).toEqual([user, saved]);
  expect(state.chatRunError?.summary).toBeTruthy();
  const restored = createState({ chatMessages: structuredClone(state.chatMessages) });
  applySessionMessagePayload(restored, { runId, message: saved }, true, {
    kind: "history-delta",
  });
  expect(restored.chatMessages).toEqual([user, saved]);
});

it.each([false, true])(
  "replaces only the native widget preamble when persisted (result first=%s)",
  (resultFirst) => {
    vi.stubGlobal("window", globalThis);
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const runId = "widget-persist";
    const user = userText("Compare the routes", { id: "prompt", seq: 1, runId }, 1);
    const sessions: ToolStreamHost["sessions"] = {
      reconcileMutation: async () => ({ status: "refreshed" }),
    };
    const state = { ...createState({ chatRunId: runId, chatMessages: [user] }), sessions };
    const text = "Trail conditions";
    const title = "North Ridge";
    const transcript = () =>
      buildChatItems({
        paneId: "widget-persist",
        sessionKey: state.sessionKey,
        runId,
        messages: state.chatMessages,
        toolMessages: state.chatToolMessages,
        streamSegments: state.chatStreamSegments,
        stream: state.chatStream,
        streamStartedAt: state.chatStreamStartedAt,
        showToolCalls: false,
      }).flatMap((item) =>
        item.kind === "stream"
          ? [item.text]
          : item.kind === "group"
            ? item.messages.flatMap(({ message }) =>
                normalizeMessage(message).content.flatMap((block) =>
                  block.type === "canvas"
                    ? [block.preview.title]
                    : block.type === "text"
                      ? [block.text]
                      : [],
                ),
              )
            : [],
      );
    receive(state, "delta", { runId, seq: 1, message: replyText(text) });
    handleAgentEvent(state, {
      sessionKey: "main",
      runId,
      seq: 1,
      ts: 1,
      stream: "tool",
      data: {
        phase: "widget_preview",
        name: "show_widget",
        toolCallId: "call-1",
        preview: { title, html: "<p>Trail" },
      },
    });
    handleAgentEvent(state, {
      sessionKey: "main",
      runId,
      seq: 2,
      ts: 3,
      stream: "tool",
      data: { phase: "start", name: "show_widget", toolCallId: "call-1" },
    });
    vi.advanceTimersByTime(100);
    expect(transcript()).toEqual(["Compare the routes", text, title]);
    const finishTool = () =>
      handleAgentEvent(state, {
        sessionKey: "main",
        runId,
        seq: 3,
        ts: 4,
        stream: "tool",
        data: {
          phase: "result",
          name: "show_widget",
          toolCallId: "call-1",
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  kind: "canvas",
                  view: {
                    backend: "canvas",
                    id: "cv_routes",
                    url: "/__openclaw__/canvas/documents/cv_routes/index.html",
                    title,
                  },
                  presentation: { target: "assistant_message" },
                }),
              },
            ],
          },
        },
      });
    if (resultFirst) {
      finishTool();
      expect(transcript()).toEqual(["Compare the routes", text, title]);
    }
    const saved = {
      role: "assistant",
      stopReason: "toolUse",
      timestamp: 2,
      content: [
        { type: "text", text },
        { type: "toolCall", id: "call-1", name: "show_widget", arguments: {} },
      ],
      __openclaw: { id: "entry", seq: 2, runId },
    };
    const persist = () =>
      applySessionMessagePayload(
        state,
        { message: saved, messageId: "entry", messageSeq: 2 },
        true,
        {
          kind: "live",
          activeRunId: runId,
        },
      );
    persist();
    expect(state.chatMessages).toEqual([user, saved]);
    expect(state.chatStream).toBeNull();
    if (!resultFirst) {
      finishTool();
    }
    expect(transcript()).toEqual(["Compare the routes", text, title]);
    receive(state, "delta", { runId, seq: 2, replace: true, message: replyText("") });
    receive(state, "delta", { runId, seq: 3, message: replyText(text) });
    persist();
    expect(transcript()).toEqual(["Compare the routes", text, title, text]);
  },
);

it("keeps a later final distinct after an unpositioned steer", () => {
  const runId = "run-1";
  const state = createState({
    chatRunId: runId,
    chatMessages: [
      userText("Ask", { id: "prompt", seq: 1, idempotencyKey: "run-1:user" }, 1),
      userText(
        "Earlier steer",
        {
          id: "earlier-steer",
          seq: 2,
          idempotencyKey: "earlier:user",
          steerTargetRunId: runId,
        },
        2,
      ),
      replyText("Earlier answer", { id: "earlier-answer", seq: 3, runId }, 3),
    ],
  });
  applySessionMessagePayload(
    state,
    {
      clientRunId: runId,
      messageId: "latest-steer",
      message: userText(
        "Latest steer",
        {
          idempotencyKey: "latest:user",
          steerTargetRunId: runId,
        },
        4,
      ),
    },
    true,
    { kind: "live", activeRunId: runId },
  );
  receive(state, "final", {
    message: replyText("New final", undefined, 5),
  });
  expect(state.chatMessages.map(extractText)).toEqual([
    "Ask",
    "Earlier steer",
    "Earlier answer",
    "Latest steer",
    "New final",
  ]);
});

type HistoryResult = {
  messages: Array<unknown>;
  thinkingLevel?: string;
  verboseLevel?: string;
};

function createTestClient(request: unknown): NonNullable<ChatState["client"]> {
  return { request } as unknown as NonNullable<ChatState["client"]>;
}

function createHistoryState(
  request: unknown,
  overrides: Partial<ChatHistoryHost> = {},
): ChatHistoryHost {
  return createHistoryStateForClient(createTestClient(request), overrides);
}

function createResolvedHistoryState(result: unknown, overrides: Partial<ChatHistoryHost> = {}) {
  const request = vi.fn().mockResolvedValue(result);
  return { request, state: createHistoryState(request, overrides) };
}

function createHistorySnapshot(messages: Array<unknown>, overrides: Partial<ChatHistoryHost> = {}) {
  return createResolvedHistoryState({ messages, thinkingLevel: "low" }, overrides);
}

function createHistoryStateForClient(
  client: NonNullable<ChatState["client"]>,
  overrides: Partial<ChatHistoryHost> = {},
): ChatHistoryHost {
  const state = createState({ client, ...overrides });
  if (overrides.sessions) {
    return { ...state, sessions: overrides.sessions };
  }
  const sessions = createTestSessionCapability({
    snapshot: {
      client: state.client,
      phase: state.connected ? "connected" : "reconnecting",
      hello: state.hello,
      sessionKey: state.sessionKey,
    },
    subscribe: () => () => undefined,
    subscribeEvents: () => () => undefined,
  });
  vi.spyOn(sessions, "listBranches").mockResolvedValue([]);
  onTestFinished(() => sessions.dispose());
  return { ...state, sessions };
}

function createAssistantHistory(text: string, overrides: Omit<HistoryResult, "messages"> = {}) {
  return {
    messages: [replyText(text)],
    ...overrides,
  };
}

function seedChatSnapshot(
  state: ChatState,
  target: { sessionKey: string; agentId?: string },
): void {
  if (!state.chatMessagesBySession) {
    throw new Error("expected chat message cache");
  }
  cacheChatSessionSnapshot(state.chatMessagesBySession, state, target, {
    messages: [],
    pagination: { hasMore: false, completeSnapshot: true },
    sessionId: "cached-session",
  });
}

type SessionTestState = ChatState & {
  [key: string]: unknown;
  chatRunStatus?: ChatRunUiStatus | null;
  knownAgentRunIds: Set<string>;
  sessionsResult: SessionsListResult;
};

function runningSession(chatStream: string, overrides: Partial<ChatState> = {}): SessionTestState {
  const runId = overrides.chatRunId ?? "run-1";
  return {
    ...createState({ chatRunId: runId, chatStream, chatStreamStartedAt: 100, ...overrides }),
    knownAgentRunIds: new Set([runId]),
    sessionsResult: sessionListResult(0, [
      {
        key: "main",
        kind: "direct",
        updatedAt: 1,
        hasActiveRun: true,
        activeRunIds: [runId],
        status: "running",
        startedAt: 100,
      },
    ]),
  };
}

function createLiveToolHistoryState(
  messages: unknown[],
  chatStream: string,
  tools: Record<string, unknown>[],
  preambles: Array<{ text: string; ts: number }>,
) {
  const state = createInFlightState({ messages, thinkingLevel: "low" });
  state.chatMessages = [messages[0]];
  state.chatRunId = "run-1";
  state.chatStreamStartedAt = 100;
  vi.stubGlobal("window", globalThis);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  for (const [index, tool] of tools.entries()) {
    const preamble = preambles[index];
    const envelope = { sessionKey: state.sessionKey, runId: "run-1" };
    if (preamble) {
      handleAgentEvent(state, {
        ...envelope,
        seq: index * 2 + 1,
        ts: preamble.ts,
        stream: "item",
        data: {
          kind: "preamble",
          phase: "end",
          itemId: `commentary-${index}`,
          progressText: preamble.text,
        },
      });
    }
    handleAgentEvent(state, {
      ...envelope,
      seq: index * 2 + 2,
      ts: typeof tool.timestamp === "number" ? tool.timestamp : (preamble?.ts ?? 0) + 1,
      stream: "tool",
      data: { phase: "start", toolCallId: String(tool.toolCallId), name: "shell", args: {} },
    });
  }
  vi.advanceTimersByTime(100);
  receive(state, "delta", { message: replyText(chatStream) });
  return state;
}

function textMessage(
  role: "assistant" | "user",
  text: string,
  metadata?: Record<string, unknown>,
  timestamp?: number,
) {
  return {
    role,
    content: [{ type: "text" as const, text }],
    ...(metadata ? { __openclaw: metadata } : {}),
    ...(timestamp === undefined ? {} : { timestamp }),
  };
}

function projectChatMessageEvent(
  state: ChatState,
  event:
    | { type: "sendPending"; runId: string; message: unknown }
    | { type: "messagePersisted"; message: unknown },
): void {
  const scope = { sessionKey: state.sessionKey };
  const projection = reduceSessionProjection(getChatSessionProjection(state, scope), {
    ...event,
    scope,
  });
  publishChatSessionProjection(state, projection);
  state.chatMessages = [...projection.messages];
}

function seedTerminal(
  state: ChatState,
  status: "completed" | "error",
  extra: { message?: unknown; errorMessage?: string },
) {
  const scope = { sessionKey: state.sessionKey };
  publishChatSessionProjection(
    state,
    reduceSessionProjection(getChatSessionProjection(state, scope), {
      type: "runTerminal",
      runId: "run-1",
      status,
      scope,
      ...extra,
    }),
  );
  return scope;
}

const replyText = textMessage.bind(null, "assistant");
const userText = textMessage.bind(null, "user");
const toolCall = (toolCallId: string) => ({
  role: "assistant",
  toolCallId,
  runId: "run-1",
  content: [{ type: "toolcall", name: "shell", arguments: {} }],
});
const pendingSend = (sendRunId: string) => ({
  id: "pending",
  text: "Ask",
  createdAt: 1,
  sendRunId,
  sendState: "sending" as const,
});
const steer = (text: string, key: string, timestamp: number) =>
  userText(text, { idempotencyKey: `${key}:user`, steerTargetRunId: "run-1" }, timestamp);

function createActiveStreamingState() {
  return createState({ chatRunId: "run-user", chatStream: "Working...", chatStreamStartedAt: 123 });
}

describe("handleChatGatewayEvent", () => {
  it("drops sessionless run-idless terminal events instead of materializing them", () => {
    const state = createState();
    const before = state.chatMessages.length;
    handleChatGatewayEvent(state, {
      state: "final",
      message: replyText("leaked companion answer"),
    } as ChatEventPayload);
    expect(state.chatMessages.length).toBe(before);
    expect(JSON.stringify(state.chatMessages)).not.toContain("leaked companion answer");
  });

  it("adopts startup status only for the queued local run before its ACK", () => {
    const state = createState({
      chatQueue: [pendingSend("run-1")],
    });
    receive(state, "status", { runId: "run-other", phase: "preparing_workspace" });
    expect(state.chatRunId).toBeNull();
    expect(state.chatRunStartup).toBeNull();
    receive(state, "status", { phase: "preparing_workspace" });
    expect(state.chatRunId).toBe("run-1");
    expect(state.chatRunStartup).toEqual({
      state: "status",
      runId: "run-1",
      phase: "preparing_workspace",
    });
    receive(state, "final", { message: { role: "assistant", content: "Done" } });
    receive(state, "status", { phase: "preparing_workspace" });
    expect(state.chatRunId).toBeNull();
    expect(state.chatRunStartup).toBeNull();
  });

  it("keeps preparation, model wait, and answer status monotonic through an empty replacement", () => {
    const state = createState({ chatRunId: "run-1", chatStream: "" });
    const label = () =>
      chatStartupStatusLabel(activeChatRunStartupStatus(state.chatRunStartup), null);
    receive(state, "status", { phase: "preparing_context", seq: 1 });
    expect(label()).toBe("Preparing reply");
    receive(state, "delta", {
      runId: "run-other",
      message: { role: "assistant", content: "Other" },
    });
    expect(label()).toBe("Preparing reply");
    receive(state, "status", { phase: "starting_model", seq: 2 });
    expect(label()).toBe("Waiting for a response");
    receive(state, "status", { phase: "preparing_context", seq: 3 });
    expect(label()).toBe("Waiting for a response");
    receive(state, "delta", { message: { role: "assistant", content: "Hello" } });
    expect(state.chatRunStartup).toEqual({
      state: "status",
      phase: "answer",
      runId: "run-1",
      seq: 2,
    });
    receive(state, "delta", { replace: true, message: { role: "assistant", content: "" } });
    receive(state, "status", { phase: "preparing_context", seq: 4 });
    expect(state.chatRunStartup).toMatchObject({ phase: "answer" });
    expect(label()).toBeUndefined();
    expect(state.chatRunId).toBe("run-1");
  });

  it.each(["background", "agent:main:main:thread:$ab"])(
    "appends one projected background final across three panes (%s)",
    (sessionKey) => {
      const cache = new Map();
      const states = ["one", "two", "three"].map((selectedSessionKey) =>
        createState({ chatMessagesBySession: cache, sessionKey: selectedSessionKey }),
      );
      const payload: ChatEventPayload = chatEvent("final", {
        sessionKey,
        message: {
          ...replyText("complete delivery result"),
          openclawDisplayContent: [{ type: "text", text: "background final" }],
        },
      });
      seedChatSnapshot(states[0]!, { sessionKey });

      for (const state of states) {
        handleChatGatewayEvent(state, payload);
      }
      expect(readChatMessagesFromCache(cache, states[0]!, { sessionKey })).toEqual([
        replyText("background final"),
      ]);
    },
  );

  it("keeps a saved introduction through run eviction, cache restoration and backfill", () => {
    const cache = new Map();
    const target = { sessionKey: "main" };
    const state = createState({
      ...target,
      chatRunId: "run-1",
      currentSessionId: "s1",
      chatMessagesBySession: cache,
    });
    const saved = replyText("One", { runId: "run-1", id: "saved", seq: 1 });
    receive(state, "final", {
      message: replyText("Intro\n\nNoon", { runId: "run-1", receiptId: "saved", receiptStart: 7 }),
    });
    applySessionMessagePayload(state, { message: saved }, false, { kind: "history-delta" });
    let projection = getChatSessionProjection(state);
    for (let i = 0; i < 200; i++) {
      projection = reduceSessionProjection(projection, {
        type: "runTerminal",
        runId: `later-${i}`,
        status: "completed",
      });
    }
    publishChatSessionProjection(state, projection);
    expect(getChatSessionProjection(state).runs["run-1"]).toBeUndefined();
    expectAssistant(state, "Intro", "One");
    commitCurrentChatHistorySnapshot(state);
    const cached = structuredClone(readChatSessionSnapshot(cache, state, target)!);
    const restored = createState(target);
    applyChatCacheSnapshot(restored, cached);
    const newer = replyText("Next", { id: "newer", seq: 2 });
    applyChatCacheSnapshot(restored, { ...cached, messages: [newer] });
    expectAssistant(restored, "Next");
    publishChatSessionProjectionMessages(restored, [saved, newer]);
    expectAssistant(restored, "Intro", "One", "Next");
    publishChatSessionProjectionMessages(restored, [saved, newer]);
    applyChatCacheSnapshot(restored, { ...cached, messages: [saved, newer] });
    expectAssistant(restored, "One", "Next");
  });

  it("keeps an unsaved introduction after restoring the selected pane from cache", async () => {
    const cache = new Map();
    const target = { sessionKey: "main" };
    const state = createState({
      ...target,
      chatRunId: "run-1",
      chatMessagesBySession: cache,
      currentSessionId: "s1",
    });
    const meta = { runId: "run-1", idempotencyKey: "receipt" };
    const saved = replyText("One", { ...meta, id: "saved", seq: 2 });
    receive(state, "final", { message: replyText("Intro\n\nNoon", { ...meta, receiptStart: 7 }) });
    applySessionMessagePayload(state, { message: saved }, false, { kind: "history-delta" });
    expectAssistant(state, "Intro", "One");
    commitCurrentChatHistorySnapshot(state);
    const cached = readChatSessionSnapshot(cache, state, target)!;
    const prepared = await createSnapshotRecord(target.sessionKey, {
      savedAt: 1,
      snapshot: cached,
    });
    const record = await parseSnapshotRecord(structuredClone(prepared?.record), target.sessionKey);
    if (!record) {
      throw new Error("Expected a restorable saved answer");
    }
    const restored = createState(target);
    applyChatCacheSnapshot(restored, record.snapshot);
    expectAssistant(restored, "Intro", "One");
    applyChatCacheSnapshot(restored, { ...record.snapshot, messages: [saved] });
    expectAssistant(restored, "Intro", "One");
    applyChatCacheSnapshot(restored, { ...record.snapshot, messages: [saved], sessionId: "s2" });
    expectAssistant(restored, "One");
  });

  it.each([true, false])(
    "keeps unsaved text in a background chat after history loads (saved first: %s)",
    (early) => {
      const target = { sessionKey: "background" };
      const cache = new Map();
      const state = createState({ sessionKey: "other", chatMessagesBySession: cache });
      const meta = { runId: "run-1", idempotencyKey: "receipt" };
      const saved = replyText("One", { ...meta, id: "saved", seq: 1 });
      cacheChatSessionSnapshot(cache, state, target, {
        messages: early ? [saved] : [],
        pagination: { hasMore: false, completeSnapshot: true },
        sessionId: "cached-session",
      });
      const message = replyText("Intro\n\nNoon", { ...meta, receiptStart: 7 });
      receive(state, "final", { ...target, message });
      receive(state, "final", { ...target, message });
      expect(state.chatMessages).toEqual([]);
      const restored = createState(target);
      const cached = readChatSessionSnapshot(cache, state, target)!;
      for (const snapshot of [cached, structuredClone(cached)]) {
        applyChatCacheSnapshot(restored, snapshot);
        expectAssistant(restored, ...(early ? ["Intro", "One"] : ["Intro\n\nNoon"]));
      }
      const history = {
        messages: [saved],
        pagination: restored.chatHistoryPagination,
        sessionId: "cached-session",
      };
      applyChatCacheSnapshot(restored, history);
      expectAssistant(restored, "Intro", "One");
      applyChatCacheSnapshot(restored, history);
      expectAssistant(restored, "Intro", "One");
    },
  );

  it.each(["agent:main:main:thread:$Ab", "agent:main:unrelated"])(
    "keeps a foreign opaque Matrix final out of a cached transcript (selected=%s)",
    (sessionKey) => {
      const target = { sessionKey: "agent:main:main:thread:$Ab" };
      const original = replyText("Original thread reply", { id: "original", seq: 1 });
      const state = createState({ sessionKey, chatMessagesBySession: new Map() });
      const cache = state.chatMessagesBySession!;
      cacheChatSessionSnapshot(cache, state, target, {
        messages: [original],
        pagination: { hasMore: false, completeSnapshot: true },
        sessionId: "original-session",
      });

      receive(state, "final", {
        sessionKey: "agent:main:main:thread:$ab",
        runId: "foreign-run",
        message: replyText("Foreign thread reply", { id: "foreign", seq: 2 }),
      });

      const cached = readChatSessionSnapshot(cache, state, target);
      expect(cached?.messages).toEqual([original]);
      expect(cached?.sessionId).toBe("original-session");
      const restored = createState({ sessionKey: target.sessionKey });
      applyChatCacheSnapshot(restored, cached!);
      expect(restored.chatMessages).toEqual([original]);
      expect(restored.currentSessionId).toBe("original-session");
    },
  );

  it("appends inactive global finals under the payload agent only", () => {
    const visibleMessage = replyText("work visible");
    const state = createState({
      sessionKey: "global",
      assistantAgentId: "work",
      agentsList: { defaultId: "main" },
      chatMessages: [visibleMessage],
      chatMessagesBySession: new Map(),
    });
    const payload: ChatEventPayload = chatEvent("final", {
      runId: "run-main-global",
      sessionKey: "global",
      agentId: "main",
      message: replyText("main final"),
    });
    seedChatSnapshot(state, { sessionKey: "global", agentId: "main" });
    handleChatGatewayEvent(state, payload);
    expect(state.chatMessages).toEqual([visibleMessage]);
    expect(
      readChatMessagesFromCache(state.chatMessagesBySession ?? new Map(), state, {
        sessionKey: "global",
        agentId: "main",
      }),
    ).toEqual([payload.message]);
    expect(state.chatMessagesBySession?.has("agent:work:main")).toBe(false);
  });

  it.each([
    ["empty snapshot", "Draft", ""],
    ["prepared literal marker", "The token is ", "NO_REPLY"],
  ])("replaces the stream with a %s", (_name, previous, snapshot) => {
    const state = createState({ chatRunId: "run-1", chatStream: previous });
    receive(state, "delta", {
      deltaText: "",
      message: replyText(snapshot),
      replace: true,
    });
    expect(state.chatStream).toBe(snapshot);
  });

  it("keeps a delivered legacy text-only assistant visible exactly once across stale history", async () => {
    const final = {
      text: "Delivered answer",
      timestamp: 42,
      __openclaw: { id: "legacy-final", seq: 2 },
    };
    const user = userText("Ask", { id: "persisted-user", seq: 1 });
    const request = vi.fn().mockResolvedValue({ messages: [user] });
    const state = createHistoryState(request, {
      chatMessages: [user],
      chatRunId: "delivered-run",
    });
    receive(state, "final", { runId: "delivered-run", message: final });
    const normalizedFinal = {
      ...final,
      role: "assistant",
      content: [{ type: "text", text: final.text }],
    };
    expect(state.chatMessages).toEqual([user, normalizedFinal]);
    receive(state, "final", { runId: "delivered-run", message: final });
    expect(state.chatMessages).toEqual([user, normalizedFinal]);
    await loadChatHistory(state);
    expect(state.chatMessages).toEqual([user, normalizedFinal]);
    await loadChatHistory(state);
    expect(state.chatMessages).toEqual([user, normalizedFinal]);
  });

  it("settles an active run when its terminal reply was already accepted", () => {
    const runId = "run-1";
    const final = replyText("Delivered answer");
    const state = runningSession("Delivered answer", {
      sessionKey: "main",
      chatRunId: runId,
      chatStreamStartedAt: 123,
      chatRunStartup: { state: "activity", runId },
    });
    state.chatStreamSegments = [{ text: "Retained commentary", ts: 122, toolCallId: "call-1" }];
    state.knownAgentRunIds = new Set([runId]);
    const scope = seedTerminal(state, "completed", { message: final });
    publishChatSessionProjectionMessages(state, [final], { scope });
    receive(state, "final", { runId, message: final });
    expect(state.chatMessages).toEqual([final]);
    expect(state.chatRunId).toBeNull();
    expect(state.chatStream).toBeNull();
    expect(state.chatStreamSegments).toEqual([]);
    expect(state.chatRunStartup).toBeNull();
    expect(state.knownAgentRunIds.has(runId)).toBe(false);
    expect(state.sessionsResult.sessions[0]).toMatchObject({
      status: "done",
      hasActiveRun: false,
      activeRunIds: [],
    });
    expect(state.lastLocalTerminalReconcile).toMatchObject({
      runId,
      sessionKey: "main",
      phase: "done",
      sessionStatus: "done",
    });
  });

  it("preserves one durable keyed commentary row when a steered run finishes", () => {
    const state = createState({
      chatRunId: "run-1",
      chatMessages: [
        textMessage("user", "Ask", { idempotencyKey: "run-1:user" }, 1),
        {
          role: "assistant",
          content: [{ type: "text", text: "Looking into it." }],
          timestamp: 2,
          openclawStreamFallback: {
            itemId: "preamble-1",
            runId: "run-1",
            replacementText: "Looking into it.",
            source: "segment",
          },
        },
        steer("Focus on deployment", "steer-send-1", 3),
      ],
    });
    state.chatStreamSegments = [
      {
        text: "Looking into it.",
        ts: 2,
        itemId: "preamble-1",
        runId: "run-1",
      },
    ];
    receive(state, "final", {
      message: textMessage("assistant", "Final answer.", undefined, 5),
    });
    expectTranscript(
      state,
      ["user", "Ask"],
      ["assistant", "Looking into it."],
      ["user", "Focus on deployment"],
      ["assistant", "Final answer."],
    );
  });

  it("keeps a finishing reply above a correction still awaiting delivery", () => {
    const correction = steer("Change", "change", 3);
    const state = createState({
      chatRunId: "run-1",
      chatStream: "Draft",
      chatStreamStartedAt: 2,
      chatMessages: [
        userText("Ask", { idempotencyKey: "run-1:user" }, 1),
        {
          ...correction,
          __openclaw: { ...correction["__openclaw"], kind: "pending-send", state: "sending" },
        },
      ],
    });
    receive(state, "final", { message: replyText("Draft complete", undefined, 4) });
    expect(renderedMessageTexts(state, "terminal-before-steer")).toEqual([
      "Ask",
      "Draft complete",
      "Change",
    ]);
  });

  it("keeps the complete terminal reply after an accepted steer when no later delta arrived", () => {
    const state = createState({
      chatRunId: "run-1",
      chatStream: "Before steer.",
      chatStreamStartedAt: 2,
      chatMessages: [
        userText("Ask", { idempotencyKey: "run-1:user" }, 1),
        steer("Steer", "steer-1", 3),
      ],
    });
    receive(state, "final", {
      message: replyText("Before steer. Final unseen suffix.", undefined, 4),
    });
    expectTranscript(
      state,
      ["user", "Ask"],
      ["user", "Steer"],
      ["assistant", "Before steer. Final unseen suffix."],
    );
    expect(renderedMessageTexts(state, "terminal-after-steer")).toEqual([
      "Ask",
      "Steer",
      "Before steer. Final unseen suffix.",
    ]);
  });

  it("clears keyed commentary when chatPersistCommentary is false", () => {
    const user = userText("Ask", undefined, 1);
    const state = createState({
      chatRunId: "run-1",
      chatMessages: [user],
      settings: { chatPersistCommentary: false },
    });
    state.chatStreamSegments = [{ text: "Looking into it.", ts: 2, itemId: "preamble-1" }];
    receive(state, "final", { message: replyText("Final answer.", undefined, 5) });
    expectTranscript(state, ["user", "Ask"], ["assistant", "Final answer."]);
    expect(state.chatStreamSegments).toEqual([]);
  });

  it.each([
    [
      "restart interruption",
      { state: "aborted", stopReason: "restart" },
      "aborted",
      "interrupted",
      null,
    ],
    ["ordinary Stop", { state: "aborted" }, "aborted", "killed", null],
    [
      "provider timeout",
      { state: "error", errorKind: "timeout", errorMessage: "agent provider timeout" },
      "timeout",
      "timeout",
      "agent provider timeout",
    ],
  ] as const)(
    "projects the canonical %s status onto the selected session",
    (_name, event, projectionStatus, sessionStatus, errorSummary) => {
      const state = runningSession("Partial assistant reply");
      const staleSessionsResult = state.sessionsResult;

      handleChatGatewayEvent(state, {
        runId: "run-1",
        sessionKey: "main",
        ...event,
      });

      expect(getChatSessionProjection(state, { sessionKey: "main" }).runs["run-1"]?.status).toBe(
        projectionStatus,
      );
      expect(state.sessionsResult.sessions[0]).toMatchObject({
        activeRunIds: [],
        hasActiveRun: false,
        status: sessionStatus,
      });
      expect(state.sessionsResult.sessions[0]?.lastRunError ?? null).toBe(errorSummary);
      expect(state.lastLocalTerminalReconcile?.sessionStatus).toBe(sessionStatus);
      expect(state.chatRunStatus).toMatchObject({
        phase: "interrupted",
        runId: "run-1",
        sessionKey: "main",
      });
      expect(state.chatRunError?.summary ?? null).toBe(errorSummary);
      expect(state).toMatchObject({ chatRunId: null, chatStream: null, chatStreamStartedAt: null });

      state.sessionsResult = staleSessionsResult;
      expect(reconcileChatRunAfterSessionStatePublication(state)).toBe(true);
      expect(state.sessionsResult.sessions[0]).toMatchObject({
        hasActiveRun: false,
        status: sessionStatus,
      });
      expect(state.sessionsResult.sessions[0]?.lastRunError ?? null).toBe(errorSummary);
    },
  );

  it("reconciles cached run and indicator state on terminal events", () => {
    const state = runningSession("Live reply");
    state.compactionStatus = {
      phase: "active",
      runId: "run-1",
      startedAt: 100,
      completedAt: null,
    };
    state.compactionClearTimer = setTimeout(() => undefined, 1_000);
    state.fallbackStatus = {
      selected: "openai/gpt-5.5",
      active: "anthropic/claude-sonnet-4-6",
      attempts: [],
      occurredAt: 100,
    };
    state.fallbackClearTimer = setTimeout(() => undefined, 1_000);
    receive(state, "final", {
      stopReason: "completed",
      yielded: true,
      message: replyText("Live reply"),
    });

    expectSettled(state);
    expect(state.compactionStatus).toBeNull();
    expect(state.compactionClearTimer).toBeNull();
    expect(state.fallbackStatus).toBeNull();
    expect(state.fallbackClearTimer).toBeNull();
    expect(state.chatRunStatus).toMatchObject({
      phase: "done",
      runId: "run-1",
      sessionKey: "main",
    });
    expect(state.sessionsResult.sessions[0]).toMatchObject({
      hasActiveRun: false,
      status: "done",
    });
  });

  it("does not publish Done while a yielded turn has registered continuation work", () => {
    const state = runningSession("Restarting now");
    receive(state, "final", {
      stopReason: "end_turn",
      yielded: true,
      message: replyText("The gateway will restart; I will resume verification afterward."),
    });
    expect(state.chatRunId).toBeNull();
    expect(state.chatStream).toBeNull();
    expect(state.chatRunStatus).toBeNull();
    expect(state.sessionsResult.sessions[0]).toMatchObject({
      hasActiveRun: false,
      activeRunIds: [],
      status: "running",
    });
  });

  it.each([
    { name: "another run", runId: "run-announce", message: replyText("Sub-agent findings") },
    { name: "unowned", runId: undefined, message: undefined },
  ])("keeps the active stream for $name finals", ({ runId, message }) => {
    const state = createActiveStreamingState();
    receive(state, "final", { runId, message });
    expect(state).toMatchObject({
      chatRunId: "run-user",
      chatStream: "Working...",
      chatStreamStartedAt: 123,
    });
    expect(state.chatMessages).toEqual(message ? [message] : []);
  });

  it("preserves a split stream when the terminal message only overlaps its prefix", () => {
    const terminal = replyText("First thought. Configure provider auth.", undefined, 101);
    const state = createState({
      chatRunId: "run-1",
      chatStream: "After tool.",
      chatStreamStartedAt: 100,
      chatStreamSegments: [{ text: "First thought.", ts: 90, toolCallId: "call-1" }],
    });
    receive(state, "error", { errorMessage: "gateway disconnected", message: terminal });
    expect(state.chatRunId).toBeNull();
    expect(state.chatStream).toBeNull();
    expectAssistant(
      state,
      "First thought.",
      "After tool.",
      "First thought. Configure provider auth.",
    );
    expect(state.chatMessages[2]).toEqual(terminal);
    expect(state.chatRunError).toEqual({ summary: "gateway disconnected", runId: "run-1" });
  });

  it.each([
    [
      "openai",
      429,
      "subscription_sharing_workplace_individual_usage_limit_exceeded",
      "chatgpt_business_usage_limit",
    ],
    ["openai", 429, "subscription_sharing_usage_limit_exceeded", "chatgpt_consumer_usage_limit"],
    ["openai", 429, "rate_limit_exceeded", undefined],
    ["openai", 403, "subscription_sharing_workplace_individual_usage_limit_exceeded", undefined],
    ["other", 429, "subscription_sharing_workplace_individual_usage_limit_exceeded", undefined],
  ])(
    "classifies ChatGPT sharing limits only from provider facts (%s, %s, %s)",
    (provider, httpStatus, providerErrorCode, kind) => {
      const state = createState({ chatRunId: "run-1" });
      receive(state, "error", {
        errorMessage: "Usage limit reached",
        errorDetail: { provider, httpStatus, providerErrorCode },
      });
      expect(state.chatRunError?.kind).toBe(kind);
      expect(state.chatRunError?.runId).toBe("run-1");
    },
  );

  it.each([
    [
      "subscription_sharing_workplace_individual_usage_limit_exceeded",
      "chatgpt_business_usage_limit",
    ],
    ["subscription_sharing_usage_limit_exceeded", "chatgpt_consumer_usage_limit"],
  ])(
    "adopts %s recovery after history publishes the same terminal summary",
    (providerErrorCode, kind) => {
      const summary = "Usage limit reached";
      const state = createState({
        chatRunId: "run-1",
        chatRunError: { runId: "run-1", summary },
      });
      seedTerminal(state, "error", { errorMessage: summary });
      receive(state, "error", {
        errorMessage: summary,
        errorDetail: {
          provider: "openai",
          httpStatus: 429,
          providerErrorCode,
        },
      });
      expect(state.chatRunError?.kind).toBe(kind);
      expect(state.chatRunError?.runId).toBe("run-1");
    },
  );

  it.each([
    {
      kind: "auth_refresh",
      payload: { errorDetail: { providerRuntimeFailureKind: "auth_refresh" } },
    },
    { kind: "stop", payload: { stopReason: "aborted-partial-persistence-failed" } },
    { kind: "state_contention", payload: { errorKind: "state_contention" } },
  ] as const)(
    "adopts $kind recovery after history publishes the same failure",
    ({ kind, payload }) => {
      const summary = "The operation failed.";
      const state = createState({
        chatRunId: "run-1",
        chatRunError: { runId: "run-1", summary },
      });
      seedTerminal(state, "error", { errorMessage: summary });
      receive(state, "error", { errorMessage: summary, ...payload });
      expect(state.chatRunError).toEqual({ runId: "run-1", summary, kind });
    },
  );

  it("does not label a newer response with a completed run's late error", () => {
    const state = createState({ chatRunId: "run-completed" });
    receive(state, "final", {
      runId: "run-completed",
      message: replyText("Delivered once."),
    });
    receive(state, "delta", {
      runId: "run-newer",
      message: replyText("Newer response"),
    });
    receive(state, "error", {
      runId: "run-completed",
      errorMessage: "late provider failure",
      errorDetail: { providerRuntimeFailureKind: "auth_refresh", provider: "openai" },
    });
    expect(state.chatRunId).toBe("run-newer");
    expect(state.chatStream).toBe("Newer response");
    expectAssistant(state, "Delivered once.");
    expect(state.chatRunError).toBeNull();
  });

  it("upgrades an empty final to one authoritative assistant reply", () => {
    const state = createState({ chatRunId: "run-empty-final" });
    receive(state, "final", { runId: "run-empty-final" });
    const deliveredFinal = chatEvent("final", {
      runId: "run-empty-final",
      message: replyText("Delayed authoritative reply."),
    });
    handleChatGatewayEvent(state, deliveredFinal);
    handleChatGatewayEvent(state, deliveredFinal);
    expectAssistant(state, "Delayed authoritative reply.");
    expect(state.chatRunId).toBeNull();
  });

  it("replaces retry progress and clears it on delta", () => {
    const state = createState({ chatRunId: "run-retry" });
    const envelope = { sessionKey: "main", runId: "run-retry" };
    receive(state, "delta", { ...envelope, deltaText: "" });
    for (const attempt of [2, 3]) {
      receive(state, "status", {
        ...envelope,
        seq: attempt,
        retry: { attempt, maxAttempts: 10, reason: "rate_limit", retryAt: 10_000 + attempt },
      });
      expect(chatStartupStatusLabel(activeChatRunStartupStatus(state.chatRunStartup), null)).toBe(
        "Retrying",
      );
      expect(state.chatRunStartup).toMatchObject({
        phase: "retrying",
        retryAt: 10_000 + attempt,
        seq: attempt,
      });
      expect(state.chatMessages).toEqual([]);
      expect(state.chatRunError).toBeFalsy();
    }
    handleChatGatewayEvent(state, { ...envelope, state: "delta" });
    expect(activeChatRunStartupStatus(state.chatRunStartup)).toBeNull();
  });

  it("keeps resumed deltas in one reply after repeated normalized assistant role errors", () => {
    const role = " Assistant ";
    const content = [{ type: "text", text: "⚠️ Error: provider rate limit" }];
    const state = createState({ chatRunId: "run-retry" });
    const envelope = { sessionKey: "main", runId: "run-retry" };
    for (let attempt = 0; attempt < 4; attempt++) {
      receive(state, "error", {
        ...envelope,
        seq: attempt + 1,
        errorMessage: "provider rate limit",
        message: { role, content, stopReason: "error" },
      });
    }
    const terminalMessages = [...state.chatMessages];
    receive(state, "delta", { ...envelope, seq: 3, deltaText: "stale output" });
    expect(state.chatRunId).toBeNull();
    expect(state.chatStream).toBeNull();
    expect(state.chatMessages).toEqual(terminalMessages);
    expect(state.chatRunError).not.toBeNull();
    let seq = 5;
    for (const text of ["I", "I agree", "I agree with that product direction."]) {
      receive(state, "delta", {
        ...envelope,
        seq: seq++,
        message: replyText(text),
      });
      expect(state.chatStream).toBe(text);
      expect(state.chatRunId).toBe(envelope.runId);
      expect(state.chatMessages).toEqual([]);
      expect(state.chatRunError).toBeNull();
    }
    receive(state, "final", {
      ...envelope,
      seq,
      message: replyText("I agree with that product direction."),
    });
    expectAssistant(state, "I agree with that product direction.");
    expect(state.chatStreamSegments ?? []).toEqual([]);
    expect(state.chatRunId).toBeNull();
  });
});

describe("authoritative terminal history identity", () => {
  it.each([false, true])(
    "keeps the live pairing QR through history refreshes (history first=%s)",
    async (historyFirst) => {
      const text =
        "Scan this QR code with the OpenClaw iOS app:\n\n- Gateway: wss://pair.example.invalid\n- Auth: token\n- Security: single-use bootstrap token";
      const saved = replyText(text, { id: "pair-reply", seq: 2, runId: "run-1" });
      const qr = {
        type: "openclaw_pairing_qr",
        image_url: "data:image/png;base64,c3ludGhldGljLXFy",
        alt: "OpenClaw pairing QR code",
        expiresAtMs: Date.now() + 600_000,
        sensitive: true,
      };
      const live = { ...saved, content: [{ type: "text", text }, qr] };
      const { state, request } = createResolvedHistoryState(
        { messages: [saved], sessionId: "pair-session" },
        { chatRunId: "run-1", currentSessionId: "pair-session" },
      );
      if (historyFirst) {
        rememberAuthoritativeTerminal({
          host: state,
          event: { key: "main", runId: "run-1", hasActiveRun: false },
          payload: { message: saved },
          matchesChat: true,
          runIdBeforeApply: "run-1",
        });
        await loadChatHistory(state);
        expect(authoritativeHistoryAppliedForRun(state, "run-1")).toBe(true);
      }
      receive(state, "final", { message: live });
      expect(state.chatMessages).toEqual([live]);
      for (let refresh = 0; refresh < 2; refresh += 1) {
        await loadChatHistory(state);
        expect(state.chatMessages).toEqual([live]);
      }
      const revised = { ...saved, content: [{ type: "text", text: "Updated pairing details" }] };
      applySessionMessagePayload(state, { message: revised }, false, { kind: "history-delta" });
      expect(state.chatMessages).toEqual([{ ...revised, content: [...revised.content, qr] }]);
      request.mockResolvedValue({ messages: [revised], sessionId: "pair-session" });
      await loadChatHistory(state);
      request.mockResolvedValue({ messages: [], sessionId: "pair-session" });
      await loadChatHistory(state);
      expect(state.chatMessages).toEqual([]);
    },
  );

  it("does not retire a native terminal for user or imported identities with a colliding id", () => {
    const collisions = [
      userText("Different native user", { id: "native-terminal" }),
      replyText("Different imported assistant", {
        id: "native-terminal",
        importedFrom: "claude-cli",
        cliSessionId: "external-session",
        externalId: "external-terminal",
      }),
    ];
    const host = {};
    const nativeTerminal = replyText("Native terminal", {
      id: "native-terminal",
    });
    const liveTerminal = rememberLiveTerminalRun(replyText("Native terminal"), "run-1");
    rememberAuthoritativeTerminal({
      event: { key: "main", runId: "run-1", hasActiveRun: false },
      host,
      matchesChat: true,
      payload: {
        message: nativeTerminal,
        messageId: "conflicting-envelope-id",
      },
      runIdBeforeApply: "run-1",
    });
    const previousMessages = [liveTerminal];
    const collided = reconcileAuthoritativeTerminalHistory({
      host,
      previousMessages,
      sessionKey: "main",
      visibleMessages: collisions,
    });
    expect(collided).toEqual(previousMessages);
    expect(authoritativeHistoryAppliedForRun(host, "run-1")).toBe(false);
    const persisted = reconcileAuthoritativeTerminalHistory({
      host,
      previousMessages,
      sessionKey: "main",
      visibleMessages: [...collisions, nativeTerminal],
    });
    expect(persisted).toEqual([]);
    expect(authoritativeHistoryAppliedForRun(host, "run-1")).toBe(true);
  });
});

describe("loadChatHistory filtering", () => {
  it("trusts prepared history text while filtering synthetic rows and heartbeat acknowledgments", async () => {
    const repair =
      "[openclaw] missing tool result in session history; inserted synthetic error result for transcript repair.";
    const visible = [
      userText("NO_REPLY"),
      userText(repair),
      replyText("NO_REPLY"),
      { role: "assistant", text: "  NO_REPLY  " },
      replyText("Real answer"),
      { role: "assistant", text: "real reply", content: "NO_REPLY" },
      { role: "user", content: "", __openclaw: { media: [{ path: "/tmp/user.png" }] } },
      {
        role: "toolResult",
        toolCallId: "real",
        toolName: "shell",
        content: [{ type: "text", text: "real tool output" }],
      },
    ];
    const hidden = [
      replyText("HEARTBEAT_OK"),
      userText(
        "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>\nsubagent completion payload\n<<<END_OPENCLAW_INTERNAL_CONTEXT>>>",
      ),
      { role: "user", content: "" },
      {
        role: "toolResult",
        toolCallId: "synthetic",
        toolName: "unknown",
        isError: true,
        content: [{ type: "text", text: repair }],
      },
    ];
    const { state } = createResolvedHistoryState({
      messages: [...hidden, ...visible],
      thinkingLevel: "low",
      verboseLevel: "full",
    });
    await loadChatHistory(state);
    expect(state.chatMessages).toEqual(visible);
    expect(state.chatVerboseLevel).toBe("full");
    expect(state.chatLoading).toBe(false);
  });

  it("omits literal global agentId until selected/default agent is known", async () => {
    const { request, state } = createResolvedHistoryState(
      { messages: [] },
      {
        sessionKey: "global",
      },
    );
    await loadChatHistory(state);
    expect(request).toHaveBeenCalledWith(
      "chat.history",
      expect.not.objectContaining({ agentId: expect.anything() }),
      { signal: expect.any(AbortSignal), timeoutMs: 30_000 },
    );
  });

  it("uses hello default agent for literal global history before agents list loads", async () => {
    const { request, state } = createResolvedHistoryState(
      { messages: [] },
      {
        sessionKey: "global",
        hello: {
          type: "hello-ok",
          protocol: 4,
          auth: { role: "operator", scopes: [] },
          snapshot: {
            sessionDefaults: {
              defaultAgentId: "ops",
              mainKey: "main",
              mainSessionKey: "agent:ops:main",
            },
          },
        },
      },
    );
    await loadChatHistory(state);
    expect(request).toHaveBeenCalledWith(
      "chat.history",
      expect.objectContaining({ sessionKey: "global", agentId: "ops" }),
      { signal: expect.any(AbortSignal), timeoutMs: 30_000 },
    );
  });

  it("caches global history under the selected agent only", async () => {
    const messages = [replyText("work history")];
    const { state } = createResolvedHistoryState(
      { messages },
      {
        sessionKey: "global",
        assistantAgentId: "work",
        agentsList: { defaultId: "main" },
        chatMessagesBySession: new Map(),
      },
    );
    await loadChatHistory(state);
    expect(
      readChatMessagesFromCache(state.chatMessagesBySession ?? new Map(), state, {
        sessionKey: "global",
        agentId: "work",
      }),
    ).toEqual(messages);
    expect(state.chatMessagesBySession?.has("agent:main:main")).toBe(false);
  });
});

describe("loadChatHistory retry handling", () => {
  it("expires shared startup readers together and allows an explicit retry", async () => {
    const unavailable = gatewayRequestError(
      "UNAVAILABLE",
      "chat.history unavailable during gateway startup",
      { details: { method: "chat.history" }, retryable: true, retryAfterMs: 59_000 },
    );
    const secondAttempt = createDeferred<unknown>();
    const request = vi
      .fn()
      .mockRejectedValueOnce(unavailable)
      .mockImplementationOnce(() => secondAttempt.promise)
      .mockResolvedValueOnce(createAssistantHistory("awake"));
    const client = createTestClient(request);
    const firstState = createHistoryStateForClient(client);
    const secondState = createHistoryStateForClient(client, { sessions: firstState.sessions });
    const firstLoad = loadChatHistory(firstState);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(59_000);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    const secondLoad = loadChatHistory(secondState);
    expect(request).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_001);
    await Promise.all([firstLoad, secondLoad]);
    for (const state of [firstState, secondState]) {
      expect(state.chatLoading).toBe(false);
      expect(getChatHistoryLoadState(state)).toMatchObject({
        phase: "failed",
        message: expect.stringContaining("in time"),
      });
    }
    expect(request.mock.calls[1]?.[2]?.signal.aborted).toBe(true);
    await loadChatHistory(secondState);
    expect(request).toHaveBeenCalledTimes(3);
    expect(secondState.chatMessages).toEqual([replyText("awake")]);
    expect(firstState.chatMessages).toEqual([]);
    secondAttempt.resolve(createAssistantHistory("expired"));
    await vi.advanceTimersByTimeAsync(0);
    expect(secondState.chatMessages).toEqual([replyText("awake")]);
  });

  const historyTool = (id: string, text: string, timestamp: number, seq: number) => ({
    role: "toolResult",
    toolCallId: id,
    toolName: "shell",
    content: [{ type: "text", text }],
    timestamp,
    __openclaw: { seq },
  });

  it.each([false, true])(
    "recovers keyed commentary and prunes only persisted tool cards (partial=%s)",
    async (partial) => {
      const tools = [
        historyTool("call_1", "first output", 2, 2),
        partial
          ? {
              ...toolCall("call_2"),
              content: [
                ...toolCall("call_2").content,
                { type: "toolresult", name: "shell", text: "second output" },
              ],
              timestamp: 4,
            }
          : historyTool("call_2", "second output", 4, 3),
      ];
      const persistedCount = partial ? 1 : 2;
      const preambles = [
        { text: "before first tool", ts: 1 },
        { text: "before second tool", ts: 3 },
      ];
      const stream = "Still answering.";
      const expectedRows: Array<number | { text: string; timestamp: number }> = [
        { text: "before first tool", timestamp: 1 },
        0,
        ...(partial ? [] : [{ text: "before second tool", timestamp: 3 }, 1]),
      ];
      const remainingTools = partial ? [1] : [];
      const remainingSegments = partial
        ? [{ text: "before second tool", ts: 3, toolCallId: "call_2" }]
        : [];
      const persistedUser = userText("latest ask", { seq: 1 });
      const state = createLiveToolHistoryState(
        [persistedUser, ...tools.slice(0, persistedCount)],
        stream,
        tools,
        preambles,
      );
      const liveTools = [...state.chatToolMessages];

      await loadChatHistory(state);

      expect(state.chatMessages).toEqual([
        persistedUser,
        ...expectedRows.map((row) =>
          typeof row === "number"
            ? tools[row]
            : expect.objectContaining(replyText(row.text, undefined, row.timestamp)),
        ),
      ]);
      expect(state).toMatchObject({
        chatRunId: "run-1",
        chatStream: stream,
        chatStreamStartedAt: 100,
      });
      expect(state.chatToolMessages).toEqual(remainingTools.map((index) => liveTools[index]));
      expect(state.toolStreamOrder).toEqual(
        remainingTools.map((index) =>
          buildToolStreamIdentity("run-1", String(tools[index]?.toolCallId)),
        ),
      );
      expect(visibleCurrentAssistantStreamTail(state, () => false)).toBe("Still answering.");
      expect(
        visibleParts(state).map(({ text, timestamp, toolCallId }) => ({
          text,
          ts: timestamp,
          toolCallId,
        })),
      ).toEqual(remainingSegments);
      expect(new Set(state.toolStreamById.keys())).toEqual(new Set(state.toolStreamOrder));
    },
  );

  it("clears live tool cards for recorded content-block results", async () => {
    const persistedUser = userText("latest ask", { seq: 1 });
    const persistedToolResult = nativeMessage(
      "assistant",
      [{ type: "toolResult", id: "call_1", name: "shell", text: "done" }],
      2,
      { seq: 2 },
    );
    const state = createLiveToolHistoryState(
      [persistedUser, persistedToolResult],
      "Still answering.",
      [toolCall("call_1")],
      [{ text: "before tool", ts: 1 }],
    );
    await loadChatHistory(state);
    expect(state.chatMessages).toEqual([
      persistedUser,
      expect.objectContaining({ ...replyText("before tool"), timestamp: 1 }),
      persistedToolResult,
    ]);
    expect(state).toMatchObject({
      chatRunId: "run-1",
      chatStream: "Still answering.",
      chatStreamStartedAt: 100,
      chatToolMessages: [],
      toolStreamOrder: [],
    });
    expect(visibleParts(state)).toEqual([]);
    expect(state.toolStreamById.size).toBe(0);
  });

  it("places materialized streamed text after a persisted user prompt with a later clock", async () => {
    const userTimestamp = 200;
    const streamTimestamp = 100;
    const persistedUser = userText("first", { seq: 1 }, userTimestamp);
    const { state } = createHistorySnapshot([persistedUser], {
      chatMessages: [persistedUser],
      chatRunId: null,
      chatStream: "Partial answer before history catch-up.",
      chatStreamStartedAt: streamTimestamp,
    });
    await loadChatHistory(state);
    expectTranscript(
      state,
      ["user", "first"],
      ["assistant", "Partial answer before history catch-up."],
    );
    expect(state.chatMessages[0]).toEqual(persistedUser);
    expect(renderedMessageTexts(state, "materialized-stream-order")).toEqual([
      "first",
      "Partial answer before history catch-up.",
    ]);
    expect(requireRecord(state.chatMessages[1]).timestamp).toBe(streamTimestamp);
    expect(state.chatStream).toBeNull();
    expect(state.chatStreamStartedAt).toBeNull();
  });

  it("keeps live tool cards when history only replaces streamed text", async () => {
    const persistedUser = userText("latest ask", { seq: 1 });
    const historyAssistant = replyText("First visible stream text. More final text.", { seq: 2 });
    const state = createLiveToolHistoryState(
      [persistedUser, historyAssistant],
      "First visible stream text.",
      [toolCall("call_current")],
      [],
    );
    const liveToolMessage = state.chatToolMessages[0];
    await loadChatHistory(state);
    expect(state.chatMessages).toEqual([persistedUser, historyAssistant]);
    expect(state.chatStream).toBeNull();
    expect(state.chatStreamStartedAt).toBeNull();
    expect(state.chatToolMessages).toEqual([liveToolMessage]);
    expect(state.chatStreamSegments).toMatchObject([
      { text: "First visible stream text.", runId: "run-1", persisted: true },
    ]);
    expect(visibleParts(state)).toEqual([]);
    expect(state.toolStreamById.size).toBe(1);
    expect(state.toolStreamOrder).toEqual([buildToolStreamIdentity("run-1", "call_current")]);
  });

  it("shows a targeted message when chat history is unauthorized", async () => {
    const scopeError = missingScopeErrorShape({
      missingScope: "operator.read",
      requiredScopes: ["operator.read"],
    });
    const request = vi.fn().mockRejectedValue(new GatewayRequestError(scopeError));
    const state = createHistoryState(request, {
      chatMessages: [replyText("old")],
      chatVerboseLevel: "full",
    });
    await loadChatHistory(state);
    expect(state.chatMessages).toStrictEqual([]);
    expect(state.chatVerboseLevel).toBeNull();
    expect(getChatHistoryLoadState(state)).toMatchObject({
      phase: "failed",
      message:
        "This connection doesn’t have read access to chat history. Ask the person who manages your access to grant it.",
      retryable: false,
    });
    expect(state.lastError).toBeNull();
    expect(state.chatError).toBeNull();
    expect(state.chatLoading).toBe(false);
  });

  it("refreshes history for a new pending source and coalesces unchanged receipt queries", async () => {
    const staleHistory = createDeferred<HistoryResult>();
    const currentHistory = createDeferred<HistoryResult>();
    const currentHistoryStarted = createDeferred();
    const request = vi
      .fn()
      .mockImplementationOnce(() => staleHistory.promise)
      .mockImplementationOnce(() => {
        currentHistoryStarted.resolve();
        return currentHistory.promise;
      });
    const state = createHistoryState(request);
    const firstLoad = loadChatHistory(state);
    const pending = userText("new local ask", {
      idempotencyKey: "same-session-pending-run:user",
    });
    projectChatMessageEvent(state, {
      type: "sendPending",
      runId: "same-session-pending-run",
      message: pending,
    });
    const secondLoad = loadChatHistory(state);
    const thirdLoad = loadChatHistory(state);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]?.[1]).not.toHaveProperty("inputRunIds");
    expect(state.chatMessages).toEqual([pending]);

    staleHistory.resolve(createAssistantHistory("stale history"));
    await currentHistoryStarted.promise;
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1]?.[1]).toMatchObject({
      inputRunIds: ["same-session-pending-run"],
    });
    expect(state.chatMessages).toEqual([pending]);
    expect(state.chatLoading).toBe(true);
    const persisted = replyText("persisted history", {
      id: "same-session-history-assistant",
      seq: 1,
    });
    currentHistory.resolve({ messages: [persisted] });
    await Promise.all([firstLoad, secondLoad, thirdLoad]);
    expect(request).toHaveBeenCalledTimes(2);
    expect(state.chatMessages).toEqual([persisted, pending]);
    expect(state.chatLoading).toBe(false);
  });

  it.each(["success", "error"] as const)(
    "rejects stale %s and cleanup after reconnect",
    async (outcome) => {
      const staleRequest = createDeferred<HistoryResult>();
      const freshRequest = createDeferred<HistoryResult>();
      const request = vi
        .fn()
        .mockImplementationOnce(() => staleRequest.promise)
        .mockImplementationOnce(() => freshRequest.promise);
      const client = createTestClient(request);
      const visibleMessage = replyText("visible before reconnect");
      const state = createHistoryStateForClient(client, {
        chatMessages: [visibleMessage],
        connectionEpoch: 1,
      });
      const staleLoad = loadChatHistory(state);
      state.connected = false;
      state.connectionEpoch = 2;
      state.connected = true;
      state.connectionEpoch = 3;
      const freshLoad = outcome === "success" ? loadChatHistory(state) : undefined;
      if (outcome === "success") {
        expect(request).toHaveBeenCalledTimes(2);
        staleRequest.resolve(createAssistantHistory("stale history", { thinkingLevel: "high" }));
      } else {
        state.chatLoading = true;
        staleRequest.reject(new Error("stale history failure"));
      }
      await staleLoad;
      expect(state.chatMessages).toEqual([visibleMessage]);
      expect(state.chatLoading).toBe(true);
      if (outcome === "success") {
        freshRequest.resolve(createAssistantHistory("fresh history", { thinkingLevel: "low" }));
        await freshLoad;
        expect(state.chatMessages).toEqual([replyText("fresh history")]);
        expect(state.chatLoading).toBe(false);
      } else {
        expect(state.lastError).toBeNull();
        expect(state.chatError).toBeNull();
        expect(getChatHistoryLoadState(state)).toMatchObject({ phase: "pending-connection" });
      }
    },
  );

  it("ignores stale global history responses after switching selected agents", async () => {
    const workRequest = createDeferred<HistoryResult>();
    const request = vi.fn((_method: string, params?: { agentId?: string; sessionKey?: string }) => {
      if (params?.sessionKey === "global" && params.agentId === "work") {
        return workRequest.promise;
      }
      throw new Error(`Unexpected request: ${JSON.stringify(params)}`);
    });
    const state = createHistoryState(request, {
      sessionKey: "global",
      assistantAgentId: "work",
      agentsList: { defaultId: "main" },
      chatMessages: [replyText("visible old")],
    });
    const load = loadChatHistory(state);
    state.assistantAgentId = "main";
    workRequest.resolve(createAssistantHistory("work history", { thinkingLevel: "high" }));
    await load;
    expect(state.chatLoading).toBe(false);
    expect(state.chatMessages).toEqual([replyText("visible old")]);
  });
});

function createAbortDiagnosticState(runId = "run-validation-abort") {
  return runningSession("Partial assistant reply", { chatRunId: runId, chatRunError: null });
}

describe("aborted chat diagnostics", () => {
  it("keeps first-terminal provider sign-out killed and interrupted", () => {
    const stopReason = "auth-revoked";
    const expectedError =
      "This reply stopped because the provider was signed out. Sign in again or choose another model.";
    const state = createAbortDiagnosticState();
    receive(state, "aborted", {
      runId: "run-validation-abort",
      stopReason,
    });
    expect(state.chatRunError?.summary ?? null).toBe(expectedError);
    expect(state.chatRunStatus).toMatchObject({
      phase: "interrupted",
      runId: "run-validation-abort",
      sessionKey: "main",
    });
    expect(state.lastLocalTerminalReconcile?.sessionStatus).toBe("killed");
    expect(state.sessionsResult?.sessions[0]).toMatchObject({
      activeRunIds: [],
      hasActiveRun: false,
      status: "killed",
    });
    expect(state.chatRunId).toBeNull();
  });

  it.each(["pending", "completed"] as const)(
    "does not restore an old diagnostic after a newer %s send",
    (phase) => {
      const state = createAbortDiagnosticState("run-old");
      receive(state, "aborted", { runId: "run-old" });
      if (phase === "pending") {
        state.chatQueue = [pendingSend("run-new")];
      } else {
        state.chatRunId = "run-new";
        state.chatStream = "New final answer";
        receive(state, "final", {
          runId: "run-new",
          message: replyText("New final answer"),
        });
      }
      receive(state, "aborted", {
        runId: "run-old",
        errorMessage: "edit tool validation failed: invalid arguments",
      });
      expect(state.chatRunError).toBeNull();
      expect(state.lastLocalTerminalReconcile?.runId).toBe(
        phase === "pending" ? "run-old" : "run-new",
      );
      expect(state.chatRunId).toBeNull();
      if (phase === "completed") {
        expect(state.chatMessages.at(-1)).toMatchObject(replyText("New final answer"));
      }
    },
  );
});

it("accepts two same-run finals with identical text and different native receipt IDs", () => {
  const state = createState({ chatRunId: "run-1" });
  const first = textMessage("assistant", "Same answer", { runId: "run-1", receiptId: "first" });
  const second = textMessage("assistant", "Same answer", { runId: "run-1", receiptId: "second" });
  receive(state, "final", { message: first });
  receive(state, "final", { message: structuredClone(first) });
  expectAssistant(state, "Same answer");
  receive(state, "final", { message: second });
  receive(state, "final", { message: structuredClone(second) });
  expectAssistant(state, "Same answer", "Same answer");
});

it("keeps a later keyless final's introduction when its saved row arrived first", () => {
  const state = createState({ chatRunId: "run-1" });
  const first = textMessage("assistant", "Lead\n\nReady", {
    runId: "run-1",
    idempotencyKey: "first",
    receiptStart: 6,
  });
  const firstRow = textMessage("assistant", "Ready", {
    runId: "run-1",
    idempotencyKey: "first",
    id: "one",
    seq: 1,
  });
  const second = textMessage("assistant", "Intro\n\nNoon", {
    runId: "run-1",
    receiptId: "two",
    receiptStart: 7,
  });
  const secondRow = textMessage("assistant", "One", { runId: "run-1", id: "two", seq: 2 });
  receive(state, "final", { message: first });
  applySessionMessagePayload(
    state,
    { message: firstRow, runId: "run-1", sessionKey: "main" },
    false,
    { kind: "history-delta" },
  );
  applySessionMessagePayload(
    state,
    { message: secondRow, runId: "run-1", sessionKey: "main" },
    false,
    { kind: "history-delta" },
  );
  receive(state, "final", { message: second });
  expectAssistant(state, "Lead", "Ready", "Intro", "One");
});

it("keeps a later canvas preview when its saved row arrived before the final", () => {
  const state = createState({ chatRunId: "run-1" });
  const first = textMessage("assistant", "Lead\n\nReady", {
    runId: "run-1",
    idempotencyKey: "first",
    receiptStart: 6,
  });
  const firstRow = textMessage("assistant", "Ready", {
    runId: "run-1",
    idempotencyKey: "first",
    id: "one",
    seq: 1,
  });
  const secondRow = textMessage("assistant", "One", { runId: "run-1", id: "two", seq: 2 });
  const canvas = { type: "canvas", preview: { title: "Route" } };
  const second = {
    ...textMessage("assistant", "Noon", { runId: "run-1", receiptId: "two", receiptStart: 0 }),
    content: [{ type: "text", text: "Noon" }, canvas],
  };
  receive(state, "final", { message: first });
  applySessionMessagePayload(
    state,
    { message: firstRow, runId: "run-1", sessionKey: "main" },
    false,
    { kind: "history-delta" },
  );
  applySessionMessagePayload(
    state,
    { message: secondRow, runId: "run-1", sessionKey: "main" },
    false,
    { kind: "history-delta" },
  );
  receive(state, "final", { message: second });
  expect(state.chatMessages).toHaveLength(4);
  expect(state.chatMessages.slice(0, 2).map(extractText)).toEqual(["Lead", "Ready"]);
  expect(state.chatMessages[2]).toMatchObject({ content: [canvas] });
  expect(extractText(state.chatMessages[3])).toBe("One");
});
