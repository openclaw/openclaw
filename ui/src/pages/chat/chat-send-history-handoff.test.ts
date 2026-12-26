// @vitest-environment node
import { expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { retireChatHistoryRead } from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import {
  findChatSendPayload,
  makeChatHost,
  requestCalls,
  requireRecord,
} from "./chat-host.test-support.ts";
import { flushStoredChatOutbox } from "./chat-outbox-drain.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { admitHostQueueItems, idleChatHistory } from "./chat-outbox-recovery.test-support.ts";
import { resumeStoredChatOutboxes as drain } from "./chat-send-actions.ts";
import { chatOutboxDrainDependencies } from "./chat-send-delivery.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { queued } from "./chat-thread-fixtures.test-support.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";
useChatSendBrowserFixture();
function pendingHistory(active: boolean, overrides: Parameters<typeof makeChatHost>[0] = {}) {
  const history = createDeferred<ChatHistoryResult>();
  const result: ChatHistoryResult = {
    messages: [],
    sessionInfo: {
      key: "agent:main:main",
      activeLeafEntryId: active ? "active-leaf" : "held-enter-terminal",
      kind: "direct",
      updatedAt: 1,
      sessionId: "current-session",
      hasActiveRun: active,
      status: active ? "running" : "done",
      ...(active ? { activeRunIds: ["active"] } : {}),
    },
  };
  let reads = 0;
  const host = makeChatHost({
    sessionKey: "agent:main:main",
    currentSessionId: "current-session",
    ...(active ? { chatRunId: "active", chatMessage: "Steer" } : {}),
    ...overrides,
    requestHandlers: {
      "chat.history": () => (active && ++reads > 1 ? result : history.promise),
      "chat.send": active ? { status: "in_flight", runId: "steer-input" } : { status: "started" },
    },
  });
  return { history, result, host, loading: loadChatHistory(host, { deferBranches: true }) };
}

it.each(["in progress", "superseding", "starting at admission"] as const)(
  "sends once on the displayed branch before an established chat finishes refreshing (%s)",
  async (timing) => {
    const initial = idleChatHistory();
    initial.sessionInfo.sessionId = "conversation";
    initial.sessionInfo.activeLeafEntryId = "displayed";
    const refresh = createDeferred<ChatHistoryResult>();
    const history = vi.fn().mockResolvedValueOnce(initial).mockReturnValue(refresh.promise);
    const host = makeChatHost({
      requestHandlers: { "chat.history": history, "chat.send": { status: "started" } },
    });
    await loadChatHistory(host, { deferBranches: true });
    const reload = () => loadChatHistory(host, { deferBranches: true, supersedeInFlight: true });
    let loading = timing === "starting at admission" ? undefined : reload();
    const trailing = timing === "superseding" ? reload() : undefined;
    host.chatMessage = "Continue here";
    const sending = handleSendChat(host, undefined, {
      onOutboxAdmitted: () => {
        loading ??= reload();
      },
    });
    try {
      await vi.dynamicImportSettled();
      expect(host.chatLoading).toBe(true);
      expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
      expect(findChatSendPayload(host)).toMatchObject({
        sessionId: "conversation",
        expectedLeafEntryId: "displayed",
        message: "Continue here",
      });
    } finally {
      refresh.resolve({ ...initial, sessionInfo: { ...initial.sessionInfo, updatedAt: 2 } });
      await Promise.all([loading, trailing, sending]);
      host.sessions.dispose();
    }
    expect(history).toHaveBeenCalledTimes(trailing ? 3 : 2);
    expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
    expect(host.chatQueue).toEqual([]);
  },
);

it("sends two turns before a slow terminal refresh and keeps the newer reply", async () => {
  const initial = idleChatHistory();
  initial.sessionInfo.sessionId = "conversation";
  initial.sessionInfo.activeLeafEntryId = "displayed";
  const held = createDeferred<ChatHistoryResult>();
  const messages = ["First question", "First answer", "Next question", "Next answer"].map(
    (content, index) => ({ role: index % 2 ? "assistant" : "user", content }),
  );
  const history = vi
    .fn()
    .mockResolvedValueOnce(initial)
    .mockReturnValueOnce(held.promise)
    .mockResolvedValue({ ...initial, messages });
  const host = makeChatHost({
    requestHandlers: { "chat.history": history, "chat.send": { status: "ok", messageSeq: 2 } },
  });
  const sends = () =>
    requestCalls(host.request, "chat.send").map(([, params]) => requireRecord(params, "send"));
  await loadChatHistory(host, { deferBranches: true });
  vi.useFakeTimers();
  await handleSendChat(host, "First question");
  await vi.advanceTimersByTimeAsync(31_000);
  const sending = handleSendChat(host, "Next question");
  try {
    await vi.dynamicImportSettled();
    expect(host.chatLoading).toBe(true);
    expect(sends().map((p) => p.message)).toEqual(["First question", "Next question"]);
    expect(history).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
    held.resolve({ ...initial, messages: messages.slice(0, 2) });
    await sending;
    await vi.dynamicImportSettled();
    host.sessions.dispose();
  }
  expect(history).toHaveBeenCalledTimes(3);
  expect(sends()).toHaveLength(2);
  expect(host.chatMessages).toMatchObject(messages);
});

it("observes a completed turn after a routine refresh sampled the old history", async () => {
  const initial = idleChatHistory();
  initial.sessionInfo.sessionId = "conversation";
  initial.sessionInfo.activeLeafEntryId = "before";
  const held = createDeferred<ChatHistoryResult>();
  const history = vi
    .fn()
    .mockResolvedValueOnce(initial)
    .mockReturnValueOnce(held.promise)
    .mockResolvedValue({
      messages: [{ role: "assistant", content: "Done" }],
      sessionInfo: { ...initial.sessionInfo, activeLeafEntryId: "after" },
    });
  const host = makeChatHost({
    requestHandlers: { "chat.history": history, "chat.send": { status: "ok", messageSeq: 2 } },
  });
  await loadChatHistory(host, { deferBranches: true });
  const loading = loadChatHistory(host, { deferBranches: true });
  const sending = handleSendChat(host, "Finish now");
  try {
    await vi.dynamicImportSettled();
    expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
    await sending;
  } finally {
    held.resolve(initial);
    await Promise.all([loading, sending]);
    host.sessions.dispose();
  }
  expect(host.chatDisplayedLeafEntryId).toBe("after");
  expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
});

it.each(["empty", "explicitly empty", "nonempty", "nonempty with null leaf"] as const)(
  "distinguishes an empty view from missing branch information on refresh (%s)",
  async (view) => {
    const initial = idleChatHistory();
    initial.sessionInfo.sessionId = "conversation";
    if (view === "explicitly empty" || view === "nonempty with null leaf") {
      initial.sessionInfo.activeLeafEntryId = null;
    }
    const messages = view.startsWith("nonempty")
      ? [{ role: "assistant", content: "Earlier reply" }]
      : [];
    const refresh = createDeferred<ChatHistoryResult>();
    const host = makeChatHost({
      chatMessage: "Continue here",
      requestHandlers: {
        "chat.history": vi
          .fn()
          .mockResolvedValueOnce({ ...initial, messages })
          .mockReturnValue(refresh.promise),
        "chat.send": { status: "started" },
      },
    });
    await loadChatHistory(host, { deferBranches: true });
    const loading = loadChatHistory(host, { deferBranches: true });
    const sending = handleSendChat(host);
    const leaf = messages.length ? "confirmed" : null;
    try {
      await vi.dynamicImportSettled();
      expect(host.chatLoading).toBe(true);
      expect(requestCalls(host.request, "chat.send")).toHaveLength(leaf ? 0 : 1);
    } finally {
      refresh.resolve({
        messages,
        sessionInfo: { ...initial.sessionInfo, activeLeafEntryId: leaf },
      });
      await Promise.all([loading, sending]);
      host.sessions.dispose();
    }
    expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
    expect(findChatSendPayload(host)).toMatchObject({ expectedLeafEntryId: leaf });
  },
);

it("keeps a readiness wake that arrives while a foreground send leaves retired history", async () => {
  const { history, result, host, loading } = pendingHistory(false, { chatMessage: "Send once" });
  const delivery = vi.spyOn(chatOutboxDrainDependencies, "sendQueuedChatMessage");
  const submitting = handleSendChat(host, undefined, undefined, new Event("submit"));
  try {
    await vi.waitFor(() => expect(delivery).toHaveBeenCalledOnce());
    const runId = host.chatQueue[0]?.sendRunId;
    expect(runId).toBeTypeOf("string");
    expect(requestCalls(host.request, "chat.send")).toHaveLength(0);
    retireChatHistoryRead(host);
    const wakes = [
      flushStoredChatOutbox(host, chatOutboxDrainDependencies),
      flushStoredChatOutbox(host, chatOutboxDrainDependencies),
    ];
    history.resolve(result);
    await Promise.all([loading, submitting, ...wakes]);
    await vi.waitFor(() => expect(requestCalls(host.request, "chat.send")).toHaveLength(1));
    expect(findChatSendPayload(host)).toMatchObject({
      message: "Send once",
      idempotencyKey: runId,
    });
    expect(requestCalls(host.request, "chat.history")).toHaveLength(2);
    expect(host.chatQueue).toHaveLength(0);
  } finally {
    history.resolve(result);
    await Promise.all([loading, submitting]);
    host.sessions.dispose();
  }
});

it("keeps a recovered physical-session binding through a retired-history wake", async () => {
  const sessionKey = "agent:main:main";
  const sessionId = "current-session";
  const runId = "recovered-history-wake";
  const foreground = createDeferred<ChatHistoryResult>();
  const result: ChatHistoryResult = {
    messages: [],
    sessionInfo: {
      key: sessionKey,
      kind: "direct",
      updatedAt: 1,
      sessionId,
      hasActiveRun: false,
      status: "done",
    },
  };
  let foregroundRequested = false;
  const host = makeChatHost({
    sessionKey,
    currentSessionId: sessionId,
    chatQueue: [
      queued("recovered-input", "Retained before history", 1, "waiting-idle", {
        sendRunId: runId,
        routingSessionKey: sessionKey,
      }),
    ],
    requestHandlers: {
      "chat.history": (params: unknown) => {
        if (requireRecord(params, "history request").limit === 1 || foregroundRequested) {
          return result;
        }
        foregroundRequested = true;
        return foreground.promise;
      },
      "chat.send": { status: "started", runId, messageSeq: 1 },
    },
  });
  admitHostQueueItems(host);
  const stop = chatOutboxOwner(host).subscribe(host);
  expect(listStoredChatOutboxes(host)[0]?.queue[0]?.sessionId).toBeUndefined();
  const loading = loadChatHistory(host, { deferBranches: true });
  const delivery = vi.spyOn(chatOutboxDrainDependencies, "sendQueuedChatMessage");
  let resuming: ReturnType<typeof drain> | undefined;
  const wakes: Promise<unknown>[] = [];
  try {
    await vi.waitFor(() => expect(foregroundRequested).toBe(true));
    resuming = drain(host);
    await vi.waitFor(() => expect(delivery).toHaveBeenCalledOnce());
    expect(listStoredChatOutboxes(host)[0]?.queue[0]).toMatchObject({
      sessionId,
      sendRunId: runId,
    });
    expect(requestCalls(host.request, "chat.send")).toHaveLength(0);
    retireChatHistoryRead(host);
    wakes.push(
      flushStoredChatOutbox(host, chatOutboxDrainDependencies),
      flushStoredChatOutbox(host, chatOutboxDrainDependencies),
    );
    foreground.resolve(result);
    await Promise.all([loading, resuming, ...wakes]);
    await vi.waitFor(() => expect(requestCalls(host.request, "chat.send")).toHaveLength(1));
    expect(findChatSendPayload(host)).toMatchObject({
      sessionKey,
      sessionId,
      idempotencyKey: runId,
      message: "Retained before history",
    });
    expect(listStoredChatOutboxes(host)).toEqual([]);
  } finally {
    foreground.resolve(result);
    await Promise.all([loading, resuming, ...wakes]);
    stop();
    host.sessions.dispose();
  }
});

it("holds attachments across history settlement", async () => {
  const dataUrl = "data:text/plain;base64,aGVsbG8=";
  const { history, result, host, loading } = pendingHistory(false, {
    chatDisplayedLeafEntryId: "previous-leaf",
    chatAttachments: [{ id: "f", fileName: "a", mimeType: "text/plain", dataUrl, origin: "file" }],
  });
  const channel = new MessageChannel();
  const release = channel.port2.postMessage.bind(channel.port2);

  const postInput = vi.spyOn(channel.port2, "postMessage").mockImplementation(() => undefined);
  vi.spyOn(globalThis, "MessageChannel").mockImplementationOnce(function () {
    return channel;
  });
  const sending = handleSendChat(host, undefined, undefined, new Event("submit"));
  let runId: string | undefined;
  try {
    await vi.waitFor(() => expect(host.chatQueue).toHaveLength(1));
    expect(postInput).toHaveBeenCalledOnce();
    expect(requestCalls(host.request, "chat.send")).toHaveLength(0);
    runId = host.chatQueue[0]!.sendRunId;
    expect(runId).toBeTypeOf("string");
    expect(requestCalls(host.request, "chat.history")).toHaveLength(1);
    history.resolve(result);
    await loading;
    await Promise.all(
      [host, makeChatHost({ ...host, chatQueue: [] })].map((owner) => drain(owner)),
    );
    expect(requestCalls(host.request, "chat.send")).toHaveLength(0);
  } finally {
    history.resolve(result);
    release(undefined);
    await sending;
    [channel.port1, channel.port2].forEach((port) => port.close());
  }
  expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
  expect(findChatSendPayload(host)).toMatchObject({
    expectedLeafEntryId: "held-enter-terminal",
    idempotencyKey: runId,
    message: "",
    attachments: [expect.objectContaining({ fileName: "a", content: "aGVsbG8=" })],
  });
});

it.each([false, true])("steers after superseded history (refresh first: %s)", async (first) => {
  const admitted = createDeferred();
  const { history, result, host, loading } = pendingHistory(true);
  const { sessionKey } = host;
  let refresh = first
    ? loadChatHistory(host, { supersedeInFlight: true, deferBranches: true })
    : undefined;
  const sending = handleSendChat(host, undefined, {
    followUpMode: "steer",
    onOutboxAdmitted: () => admitted.resolve(),
  });
  try {
    await admitted.promise;
    expect(requestCalls(host.request, "chat.send")).toHaveLength(0);
    if (!first) {
      refresh = loadChatHistory(host, { supersedeInFlight: true, deferBranches: true });
    }
    history.resolve({
      ...result,
      sessionInfo: { ...result.sessionInfo!, activeLeafEntryId: "stale-leaf" },
    });
    await Promise.all([loading, refresh, sending]);
    expect(requestCalls(host.request, "chat.history")).toHaveLength(2);
    expect(host).toMatchObject({ chatDisplayedLeafEntryId: "active-leaf", chatRunId: "active" });
    expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
    const expectedInput = { sessionKey, message: "Steer", queueMode: "steer" };
    expect(findChatSendPayload(host)).toMatchObject(expectedInput);
  } finally {
    history.resolve(result);
    await Promise.all([loading, refresh, sending]);
    host.sessions.dispose();
  }
});
