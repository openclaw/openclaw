/* @vitest-environment jsdom */

import { afterEach, expect, it, vi } from "vitest";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { chatHistoryRequests } from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import { admitChatHistoryPages } from "./chat-pane-history-packets.runtime.ts";
import {
  createNativeShowEarlierPane,
  nativeHistoryMessage,
  nativeHistorySeq,
  transcriptScrollFact,
} from "./chat-pane-history.test-support.ts";
import { reduceChatSessionProjection } from "./history-merge.ts";
import { contact } from "./test-helpers/chat-transcript-native.tsx";

const page = (seq: number, nextOffset: number, hasMore = true): ChatHistoryResult => ({
  messages: [nativeHistoryMessage(seq)],
  hasMore,
  ...(hasMore ? { olderCursor: `older-${nextOffset}` } : {}),
});

function setup() {
  const request = vi.fn(async (_method: string, { cursor }: { cursor: string }) =>
    page(4 - Number(cursor.replace("older-", "")), Number(cursor.replace("older-", "")) + 1),
  );
  const fixture = createNativeShowEarlierPane(request);
  const { pane, thread } = fixture;
  const loads = vi.spyOn(pane, "loadOlderMessages");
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
      // Boundary autofill can settle without showing a spinner. Join its actual
      // entry promise before delivering the next reader intent.
      const load = loads.mock.results.at(-1);
      if (load?.type === "return") {
        await load.value;
      }
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("reuses the observed scroll offset until a resized viewport reaches the start", async () => {
  const { pane, thread, request, setHeight, evaluate } = setup();
  let observedScrollTop = 1500;
  Object.defineProperty(pane.transcript, "observedScrollTop", {
    configurable: true,
    get: () => observedScrollTop,
  });
  setHeight(2000);
  thread.addEventListener("scroll", () =>
    pane.handleTranscriptScroll(transcriptScrollFact(pane, thread, 0)),
  );
  thread.scrollTop = 1500;
  thread.dispatchEvent(new Event("scroll"));
  const geometry = vi.spyOn(thread, "scrollHeight", "get");

  await evaluate();
  await evaluate();
  expect(request).not.toHaveBeenCalled();
  expect(geometry).not.toHaveBeenCalled();

  setHeight(400);
  observedScrollTop = 0;
  thread.scrollTop = 0;
  expect(pane.transcript.observedScrollTop).toBe(0);
  await evaluate();
  expect(request).toHaveBeenCalledOnce();
  expect(pane.historyReaderIntent).toBe(false);
});

it("fills one page until reopened, without filling the prefetch margin", async () => {
  const { evaluate, pane, state, request, setHeight } = setup();
  for (let index = 0; index < 5; index += 1) {
    await evaluate();
  }
  expect(state.chatMessages.map(nativeHistorySeq)).toEqual([2, 3, 4]);
  for (const height of [900, 1800]) {
    setHeight(height);
    await evaluate();
    expect(state.chatMessages.map(nativeHistorySeq)).toEqual([2, 3, 4]);
  }
  expect(request.mock.calls.map(([, params]) => params.cursor)).toEqual(["older-2"]);
  expect(pane.stagedHistory).toMatchObject({ page: null, load: null });
  pane.resetOlderMessagesViewport();
  setHeight(400);
  await evaluate();
  expect(request.mock.calls.map(([, params]) => params.cursor)).toEqual(["older-2", "older-3"]);
});

it("does not automatically refill a pin-blocked empty recovery window", async () => {
  const { state, request, evaluate, setHeight } = setup();
  const original = nativeHistoryMessage(1);
  const native = {
    ...original,
    content: "n".repeat(200 * 1024),
    __openclaw: { ...original["__openclaw"], id: "source-1" },
  };
  state.currentSessionId = "recovery-session";
  admitChatHistoryPages(state, [{ messages: [native], hasMore: false }], "around");
  reduceChatSessionProjection(state, {
    type: "sendPending",
    runId: "pending",
    message: { role: "user", content: "p".repeat(3_000_000) },
  });
  expect(state.chatHistoryPagination.recoveryMessageId).toBeTruthy();
  setHeight(400);
  await evaluate();
  await evaluate();
  expect(request).not.toHaveBeenCalled();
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
    expect(request.mock.calls.map(([, params]) => params)).toMatchObject([
      { limit: 16, maxBytes: 256 * 1024, toolResultMaxChars: 512 },
      { limit: 80, maxBytes: 256 * 1024, toolResultMaxChars: 2_000 },
    ]);
    for (const [, params] of request.mock.calls) {
      expect(params).not.toHaveProperty("timeoutMs");
    }
  } finally {
    vi.useRealTimers();
  }
});

it.each([false, true])(
  "reopens a trimmed cache boundary before its single automatic fill (compact: %s)",
  async (compact) => {
    const { pane, state, request, evaluate } = setup();
    state.currentSessionId = "current";
    state.chatMessages[0] = { ...nativeHistoryMessage(3), __openclaw: { id: "source-3", seq: 3 } };
    state.chatHistoryPagination = { hasMore: true, needsBoundary: true, totalMessages: 4 };
    if (compact) {
      chatHistoryRequests(state).compactOpeningSessionKey = state.sessionKey;
      vi.spyOn(pane.transcript, "hasMessageRows", "get").mockReturnValue(true);
    }
    request
      .mockResolvedValueOnce({
        messages: [state.chatMessages[0]],
        sessionId: "current",
        historyOrigin: "current",
        hasMore: true,
        olderCursor: "older-2",
      })
      .mockResolvedValueOnce({ ...page(1, 3), sessionId: "current" });
    await evaluate();
    await evaluate();
    expect(state.chatMessages.map(nativeHistorySeq)).toEqual([1, 3, 4]);
    expect(request.mock.calls.map(([, params]) => params)).toMatchObject([
      {
        messageId: "source-3",
        sessionId: "current",
        limit: 1,
        maxBytes: 256 * 1024,
        toolResultMaxChars: compact ? 512 : 2_000,
      },
      {
        cursor: "older-2",
        limit: compact ? 16 : 80,
        maxBytes: 256 * 1024,
        toolResultMaxChars: compact ? 512 : 2_000,
      },
    ]);
    for (const [, params] of request.mock.calls) {
      expect(params).not.toHaveProperty("timeoutMs");
    }
    expect(request).toHaveBeenCalledTimes(2);
    expect(pane.stagedHistory).toMatchObject({ page: null, load: null });
  },
);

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
    const admittedPagination = structuredClone(state.chatHistoryPagination);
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
      expect(state.chatHistoryPagination).toEqual(admittedPagination);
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
