// Cron snapshot tests cover runtime skill state attached to scheduled runs.
import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  resolveNodeExecEligibilityMock,
  getRemoteSkillEligibilityMock,
  resolveReusableWorkspaceSkillSnapshotMock,
  resolveEffectiveAgentSkillFilterMock,
} = vi.hoisted(() => ({
  resolveNodeExecEligibilityMock: vi.fn().mockReturnValue({ canExec: false }),
  getRemoteSkillEligibilityMock: vi.fn(),
  resolveReusableWorkspaceSkillSnapshotMock: vi.fn(),
  resolveEffectiveAgentSkillFilterMock: vi.fn(),
}));

// mock-isolation: Snapshot refresh tests supply eligibility and snapshots without filesystem or approval-store access.
vi.mock("./cron-snapshot.runtime.js", () => ({
  resolveNodeExecEligibilityAsync: resolveNodeExecEligibilityMock,
  getRemoteSkillEligibility: getRemoteSkillEligibilityMock,
  resolveReusableWorkspaceSkillSnapshot: resolveReusableWorkspaceSkillSnapshotMock,
  resolveEffectiveAgentSkillFilter: resolveEffectiveAgentSkillFilterMock,
}));

const { resolveCronSkillsSnapshot } = await import("./cron-snapshot.js");

describe("resolveCronSkillsSnapshot", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resolveEffectiveAgentSkillFilterMock.mockReturnValue(undefined);
    getRemoteSkillEligibilityMock.mockReturnValue({
      platforms: [],
      hasBin: () => false,
      hasAnyBin: () => false,
    });
    resolveReusableWorkspaceSkillSnapshotMock.mockReturnValue({
      snapshot: { prompt: "fresh", skills: [] },
      shouldRefresh: true,
    });
  });

  it("skips discovery for a fresh fast run", async () => {
    const snapshot = await resolveCronSkillsSnapshot({
      workspaceDir: "/workspace",
      config: {},
      agentId: "writer",
      isFastTestEnv: true,
    });
    expect(snapshot).toEqual({ prompt: "", skills: [] });
    expect(resolveReusableWorkspaceSkillSnapshotMock).not.toHaveBeenCalled();
  });

  it("refreshes when the cached skill filter changes", async () => {
    resolveEffectiveAgentSkillFilterMock.mockReturnValue(["docs-search", "github"]);

    const result = await resolveCronSkillsSnapshot({
      workspaceDir: "/tmp/workspace",
      config: {} as never,
      agentId: "writer",
      existingSnapshot: {
        prompt: "old",
        skills: [{ name: "github" }],
        skillFilter: ["github"],
        version: 0,
      },
      isFastTestEnv: false,
    });

    expect(resolveReusableWorkspaceSkillSnapshotMock).toHaveBeenCalledOnce();
    expect(resolveReusableWorkspaceSkillSnapshotMock).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: "writer",
        existingSnapshot: expect.objectContaining({ prompt: "old" }),
        watch: false,
      }),
    );
    expect(result).toEqual({ prompt: "fresh", skills: [] });
  });
});
