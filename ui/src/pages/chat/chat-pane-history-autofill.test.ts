/* @vitest-environment jsdom */

import { afterEach, expect, it, vi } from "vitest";
import { prependRecoveredHistory } from "../../lib/chat/history-message-identity.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { loadChatHistory } from "./chat-history.ts";
import {
  createNativeShowEarlierPane,
  nativeHistoryMessage,
  nativeHistorySeq,
} from "./chat-pane-history.test-support.ts";
import { applySessionMessagePayload } from "./session-message-apply.ts";
import { readChatSessionSnapshot } from "./session-message-cache.ts";

const page = (seq: number, nextOffset: number, hasMore = true): ChatHistoryResult => ({
  messages: [nativeHistoryMessage(seq)],
  hasMore,
  ...(hasMore ? { olderCursor: `older-${nextOffset}` } : {}),
});

function setup(notifyOnObserve = false) {
  const request = vi.fn(async (_method: string, { cursor }: { cursor: string }) =>
    page(-Number(cursor.replace("older-", "")), Number(cursor.replace("older-", "")) + 1),
  );
  const fixture = createNativeShowEarlierPane(request);
  const { pane, thread } = fixture;
  const sentinel = thread.appendChild(document.createElement("div"));
  sentinel.className = "chat-history-sentinel";
  pane.historySentinel = sentinel;
  let height = 400;
  Object.defineProperty(thread, "scrollHeight", { configurable: true, get: () => height });
  let notify: (() => void) | undefined;
  class HistoryObserver {
    readonly root: Element | Document | null;
    constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
      this.root = options?.root ?? null;
      notify = () =>
        callback(
          [{ isIntersecting: true } as IntersectionObserverEntry],
          this as unknown as IntersectionObserver,
        );
    }
    observe = notifyOnObserve ? () => notify?.() : () => {};
    disconnect() {}
  }
  vi.stubGlobal("IntersectionObserver", HistoryObserver);
  return {
    ...fixture,
    request,
    setHeight: (value: number) => {
      height = value;
    },
    intersect: async () => {
      pane.syncHistoryObserver();
      notify?.();
      // Join the production load rather than waiting on timers.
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

it("fills one page until reopened, without filling the prefetch margin", async () => {
  const { intersect, pane, state, request, setHeight } = setup();
  for (let index = 0; index < 5; index += 1) {
    await intersect();
  }
  expect(state.chatMessages.map(nativeHistorySeq)).toEqual([-2, 3, 4]);
  for (const height of [900, 1800]) {
    setHeight(height);
    await intersect();
    expect(state.chatMessages.map(nativeHistorySeq)).toEqual([-2, 3, 4]);
  }
  expect(request.mock.calls.map(([, params]) => params.cursor)).toEqual(["older-2"]);
  expect(pane.stagedOlder).toMatchObject({ page: null, load: null });
  pane.resetOlderMessagesViewport();
  setHeight(400);
  await intersect();
  expect(request.mock.calls.map(([, params]) => params.cursor)).toEqual(["older-2", "older-3"]);
});

it.each([
  "isPositionSettled",
  "isProgrammaticScroll",
  "isMaintenanceScroll",
  "visuallyPresented",
  "presented",
  "visibilityState",
] as const)("does not fill when %s blocks a queued intersection", async (key) => {
  const { pane, request, intersect } = setup();
  pane.syncHistoryObserver();
  if (key === "visibilityState") {
    vi.spyOn(document, key, "get").mockReturnValue("hidden");
  } else if (key === "visuallyPresented") {
    pane.visuallyPresented = false;
  } else if (key === "presented") {
    vi.spyOn(pane, key, "get").mockReturnValue(false);
  } else {
    vi.spyOn(pane.transcript, key, "get").mockReturnValue(key !== "isPositionSettled");
  }
  await intersect();
  expect(request).not.toHaveBeenCalled();
});

it.each(["failure", "exhaustion"] as const)("stops automatic fills after %s", async (outcome) => {
  const { intersect, pane, request } = setup();
  if (outcome === "failure") {
    request.mockRejectedValue(new Error("history unavailable"));
  } else {
    request.mockResolvedValue(page(1, 3, false));
  }
  await intersect();
  await intersect();
  expect(request).toHaveBeenCalledOnce();
  if (outcome === "failure") {
    expect(pane.historyAutoLoadBlocked).toBe(true);
  }
});

it("reopens a trimmed cache boundary before its single automatic fill", async () => {
  const { pane, state, request, intersect } = setup();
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
  await intersect();
  await intersect();
  expect(state.chatMessages.map(nativeHistorySeq)).toEqual([1, 3, 4]);
  expect(request.mock.calls.map(([, params]) => params)).toMatchObject([
    { messageId: "source-3", sessionId: "current", limit: 1 },
    { cursor: "older-2", limit: 1000 },
  ]);
  expect(pane.stagedOlder).toMatchObject({ page: null, load: null });
});

it("reloads a trimmed plain window before following a reused anchor in another generation", async () => {
  const { pane, state, request } = setup();
  const original = { ...nativeHistoryMessage(3), __openclaw: { id: "same", seq: 3 } };
  const replacement = { ...original, content: "Replacement" };
  const scope = { sessionId: "current", displayRevision: "new.display" };
  state.currentSessionId = scope.sessionId;
  state.chatMessages[0] = original;
  state.chatHistoryPagination = {
    hasMore: true,
    needsBoundary: true,
    displayRevision: "old.display",
  };
  request
    .mockResolvedValueOnce({
      ...scope,
      messages: [replacement],
      hasMore: true,
      olderCursor: "older-2",
    })
    .mockResolvedValueOnce({ ...scope, messages: [replacement], hasMore: false });
  await pane.loadOlderMessages(false);
  expect(request.mock.calls[0]?.[1]).toMatchObject({ messageId: "same", sessionId: "current" });
  expect(request.mock.calls[1]?.[1]).not.toHaveProperty("cursor");
  expect(state.chatMessages).toEqual([replacement]);
});

it("keeps the pane's older CLI window after its 12 MiB cache copy is trimmed", async () => {
  const scope = { sessionId: "session-current", displayRevision: "display-1", totalMessages: 9 };
  const tail = { ...page(9, 1), ...scope, nextOffset: 1, stateRevision: { sessionInfo: "stable" } };
  const text = "x".repeat(2.5 * 1024 * 1024);
  const request = vi.fn().mockResolvedValueOnce(tail);
  const { pane, state } = createNativeShowEarlierPane(request);
  await loadChatHistory(state, { deferBranches: true });
  for (let seq = 8; seq >= 4; seq--) {
    const message = nativeHistoryMessage(seq, text);
    const nextOffset = 10 - seq;
    request.mockResolvedValueOnce({
      ...page(seq, nextOffset),
      ...scope,
      nextOffset,
      messages: [
        seq === 5 ? { ...message, __openclaw: { seq, senderDisplayProfileId: "alex" } } : message,
      ],
    });
    await pane.loadOlderMessages(false);
  }
  const snapshot = readChatSessionSnapshot(state.chatMessagesBySession, state, {
    sessionKey: state.sessionKey,
  });
  expect(snapshot?.pagination).toMatchObject({ needsBoundary: true });
  expect(state.chatMessages.map(nativeHistorySeq)).toEqual([4, 5, 6, 7, 8, 9]);
  request.mockResolvedValueOnce(tail);
  await loadChatHistory(state, { deferBranches: true });
  expect(state.chatMessages.map(nativeHistorySeq)).toEqual([4, 5, 6, 7, 8, 9]);
  expect(state.chatHistoryPagination).toEqual({
    hasMore: true,
    nextOffset: 6,
    olderCursor: "older-6",
    totalMessages: 9,
    displayRevision: "display-1",
  });
});

it.each([true, false])(
  "keeps unaffected backscroll across unrelated profile edits (staged=%s)",
  async (staged) => {
    const before = { sessionId: "session-current", displayRevision: "gen.before" };
    const after = { ...before, displayRevision: "gen.after" };
    const request = vi
      .fn()
      .mockResolvedValueOnce({ ...page(4, 1), ...before })
      .mockResolvedValueOnce({ ...page(3, 2), ...before })
      .mockResolvedValueOnce({ ...page(2, 3), ...after })
      .mockResolvedValueOnce({ ...page(4, 1), ...after });
    const { pane, state } = createNativeShowEarlierPane(request);
    await loadChatHistory(state, { deferBranches: true });
    await pane.loadOlderMessages(staged);
    await pane.stagedOlder.load;
    await pane.loadOlderMessages(false);
    expect(state.chatMessages.map(nativeHistorySeq)).toEqual([2, 3, 4]);
    expect(state.chatHistoryPagination).toMatchObject({
      displayRevision: "gen.after",
      olderCursor: "older-3",
    });
  },
);

it.each(["tail", "older"])(
  "revalidates held profile authors after an unrelated edit (%s)",
  async (mode) => {
    const scope = {
      sessionId: "current",
      sessionInfo: { sessionId: "current", activeLeafEntryId: "tip" },
    };
    const author = {
      ...nativeHistoryMessage(3),
      __openclaw: {
        seq: 3,
        id: "author",
        transcriptPosition: { source: "gen", rawSeq: 3 },
        senderIdentity: { type: "profile", id: "alex" },
      },
    };
    const tail = { ...page(4, 1), ...scope };
    const request = vi
      .fn()
      .mockResolvedValueOnce({ ...tail, displayRevision: "gen.before" })
      .mockResolvedValueOnce({
        ...page(3, 2),
        ...scope,
        messages: [author],
        displayRevision: "gen.before",
      })
      .mockResolvedValueOnce({
        ...(mode === "tail" ? tail : page(2, 3)),
        ...scope,
        displayRevision: "gen.after",
      })
      .mockResolvedValueOnce({
        ...tail,
        displayRevision: "gen.after",
        messages: [author, nativeHistoryMessage(4)],
      });
    const { pane, state } = createNativeShowEarlierPane(request);
    await loadChatHistory(state, { deferBranches: true });
    await pane.loadOlderMessages(false);
    if (mode === "tail") {
      await loadChatHistory(state, { deferBranches: true });
    } else {
      await pane.loadOlderMessages(false);
    }
    expect(state.chatMessages.map(nativeHistorySeq)).toEqual(mode === "tail" ? [3, 4] : [2, 3, 4]);
    expect(state.chatHistoryPagination).toMatchObject({
      displayRevision: "gen.after",
      olderCursor: mode === "tail" ? "older-2" : "older-3",
    });
  },
);

it("does not commit a linked tail after the wider check observes unlink", async () => {
  const scope = {
    sessionId: "current",
    sessionInfo: { sessionId: "current", activeLeafEntryId: "tip" },
  };
  const raw = {
    ...nativeHistoryMessage(3),
    __openclaw: {
      id: "tip",
      seq: 3,
      transcriptPosition: { source: "gen", rawSeq: 3 },
      senderIdentity: {
        type: "observation",
        senderKind: "human",
        pluginId: "telegram",
        accountId: "default",
        id: "42",
      },
    },
  };
  const linked = { ...raw, __openclaw: { ...raw["__openclaw"], senderDisplayProfileId: "alex" } };
  const stale = { ...page(3, 1), ...scope, messages: [linked], displayRevision: "gen.linked" };
  const fresh = { ...stale, messages: [raw], displayRevision: "gen.unlinked" };
  const request = vi
    .fn()
    .mockResolvedValueOnce({ ...stale, displayRevision: "gen.initial" })
    .mockResolvedValueOnce(stale)
    .mockResolvedValue(fresh);
  const { state } = createNativeShowEarlierPane(request);
  await loadChatHistory(state, { deferBranches: true });
  await loadChatHistory(state, { deferBranches: true });
  expect(request.mock.calls[2]?.[1]).toMatchObject({ offset: 0 });
  expect(state.chatMessages).toEqual([raw]);
  expect(
    readChatSessionSnapshot(state.chatMessagesBySession, state, { sessionKey: state.sessionKey })
      ?.messages,
  ).toEqual([raw]);
});

it("adopts the authorized older row once after unadorned live delivery", async () => {
  const scope = { sessionId: "same", displayRevision: "stable" };
  const raw = {
    ...nativeHistoryMessage(3),
    __openclaw: {
      id: "native",
      seq: 3,
      transcriptPosition: { source: "native", rawSeq: 3 },
      senderIdentity: {
        type: "observation",
        senderKind: "human",
        pluginId: "telegram",
        accountId: "default",
        id: "42",
      },
    },
  };
  const linked = { ...raw, __openclaw: { ...raw["__openclaw"], senderDisplayProfileId: "alex" } };
  const imported = {
    role: "assistant",
    content: "Imported",
    __openclaw: { importedFrom: "claude-cli", cliSessionId: "external", externalId: "imported" },
  };
  const request = vi
    .fn()
    .mockResolvedValueOnce({ ...scope, ...page(4, 1), messages: [imported] })
    .mockResolvedValueOnce({ ...scope, ...page(3, 2), messages: [linked] });
  const { pane, state } = createNativeShowEarlierPane(request);
  await loadChatHistory(state, { deferBranches: true });
  applySessionMessagePayload(state, { message: raw }, false, { kind: "live", activeRunId: null });
  expect(state.chatMessages).toContainEqual(raw);
  await pane.loadOlderMessages(false);
  expect(state.chatMessages).toEqual([linked, imported]);
});

it("reopens a CLI window when a staged older page has a newer sender revision", async () => {
  const before = { sessionId: "session-current", displayRevision: "before" };
  const after = { ...before, displayRevision: "after" };
  const linked = {
    ...nativeHistoryMessage(3),
    __openclaw: { seq: 3, senderDisplayProfileId: "alex" },
  };
  const request = vi
    .fn()
    .mockResolvedValueOnce({ ...page(4, 1), ...before })
    .mockResolvedValueOnce({ ...page(3, 2), ...before, messages: [linked] })
    .mockResolvedValueOnce({ ...page(2, 3), ...after })
    .mockResolvedValueOnce({ ...page(4, 1), ...after });
  const { pane, state } = createNativeShowEarlierPane(request);
  await loadChatHistory(state, { deferBranches: true });
  await pane.loadOlderMessages();
  await pane.stagedOlder.load;
  expect(state.chatMessages[0]).toEqual(linked);
  await pane.loadOlderMessages(false);
  expect(state.chatMessages).toEqual([nativeHistoryMessage(4)]);
  expect(state.chatHistoryPagination).toMatchObject({
    displayRevision: "after",
    olderCursor: "older-1",
  });
});

it("crosses a hidden older page behind a detached CLI anchor in one reader action", async () => {
  const hidden = {
    role: "toolResult",
    content: "hidden tool output",
    toolCallId: "call",
    toolName: "read",
    __openclaw: { id: "tool", seq: 2 },
  };
  const request = vi
    .fn()
    .mockResolvedValueOnce({ ...page(2, 3), messages: [hidden] })
    .mockResolvedValueOnce(page(1, 4, false));
  const { pane, state } = createNativeShowEarlierPane(request);
  state.settings.chatShowToolCalls = false;
  const anchor = nativeHistoryMessage(3, "already shown");
  state.chatMessages = prependRecoveredHistory([anchor], [nativeHistoryMessage(4)]);
  await pane.loadOlderMessages();
  expect(state.chatMessages.map(nativeHistorySeq)).toEqual([3, 1, 2, 4]);
  expect(state.chatHistoryPagination.hasMore).toBe(false);
});

it("reserves an overflowing first page for reader intent", async () => {
  vi.useFakeTimers();
  const { pane, state, thread, request, setHeight, intersect } = setup(true);
  const pagination = { hasMore: true as const, olderCursor: "older-2", totalMessages: 4 };
  state.chatHistoryPagination = { ...pagination };
  request.mockResolvedValue(page(1, 3, false));
  setHeight(501);
  try {
    await intersect();
    expect(request).not.toHaveBeenCalled();
    expect(state.chatHistoryPagination).toEqual(pagination);
    thread.addEventListener("wheel", (event) => pane.handleTranscriptHistoryIntent(event));
    thread.dispatchEvent(new WheelEvent("wheel", { deltaY: -100 }));
    expect(request).toHaveBeenCalledOnce();
    await pane.loadOlderMessages();
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0]?.[1]).toMatchObject({ cursor: "older-2" });
  } finally {
    pane.resetOlderMessagesViewport();
    vi.useRealTimers();
  }
});
