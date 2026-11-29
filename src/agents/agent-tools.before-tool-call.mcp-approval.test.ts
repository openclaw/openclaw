import { Type } from "typebox";
import { beforeEach, expect, it, vi } from "vitest";
import { setPluginToolMeta } from "../plugins/tool-metadata.js";
import { wrapToolWithBeforeToolCallHook } from "./agent-tools.before-tool-call.js";
import type { AnyAgentTool } from "./tools/common.js";
import { callGatewayTool } from "./tools/gateway.js";

vi.mock("./tools/gateway.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./tools/gateway.js")>()),
  callGatewayTool: vi.fn(),
}));
const mockCallGateway = vi.mocked(callGatewayTool);

beforeEach(() => {
  mockCallGateway.mockReset();
});

// Embedded runs execute configured MCP tools through the before_tool_call wrapper,
// for every model provider, so the server's approval mode applies there as well.
it.each([
  { decision: "allow-once", runs: true },
  { decision: "deny", runs: false },
] as const)(
  "an embedded run asks before a prompt-mode MCP tool runs ($decision)",
  async ({ decision, runs }) => {
    mockCallGateway.mockResolvedValueOnce({ id: "plugin:1", status: "accepted" });
    mockCallGateway.mockResolvedValueOnce({ id: "plugin:1", decision });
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
        codexApproval: { mode: "prompt", annotations: {} },
      },
    });
    const wrapped = wrapToolWithBeforeToolCallHook(tool, {
      agentId: "main",
      sessionKey: "agent:main:main",
    });

    const call = wrapped.execute("call-1", { to: "someone@example.com" });

    if (runs) {
      await call;
    } else {
      await expect(call).rejects.toThrow("Denied by user");
    }
    const requests = mockCallGateway.mock.calls.filter(
      ([method]) => method === "plugin.approval.request",
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]?.[2]).toMatchObject({ title: "Run MCP tool mail/send_mail" });
    expect(execute).toHaveBeenCalledTimes(runs ? 1 : 0);
  },
);
