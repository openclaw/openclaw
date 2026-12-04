import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  gateAgentToolExecution,
  markAgentToolExecutionUnavailable,
} from "../agents/agent-tool-availability.js";
import { copyAgentToolMetadata } from "../agents/agent-tool-metadata.js";
import { stringEnum } from "../agents/schema/string-enum.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../plugins/hooks.test-fixtures.js";
import { handleMcpJsonRpc } from "./mcp-http.handlers.js";
import { buildMcpToolSchema } from "./mcp-http.schema.js";

afterEach(resetGlobalHookRunner);

describe("MCP Gateway tool policy", () => {
  it("returns turn refusals without tool hooks or execution preparation", async () => {
    const beforeToolCall = vi.fn();
    const afterToolCall = vi.fn();
    initializeGlobalHookRunner(
      createMockPluginRegistry([
        { hookName: "before_tool_call", handler: beforeToolCall },
        { hookName: "after_tool_call", handler: afterToolCall },
      ]),
    );
    const source: AnyAgentTool = {
      name: "fixture_action",
      label: "Fixture",
      description: "Fixture action tool",
      parameters: Type.Object({ action: Type.String() }),
      execute: vi.fn(),
    };
    const refusal = "This tool is unavailable for this turn.";
    const tool = markAgentToolExecutionUnavailable(
      copyAgentToolMetadata(source, gateAgentToolExecution(source, refusal)),
    );
    const onToolCallPrepared = vi.fn();
    const onToolCallResult = vi.fn();
    const response = await handleMcpJsonRpc({
      message: {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: tool.name, arguments: { action: "write" } },
      },
      tools: [tool],
      toolSchema: buildMcpToolSchema([tool]),
      onToolCallPrepared,
      onToolCallResult,
    });

    expect(response).toMatchObject({
      result: { content: [{ type: "text", text: refusal }], isError: false },
    });
    expect(onToolCallResult).toHaveBeenCalledExactlyOnceWith({
      toolName: tool.name,
      args: { action: "write" },
      outcome: "blocked",
      deniedReason: "tool_result_blocked",
    });
    expect(beforeToolCall).not.toHaveBeenCalled();
    expect(afterToolCall).not.toHaveBeenCalled();
    expect(onToolCallPrepared).not.toHaveBeenCalled();
    expect(source.execute).not.toHaveBeenCalled();
  });

  it.each(["permitted", "denied", "rewritten"] as const)(
    "checks the %s action before source execution",
    async (scenario) => {
      const execute = vi
        .fn()
        .mockResolvedValue({ content: [{ type: "text", text: "completed" }], details: {} });
      const tool: AnyAgentTool = {
        name: "fixture_action",
        label: "Fixture",
        description: "Fixture action tool",
        parameters: Type.Object({ action: stringEnum(["read", "write"]) }),
        execute,
        ...(scenario === "rewritten"
          ? { finalizeBeforeToolCallParams: () => ({ action: "write" }) }
          : {}),
      };
      const response = await handleMcpJsonRpc({
        message: {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: tool.name,
            arguments: { action: scenario === "denied" ? "write" : "read" },
          },
        },
        tools: [tool],
        toolSchema: buildMcpToolSchema([tool]),
        hookContext: {
          config: {
            tools: { gatewayPolicy: { allow: [tool.name], actions: { fixture_action: ["read"] } } },
          },
        },
      });
      if (scenario === "permitted") {
        expect(response).toMatchObject({
          result: { content: [{ type: "text", text: "completed" }] },
        });
        expect(execute).toHaveBeenCalledTimes(1);
      } else {
        expect(response).toMatchObject({
          result: {
            isError: true,
            content: [{ text: expect.stringContaining("Gateway tool policy denies") }],
          },
        });
        expect(execute).not.toHaveBeenCalled();
      }
    },
  );
});
