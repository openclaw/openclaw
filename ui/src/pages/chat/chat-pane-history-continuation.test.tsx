/* @vitest-environment jsdom */
/* @vitest-environment-options {"url":"http://example.test/"} */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { chatHistoryRequests } from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import {
  createNativeShowEarlierPane,
  nativeHistoryMessage,
  nativeHistorySeq,
} from "./chat-pane-history.test-support.ts";
import { getPaneTestRuntime } from "./chat-pane.test-support.ts";
import { ChatHistoryBoundary } from "./components/chat-history-boundary.tsx";

const targetId = "earlier-target";
const target = { ...nativeHistoryMessage(1), __openclaw: { id: targetId, seq: 1 } };
const page = (messages: unknown[], cursor?: string): ChatHistoryResult => ({
  messages,
  sessionId: "current",
  hasMore: Boolean(cursor),
  ...(cursor ? { olderCursor: cursor } : {}),
});

let initialStyle: string | null;
beforeEach(() => {
  initialStyle = document.documentElement.getAttribute("style");
});
afterEach(() => {
  if (initialStyle === null) {
    document.documentElement.removeAttribute("style");
  } else {
    document.documentElement.setAttribute("style", initialStyle);
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
});

it.each(["button", "upward intent"] as const)(
  "keeps joined deep-link navigation through compact reader takeover by %s",
  async (takeover) => {
    vi.useFakeTimers();
    const opening = Promise.withResolvers<ChatHistoryResult>();
    const fill = Promise.withResolvers<ChatHistoryResult>();
    const replacement = Promise.withResolvers<ChatHistoryResult>();
    const request = vi
      .fn<
        (
          method: string,
          params: { limit: number; cursor?: string },
          options: { signal: AbortSignal },
        ) => Promise<ChatHistoryResult>
      >()
      .mockReturnValueOnce(opening.promise)
      .mockReturnValueOnce(fill.promise)
      .mockReturnValueOnce(replacement.promise);
    const { pane, state, thread } = createNativeShowEarlierPane(request);
    const runtime = getPaneTestRuntime(pane);
    const reveal = vi.spyOn(pane.transcript, "revealMessage").mockReturnValue(true);
    vi.spyOn(runtime, "awaitDomCommit").mockResolvedValue(true);
    pane.active = true;
    runtime.context = {
      ...runtime.context,
      replace: (_tab, options) => {
        const route = new URL(window.location.href);
        route.search = options?.search ?? route.search;
        route.hash = options?.hash ?? route.hash;
        window.history.replaceState(null, "", route);
        runtime.routeMessageId = route.searchParams.get("message") ?? undefined;
      },
    };
    try {
      state.currentSessionId = null;
      state.chatMessages = [];
      const load = loadChatHistory(state, { startup: true, deferBranches: true });
      await vi.advanceTimersByTimeAsync(2_400);
      opening.resolve(page([nativeHistoryMessage(3), nativeHistoryMessage(4)], "older-2"));
      await load;
      expect(chatHistoryRequests(state).compactOpeningMs).toBe(2_400);
      vi.spyOn(pane.transcript, "hasMessageRows", "get").mockReturnValue(true);
      Object.defineProperty(thread, "scrollHeight", { value: thread.clientHeight });
      expect(pane.evaluateHistoryEdge(true)).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      const route = new URL(window.location.href);
      route.searchParams.set("message", targetId);
      route.searchParams.set("transcript", "current");
      window.history.replaceState(null, "", route);
      runtime.routeMessageId = targetId;
      const navigation = runtime.openReplyMessage(targetId, route);
      await vi.dynamicImportSettled();
      expect(runtime.replyNavigationId).toBe(targetId);
      expect(request.mock.calls.map(([, p]) => p.limit)).toEqual([8, 16]);
      await vi.advanceTimersByTimeAsync(1_100);
      expect(pane.history.loadingOlder).toBe(false);
      if (takeover === "button") {
        runtime.render().sessionChat?.historyPagination?.onShowEarlier();
      } else {
        pane.handleTranscriptHistoryIntent(new KeyboardEvent("keydown", { key: "Home" }));
      }
      expect(request.mock.calls.map(([, p]) => p.limit)).toEqual([8, 16, 1000]);
      expect(request.mock.calls[1]![2].signal.aborted).toBe(true);
      fill.resolve(page([nativeHistoryMessage(2)], "stale-edge"));
      await vi.advanceTimersByTimeAsync(0);
      expect(state.lastError).toBeNull();
      expect(new URL(window.location.href).searchParams.get("message")).toBe(targetId);
      expect(new URL(window.location.href).searchParams.get("transcript")).toBe("current");
      expect(reveal).not.toHaveBeenCalled();
      expect(state.chatMessages.map(nativeHistorySeq)).toEqual([3, 4]);
      replacement.resolve(page([target]));
      await navigation;
      expect(reveal).toHaveBeenCalledExactlyOnceWith(targetId);
      expect(new URL(window.location.href).searchParams.get("message")).toBeNull();
      expect(state.lastError).toBeNull();
      expect(state.chatMessages.map(nativeHistorySeq)).toEqual([1, 3, 4]);
      expect(request).toHaveBeenCalledTimes(3);
    } finally {
      fill.resolve(page([]));
      replacement.resolve(page([]));
      pane.resetOlderMessagesViewport();
    }
  },
);

it.each(["hidden", "duplicate", "empty"] as const)(
  "shows a blocking continuation after consuming a ready %s staged page",
  async (kind) => {
    const held = Promise.withResolvers<ChatHistoryResult>();
    const hidden = {
      role: "toolResult",
      toolCallId: "hidden-tool",
      toolName: "read",
      content: [{ type: "text", text: "Synthetic hidden result" }],
      __openclaw: { seq: 3 },
    };
    const request = vi
      .fn()
      .mockResolvedValueOnce(page([nativeHistoryMessage(5), nativeHistoryMessage(6)], "older-4"))
      .mockResolvedValueOnce(
        page(
          kind === "hidden" ? [hidden] : kind === "duplicate" ? [nativeHistoryMessage(5)] : [],
          "older-6",
        ),
      )
      .mockReturnValueOnce(held.promise);
    const { pane, state } = createNativeShowEarlierPane(request, 7);
    const runtime = getPaneTestRuntime(pane);
    state.settings.chatShowToolCalls = false;
    try {
      await pane.loadOlderMessages();
      await vi.waitFor(() => expect(pane.stagedOlder.page).not.toBeNull());
      const boundary = mountSolid(() => (
        <ChatHistoryBoundary {...runtime.render().sessionChat!.historyPagination!} />
      ));
      const button = boundary.getByRole("button", { name: "Show earlier" });
      button.click();
      await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(3));
      flush();
      expect(pane.history.loadingOlder).toBe(true);
      expect(button.getAttribute("aria-busy")).toBe("true");
      expect(button.getAttribute("aria-disabled")).toBe("true");
      button.click();
      expect(request).toHaveBeenCalledTimes(3);
      held.resolve(page([target, nativeHistoryMessage(2)]));
      await vi.waitFor(() => expect(pane.history.loadingOlder).toBe(false));
      expect(state.chatMessages.map(nativeHistorySeq)).toContain(1);
      expect(pane.history.olderError).toBeNull();
      expect(request).toHaveBeenCalledTimes(3);
    } finally {
      held.resolve(page([]));
      pane.resetOlderMessagesViewport();
    }
  },
);

it.each(["target", "farther", "timeout", "session change"] as const)(
  "keeps a fast-opening deep link attached to its actual compact read: %s",
  async (outcome) => {
    vi.useFakeTimers();
    const fill = Promise.withResolvers<ChatHistoryResult>();
    const request = vi
      .fn<
        (
          method: string,
          params: { limit: number },
          options: { signal: AbortSignal },
        ) => Promise<ChatHistoryResult>
      >()
      .mockResolvedValueOnce(page([nativeHistoryMessage(3), nativeHistoryMessage(4)], "older-2"))
      .mockImplementationOnce((_method, _params, { signal }) => {
        signal.addEventListener("abort", () => fill.reject(signal.reason), { once: true });
        return fill.promise;
      })
      .mockResolvedValueOnce(page([target]));
    const { pane, state, thread } = createNativeShowEarlierPane(request);
    const runtime = getPaneTestRuntime(pane);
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
      state.currentSessionId = null;
      state.chatMessages = [];
      await loadChatHistory(state, { startup: true, deferBranches: true });
      expect(chatHistoryRequests(state).compactOpeningMs).toBe(0);
      vi.spyOn(pane.transcript, "hasMessageRows", "get").mockReturnValue(true);
      Object.defineProperty(thread, "scrollHeight", { value: thread.clientHeight });
      expect(pane.evaluateHistoryEdge(true)).toBe(true);
      await vi.advanceTimersByTimeAsync(1_000);
      const route = new URL(window.location.href);
      route.searchParams.set("message", targetId);
      route.searchParams.set("transcript", "current");
      window.history.replaceState(null, "", route);
      runtime.routeMessageId = targetId;
      const navigation = runtime.openReplyMessage(targetId, route);
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(1_000);
      const signal = request.mock.calls[1]![2].signal;
      expect(signal.aborted).toBe(false);
      expect(pane.history.loadingOlder).toBe(false);
      expect(new URL(window.location.href).searchParams.get("message")).toBe(targetId);
      expect(state.lastError).toBeNull();
      expect(reveal).not.toHaveBeenCalled();
      if (outcome === "timeout") {
        await vi.advanceTimersByTimeAsync(15_999);
        expect(signal.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await navigation;
        expect(signal.aborted).toBe(true);
        expect(pane.history.olderError?.retryMessage).toBe(true);
        expect(new URL(window.location.href).searchParams.get("message")).toBe(targetId);
        expect(state.lastError).toBeNull();
        expect(request).toHaveBeenCalledTimes(2);
      } else {
        if (outcome === "session change") {
          state.sessionKey = "agent:main:other";
          pane.resetOlderMessagesViewport();
          window.history.replaceState(null, "", "/?message=other-target&transcript=other");
          runtime.routeMessageId = "other-target";
        }
        await vi.advanceTimersByTimeAsync(12_400);
        fill.resolve(
          outcome === "farther" ? page([nativeHistoryMessage(2)], "older-3") : page([target]),
        );
        await navigation;
        if (outcome === "session change") {
          expect(reveal).not.toHaveBeenCalled();
          expect(state.chatMessages.map(nativeHistorySeq)).toEqual([3, 4]);
          expect(new URL(window.location.href).searchParams.get("message")).toBe("other-target");
          expect(request).toHaveBeenCalledTimes(2);
        } else {
          expect(reveal).toHaveBeenCalledExactlyOnceWith(targetId);
          expect(new URL(window.location.href).searchParams.get("message")).toBeNull();
          expect(pane.history.olderError).toBeNull();
          expect(state.lastError).toBeNull();
          expect(request.mock.calls.map(([, params]) => params.limit)).toEqual(
            outcome === "farther" ? [8, 16, 1000] : [8, 16],
          );
        }
      }
    } finally {
      fill.resolve(page([]));
      pane.resetOlderMessagesViewport();
    }
  },
);

it.each(["reject", "retire"] as const)(
  "settles a held continuation after a ready duplicate page: %s",
  async (outcome) => {
    const held = Promise.withResolvers<ChatHistoryResult>();
    const request = vi
      .fn()
      .mockResolvedValueOnce(page([nativeHistoryMessage(5)], "older-4"))
      .mockResolvedValueOnce(page([nativeHistoryMessage(5)], "older-6"))
      .mockReturnValueOnce(held.promise);
    const { pane, state } = createNativeShowEarlierPane(request, 7);
    try {
      await pane.loadOlderMessages();
      await vi.waitFor(() => expect(pane.stagedOlder.page).not.toBeNull());
      const loading = pane.loadOlderMessages();
      await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(3));
      expect(pane.history.loadingOlder).toBe(true);
      if (outcome === "retire") {
        chatHistoryRequests(state).retireOlderPages?.();
        expect(pane.history.loadingOlder).toBe(false);
        expect(pane.history.olderError?.retryMessage).toBe(true);
        held.resolve(page([target]));
      } else {
        request.mockRejectedValueOnce(new Error("Synthetic continuation failure"));
        held.reject(new Error("Synthetic staged failure"));
      }
      expect(await loading).toBe(false);
      expect(pane.history.loadingOlder).toBe(false);
      expect(pane.history.olderError?.message).toBeTruthy();
      expect(state.chatMessages.map(nativeHistorySeq)).toEqual([5, 7, 8]);
      expect(request).toHaveBeenCalledTimes(outcome === "retire" ? 3 : 4);
    } finally {
      held.resolve(page([]));
      pane.resetOlderMessagesViewport();
    }
  },
);
