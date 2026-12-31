/* @vitest-environment jsdom */
import { GatewayPayloadLimitError } from "@openclaw/gateway-client/browser";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { ChatAttachment, ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import { outboxStorageScope } from "../../lib/chat/outbox-store-scope.ts";
import {
  captureChatOutboxAdmission,
  storageTargetForComposer,
  storedChatOutboxScopeKey,
  subscribeStoredChatOutboxChanges,
} from "../../lib/chat/outbox-store.ts";
import { projectSource } from "../../lib/reactive/projection.ts";
import { sessionsResult } from "../../lib/sessions/session-capability.test-support.ts";
import { useFakeClock } from "../../test-helpers/fake-clock.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { gatewayRequestError } from "../../test-helpers/gateway-errors.test-support.ts";
import { gatewayEventFrame } from "../../test-helpers/gateway-frames.test-support.ts";
import { mountSolid } from "../../test-helpers/solid-render.tsx";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { waitForFast } from "../../test-helpers/wait-for.ts";
import {
  createStagedAttachment,
  reloadChatDocumentStorage,
} from "./chat-delivery-attachments.test-support.ts";
import { syncSelectedSessionMessageSubscription } from "./chat-history-subscription.ts";
import { loadChatHistory } from "./chat-history.ts";
import { makeChatHost, requestCalls, requireRecord } from "./chat-host.test-support.ts";
import { groupedToolOutputReader } from "./chat-live-tool-output-demand.ts";
import {
  resumeStoredChatOutboxes as resumeStoredWithDependencies,
  scheduleStoredChatOutboxDrain,
} from "./chat-outbox-drain.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { subscribeChatOutboxQueue } from "./chat-outbox-queue.ts";
import {
  admitHostQueueItems,
  createQueuedLocalCommand,
  idleChatHistory,
} from "./chat-outbox-recovery.test-support.ts";
import { admitAndSubscribe } from "./chat-outbox-subscription.test-support.ts";
import { shouldRenderQueuedSendInThread } from "./chat-progress.ts";
import { parkedChatQueueRows, setChatQueuePaused } from "./chat-queue-pause.ts";
import { markQueuedChatSendsWaitingForReconnect } from "./chat-queue-reconnect.ts";
import {
  keepVolatileQueuedMessage,
  removeQueuedMessage,
  updateQueuedMessage,
} from "./chat-queue.ts";
import {
  flushChatQueueForEvent,
  resumeStoredChatOutboxes,
  resumeChatQueue,
  retryQueuedChatMessage,
} from "./chat-send-actions.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import {
  chatOutboxDrainDependencies,
  deliverChatQueueItem,
  sendQueuedChatMessage,
} from "./chat-send-delivery.ts";
import {
  finishChatDeliveryAdmission,
  settleDeliverySettings,
  waitForQueuedChatHistory,
  resolveQueuedChatLeaf,
} from "./chat-send-queue-state.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import {
  chatOfflineQueueStorageError,
  chatQueueCleanupError,
  retireDeliveredQueuedUserTurn,
} from "./chat-send-support.ts";
import {
  getPendingChatPickerPatch,
  getPendingStoredChatPickerPatch,
  patchChatSessionSettings,
} from "./chat-settings-patches.ts";
import { queued } from "./chat-thread-fixtures.test-support.ts";
import { renderChatQueueSolid } from "./components/chat-composer-queue.tsx";
import {
  admitStoredChatComposerQueueItemResult,
  updateStoredChatComposerQueueItems,
} from "./composer-queue-persistence.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";
import { handleAbortChat } from "./run-lifecycle.ts";

useChatSendBrowserFixture();

const first = "agent:main:main:thread:$Ab";
const second = "agent:main:main:thread:$ab";

const ack = (status: string) => (params: unknown) => ({
  runId: requireRecord(params, "send").idempotencyKey,
  status,
});

async function saveOffline(leaf: string | null | undefined, ...messages: string[]) {
  const prior = makeChatHost({
    connected: false,
    currentSessionId: "original",
    chatDisplayedLeafEntryId: leaf,
    requestHandlers: {},
  });
  for (const text of messages) {
    prior.chatMessage = text;
    await handleSendChat(prior);
  }
  expect(requestCalls(prior.request, "chat.send")).toHaveLength(0);
  expect(prior.chatQueue).toHaveLength(messages.length);
  return prior.chatQueue;
}

function advertiseIdle(host: ReturnType<typeof makeChatHost>) {
  host.hello = { ...host.hello!, features: { capabilities: ["chat.send.requireIdle"] } };
}

function makeAnchoredHost(requestHandlers: Record<string, unknown>) {
  return makeChatHost({
    currentSessionId: "original",
    chatDisplayedLeafEntryId: "anchor",
    requestHandlers,
  });
}

function subscribeAndResumeIdle(host: ReturnType<typeof makeChatHost>) {
  advertiseIdle(host);
  onTestFinished(chatOutboxOwner(host).subscribe(host));
  return resumeStoredChatOutboxes(host);
}

function subscribeWithPeer(host: ReturnType<typeof makeChatHost>) {
  const owner = admitAndSubscribe(host);
  const peer = makeChatHost({
    client: host.client,
    sessionKey: second,
    confirmConversationReset: async () => true,
  });
  onTestFinished(owner.subscribe(peer));
  return { owner, peer };
}

async function saveOfflineRecording() {
  const content = "UklGRiYAAABXQVZFZm10IBAAAAABAAEAIlYAAESsAAACABAAZGF0YQIAAAAAAA==";
  const attachments: ChatAttachment[] = [
    {
      id: "pending-clip",
      fileName: "mic.wav",
      mimeType: "audio/wav",
      dataUrl: `data:audio/wav;base64,${content}`,
      recordedAudio: true,
    },
  ];
  const prior = makeChatHost({
    connected: false,
    currentSessionId: "original",
    chatDisplayedLeafEntryId: "anchor",
    chatAttachments: attachments,
    requestHandlers: {},
  });
  await handleSendChat(prior);
  const saved = prior.chatQueue[0]!;
  expect(saved).toMatchObject({
    sendState: "waiting-reconnect",
    sendAttempts: 0,
    attachmentPayload: expect.anything(),
  });
  return { prior, saved, attachments, content };
}

it("keeps a saved recording without a destination until the user retries it", async () => {
  const { saved, attachments, content } = await saveOfflineRecording();
  reloadChatDocumentStorage(attachments);
  const host = makeAnchoredHost({ "chat.send": ack("ok") });
  await subscribeAndResumeIdle(host);
  expect(requestCalls(host.request, "chat.send")).toHaveLength(0);
  expect(host.chatQueue[0]).toMatchObject({
    sendState: "failed",
    sendAttempts: 0,
    sendError: expect.stringMatching(/verify.*recording.*Play.*Retry/iu),
    attachments: [{ recordedAudio: true }],
  });
  expect(shouldRenderQueuedSendInThread(host.chatQueue[0]!)).toBe(true);
  await retryQueuedChatMessage(host, saved.id, { source: "user" });
  expect(requestCalls(host.request, "chat.send").map(([, params]) => params)).toMatchObject([
    { attachments: [{ type: "native-audio", content }] },
  ]);
  expect(requestCalls(host.request, "chat.send")[0]?.[2]).not.toHaveProperty("resentOnReconnect");
});

it("retries a stopped legacy recording only with a user click and its original receipt", async () => {
  const { prior, saved, attachments, content } = await saveOfflineRecording();
  const retryAbortedAttempt = crypto.randomUUID();
  expect(
    updateQueuedMessage(prior, saved.id, (item) => ({
      ...item,
      offlineTarget: "guarded",
      sendState: "held",
      sendAttempts: 1,
      retryAbortedAttempt,
    })),
  ).toBeTruthy();
  reloadChatDocumentStorage(attachments);
  const host = makeAnchoredHost({ "chat.send": ack("started") });
  await subscribeAndResumeIdle(host);
  expect(host.chatQueue[0]).toMatchObject({ sendState: "held", retryAbortedAttempt });
  await retryQueuedChatMessage(host, saved.id, { source: "automatic", canDispatch: () => true });
  expect(requestCalls(host.request, "chat.send")).toHaveLength(0);
  await retryQueuedChatMessage(host, saved.id, { source: "user" });
  expect(requestCalls(host.request, "chat.send").map(([, params]) => params)).toMatchObject([
    {
      idempotencyKey: saved.sendRunId,
      requireIdle: true,
      retryAbortedAttempt,
      attachments: [{ type: "native-audio", content }],
    },
  ]);
  expect(requestCalls(host.request, "chat.send")[0]?.[2]).not.toHaveProperty("resentOnReconnect");
});

it("dispatches an anchored reconnect without loading the history fallback", async () => {
  const [item] = await saveOffline("anchor", "Reserved on the train");
  const winner = createDeferred<string>();
  const release = createDeferred();
  const host = makeChatHost({
    currentSessionId: null,
    requestHandlers: {
      "chat.send": (params: unknown) => {
        winner.resolve("send");
        return ack("ok")(params);
      },
    },
  });
  advertiseIdle(host);
  onTestFinished(chatOutboxOwner(host).subscribe(host));
  vi.doMock("./chat-outbox-readiness.ts", async (load) => {
    winner.resolve("history");
    await release.promise;
    return load<typeof import("./chat-outbox-readiness.ts")>();
  });
  const drain = resumeStoredChatOutboxes(host);
  try {
    expect(await Promise.race([winner.promise, drain.then(() => "stopped")])).toBe("send");
    expect(requestCalls(host.request, "chat.send")[0]?.[1]).toMatchObject({
      requireIdle: true,
      idempotencyKey: item!.sendRunId,
      expectedSessionId: "original",
      expectedLeafEntryId: "anchor",
    });
  } finally {
    release.resolve();
    vi.doUnmock("./chat-outbox-readiness.ts");
    await drain;
  }
});

it("starts the legacy idle check while loading recovery, but waits to deliver", async () => {
  const [item] = await saveOffline("anchor", "Waiting for the connection");
  const history = idleChatHistory();
  history.sessionInfo.sessionId = "original";
  const host = makeChatHost({
    currentSessionId: null,
    requestHandlers: {
      "sessions.describe": { session: history.sessionInfo },
      "chat.send": ack("ok"),
    },
  });
  onTestFinished(chatOutboxOwner(host).subscribe(host));
  const started = createDeferred();
  const release = createDeferred();
  vi.doMock("./chat-outbox-readiness.ts", async (load) => {
    started.resolve();
    await release.promise;
    return load<typeof import("./chat-outbox-readiness.ts")>();
  });
  const drain = resumeStoredChatOutboxes(host);
  try {
    await Promise.race([started.promise, drain]);
    expect(requestCalls(host.request, "sessions.describe")).toHaveLength(1);
    expect(requestCalls(host.request, "chat.send")).toHaveLength(0);
  } finally {
    release.resolve();
    await drain;
    vi.doUnmock("./chat-outbox-readiness.ts");
  }
  const sends = requestCalls(host.request, "chat.send");
  expect(sends).toHaveLength(1);
  expect(sends[0]?.[1]).toMatchObject({
    idempotencyKey: item!.sendRunId,
    expectedLeafEntryId: "anchor",
  });
  expect(sends[0]?.[1]).not.toHaveProperty("requireIdle");
});

it.each([
  { capable: true, leaf: "anchor", firstRequest: "chat.send" },
  { capable: false, leaf: "anchor", firstRequest: "sessions.describe" },
  { capable: true, leaf: null, firstRequest: "chat.history" },
  { capable: true, leaf: undefined, firstRequest: "chat.history" },
])(
  "restores offline input before startup replies: capability $capable, leaf $leaf",
  async ({ capable, leaf, firstRequest }) => {
    const [input] = await saveOffline(leaf, "Retained input");
    const gate = createDeferred();
    const history = idleChatHistory();
    history.sessionInfo.sessionId = "original";
    const recovering = createDeferred();
    const held = (value: unknown) => () => gate.promise.then(() => value);
    const heldRecovery = (value: unknown) => () => {
      recovering.resolve();
      return gate.promise.then(() => value);
    };
    const host = makeChatHost({
      currentSessionId: null,
      requestHandlers: {
        "sessions.subscribe": held({ sessions: [] }),
        "chat.startup": held(history),
        "chat.history": heldRecovery(history),
        "sessions.describe": heldRecovery({ session: history.sessionInfo }),
        "chat.send": heldRecovery({ runId: input!.sendRunId, status: "started", messageSeq: 1 }),
      },
    });
    if (capable) {
      advertiseIdle(host);
    }
    onTestFinished(chatOutboxOwner(host).subscribe(host));
    expect(host.chatQueue[0]?.expectedLeafEntryId).toBe(leaf);
    const subscribe = host.client!.request("sessions.subscribe", {});
    const startup = loadChatHistory(host, { startup: true, deferBranches: true });
    const drain = resumeStoredChatOutboxes(host);
    try {
      await Promise.race([recovering.promise, drain]);
      expect(host.request.mock.calls.map(([method]) => method)).toEqual([
        "sessions.subscribe",
        "chat.startup",
        firstRequest,
      ]);
      expect(listStoredChatOutboxes(host)[0]?.queue[0]?.sendRunId).toBe(input!.sendRunId);
    } finally {
      gate.resolve();
      await Promise.all([subscribe, startup, drain]);
    }
    const sends = requestCalls(host.request, "chat.send");
    expect(sends).toHaveLength(1);
    const params = requireRecord(sends[0]![1], "offline send");
    expect(params).toMatchObject({
      sessionId: "original",
      expectedSessionId: "original",
      idempotencyKey: input!.sendRunId,
    });
    expect(params.expectedLeafEntryId).toBe(leaf);
    expect(params.requireIdle).toBe(capable && leaf ? true : undefined);
    expect(listStoredChatOutboxes(host)).toEqual([]);
  },
);

it("does not request ordinary idle admission for an offline bang command", async () => {
  const [item] = await saveOffline("anchor", "!echo");
  const history = idleChatHistory();
  history.sessionInfo.sessionId = "original";
  const host = makeChatHost({
    currentSessionId: "original",
    requestHandlers: { "chat.history": history, "chat.send": ack("started") },
  });
  await subscribeAndResumeIdle(host);
  const [send] = requestCalls(host.request, "chat.send");
  expect(send?.[1]).toMatchObject({ message: "!echo", idempotencyKey: item!.sendRunId });
  expect(send?.[1]).not.toHaveProperty("requireIdle");
  expect(requestCalls(host.request, "chat.history")).toHaveLength(1);
});

it.each(["original", "replacement", null])(
  "keeps the original target when idle history omits its ID (visible: %s)",
  async (currentSessionId) => {
    await saveOffline(undefined, "Queued behind an attachment");
    const host = makeChatHost({
      currentSessionId,
      requestHandlers: { "chat.history": idleChatHistory(), "chat.send": ack("started") },
    });
    onTestFinished(chatOutboxOwner(host).subscribe(host));
    await resumeStoredChatOutboxes(host);
    const sends = requestCalls(host.request, "chat.send");
    if (currentSessionId === "original") {
      expect(sends.map(([, params]) => params)).toMatchObject([
        { sessionId: "original", expectedSessionId: "original" },
      ]);
    } else {
      expect(sends).toEqual([]);
      expect(host.chatQueue[0]?.sendState).toBe("failed");
    }
  },
);

it.each(["busy", "rejected"] as const)(
  "keeps the offline head ahead of later inputs after %s",
  async (mode) => {
    useFakeClock();
    const [a, b] = await saveOffline("anchor", "A", "B");
    const send = vi.fn(ack("ok")).mockRejectedValueOnce(
      new GatewayRequestError(
        mode === "busy"
          ? {
              code: "UNAVAILABLE",
              message: "Busy",
              retryable: true,
              details: { reason: "chat-session-busy" },
            }
          : { code: "INVALID_REQUEST", message: "Review the target" },
      ),
    );
    const history = idleChatHistory();
    history.sessionInfo.sessionId = "original";
    const host = makeAnchoredHost({ "chat.send": send, "chat.history": history });
    await subscribeAndResumeIdle(host);
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[0]).toMatchObject({
      message: "A",
      requireIdle: true,
      idempotencyKey: a!.sendRunId,
    });
    expect(host.chatQueue.map((item) => item.id)).toEqual([a!.id, b!.id]);
    if (mode === "busy") {
      expect(host.chatQueue[0]?.sendAttempts).toBe(0);
      await vi.advanceTimersByTimeAsync(500);
      expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
    } else {
      expect(host.chatQueue[0]?.sendState).toBe("failed");
      await resumeStoredChatOutboxes(host);
      expect(send).toHaveBeenCalledOnce();
      await retryQueuedChatMessage(host, a!.id, { source: "user" });
      const retry = requireRecord(send.mock.calls[1]?.[0], "reviewed retry");
      expect(retry).toMatchObject({
        message: "A",
        sessionId: "original",
        expectedSessionId: "original",
        expectedLeafEntryId: "anchor",
      });
      expect(retry.idempotencyKey).not.toBe(a!.sendRunId);
    }
    await waitForFast(() => expect(host.chatQueue).toEqual([]));
    expect(send).toHaveBeenCalledTimes(3);
    expect(send.mock.calls[2]?.[0]).toMatchObject({
      message: "B",
      idempotencyKey: b!.sendRunId,
      requireIdle: true,
    });
  },
);

it.each(["legacy Retry", "history Discard", "second rejection"])(
  "keeps rejected A ahead of B until a user decision (%s)",
  async (scenario) => {
    const [a, b] = await saveOffline("anchor", "A", "B");
    const history = idleChatHistory();
    history.sessionInfo.sessionId = "original";
    const refusal = gatewayRequestError("INVALID_REQUEST", "Review the target");
    const send = vi.fn(ack("ok")).mockRejectedValueOnce(refusal);
    const host = makeAnchoredHost({
      "sessions.describe": scenario === "history Discard" ? {} : { session: history.sessionInfo },
      "chat.history": history,
      "chat.send": send,
    });
    if (scenario === "second rejection") {
      advertiseIdle(host);
      send.mockRejectedValueOnce(refusal);
    }
    onTestFinished(chatOutboxOwner(host).subscribe(host));
    await resumeStoredChatOutboxes(host);
    expect(send).toHaveBeenCalledOnce();
    expect(host.chatQueue[0]?.sendState).toBe("failed");
    if (scenario !== "history Discard") {
      await retryQueuedChatMessage(host, a!.id, { source: "user" });
      const retry = requireRecord(send.mock.calls[1]?.[0], "reviewed retry");
      expect(retry.message).toBe("A");
      expect(retry.idempotencyKey).not.toBe(a!.sendRunId);
    }
    if (scenario !== "legacy Retry") {
      expect(send).toHaveBeenCalledTimes(scenario === "second rejection" ? 2 : 1);
      expect(host.chatQueue[0]?.sendState).toBe("failed");
      expect(removeQueuedMessage(host, a!.id, { discard: true })).toBe("removed");
      await resumeStoredChatOutboxes(host);
    }
    await waitForFast(() => expect(host.chatQueue).toEqual([]));
    expect(send.mock.calls.at(-1)?.[0]).toMatchObject({
      message: "B",
      idempotencyKey: b!.sendRunId,
    });
  },
);

it("uses legacy checks after a definite busy refusal, with the same key", async () => {
  useFakeClock();
  const [input] = await saveOffline("anchor", "A");
  const history = idleChatHistory();
  history.sessionInfo.sessionId = "original";
  const send = vi.fn(ack("started")).mockRejectedValueOnce(busyRefusal());
  const offlineHost = makeChatHost({ requestHandlers: { "chat.send": send } });
  advertiseIdle(offlineHost);
  const stop = chatOutboxOwner(offlineHost).subscribe(offlineHost);
  await resumeStoredChatOutboxes(offlineHost);
  expect(send.mock.calls[0]?.[0]).toMatchObject({
    requireIdle: true,
    idempotencyKey: input!.sendRunId,
  });
  offlineHost.connected = false;
  stop();
  const next = makeChatHost({
    requestHandlers: { "chat.send": send, "sessions.describe": { session: history.sessionInfo } },
  });
  onTestFinished(chatOutboxOwner(next).subscribe(next));
  await resumeStoredChatOutboxes(next);
  expect(requestCalls(next.request, "sessions.describe")).toHaveLength(1);
  expect(send.mock.calls[1]?.[0]).toMatchObject({
    expectedSessionId: "original",
    expectedLeafEntryId: "anchor",
    idempotencyKey: input!.sendRunId,
  });
  expect(send.mock.calls[1]?.[0]).not.toHaveProperty("requireIdle");
});

function busyRefusal() {
  return gatewayRequestError("UNAVAILABLE", "Busy", {
    retryable: true,
    details: { reason: "chat-session-busy" },
  });
}

it("lists a default steer behind a message written offline", async () => {
  await saveOffline("anchor", "A");
  const host = makeAnchoredHost({ "chat.send": () => new Promise(() => {}) });
  onTestFinished(chatOutboxOwner(host).subscribe(host));
  Object.assign(host, { chatRunId: "active-run", chatFollowUpMode: "steer", chatMessage: "B" });

  void handleSendChat(host);
  await vi.waitFor(() => expect(host.chatQueue.map((item) => item.text)).toEqual(["A", "B"]));

  expect(host.chatQueue[1]?.queueMode).toBeUndefined();
  expect(host.chatQueue[1]?.waitingForInjection).toBeUndefined();
});

it("keeps a busy offline message waiting without an error and sends it once the session is idle", async () => {
  useFakeClock();
  const [input] = await saveOffline("anchor", "A");
  const history = idleChatHistory();
  history.sessionInfo.sessionId = "original";
  const send = vi.fn(ack("ok")).mockRejectedValueOnce(busyRefusal());
  const host = makeAnchoredHost({ "chat.history": history, "chat.send": send });
  await subscribeAndResumeIdle(host);
  expect(send).toHaveBeenCalledOnce();
  expect(host.chatError).toBeNull();
  expect(host.chatQueue).toMatchObject([{ text: "A", sendAttempts: 0 }]);
  expect(host.chatQueue[0]?.sendError).toBeUndefined();
  const changed = (hasActiveRun: boolean) =>
    resumeStoredChatOutboxes(host, {
      type: "event",
      event: "sessions.changed",
      payload: { sessionKey: host.sessionKey, hasActiveRun },
    });
  await changed(true);
  expect(send).toHaveBeenCalledOnce();
  await changed(false);
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1]?.[0]).toMatchObject({
    message: "A",
    idempotencyKey: input!.sendRunId,
    requireIdle: true,
  });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(send).toHaveBeenCalledTimes(2);
});

it.each([false, true])(
  "keeps a busy retry waiting when another conversation in its outbox becomes idle (legacy: %s)",
  async (legacy) => {
    useFakeClock();
    const prior = makeChatHost({
      sessionKey: first,
      connected: false,
      currentSessionId: "original",
      chatDisplayedLeafEntryId: "anchor",
      chatMessage: "A",
      requestHandlers: {},
    });
    await handleSendChat(prior);
    expect(prior.chatQueue[0]?.routingSessionKey).toBe(first);
    if (legacy) {
      updateQueuedMessage(prior, prior.chatQueue[0]!.id, (item) => ({
        ...item,
        routingSessionKey: undefined,
        sendAttempts: 1,
        offlineTarget: "guarded",
      }));
    }
    const send = vi.fn(ack("ok")).mockRejectedValueOnce(busyRefusal());
    const host = makeChatHost({
      sessionKey: first,
      currentSessionId: "original",
      chatDisplayedLeafEntryId: "anchor",
      requestHandlers: { "chat.history": idleChatHistory(first), "chat.send": send },
    });
    await subscribeAndResumeIdle(host);
    expect(send).toHaveBeenCalledOnce();
    const idle = (sessionKey: string) =>
      resumeStoredChatOutboxes(host, {
        type: "event",
        event: "sessions.changed",
        payload: { sessionKey, hasActiveRun: false },
      });
    const [target, other] = legacy ? [second, first] : [first, second];
    expect(send.mock.calls[0]?.[0]).toMatchObject({ sessionKey: target });
    await idle(other);
    expect(send).toHaveBeenCalledOnce();
    await idle(target);
    expect(send).toHaveBeenCalledTimes(2);
  },
);

it("keeps a busy retry with its chat when the idle update reaches another open chat", async () => {
  useFakeClock();
  await saveOffline("anchor", "A");
  const send = vi.fn(ack("ok")).mockRejectedValueOnce(busyRefusal());
  const history = idleChatHistory();
  history.sessionInfo.sessionId = "original";
  const host = makeAnchoredHost({ "chat.history": history, "chat.send": send });
  await subscribeAndResumeIdle(host);
  expect(send).toHaveBeenCalledOnce();
  const sessionKey = host.sessionKey;
  const idle = () =>
    resumeStoredChatOutboxes(host, {
      type: "event",
      event: "sessions.changed",
      payload: { sessionKey, hasActiveRun: false },
    });
  host.sessionKey = "agent:main:other";
  await idle();
  expect(send).toHaveBeenCalledOnce();
  host.sessionKey = sessionKey;
  await idle();
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
});

it("sends a busy replay when the session becomes idle after a lost receipt", async () => {
  const { sent } = await loseGuardedAck();
  useFakeClock();
  const send = vi.fn(ack("ok")).mockRejectedValueOnce(busyRefusal());
  const history = idleChatHistory();
  history.sessionInfo.sessionId = "original";
  const host = makeAnchoredHost({ "chat.history": history, "chat.send": send });
  await subscribeAndResumeIdle(host);
  expect(send.mock.calls).toEqual([[sent]]);
  expect(host.chatError).toBeNull();
  expect(host.chatQueue[0]).toMatchObject({ sendAttempts: 1, sendState: "waiting-reconnect" });
  expect(host.chatQueue[0]?.sendError).toBeUndefined();
  await resumeStoredChatOutboxes(host, {
    type: "event",
    event: "sessions.changed",
    payload: { sessionKey: host.sessionKey, hasActiveRun: false },
  });
  expect(send.mock.calls).toEqual([[sent], [sent]]);
});

it("does not accelerate A's busy retry when B is submitted", async () => {
  useFakeClock();
  const [input] = await saveOffline("anchor", "A");
  const history = idleChatHistory();
  history.sessionInfo.sessionId = "original";
  const sentB = createDeferred();
  const send = vi
    .fn((params: unknown) => {
      if (requireRecord(params, "send").message === "B") {
        sentB.resolve();
      }
      return ack("ok")(params);
    })
    .mockRejectedValueOnce(busyRefusal());
  const host = makeAnchoredHost({ "chat.history": history, "chat.send": send });
  await subscribeAndResumeIdle(host);
  expect(send).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(200);
  host.chatMessage = "B";
  await handleSendChat(host);
  await vi.advanceTimersByTimeAsync(299);
  expect(send).toHaveBeenCalledOnce();
  expect(host.chatQueue.map((item) => item.text)).toEqual(["A", "B"]);
  await vi.advanceTimersByTimeAsync(1);
  await sentB.promise;
  expect(send).toHaveBeenCalledTimes(3);
  expect(send.mock.calls[1]?.[0]).toMatchObject({
    message: "A",
    idempotencyKey: input!.sendRunId,
    requireIdle: true,
  });
  expect(send.mock.calls[2]?.[0]).toMatchObject({ message: "B" });
});

it.each(
  ["busy", "rejected"].flatMap((mode) =>
    ([undefined, "steer", "interrupt"] as const).map((queueMode) => ({ mode, queueMode })),
  ),
)(
  "keeps a $mode offline head ahead of a provisional $queueMode submission if startup proves idle",
  async ({ mode, queueMode }) => {
    useFakeClock();
    const [a] = await saveOffline("anchor", "A");
    const gate = createDeferred();
    const history = idleChatHistory();
    history.sessionInfo.sessionId = "original";
    const send = vi
      .fn(ack("ok"))
      .mockRejectedValueOnce(
        mode === "busy"
          ? busyRefusal()
          : new GatewayRequestError({ code: "INVALID_REQUEST", message: "Review the target" }),
      );
    const host = makeChatHost({
      currentSessionId: null,
      chatFollowUpMode: queueMode,
      requestHandlers: {
        "chat.send": send,
        "chat.startup": () => gate.promise.then(() => ({ ...history, sessionId: "original" })),
        "chat.history": history,
      },
    });
    advertiseIdle(host);
    onTestFinished(chatOutboxOwner(host).subscribe(host));
    const startup = loadChatHistory(host, { startup: true, deferBranches: true });
    await resumeStoredChatOutboxes(host);
    expect(send).toHaveBeenCalledOnce();
    expect(host.chatLoading).toBe(true);
    host.chatMessage = "B";
    const submit = handleSendChat(host, undefined, queueMode ? { followUpMode: queueMode } : {});
    try {
      await vi.advanceTimersByTimeAsync(30);
      expect(host.chatQueue.map((item) => item.text)).toEqual(["A", "B"]);
      expect(host.chatQueue[1]?.queueMode).toBe(queueMode);
    } finally {
      gate.resolve();
      await Promise.all([startup, submit]);
    }
    expect(send).toHaveBeenCalledOnce();
    if (mode === "busy") {
      await vi.advanceTimersByTimeAsync(470);
      await waitForFast(() => expect(send).toHaveBeenCalledTimes(3));
      expect(send.mock.calls[1]?.[0]).toMatchObject({ message: "A", idempotencyKey: a!.sendRunId });
    } else {
      expect(host.chatQueue[0]?.sendState).toBe("failed");
      expect(removeQueuedMessage(host, a!.id, { discard: true })).toBe("removed");
      await resumeStoredChatOutboxes(host);
      expect(send).toHaveBeenCalledTimes(2);
    }
    expect(send.mock.calls.at(-1)?.[0]).toMatchObject({ message: "B" });
    expect(send.mock.calls.at(-1)?.[0]).not.toHaveProperty("queueMode");
  },
);

it.each(["steer", "interrupt"] as const)(
  "keeps an explicit %s when startup confirms active work behind a rejected input",
  async (queueMode) => {
    const [a] = await saveOffline("anchor", "A");
    const gate = createDeferred();
    const sessionInfo = {
      ...idleChatHistory().sessionInfo,
      sessionId: "original",
      hasActiveRun: true,
      activeRunIds: ["current"],
      status: "running",
    };
    const send = vi
      .fn(ack("in_flight"))
      .mockRejectedValueOnce(
        new GatewayRequestError({ code: "INVALID_REQUEST", message: "Review the target" }),
      );
    const host = makeChatHost({
      currentSessionId: null,
      chatFollowUpMode: queueMode,
      requestHandlers: {
        "chat.send": send,
        "chat.startup": () =>
          gate.promise.then(() => ({ messages: [], sessionId: "original", sessionInfo })),
      },
    });
    advertiseIdle(host);
    onTestFinished(chatOutboxOwner(host).subscribe(host));
    const startup = loadChatHistory(host, { startup: true, deferBranches: true });
    await resumeStoredChatOutboxes(host);
    host.chatMessage = "B";
    const submit = handleSendChat(host, undefined, { followUpMode: queueMode });
    try {
      await waitForFast(() => expect(host.chatQueue[1]?.queueMode).toBe(queueMode));
      expect(send).toHaveBeenCalledOnce();
    } finally {
      gate.resolve();
      await Promise.all([submit, startup]);
    }
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[0]).toMatchObject({ message: "B", queueMode });
    expect(host.chatQueue[0]).toMatchObject({ id: a!.id, sendState: "failed" });
  },
);

it.each(["original", "replacement"])(
  "binds Retry only to the reviewed session after a branch refresh (%s)",
  async (sessionId) => {
    const [input] = await saveOffline("anchor", "A");
    const gate = createDeferred();
    const history = idleChatHistory();
    history.sessionInfo.sessionId = sessionId;
    history.sessionInfo.activeLeafEntryId = "refreshed-leaf";
    const send = vi.fn(ack("started")).mockRejectedValueOnce(
      gatewayRequestError("INVALID_REQUEST", "Review the target", {
        details: { reason: "active-leaf-changed" },
      }),
    );
    const host = makeAnchoredHost({
      "chat.send": send,
      "chat.history": () => gate.promise.then(() => ({ ...history, sessionId })),
      "sessions.branches.list": { branches: [] },
    });
    await subscribeAndResumeIdle(host);
    expect(host.chatQueue[0]?.sendState).toBe("failed");
    expect(host.chatLoading).toBe(true);
    const retry = retryQueuedChatMessage(host, input!.id, { source: "user" });
    try {
      await vi.dynamicImportSettled();
      expect(send).toHaveBeenCalledOnce();
    } finally {
      gate.resolve();
      await retry;
    }
    expect(host.chatDisplayedLeafEntryId).toBe("refreshed-leaf");
    expect(host.currentSessionId).toBe(sessionId);
    if (sessionId !== "original") {
      expect(send).toHaveBeenCalledOnce();
      expect(host.chatQueue[0]).toMatchObject({
        sendState: "failed",
        sendRunId: input!.sendRunId,
        sessionId: "original",
      });
      await retryQueuedChatMessage(host, input!.id, { source: "user" });
    }
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[0]).toMatchObject({
      message: "A",
      sessionId,
      expectedSessionId: sessionId,
      expectedLeafEntryId: "refreshed-leaf",
    });
    expect(requireRecord(send.mock.calls[1]?.[0], "retry").idempotencyKey).not.toBe(
      input!.sendRunId,
    );
  },
);

it.each(
  ([undefined, "interrupt"] as const).flatMap((chatFollowUpMode) =>
    [false, true].map((staleIndicator) => ({ chatFollowUpMode, staleIndicator })),
  ),
)(
  "waits for the active run when Retry follows a branch rejection ($chatFollowUpMode, stale indicator: $staleIndicator)",
  async ({ chatFollowUpMode, staleIndicator }) => {
    const [input] = await saveOffline("anchor", "A");
    const gate = createDeferred();
    const sessionInfo = {
      ...idleChatHistory().sessionInfo,
      sessionId: "original",
      activeLeafEntryId: "refreshed-leaf",
      hasActiveRun: true,
      activeRunIds: ["current"],
      status: "running",
    };
    const send = vi.fn(ack("started")).mockRejectedValueOnce(
      gatewayRequestError("INVALID_REQUEST", "Review the target", {
        details: { reason: "active-leaf-changed" },
      }),
    );
    const abort = vi.fn(() => ({ ok: true, aborted: true }));
    const host = makeChatHost({
      currentSessionId: "original",
      chatDisplayedLeafEntryId: "anchor",
      chatFollowUpMode,
      requestHandlers: {
        "chat.send": send,
        "chat.abort": abort,
        "chat.history": () =>
          gate.promise.then(() => ({
            messages: [],
            sessionId: "original",
            sessionInfo,
            inFlightRun: { runId: "current", text: "" },
          })),
        "sessions.branches.list": { branches: [] },
      },
    });
    await subscribeAndResumeIdle(host);
    expect(host.chatQueue[0]?.sendState).toBe("failed");
    expect(host.chatLoading).toBe(true);
    if (staleIndicator) {
      host.chatRunId = "stale";
    }
    const retry = retryQueuedChatMessage(host, input!.id, { source: "user" });
    gate.resolve();
    await retry;
    expect(host.chatRunId).toBe(staleIndicator ? "stale" : "current");
    expect(send).toHaveBeenCalledOnce();
    expect(abort).not.toHaveBeenCalled();
    expect(host.chatQueue[0]).toMatchObject({ id: input!.id, sendState: "waiting-idle" });

    host.chatRunId = null;
    await flushChatQueueForEvent(host);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[0]).toMatchObject({
      message: "A",
      requireIdle: true,
      expectedSessionId: "original",
      expectedLeafEntryId: "refreshed-leaf",
    });
    expect(send.mock.calls[1]?.[0]).not.toHaveProperty("queueMode");
    expect(abort).not.toHaveBeenCalled();
    await waitForFast(() => expect(host.chatQueue).toEqual([]));
  },
);

it("keeps the first guarded terminal timeout on the original key without admission proof", async () => {
  const [input] = await saveOffline("anchor", "A", "B");
  const send = vi.fn(ack("timeout"));
  const host = makeChatHost({ requestHandlers: { "chat.send": send } });
  await subscribeAndResumeIdle(host);
  expect(host.chatQueue[0]).toMatchObject({ sendState: "held", sendRunId: input!.sendRunId });
  await retryQueuedChatMessage(host, input!.id, { source: "user" });
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
  expect(host.chatQueue).toHaveLength(2);
});

async function loseGuardedAck() {
  const [input] = await saveOffline("anchor", "Lost receipt");
  const offlineHost = makeChatHost({
    requestHandlers: {
      "chat.send": () => {
        throw new Error("gateway closed (1006)");
      },
    },
  });
  advertiseIdle(offlineHost);
  const stop = chatOutboxOwner(offlineHost).subscribe(offlineHost);
  await resumeStoredChatOutboxes(offlineHost);
  stop();
  const before = requestCalls(offlineHost.request, "chat.send");
  expect(before).toHaveLength(1);
  expect(before[0]?.[1]).toMatchObject({
    sessionId: "original",
    expectedSessionId: "original",
    expectedLeafEntryId: "anchor",
    idempotencyKey: input!.sendRunId,
    requireIdle: true,
  });
  return { input: input!, sent: before[0]![1] };
}

it.each([
  "retry",
  "peer stop",
  "reload",
  "receipt",
  "busy",
  "stale owner",
  "legacy",
  "in flight reload",
  "live disconnect",
  "live receipt",
  "late proof",
])("requires live user consent after a proven guarded stop (%s)", async (scenario) => {
  const { input, sent } = await loseGuardedAck();
  const retryAbortedAttempt = crypto.randomUUID();
  const stopped = {
    runId: input.sendRunId,
    status: "timeout",
    summary: "aborted",
    stopReason: "rpc",
    endedAt: Date.now(),
    retryAbortedAttempt,
  };
  const send = vi.fn<(params: unknown) => unknown>(ack("started"));
  if (scenario === "late proof") {
    send.mockReturnValueOnce({ ...stopped, retryAbortedAttempt: undefined });
  }
  send.mockReturnValueOnce(stopped);
  const history = {
    ...idleChatHistory(),
    sessionId: "original",
    inputReceipts: [{ runId: input.sendRunId, state: "consumed", consumedByEventId: "turn" }],
  };
  history.sessionInfo.sessionId = "original";
  const host = makeAnchoredHost({
    "chat.send": send,
    "chat.history": history,
    "chat.abort": { aborted: true },
  });
  advertiseIdle(host);
  const detach = chatOutboxOwner(host).subscribe(host);
  onTestFinished(detach);
  await resumeStoredChatOutboxes(host);
  if (scenario === "late proof") {
    expect(host.chatQueue[0]).toMatchObject({ sendState: "held", sendRunId: input.sendRunId });
    expect(send.mock.calls).toEqual([[sent]]);
    send.mockClear();
    await retryQueuedChatMessage(host, input.id, { source: "user" });
  }
  const held = { sendRunId: input.sendRunId, sendState: "held", retryAbortedAttempt };
  expect(host.chatQueue[0]).toMatchObject(held);
  await retryQueuedChatMessage(host, input.id, { source: "automatic", canDispatch: () => true });
  await resumeStoredChatOutboxes(host);
  expect(send.mock.calls).toEqual([[sent]]);
  if (scenario === "live disconnect" || scenario === "live receipt") {
    const response = createDeferred();
    send.mockImplementationOnce(() =>
      response.promise.then(() => ({ runId: input.sendRunId, status: "started" })),
    );
    const waiting = retryQueuedChatMessage(host, input.id, { source: "user" });
    try {
      await waitForFast(() => expect(send).toHaveBeenCalledTimes(2));
      host.connected = false;
      host.connectionEpoch += 1;
      markQueuedChatSendsWaitingForReconnect(host);
      host.chatSending = false;
      host.chatSendingScopeKey = null;
    } finally {
      response.resolve();
      await waiting;
    }
    host.connected = true;
    await resumeStoredChatOutboxes(host);
    expect(send).toHaveBeenCalledTimes(2);
    expect(host.chatQueue[0]).toMatchObject(held);
    if (scenario === "live receipt") {
      await loadChatHistory(host, { deferBranches: true });
      expect(listStoredChatOutboxes(host)).toEqual([]);
      await retryQueuedChatMessage(host, input.id, { source: "user" });
      expect(send).toHaveBeenCalledTimes(2);
      return;
    }
    detach();
    reloadChatDocumentStorage([]);
    const next = makeChatHost({
      currentSessionId: "original",
      requestHandlers: { "chat.send": send },
    });
    onTestFinished(chatOutboxOwner(next).subscribe(next));
    await resumeStoredChatOutboxes(next);
    expect(send).toHaveBeenCalledTimes(2);
    expect(next.chatQueue[0]).toMatchObject(held);
    await retryQueuedChatMessage(next, input.id, { source: "user" });
    const confirmation = { ...requireRecord(sent, "original"), retryAbortedAttempt };
    expect(send.mock.calls).toEqual([[sent], [confirmation], [confirmation]]);
    expect(listStoredChatOutboxes(next)).toEqual([]);
    return;
  }
  if (scenario === "in flight reload") {
    const response = createDeferred();
    send.mockImplementationOnce(() =>
      response.promise.then(() => ({ runId: input.sendRunId, status: "started" })),
    );
    const waiting = retryQueuedChatMessage(host, input.id, { source: "user" });
    try {
      await waitForFast(() => expect(send).toHaveBeenCalledTimes(2));
      host.connected = false;
      detach();
      reloadChatDocumentStorage([]);
      const next = makeChatHost({
        currentSessionId: "original",
        requestHandlers: { "chat.send": send },
      });
      onTestFinished(chatOutboxOwner(next).subscribe(next));
      await resumeStoredChatOutboxes(next);
      expect(send).toHaveBeenCalledTimes(2);
      expect(next.chatQueue[0]).toMatchObject(held);
    } finally {
      response.resolve();
      await waiting;
    }
    return;
  }
  if (scenario === "legacy") {
    send.mockImplementationOnce(() => {
      throw gatewayRequestError("INVALID_REQUEST", "unexpected property 'retryAbortedAttempt'");
    });
    await retryQueuedChatMessage(host, input.id, { source: "user" });
    await resumeStoredChatOutboxes(host);
    expect(host.chatQueue[0]).toMatchObject({ sendRunId: input.sendRunId, sendState: "held" });
    expect(send.mock.calls).toEqual([
      [sent],
      [{ ...requireRecord(sent, "original"), retryAbortedAttempt }],
    ]);
    return;
  }
  if (scenario === "busy") {
    host.chatRunId = "other";
    await retryQueuedChatMessage(host, input.id, { source: "user" });
    host.chatRunId = null;
    await resumeStoredChatOutboxes(host);
    expect(send).toHaveBeenCalledOnce();
    expect(host.chatQueue[0]).toMatchObject(held);
  }
  if (
    scenario === "peer stop" ||
    scenario === "stale owner" ||
    scenario === "reload" ||
    scenario === "receipt"
  ) {
    const patch = createDeferred<boolean>();
    detach();
    const pending = makeChatHost({
      currentSessionId: "original",
      pendingSettingsPatches: { "agent:main": patch.promise },
      requestHandlers: {
        "chat.send": send,
        "chat.history": history,
        "chat.abort": { aborted: true },
      },
    });
    const release = chatOutboxOwner(pending).subscribe(pending);
    onTestFinished(release);
    const waiting = retryQueuedChatMessage(pending, input.id, { source: "user" });
    try {
      await vi.dynamicImportSettled();
      expect(listStoredChatOutboxes(pending)[0]?.queue[0]).toMatchObject(held);
      if (scenario === "peer stop") {
        const peer = makeChatHost({ currentSessionId: "original", requestHandlers: {} });
        peer.client = pending.client;
        onTestFinished(chatOutboxOwner(peer).subscribe(peer));
        await handleAbortChat(peer, { scope: "session" });
      } else if (scenario === "receipt") {
        await loadChatHistory(pending, { deferBranches: true });
      } else {
        pending.connected = false;
        if (scenario === "reload") {
          release();
          reloadChatDocumentStorage([]);
        }
      }
    } finally {
      patch.resolve(true);
      await waiting;
    }
    const restored = makeChatHost({
      currentSessionId: "original",
      requestHandlers: { "chat.send": send },
    });
    onTestFinished(chatOutboxOwner(restored).subscribe(restored));
    await resumeStoredChatOutboxes(restored);
    expect(send).toHaveBeenCalledOnce();
    if (scenario === "receipt") {
      expect(listStoredChatOutboxes(restored)).toEqual([]);
    } else {
      expect(restored.chatQueue[0]).toMatchObject(held);
    }
    return;
  }
  await retryQueuedChatMessage(host, input.id, { source: "user" });
  expect(send.mock.calls).toEqual([
    [sent],
    [{ ...requireRecord(sent, "original"), retryAbortedAttempt }],
  ]);
  expect(host.chatRunId).toBe(input.sendRunId);
  expect(listStoredChatOutboxes(host)).toEqual([]);
});

it.each(["original", "another"])(
  "waits for the visible reply subscription after disconnecting in %s",
  async (disconnected) => {
    const { sent } = await loseGuardedAck();
    const subscribed = createDeferred<{ key: string }>();
    const host = makeChatHost({
      currentSessionId: "original",
      reconnectResumeSessionId: disconnected,
      requestHandlers: {
        "sessions.messages.subscribe": () => subscribed.promise,
        "chat.send": ack("in_flight"),
      },
    });
    onTestFinished(chatOutboxOwner(host).subscribe(host));
    const ready = syncSelectedSessionMessageSubscription(host);
    const replay = resumeStoredChatOutboxes(host);
    try {
      await vi.dynamicImportSettled();
      expect(requestCalls(host.request, "sessions.messages.subscribe")).toHaveLength(1);
      expect(requestCalls(host.request, "chat.send")).toHaveLength(0);
    } finally {
      subscribed.resolve({ key: host.sessionKey });
      await Promise.all([ready, replay]);
    }
    expect(requestCalls(host.request, "chat.send").map(([, params]) => params)).toEqual([
      disconnected === "original"
        ? { ...requireRecord(sent, "original"), __controlUiReconnectResume: true }
        : sent,
    ]);
  },
);

it.each(["failed", "superseded"] as const)(
  "keeps a lost-ack replay queued for a new observer after a %s subscription",
  async (outcome) => {
    const { input } = await loseGuardedAck();
    const initialReply = createDeferred<{ key: string }>();
    const replacementReply = createDeferred<{ key: string }>();
    const subscribe = vi
      .fn(() => replacementReply.promise)
      .mockImplementationOnce(() => initialReply.promise);
    const host = makeChatHost({
      currentSessionId: "original",
      reconnectResumeSessionId: "original",
      requestHandlers: { "sessions.messages.subscribe": subscribe, "chat.send": ack("in_flight") },
    });
    onTestFinished(chatOutboxOwner(host).subscribe(host));
    const initial = syncSelectedSessionMessageSubscription(host);
    const replay = resumeStoredChatOutboxes(host);
    await vi.dynamicImportSettled();
    if (outcome === "failed") {
      initialReply.reject(new Error("Subscription failed"));
      expect(await initial).toBe(false);
      await replay;
    }
    const release = groupedToolOutputReader(host, vi.fn())();
    if (release) {
      onTestFinished(release);
    }
    const replacement = syncSelectedSessionMessageSubscription(host, { force: true });
    if (outcome === "superseded") {
      initialReply.resolve({ key: host.sessionKey });
    }
    try {
      await vi.dynamicImportSettled();
      expect(subscribe).toHaveBeenCalledTimes(2);
      expect(requestCalls(host.request, "chat.send")).toHaveLength(0);
      expect(host.chatQueue[0]).toMatchObject({ sendRunId: input.sendRunId, sendAttempts: 1 });
    } finally {
      replacementReply.resolve({ key: host.sessionKey });
      await Promise.all([replacement, replay]);
    }
    expect(await initial).toBe(false);
    expect(await replacement).toBe(true);
    await waitForFast(() => expect(host.chatRunId).toBe(input.sendRunId));
    expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
  },
);

it.each(["pending", "failed"] as const)(
  "keeps the original retry when switching from a %s subscription to an unavailable chat",
  async (phase) => {
    const { sent } = await loseGuardedAck();
    const original = createDeferred<{ key: string }>();
    const other = "agent:main:other";
    const host = makeChatHost({
      currentSessionId: "original",
      requestHandlers: {
        "sessions.messages.subscribe": ({ key }: { key: string }) => {
          if (key === other) {
            throw new Error("Other conversation unavailable");
          }
          return original.promise;
        },
        "chat.send": ack("in_flight"),
      },
    });
    onTestFinished(chatOutboxOwner(host).subscribe(host));
    const key = host.sessionKey;
    const initial = syncSelectedSessionMessageSubscription(host);
    const replay = resumeStoredChatOutboxes(host);
    await vi.dynamicImportSettled();
    expect(requestCalls(host.request, "chat.send")).toHaveLength(0);
    if (phase === "failed") {
      original.reject(new Error("Original subscription unavailable"));
      expect(await initial).toBe(false);
      await replay;
      expect(requestCalls(host.request, "chat.send")).toHaveLength(0);
    }
    host.sessionKey = other;
    host.currentSessionId = "other";
    const replacement = syncSelectedSessionMessageSubscription(host, { force: true });
    try {
      expect(await replacement).toBe(false);
      await waitForFast(() => expect(requestCalls(host.request, "chat.send")).toHaveLength(1));
    } finally {
      if (phase === "pending") {
        original.resolve({ key });
      }
      await Promise.all([initial, replay]);
    }
    expect(requestCalls(host.request, "chat.send").map(([, params]) => params)).toEqual([sent]);
    expect(host.chatRunId).toBeNull();
  },
);

it("keeps a guarded send identical after losing the ACK and reconnecting without the capability", async () => {
  const { sent } = await loseGuardedAck();
  const next = makeChatHost({
    currentSessionId: "different",
    chatDisplayedLeafEntryId: "different-leaf",
    requestHandlers: { "chat.send": ack("in_flight") },
  });
  onTestFinished(chatOutboxOwner(next).subscribe(next));
  await resumeStoredChatOutboxes(next);
  expect(requestCalls(next.request, "chat.send").map(([, p]) => p)).toEqual([sent]);
  expect(listStoredChatOutboxes(next)).toEqual([]);
});

it("keeps a guarded replay under review after legacy validation until its receipt arrives", async () => {
  const { input, sent } = await loseGuardedAck();
  const send = vi.fn((params: unknown) => {
    if ("requireIdle" in requireRecord(params, "legacy send")) {
      throw gatewayRequestError(
        "INVALID_REQUEST",
        "invalid chat.send params: at root: unexpected property 'requireIdle'",
      );
    }
    return ack("started")(params);
  });
  const legacy = makeChatHost({ requestHandlers: { "chat.send": send } });
  const stop = chatOutboxOwner(legacy).subscribe(legacy);
  await resumeStoredChatOutboxes(legacy);
  stop();

  const history = { ...idleChatHistory(), sessionId: "original" };
  history.sessionInfo.sessionId = "original";
  const host = makeChatHost({
    currentSessionId: "original",
    chatDisplayedLeafEntryId: "newer-leaf",
    requestHandlers: {
      "chat.send": send,
      "chat.history": vi
        .fn()
        .mockReturnValueOnce(history)
        .mockReturnValue({
          ...history,
          inputReceipts: [{ runId: input.sendRunId, state: "consumed", consumedByEventId: "turn" }],
        }),
    },
  });
  onTestFinished(chatOutboxOwner(host).subscribe(host));
  await resumeStoredChatOutboxes(host);
  await loadChatHistory(host, { deferBranches: true });
  expect(send).toHaveBeenCalledOnce();
  await retryQueuedChatMessage(host, input.id, { source: "user" });
  expect(send.mock.calls).toEqual([[sent], [sent]]);
  expect(host.chatQueue[0]).toMatchObject({ sendState: "held", sendRunId: input.sendRunId });
  await loadChatHistory(host, { deferBranches: true });
  expect(requestCalls(host.request, "chat.history").at(-1)?.[1]).toMatchObject({
    inputRunIds: [input.sendRunId],
  });
  expect(listStoredChatOutboxes(host)).toEqual([]);
  await retryQueuedChatMessage(host, input.id, { source: "user" });
  expect(send).toHaveBeenCalledTimes(2);
});

it.each(["payload", "attachment", "capable peer"])(
  "keeps the guarded request after a legacy refusal and a subsequent %s rejection",
  async (mode) => {
    const offlineHost = makeChatHost({
      connected: false,
      currentSessionId: "original",
      chatDisplayedLeafEntryId: "anchor",
      chatMessage: "Retained input",
      chatAttachments: [createStagedAttachment("retained")],
      requestHandlers: {
        "chat.send": () => {
          throw new Error("gateway closed (1006)");
        },
      },
    });
    await handleSendChat(offlineHost);
    const input = offlineHost.chatQueue[0]!;
    advertiseIdle(offlineHost);
    const stop = chatOutboxOwner(offlineHost).subscribe(offlineHost);
    offlineHost.connected = true;
    await resumeStoredChatOutboxes(offlineHost);
    stop();
    const sent = requestCalls(offlineHost.request, "chat.send")[0]![1];
    expect(sent).toMatchObject({ requireIdle: true, idempotencyKey: input.sendRunId });

    const send = vi
      .fn(ack("in_flight"))
      .mockRejectedValueOnce(
        gatewayRequestError(
          "INVALID_REQUEST",
          "invalid chat.send params: at root: unexpected property 'requireIdle'",
        ),
      );
    const next = makeChatHost({ requestHandlers: { "chat.send": send } });
    const detach = chatOutboxOwner(next).subscribe(next);
    await resumeStoredChatOutboxes(next);
    expect(send.mock.calls).toEqual([[sent]]);
    expect(next.chatQueue[0]?.sendState).toBe("held");
    advertiseIdle(next);
    if (mode === "attachment") {
      next.hello = {
        ...next.hello!,
        policy: { attachments: { maxBytes: 1, maxImageBytes: 1 } },
      };
    } else {
      send.mockRejectedValueOnce(
        mode === "payload"
          ? new GatewayPayloadLimitError(1000, 500)
          : new GatewayRequestError({ code: "INVALID_REQUEST", message: "Review the target" }),
      );
    }
    await retryQueuedChatMessage(next, input.id, { source: "user" });
    expect(send).toHaveBeenCalledTimes(mode === "attachment" ? 1 : 2);
    detach();

    const restored = makeChatHost({
      currentSessionId: "different",
      chatDisplayedLeafEntryId: "newer-leaf",
      requestHandlers: { "chat.send": send },
    });
    advertiseIdle(restored);
    onTestFinished(chatOutboxOwner(restored).subscribe(restored));
    await resumeStoredChatOutboxes(restored);
    expect(send).toHaveBeenCalledTimes(mode === "attachment" ? 1 : 2);
    expect(restored.chatQueue[0]).toMatchObject({
      sendState: "held",
      sendRunId: input.sendRunId,
      sendAttempts: 1,
      offlineTarget: "guarded",
      sessionId: "original",
      expectedLeafEntryId: "anchor",
    });
    await retryQueuedChatMessage(restored, input.id, { source: "user" });
    expect(send).toHaveBeenCalledTimes(mode === "attachment" ? 2 : 3);
    expect(send.mock.calls.at(-1)).toEqual([sent]);
    expect(listStoredChatOutboxes(restored)).toEqual([]);
  },
);

it.each(["retry", "receipt", "unattempted"])(
  "preserves guarded custody across reload during a picker wait (%s)",
  async (scenario) => {
    const replay = scenario === "unattempted" ? undefined : await loseGuardedAck();
    const input = replay?.input ?? (await saveOffline("anchor", "New input"))[0]!;
    if (replay) {
      const legacy = makeChatHost({
        requestHandlers: {
          "chat.send": () => {
            throw gatewayRequestError(
              "INVALID_REQUEST",
              "invalid chat.send params: at root: unexpected property 'requireIdle'",
            );
          },
        },
      });
      const stop = chatOutboxOwner(legacy).subscribe(legacy);
      await resumeStoredChatOutboxes(legacy);
      stop();
      expect(legacy.chatQueue[0]?.sendState).toBe("held");
    }
    const patch = createDeferred<boolean>();
    const pending = makeChatHost({
      currentSessionId: "original",
      pendingSettingsPatches: { "agent:main": patch.promise },
      requestHandlers: {},
    });
    advertiseIdle(pending);
    const detach = chatOutboxOwner(pending).subscribe(pending);
    const dispatch = replay
      ? retryQueuedChatMessage(pending, input.id, { source: "user" })
      : resumeStoredChatOutboxes(pending);
    try {
      await waitForFast(() => expect(pending.chatQueue[0]?.sendState).toBe("waiting-model"));
      expect(requestCalls(pending.request, "chat.send")).toEqual([]);
      const stored = listStoredChatOutboxes(pending)[0]!.queue[0]!;
      expect.soft(stored).toMatchObject({
        sendState: replay ? "held" : "failed",
        sendRunId: input.sendRunId,
        sendAttempts: replay ? 1 : 0,
      });
      pending.connected = false;
      detach();
      reloadChatDocumentStorage([]);
      const restored = makeChatHost({
        currentSessionId: scenario === "receipt" ? "original" : "replacement",
        chatDisplayedLeafEntryId: "newer-leaf",
        requestHandlers: {
          "chat.send": ack("in_flight"),
          "chat.history": {
            ...idleChatHistory(),
            sessionId: "original",
            inputReceipts: [
              { runId: input.sendRunId, state: "consumed", consumedByEventId: "turn" },
            ],
          },
        },
      });
      advertiseIdle(restored);
      onTestFinished(chatOutboxOwner(restored).subscribe(restored));
      await resumeStoredChatOutboxes(restored);
      expect(requestCalls(restored.request, "chat.send")).toEqual([]);
      if (scenario === "receipt") {
        await loadChatHistory(restored, { deferBranches: true });
        expect(listStoredChatOutboxes(restored)).toEqual([]);
      }
      await retryQueuedChatMessage(restored, input.id, { source: "user" });
      const sends = requestCalls(restored.request, "chat.send").map(([, params]) => params);
      if (replay) {
        expect(sends).toEqual(scenario === "receipt" ? [] : [replay.sent]);
      } else {
        expect(sends).toMatchObject([
          {
            sessionId: "replacement",
            expectedLeafEntryId: "newer-leaf",
            idempotencyKey: expect.not.stringMatching(input.sendRunId!),
          },
        ]);
      }
    } finally {
      patch.resolve(false);
      await dispatch;
    }
  },
);

it.each(["failed history", "active run", "failed subscription", "an active roster entry"])(
  "checks a reviewed legacy Retry against its own thread, not a sibling with %s",
  async (siblingState) => {
    const attempted = siblingState === "failed subscription";
    const saved = idleChatHistory(second);
    saved.sessionInfo.sessionId = "saved-session";
    saved.sessionInfo.lifecycleRevision = "reviewed";
    saved.sessionInfo.activeLeafEntryId = "saved-leaf";
    const host = makeChatHost({
      sessionKey: first,
      sessionsResult:
        siblingState === "an active roster entry"
          ? sessionsResult([
              { ...idleChatHistory(first).sessionInfo, hasActiveRun: true, status: "running" },
            ])
          : null,
      chatQueue: [
        queued("retry", "Retained retry", 1, attempted ? "waiting-reconnect" : "waiting-idle", {
          sessionKey: second,
          sessionId: "saved-session",
          retryLifecycleRevision: "reviewed",
          sendRunId: "saved-key",
          sendAttempts: attempted ? 1 : 0,
        }),
      ],
      requestHandlers: {
        "sessions.messages.subscribe": () => {
          throw new Error("No sibling subscription");
        },
        "chat.history": (params: unknown) => {
          if (requireRecord(params, "history").sessionKey === second) {
            return saved;
          }
          if (siblingState === "failed history") {
            throw gatewayRequestError("INVALID_REQUEST", "No sibling history");
          }
          return { messages: [] };
        },
        "chat.send": ack("started"),
      },
    });
    admitAndSubscribe(host);
    await loadChatHistory(host, { deferBranches: true });
    if (attempted) {
      expect(await syncSelectedSessionMessageSubscription(host)).toBe(false);
    }
    const siblingRunId = siblingState === "active run" ? "sibling-run" : null;
    host.chatRunId = siblingRunId;

    await resumeStoredChatOutboxes(host);

    expect(
      requestCalls(host.request, "chat.history").map(
        ([, params]) => requireRecord(params, "history").sessionKey,
      ),
    ).toEqual([first, second]);
    const sends = requestCalls(host.request, "chat.send");
    expect(sends).toHaveLength(1);
    expect(sends[0]?.[1]).toMatchObject({
      sessionKey: second,
      sessionId: "saved-session",
      expectedLeafEntryId: "saved-leaf",
      idempotencyKey: "saved-key",
    });
    expect(host.chatRunId).toBe(siblingRunId);
  },
);

it.each(["original", "replacement"])(
  "replays a guarded legacy Matrix send only in the saved conversation (visible: %s)",
  async (sessionId) => {
    const sessionKey = "agent:main:matrix:direct:@alice:example.test:thread:$Ab";
    const history = { ...idleChatHistory(sessionKey), sessionId };
    history.sessionInfo.sessionId = sessionId;
    const send = vi.fn(ack("ok")).mockImplementationOnce(ack("timeout"));
    const host = makeChatHost({
      sessionKey,
      currentSessionId: "original",
      chatQueue: [
        queued("retained-input", "Lost receipt", 1, "waiting-reconnect", {
          sendRunId: "retained-matrix-send",
          sendAttempts: 1,
          offlineTarget: "guarded",
          sessionId: "original",
          expectedLeafEntryId: "anchor",
        }),
      ],
      requestHandlers: { "chat.history": history, "chat.send": send },
    });
    advertiseIdle(host);
    admitAndSubscribe(host);
    await resumeStoredChatOutboxes(host);
    await loadChatHistory(host, { deferBranches: true });
    expect(host.currentSessionId).toBe(sessionId);
    const saved = listStoredChatOutboxes(host)[0]?.queue[0];
    expect(saved).toMatchObject({
      sendState: "held",
      offlineTarget: "guarded",
      sessionId: "original",
    });
    expect(saved?.routingSessionKey).toBeUndefined();
    expect(saved?.retryAbortedAttempt).toBeUndefined();
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[0]).toMatchObject({
      sessionKey: sessionKey.toLowerCase(),
      sessionId: "original",
      expectedSessionId: "original",
      requireIdle: true,
      expectedLeafEntryId: "anchor",
      idempotencyKey: "retained-matrix-send",
    });

    await retryQueuedChatMessage(host, "retained-input", { source: "user" });

    if (sessionId === "replacement") {
      expect(send).toHaveBeenCalledOnce();
      expect(listStoredChatOutboxes(host)[0]?.queue[0]).toEqual(saved);
      return;
    }
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
    expect(listStoredChatOutboxes(host)).toEqual([]);
  },
);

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
  admitAndSubscribe(host);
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

it("keeps an unbound legacy attempt held until its saved thread is reviewed", async () => {
  const host = makeChatHost({
    sessionKey: first,
    chatQueue: [
      queued("unbound", "Retained input", 1, "waiting-reconnect", {
        sessionKey: second,
        sendRunId: "original-key",
        sendAttempts: 1,
      }),
    ],
    requestHandlers: {
      "chat.history": ({ sessionKey }: { sessionKey: string }) => {
        const history = { ...idleChatHistory(sessionKey), sessionId: "shared-id" };
        history.sessionInfo.sessionId = history.sessionId;
        return history;
      },
      "chat.send": ack("ok"),
    },
  });
  const owner = admitAndSubscribe(host);
  await resumeStoredChatOutboxes(host);
  await loadChatHistory(host, { deferBranches: true });
  const held = listStoredChatOutboxes(host)[0]?.queue[0];
  expect(held).toMatchObject({ sendState: "held", sendRunId: "original-key" });
  expect(held?.sessionId).toBeUndefined();
  expect(held?.routingSessionKey).toBeUndefined();
  expect(host.currentSessionId).toBe("shared-id");

  await retryQueuedChatMessage(host, "unbound", { source: "user" });
  expect(requestCalls(host.request, "chat.send")).toEqual([]);
  expect(listStoredChatOutboxes(host)[0]?.queue[0]).toEqual(held);

  host.sessionKey = second;
  owner.syncHost(host);
  await loadChatHistory(host, { deferBranches: true });
  await retryQueuedChatMessage(host, "unbound", { source: "user" });
  const sends = requestCalls(host.request, "chat.send");
  expect(sends).toHaveLength(1);
  expect(sends[0]?.[1]).toMatchObject({
    sessionKey: second,
    sessionId: "shared-id",
    idempotencyKey: "original-key",
  });
  expect(listStoredChatOutboxes(host)).toEqual([]);
});

it("keeps the original unbound submission key after a local payload rejection", async () => {
  const history = { ...idleChatHistory(), sessionId: "original" };
  history.sessionInfo.sessionId = history.sessionId;
  const send = vi.fn(ack("ok")).mockRejectedValueOnce(new GatewayPayloadLimitError(1000, 500));
  const host = makeChatHost({
    chatQueue: [
      queued("unbound", "Lost receipt", 1, "held", {
        sendAttempts: 1,
        sendRunId: "original-key",
      }),
    ],
    requestHandlers: { "chat.history": history, "chat.send": send },
  });
  admitAndSubscribe(host);
  await loadChatHistory(host, { deferBranches: true });
  await retryQueuedChatMessage(host, "unbound", { source: "user" });
  expect(host.chatQueue[0]).toMatchObject({ sendState: "held", sendRunId: "original-key" });
  await retryQueuedChatMessage(host, "unbound", { source: "user" });
  expect(send).toHaveBeenCalledTimes(2);
  for (const [params] of send.mock.calls) {
    expect(params).toMatchObject({ sessionId: "original", idempotencyKey: "original-key" });
  }
  expect(listStoredChatOutboxes(host)).toEqual([]);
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
  admitAndSubscribe(host);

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
    admitAndSubscribe(host);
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

it.each(["reload", "failed save", "failed Resume", "unverified Resume"] as const)(
  "preserves Stop and explicit Resume through %s",
  async (scenario) => {
    const attachment = createStagedAttachment("paused-attachment");
    const abortResponse =
      scenario === "reload" ? createDeferred<{ status: "aborted" }>() : undefined;
    const requestHandlers = {
      "sessions.abort": () => abortResponse?.promise ?? { status: "aborted" },
      "chat.history": idleChatHistory(),
      "chat.send": ack("ok"),
    };
    const prior = makeChatHost({
      chatQueue: [
        queued("first", "First follow-up", 1, "waiting-idle", { attachments: [attachment] }),
        queued("second", "Second follow-up", 2, "waiting-idle"),
        queued("review", "Keep existing review", 3, "held"),
      ],
      requestHandlers,
    });
    admitHostQueueItems(prior);
    const detach = chatOutboxOwner(prior).subscribe(prior);
    onTestFinished(detach);
    const originalStorage = sessionStorage;
    onTestFinished(() => {
      vi.stubGlobal("sessionStorage", originalStorage);
      setChatQueuePaused(prior, false);
    });
    const save =
      scenario === "failed save"
        ? vi.spyOn(sessionStorage, "setItem").mockImplementation(() => {
            throw new DOMException("Storage full", "QuotaExceededError");
          })
        : undefined;
    const publish = vi.spyOn(chatOutboxOwner(prior), "publish");
    const stopping = handleAbortChat(prior, { scope: "session", preserveDraft: true });
    onTestFinished(async () => {
      abortResponse?.resolve({ status: "aborted" });
      await stopping;
    });
    const publications = publish.mock.calls.length;
    publish.mockRestore();
    if (!abortResponse) {
      await stopping;
    }
    expect(publications).toBeLessThanOrEqual(2);
    expect(prior.chatError).toBeNull();
    expect(prior.lastError).toBeNull();
    save?.mockRestore();

    let host = prior;
    if (scenario === "reload") {
      prior.connected = false;
      detach();
      reloadChatDocumentStorage([attachment]);
      host = makeChatHost({ requestHandlers });
      onTestFinished(chatOutboxOwner(host).subscribe(host));
    }
    onTestFinished(() => setChatQueuePaused(host, false));
    expect(parkedChatQueueRows(host)).toEqual(new Set(["first", "second", "review"]));
    advertiseIdle(host);
    await resumeStoredChatOutboxes(host);

    expect(requestCalls(host.request, "chat.send")).toEqual([]);
    expect(host.chatQueue.map((item) => item.sendState)).toEqual([
      "waiting-idle",
      "waiting-idle",
      "held",
    ]);
    const failedResume = scenario === "failed Resume" || scenario === "unverified Resume";
    const storageKey = storageTargetForComposer(host).key;
    const originalGet = sessionStorage.getItem.bind(sessionStorage);
    const originalSet = sessionStorage.setItem.bind(sessionStorage);
    let unavailableReadback = false;
    const resumeRead = failedResume
      ? vi.spyOn(sessionStorage, "getItem").mockImplementation((key) => {
          if (key === storageKey && unavailableReadback) {
            throw new Error("Storage unavailable");
          }
          return originalGet(key);
        })
      : undefined;
    const resumeSave = failedResume
      ? vi.spyOn(sessionStorage, "setItem").mockImplementation((key, value) => {
          if (key === storageKey && scenario === "failed Resume") {
            throw new DOMException("Storage full", "QuotaExceededError");
          }
          originalSet(key, value);
          if (key === storageKey) {
            unavailableReadback = true;
          }
        })
      : undefined;
    onTestFinished(() => {
      resumeRead?.mockRestore();
      resumeSave?.mockRestore();
    });
    if (resumeSave) {
      expect(listStoredChatOutboxes(host)[0]?.queue.map((item) => item.sendPaused)).toEqual([
        true,
        true,
        true,
      ]);
    }
    if (failedResume) {
      host.connected = false;
    }
    resumeChatQueue(host);
    if (resumeSave) {
      expect(parkedChatQueueRows(host)).toEqual(new Set(["first", "second", "review"]));
      expect(host.chatQueue.map((item) => item.id)).toEqual(["first", "second", "review"]);
      await flushChatQueueForEvent(host);
      expect(requestCalls(host.request, "chat.send")).toEqual([]);
      if (scenario === "unverified Resume") {
        resumeChatQueue(host);
        expect(parkedChatQueueRows(host)).toEqual(new Set(["first", "second", "review"]));
        expect(host.chatQueue.map((item) => item.id)).toEqual(["first", "second", "review"]);
      }
      if (scenario === "failed Resume") {
        expect(listStoredChatOutboxes(host)[0]?.queue.map((item) => item.sendPaused)).toEqual([
          true,
          true,
          true,
        ]);
      }
      resumeRead?.mockRestore();
      resumeSave.mockRestore();
      if (scenario === "failed Resume") {
        detach();
        reloadChatDocumentStorage([attachment]);
        host = makeChatHost({ requestHandlers });
        onTestFinished(chatOutboxOwner(host).subscribe(host));
        advertiseIdle(host);
        await resumeStoredChatOutboxes(host);
        expect(parkedChatQueueRows(host)).toEqual(new Set(["first", "second", "review"]));
        expect(requestCalls(host.request, "chat.send")).toEqual([]);
      } else {
        host.connected = true;
      }
      resumeChatQueue(host);
    }
    await waitForFast(() => expect(requestCalls(host.request, "chat.send")).toHaveLength(2));
    const sends = requestCalls(host.request, "chat.send").map(([, params]) =>
      requireRecord(params, "send"),
    );
    expect(sends.map((params) => params.message)).toEqual(["First follow-up", "Second follow-up"]);
    expect(sends[0]?.attachments).toMatchObject([
      { fileName: "brief.pdf", mimeType: "application/pdf", content: "JVBERi0xLjQK" },
    ]);
    await waitForFast(() => expect(host.chatQueue.map((item) => item.id)).toEqual(["review"]));
    expect(host.chatQueue[0]?.sendState).toBe("held");
    expect(parkedChatQueueRows(host)).toBeUndefined();
  },
);

it.each([
  "durable",
  "volatile Resume",
  "volatile Retry",
  "volatile Remove",
  "volatile Resume and Remove",
] as const)(
  "keeps Stop through settings completion and retained-input recovery (%s)",
  async (mode) => {
    const local = mode !== "durable";
    const attachment = local ? createStagedAttachment("volatile-pause-attachment") : undefined;
    const host = makeChatHost({
      chatQueue: [queued("settings", "Waiting for settings", 1, "waiting-idle")],
      requestHandlers: {
        "sessions.abort": { status: "aborted" },
        "chat.history": idleChatHistory(),
        "chat.send": (params: unknown) => ({
          ...ack("ok")(params),
          ...(local ? { messageSeq: 1 } : {}),
        }),
      },
    });
    const owner = admitAndSubscribe(host);
    const settings = createDeferred<boolean>();
    const delivering = deliverChatQueueItem(host, host.chatQueue[0]!, {
      pendingSettings: settings.promise,
    });
    onTestFinished(async () => {
      settings.resolve(true);
      await delivering;
      setChatQueuePaused(host, false);
    });
    await waitForFast(() => expect(host.chatQueue[0]?.sendState).toBe("waiting-model"));
    const admission = captureChatOutboxAdmission(host, host.sessionKey);
    const staged = owner.stage(
      host,
      admission.scope,
      queued("staged", "Awaiting admission", 2, "waiting-idle"),
    );
    const volatile = owner.keep(
      host,
      admission.scope,
      queued(
        "volatile",
        "Retained locally",
        local ? 0 : 3,
        local ? "held" : "waiting-idle",
        local ? { orderKey: 0, sendRunId: "volatile-run", attachments: [attachment!] } : {},
      ),
      true,
    );

    await handleAbortChat(host, { scope: "session" });
    expect(owner.admit(host, admission, staged)).toBe("admitted");
    if (!local) {
      expect(owner.admit(host, admission, volatile)).toBe("admitted");
    }
    settings.resolve(true);
    await delivering;

    expect(requestCalls(host.request, "chat.send")).toEqual([]);
    if (!local) {
      expect(listStoredChatOutboxes(host)[0]?.queue).toMatchObject([
        { id: "settings", sendState: "waiting-idle", sendPaused: true },
        { id: "staged", sendState: "waiting-idle", sendPaused: true },
        { id: "volatile", sendState: "waiting-idle", sendPaused: true },
      ]);
      resumeChatQueue(host);
      await waitForFast(() => expect(requestCalls(host.request, "chat.send")).toHaveLength(3));
      expect(requestCalls(host.request, "chat.send").map(([, params]) => params)).toMatchObject([
        { message: "Waiting for settings" },
        { message: "Awaiting admission" },
        { message: "Retained locally" },
      ]);
      return;
    }

    await loadChatHistory(host);
    expect(host.chatQueue[0]?.id).toBe("volatile");
    expect(owner.hasVolatile(host, "volatile")).toBe(true);
    expect(listStoredChatOutboxes(host)[0]?.queue.map((item) => item.id)).toEqual([
      "settings",
      "staged",
    ]);
    expect(parkedChatQueueRows(host)).toEqual(new Set(["volatile", "settings", "staged"]));
    const key = storageTargetForComposer(host).key;
    const before = sessionStorage.getItem(key);
    const originalGet = sessionStorage.getItem.bind(sessionStorage);
    const projection = projectSource(host, {
      read: (source) => source.chatQueue,
      subscribe: subscribeChatOutboxQueue,
      equality: "revision",
    });
    onTestFinished(projection.dispose);
    const retry = vi.fn((id: string) => retryQueuedChatMessage(host, id, { source: "user" }));
    const view = mountSolid(renderChatQueueSolid, {
      get queue() {
        return projection.read();
      },
      connected: host.connected,
      get pausedQueueIds() {
        projection.read();
        return parkedChatQueueRows(host);
      },
      onQueueRetry: retry,
      onQueueRemove: (id: string) => removeQueuedMessage(host, id, { discard: true }),
    });
    onTestFinished(view.dispose);
    const localRow = () => view.container.querySelector('[data-chat-queue-item="volatile"]');
    expect(localRow()?.textContent).toContain("Paused");
    const get = vi.spyOn(sessionStorage, "getItem").mockImplementation((target) => {
      if (target === key) {
        throw new Error("Storage unavailable");
      }
      return originalGet(target);
    });
    const event = new StorageEvent("storage", { key });
    Object.defineProperty(event, "storageArea", { value: sessionStorage });
    window.dispatchEvent(event);
    try {
      if (mode === "volatile Remove" || mode === "volatile Resume and Remove") {
        if (mode === "volatile Resume and Remove") {
          resumeChatQueue(host);
          await waitForFast(() => expect(localRow()?.textContent).not.toContain("Paused"));
        }
        const remove = localRow()?.querySelector<HTMLButtonElement>(".chat-queue__remove");
        expect(remove).toBeDefined();
        expect(remove?.disabled).toBe(false);
        remove!.click();
        await waitForFast(() => expect(localRow()).toBeNull());
        expect(owner.hasVolatile(host, "volatile")).toBe(false);
        expect(host.chatQueue.map((item) => item.id)).toEqual(["settings", "staged"]);
        expect(host.chatQueue.every((item) => item.sendPaused)).toBe(true);
        expect(requestCalls(host.request, "chat.send")).toEqual([]);
        expect(originalGet(key)).toBe(before);
      } else {
        if (mode === "volatile Resume") {
          resumeChatQueue(host);
        } else {
          await retryQueuedChatMessage(host, "volatile", { source: "user" });
        }
        expect(parkedChatQueueRows(host)).toEqual(new Set(["settings", "staged"]));
        if (mode === "volatile Resume") {
          await flushChatQueueForEvent(host);
          expect(requestCalls(host.request, "chat.send")).toEqual([]);
          expect(owner.hasVolatile(host, "volatile")).toBe(true);
          expect(host.chatQueue.map((item) => item.id)).toEqual(["volatile", "settings", "staged"]);
          expect(host.chatQueue[0]).toMatchObject({
            id: "volatile",
            text: "Retained locally",
            sendState: "held",
            sendRunId: "volatile-run",
            attachments: [attachment!],
          });
          expect(originalGet(key)).toBe(before);
          await waitForFast(() => expect(localRow()?.textContent).not.toContain("Paused"));
          expect(
            view.container.querySelector('[data-chat-queue-item="settings"]')?.textContent,
          ).toContain("Paused");
          const buttons = view.container.querySelectorAll<HTMLButtonElement>(
            '[data-chat-queue-item="volatile"] .chat-queue__retry',
          );
          expect(buttons).toHaveLength(1);
          expect(buttons[0]?.disabled).toBe(false);
          buttons[0]!.click();
          expect(retry).toHaveBeenCalledExactlyOnceWith("volatile");
          await retry.mock.results[0]?.value;
        }
        await waitForFast(() => expect(requestCalls(host.request, "chat.send")).toHaveLength(1));
        expect(requestCalls(host.request, "chat.send")[0]?.[1]).toMatchObject({
          message: "Retained locally",
          idempotencyKey: expect.any(String),
          attachments: [
            { fileName: "brief.pdf", mimeType: "application/pdf", content: "JVBERi0xLjQK" },
          ],
        });
        const sent = requireRecord(requestCalls(host.request, "chat.send")[0]?.[1], "send");
        expect(sent.idempotencyKey).not.toBe("");
        expect(owner.hasVolatile(host, "volatile")).toBe(false);
        await flushChatQueueForEvent(host);
        expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
        expect(originalGet(key)).toBe(before);
        expect(parkedChatQueueRows(host)).toEqual(new Set(["settings", "staged"]));
      }
    } finally {
      get.mockRestore();
    }
    owner.syncHost(host);
    expect(host.chatQueue.map((item) => item.id)).toEqual(["settings", "staged"]);
    expect(listStoredChatOutboxes(host)[0]?.queue.every((item) => item.sendPaused)).toBe(true);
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
  admitAndSubscribe(host);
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
    const host = makeChatHost({
      sessionKey: first,
      chatQueue: [
        queued("delivery-scope", "Retained input", 1, "waiting-idle", {
          sendRunId: "retained-route-id",
        }),
      ],
      requestHandlers: { "chat.history": idleChatHistory(first), "chat.send": ack("ok") },
    });
    admitAndSubscribe(host);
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
    admitAndSubscribe(host);
    const item = host.chatQueue[0]!;
    const storedKey = item.sessionKey!;
    const options = explicit ? { routingSessionKey: first } : undefined;
    expect(finishChatDeliveryAdmission(host, item, "durable", options)).toBe("pending");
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
  const host = makeChatHost({
    sessionKey: first,
    requestHandlers: {},
    chatQueue: [queued("held-picker", "Retained input", 1, "waiting-idle")],
  });
  admitAndSubscribe(host);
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

it("delivers a fresh known route past a held sibling in the folded bucket", async () => {
  const held = {
    ...queued("held-sibling", "Keep sibling held", 1, "held"),
    routingSessionKey: second,
  };
  const host = makeChatHost({
    sessionKey: first,
    chatMessage: "Send first now",
    chatQueue: [held],
    requestHandlers: { "chat.send": ack("ok") },
  });
  admitAndSubscribe(host);
  await handleSendChat(host);
  expect(requestCalls(host.request, "chat.send").map(([, params]) => params)).toMatchObject([
    { sessionKey: first, message: "Send first now" },
  ]);
  expect(listStoredChatOutboxes(host)[0]?.queue).toMatchObject([
    { id: "held-sibling", sendState: "held", routingSessionKey: second },
  ]);
});

it("keeps FIFO within one recorded route while another route is held", async () => {
  const host = makeChatHost({
    sessionKey: first,
    chatQueue: [
      { ...queued("held-b", "B stays held", 1, "held"), routingSessionKey: second },
      { ...queued("first-a", "A one", 2, "waiting-idle"), routingSessionKey: first },
      { ...queued("second-a", "A two", 3, "waiting-idle"), routingSessionKey: first },
    ],
    requestHandlers: { "chat.send": ack("ok"), "chat.history": idleChatHistory(first) },
  });
  admitAndSubscribe(host);
  await flushChatQueueForEvent(host);
  expect(
    requestCalls(host.request, "chat.send").map(
      ([, params]) => requireRecord(params, "send").message,
    ),
  ).toEqual(["A one", "A two"]);
  expect(listStoredChatOutboxes(host)[0]?.queue).toMatchObject([
    { id: "held-b", sendState: "held" },
  ]);
});

it("does not use a sibling history or leaf for a recorded background destination", () => {
  const host = makeChatHost({
    sessionKey: second,
    chatLoading: true,
    chatDisplayedLeafEntryId: "sibling-leaf",
    chatQueue: [
      {
        ...queued("background-first", "First background input", 1, "waiting-idle", {
          queueMode: "steer",
        }),
        routingSessionKey: first,
      },
    ],
    requestHandlers: { "chat.history": idleChatHistory(second) },
  });
  const owner = admitAndSubscribe(host);
  expect(host.chatQueue).toEqual([]);
  const located = owner.locate(host, "background-first");
  expect(located).toBeDefined();
  const item = located!.item;
  const waiting = waitForQueuedChatHistory(host, item, located!.scope.sessionKey);
  onTestFinished(async () => {
    await waiting;
  });
  expect(waiting).toBeUndefined();
  expect(resolveQueuedChatLeaf(host, item, { routingSessionKey: second })).toBeUndefined();
  expect(requestCalls(host.request, "chat.history")).toEqual([]);
});

it.each([
  { reason: "children", holds: true },
  { reason: "background-command", holds: true },
  { reason: "message", holds: false },
] as const)("holds a queued message while the agent waits for $reason: $holds", async (wait) => {
  const history = idleChatHistory(first);
  const waiting = {
    ...history,
    sessionInfo: { ...history.sessionInfo, yieldWaitReasons: [wait.reason] },
  };
  let current: typeof history = waiting;
  const host = makeChatHost({
    sessionKey: first,
    chatQueue: [
      {
        ...queued("after-the-turn", "Next task", 1, "waiting-idle"),
        routingSessionKey: first,
      },
    ],
    requestHandlers: { "chat.send": ack("ok"), "chat.history": () => current },
  });
  admitAndSubscribe(host);
  const changed = () =>
    resumeStoredChatOutboxes(host, {
      type: "event",
      event: "sessions.changed",
      payload: { sessionKey: first, hasActiveRun: false },
    });
  await changed();
  expect(requestCalls(host.request, "chat.send")).toHaveLength(wait.holds ? 0 : 1);
  current = history;
  await changed();
  expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
});

it.each([
  { older: "the open chat's snapshot", listed: false },
  { older: "the chat list", listed: true },
])(
  "sends a queued message once a fresh read is idle, even if $older is older",
  async ({ listed }) => {
    const history = idleChatHistory(first);
    const sessionId = "waiting-session";
    const idle = { ...history, sessionId, sessionInfo: { ...history.sessionInfo, sessionId } };
    let current: typeof idle = {
      ...idle,
      sessionInfo: { ...idle.sessionInfo, yieldWaitReasons: ["background-command"] },
    };
    const host = makeChatHost({
      sessionKey: first,
      requestHandlers: { "chat.send": ack("ok"), "chat.history": () => current },
    });
    await loadChatHistory(host);
    host.sessionsResult = listed
      ? sessionsResult([
          { ...idle.sessionInfo, hasActiveRun: false, yieldWaitReasons: ["background-command"] },
        ])
      : null;
    host.chatQueue = [
      { ...queued("after-the-turn", "Next task", 1, "waiting-idle"), routingSessionKey: first },
    ];
    admitAndSubscribe(host);
    const changed = () =>
      resumeStoredChatOutboxes(host, {
        type: "event",
        event: "sessions.changed",
        payload: { sessionKey: first, hasActiveRun: false },
      });
    await changed();
    expect(requestCalls(host.request, "chat.send")).toHaveLength(0);
    current = idle;
    await changed();
    expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
  },
);

it("preserves a recorded target across rejected sibling retry and renewed own retry", async () => {
  const host = makeChatHost({
    sessionKey: first,
    currentSessionId: "first-physical",
    chatQueue: [
      {
        ...queued("retry-first", "Retry the original target", 1, "failed", {
          sendRunId: "old-attempt",
          sendAttempts: 1,
          sessionId: "first-physical",
          sendError: "Original failure",
        }),
        routingSessionKey: first,
      },
    ],
    requestHandlers: { "chat.send": ack("ok"), "chat.history": idleChatHistory(first) },
  });
  admitAndSubscribe(host);
  const before = structuredClone(listStoredChatOutboxes(host)[0]?.queue[0]);
  expect(before).toMatchObject({ routingSessionKey: first });
  host.sessionKey = second;
  host.currentSessionId = "second-physical";
  await retryQueuedChatMessage(host, "retry-first", { source: "user" });
  expect(requestCalls(host.request, "chat.send")).toEqual([]);
  expect(listStoredChatOutboxes(host)[0]?.queue[0]).toEqual(before);
  host.sessionKey = first;
  host.currentSessionId = "first-physical";
  await retryQueuedChatMessage(host, "retry-first", { source: "user" });
  const sent = requireRecord(requestCalls(host.request, "chat.send")[0]?.[1], "renewed own retry");
  expect(sent).toMatchObject({ sessionKey: first, sessionId: "first-physical" });
  expect(sent.idempotencyKey).not.toBe("old-attempt");
});

it("does not dispatch a changed recorded destination after a settings wait", async () => {
  const pending = createDeferred<boolean>();
  const host = makeChatHost({
    sessionKey: first,
    chatQueue: [
      {
        ...queued("destination-race", "Keep target stable", 1, "waiting-idle"),
        routingSessionKey: first,
      },
    ],
    requestHandlers: {},
  });
  admitAndSubscribe(host);
  const item = host.chatQueue[0]!;
  expect(item).toMatchObject({ routingSessionKey: first });
  const deliver = vi.fn(() => "sent" as const);
  const settled = settleDeliverySettings(
    host,
    item,
    "durable",
    item.sessionKey!,
    { pendingSettings: pending.promise },
    deliver,
  );
  onTestFinished(async () => {
    pending.resolve(true);
    await settled;
  });
  expect(
    updateQueuedMessage(host, item.id, (current) => ({
      ...current,
      routingSessionKey: second,
    })),
  ).not.toBeNull();
  pending.resolve(true);
  expect(await settled).toBe("pending");
  expect(deliver).not.toHaveBeenCalled();
  expect(listStoredChatOutboxes(host)[0]?.queue[0]).toMatchObject({ routingSessionKey: second });
});

it("blocks a later input only in the held input's recorded route", async () => {
  const host = makeChatHost({
    sessionKey: second,
    chatQueue: [
      { ...queued("held-a", "A one stays held", 1, "held"), routingSessionKey: first },
      { ...queued("later-a", "A two must wait", 2, "waiting-idle"), routingSessionKey: first },
      { ...queued("ready-b", "B may send", 3, "waiting-idle"), routingSessionKey: second },
    ],
    requestHandlers: { "chat.send": ack("ok"), "chat.history": idleChatHistory(second) },
  });
  admitAndSubscribe(host);
  await flushChatQueueForEvent(host);
  expect(
    requestCalls(host.request, "chat.send").map(
      ([, params]) => requireRecord(params, "send").message,
    ),
  ).toEqual(["B may send"]);
  expect(listStoredChatOutboxes(host)[0]?.queue).toMatchObject([
    { id: "held-a" },
    { id: "later-a" },
  ]);
});

it("retires an owned history wait when its recorded route leaves the pane", async () => {
  const history = createDeferred<ReturnType<typeof idleChatHistory>>();
  const host = makeChatHost({
    sessionKey: first,
    chatLoading: true,
    chatQueue: [
      {
        ...queued("waiting-first", "First input", 1, "waiting-idle", { queueMode: "steer" }),
        routingSessionKey: first,
      },
    ],
    requestHandlers: {
      "chat.history": () => history.promise,
      "chat.startup": () => history.promise,
    },
  });
  admitAndSubscribe(host);
  const item = host.chatQueue[0]!;
  const waiting = waitForQueuedChatHistory(host, item, item.sessionKey!);
  onTestFinished(async () => {
    history.resolve(idleChatHistory(first));
    await waiting;
  });
  expect(waiting).toBeDefined();
  await vi.waitFor(() =>
    expect(
      requestCalls(host.request, "chat.history").length +
        requestCalls(host.request, "chat.startup").length,
    ).toBeGreaterThan(0),
  );
  host.sessionKey = second;
  host.chatDisplayedLeafEntryId = "second-leaf";
  history.resolve(idleChatHistory(first));
  expect(await waiting).toBeNull();
  expect(host.chatQueue[0]).toMatchObject({ queueMode: "steer", routingSessionKey: first });
  expect(requestCalls(host.request, "chat.send")).toEqual([]);
});

it.each(["recorded", "legacy"] as const)(
  "uses the accepted physical-session binding without a second recovery read (%s)",
  async (provenance) => {
    const route = "agent:main:main:thread:$Ab";
    const wire = provenance === "recorded" ? route : route.toLowerCase();
    let historyReads = 0;
    const host = makeChatHost({
      sessionKey: route,
      currentSessionId: null,
      chatQueue: [
        queued("bind-once", "Retained input", 1, "waiting-idle", {
          sendRunId: "bind-once-run",
          ...(provenance === "recorded" ? { routingSessionKey: route } : {}),
        }),
      ],
      requestHandlers: {
        "chat.history": () => {
          historyReads += 1;
          if (historyReads > 1) {
            throw new Error("Unexpected second recovery read");
          }
          const history = idleChatHistory(wire);
          return {
            ...history,
            sessionId: "bound-physical",
            sessionInfo: { ...history.sessionInfo, sessionId: "bound-physical" },
          };
        },
        "chat.send": ack("started"),
      },
    });
    admitAndSubscribe(host);
    expect(listStoredChatOutboxes(host)[0]?.queue[0]?.sessionId).toBeUndefined();

    await resumeStoredChatOutboxes(host);

    expect(historyReads).toBe(1);
    expect(requestCalls(host.request, "chat.send").map(([, params]) => params)).toMatchObject([
      {
        sessionKey: wire,
        sessionId: "bound-physical",
        idempotencyKey: "bind-once-run",
        message: "Retained input",
      },
    ]);
  },
);

describe("stored readiness owner and commit boundaries", () => {
  it.each(
    ["client", "epoch", "gateway", "account"].flatMap((owner) =>
      [false, true].map((rejected) => ({ owner, rejected })),
    ),
  )(
    "stops stale $owner history before another route (rejected: $rejected)",
    async ({ owner, rejected }) => {
      const started = createDeferred();
      const history = createDeferred<ReturnType<typeof idleChatHistory>>();
      const host = makeChatHost({
        sessionKey: first,
        currentSessionId: null,
        chatQueue: [first, second].map((route, index) =>
          queued(`readiness-${index}`, `Input ${index}`, index + 1, "waiting-idle", {
            routingSessionKey: route,
          }),
        ),
        requestHandlers: {
          "chat.history": (params: unknown) => {
            const route = String(requireRecord(params, "history").sessionKey);
            if (route === first) {
              started.resolve();
              return history.promise;
            }
            return idleChatHistory(route);
          },
        },
      });
      const originalClient = host.client!;
      const originalSettings = host.settings;
      const account = vi.spyOn(originalClient, "recoveryScope", "get");
      if (owner === "gateway" || owner === "account") {
        if (owner === "account") {
          account.mockReturnValue("replacement-account");
        }
        const replacement = makeChatHost({
          client: originalClient,
          sessionKey: second,
          settings:
            owner === "gateway" ? { gatewayUrl: "ws://replacement.invalid" } : originalSettings,
          chatQueue: [
            {
              ...queued("replacement", "Replacement input", 1, "waiting-idle"),
              routingSessionKey: second,
            },
          ],
        });
        admitHostQueueItems(replacement);
        account.mockReturnValue("test-recovery-scope");
      }
      admitAndSubscribe(host);
      const key = storageTargetForComposer(host).key;
      const before = sessionStorage.getItem(key);
      const send = vi.fn(async () => "pending" as const);
      const replacementRequest = vi.fn(async () => idleChatHistory(second));
      const draining = scheduleStoredChatOutboxDrain(host, listStoredChatOutboxes(host)[0]!, {
        sendQueuedChatMessage: send,
      });
      try {
        await awaitGateBeforeSettlement(
          started.promise,
          draining,
          "readiness history did not start",
        );
        if (owner === "client") {
          host.client = createTestGatewayClient(replacementRequest);
        }
        if (owner === "epoch") {
          host.connectionEpoch += 1;
        }
        if (owner === "gateway") {
          host.settings = { ...host.settings, gatewayUrl: "ws://replacement.invalid" };
        }
        if (owner === "account") {
          account.mockReturnValue("replacement-account");
        }
        if (rejected) {
          history.reject(new Error("old connection closed"));
        } else {
          history.resolve(idleChatHistory(first));
        }
        await draining;
        expect(requestCalls(host.request, "chat.history")).toHaveLength(1);
        expect(replacementRequest).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
        expect(sessionStorage.getItem(key)).toBe(before);
      } finally {
        history.resolve(idleChatHistory(first));
        await Promise.allSettled([draining]);
        host.client = originalClient;
        host.settings = originalSettings;
        account.mockRestore();
      }
    },
  );

  it.each(
    ["binding", "mismatch", "rejection"].flatMap((write) =>
      [false, true].map((peerFirst) => ({ write, peerFirst })),
    ),
  )(
    "stops all shared-frame wakes when the $write write fails (peer first: $peerFirst)",
    async ({ write, peerFirst }) => {
      const started = createDeferred();
      const history = createDeferred<ReturnType<typeof idleChatHistory>>();
      const ordinary = {
        ...queued(
          "ordinary",
          "Retained input",
          peerFirst ? 2 : 1,
          "waiting-idle",
          write === "mismatch" ? { sessionId: "original-physical" } : {},
        ),
        routingSessionKey: first,
      };
      const command = {
        ...createQueuedLocalCommand("peer-command", "/reset", {
          sessionKey: second,
          createdAt: peerFirst ? 1 : 2,
        }),
        routingSessionKey: second,
        sendState: "waiting-idle" as const,
      };
      const host = makeChatHost({
        sessionKey: first,
        currentSessionId: null,
        chatQueue: peerFirst ? [command, ordinary] : [ordinary, command],
        requestHandlers: {
          "chat.history": () => {
            started.resolve();
            return history.promise;
          },
        },
      });
      const { peer } = subscribeWithPeer(host);
      const key = storageTargetForComposer(host).key;
      const before = sessionStorage.getItem(key);
      const send = vi.fn(async () => "pending" as const);
      const dependencies = { sendQueuedChatMessage: send };
      const draining = scheduleStoredChatOutboxDrain(
        host,
        listStoredChatOutboxes(host)[0]!,
        dependencies,
      );
      let joining: Promise<void> | undefined;
      let restoreWrite: (() => void) | undefined;
      try {
        await awaitGateBeforeSettlement(
          started.promise,
          draining,
          "readiness history did not start",
        );
        const originalWrite = sessionStorage.setItem.bind(sessionStorage);
        let refused = false;
        const writer = vi.spyOn(sessionStorage, "setItem").mockImplementation((target, value) => {
          if (!refused && target === key) {
            refused = true;
            throw new DOMException("Storage unavailable", "QuotaExceededError");
          }
          originalWrite(target, value);
        });
        restoreWrite = () => writer.mockRestore();
        const frame = gatewayEventFrame("sessions.changed", { key: second });
        joining = resumeStoredWithDependencies(peer, dependencies, frame);
        if (write === "rejection") {
          history.reject(
            new GatewayRequestError({ code: "FORBIDDEN", message: "History unavailable" }),
          );
        } else {
          const result = idleChatHistory(first);
          history.resolve({
            ...result,
            sessionInfo: { ...result.sessionInfo, sessionId: "new-physical" },
          });
        }
        await Promise.all([draining, joining]);
        expect(refused).toBe(true);
        expect(send).not.toHaveBeenCalled();
        expect(requestCalls(host.request, "chat.history")).toHaveLength(1);
        expect(sessionStorage.getItem(key)).toBe(before);
        expect(host.chatError).toBe(chatOfflineQueueStorageError());
      } finally {
        history.resolve(idleChatHistory(first));
        await Promise.allSettled([draining, joining]);
        restoreWrite?.();
      }
    },
  );
});

describe("stored delivery commit boundaries", () => {
  it.each(
    ["attempt", "retirement", "reconnect", "settings"].flatMap((phase) =>
      [false, true].flatMap((command) =>
        [false, true].map((peerFirst) => ({ phase, command, peerFirst })),
      ),
    ),
  )(
    "stops after a refused $phase write (command: $command, peer first: $peerFirst)",
    async ({ phase, command, peerFirst }) => {
      const started = createDeferred();
      const ready = createDeferred();
      const settings = createDeferred<boolean>();
      const firstItem = {
        ...(command
          ? createQueuedLocalCommand("first-input", "/reset", { sessionKey: first })
          : queued("first-input", "First input", 1, "waiting-idle")),
        sendRunId: "first-run",
        sessionId: "first-physical",
        routingSessionKey: first,
        sendState: "waiting-idle" as const,
        createdAt: peerFirst ? 2 : 1,
      };
      const sibling = {
        ...createQueuedLocalCommand("peer-input", "/reset", {
          sessionKey: second,
          createdAt: peerFirst ? 1 : 2,
        }),
        routingSessionKey: second,
        sendState: "waiting-idle" as const,
      };
      let armed = false;
      const host = makeChatHost({
        sessionKey: first,
        currentSessionId: "first-physical",
        confirmConversationReset: async () => true,
        chatQueue: peerFirst ? [sibling, firstItem] : [firstItem, sibling],
        requestHandlers: {
          "chat.history": (params: unknown) => {
            const result = idleChatHistory(String(requireRecord(params, "history").sessionKey));
            return {
              ...result,
              sessionInfo: { ...result.sessionInfo, sessionId: "first-physical" },
            };
          },
          "chat.send": (params: unknown) => {
            if (requireRecord(params, "send").sessionKey === first) {
              if (phase === "retirement" || phase === "reconnect") {
                armed = true;
              }
              if (phase === "reconnect") {
                throw gatewayRequestError("UNAVAILABLE", "Gateway temporarily unavailable", {
                  retryable: true,
                });
              }
            }
            return ack("started")(params);
          },
        },
      });
      const { owner, peer } = subscribeWithPeer(host);
      const key = storageTargetForComposer(host).key;
      const originalWrite = sessionStorage.setItem.bind(sessionStorage);
      let refused = false;
      const writer = vi.spyOn(sessionStorage, "setItem").mockImplementation((target, value) => {
        if (armed && !refused && target === key) {
          refused = true;
          throw new DOMException("Storage unavailable", "QuotaExceededError");
        }
        originalWrite(target, value);
      });
      const send = vi.fn<typeof sendQueuedChatMessage>(async (...args) => {
        if (args[1] === "first-input") {
          started.resolve();
          await ready.promise;
        }
        return sendQueuedChatMessage(...args);
      });
      const dependencies = { sendQueuedChatMessage: send };
      const draining = scheduleStoredChatOutboxDrain(
        host,
        listStoredChatOutboxes(host)[0]!,
        dependencies,
        "first-input",
        phase === "settings" ? { pendingSettings: settings.promise } : {},
      );
      let joining: Promise<void> | undefined;
      try {
        await awaitGateBeforeSettlement(started.promise, draining, "first delivery did not start");
        joining = resumeStoredWithDependencies(
          peer,
          dependencies,
          gatewayEventFrame("sessions.changed", { key: second }),
        );
        armed = phase === "attempt" || phase === "settings";
        settings.resolve(true);
        ready.resolve();
        await Promise.all([draining, joining]);
        expect(refused).toBe(true);
        expect(send.mock.calls.map(([, id]) => id)).toEqual(["first-input"]);
        expect(requestCalls(host.request, "chat.send")).toHaveLength(
          phase === "attempt" || phase === "settings" ? 0 : 1,
        );
        expect(owner.locate(host, "first-input")?.item.sendRunId).toBe("first-run");
        expect(owner.locate(host, "peer-input")).toBeDefined();
        expect(host.chatError).toBe(
          phase === "retirement" ? chatQueueCleanupError() : chatOfflineQueueStorageError(),
        );
      } finally {
        ready.resolve();
        settings.resolve(true);
        await Promise.allSettled([draining, joining]);
        writer.mockRestore();
      }
    },
  );

  it.each([false, true])(
    "keeps a provider hold route-local only after its write succeeds (refused: %s)",
    async (refuseWrite) => {
      const host = makeChatHost({
        sessionKey: first,
        chatQueue: [
          { ...queued("held-input", "Held input", 1, "waiting-idle"), routingSessionKey: first },
          { ...queued("peer-input", "Peer input", 2, "waiting-idle"), routingSessionKey: second },
        ],
        requestHandlers: {
          "chat.history": (params: unknown) =>
            idleChatHistory(String(requireRecord(params, "history").sessionKey)),
        },
      });
      const { owner } = subscribeWithPeer(host);
      host.sessionsResult = sessionsResult(
        [
          {
            key: first,
            agentId: "main",
            kind: "direct",
            updatedAt: 1,
            providerReview: {
              id: "held-review",
              runId: "review-run",
              explanation: "Review needed",
              continuationMessage: "Continue",
              canContinue: true,
            },
          },
        ],
        1,
      );
      const key = storageTargetForComposer(host).key;
      const originalWrite = sessionStorage.setItem.bind(sessionStorage);
      let refused = false;
      const writer = vi.spyOn(sessionStorage, "setItem").mockImplementation((target, value) => {
        if (refuseWrite && !refused && target === key) {
          refused = true;
          throw new DOMException("Storage unavailable", "QuotaExceededError");
        }
        originalWrite(target, value);
      });
      const send = vi.fn(async (currentHost: ChatHost, id: string) => {
        expect(owner.remove(currentHost, id)).not.toBeNull();
        return "sent" as const;
      });
      try {
        await scheduleStoredChatOutboxDrain(host, listStoredChatOutboxes(host)[0]!, {
          sendQueuedChatMessage: send,
        });
        expect(send.mock.calls.map(([, id]) => id)).toEqual(refuseWrite ? [] : ["peer-input"]);
        expect(owner.locate(host, "held-input")?.item.sendState).toBe(
          refuseWrite ? "waiting-idle" : "held",
        );
        if (refuseWrite) {
          expect(host.chatError).toBe(chatOfflineQueueStorageError());
        }
      } finally {
        writer.mockRestore();
      }
    },
  );
});

it("keeps a replacement attempt distinct from failed acknowledgment retirement", async () => {
  const host = makeChatHost({
    sessionKey: first,
    currentSessionId: "first-physical",
    chatQueue: [
      {
        ...queued("replaced-input", "Original input", 1, "waiting-idle", {
          sendRunId: "original-run",
          sessionId: "first-physical",
        }),
        routingSessionKey: first,
      },
      { ...queued("peer-input", "Peer input", 2, "waiting-idle"), routingSessionKey: second },
    ],
    requestHandlers: {
      "chat.history": (params: unknown) =>
        idleChatHistory(String(requireRecord(params, "history").sessionKey)),
      "chat.send": (params: unknown) => {
        if (requireRecord(params, "send").sessionKey === first) {
          expect(
            updateQueuedMessage(host, "replaced-input", (item) => ({
              ...item,
              text: "Replacement input",
              sendRunId: "replacement-run",
              sendState: "held",
            })),
          ).not.toBeNull();
        }
        return ack("started")(params);
      },
    },
  });
  const owner = admitAndSubscribe(host);
  await scheduleStoredChatOutboxDrain(
    host,
    listStoredChatOutboxes(host)[0]!,
    chatOutboxDrainDependencies,
    "replaced-input",
    {},
  );
  expect(
    requestCalls(host.request, "chat.send").map(
      ([, params]) => requireRecord(params, "send").message,
    ),
  ).toEqual(["Original input", "Peer input"]);
  expect(owner.locate(host, "replaced-input")?.item).toMatchObject({
    text: "Replacement input",
    sendRunId: "replacement-run",
    sendState: "held",
  });
  expect(host.chatError).not.toBe(chatOfflineQueueStorageError());
});

describe("mixed recorded and legacy destination ownership", () => {
  it.each([false, true])(
    "keeps a legacy fallback behind its held recorded destination (case-distinct: %s)",
    async (caseDistinct) => {
      const fallback = caseDistinct ? "agent:main:main:thread:$ab" : "agent:main:main";
      const selected = caseDistinct ? "agent:main:main:thread:$Ab" : fallback;
      const host = makeChatHost({
        sessionKey: selected,
        chatQueue: [
          {
            ...queued("held-recorded", "Held recorded input", 1, "held"),
            routingSessionKey: fallback,
          },
          queued("legacy-later", "Legacy input must wait", 2, "waiting-idle"),
          ...(caseDistinct
            ? [
                {
                  ...queued("ready-other", "Other destination may send", 3, "waiting-idle"),
                  routingSessionKey: selected,
                },
              ]
            : []),
        ],
        requestHandlers: {
          "chat.history": (params: unknown) =>
            idleChatHistory(String(requireRecord(params, "history").sessionKey)),
          "chat.send": ack("ok"),
        },
      });
      admitAndSubscribe(host);

      await flushChatQueueForEvent(host);

      expect(
        requestCalls(host.request, "chat.send").map(
          ([, params]) => requireRecord(params, "send").message,
        ),
      ).toEqual(caseDistinct ? ["Other destination may send"] : []);
      expect(
        new Set(
          requestCalls(host.request, "chat.history").map(
            ([, params]) => requireRecord(params, "history").sessionKey,
          ),
        ),
      ).toEqual(new Set(caseDistinct ? [selected] : []));
      expect(listStoredChatOutboxes(host)[0]?.queue.map((item) => item.id)).toEqual([
        "held-recorded",
        "legacy-later",
      ]);
    },
  );

  it("lets recorded siblings pass a held legacy destination in their own FIFO", async () => {
    const selected = "agent:main:main:thread:$Ab";
    const host = makeChatHost({
      sessionKey: selected,
      chatQueue: [
        queued("held-legacy", "Legacy held input", 1, "held"),
        {
          ...queued("first-recorded", "Recorded first", 2, "waiting-idle"),
          routingSessionKey: selected,
        },
        queued("later-legacy", "Legacy later input", 3, "waiting-idle"),
        {
          ...queued("second-recorded", "Recorded second", 4, "waiting-idle"),
          routingSessionKey: selected,
        },
      ],
      requestHandlers: {
        "chat.history": idleChatHistory(selected),
        "chat.send": ack("ok"),
      },
    });
    admitAndSubscribe(host);
    const beforeLegacy = structuredClone(
      listStoredChatOutboxes(host)[0]?.queue.filter((item) => item.routingSessionKey === undefined),
    );
    expect(beforeLegacy?.map((item) => item.id)).toEqual(["held-legacy", "later-legacy"]);

    await flushChatQueueForEvent(host);

    expect(
      requestCalls(host.request, "chat.send").map(([, params]) => ({
        message: requireRecord(params, "recorded sibling send").message,
        sessionKey: requireRecord(params, "recorded sibling send").sessionKey,
      })),
    ).toEqual([
      { message: "Recorded first", sessionKey: selected },
      { message: "Recorded second", sessionKey: selected },
    ]);
    expect(listStoredChatOutboxes(host)[0]?.queue).toEqual(beforeLegacy);
  });

  it("waits for a legacy command's actual fallback pane, then compacts it once", async () => {
    const selected = "agent:main:main:thread:$Ab";
    const fallback = "agent:main:main:thread:$ab";
    const host = makeChatHost({
      sessionKey: selected,
      chatQueue: [
        {
          ...createQueuedLocalCommand("legacy-compact", "/compact", { sessionKey: fallback }),
          sendState: "waiting-idle",
        },
      ],
      requestHandlers: {
        "chat.history": idleChatHistory(fallback),
        "sessions.compact": { ok: true, compacted: true },
      },
    });
    const owner = admitAndSubscribe(host);
    host.chatError = "Selected pane error";

    await resumeStoredChatOutboxes(host);

    expect(requestCalls(host.request, "sessions.compact")).toEqual([]);
    expect(owner.locate(host, "legacy-compact")?.item).toMatchObject({ sendState: "waiting-idle" });
    expect(host.chatError).toBe("Selected pane error");
    host.sessionKey = fallback;
    owner.syncHost(host);
    await resumeStoredChatOutboxes(host);
    expect(requestCalls(host.request, "sessions.compact").map(([, params]) => params)).toEqual([
      { key: fallback },
    ]);
    expect(owner.locate(host, "legacy-compact")).toBeUndefined();
  });

  it.each(["current", "route", "physical session", "connection"] as const)(
    "keeps a queued command owned across history recovery (%s)",
    async (change) => {
      const selected = "agent:main:main:thread:$Ab";
      const sibling = "agent:main:main:thread:$ab";
      const started = createDeferred();
      const history = createDeferred<ReturnType<typeof idleChatHistory>>();
      const host = makeChatHost({
        sessionKey: selected,
        currentSessionId: "physical-before-history",
        chatQueue: [
          {
            ...createQueuedLocalCommand("recover-compact", "/compact", { sessionKey: selected }),
            routingSessionKey: selected,
            sendState: "waiting-idle",
          },
        ],
        requestHandlers: {
          "chat.history": () => {
            started.resolve();
            return history.promise;
          },
          "sessions.compact": { ok: true, compacted: true },
        },
      });
      const owner = admitAndSubscribe(host);
      const draining = resumeStoredChatOutboxes(host);
      onTestFinished(async () => {
        history.resolve(idleChatHistory(selected));
        await draining;
      });
      await awaitGateBeforeSettlement(
        started.promise,
        draining,
        "queued command did not request recovery history",
      );
      if (change === "route") {
        host.sessionKey = sibling;
      } else if (change === "physical session") {
        host.currentSessionId = "physical-after-history";
      } else if (change === "connection") {
        host.connectionEpoch += 1;
      }
      host.chatError = "Current pane error";
      history.resolve(idleChatHistory(selected));
      await draining;

      if (change === "current") {
        expect(requestCalls(host.request, "sessions.compact").map(([, params]) => params)).toEqual([
          { key: selected },
        ]);
        expect(owner.locate(host, "recover-compact")).toBeUndefined();
      } else {
        expect(requestCalls(host.request, "sessions.compact")).toEqual([]);
        expect(owner.locate(host, "recover-compact")?.item).toMatchObject({
          sendState: "waiting-idle",
        });
        expect(host.chatError).toBe("Current pane error");
        if (change === "route") {
          host.sessionKey = selected;
          owner.syncHost(host);
          await resumeStoredChatOutboxes(host);
          expect(
            requestCalls(host.request, "sessions.compact").map(([, params]) => params),
          ).toEqual([{ key: selected }]);
          expect(owner.locate(host, "recover-compact")).toBeUndefined();
        }
      }
    },
  );
});

const invalidSiblingRoute = "agent:main:main:thread:$Ab";
const invalidQueueCases = [
  { label: "conflicting route", routingSessionKey: "agent:other:main:thread:$Ab", agentId: "main" },
  { label: "empty route", routingSessionKey: "", agentId: "main" },
  { label: "non-string route", routingSessionKey: null, agentId: "main" },
  { label: "agent mismatch", routingSessionKey: invalidSiblingRoute, agentId: "other" },
];

function invalidQueueFixture(
  metadata: { routingSessionKey: unknown; agentId: string },
  awaitingDefaults = false,
) {
  const host = makeChatHost({
    settings: { gatewayUrl: "ws://invalid-queue.test" },
    sessionKey: invalidSiblingRoute,
    agentsList: { defaultId: "main", mainKey: "main", scope: "per-sender", agents: [] },
    requestHandlers: {
      "chat.history": idleChatHistory(invalidSiblingRoute),
      "chat.send": ack("ok"),
    },
  });
  const bucket = invalidSiblingRoute.toLowerCase();
  const target = storageTargetForComposer(host);
  const fields = {
    sessionKey: bucket,
    agentId: "main",
    storageScope: outboxStorageScope(host),
    sendState: "waiting-idle",
  };
  sessionStorage.setItem(
    target.key,
    JSON.stringify({
      version: 4,
      gatewayOwner: target.gatewayOwner,
      sessions: {
        [storedChatOutboxScopeKey({ sessionKey: bucket, agentId: "main" })]: {
          updatedAt: 1,
          ...(awaitingDefaults ? { awaitingDefaults: true } : {}),
          queue: [
            {
              ...fields,
              id: "invalid-first",
              text: "Invalid input stays held",
              createdAt: 1,
              ...metadata,
            },
            {
              ...fields,
              id: "valid-second",
              text: "Valid sibling proceeds",
              createdAt: 2,
              routingSessionKey: invalidSiblingRoute,
              sendRunId: "valid-sibling-run",
            },
          ],
        },
      },
      recovery: {},
    }),
  );
  const outbox = listStoredChatOutboxes(host)[0];
  expect(outbox).toBeDefined();
  const invalid = outbox!.queue[0];
  expect(invalid).toBeDefined();
  onTestFinished(chatOutboxOwner(host).subscribe(host));
  return { host, outbox: outbox!, invalid: structuredClone(invalid!) };
}

it.each(
  invalidQueueCases.flatMap((metadata) =>
    [false, true].flatMap((awaitingDefaults) =>
      ["reconnect", "fresh"].map((mode) => Object.assign({}, metadata, { mode, awaitingDefaults })),
    ),
  ),
)(
  "drains a valid sibling after an invalid $label row through $mode selection (pending defaults: $awaitingDefaults)",
  async ({ mode, awaitingDefaults, ...metadata }) => {
    const { host, outbox, invalid } = invalidQueueFixture(metadata, awaitingDefaults);
    expect(invalid).toMatchObject({
      id: "invalid-first",
      sendState: "held",
      sendError: expect.any(String),
      agentId: metadata.agentId,
      routingSessionKey:
        typeof metadata.routingSessionKey === "string" ? metadata.routingSessionKey : "",
    });
    if (mode === "fresh") {
      await scheduleStoredChatOutboxDrain(host, outbox, chatOutboxDrainDependencies, invalid.id, {
        allowActiveRunSend: true,
      });
    } else {
      await flushChatQueueForEvent(host);
    }
    expect(requestCalls(host.request, "chat.send").map(([, params]) => params)).toMatchObject([
      {
        sessionKey: invalidSiblingRoute,
        message: "Valid sibling proceeds",
        idempotencyKey: "valid-sibling-run",
      },
    ]);
    expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
    expect(
      new Set(
        requestCalls(host.request, "chat.history").map(
          ([, params]) => requireRecord(params, "valid sibling history").sessionKey,
        ),
      ),
    ).toEqual(new Set([invalidSiblingRoute]));
    expect(listStoredChatOutboxes(host)[0]?.queue).toEqual([invalid]);
  },
);

it("keeps conflicting agent provenance through defaults, reload, Retry and removal", async () => {
  const { host, invalid } = invalidQueueFixture(invalidQueueCases[3]!, true);
  await flushChatQueueForEvent(host);
  expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
  expect(requestCalls(host.request, "chat.send")[0]?.[1]).toMatchObject({
    message: "Valid sibling proceeds",
  });
  expect(listStoredChatOutboxes(host)[0]?.queue).toEqual([invalid]);

  const storage = createStorageMock();
  for (let index = 0; index < sessionStorage.length; index += 1) {
    const key = sessionStorage.key(index)!;
    storage.setItem(key, sessionStorage.getItem(key)!);
  }
  vi.stubGlobal("sessionStorage", storage);
  const reopened = makeChatHost({
    sessionKey: invalidSiblingRoute,
    settings: { gatewayUrl: "ws://invalid-queue.test" },
    requestHandlers: {
      "chat.history": idleChatHistory(invalidSiblingRoute),
      "chat.send": ack("ok"),
    },
  });
  onTestFinished(chatOutboxOwner(reopened).subscribe(reopened));
  expect(reopened.chatQueue).toEqual([invalid]);
  await retryQueuedChatMessage(reopened, invalid.id, { source: "user" });
  expect(requestCalls(reopened.request, "chat.send")).toEqual([]);
  expect(listStoredChatOutboxes(reopened)[0]?.queue).toEqual([invalid]);
  expect(removeQueuedMessage(reopened, invalid.id, { discard: true })).toBe("removed");
  expect(listStoredChatOutboxes(reopened)).toEqual([]);
});

it("does not rewrite an already-normalized invalid hold", async () => {
  const { host, invalid } = invalidQueueFixture(invalidQueueCases[1]!);
  expect(chatOutboxOwner(host).remove(host, "valid-second")).not.toBeNull();
  const before = sessionStorage.getItem(storageTargetForComposer(host).key);
  const write = vi.spyOn(sessionStorage, "setItem");
  await flushChatQueueForEvent(host);
  expect(write).not.toHaveBeenCalled();
  expect(sessionStorage.getItem(storageTargetForComposer(host).key)).toBe(before);
  expect(chatOutboxOwner(host).locate(host, invalid.id)?.item).toEqual(invalid);
});

it("records an invalid volatile hold before continuing a valid sibling", async () => {
  const host = makeChatHost({
    sessionKey: invalidSiblingRoute,
    requestHandlers: {
      "chat.history": idleChatHistory(invalidSiblingRoute),
      "chat.send": ack("ok"),
    },
  });
  keepVolatileQueuedMessage(
    host,
    host.sessionKey,
    {
      id: "invalid-volatile",
      text: "Invalid volatile input",
      createdAt: 1,
      routingSessionKey: "",
      sendState: "waiting-idle",
    },
    undefined,
    { retryable: true },
  );
  const owner = chatOutboxOwner(host);
  expect(
    owner.admit(host, captureChatOutboxAdmission(host, host.sessionKey), {
      id: "valid-after-volatile",
      text: "Valid input after volatile",
      createdAt: 2,
      routingSessionKey: invalidSiblingRoute,
      sendState: "waiting-idle",
      sendRunId: "valid-after-volatile-run",
    }),
  ).toBe("admitted");
  onTestFinished(owner.subscribe(host));
  expect(owner.locate(host, "invalid-volatile")?.item.sendState).toBe("waiting-idle");
  await flushChatQueueForEvent(host);
  expect(owner.locate(host, "invalid-volatile")?.item).toMatchObject({
    sendState: "held",
    sendError: expect.any(String),
    routingSessionKey: "",
  });
  expect(requestCalls(host.request, "chat.send").map(([, params]) => params)).toMatchObject([
    {
      sessionKey: invalidSiblingRoute,
      message: "Valid input after volatile",
      idempotencyKey: "valid-after-volatile-run",
    },
  ]);
  expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
});

it.each(["legacy", "recorded"] as const)(
  "keeps equivalent bare-address inputs in one FIFO (%s hold)",
  async (heldProvenance) => {
    const stored = "MAIN:THREAD:$Ab";
    const live = "main:thread:$Ab";
    const sibling = "main:thread:$ab";
    const host = makeChatHost({
      sessionKey: stored,
      chatQueue: [
        queued("bare-held", "Held same conversation", 1, "held", {
          sessionKey: stored,
          ...(heldProvenance === "recorded" ? { routingSessionKey: live } : {}),
        }),
        queued("bare-later", "Same conversation must wait", 2, "waiting-idle", {
          sessionKey: stored,
          ...(heldProvenance === "legacy" ? { routingSessionKey: live } : {}),
        }),
        queued("bare-sibling", "Independent event may send", 3, "waiting-idle", {
          sessionKey: stored,
          routingSessionKey: sibling,
        }),
      ],
      requestHandlers: {
        "chat.history": (params: unknown) =>
          idleChatHistory(String(requireRecord(params, "bare history").sessionKey)),
        "chat.send": ack("ok"),
      },
    });
    admitAndSubscribe(host);
    const retained = structuredClone(listStoredChatOutboxes(host)[0]?.queue.slice(0, 2));

    await flushChatQueueForEvent(host);

    expect(requestCalls(host.request, "chat.send").map(([, params]) => params)).toMatchObject([
      { sessionKey: sibling, message: "Independent event may send" },
    ]);
    expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
    expect(
      new Set(
        requestCalls(host.request, "chat.history").map(
          ([, params]) => requireRecord(params, "bare history").sessionKey,
        ),
      ),
    ).toEqual(new Set([sibling]));
    expect(listStoredChatOutboxes(host)[0]?.queue).toEqual(retained);
  },
);

it("discards conflicting agent provenance without removing its sibling after reload", async () => {
  const { host, outbox, invalid } = invalidQueueFixture(invalidQueueCases[3]!);
  const sibling = structuredClone(outbox.queue.find((item) => item.id === "valid-second"));

  expect(removeQueuedMessage(host, invalid.id, { discard: true })).toBe("removed");
  expect(listStoredChatOutboxes(host)[0]?.queue).toEqual([sibling]);
  const storage = createStorageMock();
  for (let index = 0; index < sessionStorage.length; index += 1) {
    const key = sessionStorage.key(index)!;
    storage.setItem(key, sessionStorage.getItem(key)!);
  }
  vi.stubGlobal("sessionStorage", storage);
  const reopened = makeChatHost({
    sessionKey: invalidSiblingRoute,
    settings: { gatewayUrl: "ws://invalid-queue.test" },
    requestHandlers: {
      "chat.history": idleChatHistory(invalidSiblingRoute),
      "chat.send": ack("ok"),
    },
  });
  expect(listStoredChatOutboxes(reopened)[0]?.queue).toEqual([sibling]);
  await resumeStoredChatOutboxes(reopened);
  expect(requestCalls(reopened.request, "chat.send").map(([, params]) => params)).toMatchObject([
    { sessionKey: invalidSiblingRoute, message: "Valid sibling proceeds" },
  ]);
  expect(requestCalls(reopened.request, "chat.send")).toHaveLength(1);
  expect(listStoredChatOutboxes(reopened)).toEqual([]);
});

it("rejects stale removal of a conflicting-agent row", () => {
  const { host, outbox, invalid } = invalidQueueFixture(invalidQueueCases[3]!);
  const target = storageTargetForComposer(host);
  const stored = JSON.parse(sessionStorage.getItem(target.key)!);
  const key = storedChatOutboxScopeKey(outbox);
  stored.sessions[key].queue[0].text = "Newer retained input";
  sessionStorage.setItem(target.key, JSON.stringify(stored));
  const before = sessionStorage.getItem(target.key);

  expect(
    updateStoredChatComposerQueueItems(
      host,
      outbox.sessionKey,
      [{ expected: invalid, next: null }],
      outbox.agentId,
      true,
    ),
  ).toBe("stale");
  expect(sessionStorage.getItem(target.key)).toBe(before);
});

it.each(["ok", "started"])(
  "stops after an unverified %s acknowledgment removal even when the row is gone",
  async (status) => {
    const host = makeChatHost({
      sessionKey: first,
      currentSessionId: "first-physical",
      chatQueue: [
        {
          ...queued("first-ack", "First input", 1, "waiting-idle", {
            sendRunId: "first-ack-run",
            sessionId: "first-physical",
          }),
          routingSessionKey: first,
        },
        { ...queued("peer-ack", "Peer input", 2, "waiting-idle"), routingSessionKey: second },
      ],
      requestHandlers: {
        "chat.history": (params: unknown) =>
          idleChatHistory(String(requireRecord(params, "history").sessionKey)),
        "chat.send": (params: unknown) => ({
          ...ack(status)(params),
          ...(status === "ok" ? { messageSeq: 1 } : {}),
        }),
      },
    });
    const owner = admitAndSubscribe(host);
    const key = storageTargetForComposer(host).key;
    const originalSet = sessionStorage.setItem.bind(sessionStorage);
    const originalGet = sessionStorage.getItem.bind(sessionStorage);
    let removalWritten = false;
    let failRead = false;
    let failed = false;
    const set = vi.spyOn(sessionStorage, "setItem").mockImplementation((target, value) => {
      originalSet(target, value);
      if (
        target === key &&
        !value.includes('"id":"first-ack"') &&
        value.includes('"id":"peer-ack"')
      ) {
        removalWritten = true;
      }
    });
    const stop = subscribeStoredChatOutboxChanges(() => {
      if (removalWritten && !failed) {
        failRead = true;
      }
    });
    const get = vi.spyOn(sessionStorage, "getItem").mockImplementation((target) => {
      if (target === key && failRead && !failed) {
        failed = true;
        failRead = false;
        throw new Error("Synthetic post-notification read failure");
      }
      return originalGet(target);
    });
    try {
      await scheduleStoredChatOutboxDrain(
        host,
        listStoredChatOutboxes(host)[0]!,
        chatOutboxDrainDependencies,
        "first-ack",
        {},
      );
      expect(failed).toBe(true);
      expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
      expect(owner.locate(host, "first-ack")).toBeUndefined();
      expect(owner.locate(host, "peer-ack")).toBeDefined();
      expect(host.chatError).toBe(chatQueueCleanupError());
    } finally {
      stop();
      set.mockRestore();
      get.mockRestore();
    }
  },
);

it("reports an unverified payload-failure update during retirement", async () => {
  const host = makeChatHost({
    sessionKey: "agent:main:main",
    currentSessionId: "payload-physical",
    chatQueue: [
      queued("missing-payload", "Accepted attachment", 1, "sending", {
        sendRunId: "missing-payload-run",
        sendAttempts: 1,
        attachments: [
          { id: "missing-file", mimeType: "text/plain", fileName: "missing.txt", sizeBytes: 1 },
        ],
        attachmentPayload: {
          key: "missing-payload-key",
          tabId: "source-tab",
          recoveryScope: "test-recovery-scope",
        },
      }),
    ],
    requestHandlers: {},
  });
  admitHostQueueItems(host);
  const outbox = listStoredChatOutboxes(host)[0]!;
  const key = storageTargetForComposer(host).key;
  const originalSet = sessionStorage.setItem.bind(sessionStorage);
  const originalGet = sessionStorage.getItem.bind(sessionStorage);
  let markWritten = false;
  let failRead = false;
  let failed = false;
  const set = vi.spyOn(sessionStorage, "setItem").mockImplementation((target, value) => {
    originalSet(target, value);
    if (target === key && value.includes('"attachmentStorageError":"missing"')) {
      markWritten = true;
    }
  });
  const stop = subscribeStoredChatOutboxChanges(() => {
    if (markWritten && !failed) {
      failRead = true;
    }
  });
  const get = vi.spyOn(sessionStorage, "getItem").mockImplementation((target) => {
    if (target === key && failRead && !failed) {
      failed = true;
      throw new Error("Synthetic failure-state verification error");
    }
    return originalGet(target);
  });
  try {
    expect(await retireDeliveredQueuedUserTurn(host, "missing-payload-run", outbox)).toBe(
      "storage-failed",
    );
    expect(failed).toBe(true);
    expect(listStoredChatOutboxes(host)[0]?.queue[0]?.attachmentStorageError).toBe("missing");
  } finally {
    stop();
    set.mockRestore();
    get.mockRestore();
  }
});

it.each(
  ["remove", "update"].flatMap((operation) =>
    [false, true].map((volatile) => ({ operation, volatile })),
  ),
)(
  "keeps custody correct during owner $operation with unreadable storage (volatile: $volatile)",
  ({ operation, volatile }) => {
    const host = makeChatHost({
      sessionKey: "agent:main:main",
      chatQueue: volatile ? [] : [queued("retained-input", "Keep this input", 1, "waiting-idle")],
      requestHandlers: {},
    });
    const owner = chatOutboxOwner(host);
    if (volatile) {
      keepVolatileQueuedMessage(
        host,
        host.sessionKey,
        queued("retained-input", "Keep this input", 1, "waiting-idle"),
        undefined,
        { retryable: true },
      );
    } else {
      admitHostQueueItems(host);
    }
    const stop = owner.subscribe(host);
    const key = storageTargetForComposer(host).key;
    const before = sessionStorage.getItem(key);
    const originalGet = sessionStorage.getItem.bind(sessionStorage);
    const get = vi.spyOn(sessionStorage, "getItem").mockImplementation((target) => {
      if (target === key) {
        throw new Error("Storage unavailable");
      }
      return originalGet(target);
    });
    const event = new StorageEvent("storage", { key });
    Object.defineProperty(event, "storageArea", { value: sessionStorage });
    window.dispatchEvent(event);
    const persisted = vi.fn();
    try {
      const result =
        operation === "remove"
          ? owner.remove(host, "retained-input", { onPersistence: persisted })
          : owner.update(
              host,
              [{ id: "retained-input", update: (item) => ({ ...item, text: "Changed input" }) }],
              persisted,
            );
      if (volatile) {
        expect(result).not.toBeNull();
        expect(owner.locate(host, "retained-input")?.item.text).toBe(
          operation === "remove" ? undefined : "Changed input",
        );
      } else {
        expect(result).toBeNull();
        expect(persisted).toHaveBeenCalledExactlyOnceWith("failed");
      }
      get.mockRestore();
      expect(sessionStorage.getItem(key)).toBe(before);
      if (!volatile) {
        expect(listStoredChatOutboxes(host)[0]?.queue[0]?.text).toBe("Keep this input");
      }
    } finally {
      get.mockRestore();
      stop();
    }
  },
);

it("settles a consumed memory-only retry while durable storage is unreadable", async () => {
  const host = makeChatHost({
    currentSessionId: "memory-physical",
    requestHandlers: {
      "chat.send": (params: unknown) => ({ ...ack("ok")(params), messageSeq: 1 }),
    },
  });
  const owner = chatOutboxOwner(host);
  keepVolatileQueuedMessage(
    host,
    host.sessionKey,
    queued("memory-consumed", "Memory input", 1, "waiting-reconnect", {
      sendRunId: "memory-consumed-run",
      sendAttempts: 1,
      sessionId: "memory-physical",
    }),
    undefined,
    { retryable: true },
  );
  onTestFinished(owner.subscribe(host));
  const key = storageTargetForComposer(host).key;
  const originalGet = sessionStorage.getItem.bind(sessionStorage);
  const get = vi.spyOn(sessionStorage, "getItem").mockImplementation((target) => {
    if (target === key) {
      throw new Error("Storage unavailable");
    }
    return originalGet(target);
  });
  const event = new StorageEvent("storage", { key });
  Object.defineProperty(event, "storageArea", { value: sessionStorage });
  window.dispatchEvent(event);
  try {
    expect(await sendQueuedChatMessage(host, "memory-consumed", { storageMode: "memory" })).toBe(
      "sent",
    );
    expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
    expect(owner.hasVolatile(host, "memory-consumed")).toBe(false);
    expect(owner.locate(host, "memory-consumed")).toBeUndefined();
    expect(host.chatError).toBeNull();
    expect(host.lastError).toBeNull();
  } finally {
    get.mockRestore();
  }
});

it.each(["unwritten", "unverified", "already-durable"] as const)(
  "allows staged rollback only before durable custody exists (%s)",
  (mode) => {
    const host = makeChatHost({ sessionKey: "agent:main:main", requestHandlers: {} });
    const owner = chatOutboxOwner(host);
    const admission = captureChatOutboxAdmission(host, host.sessionKey);
    const staged = keepVolatileQueuedMessage(host, host.sessionKey, {
      id: `stage-${mode}`,
      text: "Staged input",
      createdAt: 1,
      sendState: "held",
    });
    if (mode === "already-durable") {
      expect(admitStoredChatComposerQueueItemResult(host, admission, staged)).toBe("admitted");
    }
    const key = storageTargetForComposer(host).key;
    const originalGet = sessionStorage.getItem.bind(sessionStorage);
    const originalSet = sessionStorage.setItem.bind(sessionStorage);
    let readUnavailable = false;
    const reader = vi.spyOn(sessionStorage, "getItem").mockImplementation((target) => {
      if (target === key && readUnavailable) {
        throw new Error("Storage unavailable");
      }
      return originalGet(target);
    });
    const writer = vi.spyOn(sessionStorage, "setItem").mockImplementation((target, value) => {
      if (target === key && mode === "unwritten") {
        throw new Error("Storage unavailable");
      }
      originalSet(target, value);
      if (target === key && mode === "unverified") {
        readUnavailable = true;
      }
    });
    try {
      expect(owner.admit(host, admission, staged)).toBe(
        mode === "already-durable"
          ? "admitted"
          : mode === "unverified"
            ? "unverified"
            : "storage-failed",
      );
      readUnavailable = true;
      // Reusing the caller's older object cannot revive a revoked staging token.
      keepVolatileQueuedMessage(host, host.sessionKey, staged);
      if (mode === "unwritten") {
        expect(
          owner.update(host, [
            { id: staged.id, update: (item) => ({ ...item, text: "Updated staged input" }) },
          ]),
        ).not.toBeNull();
      }
      const persisted = vi.fn();
      const removed = owner.remove(host, staged.id, { onPersistence: persisted });
      if (mode === "unwritten") {
        expect(removed).toMatchObject({ id: staged.id, text: "Updated staged input" });
      } else {
        expect(removed).toBeNull();
        expect(persisted).toHaveBeenCalledExactlyOnceWith("failed");
      }
      readUnavailable = false;
      const durable = listStoredChatOutboxes(host).flatMap((outbox) => outbox.queue);
      expect(durable.some((item) => item.id === staged.id)).toBe(mode !== "unwritten");
    } finally {
      reader.mockRestore();
      writer.mockRestore();
    }
  },
);
