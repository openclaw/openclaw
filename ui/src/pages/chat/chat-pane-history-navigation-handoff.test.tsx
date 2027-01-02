/* @vitest-environment jsdom */
/* @vitest-environment-options {"url":"http://example.test/"} */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { loadChatHistory } from "./chat-history.ts";
import {
  createNativeShowEarlierPane,
  nativeHistoryMessage,
  nativeHistorySeq,
} from "./chat-pane-history.test-support.ts";
import { getPaneTestRuntime } from "./chat-pane.test-support.ts";
import { ChatHistoryBoundary } from "./components/chat-history-boundary.tsx";

const targetId = "navigation-target";
const target = { ...nativeHistoryMessage(1), __openclaw: { id: targetId, seq: 1 } };
const page = (
  messages: unknown[],
  olderCursor?: string,
  totalMessages?: number,
): ChatHistoryResult => ({
  messages,
  sessionId: "current",
  hasMore: Boolean(olderCursor),
  ...(olderCursor ? { olderCursor } : {}),
  ...(totalMessages ? { totalMessages } : {}),
});

let initialStyle: string | null;
beforeEach(() => {
  initialStyle = document.documentElement.getAttribute("style");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
  if (initialStyle === null) {
    document.documentElement.removeAttribute("style");
  } else {
    document.documentElement.setAttribute("style", initialStyle);
  }
});

function navigationPane(request: ReturnType<typeof vi.fn>, firstSeq = 3) {
  const { pane, state, thread } = createNativeShowEarlierPane(request, firstSeq);
  const runtime = getPaneTestRuntime(pane);
  pane.active = true;
  const reveal = vi.spyOn(pane.transcript, "revealMessage").mockReturnValue(true);
  vi.spyOn(runtime, "awaitDomCommit").mockResolvedValue(true);
  runtime.context = {
    ...runtime.context,
    replace: (_tab, options) => {
      const route = new URL(window.location.href);
      route.search = options?.search ?? route.search;
      window.history.replaceState(null, "", route);
      runtime.routeMessageId = route.searchParams.get("message") ?? undefined;
    },
  };
  const open = () => {
    const route = new URL(window.location.href);
    route.searchParams.set("message", targetId);
    route.searchParams.set("transcript", "current");
    window.history.replaceState(null, "", route);
    runtime.routeMessageId = targetId;
    return runtime.openReplyMessage(targetId, route);
  };
  const checkTarget = (pending: boolean) => {
    const params = new URL(window.location.href).searchParams;
    expect(params.get("message")).toBe(pending ? targetId : null);
    expect(params.get("transcript")).toBe(pending ? "current" : null);
    expect(state.lastError).toBeNull();
    if (pending) {
      expect(runtime.replyNavigationId).toBe(targetId);
      expect(reveal).not.toHaveBeenCalled();
    } else {
      expect(reveal).toHaveBeenCalledExactlyOnceWith(targetId);
      expect(pane.history.olderError).toBeNull();
      expect(pane.history.loadingOlder).toBe(false);
    }
  };
  return { pane, state, thread, runtime, open, checkTarget };
}

it("follows an upward successor when the deep link itself starts the retired staged page", async () => {
  const layout = Promise.withResolvers<void>();
  const schedulerYield = vi.fn(() => layout.promise);
  const successor = Promise.withResolvers<ChatHistoryResult>();
  const request = vi
    .fn()
    .mockResolvedValueOnce(
      page([nativeHistoryMessage(1_001), nativeHistoryMessage(1_002)], "staged", 1_004),
    )
    .mockResolvedValueOnce(
      page(
        [target, ...Array.from({ length: 999 }, (_, i) => nativeHistoryMessage(i + 2))],
        undefined,
        1_004,
      ),
    )
    .mockResolvedValueOnce(
      page([nativeHistoryMessage(2_003), nativeHistoryMessage(2_004)], "replacement", 2_004),
    )
    .mockReturnValueOnce(successor.promise);
  const { pane, state, open, checkTarget } = navigationPane(request, 1_003);
  state.currentSessionId = "current";
  try {
    await pane.loadOlderMessages();
    await vi.waitFor(() => expect(pane.stagedOlder.page).not.toBeNull());
    vi.useFakeTimers();
    vi.stubGlobal("chrome", {});
    vi.stubGlobal("scheduler", { yield: schedulerYield });
    vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const navigation = open();
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(20);
    expect(schedulerYield).toHaveBeenCalledOnce();
    expect(pane.history.loadingOlder).toBe(false);
    checkTarget(true);
    await loadChatHistory(state, { deferBranches: true });
    expect(pane.history.olderError?.retryMessage).toBe(true);
    pane.handleTranscriptHistoryIntent(new KeyboardEvent("keydown", { key: "Home" }));
    expect(request).toHaveBeenCalledTimes(4);
    expect(request.mock.calls[3]?.[1]).toMatchObject({ cursor: "replacement" });
    expect(pane.history.olderError).toBeNull();
    layout.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(pane.history.loadingOlder).toBe(true);
    expect(state.chatMessages.map(nativeHistorySeq)).toEqual([2_003, 2_004]);
    checkTarget(true);
    successor.resolve(page([target]));
    await vi.advanceTimersByTimeAsync(20);
    await navigation;
    checkTarget(false);
    expect(state.chatMessages.map(nativeHistorySeq)).toEqual([1, 2_003, 2_004]);
    expect(request).toHaveBeenCalledTimes(4);
  } finally {
    layout.resolve();
    successor.resolve(page([]));
    pane.resetOlderMessagesViewport();
  }
});

it("retries a pending link on upward intent after the old read has settled", async () => {
  const first = Promise.withResolvers<ChatHistoryResult>();
  const request = vi
    .fn()
    .mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce(page([nativeHistoryMessage(101), nativeHistoryMessage(102)], "next"))
    .mockResolvedValueOnce(page([target]));
  const { pane, state, open, checkTarget } = navigationPane(request);
  state.currentSessionId = "current";
  try {
    const loading = pane.loadOlderMessages();
    const navigation = open();
    await vi.dynamicImportSettled();
    checkTarget(true);
    await loadChatHistory(state, { deferBranches: true });
    first.resolve(page([nativeHistoryMessage(2)]));
    expect(await loading).toBe(false);
    await navigation;
    expect(pane.history.olderError?.retryMessage).toBe(true);
    expect(new URL(window.location.href).searchParams.get("message")).toBe(targetId);
    pane.handleTranscriptHistoryIntent(new KeyboardEvent("keydown", { key: "Home" }));
    await vi.dynamicImportSettled();
    expect(request).toHaveBeenCalledTimes(3);
    expect(request.mock.calls[2]?.[1]).toMatchObject({ cursor: "next" });
    expect(state.chatMessages.map(nativeHistorySeq)).toEqual([1, 101, 102]);
    checkTarget(false);
  } finally {
    first.resolve(page([]));
    pane.resetOlderMessagesViewport();
  }
});

it("releases a search joining a slow compact opening without canceling its page", async () => {
  vi.useFakeTimers();
  const opening = Promise.withResolvers<ChatHistoryResult>();
  const fill = Promise.withResolvers<ChatHistoryResult>();
  const request = vi.fn().mockReturnValueOnce(opening.promise).mockReturnValueOnce(fill.promise);
  const { pane, state, thread, runtime } = navigationPane(request);
  try {
    state.currentSessionId = null;
    state.chatMessages = [];
    const load = loadChatHistory(state, { startup: true, deferBranches: true });
    await vi.advanceTimersByTimeAsync(2_400);
    opening.resolve(page([nativeHistoryMessage(3), nativeHistoryMessage(4)], "older-2"));
    await load;
    vi.spyOn(pane.transcript, "hasMessageRows", "get").mockReturnValue(true);
    Object.defineProperty(thread, "scrollHeight", { value: thread.clientHeight });
    expect(pane.evaluateHistoryEdge(true)).toBe(false);
    const settled = vi.fn();
    const search =
      runtime.render().sessionChat!.historyPagination!.onSearchEarlier!().then(settled);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(pane.history.loadingOlder).toBe(false);
    expect(request.mock.calls[1]?.[2].signal.aborted).toBe(false);
    expect(settled).toHaveBeenCalledExactlyOnceWith(false);
    await search;
    fill.resolve(page([target]));
    await vi.dynamicImportSettled();
    expect(state.chatMessages.map(nativeHistorySeq)).toEqual([1, 3, 4]);
    expect(pane.history.olderError).toBeNull();
    expect(request).toHaveBeenCalledTimes(2);
  } finally {
    opening.resolve(page([]));
    fill.resolve(page([]));
    pane.resetOlderMessagesViewport();
  }
});

it.each(["retry", "wait", "late navigation"] as const)(
  "handles a deep link at compact soft release: %s",
  async (action) => {
    vi.useFakeTimers();
    const fill = Promise.withResolvers<ChatHistoryResult>();
    const successor = Promise.withResolvers<ChatHistoryResult>();
    const request = vi
      .fn<
        (
          method: string,
          params: { limit: number },
          options: { signal: AbortSignal },
        ) => Promise<ChatHistoryResult>
      >()
      .mockResolvedValueOnce(page([nativeHistoryMessage(3), nativeHistoryMessage(4)], "older-2"))
      .mockReturnValueOnce(fill.promise)
      .mockReturnValueOnce(successor.promise);
    const { pane, state, thread, runtime, open, checkTarget } = navigationPane(request);
    try {
      state.currentSessionId = null;
      state.chatMessages = [];
      await loadChatHistory(state, { startup: true, deferBranches: true });
      vi.spyOn(pane.transcript, "hasMessageRows", "get").mockReturnValue(true);
      Object.defineProperty(thread, "scrollHeight", { value: thread.clientHeight });
      expect(pane.evaluateHistoryEdge(true)).toBe(true);
      const search = runtime.render().sessionChat!.historyPagination!.onSearchEarlier!();
      const early = action === "late navigation" ? undefined : open();
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await search).toBe(false);
      expect(pane.history.loadingOlder).toBe(false);
      expect(pane.history.olderError?.retryMessage).toBe(true);
      const signal = request.mock.calls[1]![2].signal;
      expect(signal.aborted).toBe(false);
      const navigation = early ?? open();
      await vi.dynamicImportSettled();
      checkTarget(true);
      expect(request.mock.calls.map(([, p]) => p.limit)).toEqual([8, 16]);
      if (action === "retry") {
        const boundary = mountSolid(() => (
          <ChatHistoryBoundary {...runtime.render().sessionChat!.historyPagination!} />
        ));
        boundary.getByRole("button", { name: "Retry earlier messages" }).click();
        await vi.dynamicImportSettled();
        expect(request.mock.calls.map(([, p]) => p.limit)).toEqual([8, 16, 1000]);
        expect(signal.aborted).toBe(true);
        expect(pane.history.loadingOlder).toBe(true);
        expect(pane.history.olderError).toBeNull();
        fill.resolve(page([nativeHistoryMessage(2)]));
        await vi.advanceTimersByTimeAsync(0);
        expect(state.chatMessages.map(nativeHistorySeq)).toEqual([3, 4]);
        checkTarget(true);
        successor.resolve(page([target]));
      } else {
        await vi.advanceTimersByTimeAsync(12_400);
        expect(signal.aborted).toBe(false);
        fill.resolve(page([target]));
      }
      await navigation;
      await vi.dynamicImportSettled();
      checkTarget(false);
      expect(state.chatMessages.map(nativeHistorySeq)).toEqual([1, 3, 4]);
      expect(request).toHaveBeenCalledTimes(action === "retry" ? 3 : 2);
    } finally {
      fill.resolve(page([]));
      successor.resolve(page([]));
      pane.resetOlderMessagesViewport();
    }
  },
);
