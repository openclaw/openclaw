import { forceCloseDatabase, IDBFactory } from "fake-indexeddb";
import { afterEach, expect, it, vi } from "vitest";
import {
  openControlUiDatabase,
  openOpeningOutboxDatabase,
  requestResult,
} from "./control-ui-database.runtime.ts";

afterEach(() => vi.unstubAllGlobals());

it("keeps new draft and attachment storage openable by stock v2", async () => {
  const factory = new IDBFactory();
  vi.stubGlobal("indexedDB", factory);
  const opening = await openOpeningOutboxDatabase();
  expect(opening.name).toBe("openclaw-control-ui-opening");
  expect(Array.from(opening.objectStoreNames)).toEqual(["openingBindings", "openingOutbox"]);
  const stock = await requestResult(factory.open("openclaw-control-ui", 2));
  expect(Array.from(stock.objectStoreNames)).toEqual(["composerDrafts", "outboxPayloads"]);
  stock.close();
  forceCloseDatabase(opening);
  const base = await openControlUiDatabase();
  forceCloseDatabase(base);
});

it("reopens existing v4 storage without changing its schema or losing data", async () => {
  const factory = new IDBFactory();
  vi.stubGlobal("indexedDB", factory);
  const request = factory.open("openclaw-control-ui", 4);
  request.onupgradeneeded = () => {
    request.result.createObjectStore("outboxPayloads", { keyPath: "key" });
    const drafts = request.result.createObjectStore("composerDrafts", { keyPath: "key" });
    drafts.createIndex("ownerKey", "ownerKey");
    drafts.put({ key: "draft", text: "saved" });
    request.result.createObjectStore("openingOutbox", { keyPath: "key" });
    request.result.createObjectStore("openingBindings", { keyPath: "key" });
  };
  (await requestResult(request)).close();

  const database = await openControlUiDatabase();
  expect(database.version).toBe(4);
  expect(await openOpeningOutboxDatabase()).toBe(database);
  expect(
    await requestResult(
      database.transaction("composerDrafts").objectStore("composerDrafts").get("draft"),
    ),
  ).toEqual({ key: "draft", text: "saved" });
  forceCloseDatabase(database);
});

it("rejects an incompatible higher schema without mutating it", async () => {
  const factory = new IDBFactory();
  vi.stubGlobal("indexedDB", factory);
  const request = factory.open("openclaw-control-ui", 5);
  request.onupgradeneeded = () => request.result.createObjectStore("unknown");
  const existing = await requestResult(request);
  await expect(openControlUiDatabase()).rejects.toThrow("missing required stores");
  expect(Array.from(existing.objectStoreNames)).toEqual(["unknown"]);
  existing.close();
});
