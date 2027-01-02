/* @vitest-environment jsdom */
import { expect, it, onTestFinished, vi } from "vitest";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import {
  captureChatOutboxRecoveryDestination,
  discardChatOutboxRecovery,
  restoreChatOutboxRecovery,
  retireDeliveredChatOutboxRecovery,
} from "../../lib/chat/outbox-recovery-mutations.runtime.ts";
import { readChatOutboxRecovery } from "../../lib/chat/outbox-recovery.ts";
import type { StoredComposerSession } from "../../lib/chat/outbox-store-codec.ts";
import {
  listStoredChatOutboxes,
  listStoredChatOutboxesResult,
} from "../../lib/chat/outbox-store-projection.ts";
import { outboxStorageScope } from "../../lib/chat/outbox-store-scope.ts";
import {
  captureChatOutboxAdmission,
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
import { admitStoredChatComposerQueueItemResult } from "./composer-queue-persistence.ts";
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

function requireRecoveryDestination(
  host: ReturnType<typeof moveHost>,
  sessionKey: string,
  agentId = "main",
) {
  const destination = captureChatOutboxRecoveryDestination(host, { sessionKey, agentId });
  expect(destination).not.toBeNull();
  return destination!;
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

function pendingInterruptArchive() {
  const { host, target, sourceKey, destinationKey } = pendingMove("global", true);
  const store = readStoredOutboxStore(sessionStorage, target);
  const pending = store.sessions[sourceKey]!;
  const interrupt = {
    ...pending.queue![1]!,
    id: "captured-pending",
    queueMode: "interrupt" as const,
    offlineTarget: "captured" as const,
    sendState: "held" as const,
    sendAttempts: 1,
    sendRunId: "original-delivery",
    expectedLeafEntryId: "original-leaf",
  };
  store.sessions[sourceKey] = {
    ...pending,
    draft: "Pending saved draft",
    draftRevision: 1,
    queue: [interrupt],
  };
  store.sessions[destinationKey] = { updatedAt: 3, draft: "Current draft", draftRevision: 2 };
  const expected = [
    { updatedAt: 2, draftRevision: 1, draft: "Pending saved draft" },
    {
      updatedAt: 2,
      draftRevision: 1,
      queue: [{ ...interrupt, storageScope: outboxStorageScope(host, true) }],
    },
  ];
  return { host, target, store, sourceKey, destinationKey, expected };
}

function retainedDrafts(sourceScopeKey: string, count: number) {
  return Object.fromEntries(
    Array.from({ length: count }, (_, i) => [
      String(i),
      { sourceVersion: 4 as const, sourceScopeKey, session: { updatedAt: i, draft: String(i) } },
    ]),
  );
}

it.each(["one free", "both fit", "free a slot"])(
  "keeps the pending draft with a protected Interrupt restorable: %s",
  async (action) => {
    const { host, target, store, sourceKey, destinationKey, expected } = pendingInterruptArchive();
    const retained = action === "both fit" ? 78 : 79;
    store.recovery = retainedDrafts(sourceKey, retained);
    writeStoredOutboxStore(sessionStorage, target, store);
    const original = sessionStorage.getItem(target.key);
    expect(listStoredChatOutboxesResult(host)).toEqual({ status: "ready", outboxes: [] });
    const before = sessionStorage.getItem(target.key);
    const { entries, blocked } = readChatOutboxRecovery(host);
    expect(blocked).toBe(retained === 79);
    expect(before === original).toBe(blocked);
    const previous = entries.filter((row) => Object.hasOwn(store.recovery, row.id));
    expect(previous).toHaveLength(retained);
    const draft = entries.find((row) => row.session.draft === expected[0]!.draft);
    expect(draft?.session).toEqual(expected[0]);
    expect(sessionStorage.getItem(target.key)).toBe(before);
    if (action === "free a slot") {
      expect(discardChatOutboxRecovery(host, previous[0]!)).toBe("discarded");
      expect(listStoredChatOutboxesResult(host)).toEqual({ status: "ready", outboxes: [] });
      const resumed = readChatOutboxRecovery(host);
      expect(resumed.blocked).toBe(false);
      expect(resumed.entries).toHaveLength(80);
      expect(
        Object.values(readStoredOutboxStore(sessionStorage, target).recovery)
          .slice(-2)
          .map((row) => row.session),
      ).toEqual(expected);
      expect(resumed.entries.slice(-2).map((row) => row.session)).toEqual(expected);
      return;
    }
    const occupied = requireRecoveryDestination(host, "global");
    expect(restoreChatOutboxRecovery(host, draft!, occupied)).toBe("conflict");
    const destination = requireRecoveryDestination(host, "agent:main:empty");
    if (action === "both fit") {
      const held = entries.find((row) => row.session.queue?.length);
      expect(held?.session).toEqual(expected[1]);
      expect(restoreChatOutboxRecovery(host, held!, destination)).toBe("destination-mismatch");
      expect(sessionStorage.getItem(target.key)).toBe(before);
    }
    const restore = () => restoreChatOutboxRecovery(host, draft!, destination);
    vi.spyOn(sessionStorage, "setItem").mockImplementationOnce(() => {
      throw new Error("Storage unavailable");
    });
    expect(restore()).toBe("storage-failed");
    expect(sessionStorage.getItem(target.key)).toBe(before);
    expect(restore()).toBe("restored");
    reloadStorage();
    const reopened = moveHost();
    const saved = readStoredOutboxStore(sessionStorage, target);
    expect(saved.sessions[sourceKey]).toBeUndefined();
    expect(saved.sessions[destinationKey]).toEqual(store.sessions[destinationKey]);
    expect(saved.sessions[destination.storeSessionKey]?.draft).toBe(expected[0]!.draft);
    expect(saved.recovery).toMatchObject(store.recovery);
    expect(readChatOutboxRecovery(reopened).entries).toHaveLength(retained + 1);
    expect(Object.values(saved.recovery).at(-1)?.session).toEqual(expected[1]);
    await resumeStoredChatOutboxes(reopened);
    expect(requestCalls(reopened.request, "chat.send")).toEqual([]);
  },
);

it("keeps an independent queue readable when a pending Interrupt split exceeds quota", () => {
  const { host, target, store, expected } = pendingInterruptArchive();
  const sessionKey = "agent:main:unrelated";
  const ordinary = {
    id: "ordinary",
    text: "Other saved message",
    createdAt: 3,
    sessionKey,
    storageScope: outboxStorageScope(host),
    sendState: "failed" as const,
  };
  store.sessions[storedChatOutboxScopeKey({ sessionKey })] = { updatedAt: 3, queue: [ordinary] };
  writeStoredOutboxStore(sessionStorage, target, store);
  const raw = sessionStorage.getItem(target.key)!;
  const setItem = sessionStorage.setItem.bind(sessionStorage);
  const blocked = vi.spyOn(sessionStorage, "setItem").mockImplementation((key, value) => {
    if (key === target.key && value.length > raw.length) {
      throw new DOMException("Storage full", "QuotaExceededError");
    }
    setItem(key, value);
  });
  const clock = vi.spyOn(performance, "now").mockReturnValue(10);
  const result = listStoredChatOutboxesResult(host);
  expect(listStoredChatOutboxesResult(host)).toEqual(result);
  expect(blocked).toHaveBeenCalledOnce();
  expect(sessionStorage.getItem(target.key)).toBe(raw);
  blocked.mockRestore();
  clock.mockReturnValue(30_010);
  expect(result).toMatchObject({ status: "ready", outboxes: [{ sessionKey, queue: [ordinary] }] });
  listStoredChatOutboxes(host);
  const saved = readStoredOutboxStore(sessionStorage, target);
  expect(Object.values(saved.recovery).map((row) => row.session)).toEqual(expected);
});

it("separates a captured Interrupt from a pending-defaults draft archive", () => {
  const { host, target, store, sourceKey, destinationKey, expected } = pendingInterruptArchive();
  writeStoredOutboxStore(sessionStorage, target, store);
  const writes = vi.spyOn(sessionStorage, "setItem");
  listStoredChatOutboxes(host);
  expect(writes).toHaveBeenCalledTimes(1);
  writes.mockRestore();
  const saved = Object.values(readStoredOutboxStore(sessionStorage, target).recovery);
  expect(saved.map((entry) => entry.session)).toEqual(expected);
  const entries = readChatOutboxRecovery(host).entries;
  expect(entries.map((entry) => entry.session)).toEqual(expected);
  expect(readStoredOutboxStore(sessionStorage, target).sessions[destinationKey]).toMatchObject({
    draft: "Current draft",
    draftRevision: 2,
  });
  const repeated = readStoredOutboxStore(sessionStorage, target);
  repeated.sessions[sourceKey] = store.sessions[sourceKey]!;
  writeStoredOutboxStore(sessionStorage, target, repeated);
  listStoredChatOutboxes(host);
  expect(readChatOutboxRecovery(host).entries).toEqual(entries);
  const write = vi.spyOn(sessionStorage, "setItem");
  expect(readChatOutboxRecovery(host).entries).toEqual(entries);
  expect(write).not.toHaveBeenCalled();
});

it.each(["pending", "archived", "mixed", "full upper", "full lower", "full mixed"])(
  "restores archived Interrupts independently for case-distinct threads (%s)",
  (source) => {
    const host = moveHost();
    const target = storageTargetForComposer(host);
    const store = readStoredOutboxStore(sessionStorage, target);
    const upper = "agent:main:main:thread:$Ab";
    const lower = "agent:main:main:thread:$ab";
    const key = storedChatOutboxScopeKey({ sessionKey: lower });
    const queue = [upper, lower].map((routingSessionKey, i): ChatQueueItem => ({
      id: "saved-" + i,
      text: "Correction " + i,
      createdAt: i + 1,
      sessionKey: lower,
      agentId: "main",
      routingSessionKey,
      storageScope: outboxStorageScope(host, true),
      queueMode: "interrupt",
      offlineTarget: "captured",
      sessionId: "physical-" + i,
      sendState: "held",
      sendAttempts: 1,
      sendRunId: "delivery-" + i,
    }));
    const ordinary: ChatQueueItem[] =
      source === "full mixed"
        ? [
            {
              id: "ordinary",
              text: "Separate message",
              createdAt: 3,
              sessionKey: lower,
              routingSessionKey: lower,
              agentId: "main",
              storageScope: outboxStorageScope(host),
              sendState: "failed",
              sendAttempts: 0,
            },
          ]
        : [];
    const session = { updatedAt: 1, draftRevision: 1, queue: [...queue, ...ordinary] };
    const full = source.startsWith("full");
    const others = retainedDrafts(key, full ? 79 : 0);
    Object.assign(store.recovery, others);
    if (source === "pending") {
      store.sessions[storedChatOutboxScopeKey({ sessionKey: upper })] = {
        ...session,
        awaitingDefaults: true,
        draft: "Earlier draft",
      };
      store.sessions[key] = { updatedAt: 2, draftRevision: 2, draft: "Current draft" };
    } else {
      store.recovery.archive = {
        sourceVersion: 4,
        sourceScopeKey: key,
        session: source === "mixed" ? { ...session, draft: "Earlier draft" } : session,
      };
    }
    writeStoredOutboxStore(sessionStorage, target, store);
    if (source === "pending") {
      listStoredChatOutboxes(host);
      const saved = readStoredOutboxStore(sessionStorage, target);
      expect(Object.values(saved.recovery).filter((row) => row.session.queue?.length)).toHaveLength(
        2,
      );
      delete saved.sessions[key];
      writeStoredOutboxStore(sessionStorage, target, saved);
    }
    const initial = sessionStorage.getItem(target.key);
    const entries = readChatOutboxRecovery(host).entries.filter((row) => row.session.queue?.length);
    expect(entries).toHaveLength(2 + ordinary.length);
    if (full) {
      expect(new Set(entries.map((row) => row.id)).size).toBe(entries.length);
      expect(sessionStorage.getItem(target.key)).toBe(initial);
    }
    reloadStorage();
    const before = sessionStorage.getItem(target.key);
    expect(readChatOutboxRecovery(host).entries.filter((row) => row.session.queue?.length)).toEqual(
      entries,
    );
    const selected = source === "archived" || source === "full lower" || ordinary.length ? 1 : 0;
    const entry = entries.find((row) => row.session.queue?.[0]?.id === queue[selected]!.id)!;
    const other = queue[1 - selected]!;
    expect(
      restoreChatOutboxRecovery(
        host,
        entry,
        requireRecoveryDestination(host, other.routingSessionKey!),
      ),
    ).toBe("destination-mismatch");
    expect(sessionStorage.getItem(target.key)).toBe(before);
    const destination = requireRecoveryDestination(host, queue[selected]!.routingSessionKey!);
    if (full) {
      vi.spyOn(sessionStorage, "setItem").mockImplementationOnce(() => {
        throw new Error("Storage unavailable");
      });
      expect(restoreChatOutboxRecovery(host, entry, destination)).toBe("storage-failed");
      expect(sessionStorage.getItem(target.key)).toBe(before);
    }
    expect(restoreChatOutboxRecovery(host, entry, destination)).toBe("restored");
    if (full) {
      reloadStorage();
      const saved = readStoredOutboxStore(sessionStorage, target);
      expect(saved.version).toBe(4);
      expect(saved.recovery).toEqual({
        ...others,
        archive: {
          ...store.recovery.archive,
          session: { ...session, queue: [other, ...ordinary] },
        },
      });
    }
    expect(readStoredOutboxStore(sessionStorage, target).sessions[key]?.queue).toMatchObject([
      queue[selected],
    ]);
    const remaining = readChatOutboxRecovery(host).entries.filter(
      (row) => row.session.queue?.length,
    );
    expect(remaining.map((row) => row.session.queue)).toEqual(
      [other, ...ordinary].map((item) => [item]),
    );
    expect(host.request).not.toHaveBeenCalled();
  },
);

it("retains the original conversation when retiring a folded Interrupt receipt", () => {
  const { host, store, target, sourceKey } = pendingInterruptArchive();
  const original = "agent:main:main:thread:$Ab";
  const sibling = original.toLowerCase();
  const item = {
    ...store.sessions[sourceKey]!.queue![0]!,
    sessionKey: sibling,
    routingSessionKey: original,
    storageScope: outboxStorageScope(host, true),
  };
  store.sessions = {};
  store.recovery.archive = {
    sourceVersion: 4,
    sourceScopeKey: storedChatOutboxScopeKey({ sessionKey: original }),
    session: { updatedAt: 1, queue: [item] },
  };
  writeStoredOutboxStore(sessionStorage, target, store);
  host.currentSessionId = item.sessionId!;
  host.chatMessages = [
    { role: "user", __openclaw: { id: "receipt", idempotencyKey: item.sendRunId } },
  ];
  const retire = () =>
    retireDeliveredChatOutboxRecovery(host, readChatOutboxRecovery(host).entries);
  host.sessionKey = sibling;
  expect(retire()).toBe("unchanged");
  host.sessionKey = original;
  expect(retire()).toBe("retired");
  expect(readChatOutboxRecovery(host).entries).toEqual([]);
});

it("restores an older draft without an attachment-only Interrupt from another slot", () => {
  const { host, store, target, sourceKey, destinationKey } = pendingInterruptArchive();
  const { updatedAt, draft, draftRevision, queue } = store.sessions[sourceKey]!;
  const recoveryScope = host.client!.recoveryScope;
  const entry = { sourceScopeKey: sourceKey, sourceVersion: 4 as const };
  const prefix = "pending:" + sourceKey + ":saved:";
  const held = {
    ...queue![0]!,
    text: "",
    attachmentPayload: { recoveryScope, tabId: "tab", key: "image" },
    attachments: [{ id: "photo", mimeType: "image/png" }],
  };
  store.sessions = {};
  store.recovery[prefix + "null"] = { ...entry, session: { updatedAt, draft, draftRevision } };
  store.recovery[prefix + JSON.stringify(recoveryScope)] = {
    ...entry,
    session: { updatedAt, draftRevision, queue: [held] },
  };
  writeStoredOutboxStore(sessionStorage, target, store);
  expect(readChatOutboxRecovery(host).entries).toHaveLength(1);
  const { entries } = readChatOutboxRecovery(host, new Set([destinationKey]));
  expect(entries).toHaveLength(2);
  const elsewhere = requireRecoveryDestination(host, "agent:main:empty");
  expect(restoreChatOutboxRecovery(host, entries[0]!, elsewhere)).toBe("restored");
  expect(
    readStoredOutboxStore(sessionStorage, target).sessions[elsewhere.storeSessionKey]?.draft,
  ).toBe(draft);
  expect(readChatOutboxRecovery(host).entries[0]?.session.queue).toMatchObject([
    { sendRunId: held.sendRunId, attachmentPayload: held.attachmentPayload },
  ]);
});

async function restorePendingArchive(existing: boolean) {
  const { host, target, store, sourceKey, destinationKey } = pendingInterruptArchive();
  const attachment = {
    id: "document",
    mimeType: "text/plain",
    fileName: "paper.txt",
    dataUrl: "data:text/plain;base64,SGk=",
  };
  const ordinary: ChatQueueItem = {
    id: "paper",
    text: "Keep the attachment",
    createdAt: 3,
    sessionKey: "global",
    agentId: "main",
    routingSessionKey: "global",
    storageScope: outboxStorageScope(host),
    sendState: "failed",
    sendAttempts: 0,
    attachments: [attachment],
  };
  const payload = await prepareOutboxPayload(host, ordinary);
  if (payload.status !== "ready") {
    throw new Error("Expected saved attachment payload");
  }
  const { dataUrl, ...metadata } = attachment;
  const attached = { ...ordinary, ...payload.update, attachments: [metadata] };
  const pending = store.sessions[sourceKey]!;
  if (existing) {
    const { updatedAt, draftRevision, draft, queue } = pending;
    const entry = { sourceVersion: 4 as const, sourceScopeKey: sourceKey };
    const prefix = "pending:" + sourceKey + ":saved:";
    store.recovery[prefix + "null"] = {
      ...entry,
      session: { updatedAt, draftRevision, draft, queue },
    };
    store.recovery[prefix + JSON.stringify(attached.attachmentPayload?.recoveryScope)] = {
      ...entry,
      session: { updatedAt, draftRevision, queue: [attached] },
    };
    delete store.sessions[sourceKey];
  } else {
    pending.queue!.push(attached);
  }
  writeStoredOutboxStore(sessionStorage, target, store);
  listStoredChatOutboxes(host);
  if (existing) {
    expect(readChatOutboxRecovery(host).entries.map((row) => row.session)).toMatchObject([
      { draft: "Pending saved draft", queue: [{ id: ordinary.id }] },
      { queue: [{ id: "captured-pending", sendState: "held" }] },
    ]);
  }
  const archived = readStoredOutboxStore(sessionStorage, target);
  expect(Object.keys(archived.recovery)).toHaveLength(3);
  expect(Object.values(archived.recovery).map((row) => row.session.draftRevision)).toEqual([
    1, 1, 1,
  ]);
  delete archived.sessions[destinationKey];
  writeStoredOutboxStore(sessionStorage, target, archived);
  const { entries } = readChatOutboxRecovery(host);
  expect(entries).toHaveLength(1);
  expect(
    restoreChatOutboxRecovery(host, entries[0]!, requireRecoveryDestination(host, "global")),
  ).toBe("restored");
  expect(readChatOutboxRecovery(host).entries).toEqual([]);
  reloadStorage();
  const reopened = moveHost();
  const restored = readStoredOutboxStore(sessionStorage, target).sessions[destinationKey]!;
  expect(restored.draft).toBe("Pending saved draft");
  expect(restored.queue).toMatchObject([
    {
      id: "captured-pending",
      sendRunId: "original-delivery",
      sendAttempts: 1,
      sendState: "held",
      storageScope: outboxStorageScope(reopened, true),
    },
    { id: ordinary.id, text: ordinary.text, attachmentPayload: payload.update.attachmentPayload },
  ]);
  const result = await prepareOutboxPayload(reopened, restored.queue![1]!, "handoff");
  if (result.status !== "ready") {
    throw new Error("Expected restored attachment payload");
  }
  expect(getChatAttachmentDataUrl(result.update.attachments![0]!)).toBe(dataUrl);
  onTestFinished(chatOutboxOwner(reopened).subscribe(reopened));
  await resumeStoredChatOutboxes(reopened);
  expect(requestCalls(reopened.request, "chat.send")).toEqual([]);
}

it("restores all pending archive parts with an attached ordinary message in one action", () =>
  restorePendingArchive(false));

it("upgrades an existing v4 pending archive with a separate attachment in one Restore", () =>
  restorePendingArchive(true));

it.each([
  { location: "account", retained: 0, failure: "destination" },
  { location: "legacy", retained: 0, failure: "destination" },
  { location: "legacy", retained: 79, failure: "destination" },
  { location: "legacy", retained: 79, failure: "cleanup" },
])(
  "restores both halves of a split v4 archive with one confirmation ($location, $retained/80, $failure failure)",
  async ({ location, retained, failure }) => {
    const host = moveHost();
    const account = storageTargetForComposer(host);
    const target =
      location === "account" ? account : storageTargetForGateway(host.settings.gatewayUrl);
    const sourceScopeKey = storedChatOutboxScopeKey({ sessionKey: "global", agentId: "main" });
    const others = retainedDrafts(sourceScopeKey, retained);
    if (retained) {
      const store = readStoredOutboxStore(sessionStorage, account);
      writeStoredOutboxStore(sessionStorage, account, { ...store, recovery: others });
    }
    const ordinary: ChatQueueItem = {
      id: "ordinary-saved",
      text: "Ordinary saved input",
      createdAt: 2,
      sessionKey: "global",
      agentId: "main",
      routingSessionKey: "global",
      storageScope: outboxStorageScope(host),
      sendState: "failed",
      sendAttempts: 0,
    };
    const interrupt: ChatQueueItem = {
      ...ordinary,
      id: "interrupt-saved",
      text: "Captured saved input",
      createdAt: 1,
      sessionId: "current-physical",
      sendRunId: "captured-delivery",
      sendState: "held",
      sendAttempts: 2,
      queueMode: "interrupt",
      offlineTarget: "captured",
      expectedLeafEntryId: "original-leaf",
      attachments: [{ id: "saved-file", mimeType: "text/plain", fileName: "saved.txt" }],
      attachmentPayload: {
        key: "saved-payload",
        tabId: "saved-tab",
        recoveryScope: host.client!.recoveryScope,
      },
    };
    writeStoredOutboxStore(sessionStorage, target, {
      version: 4,
      gatewayOwner: target.gatewayOwner,
      sessions: {},
      recovery: {
        archive: {
          sourceVersion: 4,
          sourceScopeKey,
          session: {
            updatedAt: 4,
            draftRevision: 7,
            draft: "Saved draft",
            queue: [interrupt, ordinary],
          },
        },
      },
    });
    const archive = () => {
      const { entries } = readChatOutboxRecovery(host);
      expect(entries).toHaveLength(retained + 1);
      return entries.find((entry) => entry.session.draft === "Saved draft")!;
    };
    const entry = archive();
    if (!retained) {
      const occupied = readStoredOutboxStore(sessionStorage, account);
      occupied.sessions[sourceScopeKey] = { updatedAt: 5, draftRevision: 8, draft: "Newer draft" };
      writeStoredOutboxStore(sessionStorage, account, occupied);
      const { entries } = readChatOutboxRecovery(host);
      expect(entries).toHaveLength(2);
      expect(entries.find((row) => row.session.draft)?.session.queue).toEqual([ordinary]);
      delete occupied.sessions[sourceScopeKey];
      writeStoredOutboxStore(sessionStorage, account, occupied);
    }
    const saved = readStoredOutboxStore(sessionStorage, target);
    expect(saved.version).toBe(4);
    expect(Object.values(saved.recovery)).toHaveLength(2);
    expect(Object.values(saved.recovery).filter((row) => row.session.draft)).toHaveLength(1);
    const destination = requireRecoveryDestination(host, "global");
    const setItem = sessionStorage.setItem.bind(sessionStorage);
    const fail = () => {
      throw new Error("Storage unavailable");
    };
    const blocked =
      failure === "cleanup"
        ? vi.spyOn(sessionStorage, "removeItem").mockImplementationOnce(fail)
        : vi.spyOn(sessionStorage, "setItem").mockImplementation((key, value) => {
            if (key === account.key && JSON.parse(value).sessions[sourceScopeKey]?.queue?.length) {
              fail();
            }
            setItem(key, value);
          });
    expect(restoreChatOutboxRecovery(host, entry, destination)).toBe("storage-failed");
    expect(blocked.mock.results.at(-1)?.type).toBe("throw");
    blocked.mockRestore();
    reloadStorage();
    const retry = archive();
    expect(retry.session).toEqual(entry.session);
    expect(readStoredOutboxStore(sessionStorage, account).sessions[sourceScopeKey]).toBeUndefined();
    expect(restoreChatOutboxRecovery(host, retry, requireRecoveryDestination(host, "global"))).toBe(
      "restored",
    );
    expect(readStoredOutboxStore(sessionStorage, account).recovery).toEqual(others);
    expect(readChatOutboxRecovery(host).entries).toHaveLength(retained);
    reloadStorage();
    const reopened = moveHost();
    const snapshot = loadCapturedChatComposerState(reopened, {
      sessionKey: "global",
      agentId: "main",
    }).snapshot;
    expect(snapshot?.draft).toBe("Saved draft");
    expect(snapshot?.queue).toHaveLength(2);
    expect(snapshot?.queue?.find((item) => item.id === interrupt.id)).toMatchObject({
      ...interrupt,
      storageScope: outboxStorageScope(reopened, true),
    });
    expect(snapshot?.queue?.find((item) => item.id === ordinary.id)).toMatchObject(ordinary);
    expect(
      restoreChatOutboxRecovery(reopened, entry, requireRecoveryDestination(reopened, "global")),
    ).toBe("conflict");
    onTestFinished(chatOutboxOwner(reopened).subscribe(reopened));
    await resumeStoredChatOutboxes(reopened);
    expect(requestCalls(reopened.request, "chat.send")).toEqual([]);
  },
);

it("renews delivery identity when confirming a different recovered global agent", async () => {
  const { host } = pendingMove("global");
  listStoredChatOutboxes(host);
  onTestFinished(chatOutboxOwner(host).subscribe(host));
  await resumeStoredChatOutboxes(host);
  const entry = readChatOutboxRecovery(host).entries[0]!;
  expect(entry).toBeDefined();
  const destination = requireRecoveryDestination(host, "global");
  expect(restoreChatOutboxRecovery(host, entry, destination)).toBe("restored");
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
    const destination = requireRecoveryDestination(host, "global");
    expect(restoreChatOutboxRecovery(host, entry, destination)).toBe("destination-unavailable");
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
  "defers only the affected pending source at recovery capacity ($retained, split: $splitOwners)",
  async ({ retained, splitOwners }) => {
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
      invalid.attachmentStorageError = "missing";
      store.sessions[sourceKey]!.queue!.push({
        ...invalid,
        id: "second-rejected",
        attachmentPayload: { key: "second", tabId: "tab", recoveryScope: "second-owner" },
      });
    }
    store.recovery = retainedDrafts(sourceKey, retained);
    const deferred = structuredClone(store.sessions[sourceKey]);
    const recovery = structuredClone(store.recovery);
    expect(resolvePendingComposerSessions(store, host)).toBe(true);
    expect(store.sessions[sourceKey]).toEqual(deferred);
    expect(store.recovery).toEqual(recovery);
    expect(store.recoveryBlocked).toBe(true);
    expect(store.sessions[storedChatOutboxScopeKey({ sessionKey: "main" })]).toBeUndefined();
    expect(
      store.sessions[storedChatOutboxScopeKey({ sessionKey: "global", agentId: "main" })]?.queue,
    ).toMatchObject([{ id: "earlier-valid", sessionKey: "global" }]);
    writeStoredOutboxStore(sessionStorage, target, store);
    expect(listStoredChatOutboxesResult(host)).toMatchObject({
      status: "ready",
      outboxes: [{ queue: [{ id: "earlier-valid" }] }],
    });
    const other = "agent:main:unrelated";
    expect(
      admitStoredChatComposerQueueItemResult(host, captureChatOutboxAdmission(host, other), {
        id: "unrelated",
        text: "Unrelated input",
        createdAt: 5,
        sendState: "failed",
      }),
    ).toBe("admitted");
    expect(
      loadCapturedChatComposerState(host, { sessionKey: other }).snapshot?.queue,
    ).toMatchObject([{ id: "unrelated", text: "Unrelated input" }]);
    expect(readStoredOutboxStore(sessionStorage, target).sessions[sourceKey]).toEqual(deferred);
    onTestFinished(chatOutboxOwner(host).subscribe(host));
    await resumeStoredChatOutboxes(host);
    expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
    expect(requestCalls(host.request, "chat.send")[0]?.[1]).toMatchObject({
      message: "Valid default destination",
      idempotencyKey: "valid-run",
    });
    await resumeStoredChatOutboxes(host);
    expect(requestCalls(host.request, "chat.send")).toHaveLength(1);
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
    const destination = requireRecoveryDestination(host, "global");
    expect(restoreChatOutboxRecovery(host, entry, destination)).toBe("destination-mismatch");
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
    const destination = requireRecoveryDestination(host, source);
    expect(restoreChatOutboxRecovery(host, entry, destination)).toBe("restored");
    const saved = listStoredChatOutboxes(host)[0]!.queue[0]!;
    expect(saved).toMatchObject({ ...entry.session.queue![0]!, sessionKey: source });
    expect(saved.routingSessionKey).toBe(source);
    expect(saved.sessionId).toBeUndefined();
    expect(saved.sendRunId).toBeUndefined();
  },
);

it("still admits an ordinary fieldless input to its confirmed new conversation", async () => {
  const { host, entry } = seedFieldlessRecovery();
  const destination = requireRecoveryDestination(host, "global");
  expect(restoreChatOutboxRecovery(host, entry, destination)).toBe("restored");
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
    const destination = requireRecoveryDestination(host, "global");
    expect(restoreChatOutboxRecovery(host, entry, destination)).toBe("restored");
    expect(sessionStorage.getItem(target.key)).not.toBe(before);
    {
      reloadStorage();
      const reopened = moveHost();
      const entries = readChatOutboxRecovery(reopened).entries;
      expect(entries).toHaveLength(80);
      expect(entries.some((item) => item.id === entry.id)).toBe(false);
      const pending = Object.values(readStoredOutboxStore(sessionStorage, target).sessions).filter(
        (session) => session.awaitingDefaults,
      );
      expect(pending).toHaveLength(secondPending ? 1 : 0);
      const retained = [
        ...entries.flatMap((item) => item.session.queue ?? []),
        ...pending.flatMap((session) => session.queue ?? []),
      ];
      expect(retained.map((item) => item.id).toSorted()).toEqual(
        secondPending ? ["rejected", "second-pending"] : ["rejected"],
      );
      const retainedAttachment = retained.find((item) => item.id === "rejected")!;
      expect(retainedAttachment).toEqual(invalid);
      const payload = await prepareOutboxPayload(reopened, retainedAttachment, "handoff");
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
  const destination = requireRecoveryDestination(host, "agent:main:restored");
  expect(restoreChatOutboxRecovery(host, selected, destination)).toBe("restored");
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
  const destination = requireRecoveryDestination(host, "global");
  vi.spyOn(sessionStorage, "setItem").mockImplementationOnce(() => {
    throw new Error("Storage unavailable");
  });
  expect(restoreChatOutboxRecovery(host, entry, destination)).toBe("storage-failed");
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
      storageTargetForGateway(host.settings.gatewayUrl).key,
      JSON.stringify({
        version: 4,
        gatewayOwner: host.settings.gatewayUrl,
        sessions: {},
        recovery: {
          saved: {
            sourceVersion: 1,
            sourceScopeKey: scopeKey,
            session: {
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
        },
      }),
    );
    const entry = readChatOutboxRecovery(host).entries[0]!;
    expect(entry).toBeDefined();
    expect(entry.sourceScopeKey).toBe(scopeKey);
    expect(entry.session.queue![0]!.routingSessionKey).toBeUndefined();
    expect(entry.session.queue![0]!.sessionId).toBeUndefined();
    const destination = requireRecoveryDestination(host, same ? source : "global");
    expect(restoreChatOutboxRecovery(host, entry, destination)).toBe(result);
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
  const destination = requireRecoveryDestination(host, "global", "other");
  expect(restoreChatOutboxRecovery(host, entry, destination)).toBe("destination-mismatch");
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
    storageTargetForGateway(host.settings.gatewayUrl).key,
    JSON.stringify({
      version: 4,
      gatewayOwner: host.settings.gatewayUrl,
      sessions: {},
      recovery: {
        saved: {
          sourceVersion: 1,
          sourceScopeKey,
          session: {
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
  const destination = requireRecoveryDestination(host, `agent:main:${target}`);
  expect(restoreChatOutboxRecovery(host, entry, destination)).toBe("destination-unavailable");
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
  const destination = requireRecoveryDestination(host, "agent:main:alpha");
  expect(restoreChatOutboxRecovery(host, entry, destination)).toBe("destination-unavailable");
  expect(readChatOutboxRecovery(host).entries.flatMap((item) => item.session.queue ?? [])).toEqual(
    entry.session.queue,
  );
  expect(listStoredChatOutboxes(host)).toEqual([]);
});

it.each(["alpha", "confirmed"])(
  "freshly admits an ordinary contradictory legacy input to %s",
  (target) => {
    const { host, entry } = seedContradictoryLegacyRecovery({});
    const destination = requireRecoveryDestination(host, `agent:main:${target}`);
    expect(restoreChatOutboxRecovery(host, entry, destination)).toBe("restored");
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
      storageTargetForGateway(host.settings.gatewayUrl).key,
      JSON.stringify({
        version: 4,
        gatewayOwner: host.settings.gatewayUrl,
        sessions: {},
        recovery: {
          saved: {
            sourceVersion: 1,
            sourceScopeKey: `${source}\u0000agent:other`,
            session: {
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
        },
      }),
    );
    const entry = readChatOutboxRecovery(host).entries[0]!;
    expect(entry.session.queue![0]!.routingSessionKey).toBeUndefined();
    const destination = requireRecoveryDestination(host, selected);
    expect(restoreChatOutboxRecovery(host, entry, destination)).toBe(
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
