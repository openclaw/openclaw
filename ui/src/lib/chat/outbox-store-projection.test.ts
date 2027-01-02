/* @vitest-environment node */
import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { createStorageMock } from "../../test-helpers/storage.ts";
import * as sessionKeys from "../sessions/session-key.ts";
import * as drafts from "./composer-draft-store.runtime.ts";
import * as draftReads from "./composer-draft-store.ts";
import {
  draftRecordKey,
  openControlUiDatabase,
  requestResult,
  transactionComplete,
} from "./control-ui-database.runtime.ts";
import { readChatOutboxRecovery } from "./outbox-recovery.ts";
import type { StoredComposerSession } from "./outbox-store-codec.ts";
import {
  createStoredChatOutboxReader,
  listStoredChatOutboxes,
  readStoredChatOutboxResult,
} from "./outbox-store-projection.ts";
import {
  readStoredOutboxStore,
  storedChatOutboxScopeKey,
  storageTargetForComposer,
  storageTargetForGateway,
  subscribeStoredChatOutboxChanges,
  writeStoredOutboxStore,
} from "./outbox-store.ts";
import * as outboxStore from "./outbox-store.ts";

const gatewayUrl = "ws://draft-projection.test";
const owner = { gatewayOwner: gatewayUrl, recoveryScope: "principal-a" };
const state = () => ({
  settings: { gatewayUrl },
  connected: true,
  client: { recoveryScope: owner.recoveryScope, recoveryScopeReady: true },
});
const key = (name: string) => `agent:main:${name}`;
const storedKey = (name: string) => storedChatOutboxScopeKey({ sessionKey: key(name) });
const scope = (name: string) => ({ ...owner, scopeKey: `chat:v3:${storedKey(name)}` });
const cleanups: (() => void)[] = [];
const unsubscribeAll = () => cleanups.splice(0).forEach((cleanup) => cleanup());

function projection() {
  const reader = createStoredChatOutboxReader();
  const changes = subscribe(reader);
  const host = state();
  const list = vi.spyOn(draftReads, "listDurableChatDraftPresence");
  const read = () => reader.read(host);
  const has = (name: string) => read().hasSessionDraft(key(name));
  const silentLoad = async (count: number, summary: ReturnType<typeof read>) => {
    expect(list).toHaveBeenCalledTimes(count);
    await list.mock.results[count - 1]?.value;
    expect(changes.listener).not.toHaveBeenCalled();
    expect(read()).toBe(summary);
  };
  const write = async (name: string) => {
    const changed = changes.next();
    await writeDraft(name);
    await changed;
  };
  const load = async () => {
    read();
    await changes.changed;
    return read();
  };
  return { reader, changes, host, list, read, has, write, silentLoad, load };
}

function expectDrafts(
  summary: ReturnType<ReturnType<typeof createStoredChatOutboxReader>["read"]>,
  expected: Record<string, boolean>,
) {
  const actual = Object.keys(expected).map((name) => [name, summary.hasSessionDraft(key(name))]);
  expect(Object.fromEntries(actual)).toEqual(expected);
}

function subscribe(reader: ReturnType<typeof createStoredChatOutboxReader>) {
  let change = Promise.withResolvers<void>();
  const listener = vi.fn(() => change.resolve());
  cleanups.push(reader.subscribe(listener));
  return {
    listener,
    next() {
      change = Promise.withResolvers<void>();
      return change.promise;
    },
    get changed() {
      return change.promise;
    },
  };
}

function seedTab(rows: Record<string, Omit<StoredComposerSession, "updatedAt">>) {
  writeStoredOutboxStore(sessionStorage, storageTargetForComposer(state()), {
    version: 4,
    gatewayOwner: gatewayUrl,
    recovery: {},
    sessions: Object.fromEntries(
      Object.entries(rows).map(([name, row]) => [storedKey(name), { updatedAt: 1, ...row }]),
    ),
  });
}

const attachments = [{ blob: new Blob(["attachment"]), mimeType: "text/plain" }];
async function writeDraft(
  name: string,
  input: Partial<drafts.DurableComposerDraft> = { attachments },
) {
  expect(
    await drafts.writeDurableComposerDraft(
      scope(name),
      { revision: 10, text: "", attachments: [], ...input },
      { expectedRevision: 0, writeId: name },
    ),
  ).toMatchObject({ status: "persisted" });
}

beforeEach(() => {
  vi.stubGlobal("sessionStorage", createStorageMock());
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(async () => {
  unsubscribeAll();
  vi.restoreAllMocks();
  vi.clearAllTimers();
  await requestResult(indexedDB.deleteDatabase("openclaw-control-ui"));
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const originalScope = (user: string) => JSON.stringify([gatewayUrl, user]);
const interrupt = {
  id: "first",
  text: "Keep me",
  createdAt: 1,
  sessionId: "chat",
  sendRunId: "sent",
  offlineTarget: "captured",
  queueMode: "interrupt",
  sendState: "held",
  sendAttempts: 1,
  expectedLeafEntryId: "start",
  storageScope: originalScope(owner.recoveryScope),
} as const;

const protectedInterrupt = {
  ...interrupt,
  storageScope: JSON.stringify([gatewayUrl, owner.recoveryScope, "interrupt"]),
};

const ordinary = {
  id: "ordinary",
  text: "Draft",
  createdAt: 2,
  storageScope: interrupt.storageScope,
};
const mixed = {
  sourceScopeKey: storedKey("archive"),
  sourceVersion: 4 as const,
  session: { updatedAt: 1, draft: "Saved text", draftRevision: 7, queue: [interrupt, ordinary] },
};
const separate = { ...mixed, session: { updatedAt: 2, draft: "Unrelated" } };
const transferId = "transfer:" + JSON.stringify([owner.recoveryScope, "legacy-recovery:archive"]);
const base = { version: 4 as const, gatewayOwner: gatewayUrl, sessions: {}, recovery: {} };
const accountStore = storageTargetForComposer(state());
const sharedStore = storageTargetForGateway(gatewayUrl);

function expectStableRecovery() {
  const host = { ...state(), sessionKey: key("archive") };
  const result = readChatOutboxRecovery(host);
  const write = vi.spyOn(sessionStorage, "setItem");
  expect(readChatOutboxRecovery(host)).toEqual(result);
  expect(write).not.toHaveBeenCalled();
  write.mockRestore();
  return result;
}

it.each(["account", "legacy session", "legacy archive", "protected", "missing scope"])(
  "keeps ordinary recovery separate from an Interrupt in a mixed archive: %s",
  (source) => {
    const rest = source === "legacy archive" ? [] : [ordinary];
    const row = source === "protected" ? protectedInterrupt : interrupt;
    const storageScope = source === "missing scope" ? undefined : row.storageScope;
    const session = { ...mixed.session, queue: [{ ...row, storageScope }, ...rest] };
    const entry = { ...mixed, session };
    if (source === "legacy session") {
      writeStoredOutboxStore(sessionStorage, sharedStore, {
        ...base,
        sessions: { [entry.sourceScopeKey]: entry.session },
      });
    } else {
      const target = source === "legacy archive" ? sharedStore : accountStore;
      writeStoredOutboxStore(sessionStorage, target, { ...base, recovery: { archive: entry } });
    }
    const { entries } = expectStableRecovery();
    expect(entries.map((saved) => saved.session)).toEqual([
      { ...mixed.session, queue: [protectedInterrupt, ...rest] },
    ]);
    const target = source.startsWith("legacy") ? sharedStore : accountStore;
    expect(
      Object.values(readStoredOutboxStore(sessionStorage, target).recovery).map(
        (saved) => saved.session,
      ),
    ).toEqual([
      { ...mixed.session, queue: rest },
      { updatedAt: 1, queue: [protectedInterrupt] },
    ]);
    const other = { ...state(), client: { recoveryScope: "other", recoveryScopeReady: true } };
    expect(readChatOutboxRecovery(other).entries).toEqual([]);
  },
);

it.each([
  ["queue first", 0, interrupt],
  ["first write", 1, interrupt],
  ["second write", 2, interrupt],
  ["already protected", 2, protectedInterrupt],
] as const)("preserves a staged mixed archive through %s", (_label, failAt, row) => {
  const attachmentPayload = {
    key: "saved-payload",
    tabId: "test-tab",
    recoveryScope: owner.recoveryScope,
  };
  const session = { ...mixed.session, queue: [{ ...row, attachmentPayload }, ordinary] };
  const recovery = { [transferId]: { ...mixed, session } };
  writeStoredOutboxStore(sessionStorage, accountStore, { ...base, recovery });
  writeStoredOutboxStore(sessionStorage, sharedStore, {
    ...base,
    recovery: {
      ...recovery,
      ...(row === protectedInterrupt ? { archive: recovery[transferId]! } : {}),
      separate,
    },
  });
  const originalAccount = sessionStorage.getItem(accountStore.key);
  const originalLegacy = sessionStorage.getItem(sharedStore.key);
  if (failAt) {
    const setItem = sessionStorage.setItem.bind(sessionStorage);
    let attempts = 0;
    const failing = vi.spyOn(sessionStorage, "setItem").mockImplementation((storageKey, value) => {
      if (++attempts === failAt) {
        throw new Error("Storage unavailable");
      }
      setItem(storageKey, value);
    });
    const { entries } = readChatOutboxRecovery(state());
    expect(entries.map((entry) => entry.session)).toEqual([session, separate.session]);
    expect(attempts).toBe(failAt);
    failing.mockRestore();
  } else {
    expect(listStoredChatOutboxes(state())).toEqual([]);
  }
  expect(sessionStorage.getItem(accountStore.key)).toBe(originalAccount);
  if (failAt === 2) {
    expect(readStoredOutboxStore(sessionStorage, sharedStore).recovery).toEqual({ separate });
  } else {
    expect(sessionStorage.getItem(sharedStore.key)).toBe(originalLegacy);
  }
  const { entries } = expectStableRecovery();
  expect(entries.map((item) => item.session)).toEqual([
    { ...session, queue: [{ ...protectedInterrupt, attachmentPayload }, ordinary] },
    separate.session,
  ]);
  expect(
    Object.values(readStoredOutboxStore(sessionStorage, accountStore).recovery).map(
      (item) => item.session,
    ),
  ).toEqual([
    { ...session, queue: [ordinary] },
    { updatedAt: 1, queue: [{ ...protectedInterrupt, attachmentPayload }] },
  ]);
  expect(entries[0]?.id).toBe(transferId);
  expect(readStoredOutboxStore(sessionStorage, sharedStore).recovery).toEqual({ separate });
});

it("refuses conflicting transfer copies without rewriting either archive", () => {
  const entries = [mixed, { ...mixed, session: { ...mixed.session, draft: "Different" } }];
  const stores = [accountStore, sharedStore];
  for (const [index, target] of stores.entries()) {
    writeStoredOutboxStore(sessionStorage, target, {
      ...base,
      recovery: { [transferId]: entries[index]! },
    });
  }
  const saved = () => stores.map((target) => sessionStorage.getItem(target.key));
  const before = saved();
  expect(() => readChatOutboxRecovery(state())).toThrow(/conflicting outbox recovery transfer/i);
  expect(saved()).toEqual(before);
});

it("keeps collision-named archives when separating a captured Interrupt", () => {
  const second = { ...separate, session: { updatedAt: 3, draft: "Second unrelated" } };
  const retained = { "interrupt:archive": separate, "interrupt:interrupt:archive": second };
  writeStoredOutboxStore(sessionStorage, accountStore, {
    ...base,
    recovery: { archive: mixed, ...retained },
  });
  const { entries } = expectStableRecovery();
  expect(entries.map((item) => item.session)).toEqual([
    { ...mixed.session, queue: [protectedInterrupt, ordinary] },
    separate.session,
    second.session,
  ]);
  expect(readStoredOutboxStore(sessionStorage, accountStore).recovery).toMatchObject(retained);
});

it("keeps foreign rows private without claiming shared Interrupts of unknown ownership", () => {
  const foreign = { ...interrupt, id: "foreign", storageScope: originalScope("another-owner") };
  const unknown = { ...interrupt, storageScope: undefined };
  const payload = { key: "other", tabId: "tab", recoveryScope: "another-owner" };
  const hidden = { ...mixed, session: { ...mixed.session, queue: [interrupt, foreign] } };
  const shared = { ...mixed, session: { ...mixed.session, queue: [unknown] } };
  const other = {
    ...mixed,
    session: { updatedAt: 2, queue: [{ ...unknown, attachmentPayload: payload }] },
  };
  writeStoredOutboxStore(sessionStorage, accountStore, {
    ...base,
    recovery: { hidden, separate, other },
  });
  writeStoredOutboxStore(sessionStorage, sharedStore, { ...base, recovery: { shared } });
  const original = sessionStorage.getItem(sharedStore.key);
  const { entries } = expectStableRecovery();
  expect(entries.map((item) => item.session)).toEqual([separate.session, shared.session]);
  expect(sessionStorage.getItem(sharedStore.key)).toBe(original);
  const saved = readStoredOutboxStore(sessionStorage, accountStore).recovery;
  expect(saved.hidden?.session).toEqual({
    ...hidden.session,
    queue: [protectedInterrupt, foreign],
  });
  expect(saved.other).toEqual(other);
});

it.each([
  ["account", accountStore, interrupt],
  ["already protected", accountStore, protectedInterrupt],
  ["legacy archive", sharedStore, interrupt],
] as const)("defers a mixed archive split at the 80-row limit: %s", (_label, target, row) => {
  const archive = { ...mixed, session: { ...mixed.session, queue: [row, ordinary] } };
  const others = Object.fromEntries(
    Array.from({ length: 79 }, (_, i) => [
      "other-" + i,
      { ...mixed, session: { updatedAt: i, draft: "Unrelated " + i } },
    ]),
  );
  writeStoredOutboxStore(sessionStorage, target, { ...base, recovery: { archive, ...others } });
  const original = sessionStorage.getItem(target.key);
  const result = expectStableRecovery();
  expect(result.blocked).toBe(true);
  expect(result.entries).toHaveLength(80);
  expect(result.entries[0]?.session).toEqual(archive.session);
  const elsewhere = { ...state(), sessionKey: key("empty") };
  const choices = readChatOutboxRecovery(elsewhere).entries;
  expect(choices).toHaveLength(81);
  expect(
    choices.find((entry) => entry.session.draft === mixed.session.draft)?.session.queue,
  ).toEqual([ordinary]);
  expect(choices.find((entry) => entry.session.queue?.[0]?.id === row.id)?.session.queue).toEqual([
    row,
  ]);
  expect(sessionStorage.getItem(target.key)).toBe(original);
  const store = readStoredOutboxStore(sessionStorage, target);
  delete store.recovery["other-78"];
  writeStoredOutboxStore(sessionStorage, target, store);
  const resumed = expectStableRecovery();
  expect(resumed.blocked).toBe(false);
  expect(resumed.entries).toHaveLength(79);
  expect(Object.keys(readStoredOutboxStore(sessionStorage, target).recovery)).toHaveLength(80);
  expect(resumed.entries.flatMap((entry) => entry.session.queue ?? [])).toEqual([
    protectedInterrupt,
    ordinary,
  ]);
  expect(
    resumed.entries.filter((entry) => entry.session.draft?.startsWith("Unrelated")),
  ).toHaveLength(78);
});

function rejectGrowth(target: typeof accountStore) {
  const write = sessionStorage.setItem.bind(sessionStorage);
  return vi.spyOn(sessionStorage, "setItem").mockImplementation((storageKey, value) => {
    const limit = sessionStorage.getItem(storageKey)?.length ?? 0;
    if (storageKey === target.key && value.length > limit) {
      throw new DOMException("Storage full", "QuotaExceededError");
    }
    write(storageKey, value);
  });
}

it("keeps one Restore in the original empty chat when a v4 split exceeds quota", () => {
  const route = key("archive");
  const item = { ...interrupt, sessionKey: route, routingSessionKey: route, agentId: "main" };
  const archive = { ...mixed, session: { ...mixed.session, queue: [item, ordinary] } };
  writeStoredOutboxStore(sessionStorage, accountStore, { ...base, recovery: { archive } });
  const original = sessionStorage.getItem(accountStore.key);
  const blocked = rejectGrowth(accountStore);
  const read = (sessionKey: string) => readChatOutboxRecovery({ ...state(), sessionKey }).entries;
  expect(read(route).map((entry) => entry.session)).toEqual([archive.session]);
  expect(read(key("empty")).map((entry) => entry.session.queue)).toEqual([[item], [ordinary]]);
  expect(blocked).toHaveBeenCalledOnce();
  expect(sessionStorage.getItem(accountStore.key)).toBe(original);
});

it("groups recovery only on the selected case-sensitive Interrupt route", () => {
  const route = key("main:thread:$Ab");
  const bucket = route.toLowerCase();
  const row = { ...interrupt, sessionKey: bucket, routingSessionKey: route, agentId: "main" };
  const sourceScopeKey = storedChatOutboxScopeKey({ sessionKey: bucket });
  const archive = { ...mixed, sourceScopeKey, session: { ...mixed.session, queue: [row] } };
  writeStoredOutboxStore(sessionStorage, accountStore, { ...base, recovery: { archive } });
  const choices = (sessionKey: string) =>
    readChatOutboxRecovery({ ...state(), sessionKey }).entries;
  expect(choices(route)).toHaveLength(1);
  expect(choices(bucket)).toMatchObject([
    { session: { draft: mixed.session.draft, queue: [] } },
    { session: { queue: [{ ...row, storageScope: protectedInterrupt.storageScope }] } },
  ]);
  expect(choices(route)).toHaveLength(1);
});

it.each(["resolve agent", "same key"])(
  "commits an ordinary pending queue while another chat's Interrupt stays held (%s)",
  (operation) => {
    const host = {
      ...state(),
      assistantAgentId: "main",
      agentsList: { defaultId: "main", mainKey: "main", scope: "per-sender" },
    };
    const route = operation === "same key" ? key("main:thread:$Ab") : "global";
    const sessionKey = route.toLowerCase();
    const source = storedChatOutboxScopeKey({ sessionKey });
    const destination = storedChatOutboxScopeKey({ sessionKey, agentId: "main" });
    const captured = {
      ...interrupt,
      sessionKey: key("a"),
      routingSessionKey: key("a"),
      agentId: "main",
      sendState: "waiting-idle" as const,
      sendAttempts: 0,
    };
    const message = {
      ...ordinary,
      sessionKey,
      agentId: "main",
      routingSessionKey: route,
      sendRunId: "ordinary-send",
      sendState: "failed" as const,
      sendAttempts: 0,
    };
    const saved = { updatedAt: 1, queue: [captured] };
    const pending = { updatedAt: 2, queue: [message] };
    writeStoredOutboxStore(sessionStorage, accountStore, {
      ...base,
      sessions: { [storedKey("a")]: saved, [source]: { ...pending, awaitingDefaults: true } },
    });
    const writes = rejectGrowth(accountStore);
    const visible = listStoredChatOutboxes(host);
    expect(visible).toMatchObject([
      { sessionKey: key("a"), queue: [{ ...captured, sendState: "held" }] },
      { sessionKey, agentId: "main", queue: [message] },
    ]);
    expect(writes.mock.results.map(({ type }) => type)).toEqual(["throw", "return"]);
    expect(readStoredOutboxStore(sessionStorage, accountStore).sessions).toEqual({
      [storedKey("a")]: saved,
      [destination]: pending,
    });
    expect(listStoredChatOutboxes(host)).toEqual(visible);
  },
);

it("keeps a committed delivery readable beside a blocked move to the same agent", () => {
  const host = {
    ...state(),
    assistantAgentId: "main",
    agentsList: { defaultId: "main", scope: "global" },
  };
  const destination = { sessionKey: "global", agentId: "main" };
  const saved = { ...ordinary, ...destination, sendRunId: "committed-run" };
  const pending = { ...saved, id: "pending", sendRunId: "pending-run" };
  writeStoredOutboxStore(sessionStorage, accountStore, {
    ...base,
    sessions: {
      [storedChatOutboxScopeKey(destination)]: { updatedAt: 1, queue: [saved] },
      [storedChatOutboxScopeKey({ sessionKey: "global" })]: {
        updatedAt: 2,
        awaitingDefaults: true,
        queue: [pending],
      },
    },
  });
  vi.spyOn(sessionStorage, "setItem").mockImplementation(() => {
    throw new DOMException("Storage full", "QuotaExceededError");
  });
  expect(readStoredChatOutboxResult(host, destination, saved.sendRunId)).toMatchObject({
    status: "ready",
    outbox: { queue: [saved] },
  });
  expect(readStoredChatOutboxResult(host, destination, pending.sendRunId)).toEqual({
    status: "unavailable",
  });
  expect(readStoredChatOutboxResult(host, destination, "unrelated-run")).toMatchObject({
    status: "ready",
    outbox: { queue: [saved] },
  });
  expect(readStoredChatOutboxResult(host, { ...destination, agentId: "other" })).toEqual({
    status: "ready",
    outbox: undefined,
  });
});

it.each([true, false])(
  "isolates pending Interrupt tags at quota (ordinary write fits: %s)",
  (fits) => {
    const host = {
      ...state(),
      agentsList: { defaultId: "main", mainKey: "main", scope: "per-sender" },
    };
    const clock = vi.spyOn(performance, "now").mockReturnValue(10);
    const queue = Array.from({ length: 4 }, (_, i) => ({
      ...interrupt,
      id: "capture-" + i,
      sendRunId: "receipt-" + i,
      agentId: "main",
      sessionKey: key("a"),
      routingSessionKey: key("a"),
    }));
    const message = {
      ...ordinary,
      sessionKey: key("b"),
      routingSessionKey: key("b"),
      agentId: "main",
    };
    seedTab({
      a: { awaitingDefaults: true, queue },
      b: { awaitingDefaults: true, queue: [message] },
    });
    const original = sessionStorage.getItem(accountStore.key);
    const writes = rejectGrowth(accountStore);
    if (!fits) {
      writes.mockImplementation(() => {
        throw new DOMException("Storage full", "QuotaExceededError");
      });
      expect(listStoredChatOutboxes(host)).toEqual([]);
      expect(readStoredChatOutboxResult(host, message)).toEqual({ status: "unavailable" });
      expect(readStoredChatOutboxResult(host, queue[0]!)).toEqual({ status: "unavailable" });
      expect(readStoredChatOutboxResult(host, { sessionKey: key("empty") })).toEqual({
        status: "ready",
        outbox: undefined,
      });
      expect(writes).toHaveBeenCalledTimes(2);
      expect(sessionStorage.getItem(accountStore.key)).toBe(original);
      return;
    }
    const visible = listStoredChatOutboxes(host);
    expect(visible).toEqual([{ sessionKey: key("b"), agentId: "main", queue: [message] }]);
    expect(writes.mock.results.map(({ type }) => type)).toEqual(["throw", "return"]);
    const read = () => readStoredOutboxStore(sessionStorage, accountStore).sessions;
    expect(read()).toEqual({
      [storedKey("a")]: { updatedAt: 1, awaitingDefaults: true, queue },
      [storedKey("b")]: { updatedAt: 1, queue: [message] },
    });
    expect(listStoredChatOutboxes(host)).toEqual(visible);
    expect(readStoredChatOutboxResult(host, message)).toEqual({
      status: "ready",
      outbox: visible[0],
    });
    expect(readStoredChatOutboxResult(host, queue[0]!)).toEqual({ status: "unavailable" });
    expect(writes.mock.calls.length).toBeLessThanOrEqual(3);
    writes.mockRestore();
    clock.mockReturnValue(30_010);
    expect(listStoredChatOutboxes(host)).toHaveLength(2);
    expect(read()[storedKey("a")]?.queue).toEqual(
      queue.map((item) =>
        Object.assign({}, item, { storageScope: protectedInterrupt.storageScope }),
      ),
    );
  },
);

it("keeps the queue readable and holds an Interrupt until its v4 protection persists", () => {
  const clock = vi.spyOn(performance, "now").mockReturnValue(10);
  const pending = { ...interrupt, sendState: "waiting-idle" as const, sendAttempts: 0 };
  seedTab({ a: { queue: [pending, ordinary] }, b: { draft: "Other draft" } });
  const original = sessionStorage.getItem(accountStore.key);
  const blocked = rejectGrowth(accountStore);
  expect(listStoredChatOutboxes(state())).toMatchObject([
    { queue: [{ ...pending, sendState: "held" }, ordinary] },
  ]);
  const sidebar = createStoredChatOutboxReader();
  const other = { ...state(), client: { recoveryScope: "other", recoveryScopeReady: true } };
  for (let index = 0; index < 10; index++) {
    expect(listStoredChatOutboxes(state())[0]?.queue[0]?.sendState).toBe("held");
    expect(sidebar.read(state()).total).toBe(2);
    expect(listStoredChatOutboxes(other)).toEqual([]);
    expect(readChatOutboxRecovery(state()).blocked).toBe(true);
  }
  expect(blocked).toHaveBeenCalledOnce();
  expect(sessionStorage.getItem(accountStore.key)).toBe(original);
  clock.mockReturnValue(30_010);
  expect(listStoredChatOutboxes(state())[0]?.queue[0]?.sendState).toBe("held");
  expect(blocked).toHaveBeenCalledTimes(2);
  blocked.mockRestore();
  clock.mockReturnValue(60_010);
  const saved = { ...pending, storageScope: protectedInterrupt.storageScope };
  expect(listStoredChatOutboxes(state())).toMatchObject([{ queue: [saved, ordinary] }]);
  const store = readStoredOutboxStore(sessionStorage, accountStore);
  expect(store.sessions[storedKey("a")]?.queue).toMatchObject([saved, ordinary]);
  expect(store.sessions[storedKey("b")]?.draft).toBe("Other draft");
});

it.each([
  ["account", accountStore, sharedStore],
  ["shared", sharedStore, accountStore],
] as const)("keeps both v4 archives readable when %s protection cannot fit", (_, target, peer) => {
  writeStoredOutboxStore(sessionStorage, target, { ...base, recovery: { archive: mixed } });
  writeStoredOutboxStore(sessionStorage, peer, { ...base, recovery: { separate } });
  const bytes = () => [target, peer].map((store) => sessionStorage.getItem(store.key));
  const original = bytes();
  const clock = vi.spyOn(performance, "now").mockReturnValue(10);
  const blocked = rejectGrowth(target);
  const { entries } = readChatOutboxRecovery(state());
  expect(readChatOutboxRecovery(state()).entries).toEqual(entries);
  expect(entries.map((entry) => entry.session)).toEqual(
    target === accountStore ? [mixed.session, separate.session] : [separate.session, mixed.session],
  );
  expect(blocked).toHaveBeenCalledOnce();
  expect(bytes()).toEqual(original);
  blocked.mockRestore();
  clock.mockReturnValue(30_010);
  expect(expectStableRecovery().entries.flatMap((entry) => entry.session.queue ?? [])).toEqual([
    protectedInterrupt,
    ordinary,
  ]);
});

it.each(["queue", "recovery"])("protects existing Interrupts on upgrade via %s", (first) => {
  const row = interrupt;
  const other = { ...row, id: "other", storageScope: originalScope("another-owner") };
  const target = storageTargetForComposer(state());
  const session = { updatedAt: 1, queue: [row, other] };
  const entry = { sourceScopeKey: storedKey("b"), sourceVersion: 4, session } as const;
  const transfer = "transfer:" + JSON.stringify([owner.recoveryScope, "legacy-recovery:claim"]);
  const claim = { ...entry, session: { ...session, queue: [row] } };
  const legacy = storageTargetForGateway(gatewayUrl);
  const staged = {
    version: 4 as const,
    gatewayOwner: gatewayUrl,
    sessions: {},
    recovery: { [transfer]: claim },
  };
  writeStoredOutboxStore(sessionStorage, legacy, staged);
  writeStoredOutboxStore(sessionStorage, target, {
    version: 4,
    gatewayOwner: gatewayUrl,
    sessions: { [storedKey("a")]: session },
    recovery: { b: entry, [transfer]: claim },
  });
  const write = vi.spyOn(sessionStorage, "setItem");
  const saved = protectedInterrupt;
  const recovered = () => readChatOutboxRecovery(state()).entries;
  if (first === "recovery") {
    expect(recovered()).toMatchObject([{ session: { queue: [saved] } }]);
  }
  expect(listStoredChatOutboxes(state())[0]?.queue).toMatchObject([saved]);
  const read = () => readStoredOutboxStore(sessionStorage, storageTargetForComposer(state()));
  expect(read().sessions[storedKey("a")]?.queue).toMatchObject([saved, other]);
  expect(recovered()).toMatchObject([{ id: transfer, session: { queue: [saved] } }]);
  expect(read().recovery.b?.session.queue).toMatchObject([saved, other]);
  expect(read().recovery[transfer]).toEqual({
    ...claim,
    session: { ...claim.session, queue: [saved] },
  });
  expect(readStoredOutboxStore(sessionStorage, legacy).recovery[transfer]).toBeUndefined();
  expect(write).toHaveBeenCalledTimes(2);
  write.mockClear();
  expect(listStoredChatOutboxes(state())[0]?.queue).toMatchObject([saved]);
  expect(recovered()).toMatchObject([{ id: transfer, session: { queue: [saved] } }]);
  expect(write).not.toHaveBeenCalled();
});

it("scrubs old private failure markers without removing submitted or ordinary recovery", () => {
  const target = storageTargetForComposer(state());
  const privateKey = key("dashboard:incognito-storage-fixture");
  const privateScope = storedChatOutboxScopeKey({ sessionKey: privateKey });
  const ordinaryScope = storedKey("ordinary");
  const submitted = { id: "queued-fixture", text: "submitted fixture", createdAt: 1 };
  const ordinaryMarkers = ["ordinary-hidden", { runId: "ordinary-inline", inline: true }];
  sessionStorage.setItem(
    target.key,
    JSON.stringify({
      version: 4,
      gatewayOwner: gatewayUrl,
      sessions: {
        [privateScope]: {
          updatedAt: 1,
          queue: [{ ...submitted, supersededFailureRunId: "old-private-queue-marker" }],
        },
      },
      recovery: {
        held: {
          sourceVersion: 4,
          sourceScopeKey: ordinaryScope,
          session: {
            updatedAt: 1,
            queue: [
              {
                ...submitted,
                sessionKey: privateKey,
                supersededFailureRunId: "old-private-held-marker",
              },
            ],
          },
        },
      },
      retiredFailureRuns: {
        [privateScope]: ["old-private-hidden", { runId: "old-private-inline", inline: true }],
        [ordinaryScope]: ordinaryMarkers,
      },
    }),
  );
  const store = readStoredOutboxStore(sessionStorage, target);
  expect(store.sessions[privateScope]?.queue).toMatchObject([submitted]);
  expect(store.sessions[privateScope]?.queue?.[0]).not.toHaveProperty("supersededFailureRunId");
  expect(store.retiredFailureRuns).toEqual({ [ordinaryScope]: ordinaryMarkers });
  writeStoredOutboxStore(sessionStorage, target, store);
  const raw = sessionStorage.getItem(target.key);
  expect(raw).not.toContain("old-private-");
  expect(JSON.parse(raw ?? "{}")).toMatchObject({
    sessions: { [privateScope]: { queue: [submitted] } },
    recovery: { held: { session: { queue: [submitted] } } },
    retiredFailureRuns: { [ordinaryScope]: ordinaryMarkers },
  });
});

it("resolves each asked session once and prunes sessions that left the roster", () => {
  seedTab({ a: { draft: "kept input", draftRevision: 10 } });
  const summary = createStoredChatOutboxReader().read(state());
  const resolve = vi.spyOn(sessionKeys, "resolveStoredUiConversationIdentity");
  const scopeKey = vi.spyOn(outboxStore, "storedChatOutboxScopeKey");
  const ask = () => [summary.hasSessionDraft(key("a")), summary.hasSessionDraft(key("b"))];
  expect(ask()).toEqual([true, false]);
  expect(ask()).toEqual([true, false]);
  expect(resolve).toHaveBeenCalledTimes(2);
  summary.retainSessions(new Set([key("b")]));
  expect(ask()).toEqual([true, false]);
  expect(resolve).toHaveBeenCalledTimes(3);
  expect(scopeKey.mock.calls.map(([asked]) => asked.sessionKey)).toEqual([key("a"), key("a")]);
});

it("retires a cached tab summary when the same offline client loses local admission", () => {
  seedTab({ a: { draft: "offline input", draftRevision: 10 } });
  const host = {
    ...state(),
    connected: false,
    client: {
      recoveryScope: "",
      recoveryScopeReady: false,
      offlineRecoveryScope: owner.recoveryScope,
    },
  };
  const reader = createStoredChatOutboxReader();
  expect(reader.read(host).hasSessionDraft(key("a"))).toBe(true);
  host.client.offlineRecoveryScope = "";
  expect(reader.read(host).hasSessionDraft(key("a"))).toBe(false);
});

it.each(["read", "sweep"])("expires attachment-only badges via %s", async (path) => {
  const now = 1_800_000_000_000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  await writeDraft("expired");
  const p = projection();
  await p.load();
  expect(p.has("expired")).toBe(true);
  p.changes.listener.mockClear();

  clock.mockReturnValue(now + 7 * 24 * 60 * 60 * 1_000 + 1);
  if (path === "read") {
    expect(await drafts.readDurableComposerDraft(scope("expired"))).toMatchObject({
      status: "not-found",
    });
  } else {
    await vi.runOnlyPendingTimersAsync();
    await drafts.listDurableChatDraftPresence(owner);
  }
  await Promise.all(p.list.mock.results.map(({ value }) => value));
  expect(p.has("expired")).toBe(false);
  expect(p.changes.listener).toHaveBeenCalledOnce();
});

it.each(["unchanged", "unavailable"])("keeps %s loads silent", async (initialLoad) => {
  if (initialLoad === "unchanged") {
    seedTab({ a: { draft: "tab input", draftRevision: 10 } });
  }
  const p = projection();
  if (initialLoad === "unavailable") {
    p.list.mockResolvedValueOnce({ status: "storage-failed" });
  }
  const initial = p.read();
  await vi.dynamicImportSettled();
  await p.silentLoad(1, initial);
  expect(initial.hasSessionDraft(key("a"))).toBe(initialLoad === "unchanged");

  if (initialLoad === "unchanged") {
    await writeDraft("a");
    await p.silentLoad(2, initial);
  }
  await p.write("b");
  const summary = p.read();
  expect(p.changes.listener).toHaveBeenCalledOnce();
  expect(summary).not.toBe(initial);
  expect(summary.hasSessionDraft(key("b"))).toBe(true);
  if (initialLoad === "unchanged") {
    expect(summary.hasSessionDraft(key("a"))).toBe(true);
  } else {
    unsubscribeAll();
    await writeDraft("c");
    expect(p.list).toHaveBeenCalledTimes(2);
    const reattached = subscribe(p.reader);
    await reattached.changed;
    expect(p.has("c")).toBe(true);
  }
});

it.each(["loaded", "pending"])("drops replaced owners' %s drafts", async (phase) => {
  const pending =
    Promise.withResolvers<Awaited<ReturnType<typeof drafts.listDurableChatDraftPresence>>>();
  const started = Promise.withResolvers<void>();
  if (phase === "loaded") {
    await writeDraft("b");
  }
  const p = projection();
  if (phase === "pending") {
    p.list
      .mockImplementationOnce(() => {
        started.resolve();
        return pending.promise;
      })
      .mockResolvedValue({ status: "ready", presence: new Map() });
  }
  const globalListener = vi.fn();
  cleanups.push(subscribeStoredChatOutboxChanges(globalListener));
  expect(p.has("b")).toBe(false);
  if (phase === "pending") {
    await started.promise;
  } else {
    await p.changes.changed;
    expect(p.has("b")).toBe(true);
    expect(globalListener).not.toHaveBeenCalled();
  }
  p.changes.listener.mockClear();
  p.host.client = { recoveryScope: "principal-b", recoveryScopeReady: true };
  expect(p.has("b")).toBe(false);
  if (phase === "pending") {
    pending.resolve({
      status: "ready",
      presence: new Map([[storedKey("b"), { revision: 10, active: true }]]),
    });
    await pending.promise;
  }
  await p.list.mock.results.at(-1)?.value;
  expect(p.changes.listener).not.toHaveBeenCalled();
  expect(p.has("b")).toBe(false);
  expect(p.read().sessions).toEqual([]);
});

it("merges revision fences and all tab input kinds while excluding Incognito keys", async () => {
  await writeDraft("tab-cleared");
  await writeDraft("durable-retired");
  await writeDraft("dashboard:incognito-durable");
  await drafts.retireDurableComposerDraft(scope("durable-retired"), 10);
  seedTab({
    "tab-cleared": { draftRevision: 11 },
    "durable-retired": { draft: "old tab input", draftRevision: 10 },
    goal: { goalMode: { action: "start" } },
    reply: { replyTarget: { messageId: "message-1", text: "quoted" } },
    "dashboard:incognito-tab": { draft: "private" },
  });
  const p = projection();
  expectDrafts(p.read(), { goal: true, reply: true });
  await p.changes.changed;
  const summary = p.read();
  expectDrafts(summary, {
    "tab-cleared": false,
    "durable-retired": false,
    "dashboard:incognito-durable": false,
    "dashboard:incognito-tab": false,
  });
  expect(summary.sessions.map(({ sessionKey }) => sessionKey)).toEqual(["goal", "reply"].map(key));
});

it("does not open IndexedDB without subscribers or a ready recovery owner", async () => {
  const open = vi.spyOn(indexedDB, "open");
  const list = vi.spyOn(draftReads, "listDurableChatDraftPresence");
  const reader = createStoredChatOutboxReader();
  reader.read(state());
  const other = createStoredChatOutboxReader();
  subscribe(other);
  other.read({ ...state(), client: null });
  other.read({ ...state(), client: { recoveryScope: "pending", recoveryScopeReady: false } });
  await vi.dynamicImportSettled();
  expect(open).not.toHaveBeenCalled();
  const attached = subscribe(reader);
  await vi.dynamicImportSettled();
  expect(list).toHaveBeenCalledOnce();
  await list.mock.results[0]?.value;
  expect(attached.listener).not.toHaveBeenCalled();
});

it.each(["storage-failed", "exception"])("deduplicates %s fallbacks", async (failure) => {
  await writeDraft("b");
  const p = projection();
  const initial = await p.load();
  expect(initial.hasSessionDraft(key("b"))).toBe(true);
  if (failure === "storage-failed") {
    p.list.mockResolvedValue({ status: "storage-failed" });
  } else {
    p.list.mockRejectedValue(new Error("Presence load failed"));
  }
  p.changes.listener.mockClear();
  await p.write("c");
  const fallback = p.read();
  expect(p.changes.listener).toHaveBeenCalledOnce();
  expect(fallback).not.toBe(initial);
  expectDrafts(fallback, { b: false, c: false });

  p.changes.listener.mockClear();
  await writeDraft("d");
  await p.list.mock.results[2]?.value.catch(() => undefined);
  expect(p.changes.listener).not.toHaveBeenCalled();
  expect(p.read()).toBe(fallback);
});

const now = 1_800_000_000_000;
const legacyScope = { ...owner, scopeKey: "global\u0000agent:main" };
const attachment = (text: string, fileName?: string) => ({
  blob: new Blob([text]),
  mimeType: "text/plain",
  ...(fileName ? { fileName } : {}),
});
const textlessDrafts = [
  { name: "attachment", attachments: [attachment("saved", "saved.txt")] },
  { name: "goal", goalMode: { action: "start" as const } },
  { name: "reply", replyTarget: { messageId: "message", text: "quoted" } },
];

function storedRecord(scopeKey: string, overrides: Record<string, unknown> = {}) {
  return {
    ...owner,
    key: JSON.stringify([owner.gatewayOwner, owner.recoveryScope, scopeKey]),
    ownerKey: JSON.stringify([owner.gatewayOwner, owner.recoveryScope]),
    scopeKey,
    revision: 10,
    text: "saved draft",
    attachments: [],
    updatedAt: now,
    writeId: "seed",
    ...overrides,
  };
}

async function seedRecords(...records: unknown[]) {
  const database = await openControlUiDatabase();
  const transaction = database.transaction("composerDrafts", "readwrite");
  const store = transaction.objectStore("composerDrafts");
  for (const record of records) {
    store.put(record);
  }
  await transactionComplete(transaction);
  return database;
}

async function readStoredRecord(recordKey: string) {
  const database = await openControlUiDatabase();
  const transaction = database.transaction("composerDrafts", "readonly");
  const record = await requestResult(transaction.objectStore("composerDrafts").get(recordKey));
  await transactionComplete(transaction);
  return record;
}

describe("durable draft records", () => {
  beforeEach(() => vi.spyOn(Date, "now").mockReturnValue(now));

  describe("durable recovery", () => {
    const legacyRecord = (overrides: Record<string, unknown> = {}) =>
      storedRecord(legacyScope.scopeKey, overrides);
    async function recoveryEntries(count: number) {
      const result = await drafts.prepareDurableComposerRecovery(owner);
      assert(result.status === "ready", "Recovery unavailable");
      expect(result.entries).toHaveLength(count);
      return result.entries;
    }
    const discard = (entry: drafts.DurableComposerRecoveryEntry) =>
      drafts.discardDurableComposerRecovery(owner, entry, () => true);
    it("preserves textless draft metadata and ignores clear fences without deleting them", async () => {
      await seedRecords(
        ...textlessDrafts.map(({ name, ...draft }) =>
          storedRecord("global\u0000agent:" + name, { text: "", ...draft }),
        ),
        legacyRecord({ text: "" }),
      );
      const entries = await recoveryEntries(3);
      for (const entry of entries) {
        expect(entry).toMatchObject({ updatedAt: now, owner });
      }
      expect(entries.find((entry) => entry.attachmentNames.length)?.attachmentNames).toEqual([
        "saved.txt",
      ]);
      expect(entries.find((entry) => entry.goalMode)?.goalMode).toEqual({ action: "start" });
      expect(entries.find((entry) => entry.replyTarget)?.replyTarget).toEqual({
        messageId: "message",
        text: "quoted",
      });
      expect(await drafts.readDurableComposerDraft(legacyScope)).toEqual({
        status: "not-found",
        revision: 10,
        writeId: "seed",
      });
    });

    it("discards attachment bytes behind a higher clear fence and rejects stale writers", async () => {
      await seedRecords(legacyRecord({ attachments: [attachment("private bytes")] }));
      const entry = (await recoveryEntries(1))[0]!;
      expect(await discard(entry)).toEqual({ status: "discarded" });
      expect(await drafts.prepareDurableComposerRecovery(owner)).toEqual({
        status: "ready",
        entries: [],
      });
      const record = await readStoredRecord(legacyRecord().key);
      expect(record).toMatchObject({ text: "", attachments: [] });
      expect(record.revision).toBeGreaterThan(entry.revision);
      expect(
        await drafts.writeDurableComposerDraft(
          legacyScope,
          { revision: 11, text: "stale draft", attachments: [] },
          { expectedRevision: 10, expectedWriteId: "seed", writeId: "stale" },
        ),
      ).toEqual({ status: "conflict" });
      expect(await discard(entry)).toEqual({ status: "conflict" });
    });

    it.each(["owner", "revision", "writeId", "current", "storage"] as const)(
      "preserves recovery when discard is blocked by %s",
      async (change) => {
        await seedRecords(
          legacyRecord(change === "storage" ? { attachments: [attachment("keep bytes")] } : {}),
        );
        const entry = (await recoveryEntries(1))[0]!;
        if (change === "revision" || change === "writeId") {
          await seedRecords(
            legacyRecord(change === "revision" ? { revision: 11 } : { writeId: "replacement" }),
          );
        }
        const before = await drafts.readDurableComposerDraft(legacyScope);
        const write =
          change === "storage"
            ? vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(() => {
                throw new DOMException("blocked", "QuotaExceededError");
              })
            : undefined;
        let currentChecks = 0;
        expect(
          await drafts.discardDurableComposerRecovery(
            change === "owner" ? { ...owner, recoveryScope: "principal-b" } : owner,
            entry,
            () => change !== "current" || ++currentChecks === 1,
          ),
        ).toEqual({ status: change === "storage" ? "storage-failed" : "conflict" });
        write?.mockRestore();
        const retained = await drafts.readDurableComposerDraft(legacyScope);
        expect(retained).toEqual(before);
        if (change === "storage") {
          assert(retained.status === "found", "Missing retained draft");
          expect(await retained.draft.attachments[0]!.blob.text()).toBe("keep bytes");
          expect(retained.draft.revision).toBe(entry.revision);
        }
      },
    );
  });

  describe("durable chat draft presence", () => {
    it("reports every chat draft kind and retirement fence for only the requested owner", async () => {
      const draftInputs = [
        { name: "text", text: "unsent", attachments: [] },
        ...textlessDrafts.map((draft) => Object.assign({ text: "", attachments: [] }, draft)),
      ];
      for (const { name, ...draft } of draftInputs) {
        await writeDraft(name, draft);
        const initial = await draftReads.readInitialChatDraft(draftRecordKey(scope(name)));
        expect(initial).toMatchObject({ status: "found", draft });
      }
      const retired = await drafts.retireDurableComposerDraft(scope("retired"), 10);
      assert(retired.status === "persisted", "Draft retirement failed");
      expect(await draftReads.readInitialChatDraft(draftRecordKey(scope("retired")))).toEqual(
        await drafts.readDurableComposerDraft(scope("retired")),
      );
      await seedRecords(
        storedRecord(scope("other-owner").scopeKey, {
          ownerKey: JSON.stringify([owner.gatewayOwner, "principal-b"]),
          recoveryScope: "principal-b",
        }),
        storedRecord(scope("wrong-gateway").scopeKey, { gatewayOwner: "ws://other.test" }),
        storedRecord(scope("wrong-principal").scopeKey, { recoveryScope: "principal-b" }),
        storedRecord(`questions:v1:${scope("questions").scopeKey}`),
        storedRecord(storedKey("legacy")),
        storedRecord("new-session"),
        storedRecord(scope("invalid").scopeKey, { revision: -1 }),
      );

      expect(await drafts.listDurableChatDraftPresence(owner)).toEqual({
        status: "ready",
        presence: new Map([
          ...draftInputs.map(
            ({ name }) => [storedKey(name), { revision: 10, active: true }] as const,
          ),
          [storedKey("retired"), { revision: retired.revision, active: false }],
        ]),
      });
    });

    it("projects expired drafts as pending clears without writing or reading Blob bytes", async () => {
      const expired = storedRecord(scope("expired").scopeKey, {
        updatedAt: now - 8 * 24 * 60 * 60 * 1_000,
        attachments: [attachment("keep these bytes")],
      });
      await seedRecords(expired);
      const blobText = vi.spyOn(Blob.prototype, "text");
      const blobBytes = vi.spyOn(Blob.prototype, "arrayBuffer");
      const listener = vi.fn();
      cleanups.push(drafts.subscribeDurableComposerDraftChanges(listener));
      expect(await drafts.listDurableChatDraftPresence(owner)).toEqual({
        status: "ready",
        presence: new Map([
          [storedKey("expired"), { revision: Number.MAX_SAFE_INTEGER, active: false }],
        ]),
      });
      expect(blobText).not.toHaveBeenCalled();
      expect(blobBytes).not.toHaveBeenCalled();
      expect(listener).not.toHaveBeenCalled();
      expect(await readStoredRecord(expired.key)).toEqual(expired);
    });

    it("notifies after write and retirement commit, but not after presence reads", async () => {
      const database = await openControlUiDatabase();
      const transaction = database.transaction.bind(database);
      let committed = false;
      vi.spyOn(database, "transaction").mockImplementation((...args) => {
        const current = transaction(...args);
        if (current.mode === "readwrite") {
          committed = false;
          current.addEventListener("complete", () => {
            committed = true;
          });
        }
        return current;
      });
      const notifications: boolean[] = [];
      const unsubscribe = drafts.subscribeDurableComposerDraftChanges(() =>
        notifications.push(committed),
      );
      cleanups.push(unsubscribe);
      await writeDraft("notified", { text: "unsent" });
      expect(notifications).toEqual([true]);
      await drafts.listDurableChatDraftPresence(owner);
      expect(notifications).toEqual([true]);
      await drafts.retireDurableComposerDraft(scope("notified"));
      expect(notifications).toEqual([true, true]);
      unsubscribe();
      await drafts.retireDurableComposerDraft(scope("notified"));
      expect(notifications).toEqual([true, true]);
    });
  });
});
