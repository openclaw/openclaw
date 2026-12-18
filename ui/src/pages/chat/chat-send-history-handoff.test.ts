// @vitest-environment node
import { setImmediate as afterMicrotasks } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { setDictationAudioEnabled } from "../../app/settings.ts";
import * as dialogs from "../../components/confirm-dialog.ts";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import { createDictationAudio } from "./chat-dictation.test-support.ts";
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
import { admitHostQueueItems } from "./chat-outbox-recovery.test-support.ts";
import { moveQueuedChatMessage, resumeStoredChatOutboxes as drain } from "./chat-send-actions.ts";
import { chatOutboxDrainDependencies } from "./chat-send-delivery.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { queued } from "./chat-thread-fixtures.test-support.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";
import { beginQueuedMessageEdit, cancelQueuedMessageEdit } from "./queued-message-edit.ts";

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

async function establishedDictationChat(chatMessage: string) {
  const sessionKey = "agent:main:refresh";
  const sessionId = "established";
  const snapshot = {
    sessionId,
    sessionInfo: {
      key: sessionKey,
      kind: "direct",
      updatedAt: 1,
      sessionId,
      activeLeafEntryId: "current",
      hasActiveRun: false,
    },
    messages: [],
  } satisfies ChatHistoryResult;
  const history = createDeferred<ChatHistoryResult>();
  const read = vi.fn(async () => history.promise).mockResolvedValueOnce(snapshot);
  const support = createDeferred<{ supported: boolean; maxRequestBytes?: number }>();
  const check = vi.fn(() => support.promise);
  const send = vi.fn().mockResolvedValue({ status: "started" });
  const host = makeChatHost({
    sessionKey,
    currentSessionId: sessionId,
    chatMessage,
    requestHandlers: { "chat.history": read, "chat.dictationSupport": check, "chat.send": send },
  });
  const refresh = () => loadChatHistory(host, { deferBranches: true });
  await refresh();
  return { sessionId, snapshot, host, read, history, refresh, check, support, send };
}

it.each([
  "audio",
  "keep",
  "text",
  "during support",
  "replacement",
  "branch",
  "revoked",
  "cancel edit",
] as const)("keeps dictation in memory across an established chat refresh (%s)", async (mode) => {
  const { sessionId, snapshot, host, read, history, refresh, check, support, send } =
    await establishedDictationChat("Original words");
  const choice = vi.spyOn(dialogs, "showConfirmDialog").mockResolvedValue(mode === "text");
  const dictationAudio = createDictationAudio();
  let loading = mode === "during support" ? undefined : refresh();
  const sending = handleSendChat(host, undefined, { dictationAudio });
  try {
    if (!loading) {
      await vi.waitFor(() => expect(check).toHaveBeenCalledOnce());
      loading = refresh();
    }
    const oversized = mode === "keep" || mode === "text";
    support.resolve({ supported: true, ...(oversized ? { maxRequestBytes: 4 } : {}) });
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    expect(host.chatLoading).toBe(true);
    expect(send).not.toHaveBeenCalled();
    expect(listStoredChatOutboxes(host)).toEqual([]);
    if (mode === "cancel edit") {
      expect(beginQueuedMessageEdit(host, host.chatQueue[0]!.id)).toBe("started");
    } else if (mode === "replacement") {
      host.chatMessage = "Newer draft";
    } else if (mode === "revoked") {
      setDictationAudioEnabled(false);
    }
    const nextSession = mode === "replacement" ? "replacement" : sessionId;
    history.resolve({
      ...snapshot,
      sessionId: nextSession,
      sessionInfo: {
        ...snapshot.sessionInfo,
        sessionId: nextSession,
        activeLeafEntryId: mode === "branch" ? "other" : "current",
      },
    });
    if (mode === "cancel edit") {
      await loading;
      expect(send).not.toHaveBeenCalled();
      expect(cancelQueuedMessageEdit(host)).toBe(true);
    }
    await Promise.all([loading, sending]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(choice).toHaveBeenCalledTimes(oversized ? 1 : 0);
    expect(dictationAudio.available).toBe(false);
    if (mode === "keep" || mode === "replacement" || mode === "branch") {
      expect(host.chatMessage).toBe(mode === "replacement" ? "Newer draft" : "Original words");
      if (mode === "branch") {
        expect(host.chatError).toContain("Check the current branch");
      }
      await drain(host);
      expect(send).not.toHaveBeenCalled();
      return;
    }
    expect(send).toHaveBeenCalledOnce();
    const sent = findChatSendPayload(host);
    expect(sent).toMatchObject({
      sessionId,
      message: "Original words",
      expectedLeafEntryId: "current",
    });
    expect(sent.dictationAudio).toEqual(
      mode === "text" || mode === "revoked" ? undefined : { wavBase64: "clip" },
    );
  } finally {
    if (host.chatQueuedEdit) {
      cancelQueuedMessageEdit(host);
    }
    history.resolve(snapshot);
    support.resolve({ supported: true });
    await Promise.allSettled([loading, sending]);
    choice.mockRestore();
  }
});

it.each(["before support", "during support"])(
  "drains both texts in their new order after an idle refresh %s",
  async (timing) => {
    const { snapshot, host, history, refresh, check, support, send } =
      await establishedDictationChat("Dictated words");
    send.mockResolvedValue({ status: "ok" });
    let loading = timing === "before support" ? refresh() : undefined;
    const recording = createDictationAudio();
    const first = handleSendChat(host, undefined, { dictationAudio: recording });
    let peer: ReturnType<typeof handleSendChat> | undefined;
    try {
      if (!loading) {
        await vi.waitFor(() => expect(check).toHaveBeenCalledOnce());
        loading = refresh();
      }
      support.resolve({ supported: true });
      await afterMicrotasks();
      expect(host.chatLoading).toBe(true);
      expect(host.chatQueue).toHaveLength(1);
      host.chatMessage = "Send me first";
      peer = handleSendChat(host);
      await vi.waitFor(() => expect(host.chatQueue).toHaveLength(2));
      const [original, other] = host.chatQueue;
      expect(moveQueuedChatMessage(host, other!.id, original!.id)).toBe("moved");
      await vi.waitFor(() => expect(requestCalls(host.request, "chat.history")).toHaveLength(2));
      expect(send).not.toHaveBeenCalled();
      history.resolve(snapshot);
      await Promise.all([first, peer, loading]);
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
      await drain(host);
      expect(check).toHaveBeenCalledTimes(timing === "before support" ? 0 : 1);
      expect(host.chatMessage).toBe("");
      expect(host.chatError).toBeFalsy();
      expect(
        send.mock.calls.map(([payload]) => [payload.message, Boolean(payload.dictationAudio)]),
      ).toEqual([
        ["Send me first", false],
        ["Dictated words", false],
      ]);
      expect(host.chatQueue).toEqual([]);
      expect(recording.available).toBe(false);
    } finally {
      support.resolve({ supported: true });
      history.resolve(snapshot);
      await Promise.allSettled([first, peer, loading]);
    }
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
