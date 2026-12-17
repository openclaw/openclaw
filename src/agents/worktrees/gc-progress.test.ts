import { expect, it } from "vitest";
import { WorktreeGcProgress } from "./gc-progress.js";
import { formatWorktreeGcResult } from "./gc-result.js";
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

  expect(progress.result.failedCount).toBe(70);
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
});
