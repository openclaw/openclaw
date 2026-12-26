import { afterEach, assert, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { server } from "vitest/browser";
import {
  openControlUiDatabase,
  requestResult,
  transactionComplete,
} from "./control-ui-database.runtime.ts";
import { readOutboxPayload } from "./outbox-payload-read.runtime.ts";
import { writeOutboxPayload } from "./outbox-payload-store.runtime.ts";

const state = vi.hoisted(() => ({ database: undefined as IDBDatabase | undefined }));
vi.mock("./control-ui-database.runtime.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./control-ui-database.runtime.ts")>()),
  openControlUiDatabase: async () => {
    if (!state.database) {
      throw new Error("Outbox test database is unavailable");
    }
    return state.database;
  },
}));

beforeEach(async () => {
  vi.stubGlobal("__OPENCLAW_TEMPORARY_WEBKIT_STORAGE__", server.browser === "webkit");
  const name = `outbox-quota:${crypto.randomUUID()}`;
  const opening = indexedDB.open(name, 1);
  opening.addEventListener("upgradeneeded", () => {
    opening.result.createObjectStore("outboxPayloads", { keyPath: "key" });
  });
  const database = await requestResult(opening);
  state.database = database;
  onTestFinished(async () => {
    state.database = undefined;
    database.close();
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

async function seed(charges: unknown[]) {
  const database = await openControlUiDatabase();
  const transaction = database.transaction("outboxPayloads", "readwrite");
  const completed = transactionComplete(transaction);
  charges.forEach((bytes, index) => {
    transaction.objectStore("outboxPayloads").add({
      key: String(index).padStart(4, "0"),
      owner: { ...owner, gatewayOwner: "another gateway" },
      bytes,
      attachments: [],
    });
  });
  await completed;
}

async function count() {
  const database = await openControlUiDatabase();
  return await requestResult(
    database.transaction("outboxPayloads").objectStore("outboxPayloads").count(),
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
  const results = await Promise.all([
    writeOutboxPayload(owner, attachment(0)),
    writeOutboxPayload({ ...owner, tabId: "another tab" }, attachment(0)),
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
  expect(await count()).toBe(2);
});

it("does not report ready when the inserted payload is rolled back", async () => {
  const add = Object.getOwnPropertyDescriptor(IDBObjectStore.prototype, "add")
    ?.value as IDBObjectStore["add"];
  vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (
    this: IDBObjectStore,
    ...args
  ) {
    const request = add.apply(this, args);
    request.addEventListener("success", () => this.transaction.abort(), { once: true });
    return request;
  });
  expect(await writeOutboxPayload(owner, attachment(4))).toEqual({
    status: "failed",
    reason: "unavailable",
  });
  expect(await count()).toBe(0);
});
