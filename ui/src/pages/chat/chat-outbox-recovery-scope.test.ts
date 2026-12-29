/* @vitest-environment jsdom */
import { GatewayProtocolRequestTimeoutError } from "@openclaw/gateway-client/browser";
import { expect, it, onTestFinished, vi } from "vitest";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import {
  captureChatOutboxRecoveryDestination,
  restoreChatOutboxRecovery,
} from "../../lib/chat/outbox-recovery-mutations.runtime.ts";
import { readChatOutboxRecovery } from "../../lib/chat/outbox-recovery.ts";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import { outboxStorageScope } from "../../lib/chat/outbox-store-scope.ts";
import {
  captureChatOutboxAdmission,
  readStoredOutboxStore,
  storageTargetForComposer,
  storageTargetForGateway,
} from "../../lib/chat/outbox-store.ts";
import { gatewayRequestError } from "../../test-helpers/gateway-errors.test-support.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { makeChatHost, requestCalls, requireRecord } from "./chat-host.test-support.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { markQueuedChatSendsWaitingForReconnect } from "./chat-queue-reconnect.ts";
import { resumeStoredChatOutboxes, retryQueuedChatMessage } from "./chat-send-actions.ts";
import { handleSendChat } from "./chat-send-submit.ts";
import { loadChatComposerState, persistChatComposerState } from "./composer-draft-storage.ts";
import { admitStoredChatComposerQueueItemResult } from "./composer-queue-persistence.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";

useChatSendBrowserFixture();

function reopen(host: ReturnType<typeof makeChatHost>, connectionEpoch = host.connectionEpoch) {
  const reopened = makeChatHost({
    client: host.client,
    connected: true,
    sessionKey: host.sessionKey,
    currentSessionId: host.currentSessionId,
    connectionEpoch,
  });
  onTestFinished(chatOutboxOwner(reopened).subscribe(reopened));
  return reopened;
}
function sendingHost(chatMessage: string, send: (params: unknown) => unknown) {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  vi.spyOn(sessionStorage, "setItem").mockImplementation(() => {
    throw new Error("quota");
  });
  const host = makeChatHost({
    sessionKey: "agent:main:retained",
    currentSessionId: "original-physical-session",
    chatMessage,
    requestHandlers: { "chat.send": send },
  });
  const unsubscribe = chatOutboxOwner(host).subscribe(host);
  onTestFinished(unsubscribe);
  return { host, unsubscribe };
}

async function retainMemoryOnlySend() {
  let attempts = 0;
  const { host, unsubscribe } = sendingHost("Synthetic retained input", (params) => {
    if (++attempts === 1) {
      host.connected = false;
      throw new GatewayProtocolRequestTimeoutError({
        method: "chat.send",
        timeoutMs: 30_000,
        requestSent: true,
      });
    }
    return { runId: requireRecord(params, "replayed send").idempotencyKey, status: "ok" };
  });
  await handleSendChat(host);
  markQueuedChatSendsWaitingForReconnect(host);
  const firstSend = requestCalls(host.request, "chat.send")[0]?.[1];
  expect(firstSend).toMatchObject({
    message: "Synthetic retained input",
    sessionId: "original-physical-session",
  });
  expect(listStoredChatOutboxes(host)).toEqual([]);
  expect(host.chatQueue[0]).toMatchObject({ sendState: "waiting-reconnect", sendAttempts: 1 });
  return { host, firstSend, unsubscribe };
}

it.each(["retained", "recreated"] as const)(
  "replays a memory-only send after recovery in a %s pane",
  async (pane) => {
    const { host, firstSend, unsubscribe } = await retainMemoryOnlySend();
    if (pane === "recreated") {
      unsubscribe();
    }
    const target = pane === "recreated" ? reopen(host) : host;
    const recoveryReady = vi.spyOn(host.client!, "recoveryScopeReady", "get");
    target.connectionEpoch += 1;
    target.connected = true;
    expect(target.chatQueue).toMatchObject([
      { text: "Synthetic retained input", sendState: "waiting-reconnect" },
    ]);
    recoveryReady.mockReturnValue(false);
    await resumeStoredChatOutboxes(target);
    expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
    recoveryReady.mockReturnValue(true);
    await resumeStoredChatOutboxes(target);

    const sends = requestCalls(host.request, "chat.send");
    expect(sends).toHaveLength(2);
    expect(sends[1]?.[1]).toEqual(firstSend);
    expect(target.chatQueue).toEqual([]);
  },
);

it.each(["acknowledged", "rejected"] as const)(
  "publishes a late %s memory-only send to its recreated pane",
  async (outcome) => {
    const response = Promise.withResolvers<unknown>();
    const started = Promise.withResolvers<string>();
    const { host, unsubscribe } = sendingHost("Synthetic in-flight input", (params) => {
      const runId = String(requireRecord(params, "original send").idempotencyKey);
      started.resolve(runId);
      return response.promise;
    });
    const sending = handleSendChat(host);
    const runId = await started.promise;
    chatOutboxOwner(host).admissions.cancelRequests(host);
    unsubscribe();
    const reopened = reopen(host);

    try {
      expect(reopened.chatQueue).toMatchObject([
        { text: "Synthetic in-flight input", sendState: "sending" },
      ]);
      if (outcome === "rejected") {
        response.reject(
          new GatewayRequestError({ code: "INVALID_REQUEST", message: "Rejected input" }),
        );
      } else {
        response.resolve({ runId, status: "ok", messageSeq: 1 });
      }
      await sending;

      expect(reopened.chatQueue).toMatchObject(
        outcome === "rejected"
          ? [
              {
                text: "Synthetic in-flight input",
                sendState: "failed",
                sendError: "Rejected input",
              },
            ]
          : [],
      );
    } finally {
      response.resolve({ runId, status: "ok", messageSeq: 1 });
      await sending;
    }
  },
);

it("replays a recorded Matrix destination after reopening its sibling", async () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const first = "agent:main:main:thread:$Ab";
  const second = "agent:main:main:thread:$ab";
  let attempts = 0;
  const host = makeChatHost({
    sessionKey: first,
    currentSessionId: "matrix-first",
    chatMessage: "Retain the original destination",
    requestHandlers: {
      "chat.send": (params: unknown) => {
        if (++attempts === 1) {
          host.connected = false;
          throw new GatewayProtocolRequestTimeoutError({
            method: "chat.send",
            timeoutMs: 30_000,
            requestSent: true,
          });
        }
        return {
          runId: requireRecord(params, "replay").idempotencyKey,
          status: "ok",
          messageSeq: 1,
        };
      },
    },
  });
  const unsubscribe = chatOutboxOwner(host).subscribe(host);
  onTestFinished(unsubscribe);
  await handleSendChat(host);
  markQueuedChatSendsWaitingForReconnect(host);
  const original = requestCalls(host.request, "chat.send")[0]?.[1];
  expect(original).toMatchObject({ sessionKey: first, sessionId: "matrix-first" });
  expect(listStoredChatOutboxes(host)[0]).toMatchObject({
    sessionKey: second,
    queue: [{ routingSessionKey: first }],
  });
  unsubscribe();
  const reloaded = createStorageMock();
  for (let index = 0; index < sessionStorage.length; index += 1) {
    const key = sessionStorage.key(index)!;
    reloaded.setItem(key, sessionStorage.getItem(key)!);
  }
  vi.stubGlobal("sessionStorage", reloaded);
  const sibling = makeChatHost({
    connected: true,
    sessionKey: second,
    currentSessionId: "matrix-second",
    requestHandlers: {
      "chat.send": (params: unknown) => ({
        runId: requireRecord(params, "reloaded replay").idempotencyKey,
        status: "ok",
        messageSeq: 1,
      }),
    },
  });
  expect(sibling.client).not.toBe(host.client);
  onTestFinished(chatOutboxOwner(sibling).subscribe(sibling));
  await resumeStoredChatOutboxes(sibling);
  const sends = requestCalls(sibling.request, "chat.send");
  expect(sends).toHaveLength(1);
  expect(sends[0]?.[1]).toEqual(original);
  expect(listStoredChatOutboxes(sibling)).toEqual([]);
  expect(sibling.chatRunId).toBeNull();
});

it("retries a volatile recorded target using its live owner hint", async () => {
  const first = "agent:main:main:thread:$Ab";
  let attempts = 0;
  vi.spyOn(sessionStorage, "setItem").mockImplementation(() => {
    throw new Error("quota");
  });
  const host = makeChatHost({
    sessionKey: first,
    currentSessionId: "first-physical",
    chatMessage: "Volatile first input",
    requestHandlers: {
      "chat.send": (params: unknown) => {
        if (++attempts === 1) {
          throw gatewayRequestError("INVALID_REQUEST", "First attempt rejected");
        }
        return {
          status: "ok",
          messageSeq: 1,
          runId: requireRecord(params, "volatile retry").idempotencyKey,
        };
      },
    },
  });
  onTestFinished(chatOutboxOwner(host).subscribe(host));
  await handleSendChat(host);
  const item = host.chatQueue[0]!;
  expect(item).toMatchObject({ routingSessionKey: first, sendState: "failed" });
  await retryQueuedChatMessage(host, item.id, { source: "user" });
  const calls = requestCalls(host.request, "chat.send");
  expect(calls).toHaveLength(2);
  expect(calls[1]?.[1]).toMatchObject({ sessionKey: first, sessionId: "first-physical" });
});

const recoveryFirst = "agent:main:main:thread:$Ab";
const recoverySecond = "agent:main:main:thread:$ab";

it.each([false, true])(
  "recovers a folded Matrix draft without moving its outbox (queued: %s)",
  (queued) => {
    const host = makeChatHost({
      requestHandlers: {},
      sessionKey: recoveryFirst,
      agentsList: { defaultId: "main", mainKey: "main", scope: "per-sender", agents: [] },
    });
    const target = storageTargetForComposer(host);
    const item = {
      id: "prior",
      text: "Submitted",
      createdAt: 1,
      storageScope: outboxStorageScope(host),
      sessionKey: recoverySecond,
      routingSessionKey: recoveryFirst,
      agentId: "main",
    };
    const session = { updatedAt: 1, draft: "Unassigned", queue: queued ? [item] : undefined };
    sessionStorage.setItem(
      target.key,
      JSON.stringify({
        version: 4,
        gatewayOwner: target.gatewayOwner,
        sessions: { [`${recoverySecond}\u0000agent:main`]: session },
        recovery: {},
      }),
    );
    const before = listStoredChatOutboxes(host);
    expect(before).toHaveLength(queued ? 1 : 0);
    const entry = readChatOutboxRecovery(host).entries[0];
    expect(entry?.session.draft).toBe("Unassigned");
    expect(entry?.session.queue).toBeUndefined();
    expect(loadChatComposerState(host, recoverySecond).snapshot?.draft).toBeFalsy();
    const scope = { sessionKey: recoveryFirst };
    if (queued) {
      expect(before[0]?.queue[0]?.routingSessionKey).toBe(recoveryFirst);
    }
    expect(persistChatComposerState(host, scope.sessionKey, { draft: "Occupied" })).toBe(true);
    const occupied = captureChatOutboxRecoveryDestination(host, scope)!;
    expect(restoreChatOutboxRecovery(host, entry!, occupied)).toBe("conflict");
    expect(persistChatComposerState(host, scope.sessionKey, { draft: "" })).toBe(true);
    const destination = captureChatOutboxRecoveryDestination(host, scope)!;
    vi.spyOn(sessionStorage, "setItem").mockImplementationOnce(() => {
      throw new Error("quota");
    });
    expect(restoreChatOutboxRecovery(host, entry!, destination)).toBe("storage-failed");
    expect(readChatOutboxRecovery(host).entries).toEqual([entry]);
    expect(restoreChatOutboxRecovery(host, entry!, destination)).toBe("restored");
    expect(loadChatComposerState(host, scope.sessionKey).snapshot?.draft).toBe("Unassigned");
    expect(loadChatComposerState(host, recoverySecond).snapshot?.draft).toBeFalsy();
    expect(readChatOutboxRecovery(host).entries).toEqual([]);
    expect(listStoredChatOutboxes(host)).toEqual(before);
  },
);

it("preserves an occupied shared outbox for draft recovery but refuses another queue", () => {
  const host = makeChatHost({
    requestHandlers: {},
    sessionKey: "agent:main:review",
    agentsList: { defaultId: "main", mainKey: "main", scope: "per-sender", agents: [] },
  });
  const scope = { sessionKey: host.sessionKey };
  const item = { id: "prior", text: "Submitted", createdAt: 1 };
  expect(
    admitStoredChatComposerQueueItemResult(
      host,
      captureChatOutboxAdmission(host, host.sessionKey),
      item,
    ),
  ).toBe("admitted");
  const before = listStoredChatOutboxes(host);
  const entry = seedRecordedRecovery(host, recoveryFirst, recoveryFirst);
  const destination = captureChatOutboxRecoveryDestination(host, scope)!;
  expect(restoreChatOutboxRecovery(host, entry, destination)).toBe("conflict");
  const target = storageTargetForComposer(host);
  const store = readStoredOutboxStore(sessionStorage, target);
  store.recovery.draft = {
    sourceVersion: 4,
    sourceScopeKey: "saved",
    session: { updatedAt: 2, draft: "Kept" },
  };
  sessionStorage.setItem(target.key, JSON.stringify(store));
  const draft = readChatOutboxRecovery(host).entries.find((row) => row.id === "draft")!;
  expect(restoreChatOutboxRecovery(host, draft, destination)).toBe("restored");
  expect(loadChatComposerState(host, host.sessionKey).snapshot?.draft).toBe("Kept");
  expect(listStoredChatOutboxes(host)).toEqual(before);
});

function seedRecordedRecovery(
  host: ReturnType<typeof makeChatHost>,
  source: string,
  routingSessionKey: string | undefined,
  extra: Partial<ChatQueueItem> = {},
  version: 3 | 4 = 4,
) {
  const target = storageTargetForGateway(host.settings.gatewayUrl);
  sessionStorage.setItem(
    version === 3 ? target.blobKey : target.key,
    JSON.stringify({
      version,
      gatewayOwner: target.gatewayOwner,
      sessions: {
        [`${source.toLowerCase()}\u0000agent:main`]: {
          updatedAt: 1,
          queue: [
            {
              id: "confirmed-recovery",
              text: "Recovered ordinary message",
              createdAt: 1,
              sessionKey: source.toLowerCase(),
              agentId: "main",
              routingSessionKey,
              sessionId: "source-physical",
              sendRunId: "source-run",
              sendAttempts: 1,
              sendState: "waiting-reconnect",
              ...extra,
            },
          ],
        },
      },
      recovery: {},
    }),
  );
  const entry = readChatOutboxRecovery(host).entries[0];
  expect(entry).toBeDefined();
  return entry!;
}

it.each([
  {
    label: "recorded different bucket",
    source: recoveryFirst,
    route: recoveryFirst,
    destination: "agent:main:review",
    fresh: true,
    pendingDefaults: false,
    sourceVersion: 4 as const,
  },
  {
    label: "recorded case-distinct sibling",
    source: recoveryFirst,
    route: recoveryFirst,
    destination: recoverySecond,
    fresh: true,
    pendingDefaults: false,
    sourceVersion: 4 as const,
  },
  {
    label: "recorded same conversation",
    source: recoverySecond,
    route: recoverySecond,
    destination: recoverySecond,
    fresh: false,
    pendingDefaults: false,
    sourceVersion: 4 as const,
  },
  {
    label: "legacy same conversation",
    source: recoverySecond,
    route: undefined,
    destination: recoverySecond,
    fresh: false,
    pendingDefaults: false,
    sourceVersion: 4 as const,
  },
  {
    label: "legacy different bucket",
    source: recoverySecond,
    route: undefined,
    destination: "agent:main:review",
    fresh: true,
    pendingDefaults: false,
    sourceVersion: 4 as const,
  },
  {
    label: "recorded relocated bucket",
    source: "global",
    route: "agent:main:main",
    destination: "agent:main:main",
    fresh: true,
    pendingDefaults: false,
    sourceVersion: 3 as const,
  },
  {
    label: "recorded pending-defaults conflict",
    source: "main",
    route: "main",
    destination: "agent:main:review",
    fresh: true,
    pendingDefaults: true,
    sourceVersion: 4 as const,
  },
])(
  "retries a confirmed $label recovery only in its chosen destination",
  async ({ source, route, destination, fresh, pendingDefaults, sourceVersion }) => {
    const physical = fresh ? "destination-physical" : "source-physical";
    const makeTarget = () =>
      makeChatHost({
        settings: { gatewayUrl: "ws://confirmed-recovery.test" },
        sessionKey: destination,
        currentSessionId: physical,
        agentsList: { defaultId: "main", mainKey: "main", scope: "per-sender", agents: [] },
        requestHandlers: {
          "chat.history": () => ({
            sessionKey: destination,
            sessionId: physical,
            messages: [],
            hasMore: false,
          }),
          "chat.send": (params: unknown) => ({
            status: "ok",
            runId: requireRecord(params, "confirmed recovery send").idempotencyKey,
            messageSeq: 1,
          }),
        },
      });
    const host = makeTarget();
    let entry: ReturnType<typeof readChatOutboxRecovery>["entries"][number] | undefined;
    if (pendingDefaults) {
      const pending = {
        ...host,
        sessionKey: "main",
        chatMessage: "Recovered ordinary message",
        agentsList: null,
        hello: null,
      };
      expect(persistChatComposerState(pending)).toBe(true);
      expect(
        admitStoredChatComposerQueueItemResult(
          pending,
          captureChatOutboxAdmission(pending, "main"),
          {
            id: "confirmed-recovery",
            text: "Recovered ordinary message",
            createdAt: 1,
            routingSessionKey: "main",
            sessionId: "source-physical",
            sendRunId: "source-run",
            sendAttempts: 1,
            sendState: "waiting-reconnect",
          },
        ),
      ).toBe("admitted");
      expect(
        persistChatComposerState({
          ...host,
          sessionKey: "agent:main:main",
          chatMessage: "Existing destination draft",
        }),
      ).toBe(true);
      listStoredChatOutboxes(host);
      entry = readChatOutboxRecovery(host).entries.find((candidate) =>
        candidate.session.queue?.some((item) => item.id === "confirmed-recovery"),
      );
      expect(entry).toBeDefined();
    } else {
      entry = seedRecordedRecovery(host, source, route, {}, sourceVersion);
    }
    const captured = captureChatOutboxRecoveryDestination(host, {
      sessionKey: destination,
      agentId: "main",
    });
    expect(captured).not.toBeNull();
    expect(restoreChatOutboxRecovery(host, entry!, captured!)).toBe("restored");
    const saved = structuredClone(listStoredChatOutboxes(host)[0]?.queue[0]);
    expect(saved).toBeDefined();
    await resumeStoredChatOutboxes(host);
    expect(requestCalls(host.request, "chat.send")).toHaveLength(0);

    const persisted = createStorageMock();
    for (let index = 0; index < sessionStorage.length; index += 1) {
      const key = sessionStorage.key(index)!;
      persisted.setItem(key, sessionStorage.getItem(key)!);
    }
    vi.stubGlobal("sessionStorage", persisted);
    const reopened = makeTarget();
    onTestFinished(chatOutboxOwner(reopened).subscribe(reopened));
    await resumeStoredChatOutboxes(reopened);
    expect(requestCalls(reopened.request, "chat.send")).toHaveLength(0);
    await retryQueuedChatMessage(reopened, saved!.id, { source: "user" });
    const sends = requestCalls(reopened.request, "chat.send");
    expect(sends).toHaveLength(1);
    expect(sends[0]?.[1]).toMatchObject({
      sessionKey: destination,
      sessionId: physical,
      message: "Recovered ordinary message",
    });
    expect(listStoredChatOutboxes(reopened)).toEqual([]);
    if (pendingDefaults) {
      expect(
        readStoredOutboxStore(sessionStorage, storageTargetForComposer(reopened)).sessions[
          "agent:main:main\u0000agent:main"
        ]?.draft,
      ).toBe("Existing destination draft");
    }
    if (fresh) {
      expect(saved).toMatchObject({ sendState: "failed", sendAttempts: 0 });
      expect(saved?.sessionId).toBeUndefined();
      expect(saved?.sendRunId).toBeUndefined();
      expect(requireRecord(sends[0]?.[1], "fresh recovery send").idempotencyKey).not.toBe(
        "source-run",
      );
      if (route !== undefined) {
        expect(saved?.routingSessionKey).toBe(destination);
      }
    } else {
      expect(saved).toMatchObject({
        sendState: "held",
        sendAttempts: 1,
        sessionId: "source-physical",
        sendRunId: "source-run",
      });
      expect(saved?.routingSessionKey).toBe(route ?? destination);
      expect(requireRecord(sends[0]?.[1], "same recovery send").idempotencyKey).toBe("source-run");
    }
  },
);

it.each([
  { label: "intent", extra: { intent: { kind: "session-goal-start", version: 1, issuedAtMs: 1 } } },
  { label: "command", extra: { localCommandName: "compact", localCommandArgs: "" } },
  { label: "steer", extra: { queueMode: "steer" } },
] satisfies Array<{ label: string; extra: Partial<ChatQueueItem> }>)(
  "does not readdress a confirmed recovery $label",
  async ({ extra }) => {
    const host = makeChatHost({
      settings: { gatewayUrl: "ws://confirmed-recovery.test" },
      sessionKey: "agent:main:review",
      currentSessionId: "destination-physical",
      agentsList: { defaultId: "main", mainKey: "main", scope: "per-sender", agents: [] },
      requestHandlers: {},
    });
    const entry = seedRecordedRecovery(host, recoveryFirst, recoveryFirst, extra);
    const destination = captureChatOutboxRecoveryDestination(host, {
      sessionKey: host.sessionKey,
      agentId: "main",
    });
    expect(destination).not.toBeNull();
    expect(restoreChatOutboxRecovery(host, entry, destination!)).toBe("restored");
    onTestFinished(chatOutboxOwner(host).subscribe(host));
    const saved = listStoredChatOutboxes(host)[0]?.queue[0];
    expect(saved).toMatchObject({
      routingSessionKey: recoveryFirst,
      sendState: "held",
      sessionId: "source-physical",
      sendRunId: "source-run",
      sendAttempts: 1,
    });
    await resumeStoredChatOutboxes(host);
    await retryQueuedChatMessage(host, "confirmed-recovery", { source: "user" });
    expect(requestCalls(host.request, "chat.send")).toHaveLength(0);
    expect(requestCalls(host.request, "sessions.compact")).toHaveLength(0);
  },
);

it("keeps a confirmed bare opaque recovery in its original stored address through Retry", async () => {
  const destination = "MAIN:THREAD:$Ab";
  const liveDestination = "main:thread:$Ab";
  const makeTarget = () =>
    makeChatHost({
      settings: { gatewayUrl: "ws://bare-recovery.test" },
      sessionKey: destination,
      currentSessionId: "destination-physical",
      agentsList: { defaultId: "main", mainKey: "main", scope: "per-sender", agents: [] },
      requestHandlers: {
        "chat.history": () => ({
          sessionKey: liveDestination,
          sessionId: "destination-physical",
          messages: [],
          hasMore: false,
        }),
        "chat.send": (params: unknown) => ({
          status: "ok",
          runId: requireRecord(params, "bare recovery send").idempotencyKey,
          messageSeq: 1,
        }),
      },
    });
  const host = makeTarget();
  const entry = seedRecordedRecovery(host, recoveryFirst, recoveryFirst);
  const destinationOwner = captureChatOutboxRecoveryDestination(host, { sessionKey: destination });
  expect(destinationOwner).not.toBeNull();
  expect(restoreChatOutboxRecovery(host, entry, destinationOwner!)).toBe("restored");
  const persistedBeforeRetry = structuredClone(
    readStoredOutboxStore(sessionStorage, storageTargetForComposer(host)),
  );
  const saved = Object.values(persistedBeforeRetry.sessions)
    .flatMap((session) => session.queue ?? [])
    .find((item) => item.id === "confirmed-recovery");
  expect(saved).toBeDefined();
  const storage = createStorageMock();
  for (let index = 0; index < sessionStorage.length; index += 1) {
    const key = sessionStorage.key(index)!;
    storage.setItem(key, sessionStorage.getItem(key)!);
  }
  vi.stubGlobal("sessionStorage", storage);
  const reopened = makeTarget();
  onTestFinished(chatOutboxOwner(reopened).subscribe(reopened));
  const projectedIds = reopened.chatQueue.map((item) => item.id);
  await resumeStoredChatOutboxes(reopened);
  expect(requestCalls(reopened.request, "chat.send")).toHaveLength(0);
  await retryQueuedChatMessage(reopened, saved!.id, { source: "user" });
  expect(requestCalls(reopened.request, "chat.send").map(([, params]) => params)).toMatchObject([
    {
      sessionKey: liveDestination,
      sessionId: "destination-physical",
      message: "Recovered ordinary message",
    },
  ]);
  expect(projectedIds).toContain(saved!.id);
  expect(persistedBeforeRetry.sessions[`${destination}\u0000agent:main`]?.queue?.[0]?.id).toBe(
    saved!.id,
  );
  expect(persistedBeforeRetry.sessions[`${liveDestination}\u0000agent:main`]).toBeUndefined();
  expect(listStoredChatOutboxes(reopened)).toEqual([]);
});

it("checks the original bare opaque draft before consuming confirmed recovery", () => {
  const destination = "MAIN:THREAD:$Ab";
  const host = makeChatHost({
    requestHandlers: {},
    settings: { gatewayUrl: "ws://bare-recovery.test" },
    sessionKey: destination,
    chatMessage: "Existing original-address draft",
    agentsList: { defaultId: "main", mainKey: "main", scope: "per-sender", agents: [] },
  });
  expect(persistChatComposerState(host)).toBe(true);
  const entry = seedRecordedRecovery(host, recoveryFirst, recoveryFirst);
  const destinationOwner = captureChatOutboxRecoveryDestination(host, { sessionKey: destination });
  expect(destinationOwner).not.toBeNull();
  expect(restoreChatOutboxRecovery(host, entry, destinationOwner!)).toBe("conflict");
  const stored = readStoredOutboxStore(sessionStorage, storageTargetForComposer(host));
  expect(stored.sessions[`${destination}\u0000agent:main`]?.draft).toBe(
    "Existing original-address draft",
  );
  expect(stored.sessions["main:thread:$Ab\u0000agent:main"]).toBeUndefined();
  expect(readChatOutboxRecovery(host).entries.some((item) => item.id === entry.id)).toBe(true);
});

it("rejects an alias recovery capture after its configured destination changes", () => {
  const host = makeChatHost({
    requestHandlers: {},
    settings: { gatewayUrl: "ws://bare-recovery.test" },
    sessionKey: "main",
    agentsList: { defaultId: "main", mainKey: "main", scope: "per-sender", agents: [] },
  });
  const entry = seedRecordedRecovery(host, recoveryFirst, recoveryFirst);
  const destination = captureChatOutboxRecoveryDestination(host, { sessionKey: "main" });
  expect(destination).not.toBeNull();
  host.agentsList = { ...host.agentsList!, mainKey: "workspace" };
  expect(restoreChatOutboxRecovery(host, entry, destination!)).toBe("conflict");
  expect(readChatOutboxRecovery(host).entries.some((item) => item.id === entry.id)).toBe(true);
});
