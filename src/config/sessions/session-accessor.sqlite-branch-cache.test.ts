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

it("keeps scan progress until its finished list is stored", async () => {
  const cache = await import("./session-accessor.sqlite-branches.js");
  const progress = (maxSeq: number, generation = "generation", bytes = 1) => ({
    generation,
    maxSeq,
    source: { sessionId: "key", databaseIdentity: "database" },
    parts: ["p".repeat(bytes)],
  });
  const kept = () => cache.readSessionBranchScan(databasePath, "key");
  const advance = (previous: ReturnType<typeof kept>, scan: NonNullable<ReturnType<typeof kept>>) =>
    cache.advanceSessionBranchScan(databasePath, "key", previous, scan);

  const first = advance(undefined, progress(0));
  const second = advance(first, progress(1));
  expect(advance(first, progress(0))).toEqual(second);
  expect(advance(undefined, progress(9, "before-rewrite"))).toEqual(second);
  const oversized = progress(2, "generation", 9 * 1024 * 1024);
  expect(advance(second, oversized)).toBe(oversized);
  expect(kept()).toEqual(second);

  const list = (headline: string) =>
    cache.cacheSessionBranchSummaries(databasePath, "key", "write", snapshot("key", headline));
  list("x".repeat(4 * 1024 * 1024));
  expect(kept()).toEqual(second);
  for (const listener of state.listeners) {
    listener({ storePath: databasePath, sessionKey: "key", scope: "transcript" });
  }
  expect(kept()).toEqual({ ...second, generation: "next" });
  const large = [0, 1].map((seq) => progress(seq, "generation", oversized.parts[0]!.length));
  expect(advance(advance(kept(), large[0]!), large[1]!)).toBe(large[1]);
  expect(kept()).toBeUndefined();

  const rewritten = advance(undefined, progress(0));
  expect(kept()).toEqual(rewritten);
  const others = Array.from({ length: 63 }, (_, index) => `other-${index}`);
  for (const key of others) {
    cache.cacheSessionBranchSummaries(databasePath, key, "write", snapshot(key));
  }
  expect(kept()).toEqual(rewritten);
  list("answer");
  expect(kept()).toBeUndefined();
  for (const key of [...others, "key"]) {
    expect(cache.readCachedSessionBranchSummaries(databasePath, key)).toBeDefined();
  }
});
