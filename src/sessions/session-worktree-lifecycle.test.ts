import { afterEach, expect, it, vi } from "vitest";
import * as registryRead from "../agents/worktrees/registry-read.js";
import { ManagedWorktreeService } from "../agents/worktrees/service.js";
import { makeWorktreeRecord } from "../agents/worktrees/service.test-support.js";
import { finalizeDetachedSessionWorktree } from "./session-worktree-lifecycle.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const context = { admission: { assertCurrent: () => {} } } as never;

it("names this call's retained reason when a detached worktree is kept", async () => {
  const stored = { outcome: "retained-busy" as const, at: 3 };
  const reason = "Workspace integration is pending. Finish the original github_publish action.";
  vi.spyOn(ManagedWorktreeService.prototype, "removeIfLossless").mockImplementation(
    async (_id, options) => {
      options?.onCleanup?.({ ...stored, reason });
      return false;
    },
  );
  const read = vi.spyOn(registryRead, "readRegistryWorktree");
  const finalize = () => finalizeDetachedSessionWorktree({ id: "worktree-id", env: {}, context });

  read.mockResolvedValueOnce(makeWorktreeRecord("/repo", "worktree-id", { runEndCleanup: stored }));
  await expect(finalize()).rejects.toThrow(`outcome=retained-busy reason=${reason}`);

  // An older stored failure keeps its reason out of the message.
  read.mockResolvedValueOnce(
    makeWorktreeRecord("/repo", "worktree-id", {
      runEndCleanup: { outcome: "failed", at: 1, reason: "earlier failure" },
    }),
  );
  await expect(finalize()).rejects.toThrow(/outcome=failed$/);
});
