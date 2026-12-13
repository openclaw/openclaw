import { expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import {
  getSessionCompactionPersistence,
  getSessionCompactionPersistenceAsync,
  readSessionCompactionEntryUsage,
  withSessionCompactionEntryUsage,
  withSessionCompactionPersistence,
  withSessionCompactionPersistenceAsync,
  type CompactionAppendPersistence,
  type CompactionAppendPersistenceAsync,
  type CompactionEntryUsage,
} from "./session-compaction-persistence.js";

it("closes a compaction invocation before its deferred descendants run", async () => {
  const manager = {};
  const persist = vi.fn<CompactionAppendPersistence>();
  let descendant: Promise<CompactionAppendPersistence | undefined> | undefined;
  expect(
    withSessionCompactionPersistence(manager, persist, () => {
      expect(getSessionCompactionPersistence(manager)).toBe(persist);
      descendant = Promise.resolve().then(() => getSessionCompactionPersistence(manager));
      return "entry";
    }),
  ).toBe("entry");
  expect(getSessionCompactionPersistence(manager)).toBeUndefined();
  await expect(descendant).resolves.toBeUndefined();
  expect(persist).not.toHaveBeenCalled();
});

it("retains an awaited compaction invocation and revokes deferred descendants on rejection", async () => {
  const manager = {};
  const persist = vi.fn<CompactionAppendPersistenceAsync>();
  const failure = new Error("worker rejected compaction");
  const { promise: released, resolve: releaseDescendant } = createDeferred();
  let descendant: Promise<CompactionAppendPersistenceAsync | undefined> | undefined;
  await expect(
    withSessionCompactionPersistenceAsync(manager, persist, async () => {
      await Promise.resolve();
      expect(getSessionCompactionPersistenceAsync(manager)).toBe(persist);
      expect(getSessionCompactionPersistenceAsync({})).toBeUndefined();
      descendant = released.then(() => getSessionCompactionPersistenceAsync(manager));
      throw failure;
    }),
  ).rejects.toBe(failure);
  releaseDescendant();
  await expect(descendant).resolves.toBeUndefined();
  expect(getSessionCompactionPersistenceAsync(manager)).toBeUndefined();
});

const summaryUsage: CompactionEntryUsage = {
  provider: "anthropic",
  model: "claude-fixture",
  usage: {
    input: 10,
    output: 2,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 12,
    cost: { input: 0.01, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.012 },
  },
};

it("charges summary usage to only the first same-manager append", async () => {
  const manager = {};
  const claims = await withSessionCompactionEntryUsage(manager, summaryUsage, async () => {
    await Promise.resolve();
    return [
      readSessionCompactionEntryUsage({}),
      readSessionCompactionEntryUsage(manager),
      readSessionCompactionEntryUsage(manager),
    ];
  });
  expect(claims).toEqual([undefined, summaryUsage, undefined]);
  expect(readSessionCompactionEntryUsage(manager)).toBeUndefined();
});

it.each(["resolves", "rejects"] as const)(
  "leaves no usage for appends deferred past an append that %s",
  async (settlement) => {
    const manager = {};
    const failure = new Error("append refused");
    const { promise: released, resolve: release } = createDeferred();
    let deferred: Promise<CompactionEntryUsage | undefined> | undefined;
    const append = withSessionCompactionEntryUsage(manager, summaryUsage, async () => {
      deferred = released.then(() => readSessionCompactionEntryUsage(manager));
      if (settlement === "rejects") {
        throw failure;
      }
      return "entry";
    });
    if (settlement === "rejects") {
      await expect(append).rejects.toBe(failure);
    } else {
      await expect(append).resolves.toBe("entry");
    }
    release();
    await expect(deferred).resolves.toBeUndefined();
  },
);

it("does not charge a nested uncharged same-manager invocation", async () => {
  const manager = {};
  const claims = await withSessionCompactionEntryUsage(manager, summaryUsage, async () => {
    const nested = await withSessionCompactionEntryUsage(manager, undefined, async () =>
      readSessionCompactionEntryUsage(manager),
    );
    return [nested, readSessionCompactionEntryUsage(manager)];
  });
  expect(claims).toEqual([undefined, summaryUsage]);
});
