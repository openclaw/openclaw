// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../../test/helpers/promise.js";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { INTERRUPTED_SETTINGS_WAIT_ERROR } from "../../lib/chat/outbox-store-codec.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { loadChatHistory } from "./chat-history.ts";
import {
  expectNoRpc,
  expectRequestCounts,
  findChatSendPayload,
  makeChatHost,
  requireRecord,
} from "./chat-host.test-support.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { admitHostQueueItems, idleChatHistory } from "./chat-outbox-recovery.test-support.ts";
import {
  keepVolatileQueuedMessage,
  readQueuedMessageById,
  updateQueuedMessage,
} from "./chat-queue.ts";
import { resumeStoredChatOutboxes } from "./chat-send-actions.ts";
import { sendQueuedChatMessage } from "./chat-send-delivery.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { queued } from "./chat-thread-fixtures.test-support.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";
import { applyChatCacheSnapshot } from "./session-message-cache.ts";

const { prepareStreaming } = vi.hoisted(() => ({
  prepareStreaming: vi.fn<() => Promise<unknown>>().mockResolvedValue(undefined),
}));
vi.mock("../../components/markdown-live-loader.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../components/markdown-live-loader.ts")>()),
  loadStreamingMarkdown: prepareStreaming,
}));

useChatSendBrowserFixture();

beforeEach(() => {
  vi.doMock("./chat-send-delivery.runtime.ts", (importOriginal) => importOriginal());
});

afterEach(() => vi.doUnmock("./chat-send-delivery.runtime.ts"));

it.each([
  { timing: "at admission", intervening: false, required: true },
  { timing: "while loading transport", intervening: false, required: true },
  { timing: "after another refresh", intervening: true, required: true },
  { timing: "after another refresh", intervening: true, required: false },
  { timing: "after a same-branch append", intervening: true, required: false },
  { timing: "after a branch switch", intervening: true, required: false },
  { timing: "during a second reconciliation", intervening: true, required: true },
])(
  "waits only for required history $timing and uses the selected leaf (required: $required)",
  async ({ timing, intervening, required }) => {
    const initial = idleChatHistory();
    initial.sessionInfo.sessionId = "conversation";
    initial.sessionInfo.activeLeafEntryId = "previous";
    const refresh = createDeferred<ChatHistoryResult>();
    const history = vi.fn().mockResolvedValueOnce(initial).mockReturnValue(refresh.promise);
    const first = intervening ? createDeferred<ChatHistoryResult>() : undefined;
    const switched = timing === "after a branch switch";
    const appended =
      timing === "after a same-branch append"
        ? {
            messages: [{ role: "assistant", content: "One more reply" }],
            sessionInfo: { ...initial.sessionInfo, activeLeafEntryId: "appended" },
          }
        : initial;
    const selected = {
      ...initial,
      sessionInfo: { ...initial.sessionInfo, activeLeafEntryId: "selected" },
    };
    if (first) {
      history.mockReturnValueOnce(first.promise);
    }
    const host = makeChatHost({
      chatMessage: "On the selected branch",
      requestHandlers: { "chat.history": history, "chat.send": { status: "started" } },
    });
    await loadChatHistory(host, { deferBranches: true });
    const initialReconcile = timing === "during a second reconciliation";
    const loading = loadChatHistory(host, {
      deferBranches: true,
      reconcileBeforeSend: initialReconcile,
    });
    const start = createDeferred();
    const transport = createDeferred();
    if (timing !== "at admission") {
      vi.doMock("./chat-send-delivery.runtime.ts", async (importOriginal) => {
        start.resolve();
        await transport.promise;
        return importOriginal<typeof import("./chat-send-delivery.runtime.ts")>();
      });
    }
    let next: ReturnType<typeof loadChatHistory> | undefined;
    const reload = () => {
      next = loadChatHistory(host, { deferBranches: true, reconcileBeforeSend: required });
    };
    const sending = handleSendChat(host, undefined, {
      onOutboxAdmitted: timing === "at admission" ? reload : undefined,
    });
    try {
      if (timing !== "at admission") {
        if (initialReconcile) {
          first?.resolve(initial);
          await loading;
        }
        await awaitGateBeforeSettlement(start.promise, sending, "Delivery skipped transport");
        if (first && !initialReconcile) {
          if (switched) {
            void loadChatHistory(host, { deferBranches: true, reconcileBeforeSend: true });
          }
          first.resolve(switched ? selected : appended);
          await loading;
        }
        reload();
        transport.resolve();
      }
      if (required) {
        await vi.dynamicImportSettled();
        expectNoRpc(host.request, "chat.send");
      } else {
        await expect(sending).resolves.toBe(true);
        expect(findChatSendPayload(host)).toMatchObject({
          expectedLeafEntryId: switched ? "selected" : "previous",
        });
      }
      expect(host.chatLoading).toBe(true);
    } finally {
      first?.resolve(initial);
      transport.resolve();
      refresh.resolve(switched || required ? selected : appended);
      await Promise.all([loading, next, sending]);
      host.sessions.dispose();
    }
    expect(history).toHaveBeenCalledTimes(intervening ? 3 : 2);
    expectRequestCounts(host.request, { "chat.send": 1 });
    expect(findChatSendPayload(host)).toMatchObject({
      expectedLeafEntryId: switched || required ? "selected" : "previous",
    });
  },
);

it.each(["active run", "removed session", "first leaf", "changed leaf"] as const)(
  "does not send while history prepares a response (%s)",
  async (reason) => {
    const active = reason === "active run";
    const selected = reason === "first leaf" || reason === "changed leaf";
    const initial = idleChatHistory();
    initial.sessionInfo.sessionId = "conversation";
    initial.sessionInfo.activeLeafEntryId = reason === "first leaf" ? null : "displayed";
    const preparing = createDeferred();
    const release = createDeferred();
    const host = makeChatHost({
      requestHandlers: {
        "chat.history": vi
          .fn()
          .mockResolvedValueOnce(initial)
          .mockResolvedValue(
            active
              ? {
                  ...initial,
                  sessionInfo: {
                    ...initial.sessionInfo,
                    hasActiveRun: true,
                    activeRunIds: ["other"],
                    status: "running",
                  },
                  inFlightRun: { runId: "other", text: "Working", events: [] },
                }
              : selected
                ? {
                    hasMore: true,
                    olderCursor: "older",
                    messages: [{ role: "assistant", content: "First reply" }],
                    sessionInfo: { ...initial.sessionInfo, activeLeafEntryId: "first" },
                  }
                : { messages: [] },
          ),
        "chat.send": { status: "started", messageSeq: 3 },
      },
    });
    await loadChatHistory(host, { deferBranches: true });
    await import("./chat-send-delivery.runtime.ts");
    const module = active ? "./chat-history-live-stream.ts" : "./chat-history-held-gap.ts";
    vi.doMock(module, async (importOriginal) => {
      preparing.resolve();
      await release.promise;
      return importOriginal();
    });
    const loading = loadChatHistory(host, { deferBranches: true });
    let sending: ReturnType<typeof handleSendChat> | undefined;
    try {
      await awaitGateBeforeSettlement(preparing.promise, loading, "No response to prepare");
      sending = handleSendChat(host, "Queue for later");
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expectNoRpc(host.request, "chat.send");
    } finally {
      release.resolve();
      await Promise.all([loading, sending]);
      vi.doUnmock(module);
      host.sessions.dispose();
    }
    if (selected) {
      const payload = findChatSendPayload(host);
      expect(payload).toMatchObject({ sessionId: "conversation", expectedLeafEntryId: "first" });
      expect(host.request.mock.calls.filter(([method]) => method === "chat.send")).toHaveLength(1);
      return;
    }
    expectNoRpc(host.request, "chat.send");
    expect(host.chatQueue).toMatchObject([{ sendState: "waiting-idle", sendAttempts: 0 }]);
  },
);

it("sends once when a connected resume overlaps lazy delivery of a memory-only input", async () => {
  const requested = createDeferred();
  const transport = createDeferred();
  const firstAck = createDeferred();
  vi.doMock("./chat-send-delivery.runtime.ts", async (importOriginal) => {
    requested.resolve();
    await transport.promise;
    return importOriginal<typeof import("./chat-send-delivery.runtime.ts")>();
  });
  const denied = vi.spyOn(sessionStorage, "setItem").mockImplementation(() => {
    throw new DOMException("quota exceeded", "QuotaExceededError");
  });
  const sessionId = "connected-session";
  const history = idleChatHistory();
  history.sessionInfo.sessionId = sessionId;
  const keys: unknown[] = [];
  const host = makeChatHost({
    currentSessionId: sessionId,
    chatMessage: "Send only once",
    requestHandlers: {
      "chat.history": history,
      "chat.send": async (params: unknown) => {
        const runId = requireRecord(params, "connected send").idempotencyKey;
        keys.push(runId);
        if (keys.length === 1) {
          await firstAck.promise;
        }
        return { runId, status: "started", messageSeq: 1 };
      },
    },
  });
  const owner = chatOutboxOwner(host);
  const stop = owner.subscribe(host);
  const submitting = handleSendChat(host, undefined, undefined, new Event("submit"));
  try {
    await requested.promise;
    expect(denied).toHaveBeenCalled();
    expect(host.chatQueue).toMatchObject([{ text: "Send only once", sendAttempts: 0 }]);
    const { id, sendRunId } = host.chatQueue[0]!;
    expect(sendRunId).toBeTypeOf("string");
    expect(owner.hasVolatile(host, id)).toBe(true);
    expect(owner.durable(host, id)).toBeUndefined();
    expectNoRpc(host.request, "chat.send");
    const resuming = resumeStoredChatOutboxes(host);
    transport.resolve();
    await Promise.race([submitting, resuming]);
    firstAck.resolve();
    await Promise.all([submitting, resuming]);
    expect(keys).toEqual([sendRunId]);
    expect(findChatSendPayload(host)).toMatchObject({ sessionId, message: "Send only once" });
    expect(host.chatQueue).toEqual([]);
  } finally {
    transport.resolve();
    firstAck.resolve();
    await submitting;
    stop();
    host.sessions.dispose();
  }
});

it.each(
  (["durable", "memory"] as const).flatMap((storageMode) =>
    (["ready", "rejected", "connection replaced", "row replaced", "cancelled"] as const).map(
      (scenario) => ({ storageMode, scenario }),
    ),
  ),
)(
  "retains $storageMode send ownership while preparing transport ($scenario)",
  async ({ storageMode, scenario }) => {
    const sessionKey = "agent:main:send-preparation";
    const item = queued("prepared-send", "Send after transport preparation", 1, "waiting-idle", {
      sessionKey,
      agentId: "main",
      sendAttempts: 0,
    });
    const host = makeChatHost({
      sessionKey,
      currentSessionId: "send-preparation-session",
      chatQueue: storageMode === "durable" ? [item] : [],
      requestHandlers: { "chat.send": { status: "ok", messageSeq: 1 } },
    });
    if (storageMode === "durable") {
      admitHostQueueItems(host);
    } else {
      keepVolatileQueuedMessage(host, sessionKey, item);
    }
    const ready = createDeferred();
    const requested = createDeferred();
    const previousError = host.chatError;
    vi.doMock("./chat-send-delivery.runtime.ts", async (importOriginal) => {
      requested.resolve();
      await ready.promise;
      return importOriginal<typeof import("./chat-send-delivery.runtime.ts")>();
    });
    let canDispatch = true;
    const sending = sendQueuedChatMessage(host, item.id, {
      storageMode,
      canDispatch: () => canDispatch,
    });
    const expectQueued = (fields: Partial<ChatQueueItem>) =>
      expect(readQueuedMessageById(host, item.id)).toMatchObject({
        text: item.text,
        sendAttempts: 0,
        ...fields,
      });
    try {
      await requested.promise;
      expectNoRpc(host.request, "chat.send");
      expectQueued({});
      if (scenario === "connection replaced") {
        host.connectionEpoch += 1;
      } else if (scenario === "row replaced") {
        updateQueuedMessage(host, item.id, (current) => ({
          ...current,
          text: "Newer queued text",
        }));
      } else if (scenario === "cancelled") {
        canDispatch = false;
      }
      if (scenario === "ready") {
        ready.resolve();
      } else {
        ready.reject(new Error("Synthetic transport unavailable"));
      }
      const result = await sending;
      if (scenario === "ready") {
        expect(result).toBe("sent");
        expect(findChatSendPayload(host)).toMatchObject({ sessionKey, message: item.text });
      } else {
        expectNoRpc(host.request, "chat.send");
        const pending = scenario === "connection replaced" || scenario === "row replaced";
        const error =
          scenario === "cancelled"
            ? INTERRUPTED_SETTINGS_WAIT_ERROR
            : expect.stringContaining("Synthetic transport unavailable");
        expect(result).toBe(pending ? "pending" : "failed");
        expectQueued({
          text: scenario === "row replaced" ? "Newer queued text" : item.text,
          sendState: pending ? "waiting-idle" : "failed",
          ...(!pending ? { sendError: error } : {}),
        });
        expect(host.chatError).toEqual(pending ? previousError : error);
        if (!pending) {
          expect(host.lastError).toEqual(error);
        }
      }
    } finally {
      ready.resolve();
      await sending;
      host.sessions.dispose();
    }
  },
);

it.each(["pending", "failed"] as const)("sends with a %s streaming formatter", async (state) => {
  const ready = createDeferred();
  prepareStreaming.mockImplementationOnce(() => ready.promise);
  if (state === "failed") {
    ready.reject(new Error("Streaming formatter unavailable"));
  }
  const sessionKey = "agent:main:send-preparation";
  const item = queued("formatter-send", "Send once", 1, "waiting-idle", {
    sessionKey,
    agentId: "main",
    sendAttempts: 0,
  });
  const host = makeChatHost({
    sessionKey,
    currentSessionId: "formatter-session",
    chatQueue: [item],
    requestHandlers: { "chat.send": { status: "ok", messageSeq: 1 } },
  });
  admitHostQueueItems(host);
  let result: string | undefined;
  const sending = sendQueuedChatMessage(host, item.id, {}, sessionKey).then((sent) => {
    result = sent;
  });
  try {
    await expect.poll(() => result, { timeout: 5_000 }).toBe("sent");
    expect(findChatSendPayload(host)).toMatchObject({ sessionKey, message: item.text });
  } finally {
    ready.resolve();
    await sending;
    host.sessions.dispose();
  }
});

it.each(["ready", "startup"] as const)(
  "parks an ordinary send if a direct run starts during transport preparation (%s history)",
  async (pane) => {
    const sessionKey = "agent:main:main";
    const history = createDeferred<ChatHistoryResult>();
    const requested = createDeferred();
    const transport = createDeferred();
    const host = makeChatHost({
      sessionKey,
      chatMessage: "Wait for the new reply",
      requestHandlers: {
        "chat.startup": () => history.promise,
        "chat.send": { status: "started", runId: "outgoing", messageSeq: 1 },
      },
    });
    applyChatCacheSnapshot(host, {
      messages: [],
      sessionId: "current-session",
      displayedLeafEntryId: "cached-leaf",
      pagination: { hasMore: false, completeSnapshot: true },
    });
    const loaded = loadChatHistory(host, { startup: true, deferBranches: true });
    const idle = () =>
      history.resolve({
        messages: [],
        sessionInfo: {
          key: sessionKey,
          sessionId: "current-session",
          hasActiveRun: false,
          status: "done",
          kind: "direct",
          updatedAt: 2,
        },
      });
    if (pane === "ready") {
      idle();
      await loaded;
    }
    vi.doMock("./chat-send-delivery.runtime.ts", async (importOriginal) => {
      requested.resolve();
      await transport.promise;
      return importOriginal<typeof import("./chat-send-delivery.runtime.ts")>();
    });
    const sending = handleSendChat(host, undefined, { followUpMode: "steer" });
    try {
      await vi.waitFor(() => expect(host.chatQueue).toHaveLength(1));
      const id = host.chatQueue[0]!.id;
      if (pane === "startup") {
        expect(chatOutboxOwner(host).durable(host, id)?.queue[0]?.queueMode).toBe("steer");
        idle();
      }
      await requested.promise;
      const durableRow = () => chatOutboxOwner(host).durable(host, id)?.queue[0];
      expect(durableRow()).toMatchObject({ text: "Wait for the new reply", sendAttempts: 0 });
      expect(durableRow()?.queueMode).toBeUndefined();
      host.chatRunId = "newer-run";
      host.chatStream = "Newer live reply";
      transport.resolve();
      await sending;
      expectNoRpc(host.request, "chat.send");
      expect(durableRow()).toMatchObject({ sendState: "waiting-idle", sendAttempts: 0 });
      expect(host.chatRunId).toBe("newer-run");
      expect(host.chatStream).toBe("Newer live reply");
    } finally {
      idle();
      transport.resolve();
      await loaded;
      await sending;
      host.sessions.dispose();
    }
  },
);
