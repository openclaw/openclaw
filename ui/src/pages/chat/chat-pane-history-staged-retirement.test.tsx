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

const messageId = "staged-target";
const target = { ...nativeHistoryMessage(1), __openclaw: { id: messageId, seq: 1 } };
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

it.each(["disjoint refresh", "same-session reset", "unchanged"] as const)(
  "preserves a deep link while a ready staged page yields before %s",
  async (change) => {
    const stagedMessages = [
      target,
      ...Array.from({ length: 999 }, (_, i) => nativeHistoryMessage(i + 2)),
    ];
    const layout = Promise.withResolvers<void>();
    const schedulerYield = vi.fn(() => layout.promise);
    const retryPage = Promise.withResolvers<ChatHistoryResult>();
    const request = vi
      .fn()
      .mockResolvedValueOnce(
        page([nativeHistoryMessage(1_001), nativeHistoryMessage(1_002)], "staged-page"),
      )
      .mockResolvedValueOnce(page(stagedMessages));
    const { pane, state } = createNativeShowEarlierPane(request, 1_003);
    const runtime = getPaneTestRuntime(pane);
    state.currentSessionId = "current";
    const sessionKey = state.sessionKey;
    const reveal = vi.spyOn(pane.transcript, "revealMessage").mockReturnValue(true);
    vi.spyOn(runtime, "awaitDomCommit").mockResolvedValue(true);
    pane.active = true;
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
      expect(state.chatMessages.map(nativeHistorySeq)).toEqual([1_001, 1_002, 1_003, 1_004]);
      expect(request).toHaveBeenCalledTimes(2);
      vi.useFakeTimers();
      vi.stubGlobal("chrome", {});
      vi.stubGlobal("scheduler", { yield: schedulerYield });
      vi.spyOn(document, "hidden", "get").mockReturnValue(false);
      const applying = pane.loadOlderMessages();
      expect(pane.history.loadingOlder).toBe(false);
      await vi.advanceTimersByTimeAsync(20);
      expect(schedulerYield).toHaveBeenCalledOnce();
      expect(state.chatMessages).toHaveLength(4);
      expect(pane.history.loadingOlder).toBe(false);
      const route = new URL(window.location.href);
      route.searchParams.set("message", messageId);
      route.searchParams.set("transcript", "current");
      window.history.replaceState(null, "", route);
      runtime.routeMessageId = messageId;
      const navigation = runtime.openReplyMessage(messageId, route);
      await vi.dynamicImportSettled();
      expect(runtime.replyNavigationId).toBe(messageId);
      expect(reveal).not.toHaveBeenCalled();
      expect(request).toHaveBeenCalledTimes(2);
      const replaced = change !== "unchanged";
      const refreshedSeqs = change === "disjoint refresh" ? [2_003, 2_004] : [1_003, 1_004];
      if (replaced) {
        request.mockResolvedValueOnce({
          ...page(
            refreshedSeqs.map((seq) => nativeHistoryMessage(seq)),
            "replacement-edge",
            refreshedSeqs[1],
          ),
          ...(change === "same-session reset" ? { windowReset: true } : {}),
        });
        await loadChatHistory(state, { deferBranches: true });
        expect(state.sessionKey).toBe(sessionKey);
        expect(state.currentSessionId).toBe("current");
        expect(state.chatHistoryPagination).toMatchObject({
          hasMore: true,
          olderCursor: "replacement-edge",
        });
        expect(state.chatMessages.map(nativeHistorySeq)).toEqual(refreshedSeqs);
        expect(request).toHaveBeenCalledTimes(3);
      }
      layout.resolve();
      expect(await applying).toBe(!replaced);
      await navigation;
      expect(state.lastError).toBeNull();
      if (replaced) {
        expect(new URL(window.location.href).searchParams.get("message")).toBe(messageId);
        expect(new URL(window.location.href).searchParams.get("transcript")).toBe("current");
        expect(pane.history.olderError?.retryMessage).toBe(true);
        expect(pane.history.loadingOlder).toBe(false);
        expect(reveal).not.toHaveBeenCalled();
        expect(state.chatMessages.map(nativeHistorySeq)).toEqual(refreshedSeqs);
        request.mockReturnValueOnce(retryPage.promise);
        runtime.render().sessionChat?.historyPagination?.onShowEarlier();
        await vi.dynamicImportSettled();
        expect(request).toHaveBeenCalledTimes(4);
        expect(request.mock.calls[3]?.[1]).toMatchObject({ cursor: "replacement-edge" });
        expect(pane.history.loadingOlder).toBe(true);
        expect(reveal).not.toHaveBeenCalled();
        retryPage.resolve(page([target]));
        await vi.waitFor(() => expect(reveal).toHaveBeenCalledExactlyOnceWith(messageId));
        expect(state.chatMessages.map(nativeHistorySeq)).toEqual([1, ...refreshedSeqs]);
        expect(pane.history.olderError).toBeNull();
      } else {
        expect(pane.history.olderError).toBeNull();
        expect(state.chatMessages).toHaveLength(1_004);
        expect(request).toHaveBeenCalledTimes(2);
      }
      expect(reveal).toHaveBeenCalledExactlyOnceWith(messageId);
      expect(new URL(window.location.href).searchParams.get("message")).toBeNull();
      expect(new URL(window.location.href).searchParams.get("transcript")).toBeNull();
      expect(state.lastError).toBeNull();
    } finally {
      layout.resolve();
      retryPage.resolve(page([]));
      pane.resetOlderMessagesViewport();
    }
  },
);
