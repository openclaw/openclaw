/* @vitest-environment jsdom */

import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { MAX_CACHED_CHAT_SNAPSHOT_WEIGHT } from "./session-cache.ts";
import type { ChatSessionSnapshot } from "./session-message-cache.ts";
import * as database from "./session-snapshot-database.ts";
import { clearStoredChatSnapshots } from "./session-snapshot-invalidation.ts";
import * as projection from "./session-snapshot-projection.ts";
import { SessionSnapshotStore } from "./session-snapshot-store.ts";
import { writeSnapshotFixture } from "./session-snapshot.test-support.ts";

const key = 'scope:["wss://cache.example","account-a"]\u0000agent:main:dashboard';
const rawKey = "agent:main:dashboard";
const snapshot = (message: string, sessionId = "session-1"): ChatSessionSnapshot => ({
  messages: [message],
  pagination: { hasMore: false },
  sessionId,
});
const board = (revision: number, size = 0): NonNullable<ChatSessionSnapshot["board"]> => ({
  snapshot: { sessionKey: rawKey, revision, tabs: [], widgets: [{ text: "x".repeat(size) }] },
  receivedAtMs: revision,
});

describe("snapshot reconciliation across asynchronous work", () => {
  let store: SessionSnapshotStore;
  beforeEach(() => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    store = new SessionSnapshotStore();
    store.connect();
  });
  afterEach(async () => {
    vi.doUnmock("./session-snapshot-record.ts");
    await store.whenIdle();
    store.disconnect();
    await store.whenIdle();
    await clearStoredChatSnapshots();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function seed() {
    writeSnapshotFixture(store, key, { ...snapshot("old transcript"), board: board(1) });
    await store.flush();
  }

  async function supersedeBoardWrite(
    local: ChatSessionSnapshot["board"],
    successor: ChatSessionSnapshot,
    peer?: ChatSessionSnapshot["board"],
  ) {
    await seed();
    const handle = await database.openSessionSnapshotDatabase();
    const started = createDeferred();
    const ready = createDeferred<IDBDatabase | null>();
    const opening = vi.spyOn(database, "openSessionSnapshotDatabase").mockImplementationOnce(() => {
      started.resolve();
      return ready.promise;
    });
    writeSnapshotFixture(store, key, { ...snapshot("intermediate"), board: local });
    const flushing = store.flush();
    try {
      await started.promise;
      if (peer !== undefined) {
        const other = new SessionSnapshotStore();
        writeSnapshotFixture(other, key, { ...snapshot("peer transcript"), board: peer });
        await other.flush();
      }
      writeSnapshotFixture(store, key, successor);
    } finally {
      ready.resolve(handle);
      await flushing;
      opening.mockRestore();
    }
  }

  it.each([
    { change: "in-flight update", local: board(2), peer: undefined, expected: board(2) },
    { change: "in-flight removal", local: null, peer: undefined, expected: null },
    { change: "peer update", local: board(1), peer: board(2), expected: board(2) },
    { change: "peer removal", local: board(1), peer: null, expected: null },
  ])(
    "keeps the $change when a newer transcript omits the board",
    async ({ local, peer, expected }) => {
      await supersedeBoardWrite(local, snapshot("new transcript"), peer);
      const result = { ...snapshot("new transcript"), board: expected };
      expect(await new SessionSnapshotStore().read(key)).toMatchObject(result);
      expect(await store.read(key)).toMatchObject(result);
    },
  );

  it("accepts a fresh board after a stored removal", async () => {
    writeSnapshotFixture(store, key, { ...snapshot("removed"), board: null });
    await store.flush();
    expect((await new SessionSnapshotStore().read(key))?.board).toBeNull();
    writeSnapshotFixture(store, key, { ...snapshot("restored"), board: board(3) });
    await store.flush();
    expect((await new SessionSnapshotStore().read(key))?.board).toEqual(board(3));
  });

  it("keeps an explicitly warmed pending board ready after commit", async () => {
    const fresh = { ...snapshot("fresh"), board: board(3) };
    writeSnapshotFixture(store, key, fresh);
    expect(await store.warm(key)).toEqual(fresh);
    await store.flush();
    expect(store.readReady(key)).toEqual(fresh);
  });

  it.each([
    { change: "update", next: board(2) },
    { change: "removal", next: null },
  ])("retires a warmed board after merging a peer $change", async ({ next }) => {
    await seed();
    expect((await store.warm(key))?.board).toEqual(board(1));
    const peer = new SessionSnapshotStore();
    writeSnapshotFixture(peer, key, { ...snapshot("peer transcript"), board: next });
    await peer.flush();
    writeSnapshotFixture(store, key, snapshot("new transcript"));
    await store.flush();
    const result = { ...snapshot("new transcript"), board: next };
    expect(await new SessionSnapshotStore().read(key)).toMatchObject(result);
    expect(await store.read(key)).toMatchObject(result);
  });

  it.each(["in-flight", "peer"] as const)(
    "does not resurrect a smaller old board when the %s board cannot fit",
    async (source) => {
      const nextBoard = board(2, 4096);
      const large = snapshot("x".repeat(MAX_CACHED_CHAT_SNAPSHOT_WEIGHT - 1024));
      expect(JSON.stringify(large).length).toBeLessThanOrEqual(MAX_CACHED_CHAT_SNAPSHOT_WEIGHT);
      expect(JSON.stringify({ ...large, board: nextBoard }).length).toBeGreaterThan(
        MAX_CACHED_CHAT_SNAPSHOT_WEIGHT,
      );
      if (source === "in-flight") {
        await supersedeBoardWrite(nextBoard, large);
        expect((await new SessionSnapshotStore().read(key))?.board).toEqual(nextBoard);
      } else {
        await supersedeBoardWrite(board(1), large, nextBoard);
        const restored = await new SessionSnapshotStore().read(key);
        expect(restored?.messages).toEqual(large.messages);
        expect(restored?.board).toBeUndefined();
      }
    },
  );

  it.each([0, 1] as const)(
    "uses the snapshot-only weight limit when retaining a durable board (%i byte over)",
    async (over) => {
      await seed();
      const storedBoard = board(1);
      const exactPayload =
        MAX_CACHED_CHAT_SNAPSHOT_WEIGHT -
        JSON.stringify({
          ...snapshot(""),
          board: storedBoard,
        }).length;
      const large = snapshot("x".repeat(exactPayload + over));
      expect(JSON.stringify({ ...large, board: storedBoard }).length).toBe(
        MAX_CACHED_CHAT_SNAPSHOT_WEIGHT + over,
      );
      const writer = new SessionSnapshotStore();
      writeSnapshotFixture(writer, key, large);
      await writer.flush();
      const restored = await new SessionSnapshotStore().read(key);
      expect(restored?.board).toEqual(over ? undefined : storedBoard);
    },
  );

  it.each(["matching", "replaced"] as const)(
    "does not return stale transcript when a %s session writes during codec loading",
    async (identity) => {
      await seed();
      const started = createDeferred();
      const ready = createDeferred();
      vi.doMock("./session-snapshot-record.ts", async (original) => {
        started.resolve();
        await ready.promise;
        return original<typeof import("./session-snapshot-record.ts")>();
      });
      const reading = store.read(key);
      try {
        await started.promise;
        const live = snapshot(
          "new transcript",
          identity === "matching" ? "session-1" : "session-2",
        );
        writeSnapshotFixture(store, key, live);
        ready.resolve();
        expect(await reading).toEqual(
          identity === "matching" ? { ...live, board: board(1) } : null,
        );
      } finally {
        ready.resolve();
        await reading;
        vi.doUnmock("./session-snapshot-record.ts");
      }
    },
  );

  it("preserves the disk record when the lazy codec fails during a read", async () => {
    await seed();
    const before = await database.readStoredChatSnapshotRecord(key);
    // mock-isolation: Fail the codec import itself before any real exports are available.
    vi.doMock("./session-snapshot-record.ts", () => {
      throw new Error("codec unavailable");
    });
    expect(await store.read(key)).toBeNull();
    expect(await database.readStoredChatSnapshotRecord(key)).toEqual(before);
    vi.doUnmock("./session-snapshot-record.ts");
    expect((await store.read(key))?.board).toEqual(board(1));
  });

  it("does not let a failed older projection evict a newer write", async () => {
    await seed();
    const started = createDeferred();
    const ready = createDeferred();
    const project = vi.spyOn(projection, "createSnapshotRecord");
    project.mockImplementationOnce(async () => {
      started.resolve();
      await ready.promise;
      return null;
    });
    writeSnapshotFixture(store, key, snapshot("failing old projection"));
    const flushing = store.flush();
    try {
      await started.promise;
      const live = { ...snapshot("new transcript"), board: board(2) };
      writeSnapshotFixture(store, key, live);
      ready.resolve();
      await flushing;
      project.mockRestore();
      expect(await new SessionSnapshotStore().read(key)).toMatchObject(live);
    } finally {
      ready.resolve();
      await flushing;
    }
  });
});
