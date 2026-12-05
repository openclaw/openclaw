import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  gateAgentToolExecution,
  markAgentToolExecutionUnavailable,
} from "../agents/agent-tool-availability.js";
import { copyAgentToolMetadata } from "../agents/agent-tool-metadata.js";
import { resolveTurnToolSurface } from "../agents/agent-tools.turn-authority.js";
import { stringEnum } from "../agents/schema/string-enum.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../plugins/hooks.test-fixtures.js";
import { handleMcpJsonRpc } from "./mcp-http.handlers.js";
import { buildMcpToolSchema } from "./mcp-http.schema.js";
import { retainWorkerTurnTools } from "./worker-environments/worker-turn-tool-surface.js";

afterEach(resetGlobalHookRunner);

describe("MCP Gateway tool policy", () => {
  it.each(["list", "get", "runs"])(
    "keeps the host-system %s read lifecycle and blocks management",
    async (action) => {
      const beforeToolCall = vi.fn();
      const afterToolCall = vi.fn();
      initializeGlobalHookRunner(
        createMockPluginRegistry([
          { hookName: "before_tool_call", handler: beforeToolCall },
          { hookName: "after_tool_call", handler: afterToolCall },
        ]),
      );
      const source: AnyAgentTool = {
        name: "automations",
        label: "Automations",
        description: "Read and manage automations",
        parameters: Type.Object({ action: Type.String() }),
        execute: vi.fn(async () => ({
          content: [{ type: "text" as const, text: "scoped read" }],
          details: {},
        })),
      };
      const { tools } = resolveTurnToolSurface({
        turnTools: [source],
        ownerOnlyDenied: new Set([source.name]),
        hostSystemTurn: true,
      });
      const onToolCallResult = vi.fn();
      const call = (requestedAction: string) =>
        handleMcpJsonRpc({
          message: {
            jsonrpc: "2.0",
            id: requestedAction,
            method: "tools/call",
            params: { name: source.name, arguments: { action: requestedAction } },
          },
          tools,
          toolSchema: buildMcpToolSchema(tools),
          onToolCallResult,
        });

      expect(await call(action)).toMatchObject({
        result: { content: [{ type: "text", text: "scoped read" }], isError: false },
      });
      expect(beforeToolCall).toHaveBeenCalledOnce();
      expect(afterToolCall).toHaveBeenCalledOnce();
      expect(onToolCallResult).toHaveBeenLastCalledWith(
        expect.objectContaining({ outcome: "completed" }),
      );

      expect(await call("add")).toMatchObject({ result: { isError: true } });
      expect(onToolCallResult).toHaveBeenLastCalledWith({
        toolName: source.name,
        args: { action: "add" },
        outcome: "blocked",
        deniedReason: "tool_result_blocked",
      });
      expect(beforeToolCall).toHaveBeenCalledTimes(2);
      expect(afterToolCall).toHaveBeenCalledTimes(2);
      expect(source.execute).toHaveBeenCalledOnce();
    },
  );

  it.each(["direct", "worker-retained"] as const)(
    "returns %s turn refusals without tool hooks or execution preparation",
    async (mode) => {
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
      const gated = markAgentToolExecutionUnavailable(
        copyAgentToolMetadata(source, gateAgentToolExecution(source, refusal)),
      );
      const tool =
        mode === "worker-retained"
          ? retainWorkerTurnTools([gated], { agentId: "main", runPrepared: (run) => run() })[0]!
          : gated;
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
        result: { content: [{ type: "text", text: refusal }], isError: true },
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
    },
  );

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
