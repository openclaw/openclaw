import crypto from "node:crypto";
import type { ContentBlock } from "@modelcontextprotocol/client";
import { ContentBlockSchema } from "@modelcontextprotocol/core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { copyInternalToolResultState } from "../../packages/agent-core/src/internal-hooks.js";
import { USER_TOOL_INTERRUPTION_MESSAGE } from "../../packages/agent-core/src/tool-interruption.js";
import { runWithSessionMcpToolCallAuthority } from "../agents/agent-bundle-mcp-request-context.js";
import { executeAgentToolGate } from "../agents/agent-tool-availability.js";
import { runBeforeToolCallHook, type HookContext } from "../agents/agent-tools.before-tool-call.js";
import { runLoopbackTool } from "../agents/cli-runner/loopback-tool-interruption.js";
import { extractToolErrorMessage } from "../agents/embedded-agent-tool-results.js";
import { createGatewayToolPolicyAssertion } from "../agents/gateway-tool-policy.js";
import { runAgentHarnessAfterToolCallHook } from "../agents/harness/hook-helpers.js";
import { readToolExecutionRefusal } from "../agents/tool-effect-receipt.js";
import { presentToolError, presentToolErrorResult } from "../agents/tool-error-text.js";
import {
  formatToolExecutionErrorMessage,
  protectNetworkToolExecutionError,
  resolveToolExecutionErrorKind,
} from "../agents/tool-execution-error.js";
import {
  readToolResultDetails,
  resolveToolResultFailureKind,
} from "../agents/tool-result-error.js";
import { isAutomationsToolName } from "../agents/tools/automations-tool-name.js";
import type { McpLoopbackToolCallOutcome } from "./mcp-http.loopback-runtime.js";
import {
  MCP_LOOPBACK_SERVER_NAME,
  MCP_LOOPBACK_SERVER_VERSION,
  MCP_LOOPBACK_SUPPORTED_PROTOCOL_VERSIONS,
  jsonRpcError,
  jsonRpcResult,
  type JsonRpcRequest,
} from "./mcp-http.protocol.js";
import {
  readMcpLoopbackToolName,
  type McpLoopbackTool,
  type McpToolSchemaEntry,
} from "./mcp-http.schema.js";

function stringifyMcpContent(value: unknown): string {
  return typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));
}

const MCP_LOOPBACK_CONTENT_TYPES = new Set<ContentBlock["type"]>(["text", "image", "resource"]);

function normalizeToolCallContent(result: unknown): ContentBlock[] {
  const content = (result as { content?: unknown })?.content;
  if (Array.isArray(content)) {
    return content.map((block) => {
      const parsed = ContentBlockSchema.safeParse(block);
      if (parsed.success && MCP_LOOPBACK_CONTENT_TYPES.has(parsed.data.type)) {
        return parsed.data;
      }
      return {
        type: "text" as const,
        text: stringifyMcpContent(block),
      };
    });
  }
  return [
    {
      type: "text",
      text: stringifyMcpContent(result),
    },
  ];
}

export async function handleMcpJsonRpc(params: {
  message: JsonRpcRequest;
  tools: McpLoopbackTool[];
  toolSchema: McpToolSchemaEntry[];
  serverInstructions?: string;
  hookContext?: HookContext;
  signal?: AbortSignal;
  authorizeToolCall?: () => boolean;
  onToolCallResult?: (
    call: {
      toolName: string;
      args: Record<string, unknown>;
    } & McpLoopbackToolCallOutcome,
  ) => void;
  onToolCallPrepared?: (call: { toolName: string; args: Record<string, unknown> }) => void;
}): Promise<object | null> {
  const { id, method, params: methodParams } = params.message;
  const toolError = (text: string) =>
    jsonRpcResult(id, { content: [{ type: "text", text }], isError: true });

  switch (method) {
    case "initialize": {
      const clientVersion = (methodParams?.protocolVersion as string) ?? "";
      const negotiated =
        MCP_LOOPBACK_SUPPORTED_PROTOCOL_VERSIONS.find((version) => version === clientVersion) ??
        MCP_LOOPBACK_SUPPORTED_PROTOCOL_VERSIONS[0];
      return jsonRpcResult(id, {
        protocolVersion: negotiated,
        capabilities: { tools: {} },
        serverInfo: {
          name: MCP_LOOPBACK_SERVER_NAME,
          version: MCP_LOOPBACK_SERVER_VERSION,
        },
        ...(params.serverInstructions ? { instructions: params.serverInstructions } : {}),
      });
    }
    case "notifications/initialized":
    case "notifications/cancelled":
      return null;
    case "tools/list":
      return jsonRpcResult(id, { tools: params.toolSchema });
    case "tools/call": {
      const requestedToolName =
        typeof methodParams?.name === "string" ? methodParams.name.trim() : "";
      const toolName =
        !params.toolSchema.some((tool) => tool.name === requestedToolName) &&
        isAutomationsToolName(requestedToolName)
          ? (params.toolSchema.find((tool) => isAutomationsToolName(tool.name))?.name ??
            requestedToolName)
          : requestedToolName;
      const rawToolArgs = methodParams?.arguments;
      if (rawToolArgs !== undefined && !isRecord(rawToolArgs)) {
        return jsonRpcError(id, -32602, "Invalid params: tools/call arguments must be an object");
      }
      const toolArgs = rawToolArgs ?? {};
      const tool =
        toolName && params.toolSchema.some((entry) => entry.name === toolName)
          ? params.tools.find((candidate) => readMcpLoopbackToolName(candidate) === toolName)
          : undefined;
      if (!tool) {
        return toolError(`Tool not available: ${toolName || "unknown"}`);
      }
      const toolCallId = `mcp-${crypto.randomUUID()}`;
      let delivered:
        | { content: ContentBlock[]; details?: Record<string, unknown>; isError: boolean }
        | undefined;
      const execution = await executeMcpLoopbackToolCall({
        tool,
        toolName,
        toolArgs,
        toolCallId,
        hookContext: params.hookContext,
        signal: params.signal,
        authorizeToolCall: params.authorizeToolCall,
        onToolCallResult: params.onToolCallResult,
        onToolCallPrepared: params.onToolCallPrepared,
        present: (result, isError) => {
          delivered = {
            content: normalizeToolCallContent(result),
            details: readToolResultDetails(result),
            isError,
          };
          return copyInternalToolResultState(
            result,
            jsonRpcResult(id, { content: delivered.content, isError }),
          );
        },
      });
      const { agentId, sessionId, sessionKey } = params.hookContext ?? {};
      const errorSource = {
        toolName,
        toolCallId,
        sessionKey,
        spill: agentId && sessionId ? { owner: { agentId, sessionId } } : undefined,
      };
      if ("message" in execution) {
        return toolError(
          execution.thrown
            ? await presentToolError({ ...errorSource, text: execution.message })
            : execution.message,
        );
      }
      const shown = delivered && (await presentToolErrorResult(delivered, errorSource));
      return !shown || shown === delivered
        ? execution.value
        : copyInternalToolResultState(
            execution.value,
            jsonRpcResult(id, { content: shown.content, isError: shown.isError }),
          );
    }
    default:
      return jsonRpcError(id, -32601, `Method not found: ${method}`);
  }
}

type McpLoopbackToolResult = Awaited<ReturnType<McpLoopbackTool["execute"]>>;

export async function executeMcpLoopbackToolCall<T>(params: {
  tool: McpLoopbackTool;
  toolName: string;
  toolArgs: Record<string, unknown>;
  toolCallId: string;
  hookContext?: HookContext;
  signal?: AbortSignal;
  authorizeToolCall?: () => boolean;
  onToolCallResult?: (
    call: {
      toolName: string;
      args: Record<string, unknown>;
    } & McpLoopbackToolCallOutcome,
  ) => void;
  onToolCallPrepared?: (call: { toolName: string; args: Record<string, unknown> }) => void;
  validateFinalArgs?: (args: Record<string, unknown>) => Promise<void>;
  present: (result: McpLoopbackToolResult, isError: boolean) => T;
}): Promise<{ value: T } | { message: string; thrown?: true }> {
  const { tool, toolName, toolArgs, toolCallId } = params;
  const startedAt = Date.now();
  let executedToolArgs = toolArgs;
  const reportToolCallResult = (
    outcome: McpLoopbackToolCallOutcome,
    result: unknown,
    error?: string,
  ) => {
    if (readToolExecutionRefusal(tool.execute)?.pureGate !== true) {
      void runAgentHarnessAfterToolCallHook({
        toolName,
        toolCallId,
        runId: params.hookContext?.runId,
        agentId: params.hookContext?.agentId,
        sessionId: params.hookContext?.sessionId,
        sessionKey: params.hookContext?.sessionKey,
        channelId: params.hookContext?.channelId,
        startArgs: executedToolArgs,
        result,
        error,
        startedAt,
      }).catch(() => {});
    }
    try {
      params.onToolCallResult?.({
        toolName,
        args: executedToolArgs,
        ...outcome,
      });
    } catch {}
  };
  try {
    if (readToolExecutionRefusal(tool.execute)?.pureGate === true) {
      const result = await executeAgentToolGate(tool, toolCallId, toolArgs, params.signal);
      reportToolCallResult({ outcome: "blocked", deniedReason: "tool_result_blocked" }, result);
      return { value: params.present(result, true) };
    }
    const assertGatewayToolPolicy = createGatewayToolPolicyAssertion(
      tool,
      params.hookContext?.config,
    );
    const preparedToolArgs = tool.prepareBeforeToolCallParams
      ? await tool.prepareBeforeToolCallParams(toolArgs, {
          toolCallId,
          hookContext: params.hookContext,
          signal: params.signal,
        })
      : toolArgs;
    executedToolArgs = preparedToolArgs as Record<string, unknown>;
    const hookResult = await runBeforeToolCallHook({
      toolName,
      params: preparedToolArgs,
      toolCallId,
      ctx: params.hookContext,
      signal: params.signal,
    });
    if (hookResult.blocked) {
      const disposition = hookResult.kind === "failure" ? hookResult.disposition : "blocked";
      reportToolCallResult(
        disposition === "blocked"
          ? {
              outcome: disposition,
              deniedReason: hookResult.deniedReason ?? "plugin-before-tool-call",
            }
          : { outcome: disposition },
        hookResult.reason,
        hookResult.reason,
      );
      return { message: hookResult.reason };
    }
    const finalizedToolArgs =
      tool.finalizeBeforeToolCallParams?.(hookResult.params, preparedToolArgs) ?? hookResult.params;
    executedToolArgs = finalizedToolArgs as Record<string, unknown>;
    try {
      params.onToolCallPrepared?.({ toolName, args: executedToolArgs });
    } catch {}
    if (params.validateFinalArgs) {
      await params.validateFinalArgs(executedToolArgs);
    }
    if (params.authorizeToolCall && !params.authorizeToolCall()) {
      reportToolCallResult(
        { outcome: "blocked", deniedReason: "client-grant-revoked" },
        undefined,
        "Tool call authorization expired",
      );
      return { message: "Tool call authorization expired" };
    }
    assertGatewayToolPolicy(finalizedToolArgs);
    let execution: Awaited<ReturnType<typeof runLoopbackTool>>;
    try {
      const { authorizeToolCall } = params;
      execution = await runWithSessionMcpToolCallAuthority(
        authorizeToolCall &&
          (() => {
            if (!authorizeToolCall()) {
              throw new Error("Tool call authorization expired");
            }
          }),
        () =>
          runLoopbackTool(
            tool,
            params.hookContext?.runId,
            toolCallId,
            finalizedToolArgs,
            params.signal,
          ),
      );
    } catch (error) {
      throw tool.resultContentSource === "network"
        ? protectNetworkToolExecutionError(error, "tool execution failed", params.signal)
        : error;
    }
    const { result, interrupted } = execution;
    if (interrupted) {
      reportToolCallResult(
        { outcome: "cancelled", result },
        result,
        USER_TOOL_INTERRUPTION_MESSAGE,
      );
      return { value: params.present(result, false) };
    }
    const refusal = readToolExecutionRefusal(result);
    const failureKind = refusal ? "blocked" : resolveToolResultFailureKind(result);
    reportToolCallResult(
      failureKind === "blocked"
        ? { outcome: "blocked", deniedReason: "tool_result_blocked" }
        : { outcome: failureKind ?? "completed", result },
      result,
      refusal?.reason ??
        (failureKind ? (extractToolErrorMessage(result) ?? "Tool execution failed") : undefined),
    );
    return { value: params.present(result, failureKind !== undefined) };
  } catch (error) {
    const message = formatToolExecutionErrorMessage(error, "tool execution failed");
    reportToolCallResult(
      {
        outcome: params.signal?.aborted ? "unknown" : resolveToolExecutionErrorKind(error),
        result: error,
      },
      error,
      message,
    );
    return { message: message || "tool execution failed", thrown: true };
  }
}
