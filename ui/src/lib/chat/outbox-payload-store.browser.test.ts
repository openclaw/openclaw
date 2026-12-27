import { afterEach, assert, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { server } from "vitest/browser";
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

let legacy: IDBDatabase;
let name: string;
beforeEach(async () => {
  vi.stubGlobal("__OPENCLAW_TEMPORARY_WEBKIT_STORAGE__", server.browser === "webkit");
  name = `outbox-quota:${crypto.randomUUID()}`;
  const open = indexedDB.open.bind(indexedDB);
  vi.spyOn(indexedDB, "open").mockImplementation((target, version) =>
    open(target === "openclaw-control-ui" ? name : target, version),
  );
  const opening = open(name, 2);
  opening.onupgradeneeded = () => {
    opening.result
      .createObjectStore("composerDrafts", { keyPath: "key" })
      .createIndex("ownerKey", "ownerKey");
    opening.result.createObjectStore("outboxPayloads", { keyPath: "key" });
  };
  legacy = await requestResult(opening);
  legacy.onversionchange = () => legacy.close();
  onTestFinished(async () => {
    state.peer?.close();
    state.peer = undefined;
    legacy.close();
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

it("reports a later read abort even when an earlier row exceeds quota", async () => {
  await seed([retainedLimit + 1, 0]);
  const openCursor = Object.getOwnPropertyDescriptor(IDBObjectStore.prototype, "openCursor")
    ?.value as IDBObjectStore["openCursor"];
  vi.spyOn(IDBObjectStore.prototype, "openCursor").mockImplementation(function (
    this: IDBObjectStore,
    ...args
  ) {
    const request = openCursor.apply(this, args);
    request.addEventListener("success", () => {
      if (request.result?.key === "0001") {
        this.transaction.abort();
      }
    });
    return request;
  });
  expect(await writeOutboxPayload(owner, attachment(1))).toEqual({
    status: "failed",
    reason: "unavailable",
  });
  const unchanged = await requestResult(indexedDB.open(name, 2));
  try {
    expect(unchanged.objectStoreNames.contains("outboxPayloadUsage")).toBe(false);
    expect(await count(unchanged)).toBe(2);
  } finally {
    unchanged.close();
  }
});

it("does not report ready when the inserted payload is rolled back", async () => {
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
  expect(await count()).toBe(0);
  expect(await storedTotals()).toEqual({ count: 0, bytes: 0n });
});

async function storedTotals() {
  const database = await openControlUiDatabase();
  return await requestResult(
    database.transaction("outboxPayloadUsage").objectStore("outboxPayloadUsage").get("totals"),
  );
}

it("scans v2 once, closes the old writer and reopens without scanning or losing drafts", async () => {
  await seed([3, 4]);
  const tx = legacy.transaction("composerDrafts", "readwrite");
  const done = transactionComplete(tx);
  const draft = { key: "saved", ownerKey: "owner", text: "keep my draft" };
  tx.objectStore("composerDrafts").add(draft);
  await done;
  const cursor = vi.spyOn(IDBObjectStore.prototype, "openCursor");
  const advances = vi.spyOn(IDBCursor.prototype, "continue");
  const database = await openControlUiDatabase();
  expect(database.version).toBe(3);
  expect(() => legacy.transaction("outboxPayloads")).toThrow();
  await expect(requestResult(indexedDB.open(name, 2))).rejects.toMatchObject({
    name: "VersionError",
  });
  expect(cursor).toHaveBeenCalledOnce();
  expect(advances).toHaveBeenCalledTimes(2);
  database.dispatchEvent(new Event("versionchange"));
  const reopened = await openControlUiDatabase();
  expect(reopened).not.toBe(database);
  expect(
    await requestResult(
      reopened.transaction("composerDrafts").objectStore("composerDrafts").get(draft.key),
    ),
  ).toEqual(draft);
  expect(await storedTotals()).toEqual({ count: 2, bytes: 7n });
  expect(cursor).toHaveBeenCalledOnce();
});

it("admits 100 small payloads without visiting any retained payloads", async () => {
  await openControlUiDatabase();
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

it("removes the exact migrated charge even for malformed or extremely large legacy rows", async () => {
  const tabId = await outboxPayloadTab();
  const mine = { ...owner, tabId };
  await seed([Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, -1, 1], mine);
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
    expect(await writeOutboxPayload(mine, attachment(1))).toEqual({
      status: "failed",
      reason: "unavailable",
    });
    await removeOutboxPayloads([saved.value]);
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
