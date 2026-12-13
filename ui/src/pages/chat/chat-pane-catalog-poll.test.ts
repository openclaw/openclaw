/* @vitest-environment jsdom */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionsCatalogReadResult } from "../../../../packages/gateway-protocol/src/index.js";
import { createDeferred } from "../../../../test/helpers/promise.ts";
import { buildCatalogSessionKey } from "../../lib/sessions/catalog-key.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { catalogMessageId } from "./catalog-message-id.ts";
import { catalogList } from "./chat-pane-catalog.test-support.ts";
import { createMountedPanes } from "./chat-pane-mounted.test-support.ts";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
} from "./components/chat-transcript.test-support.ts";

beforeEach(() => {
  installTranscriptDomMocks();
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
});
afterEach(() => {
  vi.useRealTimers();
  resetTranscriptTestDom();
});

const shareKey = { catalogId: "openclaw", hostId: "gateway:team", threadId: "remote-session" };

function mountShare(
  read: (cursor?: string) => SessionsCatalogReadResult | Promise<SessionsCatalogReadResult>,
  unavailable: () => string | undefined = () => undefined,
) {
  const fixture = createMountedPanes([]);
  const client = fixture.state.client!;
  const original = client.request.bind(client);
  const list = vi.fn(() => {
    const issue = unavailable();
    const result = catalogList(
      shareKey,
      issue === "missing row"
        ? []
        : [
            {
              threadId: shareKey.threadId,
              status: "live",
              archived: false,
              canContinue: false,
              canArchive: false,
            },
          ],
    );
    const catalog = result.catalogs[0]!;
    const host = catalog.hosts[0]!;
    if (issue === "missing host") {
      catalog.hosts = [];
    }
    if (issue === "disconnected source") {
      host.connected = false;
    }
    if (issue === "source error") {
      host.error = { code: "SOURCE_UNAVAILABLE", message: "unavailable" };
    }
    return result;
  });
  vi.spyOn(client, "request").mockImplementation(async (method, ...args) => {
    if (method === "sessions.catalog.list") {
      return list();
    }
    if (method === "sessions.catalog.read") {
      return read((args[0] as { cursor?: string }).cursor);
    }
    return original(method, ...args);
  });
  return { fixture, list, pane: fixture.mount(buildCatalogSessionKey(shareKey, "main")) };
}

it("polls a visible read-only Gateway transcript without losing older history or overlapping reads", async () => {
  const page = (ids: number[]): SessionsCatalogReadResult => ({
    ...shareKey,
    items: ids.map((id) => ({ id: String(id), type: "agentMessage", text: `answer ${id}` })),
    nextCursor: "initial-older",
  });
  let latest: Promise<SessionsCatalogReadResult> = Promise.resolve(page([3, 2]));
  const older = createDeferred<SessionsCatalogReadResult>();
  let reads = 0;
  const { pane } = mountShare((cursor) => {
    reads++;
    return cursor ? older.promise : latest;
  });
  await vi.waitFor(() => expect(pane.history.catalogMessages).toHaveLength(2));
  const pendingOlder = pane.loadCatalogSession(shareKey, true);
  await vi.waitFor(() => expect(reads).toBe(2));
  latest = Promise.resolve(page([4, 3]));
  await vi.advanceTimersByTimeAsync(10_000);
  expect(reads).toBe(2);
  expect(await pane.pollCatalogSession()).toBe(false);
  older.resolve({ ...page([2, 1]), nextCursor: "retained-older" });
  await expect(pendingOlder).resolves.toBe(true);
  expect(pane.history.catalogMessages.map(catalogMessageId)).toEqual(["1", "2", "3"]);
  await vi.advanceTimersByTimeAsync(5_000);
  await vi.waitFor(() => expect(reads).toBe(3));
  await vi.waitFor(() =>
    expect(pane.history.catalogMessages.map(catalogMessageId)).toEqual(["1", "2", "3", "4"]),
  );
  expect(pane.history.catalogCursor).toBe("retained-older");

  const pending = createDeferred<SessionsCatalogReadResult>();
  latest = pending.promise;
  await vi.advanceTimersByTimeAsync(5_000);
  await vi.waitFor(() => expect(reads).toBe(4));
  expect(await pane.pollCatalogSession()).toBe(false);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(reads).toBe(4);
  pane.presented = false;
  pending.resolve(page([5, 4]));
  await vi.dynamicImportSettled();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(reads).toBe(4);
  expect(pane.history.catalogMessages.map(catalogMessageId)).toEqual(["1", "2", "3", "4"]);
  latest = Promise.resolve(page([6, 5, 4]));
  pane.presented = true;
  await vi.waitFor(() =>
    expect(pane.history.catalogMessages.map(catalogMessageId)).toEqual([
      "1",
      "2",
      "3",
      "4",
      "5",
      "6",
    ]),
  );
  expect(pane.history.catalogCursor).toBe("retained-older");
});

it.each(["missing row", "missing host", "disconnected source", "source error"])(
  "recovers after %s without reading an unavailable selection",
  async (unavailable) => {
    let available = true;
    let reads = 0;
    const { pane, list } = mountShare(
      () => ({
        ...shareKey,
        items: [{ id: String(++reads), type: "agentMessage", text: "retained" }],
        nextCursor: "older",
      }),
      () => (available ? undefined : unavailable),
    );
    await vi.waitFor(() => expect(reads).toBe(1));
    await vi.waitFor(() => expect(pane.history.catalogMessages).toHaveLength(1));
    available = false;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(list.mock.calls.length).toBeGreaterThan(1);
    expect(reads).toBe(1);
    expect(pane.history.catalogSession).toBeNull();
    expect(pane.state.lastError).toBeTruthy();
    expect(pane.history.catalogMessages.map(catalogMessageId)).toEqual(["1"]);
    expect(await pane.loadCatalogSession(shareKey, true)).toBe(false);
    expect(reads).toBe(1);
    const unavailableLists = list.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(list.mock.calls.length).toBeGreaterThan(unavailableLists);
    expect(reads).toBe(1);
    available = true;
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => expect(reads).toBe(2));
    await vi.waitFor(() => expect(pane.state.lastError).toBeNull());
    expect(pane.history.catalogSession?.threadId).toBe(shareKey.threadId);
  },
);

it("discards a pre-reconnect poll and recovers with a fresh lookup", async () => {
  const page = (id: string): SessionsCatalogReadResult => ({
    ...shareKey,
    items: [{ id, type: "agentMessage", text: id }],
  });
  const pending = createDeferred<SessionsCatalogReadResult>();
  let result = Promise.resolve(page("initial"));
  let reads = 0;
  const { pane, fixture } = mountShare(() => {
    reads++;
    return result;
  });
  await vi.waitFor(() => expect(pane.history.catalogMessages).toHaveLength(1));
  result = pending.promise;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(reads).toBe(2);
  pane.state.connected = false;
  fixture.context.gateway.snapshot.phase = "reconnecting";
  pane.connectionGeneration++;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(reads).toBe(2);
  pane.state.connected = true;
  fixture.context.gateway.snapshot.phase = "connected";
  pending.resolve(page("stale"));
  await vi.dynamicImportSettled();
  expect(pane.history.catalogMessages.map(catalogMessageId)).toEqual(["initial"]);
  result = Promise.resolve(page("fresh"));
  await vi.advanceTimersByTimeAsync(5_000);
  await vi.waitFor(() =>
    expect(pane.history.catalogMessages.map(catalogMessageId)).toEqual(["fresh"]),
  );
});

it.each(["missing row", "missing host", "disconnected source"])(
  "recovers initial %s from only the outbound Session Share route",
  async (unavailable) => {
    let available = false;
    let reads = 0;
    const { pane, list } = mountShare(
      () => {
        reads++;
        return { ...shareKey, items: [] };
      },
      () => (available ? undefined : unavailable),
    );
    await vi.waitFor(() => expect(pane.state.lastError).toBeTruthy());
    expect(reads).toBe(0);
    const initial = list.mock.calls.length;
    available = true;
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.waitFor(() => expect(reads).toBe(1));
    expect(list.mock.calls.length).toBeGreaterThan(initial);
  },
);

it("does not turn a generic Gateway catalog into a Session Share poller", async () => {
  const key = { catalogId: "codex", hostId: "gateway:local", threadId: "thread" };
  const fixture = createMountedPanes([]);
  const client = fixture.state.client!;
  const original = client.request.bind(client);
  let lists = 0;
  vi.spyOn(client, "request").mockImplementation(async (method, ...args) => {
    if (method === "sessions.catalog.list") {
      lists++;
      return catalogList(key, []);
    }
    if (method === "sessions.catalog.read") {
      return { ...key, items: [] };
    }
    return original(method, ...args);
  });
  const pane = fixture.mount(buildCatalogSessionKey(key, "main"));
  await vi.waitFor(() => expect(lists).toBe(1));
  await vi.advanceTimersByTimeAsync(15_000);
  expect(await pane.pollCatalogSession()).toBe(false);
  expect(lists).toBe(1);
});

it.each([
  ["rewound tail", [3, 2]],
  ["changed tail", [6, 5, 2]],
])("replaces an overlapping %s and adopts its fresh older cursor", async (_name, latestIds) => {
  const page = (ids: number[], nextCursor?: string): SessionsCatalogReadResult => ({
    ...shareKey,
    items: ids.map((id) => ({ id: String(id), type: "agentMessage", text: `answer ${id}` })),
    nextCursor,
  });
  let latest = page([4, 3, 2, 1], "stale-older");
  const cursors: Array<string | undefined> = [];
  const { pane } = mountShare((cursor) => {
    cursors.push(cursor);
    return cursor ? page([1]) : latest;
  });
  await vi.waitFor(() => expect(pane.history.catalogMessages).toHaveLength(4));
  latest = page(latestIds, "fresh-older");
  await expect(pane.pollCatalogSession()).resolves.toBe(true);
  expect(pane.history.catalogMessages.map(catalogMessageId)).toEqual(
    latestIds.toReversed().map(String),
  );
  expect(pane.history.catalogCursor).toBe("fresh-older");
  await expect(pane.loadCatalogSession(shareKey, true)).resolves.toBe(true);
  expect(cursors).toEqual([undefined, undefined, "fresh-older"]);
});

it("retires a restricted transcript when its catalog route is withdrawn", async () => {
  const key = { catalogId: "notebook", hostId: "gateway", threadId: "note" };
  const fixture = createMountedPanes([]);
  const client = fixture.state.client!;
  const original = client.request.bind(client);
  const methods = { list: "notebook.mine.list", read: "notebook.mine.read" };
  let available = true;
  const read = vi.fn(() => ({
    ...key,
    items: [{ type: "userMessage", text: "My notebook entry" }],
  }));
  const request = vi.spyOn(client, "request").mockImplementation(async (method, ...args) => {
    if (method === "sessions.catalog.route") {
      return available ? { catalogId: key.catalogId, routeSegment: "notes", methods } : null;
    }
    if (method === methods.list) {
      return catalogList(key, [
        {
          threadId: key.threadId,
          archived: false,
          canContinue: false,
          canArchive: false,
          status: "stored",
        },
      ]);
    }
    if (method === methods.read) {
      return read();
    }
    return original(method, ...args);
  });
  // Give the initial handshake to the mounted pane's connection lifecycle.
  fixture.context.gateway.snapshot.hello = gatewayHelloForMethods(
    ["sessions.catalog.route", ...Object.values(methods)],
    ["operator.sessions.write"],
  );
  const pane = fixture.mount(buildCatalogSessionKey(key, "main"));
  await vi.waitFor(() => expect(pane.history.catalogMessages).toHaveLength(1));
  available = false;
  fixture.emitGatewayEvent("sessions.catalog.routes.changed", { generation: 2 });
  expect(pane.history.catalogMessages).toEqual([]);
  await vi.waitFor(() => expect(pane.state.lastError).toBeTruthy());
  expect(pane.history.catalogSession).toBeNull();
  expect(read).toHaveBeenCalledOnce();
  expect(request.mock.calls.some(([method]) => method === "sessions.catalog.list")).toBe(false);
});
