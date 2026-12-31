/* @vitest-environment jsdom */
/* @vitest-environment-options {"url":"http://example.test/"} */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { loadChatHistory } from "./chat-history.ts";
import {
  createNativeShowEarlierPane,
  nativeHistoryMessage,
  nativeHistorySeq,
} from "./chat-pane-history.test-support.ts";
import { getPaneTestRuntime } from "./chat-pane.test-support.ts";

const targetId = "retired-page-target";
const target = { ...nativeHistoryMessage(1), __openclaw: { id: targetId, seq: 1 } };
const page = (
  messages: unknown[],
  olderCursor?: string,
  totalMessages = 1_004,
): ChatHistoryResult => ({
  messages,
  sessionId: "current",
  totalMessages,
  hasMore: Boolean(olderCursor),
  ...(olderCursor ? { olderCursor } : {}),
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

it.each([
  { completion: "pending", action: "upward" },
  { completion: "already committed", action: "upward" },
  { completion: "pending", action: "retry button" },
  { completion: "already committed", action: "retry button" },
] as const)(
  "keeps a retired staged-page navigation attached to its $completion successor via $action",
  async ({ completion, action }) => {
    const layout = Promise.withResolvers<void>();
    const schedulerYield = vi.fn().mockReturnValueOnce(layout.promise).mockResolvedValue(undefined);
    const successor = Promise.withResolvers<ChatHistoryResult>();
    const request = vi
      .fn()
      .mockResolvedValueOnce(
        page([nativeHistoryMessage(1_001), nativeHistoryMessage(1_002)], "staged-page"),
      )
      .mockResolvedValueOnce(
        page([target, ...Array.from({ length: 999 }, (_, i) => nativeHistoryMessage(i + 2))]),
      )
      .mockResolvedValueOnce(
        page([nativeHistoryMessage(2_003), nativeHistoryMessage(2_004)], "replacement-edge", 2_004),
      )
      .mockReturnValueOnce(successor.promise)
      .mockResolvedValueOnce(page([]));
    const { pane, state } = createNativeShowEarlierPane(request, 1_003);
    const runtime = getPaneTestRuntime(pane);
    state.currentSessionId = "current";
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
    try {
      await pane.loadOlderMessages();
      await vi.waitFor(() => expect(pane.stagedOlder.page).not.toBeNull());
      vi.useFakeTimers();
      vi.stubGlobal("chrome", {});
      vi.stubGlobal("scheduler", { yield: schedulerYield });
      vi.spyOn(document, "hidden", "get").mockReturnValue(false);
      const applying = pane.loadOlderMessages();
      await vi.advanceTimersByTimeAsync(20);
      expect(schedulerYield).toHaveBeenCalledOnce();
      expect(pane.history.loadingOlder).toBe(false);
      expect(state.chatMessages.map(nativeHistorySeq)).toEqual([1_001, 1_002, 1_003, 1_004]);
      const route = new URL(window.location.href);
      route.searchParams.set("message", targetId);
      route.searchParams.set("transcript", "current");
      window.history.replaceState(null, "", route);
      runtime.routeMessageId = targetId;
      const navigation = runtime.openReplyMessage(targetId, route);
      await vi.dynamicImportSettled();
      expect(runtime.replyNavigationId).toBe(targetId);
      await loadChatHistory(state, { deferBranches: true });
      expect(state.chatHistoryPagination).toMatchObject({
        hasMore: true,
        olderCursor: "replacement-edge",
      });
      expect(state.chatMessages.map(nativeHistorySeq)).toEqual([2_003, 2_004]);
      expect(pane.history.olderError?.retryMessage).toBe(true);
      expect(runtime.replyNavigationId).toBe(targetId);
      if (action === "upward") {
        pane.handleTranscriptHistoryIntent(new KeyboardEvent("keydown", { key: "Home" }));
      } else {
        runtime.render().sessionChat?.historyPagination?.onShowEarlier();
      }
      await vi.dynamicImportSettled();
      expect(request).toHaveBeenCalledTimes(4);
      expect(request.mock.calls[3]?.[1]).toMatchObject({ cursor: "replacement-edge" });
      expect(pane.history.loadingOlder).toBe(true);
      expect(pane.history.olderError).toBeNull();
      const result = page([target], "prefetched-edge", 2_004);
      if (completion === "already committed") {
        successor.resolve(result);
        await vi.dynamicImportSettled();
        await vi.advanceTimersByTimeAsync(20);
        expect(state.chatMessages.map(nativeHistorySeq)).toEqual([1, 2_003, 2_004]);
      }
      layout.resolve();
      expect(await applying).toBe(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(state.lastError).toBeNull();
      if (completion === "pending") {
        expect(new URL(window.location.href).searchParams.get("message")).toBe(targetId);
        expect(new URL(window.location.href).searchParams.get("transcript")).toBe("current");
        expect(runtime.replyNavigationId).toBe(targetId);
        expect(reveal).not.toHaveBeenCalled();
        expect(state.chatMessages.map(nativeHistorySeq)).toEqual([2_003, 2_004]);
        expect(pane.history.loadingOlder).toBe(true);
        successor.resolve(result);
        await vi.advanceTimersByTimeAsync(20);
      }
      await navigation;
      await vi.waitFor(() => expect(reveal).toHaveBeenCalledExactlyOnceWith(targetId));
      expect(new URL(window.location.href).searchParams.get("message")).toBeNull();
      expect(new URL(window.location.href).searchParams.get("transcript")).toBeNull();
      expect(state.chatMessages.map(nativeHistorySeq)).toEqual([1, 2_003, 2_004]);
      expect(pane.history.olderError).toBeNull();
      expect(pane.history.loadingOlder).toBe(false);
      expect(request).toHaveBeenCalledTimes(5);
    } finally {
      layout.resolve();
      successor.resolve(page([]));
      pane.resetOlderMessagesViewport();
    }
  },
);
