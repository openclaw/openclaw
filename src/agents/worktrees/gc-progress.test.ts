import { expect, it } from "vitest";
import { WorktreeGcProgress } from "./gc-progress.js";
import { createWorktreeGcStallMonitor, formatWorktreeGcResult } from "./gc-result.js";
import { WorktreeRemovalLockError } from "./removal-errors.js";

it("reports all deferred and failed outcomes after issue details fill up", () => {
  const progress = new WorktreeGcProgress();
  for (let index = 0; index < 70; index += 1) {
    progress.protect("idle", `protected-${index}`, "branch-moved");
  }
  progress.error("idle", new WorktreeRemovalLockError("busy", "owner changed"), "busy");
  progress.error("idle", new Error("snapshot failed"), "failed");
  progress.record("orphans", "retired", "checkout preserved", "orphan");
  progress.protect("idle", "late-protection", "run lease is active");

  expect(progress.result).toMatchObject({
    outcome: "partial",
    issueCount: 74,
    eligibleCount: 0,
    deferredCount: 72,
    failedCount: 1,
    failuresByStage: { idle: 1 },
    protectedCount: 71,
  });
  expect(progress.result.issues).toHaveLength(64);
  expect(progress.result.issues).toContainEqual({
    id: "failed",
    stage: "idle",
    outcome: "failed",
    reason: expect.stringContaining("snapshot failed"),
  });
  expect(formatWorktreeGcResult(progress.result)).toContain("deferred 72; failed 1");
});

it("keeps the first failures when failures alone fill the report", () => {
  const progress = new WorktreeGcProgress();
  for (let index = 0; index < 70; index += 1) {
    progress.error("limits", new Error("removal failed"), `candidate-${index}`);
  }

  progress.error("snapshots", new Error("snapshot failed"), "late");
  expect(progress.result.failedCount).toBe(71);
  expect(progress.result.failuresByStage).toEqual({ limits: 70, snapshots: 1 });
  expect(formatWorktreeGcResult(progress.result)).toContain("snapshots (1 failed)");
  expect(progress.result.issues.map((issue) => issue.id)).toEqual(
    Array.from({ length: 64 }, (_, index) => `candidate-${index}`),
  );
});

it("keeps new failures visible when retained creations fill the report", () => {
  const progress = new WorktreeGcProgress();
  progress.error("orphans", new Error("repository missing"), "repository");
  for (let index = 0; index < 67; index += 1) {
    progress.error(
      "orphans",
      new Error("creation interrupted"),
      `held-${index}`,
      "retained-creation",
    );
  }
  progress.protect("idle", "active", "live-owner");
  progress.error("orphans", new Error("registration changed"), "current");
  progress.error("snapshots", new Error("snapshot failed"), "snapshot");

  expect(progress.result).toMatchObject({
    outcome: "partial",
    issueCount: 71,
    failedCount: 70,
    failuresByStage: { orphans: 69, snapshots: 1 },
    deferredCount: 1,
    protectedCount: 1,
  });
  expect(progress.result.issues.map((issue) => issue.id)).toEqual([
    "repository",
    ...Array.from({ length: 61 }, (_, index) => `held-${index}`),
    "current",
    "snapshot",
  ]);
  expect(formatWorktreeGcResult(progress.result)).toContain("plus 7 more");
  expect(formatWorktreeGcResult(progress.result, "health")).toContain(
    "interrupted creations awaiting manual recovery: 67",
  );
});

it("groups retained creations by cause while keeping each path in the cleanup report", () => {
  const progress = new WorktreeGcProgress();
  for (let index = 0; index < 67; index++) {
    const path = index === 0 ? "/w/owner is active" : `/w/checkout-${index}`;
    progress.result.retiredCheckoutPaths.push(path);
    progress.error(
      "orphans",
      new Error(`Interrupted worktree creation retained at ${path}`),
      `held-${index}`,
      "retained-creation",
    );
  }
  progress.error(
    "orphans",
    new Error("Interrupted worktree creation retained at /w/other"),
    "other",
  );
  const before = JSON.stringify(progress.result);
  const monitor = createWorktreeGcStallMonitor();
  expect(monitor(progress.result, 0)).toBeUndefined();
  const warning = monitor(progress.result, 1);
  expect(warning).toContain(
    "top reason (63): Interrupted worktree creation awaiting manual recovery",
  );
  expect(warning).toContain("based on 64 of 68 issues");
  expect(warning).toContain("sample: held-0");
  expect(warning).not.toContain("/w/");
  expect(formatWorktreeGcResult(progress.result, "health")).toContain(
    "interrupted creations awaiting manual recovery: 67",
  );
  expect(JSON.stringify(progress.result)).toBe(before);
  expect(formatWorktreeGcResult(progress.result)).toContain("preserved checkout: /w/checkout-66");
  expect(progress.result.issues.at(-1)?.id).toBe("other");
});

it("warns once when reclamation stops making progress and again after it recovers", () => {
  const stalled = () => {
    const progress = new WorktreeGcProgress();
    for (const id of ["/w/live-1", "/w/live-2", "/w/live-3"]) {
      progress.protect("idle", id, "owner is active");
    }
    progress.protect("limits", "/w/live-4", "live-refused", "owner has an active run lease");
    progress.error("idle", new Error("cleanup-failed: git for-each-ref failed"), "/w/a");
    progress.error("idle", new Error("cleanup-failed: git for-each-ref failed"), "/w/b");
    progress.error("idle", new Error("snapshot failed"), "/w/c");
    return progress.result;
  };
  const live = new WorktreeGcProgress();
  live.protect("idle", "busy", "owner is active");
  live.record("git-maintenance", "deferred", "sandbox-writable source", "/repo");
  const monitor = createWorktreeGcStallMonitor();

  expect(monitor(live.result, 0)).toBeUndefined();
  expect(monitor(live.result, 1)).toBeUndefined();
  expect(monitor(stalled(), 2)).toBeUndefined();
  const warning = monitor(stalled(), 3);
  expect(warning).toContain("stalled for 2 passes");
  expect(warning).toContain(
    "top reason (2): cleanup-failed: cleanup-failed: git for-each-ref failed",
  );
  expect(warning).toContain("sample: /w/a");
  expect(monitor(stalled(), 4)).toBeUndefined();
  const recovered = new WorktreeGcProgress();
  recovered.result.removed.push("drained");
  expect(monitor(recovered.result, 5)).toBeUndefined();
  monitor(stalled(), 6);
  expect(monitor(stalled(), 7)).toContain("stalled for 2 passes");
});

it("reports retired backlog growth separately from a later reclamation stall", () => {
  const growth: string[] = [];
  const monitor = createWorktreeGcStallMonitor((message) => growth.push(message));
  const pass = (directories: number, at: number, removed = true) => {
    const progress = new WorktreeGcProgress();
    if (removed) {
      progress.result.removed.push("progress");
    }
    progress.protect("idle", "other-checkout", "branch-moved");
    progress.result.retiredCheckoutBacklog = {
      directories,
      directoriesComplete: true,
      bytes: 0,
      bytesComplete: true,
    };
    return monitor(progress.result, at);
  };
  expect(pass(10, 0)).toBeUndefined();
  expect(pass(20, 30 * 60_000)).toBeUndefined();
  expect(pass(30, 90 * 60_000)).toBeUndefined();
  const [warning] = growth;
  expect(warning).toContain("retired backlog grew for 90 min to 30 directories");
  expect(warning).toContain("Retired checkout deletion batch");
  expect(warning).not.toMatch(/branch-moved|other-checkout|openclaw worktrees gc/);
  expect(pass(31, 100 * 60_000, false)).toBeUndefined();
  const stall = pass(32, 110 * 60_000, false);
  expect(stall).toContain("stalled for 2 passes");
  expect(stall).toContain("branch-moved");
  expect(pass(25, 120 * 60_000)).toBeUndefined();
  expect(pass(26, 150 * 60_000)).toBeUndefined();
  expect(growth).toHaveLength(1);
});

it("ignores Git maintenance deferrals past the issue cap but still detects blocked cleanup", () => {
  const monitor = createWorktreeGcStallMonitor();
  const pass = (blocked = false) => {
    const progress = new WorktreeGcProgress();
    for (let index = 0; index < 64; index++) {
      progress.protect("idle", `/w/live-${index}`, "owner is active");
    }
    if (blocked) {
      progress.protect("idle", "/w/preserved", "nested-repository");
    }
    progress.record("git-maintenance", "deferred", "busy", "/repo");
    progress.record("git-maintenance", "deferred", "busy", "/other");
    return progress.result;
  };
  const live = pass();
  expect(live.issues).toHaveLength(64);
  expect(live.deferredCount).toBe(66);
  expect(monitor(live, 0)).toBeUndefined();
  expect(monitor(pass(), 1)).toBeUndefined();
  expect(monitor(pass(true), 2)).toBeUndefined();
  expect(monitor(pass(true), 3)).toContain("stalled for 2 passes");
});

it("ignores incomplete backlog counts when tracking growth", () => {
  const growth: string[] = [];
  const monitor = createWorktreeGcStallMonitor((message) => growth.push(message));
  const pass = (directories: number, directoriesComplete: boolean, at: number) => {
    const progress = new WorktreeGcProgress();
    progress.result.removed.push("progress");
    progress.result.retiredCheckoutBacklog = {
      directories,
      directoriesComplete,
      bytes: 0,
      bytesComplete: true,
    };
    return monitor(progress.result, at);
  };
  expect(pass(10, false, 0)).toBeUndefined();
  expect(pass(20, true, 30 * 60_000)).toBeUndefined();
  expect(pass(40, false, 60 * 60_000)).toBeUndefined();
  expect(pass(30, true, 120 * 60_000)).toBeUndefined();
  expect(growth).toEqual([]);
});
