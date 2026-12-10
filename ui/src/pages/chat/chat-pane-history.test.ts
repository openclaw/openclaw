/* @vitest-environment jsdom */

import type { UsersMentionableResult } from "@openclaw/gateway-protocol";
import { createComponent, createMemo, merge } from "solid-js";
import { assert, expect, it, vi } from "vitest";
import { composeTranscriptDisplay } from "../../../../src/chat/transcript-display-position.ts";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { nativeHistoryMessageSourceIdentity } from "../../lib/chat/history-message-identity.ts";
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
import { resetChatHistoryProjection } from "./chat-history-state.ts";
import { message, renderedText } from "./chat-history.inflight.test-support.ts";
import { loadChatHistory } from "./chat-history.ts";
import {
  appendChatThread,
  historyPage,
  pagination,
  sparsePrefetchRequest,
  createCapacityHistoryPages,
  createRelocatedHistorySource,
  type CapacityHistoryRequest,
  createNativeShowEarlierPane,
  createHistoryPane,
  createRefreshChatPane,
  createStagedPrefetchPane,
  createTestChatPane,
  nativeHistoryMessage,
  nativeHistorySeq,
  transcriptScrollFact,
} from "./chat-pane-history.test-support.ts";
import { applyChatPendingInputs, readChatInputRunIds } from "./chat-pending-inputs.ts";
import { createComposerQuestions } from "./components/chat-composer-questions.ts";
import { ChatComposer, resetChatComposerState } from "./components/chat-composer.tsx";
import { reduceChatSessionProjection } from "./history-merge.ts";
import { applySessionMessagePayload } from "./session-message-apply.ts";
import {
  applyChatCacheSnapshot,
  cacheChatSessionSnapshot,
  type ChatMessageCache,
  readChatSessionSnapshot,
} from "./session-message-cache.ts";
import type { ChatSessionSnapshot } from "./session-snapshot-contract.ts";
import { createSnapshotRecord } from "./session-snapshot-record.ts";
import { agentEvent } from "./tool-stream.test-helpers.ts";
import { handleAgentEvent } from "./tool-stream.ts";

function testPane(request = vi.fn()) {
  return createTestChatPane({ client: { request } as unknown as GatewayBrowserClient });
}

function expectOlderRequest(
  request: ReturnType<typeof vi.fn>,
  sessionKey: string,
  offset = 2,
  index = -1,
  budget = { limit: 80, maxBytes: 256 * 1024 },
) {
  expect(request.mock.calls.at(index)).toEqual([
    "chat.history",
    {
      sessionKey,
      ...budget,
      toolResultMaxChars: 2_000,
      cursor: `older-${offset}`,
    },
    { signal: expect.any(AbortSignal) },
  ]);
}

function expectHistoryPagination(
  state: { chatMessages: unknown[]; chatHistoryPagination: ChatHistoryPagination },
  expected: ChatHistoryPagination,
) {
  const { segments, ...edges } = state.chatHistoryPagination;
  expect(edges).toEqual(expected);
  expect(new Set(segments?.flatMap((segment) => segment.sources))).toEqual(
    new Set(
      state.chatMessages.flatMap((row) => {
        const source = nativeHistoryMessageSourceIdentity(row);
        return source ? [source] : [];
      }),
    ),
  );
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

it("publishes older history with its own cursor after a sibling advances", async () => {
  const { pane, state } = createHistoryPane(historyPage([1, 2], { sessionId: "session-id" }));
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
  const { pane, state } = createHistoryPane(older.promise);
  state.currentSessionId = "session-id";
  state.chatMessagesBySession = new Map();
  const tail = [...state.chatMessages];
  const runId = "older-page-delivery";
  reduceChatSessionProjection(state, {
    type: "sendPending",
    runId,
    message: {
      role: "user",
      content: "Accepted input",
      __openclaw: { idempotencyKey: `${runId}:user` },
    },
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

it.each(["programmatic", "maintenance"] as const)(
  "keeps a failed older load blocked across a %s retry-boundary correction",
  async (provenance) => {
    const { pane, thread, request, scrollToOffset } = createHistoryPane(
      Promise.reject(new Error("history unavailable")),
    );
    await pane.loadOlderMessages();
    pane.handleTranscriptScroll(transcriptScrollFact(pane, thread, 0));
    expect(pane.historyAutoLoadBlocked).toBe(true);
    expect(request).toHaveBeenCalledOnce();

    thread.scrollTop = 500;
    pane.handleTranscriptScroll(transcriptScrollFact(pane, thread, 0));
    scrollToOffset.mockImplementation((offset, onSettled) => {
      thread.scrollTop = offset;
      onSettled?.({ scrollTop: thread.scrollTop, anchorToEnd: false });
    });
    vi.spyOn(
      pane.transcript,
      provenance === "programmatic" ? "isProgrammaticScroll" : "isMaintenanceScroll",
      "get",
    ).mockReturnValue(true);
    const beforeCorrection = thread.scrollTop;
    pane.revealHistoryRetry();
    const correction = transcriptScrollFact(pane, thread, thread.scrollTop - beforeCorrection);
    expect(correction.delta).toBe(-500);
    expect(correction[provenance]).toBe(true);
    pane.handleTranscriptScroll(correction);
    expect(pane.historyAutoLoadBlocked).toBe(true);
    expect(request).toHaveBeenCalledOnce();
  },
);

it.each(["strictly older", "joined", "empty", "overlapping"])(
  "prepends and exhausts a %s canonical read without a viewport jump",
  async (kind) => {
    const held = createDeferred<ChatHistoryResult>();
    const sparse = kind === "empty" || kind === "overlapping";
    const totalMessages = sparse ? 6 : 4;
    const { pane, state, request, scrollToOffset } = createHistoryPane(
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
    expect(state.chatHistoryPagination).toMatchObject(pagination(totalMessages));
    expect(
      new Set(state.chatHistoryPagination.segments?.flatMap((segment) => segment.sources)),
    ).toEqual(new Set([1, 2, 3, 4].map((seq) => `seq:${seq}`)));
    expect(state.lastError).toBeNull();
    expect(pane.hasOlderMessages()).toBe(false);
    expect(scrollToOffset).not.toHaveBeenCalled();
    await pane.loadOlderMessages();
    expect(request).toHaveBeenCalledTimes(sparse ? 2 : 1);
    expectOlderRequest(request, state.sessionKey, 2, 0);
  },
);

it("keeps a retry outcome when a tail refresh retires an earlier-history action", async () => {
  const held = createDeferred<ChatHistoryResult>();
  const { pane, state } = createHistoryPane(
    held.promise,
    historyPage([3, 4], { sessionId: "current", ...pagination(4, 2) }),
  );
  const older = pane.loadOlderMessages();
  const tail = loadChatHistory(state);
  pane.evaluateHistoryEdge();
  await tail;
  held.resolve(historyPage());
  await older;
  expect(pane.history.olderError?.message).toBe("Loading earlier messages was interrupted.");
  expect(state.chatMessages.map(nativeHistorySeq)).toEqual([3, 4]);
});

it.each(["resolved", "rejected"])(
  "does not apply a %s older read to a replacement session",
  async (outcome) => {
    const older = createDeferred<ChatHistoryResult>();
    const { pane, state, scrollToOffset } = createHistoryPane(older.promise);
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
  const { pane, state, request } = createHistoryPane();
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

function scrollTo(pane: ReturnType<typeof createHistoryPane>["pane"], thread: HTMLElement) {
  return (top: number) => {
    const delta = top - thread.scrollTop;
    thread.scrollTop = top;
    pane.handleTranscriptScroll(transcriptScrollFact(pane, thread, delta));
  };
}

it("loads earlier messages with Shift+Space when already at the top", async () => {
  const { pane, state } = createHistoryPane();
  pane.handleTranscriptHistoryIntent(new KeyboardEvent("keydown", { key: " ", shiftKey: true }));
  await vi.waitFor(() => expect(state.chatMessages.map(nativeHistorySeq)).toEqual([1, 2, 3, 4]));
});

it("starts exactly one load per upward reader intent on a short page", () => {
  const { pane, state } = createHistoryPane();
  state.handleChatScroll = vi.fn();
  const thread = appendChatThread(pane, { scrollHeight: 900, clientHeight: 600, scrollTop: 300 });
  const load = vi.spyOn(pane, "loadOlderMessages").mockResolvedValue(true);
  const scroll = scrollTo(pane, thread);
  scroll(200);
  expect(load).toHaveBeenCalledExactlyOnceWith(true);
  // The whole page sits inside the prefetch edge. Offsets keep publishing (layout corrections,
  // the prepend anchor, a commit) without new reader input; none of them is another intent.
  const maintenance = vi.spyOn(pane.transcript, "isMaintenanceScroll", "get");
  maintenance.mockReturnValue(true);
  for (const top of [260, 180, 220]) {
    scroll(top);
  }
  maintenance.mockReturnValue(false);
  scroll(220);
  pane.evaluateHistoryEdge();
  expect(load).toHaveBeenCalledOnce();
});

it("keeps the short-viewport fill one-shot", () => {
  const { pane } = createHistoryPane();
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
    pane.handleTranscriptScroll(transcriptScrollFact(pane, thread, -20));
    expect(pane.historyReaderIntent).toBe(false);
  },
);

it("prefetches older history from upward intent well before the top edge", async () => {
  const { pane, state, request } = createHistoryPane();
  state.handleChatScroll = vi.fn();
  const thread = appendChatThread(pane, {
    scrollHeight: 4_000,
    clientHeight: 600,
    scrollTop: 1_400,
  });
  const scroll = scrollTo(pane, thread);
  scroll(1_300);
  expect(request).not.toHaveBeenCalled();
  scroll(1_200);
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
  expectOlderRequest(request, state.sessionKey);
});

it("loads when a layout correction, not the reader, lands a Home press at the edge", async () => {
  const { pane, state, request } = createHistoryPane();
  state.handleChatScroll = vi.fn();
  const thread = appendChatThread(pane, {
    scrollHeight: 12_000,
    clientHeight: 600,
    scrollTop: 11_000,
  });
  const scroll = scrollTo(pane, thread);
  pane.handleTranscriptHistoryIntent(new KeyboardEvent("keydown", { key: "Home" }));
  // The native smooth scroll skips the prefetch band between two frames.
  scroll(1_250);
  expect(request).not.toHaveBeenCalled();
  // A held row correction writes the rest of the way to the top.
  vi.spyOn(pane.transcript, "isMaintenanceScroll", "get").mockReturnValue(true);
  scroll(0);
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
});

it.each([false, true])("joins an in-flight prefetch (tail refreshed=%s)", async (refresh) => {
  const held = createDeferred<ChatHistoryResult>();
  const pages = sparsePrefetchRequest({
    8: () => held.promise,
    5: () => historyPage([1, 2], { totalMessages: 9, sessionId: "current" }),
  });
  const request = vi.fn((method, params: { cursor?: string }) =>
    params.cursor === undefined
      ? Promise.resolve(historyPage([7, 8, 9], { sessionId: "current", ...pagination(9, 5) }))
      : pages(method, params),
  );
  const { pane, state } = createStagedPrefetchPane(request);
  await pane.loadOlderMessages();
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(4));
  const joined = pane.loadOlderMessages();
  if (refresh) {
    await loadChatHistory(state);
  }
  held.resolve(historyPage([5, 6], pagination(20, 10)));
  await expect(joined).resolves.toBe(true);
  expect(request.mock.calls.filter(([, params]) => params.cursor === "older-8")).toHaveLength(1);
  expect(state.chatMessages.map(nativeHistorySeq)).toEqual(
    refresh ? [1, 2, 7, 8, 9] : [1, 2, 3, 4, 5, 6, 7, 8],
  );
  if (refresh) {
    expectOlderRequest(request, state.sessionKey, 5, -1, {
      limit: 400,
      maxBytes: 3 * 1024 * 1024 - 1,
    });
  }
});

it.each([
  { change: "cursor moves", offset: 5, total: 9, seqs: [31, 32], reset: false },
  { change: "same-cursor projection resets", offset: 8, total: 20, seqs: [41, 42], reset: true },
])("discards a staged page when the $change", async (row) => {
  let reads = 0;
  const replacement = row.seqs.map((seq) =>
    nativeHistoryMessage(seq, seq === 41 ? "post-rewind branch" : undefined),
  );
  const request = sparsePrefetchRequest({
    [row.offset]: () => ({
      ...historyPage([], { totalMessages: row.total }),
      messages:
        ++reads === 1 && row.reset
          ? [nativeHistoryMessage(3, "pre-rewind branch"), nativeHistoryMessage(4)]
          : replacement,
    }),
  });
  const { pane, state } = createStagedPrefetchPane(request);
  readChatInputRunIds(state);
  await pane.loadOlderMessages();
  await vi.waitFor(() => expect(pane.stagedHistory.page).not.toBeNull());
  if (row.reset) {
    resetChatHistoryProjection(state);
  }
  state.chatHistoryPagination = pagination(row.total, row.offset);
  await expect(pane.loadOlderMessages()).resolves.toBe(true);
  expectOlderRequest(request, state.sessionKey, row.offset, -1, {
    limit: 400,
    maxBytes: 3 * 1024 * 1024 - 1,
  });
  expect(reads).toBe(row.reset ? 2 : 1);
  const expectedTail = row.reset ? [] : historyPage([7, 8]).messages;
  expect(state.chatMessages).toEqual([...replacement, ...expectedTail]);
});

it("withdraws reader intent on a viewport reset", () => {
  const request = vi.fn();
  const { pane, state } = testPane(request);
  state.chatHistoryPagination = pagination(4, 2);
  const thread = appendChatThread(pane, { scrollHeight: 4_000, clientHeight: 600 });
  thread.scrollTop = 2_000;
  pane.handleTranscriptHistoryIntent(new KeyboardEvent("keydown", { key: "Home" }));
  expect(pane.historyReaderIntent).toBe(true);
  pane.resetOlderMessagesViewport();
  thread.scrollTop = 0;
  pane.evaluateHistoryEdge();
  expect(request).not.toHaveBeenCalled();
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
  const { state, request } = createHistoryPane({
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
    const { pane, state, request } = createHistoryPane(
      {
        messages: [held[0]],
        olderCursor: "before-two",
        sessionId: "current",
        historyOrigin: "current",
      },
      { messages: [nativeHistoryMessage(1)], sessionId: "current" },
    );
    state.currentSessionId = "current";
    state.chatMessages = [{ role: "toolResult", content: "Synthetic activity" }, ...held];
    state.chatHistoryPagination = { hasMore: true, needsBoundary: true, totalMessages: 5 };

    await pane.loadOlderMessages();

    // The synthetic prefix has no native identity or live/pending custody; residency retires it.
    expect(state.chatMessages.map(nativeHistorySeq)).toEqual([1, 2, 3, 4, 5]);
    expect(state.chatMessages.slice(1)).toEqual(held);
    expectHistoryPagination(state, pagination(5));
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[0]?.[1]).toMatchObject({ messageId: "source-2", limit: 1 });
    expect(request.mock.calls[1]?.[1]).toMatchObject({ cursor: "before-two" });
  },
);

it.each(["disk", "memory"] as const)(
  "recovers every source row after reopening a %s-trimmed display projection",
  async (tier) => {
    const physical = createRelocatedHistorySource(tier);
    const snapshot = {
      messages: composeTranscriptDisplay(physical),
      sessionId: "current",
      deltaCursor: "persisted",
      pagination: pagination(physical.length),
    };
    expect(nativeHistorySeq(snapshot.messages[1])).toBe(8);
    const buildPage = (first: number, last: number): ChatHistoryResult => ({
      messages: physical.slice(first - 1, last),
      sessionId: "current",
      hasMore: first > 1,
      ...(first > 1 ? { olderCursor: `older-${first - 1}` } : {}),
      ...(last < physical.length ? { newerCursor: `newer-${last + 1}` } : {}),
    });
    const { wire } = createCapacityHistoryPages(physical.length);
    const request = vi.fn(
      async (_method: string, params: CapacityHistoryRequest & { messageId?: string }) => {
        if (params.messageId) {
          const index = physical.findIndex((row) => row["__openclaw"].id === params.messageId);
          expect(index).toBeGreaterThanOrEqual(0);
          return { ...buildPage(index + 1, index + 1), historyOrigin: "current" };
        }
        const page = wire(params, buildPage);
        expect(page.messages!.length).toBeLessThanOrEqual(params.limit);
        expect(new TextEncoder().encode(JSON.stringify(page.messages)).length).toBeLessThanOrEqual(
          params.maxBytes,
        );
        return page;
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
    assert(restored);
    const restoredCount = restored.messages.length;
    expect(restoredCount).toBeGreaterThan(0);
    expect(restoredCount).toBeLessThan(physical.length);
    // Cache coverage must be a physical suffix even when display order relocates seq8.
    expect(new Set(restored.messages.map(nativeHistorySeq))).toEqual(
      new Set(physical.slice(-restoredCount).map(nativeHistorySeq)),
    );
    const observed = new Set(restored.messages.map(nativeHistorySeq));
    applyChatCacheSnapshot(state, restored);
    const observeWindow = () => {
      state.chatMessages.forEach((entry) => observed.add(nativeHistorySeq(entry)));
      expect(state.chatMessages.length).toBeLessThanOrEqual(400);
      expect(
        new TextEncoder().encode(JSON.stringify(state.chatMessages)).length,
      ).toBeLessThanOrEqual(3 * 1024 * 1024);
    };
    observeWindow();
    for (let step = 0; state.chatHistoryPagination.hasMore && step < physical.length; step++) {
      await expect(pane.loadOlderMessages()).resolves.toBe(true);
      observeWindow();
    }
    expect(state.chatHistoryPagination.hasMore).toBe(false);
    expect(state.chatMessages.map(nativeHistorySeq)).toContain(1);
    if (tier === "disk") {
      expect(state.chatMessages).toHaveLength(physical.length);
    }
    for (let step = 0; state.chatHistoryPagination.hasNewer && step < physical.length; step++) {
      await expect(pane.loadNewerMessages()).resolves.toBe(true);
      observeWindow();
    }
    expect(state.chatHistoryPagination.hasNewer).not.toBe(true);
    expect(state.chatMessages.map(nativeHistorySeq)).toContain(82);
    expect(observed).toEqual(new Set(physical.map(nativeHistorySeq)));
  },
);

it("keeps a cursor reset across failed hydration until authoritative retry commits", async () => {
  const { pane, state, request } = createHistoryPane();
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
  { empty: false, exhausted: false },
  { empty: false, exhausted: true },
  { empty: true, exhausted: false },
  { empty: true, exhausted: true },
])(
  "keeps hidden traversal across a tail refresh (empty=$empty, exhausted=$exhausted)",
  async ({ empty, exhausted }) => {
    const messages = empty ? [] : [nativeHistoryMessage(5), nativeHistoryMessage(6)];
    const tail = {
      messages,
      sessionId: "current",
      hasMore: true,
      olderCursor: "older-A",
      nextOffset: 2,
      totalMessages: 6,
    };
    const { pane, state } = createHistoryPane(
      tail,
      { messages: [], sessionId: "current", ...(exhausted ? {} : { olderCursor: "older-B" }) },
      tail,
    );
    await loadChatHistory(state, { deferBranches: true });
    const held = state.chatMessages;
    await pane.loadOlderMessages(false);
    const { segments: acceptedSegments, ...acceptedEdges } = state.chatHistoryPagination;
    expect(acceptedSegments).toEqual([
      {
        sources: empty ? [] : ["seq:5", "seq:6"],
        hasOlder: true,
        olderCursor: "older-A",
        hasNewer: false,
        boundedPacket: true,
      },
    ]);
    expectHistoryPagination(
      state,
      exhausted
        ? { hasMore: false, totalMessages: 6 }
        : { hasMore: true, olderCursor: "older-B", totalMessages: 6 },
    );

    await loadChatHistory(state, { deferBranches: true });

    expect(state.chatMessages).toEqual(held);
    expectHistoryPagination(state, acceptedEdges);
    expect(state.chatHistoryPagination.segments).toEqual([
      {
        sources: empty ? [] : ["seq:5", "seq:6"],
        hasOlder: !exhausted,
        olderCursor: exhausted ? undefined : "older-B",
        hasNewer: false,
        boundedPacket: undefined,
      },
    ]);
    expect(
      readChatSessionSnapshot(state.chatMessagesBySession, state, { sessionKey: state.sessionKey })
        ?.pagination,
    ).toEqual(state.chatHistoryPagination);
  },
);

it.each([false, true])("silently stops unanchored history (trimmed=%s)", async (trimmed) => {
  const { pane, state, request } = createHistoryPane();
  state.chatMessages = [{ role: "toolResult", content: "Synthetic activity" }];
  state.chatHistoryPagination = { hasMore: true, ...(trimmed ? { needsBoundary: true } : {}) };

  await pane.loadOlderMessages();

  expect(request).not.toHaveBeenCalled();
  expect(pane.history.olderError).toBeNull();
  expect(pane.hasOlderMessages()).toBe(false);
});

it.each([false, true])("recovers an unavailable older edge (held prefix=%s)", async (prefix) => {
  const held = (prefix ? [3, 4, 5, 6] : [5, 6]).map((seq) =>
    Object.assign(nativeHistoryMessage(seq), { __openclaw: { seq, id: `held-${seq}` } }),
  );
  const tail = {
    messages: held,
    sessionId: "current",
    hasMore: true,
    nextOffset: held.length,
    totalMessages: 6,
  };
  const { pane, state, request } = createHistoryPane(
    tail,
    { ...tail, messages: held.slice(-2), nextOffset: 2, olderCursor: "older-A" },
    ...(prefix
      ? [
          {
            messages: [held[0]],
            sessionId: "current",
            olderCursor: "before-held",
            historyOrigin: "current",
          },
        ]
      : []),
    {
      messages: (prefix ? [1, 2] : [1, 2, 3, 4]).map((seq) => nativeHistoryMessage(seq)),
      sessionId: "current",
    },
  );
  await loadChatHistory(state, { deferBranches: true });
  await pane.loadOlderMessages(false);
  expect(pane.history.olderError).toBeNull();
  assert(state.chatHistoryPagination.hasMore);
  expect(state.chatHistoryPagination.needsBoundary).not.toBe(true);
  expect(state.chatHistoryPagination.olderCursor).toBeUndefined();
  expect(request).toHaveBeenCalledTimes(1);

  await loadChatHistory(state, { deferBranches: true });
  expect(state.chatMessages).toEqual(held);
  assert(state.chatHistoryPagination.hasMore);
  if (prefix) {
    expect(state.chatHistoryPagination).toMatchObject({ needsBoundary: true });
  } else {
    expect(state.chatHistoryPagination).toMatchObject({ olderCursor: "older-A" });
    expect(state.chatHistoryPagination.needsBoundary).not.toBe(true);
  }
  await pane.loadOlderMessages();

  expect(request.mock.calls[2]?.[1]).toMatchObject(
    prefix ? { messageId: "held-3", limit: 1 } : { cursor: "older-A" },
  );
  expect(request.mock.calls.at(-1)?.[1]).toMatchObject({
    cursor: prefix ? "before-held" : "older-A",
  });
  expect(state.chatMessages.map(nativeHistorySeq)).toEqual([1, 2, 3, 4, 5, 6]);
  expect(state.chatMessages.slice(-held.length)).toEqual(held);
  expect(state.chatHistoryPagination.hasMore).toBe(false);
});

it.each([
  { name: "raw gap", totalMessages: 10 },
  { name: "smaller source", totalMessages: 4 },
  { name: "source reset", totalMessages: 6, windowReset: true },
])("replaces all-hidden traversal after $name", async ({ name: _name, ...replacement }) => {
  const tail = {
    messages: [],
    sessionId: "current",
    hasMore: true,
    olderCursor: "older-A",
    nextOffset: 2,
    totalMessages: 6,
  };
  const { pane, state } = createHistoryPane(
    tail,
    { messages: [], sessionId: "current", olderCursor: "older-B" },
    { ...tail, ...replacement },
  );
  await loadChatHistory(state, { deferBranches: true });
  await pane.loadOlderMessages(false);

  await loadChatHistory(state, { deferBranches: true });

  expect(state.chatMessages).toEqual([]);
  expectHistoryPagination(state, {
    hasMore: true,
    olderCursor: "older-A",
    nextOffset: 2,
    totalMessages: replacement.totalMessages,
  });
});

it.each([false, true])("adopts authoritative full exhaustion (empty=%s)", async (empty) => {
  const messages = empty ? [] : [nativeHistoryMessage(5), nativeHistoryMessage(6)];
  const { pane, state } = createHistoryPane(
    {
      messages,
      sessionId: "current",
      hasMore: true,
      olderCursor: "older-A",
      nextOffset: 2,
      totalMessages: 6,
    },
    { messages: [], sessionId: "current", olderCursor: "older-B" },
    { messages, sessionId: "current", hasMore: false, totalMessages: 6 },
  );
  await loadChatHistory(state, { deferBranches: true });
  await pane.loadOlderMessages(false);

  await loadChatHistory(state, { deferBranches: true });

  expect(state.chatMessages).toEqual(messages);
  expectHistoryPagination(state, { hasMore: false, totalMessages: 6 });
});

it.each([
  ["replacement", [7, 8], 2, [7, 8], false],
  ["overlapping", [3, 4], 4, [1, 2, 3, 4], false],
  ["disjoint", [7, 8], 8, [7, 8], true],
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
    const { pane, state, request } = createHistoryPane(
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
    expectHistoryPagination(state, pagination(total, hasMore ? 2 : undefined));
    expect(pane.hasOlderMessages()).toBe(hasMore);
    if (kind === "replacement") {
      // The prior physical session cannot authorize an adaptive reservation.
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
