/* @vitest-environment jsdom */
import { expect, it, onTestFinished, vi } from "vitest";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import {
  captureChatOutboxRecoveryDestination,
  discardChatOutboxRecovery,
  restoreChatOutboxRecovery,
} from "../../lib/chat/outbox-recovery-mutations.runtime.ts";
import { readChatOutboxRecovery } from "../../lib/chat/outbox-recovery.ts";
import type { StoredComposerSession } from "../../lib/chat/outbox-store-codec.ts";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import { outboxStorageScope } from "../../lib/chat/outbox-store-scope.ts";
import {
  readProjectedOutboxStore,
  readStoredOutboxStore,
  resolvePendingComposerSessions,
  storageTargetForComposer,
  storageTargetForGateway,
  storedChatOutboxScopeKey,
  writeStoredOutboxStore,
} from "../../lib/chat/outbox-store.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import { getChatAttachmentDataUrl } from "./attachment-payload-store.ts";
import { makeChatHost, requestCalls, requireRecord } from "./chat-host.test-support.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { idleChatHistory } from "./chat-outbox-recovery.test-support.ts";
import { resumeStoredChatOutboxes, retryQueuedChatMessage } from "./chat-send-actions.ts";
import { loadCapturedChatComposerState } from "./composer-draft-storage.ts";
import { useChatSendBrowserFixture } from "./outbox-browser.test-support.ts";
import { prepareOutboxPayload } from "./outbox-payloads.ts";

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
    expect(restoreChatOutboxRecovery(host, entry, destination!)).toBe("destination-unavailable");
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
    store.sessions = Object.fromEntries(reverse ? entries.toReversed() : entries);
    expect(resolvePendingComposerSessions(store, host)).toBe(true);
    expect(store.sessions[destinationKey]!.queue!.map((item) => item.id).toSorted()).toEqual([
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

function seedFieldlessRecovery(extra: Partial<ChatQueueItem> = {}) {
  const host = moveHost();
  const target = storageTargetForComposer(host);
  const source = "agent:main:saved-command";
  const item: ChatQueueItem = {
    id: "fieldless",
    text: "Saved input",
    createdAt: 1,
    sessionKey: source,
    agentId: "main",
    sendState: "failed",
    sendAttempts: 0,
    ...extra,
  };
  const store = readStoredOutboxStore(sessionStorage, target);
  store.recovery.fieldless = {
    sourceVersion: 4,
    sourceScopeKey: storedChatOutboxScopeKey({ sessionKey: source, agentId: "main" }),
    session: { updatedAt: 1, queue: [item] },
  };
  writeStoredOutboxStore(sessionStorage, target, store);
  return { host, target, source, entry: readChatOutboxRecovery(host).entries[0]! };
}

it.each([
  { label: "command", extra: { localCommandName: "compact", localCommandArgs: "" } },
  { label: "intent", extra: { intent: { kind: "session-goal-start", version: 1, issuedAtMs: 1 } } },
  { label: "steer", extra: { queueMode: "steer" } },
] satisfies Array<{ label: string; extra: Partial<ChatQueueItem> }>)(
  "keeps a fieldless unbound $label in its original conversation",
  async ({ extra }) => {
    const { host, target, entry } = seedFieldlessRecovery(extra);
    const before = sessionStorage.getItem(target.key);
    const destination = captureChatOutboxRecoveryDestination(host, {
      sessionKey: "global",
      agentId: "main",
    });
    expect(destination).not.toBeNull();
    expect(restoreChatOutboxRecovery(host, entry, destination!)).toBe("destination-mismatch");
    expect(sessionStorage.getItem(target.key)).toBe(before);
    expect(readChatOutboxRecovery(host).entries).toEqual([entry]);
    expect(listStoredChatOutboxes(host)).toEqual([]);
    onTestFinished(chatOutboxOwner(host).subscribe(host));
    await retryQueuedChatMessage(host, "fieldless", { source: "user" });
    expect(requestCalls(host.request, "chat.send")).toEqual([]);
    expect(requestCalls(host.request, "sessions.compact")).toEqual([]);
  },
);

it.each([
  { localCommandName: "compact", localCommandArgs: "Preserve this focus" },
  { intent: { kind: "session-goal-start", version: 1, issuedAtMs: 1 } },
  { queueMode: "steer" },
] satisfies Partial<ChatQueueItem>[])(
  "preserves a fieldless restricted input in the same conversation (%j)",
  (extra) => {
    const { host, source, entry } = seedFieldlessRecovery(extra);
    const destination = captureChatOutboxRecoveryDestination(host, {
      sessionKey: source,
      agentId: "main",
    });
    expect(destination).not.toBeNull();
    expect(restoreChatOutboxRecovery(host, entry, destination!)).toBe("restored");
    const saved = listStoredChatOutboxes(host)[0]!.queue[0]!;
    expect(saved).toMatchObject({ ...entry.session.queue![0]!, sessionKey: source });
    expect(saved.routingSessionKey).toBe(source);
    expect(saved.sessionId).toBeUndefined();
    expect(saved.sendRunId).toBeUndefined();
  },
);

it("still admits an ordinary fieldless input to its confirmed new conversation", async () => {
  const { host, entry } = seedFieldlessRecovery();
  const destination = captureChatOutboxRecoveryDestination(host, {
    sessionKey: "global",
    agentId: "main",
  });
  expect(destination).not.toBeNull();
  expect(restoreChatOutboxRecovery(host, entry, destination!)).toBe("restored");
  onTestFinished(chatOutboxOwner(host).subscribe(host));
  await retryQueuedChatMessage(host, "fieldless", { source: "user" });
  expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
  expect(requestCalls(host.request, "chat.send")[0]?.[1]).toMatchObject({
    sessionKey: "global",
    sessionId: "current-physical",
    message: "Saved input",
  });
});

async function fullRecoveryWithPendingMove(secondPending = false) {
  const { host, target, sourceKey } = pendingMove("global");
  const store = readStoredOutboxStore(sessionStorage, target);
  const pending = store.sessions[sourceKey]!;
  const invalid = pending.queue![0]!;
  invalid.attachments = [
    {
      id: "retained-file",
      mimeType: "text/plain",
      fileName: "retained.txt",
      dataUrl: "data:text/plain;base64,Y2FwYWNpdHkgcmVjb3ZlcnkgYnl0ZXM=",
    },
  ];
  const payload = await prepareOutboxPayload(host, invalid);
  expect(payload.status).toBe("ready");
  if (payload.status !== "ready") {
    throw new Error("Expected saved attachment payload");
  }
  Object.assign(invalid, payload.update);
  invalid.attachments = invalid.attachments.map(({ dataUrl: _dataUrl, ...metadata }) => metadata);
  pending.queue = [invalid];
  if (secondPending) {
    const { attachmentPayload: _payload, attachments: _attachments, ...second } = invalid;
    store.sessions[storedChatOutboxScopeKey({ sessionKey: "main" })] = {
      awaitingDefaults: true,
      updatedAt: 3,
      queue: [{ ...second, id: "second-pending", sessionKey: "main", agentId: "main" }],
    };
  }
  store.recovery = Object.fromEntries(
    Array.from({ length: 80 }, (_, index) => [
      `saved-${index}`,
      {
        sourceVersion: 4 as const,
        sourceScopeKey: storedChatOutboxScopeKey({
          sessionKey: "agent:main:previous",
          agentId: "main",
        }),
        session: { updatedAt: index, draft: `Saved draft ${index}` },
      },
    ]),
  );
  writeStoredOutboxStore(sessionStorage, target, store);
  const entry = readChatOutboxRecovery(host).entries.find((item) => item.id === "saved-0")!;
  return { host, target, entry, invalid };
}

it.each([false, true])(
  "checks recovery capacity after consuming the selected receipt (extra pending: %s)",
  async (secondPending) => {
    const { host, target, entry, invalid } = await fullRecoveryWithPendingMove(secondPending);
    const before = sessionStorage.getItem(target.key);
    const destination = captureChatOutboxRecoveryDestination(host, {
      sessionKey: "global",
      agentId: "main",
    });
    expect(destination).not.toBeNull();
    expect(restoreChatOutboxRecovery(host, entry, destination!)).toBe(
      secondPending ? "storage-failed" : "restored",
    );
    if (secondPending) {
      expect(sessionStorage.getItem(target.key)).toBe(before);
    } else {
      reloadStorage();
      const reopened = moveHost();
      const entries = readChatOutboxRecovery(reopened).entries;
      expect(entries).toHaveLength(80);
      expect(entries.some((item) => item.id === entry.id)).toBe(false);
      const retained = entries.flatMap((item) => item.session.queue ?? []);
      expect(retained).toEqual([invalid]);
      const payload = await prepareOutboxPayload(reopened, retained[0]!, "handoff");
      expect(payload.status).toBe("ready");
      if (payload.status !== "ready") {
        throw new Error("Expected retained attachment bytes");
      }
      expect(getChatAttachmentDataUrl(payload.update.attachments![0]!)).toBe(
        "data:text/plain;base64,Y2FwYWNpdHkgcmVjb3ZlcnkgYnl0ZXM=",
      );
    }
  },
);

it("consumes an identical regenerated receipt once when another pending move needs its slot", () => {
  const { host, target, sourceKey } = pendingMove("global");
  const pending = structuredClone(
    readStoredOutboxStore(sessionStorage, target).sessions[sourceKey]!,
  );
  pending.queue = [pending.queue![0]!];
  listStoredChatOutboxes(host);
  const selected = readChatOutboxRecovery(host).entries[0]!;
  expect(selected).toBeDefined();
  const store = readStoredOutboxStore(sessionStorage, target);
  store.sessions = {
    [sourceKey]: pending,
    [storedChatOutboxScopeKey({ sessionKey: "main" })]: {
      awaitingDefaults: true,
      updatedAt: 3,
      queue: [{ ...pending.queue[0]!, id: "other-pending", sessionKey: "main", agentId: "main" }],
    },
  };
  for (let index = 0; index < 79; index += 1) {
    store.recovery[`retained-${index}`] = {
      sourceVersion: 4,
      sourceScopeKey: sourceKey,
      session: { updatedAt: index, draft: `Retained draft ${index}` },
    };
  }
  writeStoredOutboxStore(sessionStorage, target, store);
  const destination = captureChatOutboxRecoveryDestination(host, {
    sessionKey: "agent:main:restored",
    agentId: "main",
  });
  expect(destination).not.toBeNull();
  expect(restoreChatOutboxRecovery(host, selected, destination!)).toBe("restored");
  reloadStorage();
  const reopened = moveHost();
  const recovery = readChatOutboxRecovery(reopened).entries;
  expect(recovery).toHaveLength(80);
  expect(recovery.some((entry) => entry.id === selected.id)).toBe(false);
  expect(recovery.flatMap((entry) => entry.session.queue ?? []).map((item) => item.id)).toEqual([
    "other-pending",
  ]);
  expect(listStoredChatOutboxes(reopened).flatMap((entry) => entry.queue)).toMatchObject([
    { id: "rejected", routingSessionKey: "agent:main:restored", sendAttempts: 0 },
  ]);
});

it("retains the selected receipt and pending source when the final restore write fails", async () => {
  const { host, target, entry } = await fullRecoveryWithPendingMove();
  const before = sessionStorage.getItem(target.key);
  const destination = captureChatOutboxRecoveryDestination(host, {
    sessionKey: "global",
    agentId: "main",
  });
  expect(destination).not.toBeNull();
  vi.spyOn(sessionStorage, "setItem").mockImplementationOnce(() => {
    throw new Error("Storage unavailable");
  });
  expect(restoreChatOutboxRecovery(host, entry, destination!)).toBe("storage-failed");
  expect(sessionStorage.getItem(target.key)).toBe(before);
  expect(readChatOutboxRecovery(host).entries).toContainEqual(entry);
});

it("rejects a restore when pending resolution fills the captured destination", () => {
  const { host, target, entry } = seedFieldlessRecovery();
  const destination = captureChatOutboxRecoveryDestination(host, {
    sessionKey: "global",
    agentId: "main",
  });
  const store = readStoredOutboxStore(sessionStorage, target);
  store.sessions[storedChatOutboxScopeKey({ sessionKey: "global" })] = {
    awaitingDefaults: true,
    updatedAt: 2,
    queue: [
      {
        id: "arrived",
        text: "New pending input",
        createdAt: 2,
        sessionKey: "global",
        agentId: "main",
      },
    ],
  };
  writeStoredOutboxStore(sessionStorage, target, store);
  const before = sessionStorage.getItem(target.key);
  expect(restoreChatOutboxRecovery(host, entry, destination!)).toBe("conflict");
  expect(sessionStorage.getItem(target.key)).toBe(before);
  expect(readChatOutboxRecovery(host).entries).toContainEqual(entry);
});

it.each([
  {
    label: "known route in another conversation",
    known: true,
    same: false,
    ordinary: false,
    result: "destination-mismatch",
  },
  {
    label: "known route in its own conversation",
    known: true,
    same: true,
    ordinary: false,
    result: "restored",
  },
  {
    label: "unknown restricted route",
    known: false,
    same: false,
    ordinary: false,
    result: "destination-unavailable",
  },
  {
    label: "unknown ordinary route",
    known: false,
    same: false,
    ordinary: true,
    result: "restored",
  },
])(
  "preserves explicit recovery authority after v1 quarantine ($label)",
  ({ known, same, ordinary, result }) => {
    const host = moveHost();
    const source = "agent:main:quarantined";
    const scopeKey = `${source}\u0000agent:other`;
    sessionStorage.setItem(
      storageTargetForGateway(host.settings.gatewayUrl).legacyKey,
      JSON.stringify({
        version: 1,
        sessions: {
          [scopeKey]: {
            updatedAt: 1,
            queue: [
              {
                id: "quarantined",
                text: "Saved v1 input",
                createdAt: 1,
                ...(known ? { sessionKey: source } : {}),
                agentId: "main",
                ...(ordinary ? {} : { localCommandName: "compact", localCommandArgs: "" }),
              },
            ],
          },
        },
      }),
    );
    const entry = readChatOutboxRecovery(host).entries[0]!;
    expect(entry).toBeDefined();
    expect(entry.sourceScopeKey).toBe(scopeKey);
    expect(entry.session.queue![0]!.routingSessionKey).toBeUndefined();
    expect(entry.session.queue![0]!.sessionId).toBeUndefined();
    const destination = captureChatOutboxRecoveryDestination(host, {
      sessionKey: same ? source : "global",
      agentId: "main",
    });
    expect(destination).not.toBeNull();
    expect(restoreChatOutboxRecovery(host, entry, destination!)).toBe(result);
    if (result !== "restored") {
      expect(
        readChatOutboxRecovery(host).entries.flatMap((item) => item.session.queue ?? []),
      ).toMatchObject([{ id: "quarantined" }]);
      expect(listStoredChatOutboxes(host)).toEqual([]);
    } else {
      const restored = listStoredChatOutboxes(host)[0]!.queue[0]!;
      expect(restored.sessionId).toBeUndefined();
      expect(restored.sendRunId).toBeUndefined();
      expect(restored.routingSessionKey).toBe(ordinary ? "global" : source);
    }
  },
);

it("keeps a fieldless command owned by the default agent out of another global agent", () => {
  const { host, target, entry } = seedFieldlessRecovery({
    localCommandName: "compact",
    localCommandArgs: "",
  });
  const before = sessionStorage.getItem(target.key);
  const destination = captureChatOutboxRecoveryDestination(host, {
    sessionKey: "global",
    agentId: "other",
  });
  expect(destination).not.toBeNull();
  expect(restoreChatOutboxRecovery(host, entry, destination!)).toBe("destination-mismatch");
  expect(sessionStorage.getItem(target.key)).toBe(before);
  expect(readChatOutboxRecovery(host).entries).toEqual([entry]);
});

function seedContradictoryLegacyRecovery(
  extra: Partial<ChatQueueItem>,
  itemAgent = "main",
  itemSession = "agent:main:beta",
) {
  const host = moveHost();
  const source = "agent:main:alpha";
  const sourceScopeKey = storedChatOutboxScopeKey({ sessionKey: source, agentId: "main" });
  sessionStorage.setItem(
    storageTargetForGateway(host.settings.gatewayUrl).legacyKey,
    JSON.stringify({
      version: 1,
      sessions: {
        [sourceScopeKey]: {
          updatedAt: 1,
          queue: [
            {
              id: "contradictory",
              text: "Preserve contradictory saved input",
              createdAt: 1,
              sessionKey: itemSession,
              agentId: itemAgent,
              sessionId: "old-physical",
              sendRunId: "old-run",
              sendAttempts: 1,
              ...extra,
            },
          ],
        },
      },
    }),
  );
  const entry = readChatOutboxRecovery(host).entries[0]!;
  expect(entry).toBeDefined();
  expect(entry.sourceScopeKey).toBe(sourceScopeKey);
  expect(entry.session.queue![0]!.sessionKey).toBe(itemSession);
  return { host, entry };
}

it.each(
  (
    [
      { kind: "command", extra: { localCommandName: "compact", localCommandArgs: "" } },
      {
        kind: "intent",
        extra: { intent: { kind: "session-goal-start", version: 1, issuedAtMs: 1 } },
      },
      { kind: "steer", extra: { queueMode: "steer" } },
    ] satisfies Array<{ kind: string; extra: Partial<ChatQueueItem> }>
  ).flatMap(({ kind, extra }) =>
    ["alpha", "beta"].map((target) => ({
      kind,
      target,
      extra,
    })),
  ),
)("retains contradictory legacy $kind provenance when choosing $target", ({ extra, target }) => {
  const { host, entry } = seedContradictoryLegacyRecovery(extra);
  const destination = captureChatOutboxRecoveryDestination(host, {
    sessionKey: `agent:main:${target}`,
    agentId: "main",
  });
  expect(destination).not.toBeNull();
  expect(restoreChatOutboxRecovery(host, entry, destination!)).toBe("destination-unavailable");
  expect(readChatOutboxRecovery(host).entries.flatMap((item) => item.session.queue ?? [])).toEqual(
    entry.session.queue,
  );
  expect(listStoredChatOutboxes(host)).toEqual([]);
});

it("retains conflicting legacy command agent facts", () => {
  const { host, entry } = seedContradictoryLegacyRecovery(
    { localCommandName: "compact" },
    "other",
    "agent:main:alpha",
  );
  const destination = captureChatOutboxRecoveryDestination(host, {
    sessionKey: "agent:main:alpha",
    agentId: "main",
  });
  expect(destination).not.toBeNull();
  expect(restoreChatOutboxRecovery(host, entry, destination!)).toBe("destination-unavailable");
  expect(readChatOutboxRecovery(host).entries.flatMap((item) => item.session.queue ?? [])).toEqual(
    entry.session.queue,
  );
  expect(listStoredChatOutboxes(host)).toEqual([]);
});

it.each(["alpha", "confirmed"])(
  "freshly admits an ordinary contradictory legacy input to %s",
  (target) => {
    const { host, entry } = seedContradictoryLegacyRecovery({});
    const destination = captureChatOutboxRecoveryDestination(host, {
      sessionKey: `agent:main:${target}`,
      agentId: "main",
    });
    expect(destination).not.toBeNull();
    expect(restoreChatOutboxRecovery(host, entry, destination!)).toBe("restored");
    expect(readChatOutboxRecovery(host).entries).toEqual([]);
    const saved = listStoredChatOutboxes(host)[0]!.queue[0]!;
    expect(saved.routingSessionKey).toBe(`agent:main:${target}`);
    expect(saved.sessionId).toBeUndefined();
    expect(saved.sendRunId).toBeUndefined();
    expect(saved.sendAttempts).toBe(0);
  },
);

it.each([true, false])(
  "restores a quarantined fieldless command only to its exact opaque conversation (same: %s)",
  async (same) => {
    const source = "agent:main:main:thread:$Ab";
    const sibling = "agent:main:main:thread:$ab";
    const selected = same ? source : sibling;
    const host = makeChatHost({
      settings: { gatewayUrl: "ws://quarantined-command.test" },
      agentsList: { defaultId: "main", mainKey: "main", scope: "per-sender", agents: [] },
      sessionKey: selected,
      currentSessionId: "current-physical",
      requestHandlers: {
        "chat.history": idleChatHistory(selected),
        "sessions.compact": { ok: true, compacted: true },
      },
    });
    sessionStorage.setItem(
      storageTargetForGateway(host.settings.gatewayUrl).legacyKey,
      JSON.stringify({
        version: 1,
        sessions: {
          [`${source}\u0000agent:other`]: {
            updatedAt: 1,
            queue: [
              {
                id: "opaque-command",
                text: "/compact",
                createdAt: 1,
                sessionKey: source,
                agentId: "main",
                localCommandName: "compact",
                localCommandArgs: "",
              },
            ],
          },
        },
      }),
    );
    const entry = readChatOutboxRecovery(host).entries[0]!;
    expect(entry.session.queue![0]!.routingSessionKey).toBeUndefined();
    const destination = captureChatOutboxRecoveryDestination(host, {
      sessionKey: selected,
      agentId: "main",
    });
    expect(destination).not.toBeNull();
    expect(restoreChatOutboxRecovery(host, entry, destination!)).toBe(
      same ? "restored" : "destination-mismatch",
    );
    if (!same) {
      expect(
        readChatOutboxRecovery(host).entries.flatMap((row) => row.session.queue ?? []),
      ).toEqual(entry.session.queue);
      expect(listStoredChatOutboxes(host)).toEqual([]);
      expect(host.request).not.toHaveBeenCalled();
      return;
    }
    const saved = listStoredChatOutboxes(host)[0]!.queue[0]!;
    expect(saved.sessionKey).toBe(sibling);
    expect(saved.routingSessionKey).toBe(source);
    reloadStorage();
    onTestFinished(chatOutboxOwner(host).subscribe(host));
    await retryQueuedChatMessage(host, "opaque-command", { source: "user" });
    expect(requestCalls(host.request, "sessions.compact").map(([, params]) => params)).toEqual([
      { key: source },
    ]);
    expect(requestCalls(host.request, "chat.send")).toEqual([]);
    expect(listStoredChatOutboxes(host).flatMap((row) => row.queue)).toEqual([]);
  },
);
