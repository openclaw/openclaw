/* @vitest-environment jsdom */
/* @vitest-environment-options {"url":"http://search-history.test/"} */

import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { getChatHistoryLoadState } from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import { createMountedPanes } from "./chat-pane-mounted.test-support.ts";
import { nativeHistoryMessage } from "./chat-pane.test-support.ts";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
} from "./components/chat-transcript.test-support.ts";

beforeEach(installTranscriptDomMocks);
afterEach(() => {
  vi.restoreAllMocks();
  resetTranscriptTestDom();
});

it.each([false, true])(
  "reveals an older search selection after backgrounding: %s",
  async (hidden) => {
    let visibility: DocumentVisibilityState = "visible";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
    const sessionId = "search-transcript";
    const messageId = "trip-budget";
    const key = "agent:main:search-selection";
    const row = { key, agentId: "main", sessionId, kind: "direct" as const, updatedAt: 1 };
    const target = {
      ...nativeHistoryMessage(1, "Travel budget approved: reserve $480."),
      __openclaw: { id: messageId, seq: 1 },
    };
    const tail = {
      sessionId,
      sessionInfo: row,
      messages: [nativeHistoryMessage(3), nativeHistoryMessage(4)],
      hasMore: true,
      olderCursor: "earlier-page",
      totalMessages: 4,
    };
    const older = {
      sessionId,
      sessionInfo: row,
      historyOrigin: "current",
      messages: [target, nativeHistoryMessage(2)],
      hasMore: false,
      totalMessages: 4,
    };
    const firstPage = createDeferred<typeof older>();
    let signal: AbortSignal | undefined;
    const { pane } = createMountedPanes([row], "main", undefined, {
      "chat.startup": () => tail,
      "chat.history": (_method, params, options) => {
        const selector = asOptionalRecord(params);
        if (!selector?.messageId) {
          return tail;
        }
        expect(selector).toMatchObject({ messageId, sessionId, limit: 1 });
        expect(selector).not.toHaveProperty("cursor");
        if (signal) {
          return older;
        }
        signal = options?.signal;
        if (!signal) {
          throw new Error("The history request must carry its cancellation signal");
        }
        signal.addEventListener("abort", () => firstPage.reject(signal?.reason), { once: true });
        return firstPage.promise;
      },
    });
    pane.context = {
      ...pane.context,
      replace: (_tab, options) => {
        const route = new URL(window.location.href);
        route.pathname = options?.pathname ?? route.pathname;
        route.search = options?.search ?? route.search;
        route.hash = options?.hash ?? route.hash;
        window.history.replaceState(null, "", route);
        pane.routeMessageId = route.searchParams.get("message") ?? undefined;
      },
    };
    vi.spyOn(pane, "awaitDomCommit").mockResolvedValue(true);
    vi.spyOn(pane.transcript, "isPositionSettled", "get").mockReturnValue(true);
    pane.sessionKey = key;
    pane.active = true;
    pane.start();
    const state = pane.state;
    await loadChatHistory(state, { deferBranches: true });
    expect(getChatHistoryLoadState(state).phase).toBe("committed");
    expect(state.currentSessionId).toBe(sessionId);
    expect(state.chatHistoryPagination.hasMore).toBe(true);
    const previousUrl = window.location.href;
    onTestFinished(() => {
      firstPage.resolve(older);
      window.history.replaceState(null, "", previousUrl);
    });
    const route = new URL(window.location.href);
    route.searchParams.set("message", messageId);
    route.searchParams.set("transcript", sessionId);
    window.history.replaceState(null, "", route);
    pane.routeMessageId = messageId;
    const reveal = vi.spyOn(pane.transcript, "revealMessage").mockReturnValue(true);
    expect(pane.active && pane.presented, "selected route is presented").toBe(true);
    const navigation = pane.openReplyMessage(messageId, route);
    await vi.waitFor(() => expect(signal, "older history request started").toBeDefined());
    if (hidden) {
      visibility = "hidden";
      document.dispatchEvent(new Event("visibilitychange"));
    }
    firstPage.resolve(older);
    await navigation;
    const retainedSelection = new URL(window.location.href).searchParams.get("message");
    if (hidden) {
      visibility = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
    }
    if (hidden) {
      expect.soft(retainedSelection).toBe(messageId);
    }
    expect.soft(state.lastError).toBeNull();
    await vi.waitFor(() => expect(reveal).toHaveBeenCalledWith(messageId));
    expect(new URL(window.location.href).searchParams.get("message")).toBeNull();
  },
);
