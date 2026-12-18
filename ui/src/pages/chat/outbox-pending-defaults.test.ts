/* @vitest-environment jsdom */
import { expect, it, onTestFinished, vi } from "vitest";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import {
  captureChatOutboxRecoveryDestination,
  discardChatOutboxRecovery,
  readChatOutboxRecovery,
  restoreChatOutboxRecovery,
} from "../../lib/chat/outbox-recovery.ts";
import type { StoredComposerSession } from "../../lib/chat/outbox-store-codec.ts";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import { outboxStorageScope } from "../../lib/chat/outbox-store-scope.ts";
import {
  readProjectedOutboxStore,
  readStoredOutboxStore,
  resolvePendingComposerSessions,
  storageTargetForComposer,
  storedChatOutboxScopeKey,
  writeStoredOutboxStore,
} from "../../lib/chat/outbox-store.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { makeChatHost, requestCalls, requireRecord } from "./chat-host.test-support.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { idleChatHistory } from "./chat-outbox-recovery.test-support.ts";
import { resumeStoredChatOutboxes, retryQueuedChatMessage } from "./chat-send-actions.ts";
import { loadCapturedChatComposerState } from "./composer-draft-storage.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";

useChatSendBrowserFixture();

function moveHost() {
  const history = idleChatHistory("global");
  return makeChatHost({
    settings: { gatewayUrl: "ws://pending-defaults.test" },
    sessionKey: "global",
    currentSessionId: "current-physical",
    assistantAgentId: "main",
    agentsList: { defaultId: "main", mainKey: "main", scope: "global", agents: [] },
    requestHandlers: {
      "chat.history": {
        ...history,
        sessionInfo: { ...history.sessionInfo, sessionId: "current-physical" },
      },
      "chat.send": (params: unknown) => ({
        status: "ok",
        runId: requireRecord(params, "pending default send").idempotencyKey,
        messageSeq: 1,
      }),
    },
  });
}

function pendingMove(source: "global" | "main", existingDestination = false) {
  const host = moveHost();
  const target = storageTargetForComposer(host);
  const sourceKey = storedChatOutboxScopeKey({ sessionKey: source });
  const destinationKey = storedChatOutboxScopeKey({ sessionKey: "global", agentId: "main" });
  const invalid: ChatQueueItem = {
    id: "rejected",
    text: "Keep the original destination",
    createdAt: 1,
    sessionKey: source,
    agentId: source === "global" ? "other" : "main",
    routingSessionKey: "global",
    storageScope: outboxStorageScope(host),
    sendState: "waiting-idle",
    sessionId: "original-physical",
    sendRunId: "original-run",
    sendAttempts: 1,
  };
  const valid: ChatQueueItem = {
    id: "valid",
    text: "Valid default destination",
    createdAt: 2,
    sessionKey: source,
    agentId: "main",
    routingSessionKey: source,
    storageScope: outboxStorageScope(host),
    sendState: "waiting-idle",
    sessionId: "current-physical",
    sendRunId: "valid-run",
  };
  sessionStorage.setItem(
    target.key,
    JSON.stringify({
      version: 4,
      gatewayOwner: target.gatewayOwner,
      sessions: {
        [sourceKey]: { awaitingDefaults: true, updatedAt: 2, queue: [invalid, valid] },
        ...(existingDestination ? { [destinationKey]: { updatedAt: 0, draftRevision: 0 } } : {}),
      },
      recovery: {},
    }),
  );
  const original = readStoredOutboxStore(sessionStorage, target).sessions[sourceKey]!;
  return { host, target, sourceKey, destinationKey, invalid: original.queue![0]! };
}

function reloadStorage() {
  const storage = createStorageMock();
  for (let index = 0; index < sessionStorage.length; index += 1) {
    const key = sessionStorage.key(index)!;
    storage.setItem(key, sessionStorage.getItem(key)!);
  }
  vi.stubGlobal("sessionStorage", storage);
}

it.each([
  ["global", false],
  ["global", true],
  ["main", false],
  ["main", true],
] as const)(
  "retains rejected %s ownership while resolving defaults (existing destination: %s)",
  async (source, existingDestination) => {
    const { host, sourceKey, invalid } = pendingMove(source, existingDestination);
    listStoredChatOutboxes(host);
    const entry = readChatOutboxRecovery(host).entries[0];
    expect(entry).toMatchObject({ sourceScopeKey: sourceKey, session: { queue: [invalid] } });
    expect(entry!.session.draft).toBeUndefined();
    const stop = chatOutboxOwner(host).subscribe(host);
    onTestFinished(stop);
    await resumeStoredChatOutboxes(host);
    expect(requestCalls(host.request, "chat.send").map(([, params]) => params)).toMatchObject([
      { sessionKey: "global", message: "Valid default destination", idempotencyKey: "valid-run" },
    ]);
    expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
    stop();
    reloadStorage();
    const reopened = moveHost();
    const retained = readChatOutboxRecovery(reopened).entries[0]!;
    expect(retained).toEqual(entry);
    expect(discardChatOutboxRecovery(reopened, retained)).toBe("discarded");
    expect(readChatOutboxRecovery(reopened).entries).toEqual([]);
    expect(listStoredChatOutboxes(reopened)).toEqual([]);
  },
);

it("renews delivery identity when confirming a different recovered global agent", async () => {
  const { host } = pendingMove("global");
  listStoredChatOutboxes(host);
  onTestFinished(chatOutboxOwner(host).subscribe(host));
  await resumeStoredChatOutboxes(host);
  const entry = readChatOutboxRecovery(host).entries[0]!;
  expect(entry).toBeDefined();
  const destination = captureChatOutboxRecoveryDestination(host, {
    sessionKey: "global",
    agentId: "main",
  });
  expect(destination).not.toBeNull();
  expect(restoreChatOutboxRecovery(host, entry, destination!)).toBe("restored");
  const restored = listStoredChatOutboxes(host)[0]?.queue[0];
  expect(restored).toMatchObject({ id: "rejected", agentId: "main", sendAttempts: 0 });
  expect(restored?.sessionId).toBeUndefined();
  expect(restored?.sendRunId).toBeUndefined();
  await retryQueuedChatMessage(host, "rejected", { source: "user" });
  const sends = requestCalls(host.request, "chat.send");
  expect(sends).toHaveLength(2);
  expect(sends[1]?.[1]).toMatchObject({ sessionKey: "global", sessionId: "current-physical" });
  expect(requireRecord(sends[1]?.[1], "confirmed global recovery").idempotencyKey).not.toBe(
    "original-run",
  );
});

it("does not overwrite a previous rejected recovery from the same pending source", () => {
  const { host, target, sourceKey } = pendingMove("global");
  listStoredChatOutboxes(host);
  const first = readChatOutboxRecovery(host).entries[0]!;
  expect(first).toBeDefined();
  const store = readStoredOutboxStore(sessionStorage, target);
  const pending = {
    awaitingDefaults: true,
    updatedAt: 3,
    queue: [{ ...first.session.queue![0]!, text: "A different saved input" }],
  } as const;
  store.sessions[sourceKey] = { ...pending, queue: [...pending.queue] };
  writeStoredOutboxStore(sessionStorage, target, store);
  listStoredChatOutboxes(host);
  const entries = readChatOutboxRecovery(host).entries;
  expect(entries).toHaveLength(2);
  expect(entries).toContainEqual(first);
  const repeated = readStoredOutboxStore(sessionStorage, target);
  repeated.sessions[sourceKey] = { ...pending, queue: [...pending.queue] };
  writeStoredOutboxStore(sessionStorage, target, repeated);
  listStoredChatOutboxes(host);
  expect(readChatOutboxRecovery(host).entries).toEqual(entries);
  expect(listStoredChatOutboxes(host)[0]?.queue).toMatchObject([
    { id: "valid", text: "Valid default destination" },
  ]);
});

it("continues resolving fieldless legacy rows to the new default scope", async () => {
  const { host, target, sourceKey } = pendingMove("main");
  const store = readStoredOutboxStore(sessionStorage, target);
  const legacy = { ...store.sessions[sourceKey]!.queue![1]! };
  delete legacy.routingSessionKey;
  store.sessions[sourceKey]!.queue = [legacy];
  writeStoredOutboxStore(sessionStorage, target, store);
  expect(readChatOutboxRecovery(host).entries).toEqual([]);
  onTestFinished(chatOutboxOwner(host).subscribe(host));
  await resumeStoredChatOutboxes(host);
  expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
  expect(requestCalls(host.request, "chat.send")[0]?.[1]).toMatchObject({
    sessionKey: "global",
    idempotencyKey: "valid-run",
  });
});

it.each([
  { label: "command", extra: { localCommandName: "compact", localCommandArgs: "" } },
  { label: "intent", extra: { intent: { kind: "session-goal-start", version: 1, issuedAtMs: 1 } } },
  { label: "steer", extra: { queueMode: "steer" } },
] satisfies Array<{ label: string; extra: Partial<ChatQueueItem> }>)(
  "does not authorize a source-invalid $label by restoring it into a matching bucket",
  async ({ extra }) => {
    const { host, target, sourceKey } = pendingMove("main");
    const store = readStoredOutboxStore(sessionStorage, target);
    Object.assign(store.sessions[sourceKey]!.queue![0]!, extra);
    writeStoredOutboxStore(sessionStorage, target, store);
    listStoredChatOutboxes(host);
    onTestFinished(chatOutboxOwner(host).subscribe(host));
    await resumeStoredChatOutboxes(host);
    const entry = readChatOutboxRecovery(host).entries[0]!;
    expect(entry).toBeDefined();
    const destination = captureChatOutboxRecoveryDestination(host, {
      sessionKey: "global",
      agentId: "main",
    });
    expect(destination).not.toBeNull();
    expect(restoreChatOutboxRecovery(host, entry, destination!)).toBe("conflict");
    expect(readChatOutboxRecovery(host).entries).toEqual([entry]);
    await retryQueuedChatMessage(host, "rejected", { source: "user" });
    expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
    expect(requestCalls(host.request, "sessions.compact")).toEqual([]);
  },
);

it("retains earlier destination-conflict recovery when the source receives another input", () => {
  const { host, target, sourceKey, destinationKey } = pendingMove("main", true);
  const store = readStoredOutboxStore(sessionStorage, target);
  const valid = store.sessions[sourceKey]!.queue![1]!;
  store.sessions[sourceKey]!.queue = [valid];
  store.sessions[destinationKey] = {
    updatedAt: 1,
    queue: [
      { ...valid, sessionKey: "global", routingSessionKey: "global", text: "Existing input" },
    ],
  };
  writeStoredOutboxStore(sessionStorage, target, store);
  listStoredChatOutboxes(host);
  const first = readChatOutboxRecovery(host).entries[0]!;
  expect(first).toBeDefined();
  expect(first.session.queue).toMatchObject([{ sessionKey: "main", routingSessionKey: "main" }]);
  const next = readStoredOutboxStore(sessionStorage, target);
  next.sessions[sourceKey] = {
    awaitingDefaults: true,
    updatedAt: 3,
    queue: [{ ...valid, text: "Another pending input" }],
  };
  writeStoredOutboxStore(sessionStorage, target, next);
  listStoredChatOutboxes(host);
  expect(readChatOutboxRecovery(host).entries).toHaveLength(2);
  expect(readChatOutboxRecovery(host).entries).toContainEqual(first);
  expect(listStoredChatOutboxes(host)[0]?.queue).toMatchObject([
    { id: "valid", text: "Existing input" },
  ]);
});

it.each([false, true])(
  "keeps every pending source row when destination order is reversed: %s",
  (reverse) => {
    const { host, target, sourceKey, destinationKey } = pendingMove("main");
    const store = readStoredOutboxStore(sessionStorage, target);
    const valid = store.sessions[sourceKey]!.queue![1]!;
    const entries: Array<[string, StoredComposerSession]> = [
      [
        sourceKey,
        { awaitingDefaults: true as const, updatedAt: 1, queue: [{ ...valid, id: "from-main" }] },
      ],
      [
        destinationKey,
        {
          awaitingDefaults: true as const,
          updatedAt: 2,
          queue: [
            { ...valid, id: "from-global", sessionKey: "global", routingSessionKey: "global" },
          ],
        },
      ],
    ];
    store.sessions = Object.fromEntries(reverse ? [...entries].reverse() : entries);
    expect(resolvePendingComposerSessions(store, host)).toBe(true);
    expect(store.sessions[destinationKey]!.queue!.map((item) => item.id).sort()).toEqual([
      "from-global",
      "from-main",
    ]);
    expect(store.sessions[sourceKey]).toBeUndefined();
  },
);

it("does not return an uncommitted moved composer snapshot after a failed write", () => {
  const { host, target } = pendingMove("main");
  const raw = sessionStorage.getItem(target.key);
  vi.spyOn(sessionStorage, "setItem").mockImplementationOnce(() => {
    throw new Error("Storage unavailable");
  });
  expect(
    loadCapturedChatComposerState(host, { sessionKey: "global", agentId: "main" }).snapshot,
  ).toBeNull();
  expect(sessionStorage.getItem(target.key)).toBe(raw);
});

it.each([
  { retained: 80, splitOwners: false },
  { retained: 79, splitOwners: true },
])(
  "leaves the entire pending pass unchanged at recovery capacity ($retained, split: $splitOwners)",
  ({ retained, splitOwners }) => {
    const { host, target, sourceKey } = pendingMove("global");
    const store = readStoredOutboxStore(sessionStorage, target);
    store.sessions = {
      [storedChatOutboxScopeKey({ sessionKey: "main" })]: {
        awaitingDefaults: true,
        updatedAt: 1,
        queue: [
          {
            ...store.sessions[sourceKey]!.queue![1]!,
            id: "earlier-valid",
            sessionKey: "main",
            routingSessionKey: "main",
          },
        ],
      },
      ...store.sessions,
    };
    if (splitOwners) {
      const invalid = store.sessions[sourceKey]!.queue![0]!;
      invalid.attachmentPayload = { key: "first", tabId: "tab", recoveryScope: "first-owner" };
      store.sessions[sourceKey]!.queue!.push({
        ...invalid,
        id: "second-rejected",
        attachmentPayload: { key: "second", tabId: "tab", recoveryScope: "second-owner" },
      });
    }
    store.recovery = Object.fromEntries(
      Array.from({ length: retained }, (_, i) => [
        String(i),
        {
          sourceVersion: 4 as const,
          sourceScopeKey: sourceKey,
          session: { updatedAt: i, draft: `Retained recovery ${i}` },
        },
      ]),
    );
    const before = JSON.stringify(store);
    expect(() => resolvePendingComposerSessions(store, host)).toThrow(/recovery limit/i);
    expect(JSON.stringify(store)).toBe(before);
  },
);

it.each(["getItem", "setItem"] as const)(
  "does not expose an uncommitted default move after a storage %s failure",
  (method) => {
    const { host, target } = pendingMove("global");
    const before = readProjectedOutboxStore(sessionStorage, target);
    const snapshot = JSON.stringify(before);
    const raw = sessionStorage.getItem(target.key);
    const failure = vi.spyOn(sessionStorage, method).mockImplementationOnce(() => {
      throw new Error("Storage unavailable");
    });
    expect(listStoredChatOutboxes(host)).toEqual([]);
    failure.mockRestore();
    expect(sessionStorage.getItem(target.key)).toBe(raw);
    expect(JSON.stringify(readProjectedOutboxStore(sessionStorage, target))).toBe(snapshot);
  },
);
