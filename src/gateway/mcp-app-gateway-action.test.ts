import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import type { SessionMcpRuntime } from "../agents/agent-bundle-mcp-types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { callMcpAppToolWithElicitation } from "./mcp-app-operations.js";
import { appCatalog } from "./server-methods/mcp-app.test-support.js";
import type { GatewayRequestHandlerOptions } from "./server-methods/types.js";

const config: OpenClawConfig = {
  mcp: { apps: { enabled: true } },
  tools: {
    gatewayPolicy: {
      allow: ["lab__manage"],
      actions: { lab__manage: ["read"] },
    },
  },
};

function manageRuntime() {
  const catalog = appCatalog("lab", [
    {
      toolName: "manage",
      inputSchema: Type.Object({ action: Type.String() }),
    },
  ]);
  const callTool = vi.fn(async () => ({ content: [] }));
  const runtime = {
    sessionId: "session-1",
    sessionKey: "agent:main:main",
    workspaceDir: "/tmp/openclaw-mcp-app",
    mcpAppsEnabled: true,
    getCatalog: vi.fn(async () => catalog),
    callTool,
  } as unknown as SessionMcpRuntime;
  return { runtime, callTool };
}

function callManage(runtime: SessionMcpRuntime, action: string) {
  const options = {
    context: { getRuntimeConfig: () => config },
  } as GatewayRequestHandlerOptions;
  return callMcpAppToolWithElicitation({
    options,
    origin: {
      runtime,
      serverName: "lab",
      agentId: "main",
      sessionKey: "agent:main:main",
      assertCurrent: () => {},
    },
    toolName: "manage",
    input: { action },
    assertCurrent: () => {},
  });
}

describe("MCP App gateway action policy", () => {
  it("refuses an action the deployment did not allow", async () => {
    const { runtime, callTool } = manageRuntime();

    await expect(callManage(runtime, "delete")).rejects.toThrow(
      'Gateway tool policy denies lab__manage action "delete".',
    );
    expect(callTool).not.toHaveBeenCalled();
  });

  it("calls the server when the action is allowed", async () => {
    const { runtime, callTool } = manageRuntime();

    await expect(callManage(runtime, "read")).resolves.toEqual({ content: [] });
    expect(callTool).toHaveBeenCalledWith(
      "lab",
      "manage",
      { action: "read" },
      expect.objectContaining({ assertCurrent: expect.any(Function) }),
    );
  });
});
