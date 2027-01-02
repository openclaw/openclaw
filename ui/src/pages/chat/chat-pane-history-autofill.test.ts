/* @vitest-environment jsdom */

import { afterEach, assert, expect, it, vi } from "vitest";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { useFakeClock } from "../../test-helpers/fake-clock.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { invalidateChatBranches, loadChatBranches } from "./chat-history-branches.ts";
import { pendingTailEntry, tailEntryRetries } from "./chat-history-pagination.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { chatHistoryRequests, retireChatHistoryRead } from "./chat-history-state.ts";
import { loadChatHistory, resumePendingChatHistoryLoad } from "./chat-history.ts";
import {
  createNativeShowEarlierPane,
  createTestChatPane,
  nativeHistoryMessage,
  nativeHistorySeq,
} from "./chat-pane-history.test-support.ts";
import { handlePageGatewayEvent } from "./chat-state-events.test-support.ts";
import { applyChatCacheSnapshot } from "./session-message-cache.ts";
import { contact } from "./test-helpers/chat-transcript-native.tsx";

const page = (seq: number, nextOffset: number, hasMore = true): ChatHistoryResult => ({
  messages: [nativeHistoryMessage(seq)],
  hasMore,
  ...(hasMore ? { olderCursor: `older-${nextOffset}` } : {}),
});

function setup() {
  const request = vi.fn(async (_method: string, { cursor }: { cursor: string }) =>
    page(-Number(cursor.replace("older-", "")), Number(cursor.replace("older-", "")) + 1),
  );
  const fixture = createNativeShowEarlierPane(request);
  const { pane, thread } = fixture;
  let height = 400;
  Object.defineProperty(thread, "scrollHeight", { configurable: true, get: () => height });
  return {
    ...fixture,
    request,
    setHeight: (value: number) => {
      height = value;
    },
    evaluate: async () => {
      pane.evaluateHistoryEdge();
      if (pane.history.loadingOlder) {
        await pane.loadOlderMessages();
      }
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function savedMessageFixture() {
  const transcriptPosition = { source: "history", rawSeq: 1 };
  const entry = { id: "entry-1", seq: 1, transcriptPosition };
  const saved = { ...nativeHistoryMessage(1), __openclaw: entry };
  const clipped = {
    ...nativeHistoryMessage(1, "Preview"),
    __openclaw: { ...entry, truncated: true, reason: "oversized" },
  };
  return { saved, clipped };
}

it.each([
  ["automatic", 1],
  ["automatic after a failed refresh", 3],
  ["automatic after a superseding refresh", 4],
  ["Retry", 2],
  ["Retry after a failed refresh", 3],
  ["Retry across a failed refresh", 4],
  ["Retry across a timeout", 4],
  ["Retry across a superseding refresh", 5],
] as const)(
  "keeps Details and branches available during a resumed saved message read (%s)",
  async (mode, count) => {
    const { saved, clipped } = savedMessageFixture();
    const pending = Promise.withResolvers<ChatHistoryResult>();
    const retired = Promise.withResolvers<ChatHistoryResult>();
    const lookup = vi.fn<(signal?: AbortSignal) => Promise<ChatHistoryResult>>(
      () => pending.promise,
    );
    const interrupted = mode === "Retry across a failed refresh";
    const superseding = mode.endsWith("a superseding refresh");
    const automaticRefresh = mode.startsWith("automatic after");
    const selected =
      mode === "Retry across a timeout" || mode === "Retry across a superseding refresh";
    const failedRefresh =
      automaticRefresh || selected || interrupted || mode === "Retry after a failed refresh";
    if (automaticRefresh) {
      lookup.mockReturnValueOnce(retired.promise);
    } else if (mode !== "automatic") {
      lookup.mockRejectedValueOnce(
        new GatewayRequestError({ code: "UNAVAILABLE", message: "Try again", retryable: true }),
      );
    }
    if (failedRefresh) {
      lookup.mockReturnValueOnce(retired.promise);
    }
    if (superseding) {
      lookup.mockReturnValueOnce(retired.promise);
    }
    if (interrupted) {
      lookup.mockRejectedValueOnce(
        new GatewayRequestError({ code: "INVALID_REQUEST", message: "Refresh failed" }),
      );
    }
    lookup.mockReturnValueOnce(retired.promise);
    const client = createTestGatewayClient((method, _params, options) => {
      if (method === "chat.startup") {
        return { sessionId: "current", messages: [clipped], boundedTail: true };
      }
      if (method === "models.list") {
        return { models: [] };
      }
      if (method === "sessions.list") {
        return sessionsResult([]);
      }
      return method === "chat.history" ? lookup(options?.signal) : {};
    });
    const { pane, state } = createTestChatPane({ client });
    try {
      await loadChatHistory(state, { startup: true, deferBranches: true });
      const retry = () => {
        const row = state.chatMessages[0];
        assert(pendingTailEntry(row));
        const action = tailEntryRetries.get(row);
        assert(action);
        action.onRetryFullMessage();
      };
      if (mode !== "automatic") {
        if (automaticRefresh) {
          await vi.waitFor(() => expect(lookup).toHaveBeenCalledOnce());
        } else {
          await vi.waitFor(() => expect(chatHistoryRequests(state).historyRead).toBeUndefined());
        }
        if (failedRefresh) {
          if (interrupted || selected) {
            retry();
          }
          if (!interrupted) {
            useFakeClock();
          }
          const previous = lookup.mock.calls.at(-1)?.[0];
          const refresh = () => loadChatHistory(state, { fresh: true, deferBranches: true });
          const first = refresh();
          if (superseding) {
            await vi.advanceTimersByTimeAsync(0);
          }
          const latest = superseding ? refresh() : first;
          if (!interrupted) {
            await vi.advanceTimersByTimeAsync(superseding ? 120_000 : 60_000);
          }
          await latest;
          if (interrupted || selected) {
            expect(previous?.aborted).toBe(true);
          }
        }
        if (!automaticRefresh && !selected) {
          retry();
        }
      }
      await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(count));
      await loadChatBranches(state);
      expect(state.sessions.listBranches).toHaveBeenCalledOnce();
      invalidateChatBranches(state);
      const signal = lookup.mock.calls.at(-1)?.[0];
      expect(signal?.aborted).toBe(false);
      pane.presented = false;
      expect.soft(signal?.aborted).toBe(true);
      const resumed = vi.spyOn(client, "request");
      pane.presented = true;
      await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(count + 1));
      expect(resumed.mock.calls.find(([method]) => method === "chat.history")?.[1]).toMatchObject({
        messageId: "entry-1",
        limit: 1,
      });
      expect(pane.transcriptReady).toBe(true);
      expect.soft(pane.deferredSessionHydration).toBeNull();
      expect.soft(state.sessions.listBranches).toHaveBeenCalledTimes(2);
    } finally {
      retired.resolve({ sessionId: "current", messages: [{ ...saved, content: "Stale" }] });
      pending.resolve({ sessionId: "current", messages: [saved] });
    }
    await vi.waitFor(() => expect(state.chatMessages).toEqual([saved]));
  },
);

it.each([
  ["chat.history", false],
  ["chat.message.get", false],
  ["chat.history", true],
  ["chat.message.get", true],
] as const)(
  "keeps a saved prompt retryable when a new turn starts during %s (resumed: %s)",
  async (method, resumed) => {
    const { saved, clipped } = savedMessageFixture();
    const sessionId = "current";
    const sessionInfo = {
      key: "agent:main:current",
      sessionId,
      kind: "direct",
      activeLeafEntryId: "entry-1",
    };
    const opening = { sessionId, sessionInfo, messages: [clipped] };
    const prompt = { ...saved, content: "p".repeat(10_240) };
    const stalled = Promise.withResolvers<unknown>();
    const lookup = vi.fn<(method: string, params: unknown) => unknown>();
    if (resumed) {
      lookup.mockReturnValueOnce(stalled.promise);
    }
    if (method === "chat.message.get") {
      lookup.mockReturnValueOnce(opening);
    }
    lookup
      .mockReturnValueOnce(stalled.promise)
      .mockReturnValueOnce({
        ...opening,
        sessionInfo: { ...sessionInfo, activeLeafEntryId: "entry-2" },
      })
      .mockReturnValueOnce({ ok: true, messages: [prompt] });
    const client = createTestGatewayClient((name, params) =>
      name === "chat.startup"
        ? {
            ...opening,
            boundedTail: true,
            deltaCursor: "opening",
            pendingInputs: { items: [], total: 0, queuedCount: 0 },
          }
        : lookup(name, params),
    );
    const { state } = createTestChatPane({ client });
    await loadChatHistory(state, { startup: true, deferBranches: true });
    if (resumed) {
      await vi.waitFor(() => expect(lookup).toHaveBeenCalledOnce());
      retireChatHistoryRead(state, true);
      expect(resumePendingChatHistoryLoad(state)).toBeDefined();
    }
    await vi.waitFor(() =>
      expect(lookup.mock.calls.slice(resumed ? 1 : 0).at(-1)?.[0]).toBe(method),
    );
    const message = {
      role: "user",
      content: "Next turn",
      __openclaw: { id: "entry-2", seq: 2, idempotencyKey: "next:user" },
    };
    state.chatRunId = "next";
    handlePageGatewayEvent(state, {
      type: "event",
      event: "session.message",
      payload: {
        sessionKey: state.sessionKey,
        sessionId,
        hasActiveRun: true,
        activeRunIds: ["next"],
        messageId: "entry-2",
        messageSeq: 2,
        message,
      },
    });
    stalled.resolve({ ...opening, ok: true, messages: [{ ...saved, content: "stale" }] });
    expect(state.chatDisplayedLeafEntryId).toBe("entry-2");
    await vi.waitFor(() => expect(chatHistoryRequests(state).historyRead).toBeUndefined());
    expect(state.chatMessages).toMatchObject([clipped, message]);
    const row = state.chatMessages[0];
    assert(pendingTailEntry(row));
    const retry = tailEntryRetries.get(row);
    assert(retry);
    expect(retry.retryLabel()).toBe("Retry #1");
    retry.onRetryFullMessage();
    await vi.waitFor(() => expect(state.chatMessages).toMatchObject([prompt, message]));
    expect(lookup.mock.calls.slice(-2)).toMatchObject([
      ["chat.history", { sessionId, messageId: "entry-1", limit: 1 }],
      ["chat.message.get", { sessionId, messageId: "entry-1", asHistory: true }],
    ]);
  },
);

it("restores message Retry when a timed-out refresh interrupts an automatic lookup", async () => {
  const { saved, clipped } = savedMessageFixture();
  const stalled = Promise.withResolvers<ChatHistoryResult>();
  const read = vi
    .fn<(params: unknown, signal?: AbortSignal) => Promise<ChatHistoryResult>>()
    .mockReturnValueOnce(stalled.promise)
    .mockReturnValueOnce(stalled.promise)
    .mockRejectedValueOnce(
      new GatewayRequestError({ code: "UNAVAILABLE", message: "Busy", retryable: true }),
    )
    .mockResolvedValue({ sessionId: "current", messages: [saved] });
  const client = createTestGatewayClient((method, params, options) =>
    method === "chat.startup"
      ? { sessionId: "current", messages: [clipped], boundedTail: true }
      : method === "chat.history"
        ? read(params, options?.signal)
        : {},
  );
  const { state } = createTestChatPane({ client });
  await loadChatHistory(state, { startup: true, deferBranches: true });
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
  useFakeClock();
  const refresh = loadChatHistory(state, { fresh: true, deferBranches: true });
  await vi.advanceTimersByTimeAsync(60_000);
  await refresh;
  expect(read.mock.calls[0]?.[1]?.aborted).toBe(true);
  expect(chatHistoryRequests(state).historyLoad).toMatchObject({
    phase: "failed",
    retryable: true,
  });
  stalled.resolve({ sessionId: "current", messages: [{ ...saved, content: "Stale" }] });
  await vi.advanceTimersByTimeAsync(1);
  const row = state.chatMessages[0];
  assert(pendingTailEntry(row));
  const action = tailEntryRetries.get(row);
  assert(action);
  action.onRetryFullMessage();
  await vi.waitFor(() => expect(state.chatMessages).toEqual([saved]));
  const lookup = { sessionId: "current", messageId: "entry-1", limit: 1 };
  expect(read.mock.calls.map(([params]) => params)).toMatchObject([
    lookup,
    expect.not.objectContaining({ messageId: "entry-1" }),
    lookup,
    lookup,
  ]);
});

it.each(["wheel", "keyboard", "touch"] as const)("pages a bounded tail on %s", async (input) => {
  const { pane, state, thread, request, evaluate, setHeight } = setup();
  const pagination = { hasMore: true, olderCursor: "older-2", boundedTail: true } as const;
  applyChatCacheSnapshot(state, { messages: state.chatMessages, sessionId: "current", pagination });
  chatHistoryRequests(state).compactOpeningSessionKey = state.sessionKey;
  vi.spyOn(pane.transcript, "hasMessageRows", "get").mockReturnValue(true);
  expect(pane.evaluateHistoryEdge(true)).toBeFalsy();
  setHeight(450);
  await evaluate();
  expect(request).not.toHaveBeenCalled();
  request.mockResolvedValueOnce({ ...page(2, 1, false), sessionId: "current" });
  const touch = (y: number) => ({ touches: [contact(1, thread, 0, y)] });
  const events = {
    wheel: [new WheelEvent("wheel", { deltaY: -10 })],
    keyboard: [new KeyboardEvent("keydown", { key: "PageUp" })],
    touch: [new TouchEvent("touchstart", touch(100)), new TouchEvent("touchmove", touch(112))],
  };
  for (const event of events[input]) {
    thread.addEventListener(event.type, pane.handleTranscriptHistoryIntent.bind(pane));
    thread.dispatchEvent(event);
  }
  expect(request.mock.calls[0]?.[1]).toMatchObject({ cursor: "older-2" });
  await pane.loadOlderMessages();
  expect(request).toHaveBeenCalledOnce();
});

it("waits until the reader comes near the start of the loaded history", async () => {
  const { pane, thread, request, setHeight } = setup();
  thread.scrollTop = 1_201;
  setHeight(9000);
  pane.historyReaderIntent = true;
  pane.evaluateHistoryEdge();
  expect(request).not.toHaveBeenCalled();
  thread.scrollTop -= 1;
  pane.evaluateHistoryEdge();
  expect(request).toHaveBeenCalledOnce();
  await pane.loadOlderMessages();
});

it("fills one page until reopened, without filling the prefetch margin", async () => {
  const { evaluate, pane, state, request, setHeight } = setup();
  for (let index = 0; index < 5; index += 1) {
    await evaluate();
  }
  expect(state.chatMessages.map(nativeHistorySeq)).toEqual([-2, 3, 4]);
  for (const height of [900, 1800]) {
    setHeight(height);
    await evaluate();
    expect(state.chatMessages.map(nativeHistorySeq)).toEqual([-2, 3, 4]);
  }
  expect(request.mock.calls.map(([, params]) => params.cursor)).toEqual(["older-2"]);
  expect(pane.stagedOlder).toMatchObject({ page: null, load: null });
  pane.resetOlderMessagesViewport();
  setHeight(400);
  await evaluate();
  expect(request.mock.calls.map(([, params]) => params.cursor)).toEqual(["older-2", "older-3"]);
});

it("checks the fill after a pane commit in the layout frame", async () => {
  const { pane, request } = setup();
  pane.reconcileHistoryAfterRender();
  // Reading the transcript size during the commit would force a layout.
  expect(request).not.toHaveBeenCalled();
  await new Promise(requestAnimationFrame);
  expect(request).toHaveBeenCalledOnce();
  await pane.loadOlderMessages();
});

it.each(["isPositionSettled", "visuallyPresented", "presented", "visibilityState"] as const)(
  "does not fill when %s blocks it",
  async (key) => {
    const { pane, request, evaluate } = setup();
    if (key === "visibilityState") {
      vi.spyOn(document, key, "get").mockReturnValue("hidden");
    } else if (key === "visuallyPresented") {
      pane.visuallyPresented = false;
    } else if (key === "presented") {
      vi.spyOn(pane, key, "get").mockReturnValue(false);
    } else {
      vi.spyOn(pane.transcript, key, "get").mockReturnValue(false);
    }
    await evaluate();
    expect(request).not.toHaveBeenCalled();
  },
);

it.each(["failure", "exhaustion"] as const)("stops automatic fills after %s", async (outcome) => {
  const { evaluate, pane, request } = setup();
  if (outcome === "failure") {
    request.mockRejectedValue(new Error("history unavailable"));
  } else {
    request.mockResolvedValue(page(1, 3, false));
  }
  await evaluate();
  await evaluate();
  expect(request).toHaveBeenCalledOnce();
  if (outcome === "failure") {
    expect(pane.historyAutoLoadBlocked).toBe(true);
  }
});

it("pages only when a vertical pull reaches the transcript", async () => {
  const { pane, thread, request, setHeight } = setup();
  setHeight(2000);
  thread.scrollTop = 1_400;
  const output = thread.appendChild(document.createElement("pre"));
  output.style.overflowY = "auto";
  Object.defineProperties(output, { clientHeight: { value: 100 }, scrollHeight: { value: 400 } });
  for (const type of ["touchstart", "touchmove"]) {
    thread.addEventListener(type, (event) => pane.handleTranscriptHistoryIntent(event));
  }
  const swipe = (clientX: number) => {
    const start = contact(1, output, 200, 100);
    output.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, touches: [start] }));
    const end = contact(1, output, clientX, 112);
    output.dispatchEvent(new TouchEvent("touchmove", { bubbles: true, touches: [end] }));
  };
  swipe(85);
  output.scrollTop = 100;
  swipe(200);
  expect(request).not.toHaveBeenCalled();
  output.scrollTop = 0;
  swipe(200);
  expect(request.mock.calls[0]?.[1]).toMatchObject({ cursor: "older-2" });
  expect(pane.history.loadingOlder).toBe(false);
  thread.scrollTop = 1_200;
  pane.evaluateHistoryEdge();
  await pane.loadOlderMessages();
});

it("reveals the opening on a fill timeout and leaves the earlier page retryable", async () => {
  vi.useFakeTimers();
  try {
    const request =
      vi.fn<
        (
          method: string,
          params: { limit: number },
          options: { signal: AbortSignal },
        ) => Promise<ChatHistoryResult>
      >();
    request.mockImplementationOnce(
      (_method, _params, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("History read aborted")), {
            once: true,
          });
        }),
    );
    const { pane, state, thread } = createNativeShowEarlierPane(request);
    chatHistoryRequests(state).compactOpeningSessionKey = state.sessionKey;
    vi.spyOn(pane.transcript, "hasMessageRows", "get").mockReturnValue(true);
    vi.spyOn(pane.transcript, "isPositionSettled", "get").mockReturnValue(false);
    Object.defineProperty(thread, "scrollHeight", { value: thread.clientHeight });
    expect(pane.evaluateHistoryEdge(true)).toBe(true);
    expect(pane.evaluateHistoryEdge(true)).toBe(true);
    expect(request).toHaveBeenCalledOnce();
    const filling = pane.loadOlderMessages(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await filling).toBe(false);
    expect(pane.evaluateHistoryEdge(true)).toBe(false);
    expect(state.chatMessages.map(nativeHistorySeq)).toEqual([3, 4]);
    expect(pane.history.olderError?.message).toBeTruthy();
    request.mockResolvedValueOnce(page(1, 3, false));
    expect(await pane.loadOlderMessages(false)).toBe(true);
    expect(request.mock.calls.map(([, p]) => p.limit)).toEqual([16, 1000]);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["arrival", "admission", "four flights", "late arrival", "takeover", "silence"] as const)(
  "reveals a slow compact opening without waiting for its fill: %s",
  async (outcome) => {
    vi.useFakeTimers();
    const opening = Promise.withResolvers<ChatHistoryResult>();
    const older = Promise.withResolvers<ChatHistoryResult>();
    const request = vi
      .fn<
        (
          method: string,
          params: { limit: number },
          options: { signal: AbortSignal },
        ) => Promise<ChatHistoryResult>
      >()
      .mockReturnValueOnce(opening.promise)
      .mockImplementationOnce((_method, _params, { signal }) => {
        if (outcome !== "takeover") {
          signal.addEventListener("abort", () => older.reject(signal.reason), { once: true });
        }
        return older.promise;
      });
    const { pane, state, thread } = createNativeShowEarlierPane(request);
    try {
      state.currentSessionId = null;
      state.chatMessages = [];
      const admission = Promise.withResolvers<boolean>();
      if (outcome === "admission") {
        chatHistoryRequests(state).subscriptionReady = admission.promise;
      }
      const load = loadChatHistory(state, { startup: true, deferBranches: true });
      await vi.advanceTimersByTimeAsync(2_400);
      if (outcome === "admission") {
        expect(request).not.toHaveBeenCalled();
        admission.resolve(true);
      }
      opening.resolve({
        messages: [nativeHistoryMessage(3), nativeHistoryMessage(4)],
        sessionId: "current",
        hasMore: true,
        olderCursor: "older-2",
      });
      await load;
      vi.spyOn(pane.transcript, "hasMessageRows", "get").mockReturnValue(true);
      vi.spyOn(pane.transcript, "isPositionSettled", "get").mockReturnValue(false);
      Object.defineProperty(thread, "scrollHeight", { value: thread.clientHeight });
      expect(pane.evaluateHistoryEdge(true)).toBe(false);
      expect(pane.evaluateHistoryEdge(true)).toBe(false);
      const filling = pane.loadOlderMessages(false);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(request.mock.calls.map(([, p]) => p.limit)).toEqual([8, 16]);
      expect(pane.history.loadingOlder).toBe(false);
      expect(pane.history.olderError).toBeNull();
      expect(state.chatMessages.map(nativeHistorySeq)).toEqual([3, 4]);
      if (outcome === "takeover") {
        request.mockResolvedValueOnce({ ...page(1, 3, false), sessionId: "current" });
        expect(await pane.loadOlderMessages()).toBe(true);
        expect(request.mock.calls.map(([, p]) => p.limit)).toEqual([8, 16, 200]);
        expect(request.mock.calls[1]?.[2].signal.aborted).toBe(true);
      }
      if (outcome === "silence") {
        await vi.advanceTimersByTimeAsync(15_999);
        expect(pane.history.olderError).toBeNull();
        expect(request.mock.calls[1]?.[2].signal.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(await filling).toBe(false);
        expect(request.mock.calls[1]?.[2].signal.aborted).toBe(true);
        expect(pane.history.olderError?.message).toBeTruthy();
        expect(state.chatMessages.map(nativeHistorySeq)).toEqual([3, 4]);
      } else {
        const arrival =
          outcome === "late arrival" ? 14_400 : outcome === "four flights" ? 9_600 : 4_800;
        await vi.advanceTimersByTimeAsync(arrival - 2_000);
        expect(pane.history.olderError).toBeNull();
        older.resolve({ ...page(2, 3, false), sessionId: "current" });
        expect(await filling).toBe(outcome !== "takeover");
        expect(state.chatMessages.map(nativeHistorySeq)).toEqual([
          outcome === "takeover" ? 1 : 2,
          3,
          4,
        ]);
      }
      expect(request).toHaveBeenCalledTimes(outcome === "takeover" ? 3 : 2);
    } finally {
      pane.resetOlderMessagesViewport();
      vi.useRealTimers();
    }
  },
);

it.each(["arrival", "takeover", "silence", "waiting reader"] as const)(
  "keeps a slow fill alive after a fast compact opening: %s",
  async (outcome) => {
    vi.useFakeTimers();
    const older = Promise.withResolvers<ChatHistoryResult>();
    const request = vi
      .fn<
        (
          method: string,
          params: { limit: number },
          options: { signal: AbortSignal },
        ) => Promise<ChatHistoryResult>
      >()
      .mockResolvedValueOnce({
        messages: [nativeHistoryMessage(3), nativeHistoryMessage(4)],
        sessionId: "current",
        hasMore: true,
        olderCursor: "older-2",
      })
      .mockImplementationOnce((_method, _params, { signal }) => {
        if (outcome !== "takeover") {
          signal.addEventListener("abort", () => older.reject(signal.reason), { once: true });
        }
        return older.promise;
      });
    const { pane, state, thread } = createNativeShowEarlierPane(request);
    try {
      state.currentSessionId = null;
      state.chatMessages = [];
      await loadChatHistory(state, { startup: true, deferBranches: true });
      vi.spyOn(pane.transcript, "hasMessageRows", "get").mockReturnValue(true);
      vi.spyOn(pane.transcript, "isPositionSettled", "get").mockReturnValue(false);
      Object.defineProperty(thread, "scrollHeight", { value: thread.clientHeight });
      expect(pane.evaluateHistoryEdge(true)).toBe(true);
      const waiting = outcome === "waiting reader" ? pane.loadOlderMessages() : undefined;
      expect(request.mock.calls.map(([, p]) => p.limit)).toEqual([8, 16]);
      const signal = request.mock.calls[1]![2].signal;
      await vi.advanceTimersByTimeAsync(2_000);
      expect(signal.aborted).toBe(false);
      expect(pane.evaluateHistoryEdge(true)).toBe(false);
      expect(pane.history.loadingOlder).toBe(false);
      if (waiting) {
        expect(await waiting).toBe(false);
        expect(pane.history.olderError?.message).toBeTruthy();
      } else {
        expect(pane.history.olderError).toBeNull();
      }
      if (outcome === "silence") {
        await vi.advanceTimersByTimeAsync(15_999);
        expect(signal.aborted).toBe(false);
        expect(pane.history.olderError).toBeNull();
        await vi.advanceTimersByTimeAsync(1);
        expect(signal.aborted).toBe(true);
        expect(pane.history.olderError?.message).toBeTruthy();
        expect(state.chatMessages.map(nativeHistorySeq)).toEqual([3, 4]);
        return;
      }
      if (outcome === "takeover") {
        request.mockResolvedValueOnce({ ...page(1, 3, false), sessionId: "current" });
        expect(await pane.loadOlderMessages()).toBe(true);
        expect(signal.aborted).toBe(true);
      }
      await vi.advanceTimersByTimeAsync(12_400);
      expect(signal.aborted).toBe(outcome === "takeover");
      older.resolve({ ...page(2, 3, false), sessionId: "current" });
      await vi.advanceTimersByTimeAsync(0);
      await vi.waitFor(() => {
        expect(state.chatMessages.map(nativeHistorySeq)).toEqual([
          outcome === "takeover" ? 1 : 2,
          3,
          4,
        ]);
      });
      expect(pane.history.olderError).toBeNull();
      expect(request).toHaveBeenCalledTimes(outcome === "takeover" ? 3 : 2);
    } finally {
      pane.resetOlderMessagesViewport();
      vi.useRealTimers();
    }
  },
);

it("reopens a trimmed cache boundary before its single automatic fill", async () => {
  const { pane, state, request, evaluate } = setup();
  state.currentSessionId = "current";
  state.chatMessages[0] = { ...nativeHistoryMessage(3), __openclaw: { id: "source-3", seq: 3 } };
  state.chatHistoryPagination = { hasMore: true, needsBoundary: true, totalMessages: 4 };
  request
    .mockResolvedValueOnce({
      messages: [state.chatMessages[0]],
      sessionId: "current",
      hasMore: true,
      olderCursor: "older-2",
    })
    .mockResolvedValueOnce({ ...page(1, 3), sessionId: "current" });
  await evaluate();
  await evaluate();
  expect(state.chatMessages.map(nativeHistorySeq)).toEqual([1, 3, 4]);
  expect(request.mock.calls.map(([, params]) => params)).toMatchObject([
    { messageId: "source-3", sessionId: "current", limit: 1 },
    { cursor: "older-2", limit: 1000 },
  ]);
  expect(pane.stagedOlder).toMatchObject({ page: null, load: null });
});

it.each([
  { cold: false, height: 501 },
  { cold: true, height: 501 },
  { cold: true, height: 400 },
])(
  "fills a short opening once and otherwise waits for reader intent (cold $cold, height $height)",
  async ({ cold, height }) => {
    const { pane, state, thread, request, setHeight, evaluate } = setup();
    const pagination = { hasMore: true as const, olderCursor: "older-2", totalMessages: 4 };
    if (cold) {
      state.currentSessionId = null;
      state.chatMessages = [];
      request.mockResolvedValueOnce({
        ...pagination,
        messages: [nativeHistoryMessage(3), nativeHistoryMessage(4)],
        sessionId: "current",
      });
      await loadChatHistory(state, { startup: true, deferBranches: true });
      expect(request.mock.calls[0]?.[1]).toMatchObject({ limit: 8 });
      vi.spyOn(pane.transcript, "hasMessageRows", "get").mockReturnValue(true);
      request.mockClear();
    } else {
      state.chatHistoryPagination = { ...pagination };
    }
    request.mockResolvedValue({
      ...page(1, 3, false),
      sessionId: state.currentSessionId ?? undefined,
    });
    setHeight(height);
    vi.useFakeTimers();
    try {
      await evaluate();
      if (height <= thread.clientHeight) {
        expect(request.mock.calls.map(([, params]) => params)).toMatchObject([
          { cursor: "older-2", limit: 16, maxBytes: 256 * 1024, toolResultMaxChars: 512 },
        ]);
        await evaluate();
        expect(request).toHaveBeenCalledOnce();
        return;
      }
      expect(request).not.toHaveBeenCalled();
      expect(state.chatHistoryPagination).toEqual(pagination);
      thread.addEventListener("wheel", (event) => pane.handleTranscriptHistoryIntent(event));
      thread.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, shiftKey: true }));
      expect(request).not.toHaveBeenCalled();
      thread.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 }));
      expect(request).toHaveBeenCalledOnce();
      await pane.loadOlderMessages();
      expect(request).toHaveBeenCalledOnce();
      expect(request.mock.calls[0]?.[1]).toMatchObject({ cursor: "older-2" });
    } finally {
      pane.resetOlderMessagesViewport();
      vi.useRealTimers();
    }
  },
);
