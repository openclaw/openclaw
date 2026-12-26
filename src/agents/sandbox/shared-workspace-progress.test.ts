import { describe, expect, it, vi } from "vitest";
import type { SandboxWorkspacePreparation } from "../../shared/sandbox-workspace-preparation.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { acquireSandboxGatewayOwner, useSandboxRegistryState } from "./registry.test-support.js";
import {
  attachSharedWorkspaceProgressReporter,
  captureSharedWorkspaceProgress,
  type SharedWorkspaceProgressReporter,
} from "./shared-workspace-progress.js";

const state = useSandboxRegistryState("shared-workspace-progress-");

function createProgress(publish: SharedWorkspaceProgressReporter) {
  const owner = acquireSandboxGatewayOwner(state.root);
  const detach = attachSharedWorkspaceProgressReporter(
    captureOpenClawStateWorkerContext(),
    async () => publish,
  );
  return {
    ...captureSharedWorkspaceProgress(),
    [Symbol.dispose]() {
      detach();
      owner[Symbol.dispose]();
    },
  };
}

describe("shared workspace preparation progress", () => {
  it("exposes discovery to status without publishing an empty update step", async () => {
    const publish = vi.fn().mockResolvedValue(undefined);
    using progress = createProgress(publish);
    expect(progress.snapshot()).toEqual({
      state: "pending",
      completed: 0,
      remaining: 0,
      warnings: [],
    });
    await progress.republish();
    expect(publish).not.toHaveBeenCalled();
    await progress.plan([], []);
    expect(progress.snapshot()).toBeUndefined();
    expect(publish).toHaveBeenCalledExactlyOnceWith({
      state: "completed",
      completed: 0,
      remaining: 0,
      warnings: [],
    });
  });

  it("exposes deferred roots without publishing until activation", async () => {
    const publish = vi.fn().mockResolvedValue(undefined);
    using progress = createProgress(publish);
    await progress.plan(["old"], [], new Map(), true);
    expect(progress.snapshot()).toMatchObject({ state: "pending", completed: 0, remaining: 1 });
    await progress.republish();
    expect(publish).not.toHaveBeenCalled();
    await progress.plan(["old"], []);
    expect(publish).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ state: "pending", completed: 0, remaining: 1 }),
    );
  });

  it("publishes direct preparation admitted before deferred housekeeping resumes", async () => {
    const publish = vi.fn().mockResolvedValue(undefined);
    using progress = createProgress(publish);
    await progress.plan(["old"], [], new Map(), true);
    const finish = await progress.begin("old", "Preparing workspace files");
    expect(publish).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ state: "running", remaining: 1 }),
    );
    await finish({ completed: true });
    expect(progress.snapshot()).toMatchObject({ state: "completed", remaining: 0 });
  });

  it("publishes before mutation and counts roots across overlapping operations", async () => {
    const published: SandboxWorkspacePreparation[] = [];
    using progress = createProgress(async (status) => {
      published.push(status);
    });
    await progress.plan(["a", "b"], ["done"]);
    const finishA = await progress.begin("a", "Preparing workspace files");
    expect(published.at(-1)).toMatchObject({ state: "running", completed: 1, remaining: 2 });
    const finishNested = await progress.begin("a", "Keeping sandbox old-a for recovery");
    const finishB = await progress.begin("b", "Checking existing sandboxes");
    await finishNested();
    await finishA({ completed: true });
    expect(progress.snapshot()).toMatchObject({ state: "running", completed: 2, remaining: 1 });
    await finishB({ error: new Error("restore original engine") });
    expect(progress.snapshot()).toMatchObject({
      state: "blocked",
      completed: 2,
      remaining: 1,
      warnings: ["b: restore original engine"],
    });
    const retry = await progress.begin("b", "Checking existing sandboxes");
    await retry({ completed: true });
    expect(progress.snapshot()).toEqual({
      state: "completed",
      completed: 3,
      remaining: 0,
      warnings: [],
    });
  });

  it("rebuilds from receipts and keeps recovery warnings without rescanning on reads", async () => {
    const publish = vi.fn().mockResolvedValue(undefined);
    using progress = createProgress(publish);
    await progress.plan(["old"], []);
    await progress.plan([], ["ready"], new Map([["ready", "Recover retained file from old root"]]));
    const calls = publish.mock.calls.length;
    for (let index = 0; index < 100; index++) {
      expect(progress.snapshot()).toEqual({
        state: "completed",
        completed: 1,
        remaining: 0,
        warnings: ["Recover retained file from old root"],
      });
    }
    expect(publish).toHaveBeenCalledTimes(calls);
  });

  it("keeps completed-root recovery notes separate from pending-root blockers", async () => {
    using progress = createProgress(async () => {});
    await progress.plan(["waiting"], ["ready"], new Map([["ready", "Recover retained file"]]));
    expect(progress.snapshot()).toMatchObject({
      state: "pending",
      completed: 1,
      remaining: 1,
      warnings: ["Recover retained file"],
    });
  });

  it("does not make reporting availability a condition of preparation", async () => {
    const publish = vi.fn().mockRejectedValue(new Error("update ledger unavailable"));
    using progress = createProgress(publish);
    const finish = await progress.begin("root", "Preparing workspace files");
    await finish({ completed: true });
    await progress.plan([], ["root"]);
    expect(progress.snapshot()?.state).toBe("completed");
    expect(publish).toHaveBeenCalledTimes(3);
  });

  it("waits for discovery before publishing terminal preparation", async () => {
    const publish = vi.fn().mockResolvedValue(undefined);
    using progress = createProgress(publish);
    const finish = await progress.begin("first", "Preparing workspace files");
    await finish({ completed: true });
    expect(progress.snapshot()).toMatchObject({ state: "pending", completed: 1, remaining: 0 });
    await progress.plan(["second"], ["first"]);
    expect(progress.snapshot()).toMatchObject({ state: "pending", completed: 1, remaining: 1 });
    await progress.complete("second");
    expect(progress.snapshot()).toMatchObject({ state: "completed", completed: 2, remaining: 0 });
  });

  it("retries an unchanged completion after publication fails", async () => {
    const publish = vi.fn().mockResolvedValue(undefined);
    using progress = createProgress(publish);
    await progress.plan(["root"], []);
    publish.mockRejectedValueOnce(new Error("update ledger unavailable"));
    await progress.complete("root");
    await progress.plan([], ["root"]);
    expect(publish).toHaveBeenCalledTimes(3);
    expect(publish).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: "completed", completed: 1, remaining: 0 }),
    );
    await progress.plan([], ["root"]);
    expect(publish).toHaveBeenCalledTimes(3);
  });
});
