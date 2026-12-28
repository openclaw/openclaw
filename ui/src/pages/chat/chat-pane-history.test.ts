/* @vitest-environment jsdom */

import type { UsersMentionableResult } from "@openclaw/gateway-protocol";
import { createComponent, createMemo, merge } from "solid-js";
import { expect, it, onTestFinished, vi } from "vitest";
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
import { resetChatHistoryProjection } from "./chat-history-state.ts";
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
import { createComposerQuestions } from "./components/chat-composer-questions.ts";
import { ChatComposer, resetChatComposerState } from "./components/chat-composer.tsx";
import { reduceChatSessionProjection } from "./history-merge.ts";
import { applySessionMessagePayload } from "./session-message-apply.ts";
import {
  applyChatCacheSnapshot,
  cacheChatSessionSnapshot,
  readChatSessionSnapshot,
} from "./session-message-cache.ts";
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

function installHistoryObserver(intersect = true) {
  const observe = vi.fn();
  const disconnect = vi.fn();
  const construct =
    vi.fn<(callback: IntersectionObserverCallback, observer: IntersectionObserver) => void>();
  let rootMargin: string | undefined;
  class FakeIntersectionObserver {
    readonly root: IntersectionObserver["root"] | undefined;
    constructor(
      private readonly callback: IntersectionObserverCallback,
      options?: IntersectionObserverInit,
    ) {
      rootMargin = options?.rootMargin;
      this.root = intersect ? undefined : (options?.root ?? null);
      construct(callback, this as unknown as IntersectionObserver);
    }
    disconnect() {
      disconnect();
    }
    observe(target: Element) {
      observe(target);
      if (intersect) {
        this.callback(
          [{ isIntersecting: true } as IntersectionObserverEntry],
          this as unknown as IntersectionObserver,
        );
      }
    }
  }
  vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  return { observe, disconnect, construct, rootMargin: () => rootMargin };
}

function appendSentinel(thread: HTMLElement, pane: { historySentinel: HTMLElement | null }) {
  const sentinel = document.createElement("div");
  sentinel.className = "chat-history-sentinel";
  thread.append(sentinel);
  pane.historySentinel = sentinel;
  return sentinel;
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

it("keeps the accepted steer and live tail visible while pane refresh is pending", () => {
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

  try {
    expect(renderedText(state)).toEqual(liveExpected);
    pane.render();
    pane.chatProps!.onRefresh();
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
  }
});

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

it("keeps a failed older load blocked across a layout-induced scroll", async () => {
  const { pane, thread, request } = historyPane(Promise.reject(new Error("history unavailable")));
  pane.transcriptScrollTop = 500;

  await pane.loadOlderMessages();
  pane.handleTranscriptScroll({ currentTarget: thread, target: thread } as unknown as Event);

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

it("keeps a retry outcome when a tail refresh retires an earlier-history action", async () => {
  const held = createDeferred<ChatHistoryResult>();
  const { pane, state } = historyPane(
    held.promise,
    historyPage([3, 4], { sessionId: "current", ...pagination(4, 2) }),
  );
  const older = pane.loadOlderMessages();
  const tail = loadChatHistory(state);
  pane.syncHistoryObserver();
  await tail;
  held.resolve(historyPage());
  await older;
  expect(pane.history.olderError).toContain("refreshed");
  expect(state.chatMessages.map(nativeHistorySeq)).toEqual([3, 4]);
});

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
  const sentinel = appendSentinel(thread, pane);
  pane.append(thread);
  vi.spyOn(pane.transcript, "scrollElement", "get").mockReturnValue(thread);
  const { observe } = installHistoryObserver();
  pane.syncHistoryObserver();
  expect(request).not.toHaveBeenCalled();
  clientHeight = 200;
  pane.syncHistoryObserver();
  clientHeight = 600;
  pane.syncHistoryObserver();
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
  expect(observe).toHaveBeenCalledWith(sentinel);
  await vi.waitFor(() => expect(state.chatMessages.map(nativeHistorySeq)).toEqual([1, 2, 3, 4]));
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
    expect(pane.historyObserverArmed).toBe(false);
  },
);

it("prefetches older history from upward intent well before the top edge", async () => {
  const { pane, state, request } = historyPane();
  state.handleChatScroll = vi.fn();
  const thread = appendChatThread(pane, { scrollHeight: 4_000, clientHeight: 600 });
  appendSentinel(thread, pane);
  const observer = installHistoryObserver();
  pane.transcriptScrollTop = 900;
  thread.scrollTop = 800;
  const event = new Event("scroll");
  Object.defineProperty(event, "target", { value: thread });
  pane.handleTranscriptScroll(event);
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
  expectOlderRequest(request, state.sessionKey);
  expect(observer.rootMargin()).toBe("1200px 0px 0px");
});

it("resumes an armed history observation after a row correction in the same gesture", async () => {
  const { pane, request } = historyPane();
  const thread = appendChatThread(pane, { scrollHeight: 4_000, clientHeight: 600 });
  appendSentinel(thread, pane);
  const { construct } = installHistoryObserver(false);
  const maintenance = vi.spyOn(pane.transcript, "isMaintenanceScroll", "get");
  maintenance.mockReturnValue(false);
  const event = new Event("scroll");
  Object.defineProperty(event, "target", { value: thread });
  pane.transcriptScrollTop = 900;
  thread.scrollTop = 800;
  pane.handleTranscriptScroll(event);
  const [notify, observer] = construct.mock.calls[0]!;
  maintenance.mockReturnValue(true);
  notify([{ isIntersecting: true } as IntersectionObserverEntry], observer);
  expect(request).not.toHaveBeenCalled();
  maintenance.mockReturnValue(false);
  thread.scrollTop = 700;
  pane.handleTranscriptScroll(event);
  expect(construct).toHaveBeenCalledTimes(2);
  const [resume, replacement] = construct.mock.calls[1]!;
  resume([{ isIntersecting: true } as IntersectionObserverEntry], replacement);
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
});

it.each([false, true])("joins an in-flight prefetch (tail refreshed=%s)", async (refresh) => {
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
  if (refresh) {
    await loadChatHistory(state);
  }
  held.resolve(historyPage([3, 4], { totalMessages: 8 }));
  await expect(joined).resolves.toBe(true);
  expect(request.mock.calls.filter(([, params]) => params.cursor === "older-4")).toHaveLength(1);
  expect(state.chatMessages.map(nativeHistorySeq)).toEqual(
    refresh ? [1, 2, 7, 8, 9] : [3, 4, 5, 6, 7, 8],
  );
  if (refresh) {
    expectOlderRequest(request, state.sessionKey, 5);
  }
});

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

it("reuses an armed history observer and ignores its queued callback after reset", async () => {
  const request = vi.fn();
  const { pane, state } = testPane(request);
  state.chatHistoryPagination = pagination(4, 2);
  pane.historyObserverArmed = true;
  const thread = appendChatThread(pane, { scrollHeight: 400, clientHeight: 200 });
  const sentinel = appendSentinel(thread, pane);
  const { observe, disconnect, construct } = installHistoryObserver(false);
  pane.syncHistoryObserver();
  pane.syncHistoryObserver();
  expect(construct).toHaveBeenCalledOnce();
  expect(observe).toHaveBeenCalledExactlyOnceWith(sentinel);
  expect(disconnect).not.toHaveBeenCalled();
  pane.resetOlderMessagesViewport();
  const [notify, observer] = construct.mock.calls[0]!;
  notify([{ isIntersecting: true } as IntersectionObserverEntry], observer);
  await Promise.resolve();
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
  expect(pane.history.olderError).toBe("History refreshed before this page loaded. Try again.");
  await loadChatHistory(state);

  expect(state.chatMessages.map(nativeHistorySeq)).toEqual([3, 4]);
  expect(request).toHaveBeenCalledTimes(3);
  expect(request.mock.calls[1]?.[1]).not.toHaveProperty("cursor");
  expect(request.mock.calls[2]?.[1]).not.toHaveProperty("cursor");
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
    const { pane, state } = historyPane(
      tail,
      { messages: [], sessionId: "current", ...(exhausted ? {} : { olderCursor: "older-B" }) },
      tail,
    );
    await loadChatHistory(state, { deferBranches: true });
    const held = state.chatMessages;
    await pane.loadOlderMessages(false);
    const accepted = state.chatHistoryPagination;
    expect(accepted).toEqual(
      exhausted
        ? { hasMore: false, totalMessages: 6 }
        : { hasMore: true, olderCursor: "older-B", totalMessages: 6 },
    );

    await loadChatHistory(state, { deferBranches: true });

    expect(state.chatMessages).toEqual(held);
    expect(state.chatHistoryPagination).toEqual(accepted);
    expect(
      readChatSessionSnapshot(state.chatMessagesBySession, state, { sessionKey: state.sessionKey })
        ?.pagination,
    ).toEqual(accepted);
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
  const { pane, state } = historyPane(
    tail,
    { messages: [], sessionId: "current", olderCursor: "older-B" },
    { ...tail, ...replacement },
  );
  await loadChatHistory(state, { deferBranches: true });
  await pane.loadOlderMessages(false);

  await loadChatHistory(state, { deferBranches: true });

  expect(state.chatMessages).toEqual([]);
  expect(state.chatHistoryPagination).toEqual({
    hasMore: true,
    olderCursor: "older-A",
    nextOffset: 2,
    totalMessages: replacement.totalMessages,
  });
});

it.each([false, true])("adopts authoritative full exhaustion (empty=%s)", async (empty) => {
  const messages = empty ? [] : [nativeHistoryMessage(5), nativeHistoryMessage(6)];
  const { pane, state } = historyPane(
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
  expect(state.chatHistoryPagination).toEqual({ hasMore: false, totalMessages: 6 });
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

function olderChannelSender() {
  const senderIdentity = {
    type: "observation",
    senderKind: "human",
    pluginId: "telegram",
    accountId: "default",
    id: "42",
  };
  const original = { ...nativeHistoryMessage(3), __openclaw: { seq: 3, senderIdentity } };
  const linked = {
    ...original,
    __openclaw: {
      ...original["__openclaw"],
      senderDisplayProfileId: "alex",
      senderDisplayName: "Alex",
      senderProfileAvatarUrl: "/api/users/alex/avatar?v=1",
    },
  };
  return { original, linked };
}

it.each(["linked", "never linked", "session rename", "run status"])(
  "keeps older CLI history on cursorless refresh (%s)",
  async (mode) => {
    const sessionId = "session-current";
    const tail = {
      ...historyPage([5, 6], { sessionId }),
      ...pagination(6, 2),
      sessionInfo: { key: "main", kind: "direct", sessionId, activeLeafEntryId: "leaf" },
      displayRevision: "display-1",
      stateRevision: { sessionInfo: "unchanged" },
    };
    const metadata =
      mode === "session rename"
        ? { label: "Renamed" }
        : mode === "run status"
          ? { hasActiveRun: true, status: "running" }
          : null;
    const refresh = metadata
      ? {
          ...tail,
          sessionInfo: { ...tail.sessionInfo, ...metadata },
          stateRevision: { sessionInfo: "updated" },
        }
      : tail;
    const { original, linked } = olderChannelSender();
    const messages = [
      mode === "linked" || mode === "session rename" ? linked : original,
      nativeHistoryMessage(4),
    ];
    const { pane, state, request } = historyPane(
      tail,
      { sessionId, messages, ...pagination(6, 4), displayRevision: "display-1" },
      refresh,
      { ...refresh, displayRevision: "display-2" },
    );
    await loadChatHistory(state, { deferBranches: true });
    await pane.loadOlderMessages(false);
    expect(state.chatMessages).toEqual([...messages, ...tail.messages]);
    state.chatMessage = "unsent draft";
    await loadChatHistory(state, { deferBranches: true });
    expect(request.mock.calls[2]?.[1]).not.toHaveProperty("cursor");
    expect(state.chatMessages).toEqual([...messages, ...tail.messages]);
    expect(state.chatHistoryPagination).toEqual({
      ...pagination(6, 4),
      displayRevision: "display-1",
    });
    await loadChatHistory(state, { deferBranches: true });
    expect(state.chatMessages).toEqual(tail.messages);
    expect(state.chatHistoryPagination).toEqual({
      ...pagination(6, 2),
      displayRevision: "display-2",
    });
    expect(state.chatMessage).toBe("unsent draft");
  },
);

it.each(["reset", "cursorless"])(
  "retires a linked older page on a same-session %s refresh",
  async (mode) => {
    const sessionId = "session-current";
    const tail = { ...historyPage([5, 6], { sessionId }), ...pagination(6, 2) };
    const { original, linked } = olderChannelSender();
    const older = { sessionId, ...pagination(6, 4) };
    const { pane, state, request } = historyPane(
      mode === "reset" ? { ...tail, deltaCursor: "before-unlink" } : tail,
      { ...older, messages: [linked, nativeHistoryMessage(4)] },
      ...(mode === "reset"
        ? [{ kind: "reset" }, { ...tail, deltaCursor: "after-unlink" }]
        : [tail]),
      { ...older, messages: [original, nativeHistoryMessage(4)] },
      ...(mode === "reset"
        ? [{ kind: "reset" }, { ...tail, deltaCursor: "after-relink" }]
        : [tail]),
      { ...older, messages: [linked, nativeHistoryMessage(4)] },
    );
    await loadChatHistory(state, { deferBranches: true });
    await pane.loadOlderMessages(false);
    expect(state.chatMessages[0]).toEqual(linked);
    expect(state.chatHistoryPagination).toEqual(pagination(6, 4));
    state.chatMessage = "unsent draft";
    await loadChatHistory(state, { deferBranches: true });
    expect(request.mock.calls[2]?.[1].cursor).toBe(mode === "reset" ? "before-unlink" : undefined);
    expect(state.chatMessages).toEqual(tail.messages);
    expect(state.chatHistoryPagination).toEqual(pagination(6, 2));
    expect(
      readChatSessionSnapshot(state.chatMessagesBySession, state, { sessionKey: state.sessionKey }),
    ).toMatchObject({
      messages: tail.messages,
      ...(mode === "reset" ? { deltaCursor: "after-unlink" } : {}),
      pagination: pagination(6, 2),
    });
    await pane.loadOlderMessages(false);
    expectOlderRequest(request, state.sessionKey);
    expect(state.chatMessages).toEqual([original, nativeHistoryMessage(4), ...tail.messages]);
    await loadChatHistory(state, { deferBranches: true });
    expect(state.chatMessages).toEqual(tail.messages);
    await pane.loadOlderMessages(false);
    expectOlderRequest(request, state.sessionKey);
    expect(state.chatMessages).toEqual([linked, nativeHistoryMessage(4), ...tail.messages]);
    expect(state.chatMessage).toBe("unsent draft");
  },
);

it("preserves the older-page cursor when a tail refresh fails", async () => {
  const { state } = testPane(vi.fn().mockRejectedValue(new Error("gateway unavailable")));
  const savedPagination = { hasMore: true as const, nextOffset: 2, totalMessages: 4 };
  state.chatHistoryPagination = savedPagination;

  await loadChatHistory(state);

  expect(state.chatHistoryPagination).toBe(savedPagination);
});
