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

function collisionRuntime() {
  const catalog = appCatalog("collision", [
    {
      toolName: "alpha?",
      inputSchema: Type.Object({ action: Type.String() }),
    },
    {
      toolName: "alpha!",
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

function callCollision(
  runtime: SessionMcpRuntime,
  policy: OpenClawConfig,
  toolName: string,
  action: string,
) {
  const options = {
    context: { getRuntimeConfig: () => policy },
  } as GatewayRequestHandlerOptions;
  return callMcpAppToolWithElicitation({
    options,
    origin: {
      runtime,
      serverName: "collision",
      agentId: "main",
      sessionKey: "agent:main:main",
      assertCurrent: () => {},
    },
    toolName,
    input: { action },
    assertCurrent: () => {},
  });
}

const collisionPolicy: OpenClawConfig = {
  mcp: { apps: { enabled: true } },
  tools: {
    gatewayPolicy: {
      allow: ["collision__alpha-", "collision__alpha--2"],
      actions: {
        "collision__alpha-": ["read", "delete"],
        "collision__alpha--2": ["read"],
      },
    },
  },
};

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

  it("keeps a collision-suffixed tool on its own action grant", async () => {
    const { runtime, callTool } = collisionRuntime();

    await expect(callCollision(runtime, collisionPolicy, "alpha?", "delete")).rejects.toThrow(
      'Gateway tool policy denies collision__alpha--2 action "delete".',
    );
    expect(callTool).not.toHaveBeenCalled();

    await expect(callCollision(runtime, collisionPolicy, "alpha!", "delete")).resolves.toEqual({
      content: [],
    });
    expect(callTool).toHaveBeenCalledWith(
      "collision",
      "alpha!",
      { action: "delete" },
      expect.objectContaining({ assertCurrent: expect.any(Function) }),
    );
  });

  it("allows a collision-suffixed tool when only its resolved name is granted", async () => {
    const { runtime, callTool } = collisionRuntime();
    const suffixedOnly: OpenClawConfig = {
      mcp: { apps: { enabled: true } },
      tools: {
        gatewayPolicy: {
          allow: ["collision__alpha--2"],
          actions: { "collision__alpha--2": ["read"] },
        },
      },
    };

    await expect(callCollision(runtime, suffixedOnly, "alpha?", "read")).resolves.toEqual({
      content: [],
    });
    expect(callTool).toHaveBeenCalledWith(
      "collision",
      "alpha?",
      { action: "read" },
      expect.objectContaining({ assertCurrent: expect.any(Function) }),
    );
  });
});
