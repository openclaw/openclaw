import os from "node:os";
import { expect, it, type Mock } from "vitest";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import type { spawnAcpDirect } from "./acp-spawn.js";

export function registerAcpSpawnPolicyTests(fixture: {
  spawn: typeof spawnAcpDirect;
  state: { cfg: OpenClawConfig };
  initializeSessionMock: unknown;
  upsertSessionEntryMock: unknown;
  callGatewayMock: unknown;
  readAcpResumeSessionOwnerMock: Mock;
  countActiveRunsForSessionMock: Mock;
}) {
  it.each(["policy", "capacity"] as const)(
    "keeps admitted policy and refreshes capacity during ACP preparation (%s)",
    async (change) => {
      const parent = "agent:main:subagent:parent";
      const agents = (fixture.state.cfg.agents ??= {});
      const defaults = (agents.defaults ??= {});
      const policy = (defaults.subagents ??= {});
      policy.maxChildrenPerAgent = 1;
      fixture.readAcpResumeSessionOwnerMock.mockImplementation(async () => {
        if (change === "policy") {
          policy.allowAgents = [];
        } else {
          fixture.countActiveRunsForSessionMock.mockReturnValue(1);
        }
        return {
          sessionKey: "agent:codex:acp:owned",
          entry: { sessionId: "sess-owned", updatedAt: 100, spawnedBy: parent },
        };
      });
      const result = await fixture.spawn(
        { task: "inspect", agentId: "codex", mode: "run", resumeSessionId: "fixture-resume" },
        { agentSessionKey: parent },
      );
      if (change === "policy") {
        expect(result.status).toBe("accepted");
      } else {
        expect(result).toMatchObject({
          status: "forbidden",
          error: expect.stringContaining("max active children"),
        });
        expect(fixture.initializeSessionMock).not.toHaveBeenCalled();
      }
      const next = await fixture.spawn(
        { task: "inspect", agentId: "codex", mode: "run" },
        { agentSessionKey: parent },
      );
      expect(next.status).toBe("forbidden");
    },
  );

  it.each(["codex", undefined])(
    "refuses restricted cross-agent ACP targets, including the default (%s)",
    async (agentId) => {
      fixture.state.cfg.acp = { ...fixture.state.cfg.acp, defaultAgent: "codex" };
      const result = await fixture.spawn(
        { task: "inspect", agentId },
        { agentSessionKey: "agent:main:main", inheritedToolPolicySource: "sender" },
      );
      expect(result).toMatchObject({
        status: "forbidden",
        error: "This sender may only start hidden helpers of the same agent.",
      });
      expect(fixture.upsertSessionEntryMock).not.toHaveBeenCalled();
      expect(fixture.initializeSessionMock).not.toHaveBeenCalled();
    },
  );

  it("keeps a restricted same-agent ACP helper in the requester's root", async () => {
    const result = await fixture.spawn(
      { task: "inspect", agentId: "codex" },
      {
        agentSessionKey: "agent:codex:main",
        inheritedToolPolicySource: "sender",
        inheritedToolDenylist: ["browser"],
        workspaceDir: os.tmpdir(),
        sessionPermissionPolicy: { mode: "full", root: os.tmpdir() },
      },
    );
    expect(result.status).toBe("accepted");
    expect(fixture.initializeSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: os.tmpdir() }),
    );
    expect(fixture.upsertSessionEntryMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        inheritedToolPolicySource: "sender",
        spawnDepth: 1,
        sessionRoot: os.tmpdir(),
        inheritedToolDeny: ["browser"],
      }),
    );
  });

  it("refuses ACP when a restricted helper's guarded root cannot be enforced", async () => {
    const result = await fixture.spawn(
      { task: "inspect", agentId: "codex" },
      {
        agentSessionKey: "agent:codex:main",
        inheritedToolPolicySource: "sender",
        sessionPermissionPolicy: { mode: "guarded", root: os.tmpdir() },
      },
    );
    expect(result).toMatchObject({
      status: "forbidden",
      error: expect.stringContaining("session root restrictions"),
    });
    expect(fixture.initializeSessionMock).not.toHaveBeenCalled();
  });

  it.each(["read-only", "guarded", "workspace"] as const)(
    "refuses ACP from an ordinary %s session regardless of cwd",
    async (mode) => {
      for (const cwd of [undefined, os.tmpdir(), os.homedir()]) {
        const result = await fixture.spawn(
          { task: "inspect", agentId: "codex", cwd },
          {
            agentSessionKey: "agent:main:main",
            workspaceDir: os.tmpdir(),
            sessionPermissionPolicy: { mode, root: os.tmpdir() },
          },
        );
        expect(result.status).toBe("forbidden");
      }
      expect(fixture.upsertSessionEntryMock).not.toHaveBeenCalled();
      expect(fixture.initializeSessionMock).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, "full"] as const)(
    "preserves ACP cwd overrides when the session mode is %s",
    async (mode) => {
      const result = await fixture.spawn(
        { task: "inspect", agentId: "codex", cwd: os.homedir() },
        {
          agentSessionKey: "agent:main:main",
          workspaceDir: os.tmpdir(),
          ...(mode ? { sessionPermissionPolicy: { mode, root: os.tmpdir() } } : {}),
        },
      );
      expect(result.status).toBe("accepted");
      expect(fixture.initializeSessionMock).toHaveBeenCalledWith(
        expect.objectContaining({ cwd: os.homedir() }),
      );
    },
  );

  it('forbids sandbox="require" for runtime=acp', async () => {
    const result = await fixture.spawn(
      { task: "inspect", agentId: "codex", sandbox: "require" },
      { agentSessionKey: "agent:main:main" },
    );

    expect(result).toMatchObject({
      status: "forbidden",
      error: expect.stringContaining('sandbox="require"'),
    });
    expect(fixture.callGatewayMock).not.toHaveBeenCalled();
    expect(fixture.initializeSessionMock).not.toHaveBeenCalled();
  });

  // An ACP child must carry the level its run used so the session row (and the
  // subagents panel) can show it: src/agents/subagents/spawn/acp-spawn.ts stamps
  // `resolveAcpSpawnRuntimeOptions(...).initialSessionPatch` on the child entry.
  const acpCodexEntry = (): NonNullable<
    NonNullable<OpenClawConfig["agents"]>["entries"]
  >[string] => ({
    runtime: { type: "acp", acp: { agent: "codex" } },
  });
  const childEntryPatch = (): Record<string, unknown> | undefined =>
    (fixture.upsertSessionEntryMock as { mock: { calls: unknown[][] } }).mock.calls[0]?.[1] as
      | Record<string, unknown>
      | undefined;
  const spawnCodexAcp = (request: Record<string, unknown>) =>
    fixture.spawn({ task: "Inspect flaky tests", agentId: "codex-acp", ...request } as never, {
      agentSessionKey: "agent:main:main",
    });

  it("stamps an explicit ACP thinking level on the child entry", async () => {
    fixture.state.cfg.agents = {
      entries: { "codex-acp": acpCodexEntry() },
      defaults: { subagents: { allowAgents: ["codex"], maxSpawnDepth: 2 } },
    };
    const result = await spawnCodexAcp({ thinking: "max" });

    expect(result.status).toBe("accepted");
    expect(childEntryPatch()?.thinkingLevel).toBe("max");
  });

  it("stamps a configured subagent thinking default on the child entry", async () => {
    fixture.state.cfg.agents = {
      entries: { "codex-acp": { ...acpCodexEntry(), subagents: { thinking: "low" } } },
      defaults: { subagents: { allowAgents: ["codex"], maxSpawnDepth: 2 } },
    };
    const result = await spawnCodexAcp({});

    expect(result.status).toBe("accepted");
    expect(childEntryPatch()?.thinkingLevel).toBe("low");
  });

  it("never freezes a resolved thinking default onto the child entry", async () => {
    fixture.state.cfg.agents = {
      entries: { "codex-acp": { ...acpCodexEntry(), model: "anthropic/claude-sonnet-4-6" } },
      defaults: {
        thinkingDefault: "off",
        subagents: { allowAgents: ["codex"], maxSpawnDepth: 2 },
      },
    };
    const result = await spawnCodexAcp({});

    // The resolved default still drives the runtime, but the entry stays free of
    // a fabricated explicit level (the panel then reads "unknown").
    expect(result.status).toBe("accepted");
    expect(
      (fixture.initializeSessionMock as { mock: { calls: unknown[][] } }).mock.calls[0]?.[0],
    ).toMatchObject({ runtimeOptions: { model: "anthropic/claude-sonnet-4-6", thinking: "off" } });
    expect(childEntryPatch()).not.toHaveProperty("thinkingLevel");
  });
}
