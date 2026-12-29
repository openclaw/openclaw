import { afterEach, assert, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { server } from "vitest/browser";
import type { StoredDurableComposerDraft } from "./composer-draft-store-codec.ts";
import {
  discardDurableComposerRecovery,
  listDurableChatDraftPresence,
  prepareDurableComposerRecovery,
  readDurableComposerDraft,
  restoreDurableComposerRecovery,
  subscribeDurableComposerDraftChanges,
  writeDurableComposerDraft,
} from "./composer-draft-store.runtime.ts";
import { requestResult, transactionComplete } from "./control-ui-database.runtime.ts";
import { readChatOutboxRecovery } from "./outbox-recovery.ts";
import { storedChatDraftScopeKey } from "./outbox-store-scope.ts";
import { storageTargetForComposer } from "./outbox-store.ts";

const state = vi.hoisted(() => ({ database: undefined as IDBDatabase | undefined }));
vi.mock("./control-ui-database.runtime.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./control-ui-database.runtime.ts")>()),
  openControlUiDatabase: async () => {
    if (!state.database) {
      throw new Error("Draft fixture database is unavailable");
    }
    return state.database;
  },
}));

const owner = { gatewayOwner: "gateway", recoveryScope: "account" };
const expiry = 8 * 24 * 60 * 60 * 1_000;
const key = (scopeKey: string) =>
  JSON.stringify([owner.gatewayOwner, owner.recoveryScope, scopeKey]);
const record = (
  scopeKey: string,
  overrides: Partial<StoredDurableComposerDraft> = {},
): StoredDurableComposerDraft => ({
  ...owner,
  key: key(scopeKey),
  ownerKey: JSON.stringify([owner.gatewayOwner, owner.recoveryScope]),
  scopeKey,
  revision: 1,
  writeId: "initial",
  updatedAt: Date.now(),
  text: "draft",
  attachments: [],
  ...overrides,
});

async function seed(records: StoredDurableComposerDraft[]) {
  const transaction = state.database!.transaction("composerDrafts", "readwrite");
  const completed = transactionComplete(transaction);
  for (const value of records) {
    transaction.objectStore("composerDrafts").put(value);
  }
  await completed;
}

async function stored(scopeKey: string): Promise<StoredDurableComposerDraft | undefined> {
  return await requestResult(
    state.database!.transaction("composerDrafts").objectStore("composerDrafts").get(key(scopeKey)),
  );
}

beforeEach(async () => {
  const name = `draft-scan:${crypto.randomUUID()}`;
  const opening = indexedDB.open(name, 1);
  opening.addEventListener("upgradeneeded", () => {
    opening.result
      .createObjectStore("composerDrafts", { keyPath: "key" })
      .createIndex("ownerKey", "ownerKey");
  });
  const database = await requestResult(opening);
  state.database = database;
  onTestFinished(async () => {
    state.database = undefined;
    database.close();
    await requestResult(indexedDB.deleteDatabase(name));
  });
  // Observe the real background sweep before installing failure hooks for a foreground scan.
  await seed([record("sweep-sentinel", { text: "", updatedAt: Date.now() - expiry })]);
  await readDurableComposerDraft({ ...owner, scopeKey: "warmup" });
  await expect.poll(() => stored("sweep-sentinel")).toBeUndefined();
});

afterEach(() => vi.restoreAllMocks());

const attachment = (buffer: boolean) => ({
  blob: buffer ? new Uint8Array([1, 2, 3]).buffer : new Blob([new Uint8Array([1, 2, 3])]),
  mimeType: "application/octet-stream",
});
const prohibitBulkReads = () =>
  vi.spyOn(IDBIndex.prototype, "getAll").mockImplementation(() => {
    throw new Error("Draft scans must not materialize all attachment records");
  });

it.each(server.browser === "webkit" ? [true] : [false, true])(
  "projects presence without bulk payload reads (buffer: %s)",
  async (buffer) => {
    await seed([
      record("chat:v3:attachment", { text: "", attachments: [attachment(buffer)] }),
      record("chat:v3:bad", { revision: -1 }),
      record("chat:v3:empty", { revision: 2, text: "" }),
      record("chat:v3:expired", { updatedAt: Date.now() - expiry }),
      record("questions:v1:hidden"),
      record("chat:v3:foreign", { ownerKey: "another owner", gatewayOwner: "another gateway" }),
      record("chat:v3:wrong-gateway", { gatewayOwner: "another gateway" }),
      record("chat:v3:wrong-account", { recoveryScope: "another account" }),
    ]);
    prohibitBulkReads();
    const result = await listDurableChatDraftPresence(owner);
    expect(result).toEqual({
      status: "ready",
      presence: new Map([
        ["attachment", { revision: 1, active: true }],
        ["empty", { revision: 2, active: false }],
        ["expired", { revision: Number.MAX_SAFE_INTEGER, active: false }],
      ]),
    });
    expect(await stored("chat:v3:bad")).toMatchObject({ revision: -1, text: "draft" });
    const restored = await readDurableComposerDraft({ ...owner, scopeKey: "chat:v3:attachment" });
    expect(restored.status).toBe("found");
    if (restored.status === "found") {
      expect(new Uint8Array(await restored.draft.attachments[0]!.blob.arrayBuffer())).toEqual(
        new Uint8Array([1, 2, 3]),
      );
    }
  },
);

it.each(server.browser === "webkit" ? [true] : [false, true])(
  "prunes in index order with compact candidates (buffer: %s)",
  async (buffer) => {
    const now = Date.now();
    const scopes = Array.from(
      { length: 22 },
      (_, index) => `chat:v3:${String(index).padStart(2, "0")}`,
    );
    await seed([
      ...scopes.map((scope) =>
        record(scope, {
          updatedAt: now - 1_000,
          attachments: [attachment(buffer)],
          pendingDictationIds: ["recording"],
        }),
      ),
      record("chat:v3:01a", { revision: -1 }),
      record("legacy\u0000agent:main", {
        attachments: [attachment(buffer)],
        updatedAt: now - expiry,
      }),
      record("expired-active", { updatedAt: now - expiry, pendingDictationIds: ["expired"] }),
      record("expired-empty", { text: "", updatedAt: now - expiry }),
      record("foreign", { ownerKey: "another owner", gatewayOwner: "another gateway" }),
    ]);
    prohibitBulkReads();
    expect(
      await writeDurableComposerDraft(
        { ...owner, scopeKey: "chat:v3:99" },
        { revision: 1, text: "new", attachments: [] },
        { expectedRevision: 0, writeId: "new" },
      ),
    ).toMatchObject({ status: "persisted" });
    const rows = await Promise.all(scopes.map(stored));
    expect(rows.filter((row) => row?.text === "draft").map((row) => row?.scopeKey)).toEqual(
      scopes.slice(0, 19),
    );
    for (const row of rows.slice(19)) {
      expect(row).toMatchObject({ text: "", attachments: [], pendingDictationIds: ["recording"] });
      expect(row!.revision).toBeGreaterThan(1);
    }
    expect(await stored("chat:v3:99")).toMatchObject({ text: "new" });
    expect(await stored("chat:v3:01a")).toMatchObject({ revision: -1, text: "draft" });
    expect(await stored("legacy\u0000agent:main")).toMatchObject({ text: "draft" });
    expect(await stored("foreign")).toMatchObject({ text: "draft" });
    expect(await stored("expired-active")).toMatchObject({ text: "", attachments: [] });
    expect((await stored("expired-active"))?.pendingDictationIds).toBeUndefined();
    expect(await stored("expired-empty")).toBeUndefined();
    expect(
      await writeDurableComposerDraft(
        { ...owner, scopeKey: scopes[19]! },
        { revision: 2, text: "stale", attachments: [] },
        { expectedRevision: 1, writeId: "stale" },
      ),
    ).toEqual({ status: "conflict" });
  },
);

it.each(["abort", "continue throw"])(
  "rolls back a partially pruned write on %s",
  async (failure) => {
    const expired = record("chat:v3:00", { updatedAt: Date.now() - expiry });
    await seed([expired, record("chat:v3:01")]);
    const notify = vi.fn();
    onTestFinished(subscribeDurableComposerDraftChanges(notify));
    if (failure === "abort") {
      const openCursor = Object.getOwnPropertyDescriptor(IDBIndex.prototype, "openCursor")
        ?.value as IDBIndex["openCursor"];
      vi.spyOn(IDBIndex.prototype, "openCursor").mockImplementation(function (
        this: IDBIndex,
        ...args
      ) {
        const request = openCursor.apply(this, args);
        request.addEventListener("success", () => {
          if (request.result?.primaryKey === key("chat:v3:01")) {
            this.objectStore.transaction.abort();
          }
        });
        return request;
      });
    } else {
      const advance = Object.getOwnPropertyDescriptor(IDBCursor.prototype, "continue")
        ?.value as IDBCursor["continue"];
      vi.spyOn(IDBCursor.prototype, "continue").mockImplementation(function (
        this: IDBCursor,
        ...args
      ) {
        if (this.primaryKey === key("chat:v3:00")) {
          throw new DOMException("Injected cursor failure", "InvalidStateError");
        }
        return advance.apply(this, args);
      });
    }
    expect(
      await writeDurableComposerDraft(
        { ...owner, scopeKey: "chat:v3:99" },
        { revision: 1, text: "new", attachments: [] },
        { expectedRevision: 0, writeId: "new" },
      ),
    ).toEqual({ status: "storage-failed" });
    expect(await stored("chat:v3:00")).toEqual(expired);
    expect(await stored("chat:v3:99")).toBeUndefined();
    expect(notify).not.toHaveBeenCalled();
  },
);

it("does not return partial presence after a cursor transaction abort", async () => {
  await seed([record("chat:v3:00"), record("chat:v3:01")]);
  const openCursor = Object.getOwnPropertyDescriptor(IDBIndex.prototype, "openCursor")
    ?.value as IDBIndex["openCursor"];
  vi.spyOn(IDBIndex.prototype, "openCursor").mockImplementation(function (this: IDBIndex, ...args) {
    const request = openCursor.apply(this, args);
    request.addEventListener("success", () => {
      if (request.result?.primaryKey === key("chat:v3:01")) {
        this.objectStore.transaction.abort();
      }
    });
    return request;
  });
  expect(await listDurableChatDraftPresence(owner)).toEqual({ status: "storage-failed" });
});

const firstLegacyScope = "agent:work:first\u0000agent:work";
const secondLegacyScope = "agent:work:second\u0000agent:work";
const recoveredScope = (scopeKey: string) => `chat:v3:${scopeKey}`;

it.each(server.browser === "webkit" ? [true] : [false, true])(
  "recovers ordered drafts without bulk payload reads (buffer: %s)",
  async (buffer) => {
    const first = record(firstLegacyScope, {
      text: "first draft",
      revision: 3,
      writeId: "first",
      attachments: [attachment(buffer)],
    });
    const second = record(secondLegacyScope, {
      text: "",
      revision: 5,
      writeId: "second",
      attachments: [attachment(buffer)],
    });
    const ambiguous = record("global\u0000agent:work");
    await seed([
      second,
      ambiguous,
      ...Array.from({ length: 19 }, (_, index) =>
        record(`chat:v3:existing-${index}`, { attachments: [attachment(buffer)] }),
      ),
      first,
    ]);
    prohibitBulkReads();
    const result = await prepareDurableComposerRecovery(owner);
    assert(result.status === "ready");
    expect(result.entries.map((entry) => entry.scopeKey)).toEqual([
      second.scopeKey,
      ambiguous.scopeKey,
    ]);
    expect(result.entries[0]).toMatchObject({
      revision: second.revision,
      writeId: second.writeId,
      text: "",
      attachmentNames: ["application/octet-stream"],
    });
    const migrated = await readDurableComposerDraft({
      ...owner,
      scopeKey: recoveredScope(first.scopeKey),
    });
    assert(migrated.status === "found");
    expect(migrated.draft).toMatchObject({
      revision: first.revision,
      writeId: first.writeId,
      text: first.text,
    });
    expect(new Uint8Array(await migrated.draft.attachments[0]!.blob.arrayBuffer())).toEqual(
      new Uint8Array([1, 2, 3]),
    );
    expect(await stored(first.scopeKey)).toMatchObject({ text: "", attachments: [] });
    expect(await stored(second.scopeKey)).toEqual(second);
    expect(await prepareDurableComposerRecovery(owner)).toEqual(result);
  },
);

it("requires confirmation before restoring a case-folded Matrix file into either thread", async () => {
  const legacy = "chat:v3:agent:main:main:thread:$ab\u0000agent:main";
  const original = record(legacy, { text: "", attachments: [attachment(true)] });
  const destination = {
    ...owner,
    scopeKey: `chat:v3:${storedChatDraftScopeKey({ sessionKey: "agent:main:main:thread:$Ab" })}`,
  };
  await seed([original]);
  const result = await prepareDurableComposerRecovery(owner);
  assert(result.status === "ready");
  expect(result.entries.map((entry) => entry.scopeKey)).toEqual([legacy]);
  expect(await prepareDurableComposerRecovery(owner)).toEqual(result);
  expect(await listDurableChatDraftPresence(owner)).toEqual({
    status: "ready",
    presence: new Map(),
  });
  const restore = (current: boolean) =>
    restoreDurableComposerRecovery(destination, result.entries[0]!, 0, undefined, () => current, 0);
  expect((await restore(false)).status).toBe("conflict");
  const otherOwner = { ...result.entries[0]!, owner: { ...owner, recoveryScope: "other" } };
  expect(
    (await restoreDurableComposerRecovery(destination, otherOwner, 0, undefined, () => true, 0))
      .status,
  ).toBe("conflict");
  vi.spyOn(IDBObjectStore.prototype, "put").mockImplementationOnce(() => {
    throw new DOMException("Full", "QuotaExceededError");
  });
  expect((await restore(true)).status).toBe("storage-failed");
  expect(await stored(legacy)).toEqual(original);
  expect((await restore(true)).status).toBe("persisted");
  expect((await stored(destination.scopeKey))?.attachments).toEqual(original.attachments);
  expect(await prepareDurableComposerRecovery(owner)).toEqual({ status: "ready", entries: [] });
});

it.each([
  { text: "Updated caption", version: "file", keep: true },
  { text: "", version: "file", keep: true },
  { text: "Updated caption", version: "removed", keep: false },
  { text: "Updated caption", version: undefined, keep: false },
  { text: "", version: "removed", keep: false },
  { text: "", version: "text-only", keep: false },
])("reconciles an interrupted Matrix edit ($version, '$text')", async ({ text, version, keep }) => {
  const source = "agent:main:main:thread:$ab\u0000agent:main";
  const legacy = `chat:v3:${source}`;
  const original = record(legacy, {
    attachments: version === "text-only" ? [] : [attachment(true)],
    writeId: "file",
    attachmentVersion: text ? "file" : undefined,
  });
  await seed([original]);
  const tab = {
    draft: text,
    draftRevision: 2,
    draftAttachmentVersion: version === "text-only" ? "file" : version,
    updatedAt: Date.now(),
  };
  const context = { folded: new Map([[source, tab]]), isCurrent: () => true };
  await prepareDurableComposerRecovery(owner, { ...context, isCurrent: () => false });
  expect(await stored(legacy)).toEqual(original);
  const first = await prepareDurableComposerRecovery(owner, context);
  assert(first.status === "ready");
  expect(await prepareDurableComposerRecovery(owner, context)).toEqual(first);
  if (!keep) {
    expect(first.entries).toEqual([]);
    expect(await stored(legacy)).toMatchObject({ attachments: [], text: "" });
    return;
  }
  expect(first.entries).toMatchObject([{ text, revision: 2 }]);
  expect(await stored(legacy)).toMatchObject({ attachmentVersion: "file" });
  if (text) {
    expect(first.mirrored).toEqual(new Set([legacy]));
  }
  const destination = {
    ...owner,
    scopeKey: `chat:v3:${storedChatDraftScopeKey({ sessionKey: "agent:main:main:thread:$Ab" })}`,
  };
  const restored = await restoreDurableComposerRecovery(
    destination,
    first.entries[0]!,
    0,
    undefined,
    () => true,
    0,
  );
  expect(restored.status).toBe("persisted");
  expect(await stored(destination.scopeKey)).toMatchObject({
    text,
    attachments: original.attachments,
  });
});

it("keeps only the newer Matrix replacement without merging independent edits", async () => {
  const source = "agent:main:main:thread:$ab\u0000agent:main";
  const legacy = `chat:v3:${source}`;
  const latest = record(legacy, {
    revision: 2,
    text: "Latest caption",
    attachmentVersion: "replacement",
    attachments: [attachment(true)],
  });
  await seed([latest]);
  const prepare = (draftRevision: number, draft: string, draftAttachmentVersion: string) =>
    prepareDurableComposerRecovery(owner, {
      folded: new Map([[source, { draftRevision, draft, draftAttachmentVersion, updatedAt: 1 }]]),
      isCurrent: () => true,
    });
  const first = await prepare(1, "Old caption", "old");
  assert(first.status === "ready");
  expect(first.mirrored).toEqual(new Set([legacy]));
  expect(first.entries).toMatchObject([{ text: latest.text, revision: 2 }]);
  const independent = { status: "ready", entries: first.entries };
  expect(await prepare(2, latest.text, "old")).toEqual(independent);
  expect(await prepare(2, "Old caption", "replacement")).toEqual(independent);
  const destination = {
    ...owner,
    scopeKey: `chat:v3:${storedChatDraftScopeKey({ sessionKey: "agent:main:main:thread:$Ab" })}`,
  };
  const restored = await restoreDurableComposerRecovery(
    destination,
    first.entries[0]!,
    0,
    undefined,
    () => true,
    0,
  );
  expect(restored.status).toBe("persisted");
  expect(await stored(destination.scopeKey)).toMatchObject({
    text: latest.text,
    attachments: latest.attachments,
  });
  const consumed = { status: "ready", entries: [] };
  expect(await prepare(2, "Old caption", "replacement")).toEqual(consumed);
  await seed([latest]);
  expect(await discardDurableComposerRecovery(owner, first.entries[0]!, () => true)).toEqual({
    status: "discarded",
  });
  expect(await prepare(2, latest.text, "old")).toEqual(consumed);
});

it("honors a newer revision-only Matrix retirement after a failed write", async () => {
  const source = "agent:main:main:thread:$ab\u0000agent:main";
  const original = record(`chat:v3:${source}`, { attachments: [attachment(true)] });
  await seed([original]);
  const marker = { draftRevision: 1, updatedAt: 2 };
  const prepare = (current = true) =>
    prepareDurableComposerRecovery(owner, {
      folded: new Map([[source, marker]]),
      isCurrent: () => current,
    });
  expect(await prepare()).toMatchObject({ status: "ready", entries: [{ text: original.text }] });
  marker.draftRevision = 2;
  await prepare(false);
  expect(await stored(original.scopeKey)).toEqual(original);
  vi.spyOn(IDBObjectStore.prototype, "put").mockImplementationOnce(() => {
    throw new DOMException("Full", "QuotaExceededError");
  });
  expect(await prepare()).toEqual({ status: "storage-failed" });
  expect(await stored(original.scopeKey)).toEqual(original);
  expect(await prepare()).toEqual({ status: "ready", entries: [] });
  expect(await prepare()).toEqual({ status: "ready", entries: [] });
  expect(await stored(original.scopeKey)).toMatchObject({ revision: 2, text: "", attachments: [] });
});

it("keeps a held Matrix message when a newer tab revision retires an old file", async () => {
  const host = {
    settings: { gatewayUrl: owner.gatewayOwner },
    client: { recoveryScope: owner.recoveryScope, recoveryScopeReady: true },
  };
  const sessionKey = "agent:main:matrix:direct:@alice:example.org:thread:$ab";
  const source = sessionKey + "\u0000agent:main";
  const original = record("chat:v3:" + source, { text: "", attachments: [attachment(true)] });
  const storageKey = storageTargetForComposer(host).key;
  const queue = [
    { id: "held", text: "pending", createdAt: 1, sendState: "held", sendRunId: "original" },
  ];
  const sessions = { [source]: { draftRevision: 2, updatedAt: 2, queue } };
  const raw = JSON.stringify({
    version: 4,
    gatewayOwner: owner.gatewayOwner,
    sessions,
    recovery: {},
  });
  sessionStorage.setItem(storageKey, raw);
  onTestFinished(() => sessionStorage.removeItem(storageKey));
  const prepare = () =>
    prepareDurableComposerRecovery(owner, {
      folded: readChatOutboxRecovery(host).folded ?? new Map(),
      isCurrent: () => true,
    });
  for (const revision of [3, 2]) {
    await seed([{ ...original, revision }]);
    expect(await prepare()).toMatchObject({ status: "ready", entries: [{ revision }] });
  }
  await seed([original]);
  expect(await prepare()).toEqual({ status: "ready", entries: [] });
  expect(await prepare()).toEqual({ status: "ready", entries: [] });
  expect(await stored(original.scopeKey)).toMatchObject({ revision: 2, attachments: [] });
  expect(sessionStorage.getItem(storageKey)).toBe(raw);
});

it("retires only older Matrix tab text after a clear reached IndexedDB alone", async () => {
  const source = "agent:main:main:thread:$ab\u0000agent:main";
  const cleared = record(`chat:v3:${source}`, { revision: 2, text: "", attachmentVersion: "file" });
  await seed([cleared]);
  const tab = { draft: "Tab text", draftRevision: 1, draftAttachmentVersion: "file", updatedAt: 1 };
  const context = { folded: new Map([[source, tab]]), isCurrent: () => true };
  const result = await prepareDurableComposerRecovery(owner, context);
  expect(result).toEqual({ status: "ready", entries: [], mirrored: new Set([cleared.scopeKey]) });
  expect(await prepareDurableComposerRecovery(owner, context)).toEqual(result);
  tab.draftRevision = 3;
  expect(await prepareDurableComposerRecovery(owner, context)).toEqual({
    status: "ready",
    entries: [],
  });
  expect(await stored(cleared.scopeKey)).toEqual(cleared);
});

it("leaves a folded file in place while its tab draft has no recovery slot", async () => {
  const source = "agent:main:main:thread:$ab\u0000agent:main";
  const original = record(`chat:v3:${source}`, { attachments: [attachment(true)] });
  await seed([original]);
  const result = await prepareDurableComposerRecovery(owner, {
    folded: new Map([[source, "deferred"]]),
    isCurrent: () => true,
  });
  expect(result).toEqual({ status: "ready", entries: [] });
  expect(await stored(original.scopeKey)).toEqual(original);
});

it("counts every active draft before migrating earlier legacy keys", async () => {
  const legacy = record(firstLegacyScope);
  const question = record("questions:v1:active");
  const expiredComment = record("comments:v1:active", { updatedAt: Date.now() - expiry });
  await seed([
    legacy,
    ...Array.from({ length: 18 }, (_, index) => record(`chat:v3:active-${index}`)),
    question,
    expiredComment,
  ]);
  prohibitBulkReads();
  const result = await prepareDurableComposerRecovery(owner);
  assert(result.status === "ready");
  expect(result.entries.map((entry) => entry.scopeKey)).toEqual([legacy.scopeKey]);
  expect(await stored(recoveredScope(legacy.scopeKey))).toBeUndefined();
  expect(await stored(legacy.scopeKey)).toEqual(legacy);
  expect(await stored(question.scopeKey)).toEqual(question);
  expect(await stored(expiredComment.scopeKey)).toEqual(expiredComment);
});

it("rolls back earlier recovered drafts when a later transfer fails", async () => {
  const first = record(firstLegacyScope);
  const second = record(secondLegacyScope);
  await seed([first, second]);
  const notify = vi.fn();
  onTestFinished(subscribeDurableComposerDraftChanges(notify));
  const put = Object.getOwnPropertyDescriptor(IDBObjectStore.prototype, "put")
    ?.value as IDBObjectStore["put"];
  const attemptedDestinations: string[] = [];
  vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
    this: IDBObjectStore,
    value,
    ...args
  ) {
    const draft = value as StoredDurableComposerDraft;
    if (draft.scopeKey.startsWith("chat:v3:")) {
      attemptedDestinations.push(draft.scopeKey);
    }
    if (draft.scopeKey === second.scopeKey && draft.text === "") {
      throw new DOMException("Injected transfer failure", "QuotaExceededError");
    }
    return put.call(this, value, ...args);
  });
  expect(await prepareDurableComposerRecovery(owner)).toEqual({ status: "storage-failed" });
  expect(attemptedDestinations).toEqual([
    recoveredScope(first.scopeKey),
    recoveredScope(second.scopeKey),
  ]);
  expect(await stored(first.scopeKey)).toEqual(first);
  expect(await stored(second.scopeKey)).toEqual(second);
  expect(await stored(recoveredScope(first.scopeKey))).toBeUndefined();
  expect(await stored(recoveredScope(second.scopeKey))).toBeUndefined();
  expect(notify).not.toHaveBeenCalled();
});

it("notifies after committing a legacy draft retired by a newer destination", async () => {
  const legacy = record(firstLegacyScope, { revision: 5 });
  const destination = record(recoveredScope(legacy.scopeKey), {
    revision: 6,
    text: "",
    writeId: "newer-clear",
  });
  await seed([legacy, destination]);
  let committed = false;
  const transaction = Object.getOwnPropertyDescriptor(IDBDatabase.prototype, "transaction")
    ?.value as IDBDatabase["transaction"];
  vi.spyOn(state.database!, "transaction").mockImplementation(function (
    this: IDBDatabase,
    ...args
  ) {
    const current = transaction.apply(this, args);
    if (current.mode === "readwrite") {
      committed = false;
      current.addEventListener("complete", () => {
        committed = true;
      });
    }
    return current;
  });
  const notifications: Array<{
    committed: boolean;
    record: Promise<StoredDurableComposerDraft | undefined>;
  }> = [];
  onTestFinished(
    subscribeDurableComposerDraftChanges(() => {
      notifications.push({ committed, record: stored(legacy.scopeKey) });
    }),
  );
  expect(await prepareDurableComposerRecovery(owner)).toEqual({ status: "ready", entries: [] });
  expect(notifications).toHaveLength(1);
  expect(notifications[0]!.committed).toBe(true);
  expect(await notifications[0]!.record).toMatchObject({ text: "", attachments: [] });
  expect(await stored(destination.scopeKey)).toEqual(destination);
  expect(await prepareDurableComposerRecovery(owner)).toEqual({ status: "ready", entries: [] });
  expect(notifications).toHaveLength(1);
});
