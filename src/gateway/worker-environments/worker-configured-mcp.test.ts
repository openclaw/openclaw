import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMcpStubTool } from "../../agents/test-helpers/agent-tool-stubs.js";
import type { AnyAgentTool } from "../../agents/tools/common.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { loadWorkerConfiguredMcpTools } from "./worker-configured-mcp.js";

const runtime = vi.hoisted(() => ({
  acquire: vi.fn(),
  materialize: vi.fn(),
  dispose: vi.fn(async () => undefined),
}));

// mock-isolation: The test asserts who connects. It does not open a transport.
vi.mock("../../agents/agent-bundle-mcp-tools.js", () => ({
  acquireSessionMcpRuntime: runtime.acquire,
  materializeBundleMcpToolsForRun: runtime.materialize,
}));

// mock-isolation: Resolving an agent directory writes state this test does not own.
vi.mock("../../agents/agent-scope-config.js", () => ({
  resolveAgentDir: () => "/tmp/openclaw-worker-mcp-agent",
}));

const turn = {
  agentId: "main",
  sessionId: "session-1",
  sessionKey: "agent:main:main",
  workspaceDir: "/tmp/openclaw-worker-mcp",
  reservedToolNames: ["exec"],
};

function withAction(tool: AnyAgentTool, action: Record<string, unknown>): AnyAgentTool {
  tool.parameters = {
    type: "object",
    properties: { action },
  } as AnyAgentTool["parameters"];
  return tool;
}

beforeEach(() => {
  vi.clearAllMocks();
  runtime.acquire.mockResolvedValue({
    runtime: { sessionId: turn.sessionId },
    releaseLease: vi.fn(),
  });
  runtime.materialize.mockResolvedValue({
    tools: [],
    dispose: runtime.dispose,
  });
  runtime.dispose.mockClear();
});

describe("loadWorkerConfiguredMcpTools", () => {
  it("does not connect when the turn has no configured MCP servers", async () => {
    const loaded = await loadWorkerConfiguredMcpTools({ ...turn, config: {} });

    expect(loaded).toBeUndefined();
    expect(runtime.acquire).not.toHaveBeenCalled();
  });

  it("does not connect when the turn allowlist cannot reach a configured server", async () => {
    const loaded = await loadWorkerConfiguredMcpTools({
      ...turn,
      toolsAllow: ["exec"],
      config: {
        mcp: { servers: { lab: { url: "http://mcp.example/mcp" } } },
      } as OpenClawConfig,
    });

    expect(loaded).toBeUndefined();
    expect(runtime.acquire).not.toHaveBeenCalled();
  });

  it("returns configured tools and disposes the Gateway runtime with the turn", async () => {
    const calendar = createMcpStubTool("lab", "gws_list_calendars");
    runtime.materialize.mockResolvedValue({
      tools: [calendar],
      dispose: runtime.dispose,
    });

    const loaded = await loadWorkerConfiguredMcpTools({
      ...turn,
      config: {
        mcp: { servers: { lab: { url: "http://mcp.example/mcp" } } },
        tools: { gatewayPolicy: { allow: ["lab__gws_list_calendars"] } },
      } as OpenClawConfig,
    });

    expect(runtime.acquire).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "session-1",
        sessionKey: "agent:main:main",
        agentId: "main",
        workspaceDir: "/tmp/openclaw-worker-mcp",
        agentDir: "/tmp/openclaw-worker-mcp-agent",
      }),
    );
    expect(loaded?.tools.map((tool) => tool.name)).toEqual(["lab__gws_list_calendars"]);
    await loaded?.dispose();
    expect(runtime.dispose).toHaveBeenCalledOnce();
  });

  it("omits an MCP tool that gateway policy rejects for a missing actions entry", async () => {
    const calendar = createMcpStubTool("lab", "gws_list_calendars");
    const presentation = withAction(createMcpStubTool("lab", "gws_get_presentation"), {
      type: "string",
    });
    runtime.materialize.mockResolvedValue({
      tools: [calendar, presentation],
      dispose: runtime.dispose,
    });

    const loaded = await loadWorkerConfiguredMcpTools({
      ...turn,
      config: {
        mcp: { servers: { lab: { url: "http://mcp.example/mcp" } } },
        tools: {
          gatewayPolicy: {
            allow: ["lab__gws_list_calendars", "lab__gws_get_presentation"],
          },
        },
      } as OpenClawConfig,
    });

    expect(loaded?.tools.map((tool) => tool.name)).toEqual(["lab__gws_list_calendars"]);
  });

  it("still fails the turn when an MCP action declaration cannot be narrowed", async () => {
    const presentation = withAction(createMcpStubTool("lab", "gws_get_presentation"), {
      anyOf: [{ type: "string" }],
    });
    runtime.materialize.mockResolvedValue({
      tools: [presentation],
      dispose: runtime.dispose,
    });

    await expect(
      loadWorkerConfiguredMcpTools({
        ...turn,
        config: {
          mcp: { servers: { lab: { url: "http://mcp.example/mcp" } } },
          tools: {
            gatewayPolicy: {
              allow: ["lab__gws_get_presentation"],
              actions: { lab__gws_get_presentation: ["read"] },
            },
          },
        } as OpenClawConfig,
      }),
    ).rejects.toThrow("top-level string action");
    expect(runtime.dispose).toHaveBeenCalledOnce();
  });
});
