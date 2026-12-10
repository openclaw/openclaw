/* @vitest-environment jsdom */

import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, onTestFinished, vi } from "vitest";
import type { ChatHistoryOrigin } from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { SessionCapability } from "../../lib/sessions/index.ts";
import { createGatewayBrowserClientFixture } from "./chat-application-context.test-support.ts";
import {
  createRefreshChatPane,
  createTestChatPane,
  nativeHistoryMessage,
} from "./chat-pane-history.test-support.ts";
import { flushDeferredRowPrune } from "./components/chat-transcript.test-support.ts";

const sourceId = "source-message";
const message = { role: "assistant", content: "Original answer", __openclaw: { id: sourceId } };
const pair = (last: number) => [last - 1, last].map((seq) => nativeHistoryMessage(seq));

it("revises reply access only when final message or availability facts change", () => {
  const { pane, state } = createRefreshChatPane();
  onTestFinished(() => pane.chatProps?.transcript.dispose());
  const access = () => {
    pane.render();
    return expectDefined(pane.chatProps?.replyMessageAccess, "reply access");
  };
  const reply = (
    id: string,
    result?: { ok: boolean; message?: unknown; unavailableReason?: string },
  ) => ({
    role: "user",
    content: "Follow-up",
    timestamp: 1,
    __openclaw: { replyToId: id, replyToMessage: result },
  });
  const original = { role: "assistant", content: "Original" };
  const replacement = { ...original };
  const cases = [
    { messages: [], revision: 0, status: "pending", body: undefined },
    {
      messages: [reply("source", { ok: true, message: original })],
      revision: 1,
      status: undefined,
      body: original,
    },
    {
      messages: [reply("source", { ok: true, message: original })],
      revision: 1,
      status: undefined,
      body: original,
    },
    {
      messages: [reply("other", { ok: false }), reply("source", { ok: true, message: original })],
      revision: 2,
      status: undefined,
      body: original,
    },
    {
      messages: [reply("source", { ok: true, message: original }), reply("other", { ok: false })],
      revision: 2,
      status: undefined,
      body: original,
    },
    {
      messages: [
        reply("source", { ok: false, unavailableReason: "oversized" }),
        reply("other", { ok: false }),
        reply("source", { ok: true, message: original }),
      ],
      revision: 2,
      status: undefined,
      body: original,
    },
    {
      messages: [
        reply("other", { ok: false }),
        reply("source", { ok: true, message: replacement }),
      ],
      revision: 3,
      status: undefined,
      body: replacement,
    },
    {
      messages: [reply("other", { ok: false }), reply("source", { ok: false })],
      revision: 4,
      status: "missing",
      body: undefined,
    },
    {
      messages: [
        reply("other", { ok: false }),
        reply("source", { ok: false, unavailableReason: "oversized" }),
      ],
      revision: 5,
      status: "oversized",
      body: undefined,
    },
    {
      messages: [reply("other", { ok: false }), reply("source")],
      revision: 6,
      status: "pending",
      body: undefined,
    },
    { messages: [], revision: 7, status: "pending", body: undefined },
    { messages: [], revision: 7, status: "pending", body: undefined },
  ];
  for (const entry of cases) {
    state.chatMessages = entry.messages;
    const current = access();
    expect(current.read("source")).toBe(entry.body);
    expect(current.status?.("source")).toBe(entry.status);
    expect(current.revision).toBe(entry.revision);
  }
});

it("invalidates retired reply facts while preserving them across a connection epoch change", () => {
  const { pane, state } = createRefreshChatPane();
  onTestFinished(() => pane.chatProps?.transcript.dispose());
  const source = { role: "assistant", content: "Held original" };
  const followup = {
    role: "user",
    content: "Follow-up",
    __openclaw: { replyToId: "source", replyToMessage: { ok: true, message: source } },
  };
  const access = () => {
    pane.render();
    return expectDefined(pane.chatProps?.replyMessageAccess, "reply access");
  };
  state.chatMessages = [followup];
  state.currentSessionId = "held-reply-session";
  const revealed = { sessionId: state.currentSessionId, keys: new Set(["held-source"]) };
  pane.revealedMessage = revealed;
  const held = access();
  expect(held.read("source")).toBe(source);
  state.connectionEpoch += 1;
  expect(access().revision).toBe(held.revision);
  expect(access().read("source")).toBe(source);
  state.chatMessages = [];
  expectDefined(state.transcriptMessagesRetired, "retirement callback")([followup]);
  const retired = access();
  expect(retired.read("source")).toBeUndefined();
  expect(retired.status?.("source")).toBe("pending");
  expect(retired.revision).toBe(held.revision + 1);
  // Retired bodies do not own the reader's explicit hidden-message reveal.
  expect(pane.revealedMessage).toBe(revealed);
  expect(retired.revealedMessageKeys).toBe(revealed.keys);
  state.transcriptMessagesRetired?.([]);
  expect(access().revision).toBe(retired.revision);
  state.chatMessages = [followup];
  const restored = access();
  expect(restored.read("source")).toBe(source);
  expect(restored.revision).toBe(retired.revision + 1);
});
const page = (messages: unknown[], totalMessages = 4, hasMore = false, nextOffset?: number) => ({
  historyOrigin: "current" as ChatHistoryOrigin,
  messages,
  totalMessages,
  hasMore,
  ...(nextOffset === undefined ? {} : { olderCursor: `older-${nextOffset}` }),
});

function fixture(request = vi.fn(), last = 4) {
  const result = createTestChatPane({
    client: createGatewayBrowserClientFixture({ request }),
    sessions: {} as SessionCapability,
  });
  result.state.currentSessionId = "reply-session";
  result.state.chatMessages = pair(last);
  result.state.chatHistoryPagination = {
    hasMore: true,
    olderCursor: "older-2",
    totalMessages: last,
  };
  return result;
}

it("blocks automatic paging after a failed current original read", async () => {
  const request = vi
    .fn()
    .mockRejectedValue(
      new GatewayRequestError({ code: "UNAVAILABLE", message: "Earlier history unavailable" }),
    );
  const { pane, state } = fixture(request);
  pane.active = true;
  pane.presented = true;
  pane.routeMessageId = sourceId;
  const previousUrl = window.location.href;
  const route = new URL(previousUrl);
  route.searchParams.set("message", sourceId);
  route.searchParams.set("transcript", state.currentSessionId!);
  window.history.replaceState(null, "", route);
  onTestFinished(() => window.history.replaceState(null, "", previousUrl));
  vi.spyOn(pane, "revealHistoryRetry").mockImplementation(() => {});

  await pane.openReplyMessage(sourceId, route);

  expect(pane.history.olderError).toEqual({
    message: "Earlier history unavailable",
    retryMessage: true,
  });
  expect(pane.historyAutoLoadBlocked).toBe(true);
  expect(new URL(window.location.href).searchParams.get("message")).toBe(sourceId);
  expect(request).toHaveBeenCalledOnce();
});

it.each([
  { result: { ok: true, message }, expected: undefined },
  { result: undefined, expected: "pending" },
  { result: { ok: false, unavailableReason: "oversized" }, expected: "oversized" },
  { result: { ok: false, unavailableReason: "not_found" }, expected: "missing" },
])("keeps reply availability through reconnect ($expected)", ({ result, expected }) => {
  const request = vi.fn();
  const { pane, state } = fixture(request);
  state.chatMessages = [
    {
      role: "user",
      content: "Follow-up",
      __openclaw: { replyToId: sourceId, replyToMessage: result },
    },
  ];
  expect(pane.replyMessageStatus(sourceId)).toBe(expected);
  expect(pane.readReplyMessage(sourceId)).toBe(result?.message);
  pane.connectionGeneration += 1;
  state.connectionEpoch = pane.connectionGeneration;
  expect(pane.readReplyMessage(sourceId)).toBe(result?.message);
  expect(state.chatMessages).toHaveLength(1);
  expect(request).not.toHaveBeenCalled();
  state.chatMessages = [];
  expect(pane.readReplyMessage(sourceId)).toBeUndefined();
});

it.each([true, false])(
  "finds paginated replies or reports exhaustion (found: %s)",
  async (found) => {
    const target = {
      ...nativeHistoryMessage(1, "Original answer"),
      __openclaw: { id: sourceId, seq: 1 },
    };
    const request = vi.fn();
    request.mockResolvedValueOnce({
      messages: found ? [target] : [],
      historyOrigin: "current",
      sessionId: "reply-session",
      ...(found ? {} : { windowReset: true }),
    });
    if (!found) {
      request.mockResolvedValueOnce({
        ...page(pair(4), 4, true, 2),
        sessionId: "reply-session",
      });
    }
    const { pane, state } = fixture(request, found ? 6 : 4);
    if (found) {
      // The selected original can be beyond the newer edge of a retained window.
      state.chatHistoryPagination.hasMore = false;
    }
    const messageId = found ? sourceId : "missing-message";
    vi.spyOn(pane, "updateComplete", "get").mockReturnValue(Promise.resolve(true));
    const revealMessage = vi.spyOn(pane.transcript, "revealMessage").mockReturnValue(true);
    const navigation = pane.openReplyMessage(messageId);
    if (found) {
      expect(pane.currentReplyNavigationId(state.sessionKey)).toBe(sourceId);
      await vi.waitFor(() => expect(revealMessage).toHaveBeenCalledWith(sourceId));
      expect(request).toHaveBeenCalledExactlyOnceWith(
        "chat.history",
        {
          sessionKey: state.sessionKey,
          sessionId: "reply-session",
          messageId: sourceId,
          limit: 1,
          maxBytes: 256 * 1024,
          toolResultMaxChars: 2_000,
        },
        { signal: expect.any(AbortSignal) },
      );
    } else {
      await vi.waitFor(() => expect(state.lastError).toBe("Couldn’t open the original message."));
      expect(revealMessage).not.toHaveBeenCalled();
    }
    await navigation;
    expect(pane.currentReplyNavigationId(state.sessionKey)).toBeNull();
  },
);

it.each(["historical", undefined, "unrecognized"])(
  "reads an out-of-window reply without admission when origin is %s",
  async (historyOrigin) => {
    const target = {
      ...nativeHistoryMessage(1, "Earlier answer"),
      __openclaw: { id: sourceId, seq: 1 },
    };
    const request = vi.fn().mockResolvedValue({
      ...page([target]),
      historyOrigin,
      sessionId: "reply-session",
    });
    const { pane, state } = fixture(request);
    const messages = state.chatMessages;
    const pagination = state.chatHistoryPagination;
    const cache = [...state.chatMessagesBySession];
    const open = vi.spyOn(state, "handleOpenSidebar");
    const reveal = vi.spyOn(pane.transcript, "revealMessage");
    await pane.openReplyMessage(sourceId);
    expect(open).toHaveBeenCalledExactlyOnceWith({ kind: "markdown", content: "Earlier answer" });
    expect(state.chatMessages).toBe(messages);
    expect(state.chatHistoryPagination).toBe(pagination);
    expect([...state.chatMessagesBySession]).toEqual(cache);
    expect(reveal).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledExactlyOnceWith(
      "chat.history",
      expect.objectContaining({ messageId: sourceId, sessionId: "reply-session", limit: 1 }),
      { signal: expect.any(AbortSignal) },
    );
  },
);

it("rejects an unclassified reply from a different physical session", async () => {
  const request = vi
    .fn()
    .mockResolvedValue({ ...page([message]), historyOrigin: undefined, sessionId: "old-session" });
  const { pane, state } = fixture(request);
  const messages = state.chatMessages;
  const open = vi.spyOn(state, "handleOpenSidebar");
  await pane.openReplyMessage(sourceId);
  expect(state.lastError).toBe("Couldn’t open the original message.");
  expect(state.chatMessages).toBe(messages);
  expect(open).not.toHaveBeenCalled();
  expect(request).toHaveBeenCalledOnce();
});

it("abandons reply navigation when the pane switches sessions", async () => {
  const deferred = createDeferred<ReturnType<typeof page>>();
  const request = vi.fn(() => deferred.promise);
  const { pane, state } = fixture(request);
  const revealMessage = vi.spyOn(pane.transcript, "revealMessage");
  const open = vi.spyOn(state, "handleOpenSidebar");
  const navigation = pane.openReplyMessage(sourceId);
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
  state.sessionKey = "agent:main:other";
  pane.resetOlderMessagesViewport();
  deferred.resolve({ ...page([message]), historyOrigin: "historical" });
  await navigation;
  await flushDeferredRowPrune();
  expect(pane.currentReplyNavigationId(state.sessionKey)).toBeNull();
  expect(revealMessage).not.toHaveBeenCalled();
  expect(request).toHaveBeenCalledOnce();
  expect(open).not.toHaveBeenCalled();
});

it.each(["session", "agent", "connection"])(
  "retires a held reply reset across a successor %s",
  async (successor) => {
    const deferred = createDeferred<ReturnType<typeof page>>();
    const request = vi
      .fn()
      .mockResolvedValueOnce({ messages: [], windowReset: true, historyOrigin: "current" })
      .mockImplementationOnce(() => deferred.promise);
    const { pane, state } = fixture(request);
    const reveal = vi.spyOn(pane.transcript, "revealMessage");
    if (successor === "agent") {
      state.sessionKey = "global";
      state.assistantAgentId = "main";
    }
    const navigation = pane.openReplyMessage(sourceId);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    if (successor === "session") {
      state.sessionKey = "agent:main:other";
    } else if (successor === "agent") {
      state.assistantAgentId = "other";
    } else {
      state.connectionEpoch += 1;
    }
    state.lastError = "successor error";
    deferred.resolve(page(pair(4)));
    await navigation;
    expect(state.lastError).toBe("successor error");
    expect(reveal).not.toHaveBeenCalled();
  },
);

it("makes a reply lookup superseded by same-session history visibly retryable", async () => {
  const deferred = createDeferred<ReturnType<typeof page>>();
  const request = vi
    .fn()
    .mockImplementationOnce(() => deferred.promise)
    .mockResolvedValueOnce({ ...page(pair(4)), sessionId: "reply-session" });
  const { pane, state } = fixture(request);
  const navigation = pane.openReplyMessage(sourceId);
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
  const { loadChatHistory } = await import("./chat-history.ts");
  await loadChatHistory(state, { deferBranches: true, supersedeInFlight: true });
  deferred.resolve(page([]));
  await navigation;
  expect(state.lastError).toBe("Loading earlier messages was interrupted.");
});

it.each([true, false])(
  "keeps only a current search passage after a held source read (%s)",
  async (sameEntry) => {
    const deferred = createDeferred<ReturnType<typeof page> & { sessionId: string }>();
    const request = vi.fn(() => deferred.promise);
    const { pane } = fixture(request);
    pane.active = true;
    pane.presented = true;
    pane.routeMessageId = sourceId;
    const previousUrl = window.location.href;
    const route = new URL(previousUrl);
    route.searchParams.set("message", sourceId);
    route.searchParams.set("transcript", "reply-session");
    route.hash = "hit=first&line=1";
    window.history.replaceState(null, "", route);
    onTestFinished(() => window.history.replaceState(null, "", previousUrl));
    vi.spyOn(pane, "updateComplete", "get").mockReturnValue(Promise.resolve(true));
    const reveal = vi.spyOn(pane.transcript, "revealMessage").mockReturnValue(true);
    const replace = vi.spyOn(pane.context, "replace");
    const navigation = pane.openReplyMessage(sourceId, route);
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    const next = new URL(route);
    next.hash = "hit=second&line=2";
    if (!sameEntry) {
      next.searchParams.set("message", "other-entry");
    }
    window.history.replaceState(null, "", next);
    deferred.resolve({
      ...page([{ ...nativeHistoryMessage(1), __openclaw: { id: sourceId, seq: 1 } }]),
      sessionId: "reply-session",
    });
    await navigation;
    expect(request).toHaveBeenCalledOnce();
    if (sameEntry) {
      expect(reveal).toHaveBeenCalledOnce();
      expect(replace).toHaveBeenCalledWith("chat", expect.any(URL));
      expect(route.searchParams.has("message")).toBe(false);
      expect(route.hash).toBe("");
    } else {
      expect(reveal).not.toHaveBeenCalled();
      expect(replace).not.toHaveBeenCalled();
      expect(window.location.href).toBe(next.href);
    }
  },
);

it.each([true, false])("keeps only a current historical search passage (%s)", async (sameEntry) => {
  const deferred = createDeferred<ReturnType<typeof page> & { sessionId: string }>();
  const request = vi.fn(() => deferred.promise);
  const { pane, state } = fixture(request);
  const messages = state.chatMessages;
  pane.active = true;
  pane.presented = true;
  pane.routeMessageId = sourceId;
  const previousUrl = window.location.href;
  const route = new URL(previousUrl);
  route.searchParams.set("message", sourceId);
  route.searchParams.set("transcript", "reply-session");
  route.hash = "hit=first&line=0";
  window.history.replaceState(null, "", route);
  onTestFinished(() => window.history.replaceState(null, "", previousUrl));
  const open = vi.spyOn(state, "handleOpenSidebar");
  const reveal = vi.spyOn(pane.transcript, "revealMessage");
  const navigation = pane.openReplyMessage(sourceId, route);
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
  const next = new URL(route);
  next.hash = "hit=second&line=1";
  if (!sameEntry) {
    next.searchParams.set("message", "other-entry");
  }
  window.history.replaceState(null, "", next);
  const parts = ["First passage", "Second passage"].map((content, index) => ({
    role: "assistant",
    content,
    __openclaw: { id: sourceId, seq: 1 },
    openclawStreamFallback: {
      source: "segment",
      itemId: `passage-${index}`,
      replacementText: content,
      startLine: index,
      endLine: index + 1,
    },
  }));
  deferred.resolve({ ...page(parts), historyOrigin: "historical", sessionId: "reply-session" });
  await navigation;
  if (sameEntry) {
    expect(open).toHaveBeenCalledExactlyOnceWith({ kind: "markdown", content: "Second passage" });
  } else {
    expect(open).not.toHaveBeenCalled();
  }
  expect(state.chatMessages).toBe(messages);
  expect(reveal).not.toHaveBeenCalled();
  expect(request).toHaveBeenCalledOnce();
});

it("reports a historical original with no display text as unavailable", async () => {
  const request = vi.fn().mockResolvedValue({
    ...page([{ ...message, content: "  " }]),
    historyOrigin: "historical",
    sessionId: "reply-session",
  });
  const { pane, state } = fixture(request);
  const open = vi.spyOn(state, "handleOpenSidebar");
  const messages = state.chatMessages;
  await pane.openReplyMessage(sourceId);
  expect(state.lastError).toBe("Couldn’t open the original message.");
  expect(open).not.toHaveBeenCalled();
  expect(state.chatMessages).toBe(messages);
  expect(request).toHaveBeenCalledOnce();
});

const cappedOriginal = {
  ...message,
  content: "Original preview",
  __openclaw: { id: sourceId, truncated: true, reason: "display-cap" },
};

it.each(["historical", undefined])(
  "opens the bounded full original outside residency for origin %s",
  async (historyOrigin) => {
    const request = vi.fn(async (method: string) =>
      method === "chat.history"
        ? { ...page([cappedOriginal]), historyOrigin, sessionId: "reply-session" }
        : { ok: true, message },
    );
    const { pane, state } = fixture(request);
    const messages = state.chatMessages;
    const pagination = state.chatHistoryPagination;
    const cache = [...state.chatMessagesBySession];
    const open = vi.spyOn(state, "handleOpenSidebar");
    await pane.openReplyMessage(sourceId);
    expect(open).toHaveBeenCalledExactlyOnceWith({ kind: "markdown", content: "Original answer" });
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      "chat.history",
      "chat.message.get",
    ]);
    expect(request).toHaveBeenLastCalledWith(
      "chat.message.get",
      expect.objectContaining({
        messageId: sourceId,
        sessionId: "reply-session",
        maxChars: 500_000,
      }),
      { signal: expect.any(AbortSignal) },
    );
    expect(state.chatMessages).toBe(messages);
    expect(state.chatHistoryPagination).toBe(pagination);
    expect([...state.chatMessagesBySession]).toEqual(cache);
  },
);

it.each([{ ok: false, unavailableReason: "not_found" }, undefined])(
  "reports an unavailable full original without admitting its preview: %j",
  async (full) => {
    const request = vi.fn(async (method: string) =>
      method === "chat.history"
        ? { ...page([cappedOriginal]), historyOrigin: "historical", sessionId: "reply-session" }
        : full,
    );
    const { pane, state } = fixture(request);
    const messages = state.chatMessages;
    const open = vi.spyOn(state, "handleOpenSidebar");
    await pane.openReplyMessage(sourceId);
    expect(state.lastError).toBe("Couldn’t open the original message.");
    expect(open).not.toHaveBeenCalled();
    expect(state.chatMessages).toBe(messages);
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      "chat.history",
      "chat.message.get",
    ]);
  },
);

it("aborts an unanswered full-original read when its pane navigation retires", async () => {
  const response = createDeferred<{ ok: boolean; message: typeof message }>();
  let signal: AbortSignal | undefined;
  const request = vi.fn((method: string, _params: unknown, options?: { signal?: AbortSignal }) => {
    if (method === "chat.history") {
      return { ...page([cappedOriginal]), historyOrigin: "historical", sessionId: "reply-session" };
    }
    signal = options?.signal;
    const abort = () => response.reject(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    return response.promise.finally(() => signal?.removeEventListener("abort", abort));
  });
  const { pane, state } = fixture(request);
  const open = vi.spyOn(state, "handleOpenSidebar");
  const navigation = pane.openReplyMessage(sourceId);
  let settled = false;
  void navigation.finally(() => {
    settled = true;
  });
  try {
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    expect(signal).toBeInstanceOf(AbortSignal);
    pane.resetOlderMessagesViewport();
    expect(signal?.aborted).toBe(true);
    await vi.waitFor(() => expect(settled).toBe(true));
    expect(open).not.toHaveBeenCalled();
    expect(state.lastError).toBeNull();
  } finally {
    response.resolve({ ok: true, message });
    await navigation;
  }
});

it.each([
  {
    name: "a capped field",
    parts: [
      {
        ...cappedOriginal,
        __openclaw: { ...cappedOriginal["__openclaw"], truncatedField: "content" },
      },
    ],
  },
  {
    name: "a stream segment",
    parts: [
      {
        ...cappedOriginal,
        openclawStreamFallback: {
          source: "segment",
          itemId: "part",
          replacementText: "Original preview",
          startLine: 0,
          endLine: 0,
        },
      },
    ],
  },
  { name: "multiple parts", parts: [cappedOriginal, cappedOriginal] },
])("keeps $name in the selected source read", async ({ parts }) => {
  const request = vi.fn().mockResolvedValue({
    ...page(parts),
    historyOrigin: "historical",
    sessionId: "reply-session",
  });
  const { pane } = fixture(request);
  await pane.openReplyMessage(sourceId);
  expect(request).toHaveBeenCalledExactlyOnceWith(
    "chat.history",
    expect.objectContaining({ messageId: sourceId, limit: 1 }),
    { signal: expect.any(AbortSignal) },
  );
});
