import os from "node:os";
import { describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../config/sessions/types.js";
import { CronSessionLifecycleClaimError } from "./run-authority.js";
import { prepareCronSessionWorktree } from "./run-workspace.js";

vi.mock("../state/openclaw-state-worker-context.js", () => ({
  captureOpenClawStateWorkerContext: () => ({}),
}));
vi.mock("../agents/worktrees/registry-read.js", () => ({
  readRegistryWorktree: async () => undefined,
}));
vi.mock("../agents/worktrees/run-lease.js", () => ({
  acquireWorktreeRunLease: async () => ({ release: async () => {} }),
}));

describe("prepareCronSessionWorktree", () => {
  it("refuses a missing managed worktree without labelling it a lost claim", async () => {
    const error = await prepareCronSessionWorktree({
      sessionKey: "agent:main:cron:job",
      entry: {
        sessionId: "s1",
        updatedAt: 1,
        worktree: { id: "wt-1", branch: "main", repoRoot: os.tmpdir() },
      } satisfies SessionEntry,
      workspaceDir: os.tmpdir(),
      assertCurrent: () => {},
    }).then(
      () => undefined,
      (rejection: unknown) => rejection,
    );

    expect(error).toBeInstanceOf(CronSessionLifecycleClaimError);
    expect(error).toMatchObject({
      message: "Bound automation worktree is missing, retired, or mismatched.",
      reason: undefined,
    });
  });
});
