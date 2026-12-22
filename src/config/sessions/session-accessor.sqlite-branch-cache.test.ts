import assert from "node:assert/strict";
import { beforeEach, expect, it, vi } from "vitest";
import { estimateRetainedDataSize } from "../../infra/retained-data-size.js";
import type { SessionBranchSummarySnapshot } from "./session-history-read.types.js";

vi.mock("../../infra/sqlite-database-admission.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/sqlite-database-admission.js")>()),
  readSqliteDatabaseWriteTokenForPath: () => "write",
  readSqliteDatabaseScopedWriteTokenForPath: () => "scope",
  sqliteSessionIdWriteScope: (id: string) => id,
}));

beforeEach(() => {
  vi.resetModules();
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

it("evicts by bytes below the entry limit", async () => {
  const cache = await import("./session-accessor.sqlite-branches.js");
  const large = "x".repeat(1_600_000);
  for (const key of ["first", "second"]) {
    cache.cacheSessionBranchSummaries(databasePath, key, "write", snapshot(key, large));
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
});

it("reaccounts growing revision metadata", async () => {
  const cache = await import("./session-accessor.sqlite-branches.js");
  cache.cacheSessionBranchSummaries(databasePath, "key", "write", snapshot("key"));
  const token = "r".repeat(4 * 1024 * 1024);
  expect(cache.readCachedSessionBranchSummaries(databasePath, "key", token)?.writeToken).toBe(
    token,
  );
  expect(cache.readCachedSessionBranchSummaries(databasePath, "key")).toBeUndefined();
});
