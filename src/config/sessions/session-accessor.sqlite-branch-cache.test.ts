import assert from "node:assert/strict";
import { beforeEach, expect, it, vi } from "vitest";
import { estimateRetainedDataSize } from "../../infra/retained-data-size.js";
import type { SessionBranchSummarySnapshot } from "./session-history-read.types.js";

const state = vi.hoisted(() => ({
  listeners: new Set<(change: object) => void>(),
  stopped: vi.fn(),
  token: "write",
  prefix: { generation: "next", rawSeq: 2 },
}));
// mock-isolation: Use synthetic database write tokens in place of process-wide admission state.
vi.mock("../../infra/sqlite-database-admission.js", () => ({
  readSqliteDatabaseWriteTokenForPath: () => state.token,
  readSqliteDatabaseScopedWriteTokenForPath: () => "scope",
  sqliteSessionIdWriteScope: (id: string) => id,
}));
// mock-isolation: Keep cache subscriptions on the fixture's event bus to verify disposal.
vi.mock("../../sessions/session-row-changes.js", () => ({
  sessionChanges: {
    subscribeFacts: (listener: (change: object) => void) => {
      state.listeners.add(listener);
      return () => {
        state.listeners.delete(listener);
        state.stopped();
      };
    },
  },
}));
// mock-isolation: Supply committed prefix revisions without using the process transcript authority.
vi.mock("./session-transcript-authority.js", () => ({
  readCommittedTranscriptPrefix: () => state.prefix,
}));

beforeEach(() => {
  vi.resetModules();
  state.listeners.clear();
  state.stopped.mockClear();
  state.token = "write";
  state.prefix = { generation: "next", rawSeq: 2 };
});

function snapshot(id: string, headline = "answer"): SessionBranchSummarySnapshot {
  return {
    generation: "generation",
    maxSeq: 1,
    appendSafe: true,
    source: { sessionId: id, databaseIdentity: "database" },
    branches: [{ leafEntryId: id, headline, messageCount: 1, active: true }],
  };
}

const databasePath = "/fixture/agent.sqlite";

it("owns both the inserted summary and every returned snapshot", async () => {
  const cache = await import("./session-accessor.sqlite-branches.js");
  const input = snapshot("source");
  cache.cacheSessionBranchSummaries(databasePath, "key", "write", input);
  assert(input.branches[0]);
  input.branches[0].headline = "input mutation";
  input.source!.sessionId = "input mutation";
  const first = cache.readCachedSessionBranchSummaries(databasePath, "key")!;
  assert(first.branches[0]);
  expect(first.branches[0].headline).toBe("answer");
  expect(first.source!.sessionId).toBe("source");
  first.branches.push({ ...first.branches[0], headline: "output mutation" });
  first.branches[0].headline = "output mutation";
  first.source!.sessionId = "output mutation";
  expect(cache.readCachedSessionBranchSummaries(databasePath, "key")).toMatchObject({
    branches: [{ headline: "answer" }],
    source: { sessionId: "source" },
  });
});

it("evicts by bytes below the entry limit without promoting background prefix updates", async () => {
  const cache = await import("./session-accessor.sqlite-branches.js");
  const large = "x".repeat(1_600_000);
  for (const key of ["first", "second"]) {
    cache.cacheSessionBranchSummaries(databasePath, key, "write", snapshot(key, large));
  }
  for (const listener of state.listeners) {
    listener({ storePath: databasePath, sessionKey: "first", scope: "transcript" });
  }
  cache.cacheSessionBranchSummaries(databasePath, "third", "write", snapshot("third", large));
  expect(cache.readCachedSessionBranchSummaries(databasePath, "first")).toBeUndefined();
  expect(cache.readCachedSessionBranchSummaries(databasePath, "second")).toBeDefined();
  expect(cache.readCachedSessionBranchSummaries(databasePath, "third")).toBeDefined();
});

it("rejects oversized and incompletely measured snapshots without evicting siblings", async () => {
  const cache = await import("./session-accessor.sqlite-branches.js");
  cache.cacheSessionBranchSummaries(databasePath, "small", "write", snapshot("small"));
  cache.cacheSessionBranchSummaries(
    databasePath,
    "oversized",
    "write",
    snapshot("oversized", "x".repeat(4 * 1024 * 1024)),
  );
  const incomplete = snapshot("incomplete");
  incomplete.branches = Array.from({ length: 26_000 }, (_, index) => ({
    leafEntryId: String(index),
    headline: "",
    messageCount: 1,
    active: false,
  }));
  const measurement = estimateRetainedDataSize([incomplete.branches]);
  expect(measurement.truncated).toBe(true);
  expect(measurement.approximateBytes).toBeLessThan(8 * 1024 * 1024);
  cache.cacheSessionBranchSummaries(databasePath, "incomplete", "write", incomplete);
  expect(cache.readCachedSessionBranchSummaries(databasePath, "oversized")).toBeUndefined();
  expect(cache.readCachedSessionBranchSummaries(databasePath, "incomplete")).toBeUndefined();
  expect(cache.readCachedSessionBranchSummaries(databasePath, "small")).toBeDefined();
  expect(state.listeners.size).toBe(1);
  expect(state.stopped).not.toHaveBeenCalled();
});

it("reaccounts growing revision metadata and releases the last prefix listener", async () => {
  const cache = await import("./session-accessor.sqlite-branches.js");
  cache.cacheSessionBranchSummaries(databasePath, "key", "write", snapshot("key"));
  const token = "r".repeat(4 * 1024 * 1024);
  expect(cache.readCachedSessionBranchSummaries(databasePath, "key", token)?.writeToken).toBe(
    token,
  );
  expect(cache.readCachedSessionBranchSummaries(databasePath, "key")).toBeUndefined();
  expect(state.listeners.size).toBe(0);
  expect(state.stopped).toHaveBeenCalledOnce();
});

it("does not subscribe for rejected entries and unsubscribes after oversized replacement", async () => {
  const cache = await import("./session-accessor.sqlite-branches.js");
  const oversized = snapshot("key", "x".repeat(4 * 1024 * 1024));
  cache.cacheSessionBranchSummaries(databasePath, "key", "write", oversized);
  expect(state.listeners.size).toBe(0);
  cache.cacheSessionBranchSummaries(databasePath, "key", "write", snapshot("key"));
  expect(state.listeners.size).toBe(1);
  cache.cacheSessionBranchSummaries(databasePath, "key", "write", oversized);
  expect(state.listeners.size).toBe(0);
  expect(state.stopped).toHaveBeenCalledOnce();
});

it("follows rewrites again after a Gateway restart clears the change listeners", async () => {
  const cache = await import("./session-accessor.sqlite-branches.js");
  cache.cacheSessionBranchSummaries(databasePath, "before", "write", snapshot("before"));
  state.listeners.clear();
  cache.cacheSessionBranchSummaries(databasePath, "after", "write", snapshot("after"));
  for (const listener of state.listeners) {
    listener({ storePath: databasePath, sessionKey: "after", scope: "transcript" });
  }
  expect(cache.readCachedSessionBranchSummaries(databasePath, "after")).toMatchObject({
    generation: "next",
  });
  expect(state.listeners.size).toBe(1);
});

it("releases the listener when a background revision outgrows the budget", async () => {
  const cache = await import("./session-accessor.sqlite-branches.js");
  cache.cacheSessionBranchSummaries(databasePath, "key", "write", snapshot("key"));
  state.prefix.generation = "g".repeat(4 * 1024 * 1024);
  for (const listener of state.listeners) {
    listener({ storePath: databasePath, sessionKey: "key", scope: "transcript" });
  }
  expect(cache.readCachedSessionBranchSummaries(databasePath, "key")).toBeUndefined();
  expect(state.listeners.size).toBe(0);
  expect(state.stopped).toHaveBeenCalledOnce();
});

async function openScanCache() {
  const cache = await import("./session-accessor.sqlite-branches.js");
  type Scan = NonNullable<ReturnType<typeof cache.readSessionBranchScan>>;
  type Position = Omit<Scan, "parts">;
  return {
    advance: (sent: Position | undefined, scan: Scan) =>
      cache.advanceSessionBranchScan(databasePath, "key", sent, scan),
    keptScan: () => cache.readSessionBranchScan(databasePath, "key"),
    list: (key = "key") => cache.readCachedSessionBranchSummaries(databasePath, key),
    store: (list: SessionBranchSummarySnapshot, sent?: Position, key = "key") =>
      cache.cacheSessionBranchSummaries(databasePath, key, "write", list, sent),
  };
}

function progress(maxSeq: number, generation = "generation", bytes = 1) {
  return {
    generation,
    maxSeq,
    source: { sessionId: "key", databaseIdentity: "database" },
    parts: [Buffer.alloc(bytes)],
  };
}

const oversizedHeadline = "x".repeat(4 * 1024 * 1024);

it("keeps the furthest scan progress of the current transcript", async () => {
  const { advance, keptScan, store } = await openScanCache();
  const first = advance(undefined, progress(0));
  const second = advance(first, progress(1));
  expect(advance(first, progress(0))).toEqual(second);
  expect(advance(undefined, progress(9, "before-rewrite"))).toEqual(second);
  const oversized = progress(2, "generation", 9 * 1024 * 1024);
  expect(advance(second, oversized)).toBe(oversized);
  store(snapshot("key", oversizedHeadline));
  store({ ...snapshot("key"), maxSeq: 0 }, first);
  store({ ...snapshot("key"), generation: "before-rewrite", maxSeq: 9 });
  expect(keptScan()).toEqual(second);

  for (const listener of state.listeners) {
    listener({ storePath: databasePath, sessionKey: "key", scope: "transcript" });
  }
  expect(keptScan()).toEqual({ ...second, generation: "next" });
  const rewritten = [0, 1].map((seq) => progress(seq, "rewritten", oversized.parts[0]!.length));
  expect(advance(advance(keptScan(), rewritten[0]!), rewritten[1]!)).toBe(rewritten[1]);
  expect(keptScan()).toBeUndefined();
});

it("shares one byte limit between kept scan parts and lists", async () => {
  const { advance, keptScan, list, store } = await openScanCache();
  const first = advance(undefined, progress(0));
  const part = Buffer.alloc(8 * 1024);
  const bytesJustUnderLimit = Array.from({ length: 1023 }, () => part);
  const crowded = { ...progress(1), parts: bytesJustUnderLimit };
  expect(advance(first, crowded)).toBe(crowded);
  expect(keptScan()).toEqual(first);

  const other = snapshot("other", "x".repeat(1_600_000));
  store(other, undefined, "other");
  advance(first, progress(1, "generation", 9 * 1024 * 1024));
  expect(keptScan()).toEqual(first);
  expect(list("other")).toBeDefined();

  const large = progress(1, "generation", 5 * 1024 * 1024);
  advance(first, large);
  expect(list("other")).toBeUndefined();
  expect(keptScan()).toBeDefined();
  store(other, undefined, "other");
  expect(keptScan()).toBeUndefined();
  expect(list("other")).toBeDefined();
});

it("replaces scan progress with the list that was read from it", async () => {
  const { advance, keptScan, list, store } = await openScanCache();
  store(
    { ...snapshot("key"), generation: "rewritten", maxSeq: 0 },
    advance(undefined, progress(5)),
  );
  expect(keptScan()).toBeUndefined();
  expect(list()).toMatchObject({ generation: "rewritten" });
});

it("keeps one cache entry for a chat through a rescan", async () => {
  const { advance, keptScan, list, store } = await openScanCache();
  const others = Array.from({ length: 63 }, (_, index) => `other-${index}`);
  store(snapshot("key"));
  for (const key of others) {
    store(snapshot(key), undefined, key);
  }
  const stale = list()!;
  const newer = { ...snapshot("key", "newer"), maxSeq: 2 };
  const scan = progress(1);

  store(newer);
  expect(advance({ ...scan, maxSeq: stale.maxSeq }, scan)).toBe(scan);
  expect(list()?.branches).toEqual(newer.branches);
  expect(keptScan()).toBeUndefined();

  expect(advance(progress(2), scan)).toBe(scan);
  expect(keptScan()).toEqual(scan);
  expect(list()).toBeUndefined();
  store(newer, scan);
  expect(keptScan()).toBeUndefined();
  for (const key of [...others, "key"]) {
    expect(list(key)).toBeDefined();
  }
});
