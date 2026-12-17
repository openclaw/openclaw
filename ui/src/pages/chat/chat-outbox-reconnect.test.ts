/* @vitest-environment jsdom */
import { expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import { waitForFast } from "../../test-helpers/wait-for.ts";
import { makeChatHost, requestCalls, requireRecord } from "./chat-host.test-support.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { admitHostQueueItems, idleChatHistory } from "./chat-outbox-recovery.test-support.ts";
import { parkedChatQueueRows, setChatQueuePaused } from "./chat-queue-pause.ts";
import { keepVolatileQueuedMessage } from "./chat-queue.ts";
import {
  flushChatQueueForEvent,
  resumeStoredChatOutboxes,
  retryQueuedChatMessage,
} from "./chat-send-actions.ts";
import { deliverChatQueueItem } from "./chat-send-delivery.ts";
import { finishChatDeliveryAdmission, settleDeliverySettings } from "./chat-send-queue-state.ts";
import {
  getPendingChatPickerPatch,
  getPendingStoredChatPickerPatch,
  patchChatSessionSettings,
} from "./chat-settings-patches.ts";
import { queued } from "./chat-thread-fixtures.test-support.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";
import { handleAbortChat } from "./run-lifecycle.ts";

useChatSendBrowserFixture();

const ack = (status: string) => (params: unknown) => ({
  runId: requireRecord(params, "send").idempotencyKey,
  status,
});

it("flushes a stored folded Matrix DM outbox for its selected live conversation", async () => {
  const sessionKey = "agent:main:matrix:direct:@alice:example.org:thread:$Ab";
  const host = makeChatHost({
    sessionKey,
    chatQueue: [
      queued("retained-input", "Keep this input", 1, "waiting-idle", {
        sendRunId: "retained-matrix-send",
      }),
    ],
    requestHandlers: {
      "chat.history": idleChatHistory(sessionKey),
      "chat.send": ack("ok"),
    },
  });
  admitHostQueueItems(host);
  onTestFinished(chatOutboxOwner(host).subscribe(host));
  expect(listStoredChatOutboxes(host)[0]?.sessionKey).toBe(sessionKey.toLowerCase());

  await flushChatQueueForEvent(host);

  expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
  expect(requestCalls(host.request, "chat.send")[0]?.[1]).toMatchObject({
    sessionKey: sessionKey.toLowerCase(),
    message: "Keep this input",
    idempotencyKey: "retained-matrix-send",
  });
  await waitForFast(() => expect(host.chatQueue).toEqual([]));
});

it("holds unbound attempted sends until review has a conversation identity", async () => {
  const host = makeChatHost({
    currentSessionId: "reviewed-physical-session",
    chatQueue: [
      queued("unbound-attempt", "Retained input", 1, "waiting-reconnect", {
        sendRunId: "original-unbound-key",
        sendAttempts: 1,
      }),
    ],
    requestHandlers: { "chat.send": ack("ok") },
  });
  const sessionKey = host.sessionKey;
  admitHostQueueItems(host);
  onTestFinished(chatOutboxOwner(host).subscribe(host));

  await resumeStoredChatOutboxes(host);

  expect(requestCalls(host.request, "chat.send")).toEqual([]);
  expect(host.chatQueue[0]).toMatchObject({
    text: "Retained input",
    sendState: "held",
    sendRunId: "original-unbound-key",
    sendAttempts: 1,
  });
  host.currentSessionId = null;
  await retryQueuedChatMessage(host, "unbound-attempt", { source: "user" });
  expect(requestCalls(host.request, "chat.send")).toEqual([]);
  expect(listStoredChatOutboxes(host)[0]?.queue[0]?.sendState).toBe("held");
  host.currentSessionId = "reviewed-physical-session";
  chatOutboxOwner(host).syncHost(host);

  await retryQueuedChatMessage(host, "unbound-attempt", { source: "user" });

  const sends = requestCalls(host.request, "chat.send");
  expect(sends).toHaveLength(1);
  expect(sends[0]?.[1]).toMatchObject({
    sessionKey,
    sessionId: "reviewed-physical-session",
    idempotencyKey: "original-unbound-key",
    message: "Retained input",
  });
  await waitForFast(() => expect(host.chatQueue).toEqual([]));
});

it.each(["idle", "active"] as const)(
  "retries only the selected stopped message once the session is idle (initially %s)",
  async (initialState) => {
    const history = idleChatHistory();
    const host = makeChatHost({
      chatRunId: initialState === "active" ? "ongoing-run" : null,
      chatQueue: [
        queued("sibling", "Leave this parked", 1, "waiting-idle"),
        queued("target", "Retry this prompt", 2, "held"),
      ],
      requestHandlers: {
        "sessions.abort": { status: "aborted" },
        "chat.history": (): typeof history =>
          host.chatRunId
            ? {
                ...history,
                sessionInfo: { ...history.sessionInfo, hasActiveRun: true, status: "running" },
              }
            : history,
        "chat.send": ack("ok"),
      },
    });
    admitHostQueueItems(host);
    onTestFinished(chatOutboxOwner(host).subscribe(host));
    onTestFinished(() => setChatQueuePaused(host, false));

    await handleAbortChat(host, { scope: "session" });
    expect(parkedChatQueueRows(host)).toEqual(new Set(["sibling", "target"]));
    await retryQueuedChatMessage(host, "target", { source: "automatic", canDispatch: () => true });
    expect(requestCalls(host.request, "chat.send")).toEqual([]);
    expect(host.chatQueue.find((row) => row.id === "target")?.sendState).toBe("held");
    await retryQueuedChatMessage(host, "target", { source: "user" });
    if (initialState === "active") {
      expect(requestCalls(host.request, "chat.send")).toEqual([]);
      host.chatRunId = null;
      await flushChatQueueForEvent(host);
    }

    expect(requestCalls(host.request, "chat.send").map(([, params]) => params)).toMatchObject([
      { message: "Retry this prompt" },
    ]);
    expect(listStoredChatOutboxes(host)[0]?.queue).toMatchObject([{ id: "sibling" }]);
    expect(parkedChatQueueRows(host)?.has("sibling")).toBe(true);
  },
);

it("replays attempted durable and memory-only sends FIFO with their original keys", async () => {
  const attempted = (id: string, createdAt: number, text = `Attempted ${id}`): ChatQueueItem => ({
    id,
    text,
    createdAt,
    sendState: "waiting-reconnect",
    sendRunId: `run-${id}`,
    sessionId: "original-physical-session",
    sendAttempts: 1,
    sendRequestStartedAtMs: createdAt,
  });
  const host = makeChatHost({
    connected: false,
    currentSessionId: "original-physical-session",
    chatRunId: "stale-local-run",
    chatStream: "The socket missed this run's terminal event",
    chatQueue: [attempted("a", 1), attempted("c", 3)],
    requestHandlers: { "chat.send": ack("in_flight") },
  });
  admitHostQueueItems(host);
  onTestFinished(chatOutboxOwner(host).subscribe(host));
  keepVolatileQueuedMessage(
    host,
    host.sessionKey,
    { ...attempted("b", 2, "Memory-only attempt"), orderKey: 2 },
    undefined,
    { retryable: true },
  );

  await resumeStoredChatOutboxes(host);
  expect(requestCalls(host.request, "chat.send")).toEqual([]);

  host.connected = true;
  host.connectionEpoch += 1;
  await resumeStoredChatOutboxes(host);

  expect(
    requestCalls(host.request, "chat.send").map(
      (call) => requireRecord(call[1], "replayed send").idempotencyKey,
    ),
  ).toEqual(["run-a", "run-b", "run-c"]);
  expect(listStoredChatOutboxes(host)).toEqual([]);
  expect(host.chatQueue).toEqual([]);
  expect(chatOutboxOwner(host).hasVolatile(host, "b")).toBe(false);
});

it.each([false, true])(
  "delivers stored fallback but rejects another raw opaque route (explicit: %s)",
  async (explicit) => {
    const first = "agent:main:main:thread:$Ab";
    const second = "agent:main:main:thread:$ab";
    const host = makeChatHost({
      sessionKey: first,
      chatQueue: [
        queued("delivery-scope", "Retained input", 1, "waiting-idle", {
          sendRunId: "retained-route-id",
        }),
      ],
      requestHandlers: { "chat.history": idleChatHistory(first), "chat.send": ack("ok") },
    });
    admitHostQueueItems(host);
    onTestFinished(chatOutboxOwner(host).subscribe(host));
    const item = host.chatQueue[0]!;
    const result = await deliverChatQueueItem(
      host,
      item,
      explicit ? { routingSessionKey: second } : {},
    );
    expect(result).toBe(explicit ? "pending" : "sent");
    const sends = requestCalls(host.request, "chat.send");
    expect(sends).toHaveLength(explicit ? 0 : 1);
    if (!explicit) {
      expect(sends[0]?.[1]).toMatchObject({
        sessionKey: first.toLowerCase(),
        message: "Retained input",
        idempotencyKey: "retained-route-id",
      });
    }
  },
);

it.each([false, true])(
  "keeps stored fallback distinct from a captured raw route (explicit: %s)",
  async (explicit) => {
    const first = "agent:main:main:thread:$Ab";
    const second = "agent:main:main:thread:$ab";
    const host = makeChatHost({
      sessionKey: first,
      chatRunId: "busy",
      requestHandlers: {},
      chatQueue: [
        queued("scope-control", "Retained message", 1, "waiting-idle", {
          sendRunId: "same-idempotency",
        }),
      ],
    });
    admitHostQueueItems(host);
    onTestFinished(chatOutboxOwner(host).subscribe(host));
    const item = host.chatQueue[0]!;
    const storedKey = item.sessionKey!;
    const options = explicit ? { routingSessionKey: first } : undefined;
    expect(finishChatDeliveryAdmission(host, item, "durable", storedKey, options)).toBe("pending");
    const pending = createDeferred<boolean>();
    host.chatRunId = null;
    const settled = settleDeliverySettings(
      host,
      item,
      "durable",
      storedKey,
      {
        ...options,
        pendingSettings: pending.promise,
        previousDraft: "Restore me",
        previousAttachments: [],
      },
      () => "sent",
    );
    host.sessionKey = second;
    pending.resolve(false);
    expect(await settled).toBe("failed");
    expect(host.chatMessage).toBe(explicit ? "" : "Restore me");
    expect(storedKey).toBe(first.toLowerCase());
    if (explicit) {
      expect(listStoredChatOutboxes(host)[0]?.queue[0]).toMatchObject({
        sessionKey: storedKey,
        sendRunId: "same-idempotency",
        sendState: "failed",
      });
    }
  },
);

it("waits for a raw Matrix picker before delivering its stored outbox", async () => {
  const first = "agent:main:main:thread:$Ab";
  const second = "agent:main:main:thread:$ab";
  const host = makeChatHost({
    sessionKey: first,
    requestHandlers: {},
    chatQueue: [queued("held-picker", "Retained input", 1, "waiting-idle")],
  });
  admitHostQueueItems(host);
  onTestFinished(chatOutboxOwner(host).subscribe(host));
  const patch = createDeferred<Awaited<ReturnType<typeof host.sessions.patch>>>();
  const patchSpy = vi.spyOn(host.sessions, "patch").mockReturnValue(patch.promise);
  onTestFinished(() => patchSpy.mockRestore());
  const operation = patchChatSessionSettings(host, first, { model: "openai/test-model" });
  onTestFinished(async () => {
    patch.resolve(null);
    await operation;
  });
  const ownPending = getPendingChatPickerPatch(host, first);
  expect(ownPending).toBeDefined();
  expect(getPendingChatPickerPatch(host, second)).toBeUndefined();
  expect(getPendingStoredChatPickerPatch(host, second)).toBe(ownPending);
  const item = host.chatQueue[0]!;
  const deliver = vi.fn(() => "sent" as const);
  const settled = settleDeliverySettings(
    host,
    item,
    "durable",
    item.sessionKey!,
    undefined,
    deliver,
  );
  try {
    await Promise.resolve();
    expect(deliver).not.toHaveBeenCalled();
    expect(host.chatQueue[0]?.sendState).toBe("waiting-model");
  } finally {
    patch.resolve({ ok: true, path: "", key: first, entry: { sessionId: "matrix-session" } });
    await operation;
  }
  expect(await settled).toBe("sent");
  expect(deliver).toHaveBeenCalledOnce();
  expect(getPendingStoredChatPickerPatch(host, second)).toBeUndefined();
});

it.each([false, true])(
  "joins every colliding stored picker without changing raw identity (reject: %s)",
  async (reject) => {
    const first = "agent:main:main:thread:$Ab";
    const second = "agent:main:main:thread:$ab";
    const host = makeChatHost({ sessionKey: first, requestHandlers: {} });
    const a = createDeferred<Awaited<ReturnType<typeof host.sessions.patch>>>();
    const b = createDeferred<Awaited<ReturnType<typeof host.sessions.patch>>>();
    const spy = vi
      .spyOn(host.sessions, "patch")
      .mockImplementation((key) => (key === first ? a.promise : b.promise));
    onTestFinished(() => spy.mockRestore());
    const firstOperation = patchChatSessionSettings(host, first, { model: "openai/first" });
    const secondOperation = patchChatSessionSettings(host, second, { model: "openai/second" });
    onTestFinished(async () => {
      a.resolve(null);
      b.resolve(null);
      await Promise.all([firstOperation, secondOperation]);
    });
    expect(getPendingChatPickerPatch(host, first)).not.toBe(
      getPendingChatPickerPatch(host, second),
    );
    const joined = getPendingStoredChatPickerPatch(host, first)!;
    let finished = false;
    void joined.then(() => {
      finished = true;
    });
    a.resolve({ ok: true, path: "", key: first, entry: { sessionId: "first" } });
    await firstOperation;
    expect(finished).toBe(false);
    b.resolve(reject ? null : { ok: true, path: "", key: second, entry: { sessionId: "second" } });
    await secondOperation;
    expect(await joined).toBe(!reject);
    expect(getPendingStoredChatPickerPatch(host, first)).toBeUndefined();
  },
);

it("keeps the latest stored picker when its raw predecessor settles", async () => {
  const key = "agent:main:main:thread:$Ab";
  const host = makeChatHost({ sessionKey: key, requestHandlers: {} });
  const old = createDeferred<Awaited<ReturnType<typeof host.sessions.patch>>>();
  const next = createDeferred<Awaited<ReturnType<typeof host.sessions.patch>>>();
  const spy = vi
    .spyOn(host.sessions, "patch")
    .mockReturnValueOnce(old.promise)
    .mockReturnValueOnce(next.promise);
  onTestFinished(() => spy.mockRestore());
  const oldOperation = patchChatSessionSettings(host, key, { model: "openai/old" });
  const nextOperation = patchChatSessionSettings(host, key, { model: "openai/next" });
  onTestFinished(async () => {
    old.resolve(null);
    next.resolve(null);
    await Promise.all([oldOperation, nextOperation]);
  });
  const latest = getPendingChatPickerPatch(host, key);
  old.resolve({ ok: true, path: "", key, entry: { sessionId: "old" } });
  await oldOperation;
  expect(getPendingStoredChatPickerPatch(host, key.toLowerCase())).toBe(latest);
  next.resolve({ ok: true, path: "", key, entry: { sessionId: "next" } });
  await nextOperation;
  expect(getPendingStoredChatPickerPatch(host, key)).toBeUndefined();
});
