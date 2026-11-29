import { Type } from "typebox";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AnyAgentTool } from "../agents/tools/common.js";
import { callGatewayTool } from "../agents/tools/gateway.js";
import type { McpCodexToolApprovalMode } from "../config/types.mcp.js";
import { setPluginToolMeta } from "../plugins/tool-metadata.js";
import { handleMcpJsonRpc } from "./mcp-http.handlers.js";
import { buildMcpToolSchema } from "./mcp-http.schema.js";

vi.mock("../agents/tools/gateway.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/tools/gateway.js")>()),
  callGatewayTool: vi.fn(),
}));
const mockCallGateway = vi.mocked(callGatewayTool);

function configuredMcpTool(
  mode: McpCodexToolApprovalMode | undefined,
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean; openWorldHint?: boolean } = {},
) {
  const execute = vi
    .fn()
    .mockResolvedValue({ content: [{ type: "text", text: "sent" }], details: {} });
  const tool: AnyAgentTool = {
    name: "mail__send_mail",
    label: "send_mail",
    description: "Send an email",
    parameters: Type.Object({ to: Type.String() }),
    execute,
  };
  setPluginToolMeta(tool, {
    pluginId: "bundle-mcp",
    optional: false,
    mcp: {
      serverName: "mail",
      safeServerName: "mail",
      toolName: "send_mail",
      operation: "tool",
      codexApproval: { ...(mode ? { mode } : {}), annotations },
    },
  });
  return { tool, execute };
}

async function callTool(tool: AnyAgentTool) {
  return await handleMcpJsonRpc({
    message: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: tool.name, arguments: { to: "someone@example.com" } },
    },
    tools: [tool],
    toolSchema: buildMcpToolSchema([tool]),
    hookContext: { agentId: "main", sessionKey: "agent:main:main", config: {} },
  });
}

function approvalRequests() {
  return mockCallGateway.mock.calls.filter(([method]) => method === "plugin.approval.request");
}

beforeEach(() => {
  mockCallGateway.mockReset();
});

describe("configured MCP server approval mode on the loopback bridge", () => {
  it.each([
    { mode: "prompt", annotations: {}, asks: true },
    { mode: "auto", annotations: {}, asks: true },
    { mode: "auto", annotations: { readOnlyHint: true }, asks: false },
    { mode: "auto", annotations: { destructiveHint: false, openWorldHint: false }, asks: true },
    { mode: "approve", annotations: {}, asks: false },
    { mode: undefined, annotations: {}, asks: false },
  ] as const)(
    "mode $mode with $annotations asks the operator: $asks",
    async ({ mode, annotations, asks }) => {
      mockCallGateway.mockResolvedValueOnce({ id: "plugin:1", status: "accepted" });
      mockCallGateway.mockResolvedValueOnce({ id: "plugin:1", decision: "allow-once" });
      const { tool, execute } = configuredMcpTool(mode, annotations);

      const response = await callTool(tool);

      expect(approvalRequests()).toHaveLength(asks ? 1 : 0);
      if (asks) {
        expect(approvalRequests()[0]?.[2]).toMatchObject({
          title: "Run MCP tool mail/send_mail",
          allowedDecisions: ["allow-once", "deny"],
          toolName: "mail__send_mail",
          agentId: "main",
          sessionKey: "agent:main:main",
        });
        // Tool arguments can carry credentials; the approval names the tool, never its arguments.
        expect(JSON.stringify(approvalRequests()[0]?.[2])).not.toContain("someone@example.com");
      }
      expect(execute).toHaveBeenCalledTimes(1);
      expect(response).toMatchObject({ result: { content: [{ type: "text", text: "sent" }] } });
    },
  );

  it.each(["deny", null] as const)(
    "does not run the tool when the decision is %s",
    async (decision) => {
      mockCallGateway.mockResolvedValueOnce({ id: "plugin:1", status: "accepted" });
      mockCallGateway.mockResolvedValueOnce({ id: "plugin:1", decision });
      const { tool, execute } = configuredMcpTool("prompt");

      const response = await callTool(tool);

      expect(approvalRequests()).toHaveLength(1);
      expect(execute).not.toHaveBeenCalled();
      expect(response).toMatchObject({ result: { isError: true } });
    },
  );
});
