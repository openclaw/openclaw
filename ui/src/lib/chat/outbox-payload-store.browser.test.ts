import { afterEach, assert, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { server } from "vitest/browser";
import {
  readDurableComposerDraft,
  writeDurableComposerDraft,
} from "./composer-draft-store.runtime.ts";
import {
  openControlUiDatabase,
  requestResult,
  transactionComplete,
} from "./control-ui-database.runtime.ts";
import { readOutboxPayload } from "./outbox-payload-read.runtime.ts";
import {
  outboxPayloadTab,
  removeOutboxPayloads,
  writeOutboxPayload,
} from "./outbox-payload-store.runtime.ts";

const state = vi.hoisted(() => ({ peer: undefined as IDBDatabase | undefined }));
vi.mock("./control-ui-database.runtime.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("./control-ui-database.runtime.ts")>();
  return {
    ...original,
    openControlUiDatabase: () =>
      state.peer ? Promise.resolve(state.peer) : original.openControlUiDatabase(),
  };
});

let name: string;
beforeEach(() => {
  vi.stubGlobal("__OPENCLAW_TEMPORARY_WEBKIT_STORAGE__", server.browser === "webkit");
  name = `outbox-quota:${crypto.randomUUID()}`;
  const open = indexedDB.open.bind(indexedDB);
  vi.spyOn(indexedDB, "open").mockImplementation((target, version) =>
    open(target === "openclaw-control-ui" ? name : target, version),
  );
  onTestFinished(async () => {
    state.peer?.close();
    state.peer = undefined;
    await requestResult(indexedDB.deleteDatabase(name));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const owner = {
  tabId: "tab",
  gatewayOwner: "gateway",
  recoveryScope: "account",
  queueId: "queue",
};
const retainedLimit = 250 * 1024 * 1024;
const attachment = (size: number) => [
  { blob: new Blob([new Uint8Array(size)]), mimeType: "application/octet-stream" },
];

async function seed(charges: unknown[], rowOwner = { ...owner, gatewayOwner: "another gateway" }) {
  const opening = indexedDB.open(name, 2);
  opening.onupgradeneeded = () => {
    opening.result
      .createObjectStore("composerDrafts", { keyPath: "key" })
      .createIndex("ownerKey", "ownerKey");
    opening.result.createObjectStore("outboxPayloads", { keyPath: "key" });
  };
  const legacy = await requestResult(opening);
  legacy.onversionchange = () => legacy.close();
  const transaction = legacy.transaction("outboxPayloads", "readwrite");
  const completed = transactionComplete(transaction);
  charges.forEach((bytes, index) => {
    transaction.objectStore("outboxPayloads").add({
      key: String(index).padStart(4, "0"),
      owner: rowOwner,
      bytes,
      attachments: [],
    });
  });
  await completed;
  return legacy;
}

async function count(database?: IDBDatabase) {
  const db = database ?? (await openControlUiDatabase());
  return await requestResult(
    db.transaction("outboxPayloads").objectStore("outboxPayloads").count(),
  );
}

it.each(server.browser === "webkit" ? [true] : [false, true])(
  "scans without getAll and preserves attachment bytes (temporary storage: %s)",
  async (temporary) => {
    vi.stubGlobal("__OPENCLAW_TEMPORARY_WEBKIT_STORAGE__", temporary);
    await seed([3, 4]);
    vi.spyOn(IDBObjectStore.prototype, "getAll").mockImplementation(() => {
      throw new Error("Quota accounting must not load every payload");
    });
    const cursor = vi.spyOn(IDBObjectStore.prototype, "openCursor");
    const written = await writeOutboxPayload(owner, attachment(4));
    assert(written.status === "ready");
    expect(cursor).toHaveBeenCalledOnce();
    const database = await openControlUiDatabase();
    const stored: unknown = await requestResult(
      database.transaction("outboxPayloads").objectStore("outboxPayloads").get(written.value.key),
    );
    expect(stored).toMatchObject({
      attachments: [{ blob: expect.any(temporary ? ArrayBuffer : Blob) }],
    });
    const read = await readOutboxPayload(owner, written.value);
    assert(read.status === "ready");
    expect(new Uint8Array(await read.value[0]!.blob.arrayBuffer())).toEqual(new Uint8Array(4));
    expect(await count()).toBe(3);
  },
);

it("counts other owners and accepts the exact retained-byte boundary", async () => {
  await seed([retainedLimit - 4]);
  expect((await writeOutboxPayload(owner, attachment(4))).status).toBe("ready");
  expect(await writeOutboxPayload(owner, attachment(1))).toEqual({
    status: "failed",
    reason: "capacity",
  });
  expect(await count()).toBe(2);
});

it.each([-1, Number.NaN, "unknown"])(
  "retains the conservative charge for malformed bytes: %s",
  async (bytes) => {
    await seed([bytes]);
    expect((await writeOutboxPayload(owner, attachment(0))).status).toBe("ready");
    expect(await writeOutboxPayload(owner, attachment(1))).toEqual({
      status: "failed",
      reason: "capacity",
    });
  },
);

it("serializes competing writes at the retained-count boundary", async () => {
  await seed(Array.from({ length: 999 }, () => 0));
  const primary = await openControlUiDatabase();
  const peer = await requestResult(indexedDB.open(name));
  expect(peer).not.toBe(primary);
  const empty = [{ mimeType: "text/plain", blob: new ArrayBuffer(0) }];
  const first = writeOutboxPayload(owner, empty);
  state.peer = peer;
  const results = await Promise.all([
    first,
    writeOutboxPayload({ ...owner, tabId: "another tab" }, empty),
  ]);
  expect(results.map((result) => result.status)).toEqual(["ready", "failed"]);
  expect(results[1]).toEqual({ status: "failed", reason: "capacity" });
  expect(await count()).toBe(1000);
});

it("keeps the per-payload limit and rejects overflow before scanning storage", async () => {
  const limit = 25 * 1024 * 1024;
  expect((await writeOutboxPayload(owner, attachment(limit))).status).toBe("ready");
  const cursor = vi.spyOn(IDBObjectStore.prototype, "openCursor");
  expect(await writeOutboxPayload(owner, attachment(limit + 1))).toEqual({
    status: "failed",
    reason: "capacity",
  });
  expect(cursor).not.toHaveBeenCalled();
  expect(await count()).toBe(1);
});

function abortPayloadScanAt(key: string) {
  const openCursor = Object.getOwnPropertyDescriptor(IDBObjectStore.prototype, "openCursor")
    ?.value as IDBObjectStore["openCursor"];
  return vi.spyOn(IDBObjectStore.prototype, "openCursor").mockImplementation(function (
    this: IDBObjectStore,
    ...args
  ) {
    const request = openCursor.apply(this, args);
    request.addEventListener("success", () => {
      if (this.name === "outboxPayloads" && request.result?.key === key) {
        this.transaction.abort();
      }
    });
    return request;
  });
}

it("reports a later read abort even when an earlier row exceeds quota", async () => {
  await seed([retainedLimit + 1, 0]);
  abortPayloadScanAt("0001");
  expect(await writeOutboxPayload(owner, attachment(1))).toEqual({
    status: "failed",
    reason: "unavailable",
  });
  expect(await count()).toBe(2);
  expect(await storedTotals()).toBe("backfill-pending");
});

it("rolls back the first backfill with an aborted payload insert", async () => {
  await seed([7]);
  const add = Object.getOwnPropertyDescriptor(IDBObjectStore.prototype, "add")
    ?.value as IDBObjectStore["add"];
  vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (
    this: IDBObjectStore,
    ...args
  ) {
    const request = add.apply(this, args);
    if (this.name === "outboxPayloads") {
      request.addEventListener("success", () => this.transaction.abort(), { once: true });
    }
    return request;
  });
  expect(await writeOutboxPayload(owner, attachment(4))).toEqual({
    status: "failed",
    reason: "unavailable",
  });
  expect(await count()).toBe(1);
  expect(await storedTotals()).toBe("backfill-pending");
});

async function storedTotals() {
  const database = await openControlUiDatabase();
  return await requestResult(
    database.transaction("outboxPayloadUsage").objectStore("outboxPayloadUsage").get("totals"),
  );
}

it("keeps a saved draft editable when legacy outbox backfill fails", async () => {
  const legacy = await seed([2]);
  const scope = {
    gatewayOwner: owner.gatewayOwner,
    recoveryScope: owner.recoveryScope,
    scopeKey: "chat:v3:saved",
  };
  const storedFile = async (blob: Blob) => ({
    mimeType: blob.type,
    blob: server.browser === "webkit" ? await blob.arrayBuffer() : blob,
  });
  const draftFile = new Blob(["saved draft bytes"], { type: "text/plain" });
  const queuedFile = new Blob(["queued bytes"], { type: "text/plain" });
  state.peer = legacy;
  expect(
    await writeDurableComposerDraft(
      scope,
      { revision: 1, text: "draft", attachments: [await storedFile(draftFile)] },
      { expectedRevision: 0, writeId: "original" },
    ),
  ).toMatchObject({ status: "persisted" });
  const attachments = [await storedFile(queuedFile)];
  const tx = legacy.transaction("outboxPayloads", "readwrite");
  const done = transactionComplete(tx);
  tx.objectStore("outboxPayloads").add({ key: "0001", owner, bytes: queuedFile.size, attachments });
  await done;
  state.peer = undefined;

  const advance = Object.getOwnPropertyDescriptor(IDBCursor.prototype, "continue")
    ?.value as IDBCursor["continue"];
  let failures = 0;
  const fault = vi.spyOn(IDBCursor.prototype, "continue").mockImplementation(function (
    this: IDBCursor,
    ...args
  ) {
    if (
      this.source instanceof IDBObjectStore &&
      this.source.name === "outboxPayloads" &&
      this.primaryKey === "0001"
    ) {
      failures++;
      throw new Error("Cannot advance legacy outbox cursor");
    }
    advance.apply(this, args);
  });
  const admit = () => writeOutboxPayload(owner, attachment(3));
  expect(await admit()).toEqual({ status: "failed", reason: "unavailable" });
  const restored = await readDurableComposerDraft(scope);
  assert(restored.status === "found", `Saved draft read returned ${restored.status}`);
  expect(restored.draft.text).toBe("draft");
  const blob = restored.draft.attachments[0]!.blob;
  expect(await blob.text()).toBe("saved draft bytes");
  expect(
    await writeDurableComposerDraft(
      scope,
      { revision: 2, text: "edited", attachments: [await storedFile(blob)] },
      {
        expectedRevision: restored.draft.revision,
        expectedWriteId: restored.draft.writeId,
        writeId: "edit",
      },
    ),
  ).toMatchObject({ status: "persisted" });
  const database = await openControlUiDatabase();
  database.dispatchEvent(new Event("versionchange"));
  const edited = await readDurableComposerDraft(scope);
  assert(edited.status === "found");
  expect(edited.draft).toMatchObject({ revision: 2, text: "edited", writeId: "edit" });
  expect(await edited.draft.attachments[0]!.blob.text()).toBe("saved draft bytes");

  const reopened = await openControlUiDatabase();
  expect(reopened).not.toBe(database);
  expect(failures).toBe(1);
  expect(await count(reopened)).toBe(2);
  expect(await storedTotals()).toBe("backfill-pending");
  const usage = reopened.transaction("outboxPayloadUsage").objectStore("outboxPayloadUsage");
  expect(await requestResult(usage.count())).toBe(1);
  fault.mockRestore();
  expect((await admit()).status).toBe("ready");
  expect(await count()).toBe(3);
  expect(await storedTotals()).toEqual({ count: 3, bytes: BigInt(2 + queuedFile.size + 3) });
  const queued = await readOutboxPayload(owner, {
    key: "0001",
    tabId: owner.tabId,
    recoveryScope: owner.recoveryScope,
  });
  assert(queued.status === "ready");
  expect(await queued.value[0]!.blob.text()).toBe("queued bytes");
});

it("closes the v2 writer and commits a single backfill even on capacity refusal", async () => {
  const legacy = await seed([retainedLimit, 0]);
  const cursor = vi.spyOn(IDBObjectStore.prototype, "openCursor");
  const advances = vi.spyOn(IDBCursor.prototype, "continue");
  const database = await openControlUiDatabase();
  expect(database.version).toBe(3);
  expect(() => legacy.transaction("outboxPayloads")).toThrow();
  await expect(requestResult(indexedDB.open(name, 2))).rejects.toMatchObject({
    name: "VersionError",
  });
  expect(cursor).not.toHaveBeenCalled();
  expect(await writeOutboxPayload(owner, attachment(1))).toEqual({
    status: "failed",
    reason: "capacity",
  });
  expect(await storedTotals()).toEqual({ count: 2, bytes: BigInt(retainedLimit) });
  expect(cursor).toHaveBeenCalledOnce();
  expect(advances).toHaveBeenCalledTimes(2);
  database.dispatchEvent(new Event("versionchange"));
  expect(await openControlUiDatabase()).not.toBe(database);
  expect((await writeOutboxPayload(owner, attachment(0))).status).toBe("ready");
  expect(cursor).toHaveBeenCalledOnce();
});

it("admits 100 small payloads without visiting any retained payloads", async () => {
  const store = IDBObjectStore.prototype;
  const scans = [
    vi.spyOn(store, "openCursor"),
    vi.spyOn(store, "openKeyCursor"),
    vi.spyOn(store, "getAll"),
    vi.spyOn(store, "getAllKeys"),
    vi.spyOn(store, "count"),
  ];
  const visits = vi.spyOn(IDBCursor.prototype, "continue");
  const reads = vi.spyOn(store, "get");
  const keyReads = vi.spyOn(store, "getKey");
  const file = attachment(64);
  for (let index = 0; index < 100; index++) {
    expect((await writeOutboxPayload(owner, file)).status).toBe("ready");
  }
  expect({
    scans: scans.reduce((sum, spy) => sum + spy.mock.calls.length, 0),
    retainedVisits: visits.mock.calls.length,
    pointReads: reads.mock.calls.length,
    keyReads: keyReads.mock.calls.length,
  }).toEqual({ scans: 0, retainedVisits: 0, pointReads: 100, keyReads: 0 });
  expect(reads.mock.calls.every(([key]) => key === "totals")).toBe(true);
  expect(await storedTotals()).toEqual({ count: 100, bytes: 6400n });
  expect(await count()).toBe(100);
});

it("releases only committed charges for distinct owned rows across handles", async () => {
  const tabId = await outboxPayloadTab();
  const mine = { ...owner, tabId };
  await seed([retainedLimit - 9]);
  const first = await writeOutboxPayload(mine, attachment(2));
  const second = await writeOutboxPayload(mine, attachment(3));
  assert(first.status === "ready" && second.status === "ready");
  const peer = await requestResult(indexedDB.open(name));
  state.peer = peer;
  const theirs = await writeOutboxPayload({ ...owner, tabId: "peer" }, attachment(4));
  assert(theirs.status === "ready");
  expect(await writeOutboxPayload(mine, attachment(1))).toEqual({
    status: "failed",
    reason: "capacity",
  });
  await removeOutboxPayloads([
    first.value,
    { ...first.value, key: "missing" },
    first.value,
    theirs.value,
    { ...theirs.value, tabId },
    second.value,
  ]);
  state.peer = undefined;
  peer.close();
  expect(await count()).toBe(2);
  expect(await storedTotals()).toEqual({ count: 2, bytes: BigInt(retainedLimit - 5) });
  expect((await writeOutboxPayload(mine, attachment(5))).status).toBe("ready");
  expect(await writeOutboxPayload(mine, attachment(1))).toEqual({
    status: "failed",
    reason: "capacity",
  });
});

it("discards an unreadable owned legacy attachment without loading its value", async () => {
  const mine = { ...owner, tabId: await outboxPayloadTab() };
  await seed([2, 3], mine);
  const database = await openControlUiDatabase();
  const get = IDBObjectStore.prototype.get;
  const unreadable = vi.fn(() => {
    throw new DOMException("Cannot load the attachment", "UnknownError");
  });
  vi.spyOn(IDBObjectStore.prototype, "get").mockImplementation(function (
    this: IDBObjectStore,
    key,
  ) {
    const request = get.call(this, key);
    if (this.name === "outboxPayloads" && key === "0000") {
      Object.defineProperty(request, "result", { get: unreadable });
    }
    return request;
  });

  await removeOutboxPayloads([
    { key: "0000", tabId: mine.tabId, recoveryScope: mine.recoveryScope },
  ]);
  const keys = database.transaction("outboxPayloads").objectStore("outboxPayloads").getAllKeys();
  expect(await requestResult(keys)).toEqual(["0001"]);
  expect(unreadable).not.toHaveBeenCalled();
  expect(await storedTotals()).toBe("backfill-pending");
  expect((await writeOutboxPayload(mine, attachment(1))).status).toBe("ready");
  expect(await storedTotals()).toEqual({ count: 2, bytes: 4n });
});

it("discards an owned legacy payload when an unrelated row blocks backfill", async () => {
  const mine = { ...owner, tabId: await outboxPayloadTab() };
  const owners = [
    mine,
    mine,
    { ...mine, tabId: "other tab" },
    { ...mine, recoveryScope: "other scope" },
  ];
  const ref = (key: string, { tabId, recoveryScope } = mine) => ({ key, tabId, recoveryScope });
  const legacy = await seed([]);
  const tx = legacy.transaction("outboxPayloads", "readwrite");
  const completed = transactionComplete(tx);
  owners.forEach((rowOwner, index) => {
    const bytes = index + 1;
    tx.objectStore("outboxPayloads").add({
      key: String(index),
      owner: rowOwner,
      bytes,
      attachments: [
        { mimeType: "application/octet-stream", blob: new Uint8Array(bytes).fill(bytes).buffer },
      ],
    });
  });
  await completed;
  expect((await readOutboxPayload(mine, ref("0"))).status).toBe("ready");
  const cursor = abortPayloadScanAt("1");
  const admit = () => writeOutboxPayload(mine, attachment(2));
  expect(await admit()).toEqual({ status: "failed", reason: "unavailable" });
  cursor.mockClear();
  const reads = vi.spyOn(IDBObjectStore.prototype, "get");
  await removeOutboxPayloads([ref("0"), ref("missing"), ref("0"), ref("2"), ref("3")]);
  expect(await readOutboxPayload(mine, ref("0"))).toEqual({ status: "failed", reason: "missing" });
  expect(cursor).not.toHaveBeenCalled();
  expect(reads.mock.calls.map(([key]) => key)).not.toContain("1");
  expect(await count()).toBe(3);
  expect(await storedTotals()).toBe("backfill-pending");

  cursor.mockRestore();
  expect((await admit()).status).toBe("ready");
  expect(await storedTotals()).toEqual({ count: 4, bytes: 11n });
  for (const [index, rowOwner] of owners.entries()) {
    if (index === 0) {
      continue;
    }
    const retained = await readOutboxPayload(rowOwner, ref(String(index), rowOwner));
    assert(retained.status === "ready");
    expect(new Uint8Array(await retained.value[0]!.blob.arrayBuffer())).toEqual(
      new Uint8Array(index + 1).fill(index + 1),
    );
  }
});

it("rolls back pending discards if a later requested delete throws", async () => {
  const tabId = await outboxPayloadTab();
  await seed([1, 2], { ...owner, tabId });
  const remove = Object.getOwnPropertyDescriptor(IDBObjectStore.prototype, "delete")
    ?.value as IDBObjectStore["delete"];
  const deletion = vi.spyOn(IDBObjectStore.prototype, "delete").mockImplementation(function (
    this: IDBObjectStore,
    ...args
  ) {
    if (this.name === "outboxPayloads" && args[0] === "0001") {
      throw new Error("Cannot enqueue second delete");
    }
    return remove.apply(this, args);
  });
  await removeOutboxPayloads(
    ["0000", "0001"].map((key) => ({ key, tabId, recoveryScope: owner.recoveryScope })),
  );
  expect(deletion).toHaveBeenCalledWith("0000");
  expect(deletion).toHaveBeenCalledWith("0001");
  expect(await count()).toBe(2);
  expect(await storedTotals()).toBe("backfill-pending");
});

it("removes the exact migrated charge even for malformed or extremely large legacy rows", async () => {
  const tabId = await outboxPayloadTab();
  const mine = { ...owner, tabId };
  await seed([Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, -1, 1, 0], mine);
  expect(await writeOutboxPayload(mine, attachment(0))).toEqual({
    status: "failed",
    reason: "capacity",
  });
  await removeOutboxPayloads([{ key: "0004", tabId, recoveryScope: mine.recoveryScope }]);
  expect(await storedTotals()).toEqual({
    count: 4,
    bytes: 2n * BigInt(Number.MAX_SAFE_INTEGER) + BigInt(retainedLimit) + 1n,
  });
  await removeOutboxPayloads(
    ["0000", "0001", "0002"].map((key) => ({
      key,
      recoveryScope: mine.recoveryScope,
      tabId,
    })),
  );
  expect(await count()).toBe(1);
  expect(await storedTotals()).toEqual({ count: 1, bytes: 1n });
  expect((await writeOutboxPayload(mine, attachment(1))).status).toBe("ready");
});

it("keeps retained payloads when a removal cannot verify a charge", async () => {
  const mine = { ...owner, tabId: await outboxPayloadTab() };
  const first = await writeOutboxPayload(mine, attachment(2));
  const second = await writeOutboxPayload(mine, attachment(3));
  assert(first.status === "ready" && second.status === "ready");
  const database = await openControlUiDatabase();
  const transaction = database.transaction("outboxPayloadUsage", "readwrite");
  const completed = transactionComplete(transaction);
  transaction.objectStore("outboxPayloadUsage").delete([second.value.key]);
  await completed;

  await removeOutboxPayloads([first.value, second.value]);
  expect(await count()).toBe(2);
  expect(await storedTotals()).toEqual({ count: 2, bytes: 5n });
});

it.each([undefined, { count: 1, bytes: -1n }])(
  "refuses invalid accounting without changing existing payloads: %s",
  async (invalid) => {
    const mine = { ...owner, tabId: await outboxPayloadTab() };
    const saved = await writeOutboxPayload(mine, attachment(4));
    assert(saved.status === "ready");
    const database = await openControlUiDatabase();
    const transaction = database.transaction("outboxPayloadUsage", "readwrite");
    const completed = transactionComplete(transaction);
    const usage = transaction.objectStore("outboxPayloadUsage");
    if (invalid === undefined) {
      usage.delete("totals");
    } else {
      usage.put(invalid, "totals");
    }
    await completed;
    const cursor = vi.spyOn(IDBObjectStore.prototype, "openCursor");
    expect(await writeOutboxPayload(mine, attachment(1))).toEqual({
      status: "failed",
      reason: "unavailable",
    });
    await removeOutboxPayloads([saved.value]);
    expect(cursor).not.toHaveBeenCalled();
    expect(await count()).toBe(1);
    expect(await storedTotals()).toEqual(invalid);
  },
);

it("rolls back staged adds and removals when writing totals throws synchronously", async () => {
  const mine = { ...owner, tabId: await outboxPayloadTab() };
  const saved = await writeOutboxPayload(mine, attachment(4));
  assert(saved.status === "ready");
  const put = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(() => {
    throw new Error("Cannot enqueue quota write");
  });
  expect(await writeOutboxPayload(mine, attachment(3))).toEqual({
    status: "failed",
    reason: "unavailable",
  });
  await removeOutboxPayloads([saved.value]);
  expect(await storedTotals()).toEqual({ count: 1, bytes: 4n });
  expect(await count()).toBe(1);
  put.mockRestore();
  await removeOutboxPayloads([saved.value]);
  expect(await storedTotals()).toEqual({ count: 0, bytes: 0n });
  expect(await count()).toBe(0);
});
