/* @vitest-environment jsdom */

import type { UsersMentionableResult } from "@openclaw/gateway-protocol";
import { expectDefined } from "@openclaw/normalization-core";
import { createComponent, createMemo, merge } from "solid-js";
import { expect, it, vi } from "vitest";
import { composeTranscriptDisplay } from "../../../../src/chat/transcript-display-position.ts";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { createApplicationContextProvider } from "../../test-helpers/application-context.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { createSolidApplicationContextProvider } from "../../test-helpers/solid-application-context.tsx";
import { flush, waitForSolid } from "../../test-helpers/solid-settle.ts";
import "./chat-pane.tsx";
import { createGatewayBrowserClientFixture } from "./chat-application-context.test-support.ts";
import { handleChatGatewayEvent } from "./chat-gateway.ts";
import type { ChatHistoryPagination } from "./chat-history-pagination.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { getChatRefreshSendTarget, resetChatHistoryProjection } from "./chat-history-state.ts";
import { message, renderedText } from "./chat-history.inflight.test-support.ts";
import { loadChatHistory } from "./chat-history.ts";
import {
  appendChatThread,
  createNativeShowEarlierPane,
  createRefreshChatPane,
  createStagedPrefetchPane,
  createTestChatPane,
  nativeHistoryMessage,
  nativeHistorySeq,
  stagedPagesRequest,
} from "./chat-pane-history.test-support.ts";
import { applyChatPendingInputs } from "./chat-pending-inputs.ts";
import { forwardChatWheelToTranscript } from "./chat-scroll-input.ts";
import { untimedMessage } from "./chat-thread-fixtures.test-support.ts";
import { createComposerQuestions } from "./components/chat-composer-questions.ts";
import { ChatComposer, resetChatComposerState } from "./components/chat-composer.tsx";
import { reduceChatSessionProjection } from "./history-merge.ts";
import { applySessionMessagePayload } from "./session-message-apply.ts";
import {
  applyChatCacheSnapshot,
  cacheChatSessionSnapshot,
  type ChatMessageCache,
  type ChatSessionSnapshot,
  readChatSessionSnapshot,
} from "./session-message-cache.ts";
import { createSnapshotRecord } from "./session-snapshot-record.ts";
import { agentEvent } from "./tool-stream.test-helpers.ts";
import { handleAgentEvent } from "./tool-stream.ts";

type HistoryPageOverrides = Partial<Omit<ChatHistoryResult, "messages">>;

function historyPage(seqs = [1, 2], extra: HistoryPageOverrides = {}) {
  return {
    messages: seqs.map((seq) => nativeHistoryMessage(seq)),
    ...pagination(),
    ...extra,
  };
}

function testPane(request = vi.fn()) {
  return createTestChatPane({ client: { request } as unknown as GatewayBrowserClient });
}

function historyPane(...pages: unknown[]) {
  const request = vi.fn();
  for (const page of pages.length ? pages : [historyPage()]) {
    request.mockResolvedValueOnce(page);
  }
  return { ...createNativeShowEarlierPane(request), request };
}

function expectOlderRequest(
  request: ReturnType<typeof vi.fn>,
  sessionKey: string,
  offset = 2,
  index = -1,
) {
  expect(request.mock.calls.at(index)).toEqual([
    "chat.history",
    {
      sessionKey,
      limit: 1000,
      maxBytes: 3 * 1024 * 1024,
      toolResultMaxChars: 2_000,
      cursor: `older-${offset}`,
    },
    { signal: expect.any(AbortSignal) },
  ]);
}

function pagination(totalMessages = 4, nextOffset?: number): ChatHistoryPagination {
  return nextOffset === undefined
    ? { hasMore: false, totalMessages }
    : { hasMore: true, nextOffset, olderCursor: `older-${nextOffset}`, totalMessages };
}

it("passes only a proven profile viewer identity to transcript rendering", () => {
  const { pane, context } = createRefreshChatPane();
  const user = { id: "collision", name: "Viewer", avatarUrl: "/api/users/collision/avatar" };
  context.gateway.snapshot.selfUser = user;
  pane.render();
  expect(pane.chatProps?.userId).toBeNull();
  context.gateway.snapshot.selfUser = { ...user, identity: { type: "profile", id: "collision" } };
  pane.render();
  expect(pane.chatProps).toMatchObject({ userId: "collision", userAvatar: user.avatarUrl });
});

it.each(["pending", "resolved"] as const)(
  "keeps a %s people query selectable when selected-session metadata hydrates",
  async (replyState) => {
    vi.useFakeTimers();
    const response = createDeferred<UsersMentionableResult>();
    const people: UsersMentionableResult = {
      users: [{ profileId: "profile-bob", displayName: "Bob", online: true }],
      truncated: false,
    };
    const request = vi.fn((_method: string, _params?: unknown) => response.promise);
    const client = createGatewayBrowserClientFixture({
      recoveryScopeReady: true,
      request: (method, params) =>
        method === "users.mentionable" ? request(method, params) : Promise.resolve({}),
    });
    const { pane, state, context } = createRefreshChatPane(client);
    pane.presentationId = `mention-hydration-${replyState}`;
    context.gateway.snapshot.selfUser = {
      id: "profile-alice",
      name: "Alice",
      identity: { type: "profile", id: "profile-alice" },
    };
    state.sessionKey = "agent:main:mention-hydration";
    state.chatRunId = "active-run";
    const send = vi.spyOn(state, "handleSendChat").mockResolvedValue(undefined);
    const container = createApplicationContextProvider(context);
    document.body.append(container);
    let view: ReturnType<typeof mountSolid> | undefined;
    try {
      view = mountSolid(
        () => {
          const current = createMemo(() => {
            pane.render();
            return pane.chatProps!;
          });
          const questions = createComposerQuestions(pane.presentationId, current);
          return createComponent(ChatComposer, merge(current, { questions }));
        },
        { container, wrapper: createSolidApplicationContextProvider(context).wrapper },
      );
      flush();
      const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
      for (const character of "@Bo") {
        const input = { bubbles: true, inputType: "insertText", data: character };
        textarea.dispatchEvent(new InputEvent("beforeinput", input));
        textarea.value += character;
        textarea.setSelectionRange(textarea.value.length, textarea.value.length);
        textarea.dispatchEvent(new InputEvent("input", input));
      }
      await vi.advanceTimersByTimeAsync(150);
      await waitForSolid(() =>
        expect(request).toHaveBeenCalledExactlyOnceWith("users.mentionable", {
          sessionKey: state.sessionKey,
          agentId: "main",
          query: "Bo",
        }),
      );
      const selectedName = () =>
        container.querySelector('[role="option"] .slash-menu-name')?.textContent;
      if (replyState === "resolved") {
        response.resolve(people);
        await waitForSolid(() => expect(selectedName()).toBe("Bob"));
      }

      state.sessionsResult = sessionsResult(
        [
          {
            key: state.sessionKey,
            kind: "direct",
            updatedAt: 1,
            sessionId: "hydrated-session",
            visibility: "shared",
            sharingRole: "owner",
          },
        ],
        1,
      );
      response.resolve(people);
      await waitForSolid(() => expect(selectedName()).toBe("Bob"));
      expect(container.querySelector("textarea")).toBe(textarea);
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter" }),
      );
      expect(state.chatMessage).toBe("@Bob ");
      expect(state.chatMentions).toEqual([{ profileId: "profile-bob", start: 0, end: 4 }]);
      expect(send).not.toHaveBeenCalled();
    } finally {
      view?.unmount();
      resetChatComposerState(pane.presentationId);
      container.remove();
      vi.useRealTimers();
    }
  },
);

it("keeps the accepted steer and live tail visible while pane refresh is pending", async () => {
  const history = createDeferred<ChatHistoryResult>();
  const request = vi.fn(() => history.promise);
  const client = { request } as unknown as GatewayBrowserClient;
  const { pane, state } = createRefreshChatPane(client);
  state.sessionKey = "agent:main:refresh";
  state.chatRunId = "run-refresh";
  const original = message("user", "Start.", {
    id: "original-refresh",
    idempotencyKey: "run-refresh:user",
    seq: 1,
  });
  const steer = message("user", "Steer.", {
    id: "steer-refresh",
    idempotencyKey: "steer-refresh:user",
    steerTargetRunId: "run-refresh",
    seq: 3,
  });
  state.chatMessages = [original];
  const delta = (text: string) =>
    handleChatGatewayEvent(state, {
      state: "delta",
      runId: "run-refresh",
      sessionKey: state.sessionKey,
      message: { role: "assistant", content: text },
    });
  delta("Saved.");
  applySessionMessagePayload(state, { message: steer }, true, {
    kind: "live",
    activeRunId: "run-refresh",
  });
  delta("Saved. Working.");
  handleAgentEvent(
    state,
    agentEvent(
      "run-refresh",
      1,
      "item",
      {
        itemId: "tool:build",
        toolCallId: "build",
        kind: "tool",
        name: "exec",
        title: "Build the workspace",
        phase: "start",
        status: "running",
      },
      state.sessionKey,
    ),
  );
  const liveExpected = ["Start.", "Steer.", "Saved. Working."];
  expect(renderedText(state)).toEqual(liveExpected);
  pane.render();
  const read = pane.chatProps!.onRefresh();

  try {
    expect(renderedText(state)).toEqual(liveExpected);
    expect([...state.toolStreamById.values()]).toMatchObject([
      {
        toolCallId: "build",
        activity: [{ status: "running" }],
      },
    ]);
  } finally {
    state.connected = false;
    history.resolve({ messages: [] });
    await read;
  }
});

it.each([
  "full",
  "evicted",
  "unanchored",
  "commentary",
  "retired",
  "same note",
  "prior user",
  "queued",
  "queued after input",
  "queued after input with evicted start",
  "split",
  "tool result",
])("shows each native progress note once across history pages (%s)", async (mode) => {
  const split = mode === "split";
  const commentary = mode === "commentary" || split;
  const repeated = mode === "same note";
  const retired = mode === "retired" || repeated;
  const runId = "active-read";
  const notes: [string, string, string] = [
    "Checking amber.",
    "Checking cobalt.",
    "Checking indigo.",
  ];
  if (repeated) {
    notes[1] = notes[0];
  }
  const imported = (id: string, content: unknown[]) => ({
    role: "assistant",
    provider: "claude-cli",
    content,
    __openclaw: {
      id,
      runId:
        mode.startsWith("queued") ||
        mode === "unanchored" ||
        mode === "prior user" ||
        mode === "tool result"
          ? undefined
          : runId,
      importedFrom: "claude-cli",
      cliSessionId: "colors",
      externalId: id,
    },
  });
  const rows: unknown[] = notes.flatMap((text, i) => [
    imported(`note-${i}`, [{ type: "text", text }]),
    imported(`call-${i}`, [{ type: "toolcall", id: `read-${i}`, name: "read" }]),
  ]);
  if (repeated) {
    rows.splice(2, 1);
  }
  if (mode === "prior user") {
    rows.unshift(message("user", "Check the colors.", { id: "prior" }));
  }
  if (split) {
    rows.splice(1, 0, imported("other", [{ type: "text", text: "Inspect the label." }]));
  }
  if (mode === "tool result") {
    rows.splice(2, 0, {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "read-0", content: "ok" }],
      __openclaw: { id: "result", runId, importedFrom: "claude-cli" },
    });
    rows.unshift(message("user", "Check the colors.", { id: "input", runId }));
  }
  if (mode.startsWith("queued")) {
    rows.splice(-2, 0, message("user", "Next request.", { id: "queued", runId: "next" }));
  }
  if (mode.startsWith("queued after input")) {
    rows.unshift(message("user", "Check the colors.", { id: "input", runId }));
    const queued = rows.splice(-3, 1);
    rows.splice(3, 0, ...queued);
  }
  const request = vi.fn();
  const { pane, state } = createNativeShowEarlierPane(request);
  state.chatMessages = [];
  const buffered = commentary || retired ? notes.slice(1) : notes;
  const events = notes.map((_, i) =>
    agentEvent(
      runId,
      i + 2,
      "tool",
      {
        phase: "start",
        name: "read",
        toolCallId: `read-${i}`,
        bufferEnd:
          commentary && !i
            ? undefined
            : notes.slice(retired || commentary ? 1 : 0, i + 1).join("\n\n").length,
      },
      state.sessionKey,
    ),
  );
  if (mode.includes("evicted") || retired) {
    events.shift();
  }
  if (commentary) {
    events.unshift({
      ...agentEvent(
        runId,
        1,
        "item",
        {
          kind: "preamble",
          itemId: "note",
          phase: "end",
          progressText: split ? notes[0] + "\n\nInspect the label." : notes[0],
        },
        state.sessionKey,
      ),
      ts: expectDefined(events[0], "first buffered tool event").ts - 1,
    });
  }
  request
    .mockResolvedValueOnce({
      messages: rows.slice(-2),
      ...pagination(rows.length, 2),
      sessionInfo: {
        key: state.sessionKey,
        status: "running",
        hasActiveRun: true,
        activeRunIds: [runId],
      },
      inFlightRun: {
        runId,
        text: [...buffered, notes[0]].join("\n\n"),
        events,
      },
    })
    .mockResolvedValueOnce({ messages: rows.slice(0, -2), ...pagination(rows.length) });
  await loadChatHistory(state);
  const visible = () => renderedText(state).filter(Boolean);
  expect.soft(visible().filter((text) => text === notes[2])).toHaveLength(1);
  await pane.loadOlderMessages(false);
  expect(state.chatMessages).toEqual(rows);
  const output = visible();
  if (repeated) {
    expect(output.filter((text) => text === notes[0])).toHaveLength(3);
  } else {
    const expected = [...notes, notes[0]];
    if (mode.startsWith("queued")) {
      expected.splice(mode.startsWith("queued after input") ? 1 : 2, 0, "Next request.");
    }
    if (split) {
      expected.splice(1, 0, "Inspect the label.");
    }
    expect(output.filter((text) => text !== "Check the colors.")).toEqual(expected);
  }
});

it("does not consume a second identical keyed note when prepending older history", async () => {
  const request = vi.fn();
  const { pane, state } = createNativeShowEarlierPane(request);
  state.chatMessages = [];
  const runId = "review";
  const text = "Checking the workspace.";
  const imported = (id: string, content: unknown[]) => ({
    role: "assistant",
    provider: "claude-cli",
    content,
    __openclaw: { id, runId, importedFrom: "claude-cli", externalId: id },
  });
  request
    .mockResolvedValueOnce({
      messages: [
        imported("intro", [{ type: "text", text }]),
        imported("call", [{ type: "toolcall", id: "read", name: "read" }]),
      ],
      ...pagination(3, 2),
      sessionInfo: {
        key: state.sessionKey,
        status: "running",
        hasActiveRun: true,
        activeRunIds: [runId],
      },
      inFlightRun: {
        runId,
        text: "",
        events: [
          ...["first", "second"].map((itemId, index) =>
            agentEvent(
              runId,
              index + 1,
              "item",
              { kind: "preamble", itemId, phase: "end", progressText: text },
              state.sessionKey,
            ),
          ),
          agentEvent(
            runId,
            3,
            "tool",
            { phase: "start", toolCallId: "read", name: "read" },
            state.sessionKey,
          ),
        ],
      },
    })
    .mockResolvedValueOnce({
      messages: [message("user", "Check the workspace.", { id: "input", runId })],
      ...pagination(3),
    });
  await loadChatHistory(state);
  const visible = () => renderedText(state).filter((value) => value === text);
  expect(visible()).toHaveLength(2);
  await pane.loadOlderMessages(false);
  expect(state.chatMessages).toHaveLength(3);
  expect(visible()).toHaveLength(2);
});

it.each(["two notes", "no further note"])(
  "keeps recorded tool boundaries across a queued prompt with %s",
  async (mode) => {
    const request = vi.fn();
    const { pane, state } = createNativeShowEarlierPane(request);
    state.chatMessages = [];
    const runId = "review";
    const notes = mode === "two notes" ? ["Checking.", "Reading."] : ["Checking."];
    const imported = (id: string, content: unknown[]) => ({
      role: "assistant",
      provider: "claude-cli",
      content,
      __openclaw: { id, importedFrom: "claude-cli", externalId: id },
    });
    const call = (id: string) => imported(id, [{ type: "toolcall", id, name: "read" }]);
    const start = (toolCallId: string, seq: number) =>
      agentEvent(
        runId,
        seq,
        "tool",
        { phase: "start", toolCallId, name: "read" },
        state.sessionKey,
      );
    const messages = [
      message("user", "Start.", { id: "request", runId }),
      ...notes.map((text, i) => imported(`note-${i}`, [{ type: "text", text }])),
      call("first"),
      message("user", "Next.", { id: "queued", runId: "next" }),
      call("last"),
    ];
    const events = [
      ...notes.map((progressText, i) =>
        agentEvent(
          runId,
          i + 1,
          "item",
          { kind: "preamble", itemId: `item-${i}`, phase: "end", progressText },
          state.sessionKey,
        ),
      ),
      start("first", 3),
      start("last", 4),
    ];
    request
      .mockResolvedValueOnce({
        messages: messages.slice(-1),
        ...pagination(messages.length, 1),
        sessionInfo: {
          key: state.sessionKey,
          status: "running",
          hasActiveRun: true,
          activeRunIds: [runId],
        },
        inFlightRun: { runId, text: "Done.", events },
      })
      .mockResolvedValueOnce({ messages: messages.slice(0, -1), ...pagination(messages.length) });
    await loadChatHistory(state);
    await pane.loadOlderMessages(false);
    expect(renderedText(state).filter(Boolean)).toEqual(["Start.", ...notes, "Next.", "Done."]);
  },
);

it("publishes older history with its own cursor after a sibling advances", async () => {
  const { pane, state } = historyPane(historyPage([1, 2], { sessionId: "session-id" }));
  state.chatMessagesBySession = new Map();
  const snapshot = {
    deltaCursor: "delta-cursor",
    messages: state.chatMessages,
    pagination: state.chatHistoryPagination,
    sessionId: "session-id",
  };
  applyChatCacheSnapshot(state, snapshot);
  const key = { sessionKey: state.sessionKey };
  cacheChatSessionSnapshot(state.chatMessagesBySession, state, key, {
    ...snapshot,
    deltaCursor: "sibling-cursor",
    messages: [...state.chatMessages, nativeHistoryMessage(5)],
  });
  await pane.loadOlderMessages();
  expect(readChatSessionSnapshot(state.chatMessagesBySession, state, key)).toMatchObject({
    ...snapshot,
    messages: state.chatMessages,
    pagination: state.chatHistoryPagination,
  });
});

it("preserves terminal ownership when custody retires during an older-page load", async () => {
  const older = createDeferred<ChatHistoryResult>();
  const { pane, state } = historyPane(older.promise);
  state.currentSessionId = "session-id";
  state.chatMessagesBySession = new Map();
  const tail = [...state.chatMessages];
  const runId = "older-page-delivery";
  reduceChatSessionProjection(state, {
    type: "sendPending",
    runId,
    message: untimedMessage("user", "Accepted input", { idempotencyKey: `${runId}:user` }),
  });
  const loading = pane.loadOlderMessages();
  handleChatGatewayEvent(state, {
    state: "final",
    runId,
    sessionKey: state.sessionKey,
    message: { role: "assistant", content: "Delivered reply" },
  });
  const terminal = state.chatMessages.at(-1);
  const receipt = { runId, state: "consumed" as const, consumedByEventId: "collected-turn" };
  applyChatPendingInputs(state, { items: [], total: 0 }, { receipts: [receipt] });
  const prefix = [nativeHistoryMessage(1), nativeHistoryMessage(2)];
  older.resolve(historyPage([1, 2], { sessionId: "session-id" }));
  await loading;
  expect(state.chatMessages).toEqual([...prefix, ...tail, terminal]);
  expect(
    readChatSessionSnapshot(state.chatMessagesBySession, state, { sessionKey: state.sessionKey })
      ?.messages,
  ).toEqual(state.chatMessages);
  reduceChatSessionProjection(state, { type: "snapshotLoaded", messages: [...prefix, ...tail] });
  expect(state.chatMessages).toEqual([...prefix, ...tail, terminal]);
});

it("reveals a final catalog page even when its cursor is exhausted", async () => {
  const request = vi.fn(async () => ({
    hostId: "gateway:local",
    threadId: "thread-1",
    items: [{ id: "u1", type: "userMessage", text: "oldest catalog message" }],
  }));
  const { pane, state } = testPane(request);
  const key = "catalog:claude:gateway%3Alocal:thread-1";
  Object.defineProperty(pane, "isConnected", { configurable: true, value: false });
  state.sessionKey = key;
  pane.sessionKey = key;
  pane.history.catalogCursor = "final-page";
  Object.defineProperty(pane, "isConnected", { configurable: true, value: true });
  appendChatThread(pane);
  vi.spyOn(pane, "updateComplete", "get").mockReturnValue(Promise.resolve(true));
  const scrollToOffset = vi.spyOn(pane.transcript, "scrollToOffset");

  await pane.loadOlderMessages();

  expect(request).toHaveBeenCalledWith(
    "sessions.catalog.read",
    expect.objectContaining({ cursor: "final-page" }),
    { signal: expect.any(AbortSignal) },
  );
  expect(pane.history.catalogMessages).toHaveLength(1);
  expect(pane.history.catalogCursor).toBeUndefined();
  expect(scrollToOffset).not.toHaveBeenCalled();
});

it("keeps a failed older load blocked across layout and retry-boundary scrolling", async () => {
  const { pane, thread, request, scrollToOffset } = historyPane(
    Promise.reject(new Error("history unavailable")),
  );
  pane.transcriptScrollTop = 500;
  const event = new Event("scroll");
  Object.defineProperty(event, "target", { value: thread });

  await pane.loadOlderMessages();
  pane.handleTranscriptScroll(event);
  expect(pane.historyAutoLoadBlocked).toBe(true);
  expect(request).toHaveBeenCalledOnce();

  thread.scrollTop = 500;
  pane.handleTranscriptScroll(event);
  scrollToOffset.mockImplementation((offset, onSettled) => {
    thread.scrollTop = offset;
    onSettled?.({ scrollTop: thread.scrollTop, anchorToEnd: false });
  });
  pane.revealHistoryRetry();
  pane.handleTranscriptScroll(event);
  expect(pane.historyAutoLoadBlocked).toBe(true);
  expect(request).toHaveBeenCalledOnce();
});

it.each(["strictly older", "joined", "empty", "overlapping"])(
  "prepends and exhausts a %s canonical read without a viewport jump",
  async (kind) => {
    const held = createDeferred<ChatHistoryResult>();
    const sparse = kind === "empty" || kind === "overlapping";
    const totalMessages = sparse ? 6 : 4;
    const { pane, state, request, scrollToOffset } = historyPane(
      held.promise,
      historyPage([1, 2], { totalMessages }),
    );
    const loading = [pane.loadOlderMessages()];
    if (kind === "joined") {
      loading.push(pane.loadOlderMessages());
    }
    held.resolve(
      sparse ? historyPage(kind === "empty" ? [] : [3], pagination(6, 4)) : historyPage(),
    );
    await Promise.all(loading);
    expect(state.chatMessages.map(nativeHistorySeq)).toEqual([1, 2, 3, 4]);
    expect(state.chatHistoryPagination).toEqual(pagination(totalMessages));
    expect(state.lastError).toBeNull();
    expect(pane.hasOlderMessages()).toBe(false);
    expect(scrollToOffset).not.toHaveBeenCalled();
    await pane.loadOlderMessages();
    expect(request).toHaveBeenCalledTimes(sparse ? 2 : 1);
    expectOlderRequest(request, state.sessionKey, 2, 0);
  },
);

it.each(["boundary", "empty", "overlap"])(
  "continues pagination while recent history is pending (%s)",
  async (kind) => {
    const first = createDeferred<ChatHistoryResult>();
    const refresh = createDeferred<ChatHistoryResult>();
    const { pane, state, request } = historyPane(
      first.promise,
      refresh.promise,
      historyPage([1, 2], { sessionId: "current", totalMessages: 6 }),
    );
    const edge = { ...nativeHistoryMessage(3), __openclaw: { id: "edge", seq: 3 } };
    state.currentSessionId = "current";
    state.chatMessages = [edge, nativeHistoryMessage(4)];
    state.chatHistoryPagination =
      kind === "boundary"
        ? { hasMore: true, needsBoundary: true, totalMessages: 6 }
        : pagination(6, 2);
    const older = pane.loadOlderMessages();
    const tail = loadChatHistory(state, { deferBranches: true });
    pane.evaluateHistoryEdge();
    first.resolve({
      sessionId: "current",
      messages: kind === "empty" ? [] : [edge],
      ...pagination(6, 4),
    });
    await older;
    expect(state.chatLoading).toBe(true);
    const loaded = state.chatMessages.map(nativeHistorySeq);
    refresh.resolve({
      sessionId: "current",
      messages: [edge, nativeHistoryMessage(4), nativeHistoryMessage(5)],
      ...pagination(7, 3),
    });
    await tail;
    expect(loaded).toEqual([1, 2, 3, 4]);
    expect(state.chatMessages.map(nativeHistorySeq)).toEqual([1, 2, 3, 4, 5]);
    expect(pane.history.olderError).toBeNull();
    expect(request).toHaveBeenCalledTimes(3);
    expectOlderRequest(request, state.sessionKey, 4);
  },
);

it.each(["older", "tail"])(
  "keeps the requested page when the %s read finishes first",
  async (first) => {
    const held = createDeferred<ChatHistoryResult>();
    const refresh = createDeferred<unknown>();
    const { pane, state, request } = historyPane(held.promise, refresh.promise);
    applyChatCacheSnapshot(state, {
      sessionId: "current",
      messages: state.chatMessages,
      pagination: state.chatHistoryPagination,
      deltaCursor: "recent",
    });
    const older = pane.loadOlderMessages();
    const tail = loadChatHistory(state, { deferBranches: true });
    pane.evaluateHistoryEdge();
    const finishOlder = () => held.resolve(historyPage([1, 2], { sessionId: "current" }));
    const finishTail = () =>
      refresh.resolve({
        kind: "delta",
        deltaCursor: "latest",
        messages: [{ message: nativeHistoryMessage(5), messageId: "m5", messageSeq: 5 }],
        sessionInfo: { key: state.sessionKey, kind: "direct", sessionId: "current" },
      });
    if (first === "tail") {
      finishTail();
      await tail;
      finishOlder();
    } else {
      finishOlder();
      await older;
      finishTail();
    }
    await Promise.all([older, tail]);
    expect(pane.history.olderError).toBeNull();
    expect(state.chatMessages.map(nativeHistorySeq)).toEqual([1, 2, 3, 4, 5]);
    expect(request).toHaveBeenCalledTimes(2);
  },
);

it("discards an older page after resetting the same conversation", async () => {
  const held = createDeferred<ChatHistoryResult>();
  const { pane, state } = historyPane(held.promise);
  const loading = pane.loadOlderMessages();
  resetChatHistoryProjection(state);
  held.resolve(historyPage());
  await loading;
  expect(state.chatMessages).toEqual([]);
  expect(pane.hasOlderMessages()).toBe(false);
});

it.each([false, true])("keeps the pending page across a full refresh (more=%s)", async (more) => {
  const held = createDeferred<ChatHistoryResult>();
  const { pane, state, request } = historyPane(
    held.promise,
    historyPage([3, 4, 5], { sessionId: "current", ...pagination(5, 3) }),
  );
  state.currentSessionId = "current";
  const older = pane.loadOlderMessages();
  const tail = loadChatHistory(state, { deferBranches: true });
  pane.evaluateHistoryEdge();
  await tail;
  expect(state.chatHistoryPagination).toMatchObject({ olderCursor: "older-2", totalMessages: 5 });
  held.resolve(
    historyPage(more ? [2] : [1, 2], {
      sessionId: "current",
      ...pagination(4, more ? 3 : undefined),
    }),
  );
  await older;
  expect(pane.history.olderError).toBeNull();
  expect(state.chatMessages.map(nativeHistorySeq)).toEqual(more ? [2, 3, 4, 5] : [1, 2, 3, 4, 5]);
  expect(state.chatHistoryPagination).toEqual(
    more ? { ...pagination(5, 4), olderCursor: "older-3" } : pagination(5),
  );
  expect(request).toHaveBeenCalledTimes(more ? 3 : 2);
});

it.each([false, true])(
  "releases a pending page as soon as the window changes (reset=%s)",
  async (reset) => {
    const held = createDeferred<ChatHistoryResult>();
    const total = reset ? 8 : 2_000;
    const { pane, state, request } = historyPane(
      held.promise,
      historyPage([7, 8], { sessionId: "current", ...pagination(total, 2), windowReset: reset }),
      historyPage([5, 6], { sessionId: "current", totalMessages: total }),
    );
    state.currentSessionId = "current";
    const older = pane.loadOlderMessages();
    const signal = request.mock.calls[0]?.[2].signal;
    await loadChatHistory(state, { deferBranches: true });
    pane.evaluateHistoryEdge();
    expect(signal.aborted).toBe(true);
    expect(pane.history.loadingOlder).toBe(false);
    await pane.loadOlderMessages();
    held.resolve(historyPage([1, 2], { sessionId: "current" }));
    await older;
    expect(state.chatMessages.map(nativeHistorySeq)).toEqual([5, 6, 7, 8]);
    expect(pane.history.olderError).toBeNull();
  },
);

it.each(["resolved", "rejected"])(
  "does not apply a %s older read to a replacement session",
  async (outcome) => {
    const older = createDeferred<ChatHistoryResult>();
    const { pane, state, scrollToOffset } = historyPane(older.promise);
    const loading = pane.loadOlderMessages();
    state.sessionKey = "agent:main:replacement";
    state.chatMessages = [];
    if (outcome === "resolved") {
      older.resolve(historyPage([1], { totalMessages: 1 }));
    } else {
      older.reject(new Error("Obsolete history read failed"));
    }
    await loading;
    expect(state.chatMessages).toEqual([]);
    expect(pane.history.olderError).toBeNull();
    expect(scrollToOffset).not.toHaveBeenCalled();
  },
);

it("fills a visible history tail once the viewport can fit it", async () => {
  const { pane, state, request } = historyPane();
  const thread = document.createElement("div");
  thread.className = "chat-thread";
  Object.defineProperty(thread, "scrollHeight", { value: 400 });
  let clientHeight = 0;
  Object.defineProperty(thread, "clientHeight", { get: () => clientHeight });
  pane.append(thread);
  vi.spyOn(pane.transcript, "scrollElement", "get").mockReturnValue(thread);
  pane.evaluateHistoryEdge();
  expect(request).not.toHaveBeenCalled();
  clientHeight = 200;
  pane.evaluateHistoryEdge();
  clientHeight = 600;
  pane.evaluateHistoryEdge();
  pane.evaluateHistoryEdge();
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(state.chatMessages.map(nativeHistorySeq)).toEqual([1, 2, 3, 4]));
});

function scrollTo(pane: { handleTranscriptScroll: (event: Event) => void }, thread: HTMLElement) {
  return (top: number) => {
    thread.scrollTop = top;
    const event = new Event("scroll");
    Object.defineProperty(event, "target", { value: thread });
    pane.handleTranscriptScroll(event);
  };
}

it("loads earlier messages with Shift+Space when already at the top", async () => {
  const { pane, state } = historyPane();
  pane.handleTranscriptHistoryIntent(new KeyboardEvent("keydown", { key: " ", shiftKey: true }));
  await vi.waitFor(() => expect(state.chatMessages.map(nativeHistorySeq)).toEqual([1, 2, 3, 4]));
});

it("loads another short page only after the reader continues upward", () => {
  const { pane, state } = historyPane();
  state.handleChatScroll = vi.fn();
  const thread = appendChatThread(pane, { scrollHeight: 900, clientHeight: 600, scrollTop: 300 });
  const load = vi.spyOn(pane, "loadOlderMessages").mockResolvedValue(true);
  const scroll = scrollTo(pane, thread);
  pane.transcriptScrollTop = 300;
  scroll(200);
  expect(load).toHaveBeenCalledExactlyOnceWith(true);
  const maintenance = vi.spyOn(pane.transcript, "isMaintenanceScroll", "get");
  maintenance.mockReturnValue(true);
  for (const top of [260, 180, 220]) {
    scroll(top);
  }
  maintenance.mockReturnValue(false);
  scroll(220);
  pane.evaluateHistoryEdge();
  expect(load).toHaveBeenCalledOnce();
  vi.spyOn(pane.transcript, "continuesReading", "get").mockReturnValue(true);
  const wheel = () => pane.handleTranscriptHistoryIntent(new WheelEvent("wheel", { deltaY: -40 }));
  wheel();
  expect(load).toHaveBeenCalledOnce();
  thread.scrollTop = 180;
  wheel();
  scroll(180);
  expect(load).toHaveBeenCalledTimes(2);
});

it("keeps the short-viewport fill one-shot", () => {
  const { pane } = historyPane();
  appendChatThread(pane, { scrollHeight: 400, clientHeight: 600 });
  const load = vi.spyOn(pane, "loadOlderMessages").mockResolvedValue(true);
  for (let commit = 0; commit < 4; commit += 1) {
    pane.evaluateHistoryEdge();
  }
  expect(load).toHaveBeenCalledExactlyOnceWith(false);
});

it.each(["initial placement", "programmatic reveal"])(
  "does not arm history from an upward offset during %s",
  (placement) => {
    const { pane } = createTestChatPane({ client: createGatewayBrowserClientFixture() });
    vi.spyOn(pane.transcript, "isPositionSettled", "get").mockReturnValue(
      placement !== "initial placement",
    );
    vi.spyOn(pane.transcript, "isProgrammaticScroll", "get").mockReturnValue(
      placement === "programmatic reveal",
    );
    const thread = appendChatThread(pane, { scrollTop: 80 });
    pane.transcriptScrollTop = 100;
    const event = new Event("scroll");
    Object.defineProperty(event, "target", { value: thread });
    pane.handleTranscriptScroll(event);
    expect(pane.historyReaderIntent).toBe(false);
  },
);

it.each([
  { readerInput: false, previous: null },
  { readerInput: true, previous: null },
  { readerInput: false, previous: 0 },
  { readerInput: true, previous: 0 },
])(
  "loads an unobserved first jump only after reader input ($readerInput, $previous)",
  async ({ readerInput, previous }) => {
    const { pane, state, request } = historyPane();
    state.handleChatScroll = vi.fn();
    const thread = appendChatThread(pane, {
      scrollHeight: 6000,
      clientHeight: 500,
      scrollTop: 5500,
    });
    if (previous === 0) {
      thread.scrollTop = 0;
      const initial = new Event("scroll");
      Object.defineProperty(initial, "target", { value: thread });
      pane.handleTranscriptScroll(initial);
      thread.scrollTop = 5500;
    }
    if (readerInput) {
      pane.handleTranscriptHistoryIntent(new KeyboardEvent("keydown", { key: "Home" }));
    }
    expect(request).toHaveBeenCalledTimes(Number(readerInput));
    expect(state.chatMessages.map(nativeHistorySeq)).toEqual([3, 4]);
    thread.scrollTop = 0;
    const event = new Event("scroll");
    Object.defineProperty(event, "target", { value: thread });
    pane.handleTranscriptScroll(event);
    await vi.waitFor(() =>
      expect(state.chatMessages.map(nativeHistorySeq)).toEqual(readerInput ? [1, 2, 3, 4] : [3, 4]),
    );
    expect(request).toHaveBeenCalledTimes(Number(readerInput));
  },
);

it("keeps offset-only scrolling on the normal history edge", async () => {
  const { pane, state, request } = historyPane();
  state.handleChatScroll = vi.fn();
  const thread = appendChatThread(pane, { scrollHeight: 4_000, clientHeight: 600 });
  const scroll = scrollTo(pane, thread);
  pane.transcriptScrollTop = 1_400;
  scroll(1_300);
  expect(request).not.toHaveBeenCalled();
  scroll(1_200);
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
  expectOlderRequest(request, state.sessionKey);
});

it.each([true, false])(
  "shares the first upward read at the edge (already resolved: %s)",
  async (ready) => {
    const older = createDeferred<ChatHistoryResult>();
    const { pane, state, request, thread } = historyPane(older.promise);
    state.handleChatScroll = vi.fn();
    const scroll = scrollTo(pane, thread);
    thread.scrollTop = 1_400;
    const wheel = () =>
      pane.handleTranscriptHistoryIntent(new WheelEvent("wheel", { deltaY: -0.75 }));
    wheel();
    scroll(1_400);
    expectOlderRequest(request, state.sessionKey);
    if (ready) {
      older.resolve(historyPage());
      await pane.stagedOlder.load;
    }
    wheel();
    expect(state.chatMessages.map(nativeHistorySeq)).toEqual([3, 4]);
    expect(pane.history.loadingOlder).toBe(false);
    scroll(1_200);
    if (!ready) {
      older.resolve(historyPage());
    }
    await vi.waitFor(() => expect(state.chatMessages.map(nativeHistorySeq)).toEqual([1, 2, 3, 4]));
    expect(request).toHaveBeenCalledOnce();
  },
);

it("does not insert on reversal and discards a pending read when the history is replaced", async () => {
  const older = createDeferred<ChatHistoryResult>();
  const { pane, state, request, thread } = historyPane(older.promise, historyPage());
  state.handleChatScroll = vi.fn();
  thread.scrollTop = 1_300;
  pane.handleTranscriptHistoryIntent(new KeyboardEvent("keydown", { key: "PageUp" }));
  expectOlderRequest(request, state.sessionKey);
  scrollTo(pane, thread)(1_400);
  expect(pane.historyReaderIntent).toBe(false);
  const pending = pane.stagedOlder.load;
  resetChatHistoryProjection(state);
  state.chatMessages = [nativeHistoryMessage(3), nativeHistoryMessage(4)];
  state.chatHistoryPagination = pagination(4, 2);
  older.resolve(historyPage([0]));
  await pending;
  expect(state.chatMessages.map(nativeHistorySeq)).toEqual([3, 4]);
  await pane.loadOlderMessages();
  expect(request).toHaveBeenCalledTimes(2);
  expect(state.chatMessages.map(nativeHistorySeq)).toEqual([1, 2, 3, 4]);
});

it("pages at the top with a retained highlight after the pointer is released", async () => {
  const { pane, state, thread, request } = historyPane();
  thread.scrollTop = 0;
  const selection = document.getSelection()!;
  document.body.append(thread);
  try {
    thread.textContent = "Selected text";
    selection.selectAllChildren(thread);
    pane.handleTranscriptHistoryIntent(new WheelEvent("wheel", { deltaY: -230 }));
    await vi.waitFor(() => expect(state.chatMessages.map(nativeHistorySeq)).toEqual([1, 2, 3, 4]));
    expect(request).toHaveBeenCalledOnce();
  } finally {
    selection.removeAllRanges();
    thread.remove();
  }
});

it("stops failed preparation at this cursor but still reads at the edge", async () => {
  const { pane, state, thread, request } = historyPane();
  request
    .mockReset()
    .mockRejectedValueOnce(new Error("Permission denied"))
    .mockResolvedValueOnce(historyPage());
  const wheel = () => pane.handleTranscriptHistoryIntent(new WheelEvent("wheel", { deltaY: -230 }));
  thread.scrollTop = 1600;
  wheel();
  await pane.stagedOlder.load;
  wheel();
  await pane.stagedOlder.load;
  expect(request).toHaveBeenCalledOnce();
  expect(pane.history.olderError).toBeNull();
  thread.scrollTop = 0;
  wheel();
  await vi.waitFor(() => expect(state.chatMessages.map(nativeHistorySeq)).toEqual([1, 2, 3, 4]));
  expect(request).toHaveBeenCalledTimes(2);
});

it("does not prepare history while selecting text or while the pane is hidden", () => {
  const { pane, thread, request } = historyPane();
  thread.scrollTop = 1_300;
  pane.handleTranscriptHistoryIntent(
    new KeyboardEvent("keydown", { key: "ArrowUp", shiftKey: true }),
  );
  const wheel = new WheelEvent("wheel", { deltaY: -230 });
  const selection = document.getSelection()!;
  document.body.append(thread);
  try {
    thread.textContent = "Selected text";
    selection.selectAllChildren(thread);
    const drag = { deltaY: -230, buttons: 1, cancelable: true };
    pane.handleTranscriptHistoryIntent(new WheelEvent("wheel", drag));
    const scrollBy = vi.fn();
    thread.scrollBy = scrollBy;
    thread.addEventListener("wheel", (event) => pane.handleTranscriptHistoryIntent(event));
    forwardChatWheelToTranscript(new WheelEvent("wheel", drag), thread);
    expect(scrollBy).toHaveBeenCalledOnce();
    selection.removeAllRanges();
    pane.visuallyPresented = false;
    pane.handleTranscriptHistoryIntent(wheel);
    expect(request).not.toHaveBeenCalled();
  } finally {
    selection.removeAllRanges();
    thread.remove();
  }
});

it("loads when a layout correction, not the reader, lands a Home press at the edge", async () => {
  const { pane, state, request } = historyPane();
  state.handleChatScroll = vi.fn();
  const thread = appendChatThread(pane, {
    scrollHeight: 12_000,
    clientHeight: 600,
    scrollTop: 11_000,
  });
  const scroll = scrollTo(pane, thread);
  pane.handleTranscriptHistoryIntent(new KeyboardEvent("keydown", { key: "Home" }));
  scroll(1_250);
  expect(request).toHaveBeenCalledOnce();
  expect(state.chatMessages.map(nativeHistorySeq)).toEqual([3, 4]);
  vi.spyOn(pane.transcript, "isMaintenanceScroll", "get").mockReturnValue(true);
  scroll(0);
  await vi.waitFor(() => expect(state.chatMessages.map(nativeHistorySeq)).toEqual([1, 2, 3, 4]));
  expect(request).toHaveBeenCalledOnce();
});

it("reuses a staged page after an incremental refresh", async () => {
  const request = stagedPagesRequest({
    4: () => historyPage([1, 2, 3, 4], { totalMessages: 8, sessionId: "current" }),
  });
  const { pane, state } = createStagedPrefetchPane(request);
  applyChatCacheSnapshot(state, {
    sessionId: "current",
    messages: state.chatMessages,
    pagination: state.chatHistoryPagination,
    deltaCursor: "recent",
  });
  request.mockResolvedValueOnce(historyPage([5, 6], { sessionId: "current", ...pagination(8, 4) }));
  await pane.loadOlderMessages();
  await vi.waitFor(() => expect(pane.stagedOlder.page).not.toBeNull());
  request.mockResolvedValueOnce({
    kind: "delta",
    deltaCursor: "latest",
    messages: [],
    sessionInfo: { key: state.sessionKey, kind: "direct", sessionId: "current" },
  });
  const tail = loadChatHistory(state, { deferBranches: true });
  pane.evaluateHistoryEdge();
  await tail;
  const applying = pane.loadOlderMessages();
  expect(pane.history.loadingOlder).toBe(false);
  await applying;
  expect(state.chatMessages.map(nativeHistorySeq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  expect(request).toHaveBeenCalledTimes(3);
});

it.each([false, true])(
  "joins a prefetch only in its original window (replaced=%s)",
  async (refresh) => {
    const held = createDeferred<unknown>();
    const pages = stagedPagesRequest({
      4: () => held.promise,
      5: () => historyPage([1, 2], { totalMessages: 9, sessionId: "current" }),
    });
    const request = vi.fn((method, params: { cursor?: string }) =>
      params.cursor === undefined
        ? Promise.resolve(historyPage([7, 8, 9], { sessionId: "current", ...pagination(9, 5) }))
        : pages(method, params),
    );
    const { pane, state } = createStagedPrefetchPane(request);
    await pane.loadOlderMessages();
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    const joined = pane.loadOlderMessages();
    expect(pane.history.loadingOlder).toBe(true);
    if (refresh) {
      await loadChatHistory(state);
      await expect(pane.loadOlderMessages()).resolves.toBe(true);
    }
    held.resolve(historyPage([3, 4], { totalMessages: 8 }));
    await expect(joined).resolves.toBe(!refresh);
    expect(request.mock.calls.filter(([, params]) => params.cursor === "older-4")).toHaveLength(1);
    expect(state.chatMessages.map(nativeHistorySeq)).toEqual(
      refresh ? [1, 2, 7, 8, 9] : [3, 4, 5, 6, 7, 8],
    );
    if (refresh) {
      expectOlderRequest(request, state.sessionKey, 5);
    }
  },
);

it.each([
  { change: "cursor moves", offset: 5, total: 9, seqs: [31, 32], reset: false },
  { change: "same-cursor projection resets", offset: 4, total: 8, seqs: [41, 42], reset: true },
])("discards a staged page when the $change", async (row) => {
  let reads = 0;
  const replacement = row.seqs.map((seq) =>
    nativeHistoryMessage(seq, seq === 41 ? "post-rewind branch" : undefined),
  );
  const request = stagedPagesRequest({
    [row.offset]: () => ({
      ...historyPage([], { totalMessages: row.total }),
      messages:
        ++reads === 1 && row.reset
          ? [nativeHistoryMessage(3, "pre-rewind branch"), nativeHistoryMessage(4)]
          : replacement,
    }),
  });
  const { pane, state } = createStagedPrefetchPane(request);
  await pane.loadOlderMessages();
  await vi.waitFor(() => expect(pane.stagedOlder.page).not.toBeNull());
  if (row.reset) {
    resetChatHistoryProjection(state);
  }
  state.chatHistoryPagination = pagination(row.total, row.offset);
  await expect(pane.loadOlderMessages()).resolves.toBe(true);
  expectOlderRequest(request, state.sessionKey, row.offset);
  expect(reads).toBe(row.reset ? 2 : 1);
  const expectedTail = row.reset ? [] : historyPage([5, 6, 7, 8]).messages;
  expect(state.chatMessages).toEqual([...replacement, ...expectedTail]);
});

it("keeps prefetch failures silent and retries reactively", async () => {
  const nextPage = vi
    .fn()
    .mockRejectedValueOnce(new Error("prefetch boom"))
    .mockReturnValue(historyPage([3, 4], { totalMessages: 8 }));
  const request = stagedPagesRequest({ 4: nextPage });
  const { pane, state } = createStagedPrefetchPane(request);

  await pane.loadOlderMessages();
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
  await vi.waitFor(() => expect(pane.stagedOlder.load).toBeNull());

  expect(state.lastError).toBeNull();
  await expect(pane.loadOlderMessages()).resolves.toBe(true);
  expect(nextPage).toHaveBeenCalledTimes(2);
  expect(state.chatMessages.map(nativeHistorySeq)).toEqual([3, 4, 5, 6, 7, 8]);
});

it("withdraws reader intent on a viewport reset", () => {
  const { pane, state, request } = historyPane();
  const thread = appendChatThread(pane, { scrollHeight: 4_000, clientHeight: 600 });
  thread.scrollTop = 2_000;
  pane.handleTranscriptHistoryIntent(new KeyboardEvent("keydown", { key: "Home" }));
  expect(pane.historyReaderIntent).toBe(true);
  expect(request).toHaveBeenCalledOnce();
  pane.resetOlderMessagesViewport();
  thread.scrollTop = 0;
  pane.evaluateHistoryEdge();
  expect(request).toHaveBeenCalledOnce();
  expect(state.chatMessages.map(nativeHistorySeq)).toEqual([3, 4]);
});

it("deduplicates projected catalog transcript records by catalog message id", () => {
  const { pane } = testPane();
  const [current, overlapping] = ["newer projection", "older projection"].map((text) =>
    pane.catalogItemMessage({ id: "catalog-item-1", type: "userMessage", text }),
  );
  if (!current || !overlapping) {
    throw new Error("expected catalog transcript projections");
  }
  pane.history.catalogMessages = [current];

  expect(pane.prependUniqueCatalogMessages([overlapping])).toEqual([current]);
});

it("updates cached source groups during authoritative hydration without losing live rows", async () => {
  const cached = nativeHistoryMessage(3);
  const changed = {
    ...cached,
    __openclaw: {
      ...cached["__openclaw"],
      senderProfileAvatarUrl: "/api/users/synthetic/avatar?v=2",
    },
  };
  const sibling = {
    ...changed,
    content: [{ type: "text", text: "Second projection from the same source" }],
  };
  const unchanged = nativeHistoryMessage(4);
  const live = nativeHistoryMessage(5);
  const { state, request } = historyPane({
    ...historyPage(undefined, { sessionId: "session-current" }),
    messages: [nativeHistoryMessage(2), changed, sibling, { ...unchanged }],
  });
  state.currentSessionId = "session-current";
  state.chatMessages = [cached, unchanged];
  reduceChatSessionProjection(state, { type: "messagePersisted", message: live });
  state.chatHistoryPagination = { hasMore: true, needsBoundary: true, totalMessages: 4 };

  await loadChatHistory(state);

  expect(state.chatMessages).toEqual([nativeHistoryMessage(2), changed, sibling, unchanged, live]);
  expect(state.chatMessages[3]).toBe(unchanged);
  expect(state.chatMessages[4]).toBe(live);
  expect(request).toHaveBeenCalledOnce();
  expect(request.mock.calls[0]?.[1]).not.toHaveProperty("cursor");
  expect(request.mock.calls[0]?.[1]).not.toHaveProperty("offset");
});

it.each([false, true])(
  "reopens a cached boundary without replacing held rows (roleless=%s)",
  async (roleless) => {
    const held = [2, 3, 4, 5].map((seq) =>
      Object.assign(
        nativeHistoryMessage(seq),
        { __openclaw: { id: `source-${seq}`, seq } },
        roleless && seq === 2 ? { role: undefined, type: "compaction" } : {},
      ),
    );
    const { pane, state, request } = historyPane(
      { messages: [held[0]], olderCursor: "before-two", sessionId: "current" },
      { messages: [nativeHistoryMessage(1)], sessionId: "current" },
    );
    state.currentSessionId = "current";
    state.chatMessages = [{ role: "toolResult", content: "Synthetic activity" }, ...held];
    state.chatHistoryPagination = { hasMore: true, needsBoundary: true, totalMessages: 5 };

    await pane.loadOlderMessages();

    expect(state.chatMessages.map(nativeHistorySeq)).toEqual([1, undefined, 2, 3, 4, 5]);
    expect(state.chatMessages.slice(2)).toEqual(held);
    expect(state.chatHistoryPagination).toEqual(pagination(5));
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[0]?.[1]).toMatchObject({ messageId: "source-2", limit: 1 });
    expect(request.mock.calls[1]?.[1]).toMatchObject({ cursor: "before-two" });
  },
);

it("anchors the first scroll up at the oldest displayed row after a refill", async () => {
  const row = (seq: number) =>
    message("assistant", `row ${seq}`, {
      id: `row-${seq}`,
      seq,
      transcriptPosition: { source: "transcript", rawSeq: seq },
    });
  const rows = (first: number, last: number) =>
    Array.from({ length: last - first + 1 }, (_, index) => row(first + index));
  const late = message("assistant", "late import", {
    id: "late-import",
    seq: 1000,
    importedFrom: "claude-cli",
    cliSessionId: "cli-session",
    externalId: "late-import",
  });
  const sessionInfo = {
    key: "main",
    kind: "direct" as const,
    updatedAt: 1,
    sessionId: "current",
    activeLeafEntryId: "leaf-new",
  };
  const idOf = (entry: unknown) =>
    (entry as { __openclaw?: { id?: string } })["__openclaw"]?.id ?? null;
  const { pane, state, request } = historyPane();
  request.mockReset();
  request.mockImplementation(async (_method: string, params: Record<string, unknown>) => {
    if (params.messageId === "row-85") {
      return {
        messages: [row(85)],
        hasMore: true,
        olderCursor: "older:anchor",
        totalMessages: 209,
        sessionId: "current",
      };
    }
    if (params.cursor === "older:tail") {
      return {
        messages: [late, ...rows(85, 128)],
        hasMore: true,
        olderCursor: "older:gap",
        totalMessages: 209,
        sessionInfo,
      };
    }
    if (params.cursor === "older:anchor") {
      return {
        messages: [...rows(81, 84), late],
        hasMore: true,
        olderCursor: "older:more",
        totalMessages: 209,
        sessionId: "current",
      };
    }
    return {
      messages: rows(129, 208),
      hasMore: true,
      olderCursor: "older:tail",
      nextOffset: 80,
      totalMessages: 209,
      sessionInfo,
    };
  });
  state.currentSessionId = "current";
  state.chatDisplayedLeafEntryId = "leaf-held";
  state.chatMessages = rows(85, 108);
  state.chatHistoryPagination = {
    hasMore: true,
    olderCursor: "older:held",
    totalMessages: 108,
  };

  request.mockResolvedValueOnce({ messages: [], windowReset: true });
  await pane.loadOlderMessages();

  expect(request.mock.calls[2]?.[1]).toMatchObject({ cursor: "older:tail", limit: 45 });
  expect(state.chatHistoryPagination).toEqual({
    hasMore: true,
    needsBoundary: true,
    nextOffset: 124,
    totalMessages: 209,
  });
  expect(state.chatMessages.map(idOf)).toEqual(
    Array.from({ length: 124 }, (_, index) => `row-${85 + index}`),
  );

  await pane.loadOlderMessages();

  expect(request.mock.calls[3]?.[1]).toMatchObject({
    messageId: "row-85",
    limit: 1,
    sessionId: "current",
  });
  expect(request.mock.calls[3]?.[1]).not.toHaveProperty("cursor");
  expect(request.mock.calls[4]?.[1]).toMatchObject({ cursor: "older:anchor" });
  expect(request.mock.calls.some(([, params]) => params?.cursor === "older:gap")).toBe(false);
  expect(state.chatMessages.map(idOf)).toEqual([
    ...Array.from({ length: 4 }, (_, index) => `row-${81 + index}`),
    "late-import",
    ...Array.from({ length: 124 }, (_, index) => `row-${85 + index}`),
  ]);
  expect(state.chatHistoryPagination).toEqual({
    hasMore: true,
    olderCursor: "older:more",
    totalMessages: 209,
  });
});

it.each(["disk", "memory"] as const)(
  "recovers every source row after reopening a %s-trimmed display projection",
  async (tier) => {
    const text = tier === "memory" ? "x".repeat(160 * 1024) : "message";
    const physical = Array.from({ length: 82 }, (_, index) => {
      const seq = index + 1;
      return {
        ...nativeHistoryMessage(seq, text),
        __openclaw: {
          id: `source-${seq}`,
          seq,
          transcriptPosition: {
            source: "history",
            rawSeq: seq,
            ...(seq === 8 ? { activity: { afterRawSeq: 1, scopeId: "tool", startOrder: 0 } } : {}),
          },
        },
      };
    });
    const snapshot = {
      messages: composeTranscriptDisplay(physical),
      sessionId: "current",
      deltaCursor: "persisted",
      pagination: pagination(physical.length),
    };
    expect(nativeHistorySeq(snapshot.messages[1])).toBe(8);
    const request = vi.fn(
      async (_method: string, params: { messageId?: string; cursor?: string }) => {
        if (params.messageId) {
          const index = physical.findIndex((row) => row["__openclaw"].id === params.messageId);
          expect(index).toBeGreaterThan(0);
          return { messages: [physical[index]], olderCursor: String(index), sessionId: "current" };
        }
        return { messages: physical.slice(0, Number(params.cursor)), sessionId: "current" };
      },
    );
    const { pane, state } = createNativeShowEarlierPane(request);
    const target = { sessionKey: state.sessionKey };
    let restored: ChatSessionSnapshot | null | undefined;
    if (tier === "disk") {
      restored = (await createSnapshotRecord(target.sessionKey, { savedAt: 1, snapshot }))?.record
        .snapshot;
    } else {
      const cache: ChatMessageCache = new Map();
      cacheChatSessionSnapshot(cache, state, target, snapshot);
      restored = readChatSessionSnapshot(cache, state, target);
    }
    expect(restored?.pagination).toMatchObject({ hasMore: true, needsBoundary: true });
    expect(restored?.deltaCursor).toBe("persisted");
    applyChatCacheSnapshot(state, restored!);

    await pane.loadOlderMessages();

    expect(state.chatHistoryPagination.hasMore).toBe(false);
    expect(state.chatMessages).toHaveLength(physical.length);
    expect(new Set(state.chatMessages.map(nativeHistorySeq))).toEqual(
      new Set(physical.map(nativeHistorySeq)),
    );
  },
);

it("keeps a cursor reset across failed hydration until authoritative retry commits", async () => {
  const { pane, state, request } = historyPane();
  request.mockReset();
  request.mockResolvedValueOnce({ messages: [], windowReset: true });
  request.mockRejectedValueOnce(new Error("gateway unavailable"));
  request.mockResolvedValueOnce(historyPage([3, 4], { sessionId: "current" }));
  state.currentSessionId = "current";
  state.chatMessages = [1, 2, 3, 4].map((seq) => nativeHistoryMessage(seq));
  state.chatHistoryPagination = pagination(4, 2);

  await pane.loadOlderMessages();
  expect(state.chatMessages.map(nativeHistorySeq)).toEqual([1, 2, 3, 4]);
  expect(pane.historyAutoLoadBlocked).toBe(true);
  expect(pane.history.olderError?.message).toBe("Loading earlier messages was interrupted.");
  await loadChatHistory(state);

  expect(state.chatMessages.map(nativeHistorySeq)).toEqual([3, 4]);
  expect(request).toHaveBeenCalledTimes(3);
  expect(request.mock.calls[1]?.[1]).not.toHaveProperty("cursor");
  expect(request.mock.calls[2]?.[1]).not.toHaveProperty("cursor");
  expect(request.mock.calls.slice(1).map(([, params]) => params)).toMatchObject([
    { limit: 80 },
    { limit: 80 },
  ]);
});

it.each([
  { name: "visible tail", empty: false },
  { name: "visible tail, exhausted", empty: false, exhausted: true },
  { name: "empty tail", empty: true },
  { name: "empty tail, exhausted", empty: true, exhausted: true },
  { name: "raw gap", empty: true, replacement: { totalMessages: 10 } },
  { name: "smaller source", empty: true, replacement: { totalMessages: 4 } },
  { name: "source reset", empty: true, replacement: { totalMessages: 6, windowReset: true } },
  { name: "full visible tail", empty: false, full: true },
  { name: "full empty tail", empty: true, full: true },
])(
  "reconciles hidden traversal after refresh: $name",
  async ({ empty, exhausted, replacement, full }) => {
    const messages = empty ? [] : [nativeHistoryMessage(5), nativeHistoryMessage(6)];
    const tail = { messages, sessionId: "current", totalMessages: 6 };
    const opening = { ...tail, hasMore: true, olderCursor: "older-A", nextOffset: 2 };
    const { pane, state } = historyPane(
      opening,
      { messages: [], sessionId: "current", ...(exhausted ? {} : { olderCursor: "older-B" }) },
      full ? { ...tail, hasMore: false } : { ...opening, ...replacement },
    );
    await loadChatHistory(state, { deferBranches: true });
    const held = state.chatMessages;
    await pane.loadOlderMessages(false);
    const accepted = state.chatHistoryPagination;
    if (!replacement && !full) {
      expect(accepted).toEqual(
        exhausted
          ? { hasMore: false, totalMessages: 6 }
          : { hasMore: true, olderCursor: "older-B", totalMessages: 6 },
      );
    }

    await loadChatHistory(state, { deferBranches: true });

    if (full) {
      expect(state.chatMessages).toEqual(messages);
      expect(state.chatHistoryPagination).toEqual({ hasMore: false, totalMessages: 6 });
    } else if (replacement) {
      expect(state.chatMessages).toEqual([]);
      expect(state.chatHistoryPagination).toEqual({
        hasMore: true,
        olderCursor: "older-A",
        nextOffset: 2,
        totalMessages: replacement.totalMessages,
      });
    } else {
      expect(state.chatMessages).toEqual(held);
      expect(state.chatHistoryPagination).toEqual(accepted);
      expect(
        readChatSessionSnapshot(state.chatMessagesBySession, state, {
          sessionKey: state.sessionKey,
        })?.pagination,
      ).toEqual(accepted);
    }
  },
);

it.each([false, true])("silently stops unanchored history (trimmed=%s)", async (trimmed) => {
  const { pane, state, request } = historyPane();
  state.chatMessages = [{ role: "toolResult", content: "Synthetic activity" }];
  state.chatHistoryPagination = { hasMore: true, ...(trimmed ? { needsBoundary: true } : {}) };

  await pane.loadOlderMessages();

  expect(request).not.toHaveBeenCalled();
  expect(pane.history.olderError).toBeNull();
  expect(pane.hasOlderMessages()).toBe(false);
});

it.each([
  ["replacement", [7, 8], 2, [7, 8], false],
  ["overlapping", [3, 4], 4, [1, 2, 3, 4], false],
  ["disjoint", [7, 8], 2_000, [7, 8], true],
  ["tail reset", [3, 4], 4, [3, 4], true],
  ["older reset", [3, 4], 4, [3, 4], true],
] as const)(
  "reconciles a %s window and its continuation",
  async (kind, seqs, total, expected, hasMore) => {
    const reset = kind.endsWith("reset");
    const older = kind === "replacement" || kind === "older reset";
    const sessionInfo = {
      key: "agent:main:current",
      kind: "direct",
      sessionId: "session-current",
    } satisfies NonNullable<ChatHistoryResult["sessionInfo"]>;
    const messages = seqs.map((seq) =>
      nativeHistoryMessage(seq, reset ? (seq === 3 ? "current user" : "current reply") : undefined),
    );
    const page = {
      messages,
      ...pagination(total, kind === "replacement" ? undefined : 2),
      sessionInfo,
    };
    const response = reset ? { ...page, windowReset: true, deltaCursor: "cursor-current" } : page;
    const { pane, state, request } = historyPane(
      ...(kind === "replacement" ? [historyPage([1, 2], { totalMessages: 2, sessionInfo })] : []),
      response,
      ...(older && reset ? [{ ...page, deltaCursor: "cursor-current" }] : []),
      { kind: "delta", messages: [], deltaCursor: "cursor-next", sessionInfo },
    );
    applyChatCacheSnapshot(state, {
      sessionId: kind === "replacement" ? "session-old" : "session-current",
      messages: historyPage(kind === "replacement" ? [3, 4] : [1, 2, 3, 4]).messages,
      pagination: pagination(4, older ? 2 : undefined),
    });
    await (older ? pane.loadOlderMessages() : loadChatHistory(state));
    expect(state.chatMessages.map(nativeHistorySeq)).toEqual(expected);
    expect(state.chatHistoryPagination).toEqual(pagination(total, hasMore ? 2 : undefined));
    expect(pane.hasOlderMessages()).toBe(hasMore);
    if (kind === "replacement") {
      expectOlderRequest(request, state.sessionKey, 2, 0);
      expect(request).toHaveBeenNthCalledWith(
        2,
        "chat.history",
        expect.objectContaining({ sessionKey: state.sessionKey, limit: 80, maxBytes: 256 * 1024 }),
        { signal: expect.any(AbortSignal), timeoutMs: 30_000 },
      );
      expect(state.currentSessionId).toBe("session-current");
    } else if (reset) {
      expect(request).toHaveBeenCalledTimes(older ? 2 : 1);
      expect(state.chatMessages).toEqual(messages);
      await loadChatHistory(state);
      expect(request).toHaveBeenLastCalledWith(
        "chat.history",
        expect.objectContaining({ cursor: "cursor-current" }),
        { signal: expect.any(AbortSignal), timeoutMs: 30_000 },
      );
    }
  },
);

it("preserves the older-page cursor when a tail refresh fails", async () => {
  const { state } = testPane(vi.fn().mockRejectedValue(new Error("gateway unavailable")));
  const savedPagination = { hasMore: true as const, nextOffset: 2, totalMessages: 4 };
  state.chatHistoryPagination = savedPagination;

  await loadChatHistory(state);

  expect(state.chatHistoryPagination).toBe(savedPagination);
});

it.each([true, false])(
  "checks imported history (%s) on reveal without a new run",
  async (imported) => {
    const entry = {
      role: "user",
      content: "cached",
      __openclaw: { id: "one", ...(imported ? { importedFrom: "claude-cli" } : {}) },
    };
    const messages = [entry];
    const request = vi.fn(async (method: string) =>
      method === "chat.history"
        ? {
            messages,
            sessionId: "one",
            sessionInfo: { sessionId: "one", activeLeafEntryId: "leaf" },
          }
        : { models: [], sessions: [] },
    );
    const { pane, state } = testPane(request);
    await loadChatHistory(state);
    pane.presented = false;
    pane.sessionHydration = { resume: vi.fn() };
    request.mockClear();
    pane.presented = true;
    if (imported) {
      expect(getChatRefreshSendTarget(state)).toMatchObject({ leaf: "leaf", refreshing: true });
    }
    await vi.dynamicImportSettled();
    expect(request.mock.calls.filter(([method]) => method === "chat.history")).toHaveLength(
      Number(imported),
    );
  },
);
