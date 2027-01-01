import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildCliMcpGrantContext } from "../agents/cli-runner/mcp-grant-context.js";
import type { RunCliAgentParams } from "../agents/cli-runner/types.js";
import type { createOpenClawTools } from "../agents/openclaw-tools.js";
import type { MemoryAudience } from "../plugins/memory-provider-types.js";

const createTools = vi.hoisted(() =>
  vi.fn((_args: Parameters<typeof createOpenClawTools>[0]): unknown[] => []),
);

// mock-isolation: Observe plugin tool options without constructing plugin or channel tools.
vi.mock("../agents/openclaw-tools.js", () => ({
  createOpenClawToolsAsync: async (...args: Parameters<typeof createTools>) => createTools(...args),
}));

import { resolveGatewayScopedTools } from "./tool-resolution.js";

const memoryAudience: MemoryAudience = Object.freeze({ kind: "owner-private", agentId: "main" });

describe("resolveGatewayScopedTools memory audience", () => {
  beforeEach(() => {
    createTools.mockClear();
  });

  it.each([
    { surface: "loopback" as const, expected: memoryAudience },
    { surface: "http" as const, expected: undefined },
  ])("gives $surface plugin tools the audience $expected", async ({ surface, expected }) => {
    await resolveGatewayScopedTools({
      cfg: {},
      sessionKey: "agent:main:telegram:direct:owner",
      senderIsOwner: true,
      surface,
      memoryAudience,
    });

    expect(createTools).toHaveBeenCalledOnce();
    expect(createTools.mock.calls[0]?.[0]?.memoryAudience).toBe(expected);
  });
});

describe("resolveGatewayScopedTools input provenance", () => {
  beforeEach(() => {
    createTools.mockClear();
  });

  it("gives loopback plugin tools the run id and the grant's input provenance", async () => {
    const inputProvenance = {
      kind: "internal_system" as const,
      sourceTool: "exec",
      runId: "owner",
    };
    await resolveGatewayScopedTools({
      cfg: {},
      sessionKey: "agent:main:telegram:direct:owner",
      runId: "wake-run",
      senderIsOwner: false,
      surface: "loopback",
      inputProvenance,
    });

    expect(createTools).toHaveBeenCalledOnce();
    expect(createTools.mock.calls[0]?.[0]).toMatchObject({ runId: "wake-run", inputProvenance });
  });

  it("forwards runTrigger and scheduledRun from persistent HTTP hook admission through the CLI bridge", async () => {
    const grant = buildCliMcpGrantContext({
      run: {
        runId: "hook-run",
        sessionKey: "agent:main:main",
        workspaceDir: "/workspace",
        sessionFile: "/workspace/session.jsonl",
        provider: "openai",
        trigger: "event",
        bootstrapContextRunKind: "cron",
        senderIsOwner: false,
      } as RunCliAgentParams,
      config: {},
      requireExplicitMessageTarget: false,
      agentId: "main",
      modelProvider: "openai",
      modelId: "gpt-5",
    });
    await resolveGatewayScopedTools({
      ...grant,
      nativeCronCreatorToolAllowlist: grant.nativeCronCreatorToolAllowlist ?? undefined,
      cfg: {},
      surface: "loopback",
    });

    expect(createTools).toHaveBeenCalledOnce();
    expect(createTools.mock.calls[0]?.[0]).toMatchObject({
      runId: "hook-run",
      runTrigger: "event",
      scheduledRun: true,
    });
  });

  it("leaves scheduledRun undefined for ordinary CLI loopback user turns", async () => {
    const grant = buildCliMcpGrantContext({
      run: {
        runId: "user-run",
        sessionKey: "agent:main:main",
        workspaceDir: "/workspace",
        sessionFile: "/workspace/session.jsonl",
        provider: "openai",
        trigger: "user",
        senderIsOwner: true,
      } as RunCliAgentParams,
      config: {},
      requireExplicitMessageTarget: false,
      agentId: "main",
      modelProvider: "openai",
      modelId: "gpt-5",
    });
    await resolveGatewayScopedTools({
      ...grant,
      nativeCronCreatorToolAllowlist: grant.nativeCronCreatorToolAllowlist ?? undefined,
      cfg: {},
      surface: "loopback",
    });

    expect(createTools).toHaveBeenCalledOnce();
    expect(createTools.mock.calls[0]?.[0]?.runTrigger).toBe("user");
    expect(createTools.mock.calls[0]?.[0]?.scheduledRun).toBeUndefined();
  });
});
