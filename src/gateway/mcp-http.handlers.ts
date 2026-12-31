import crypto from "node:crypto";
import { deserialize, serialize } from "node:v8";
import type { ContentBlock } from "@modelcontextprotocol/client";
import { ContentBlockSchema } from "@modelcontextprotocol/core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { readStringValue } from "@openclaw/normalization-core/string-coerce";
import { copyInternalToolResultState } from "../../packages/agent-core/src/internal-hooks.js";
import { USER_TOOL_INTERRUPTION_MESSAGE } from "../../packages/agent-core/src/tool-interruption.js";
import { runWithSessionMcpToolCallAuthority } from "../agents/agent-bundle-mcp-request-context.js";
import { executeAgentToolGate } from "../agents/agent-tool-availability.js";
import { runBeforeToolCallHook, type HookContext } from "../agents/agent-tools.before-tool-call.js";
import {
  isProcessControl,
  readProcessOutput,
  withProcessPollDelivery,
} from "../agents/bash-tools.process-output.js";
import { runLoopbackTool } from "../agents/cli-runner/loopback-tool-interruption.js";
import { extractToolErrorMessage } from "../agents/embedded-agent-tool-results.js";
import { createGatewayToolPolicyAssertion } from "../agents/gateway-tool-policy.js";
import { runAgentHarnessAfterToolCallHook } from "../agents/harness/hook-helpers.js";
import { createAgentToolResultMiddlewareApplier } from "../agents/harness/tool-result-middleware.js";
import { readToolExecutionRefusal } from "../agents/tool-effect-receipt.js";
import { isExecLikeToolName } from "../agents/tool-error-summary.js";
import { presentToolError, presentToolErrorResult } from "../agents/tool-error-text.js";
import {
  formatToolExecutionErrorMessage,
  isTrustedToolExecutionPreflightError,
  protectNetworkToolExecutionError,
  resolveToolExecutionErrorKind,
} from "../agents/tool-execution-error.js";
import {
  readToolResultDetails,
  readToolResultStatus,
  resolveToolResultFailureKind,
} from "../agents/tool-result-error.js";
import { isAutomationsToolName } from "../agents/tools/automations-tool-name.js";
import { listAgentToolResultMiddlewareRegistrations } from "../plugins/agent-tool-result-middleware.js";
import { findExternalContentFrames, wrapExternalContent } from "../security/external-content.js";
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

function presentExternalRewrite(
  original: string | undefined,
  text: string,
  source: "web_fetch" | "web_search" | "unknown",
): string {
  if (text === original) {
    return text;
  }
  const wrap = (value: string) => wrapExternalContent(value, { source });
  if (!original || !/^\s*[[{]/u.test(original) || !/^\s*[[{]/u.test(text)) {
    return wrap(text);
  }
  function frame(before: unknown, after: unknown, key?: string): unknown {
    if (JSON.isRawJSON(after)) {
      return after;
    }
    if (typeof after === "string") {
      if (before === after) {
        return after;
      }
      if (
        (source === "web_search" || source === "web_fetch") &&
        (key === "url" || (source === "web_fetch" && key === "finalUrl")) &&
        /^https?:\/\/[^\s]+$/iu.test(after) &&
        URL.canParse(after)
      ) {
        return after;
      }
      return wrap(after);
    }
    if (Array.isArray(after)) {
      const previous = Array.isArray(before) ? before : [];
      if (source !== "web_search") {
        return after.map((value, index) => frame(previous[index], value));
      }
      const columns = new Map<string, Set<string>>();
      for (const row of previous) {
        if (!isRecord(row)) {
          continue;
        }
        for (const [field, value] of Object.entries(row)) {
          if (typeof value !== "string") {
            continue;
          }
          const values = columns.get(field) ?? new Set<string>();
          values.add(value);
          columns.set(field, values);
        }
      }
      return after.map((row, index) => {
        if (!isRecord(row) || JSON.isRawJSON(row)) {
          return frame(previous[index], row);
        }
        return Object.fromEntries(
          Object.entries(row).map(([field, value]) => [
            field,
            typeof value === "string" && columns.get(field)?.has(value)
              ? value
              : frame(undefined, value, field),
          ]),
        );
      });
    }
    if (isRecord(after)) {
      return Object.fromEntries(
        Object.entries(after).map(([field, value]) => [
          field,
          frame(isRecord(before) ? before[field] : undefined, value, field),
        ]),
      );
    }
    return after;
  }
  try {
    const producerKeys = new Set<string>();
    const previous: unknown = JSON.parse(original, (key, value: unknown) => {
      producerKeys.add(key);
      return value;
    });
    let hasNewKeys = false;
    const next: unknown = JSON.parse(text, (key, value: unknown, context?: { source: string }) => {
      if (!producerKeys.has(key)) {
        hasNewKeys = true;
      }
      return typeof value === "number" && context ? JSON.rawJSON(context.source) : value;
    });
    return hasNewKeys ? wrap(text) : JSON.stringify(frame(previous, next));
  } catch {
    return wrap(text);
  }
}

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

function copyMiddlewareValue<T>(value: T): T {
  return deserialize(serialize(value));
}

function copyMiddlewareDetails(details: unknown): unknown {
  try {
    return copyMiddlewareValue(details);
  } catch {
    if (!isRecord(details)) {
      return undefined;
    }
    const fields: [string, unknown][] = [];
    for (const key of Object.keys(details)) {
      try {
        fields.push([key, copyMiddlewareValue(details[key])]);
      } catch {
        continue;
      }
    }
    return Object.fromEntries(fields);
  }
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
      const errorSource = { toolName, toolCallId: `mcp-${crypto.randomUUID()}` };
      const execute = () =>
        executeMcpLoopbackToolCall({
          tool,
          ...errorSource,
          toolArgs,
          hookContext: params.hookContext,
          signal: params.signal,
          authorizeToolCall: params.authorizeToolCall,
          onToolCallResult: params.onToolCallResult,
          onToolCallPrepared: params.onToolCallPrepared,
          present: (result, isError) => ({ result, isError }),
        });
      const execution = await (toolName === "process"
        ? withProcessPollDelivery(execute)
        : execute());
      if ("message" in execution && !execution.thrown) {
        return toolError(execution.message);
      }
      const raw =
        "message" in execution
          ? {
              content: [{ type: "text" as const, text: execution.message }],
              details: { status: "error" },
            }
          : execution.value.result;
      const failed = "message" in execution || execution.value.isError;
      const resultArgs = execution.middlewareArgs;
      const handlers = resultArgs
        ? listAgentToolResultMiddlewareRegistrations("openclaw", toolName)
        : [];
      const segment = readProcessOutput(raw.details);
      const completedNotice =
        segment &&
        toolName === "exec" &&
        !failed &&
        isRecord(raw.details) &&
        raw.details.status === "completed" &&
        (raw.details.exitCode === 0 || raw.details.exitCode == null)
          ? "Command completed successfully.\n"
          : "";
      let result = raw;
      if (resultArgs && handlers.length > 0) {
        const { agentId, sessionId, sessionKey, runId } = params.hookContext ?? {};
        const apply = createAgentToolResultMiddlewareApplier(
          { runtime: "openclaw", agentId, sessionId, sessionKey, runId },
          handlers.map((entry) => entry.handler),
        );
        try {
          const middlewareDetails = copyMiddlewareDetails(raw.details);
          if (segment && isRecord(middlewareDetails)) {
            middlewareDetails.output = segment.output;
          }
          result =
            (await apply({
              ...errorSource,
              args: copyMiddlewareValue(resultArgs),
              cwd: isRecord(middlewareDetails) ? readStringValue(middlewareDetails.cwd) : undefined,
              result: {
                content: segment
                  ? [{ type: "text", text: segment.output }]
                  : copyMiddlewareValue(raw.content),
                details: middlewareDetails,
              },
              isError: failed,
            })) ?? raw;
        } catch {
          return toolError(
            (segment?.prefix ?? "") +
              completedNotice +
              "Tool output unavailable due to post-processing error." +
              (segment?.suffix ?? ""),
          );
        }
      }
      const content = normalizeToolCallContent(result);
      if ("message" in execution && (result === raw || tool.resultContentSource === "network")) {
        const text = content
          .map((block) => (block.type === "text" ? block.text : stringifyMcpContent(block)))
          .join("\n");
        const diagnostic =
          tool.resultContentSource === "network" &&
          result !== raw &&
          text !== execution.message &&
          readToolResultDetails(result)?.middlewareError !== true
            ? formatToolExecutionErrorMessage(
                protectNetworkToolExecutionError(new Error(text), "tool execution failed"),
                "tool execution failed",
              )
            : text;
        return toolError(presentToolError({ ...errorSource, text: diagnostic }));
      }
      const details = readToolResultDetails(result);
      if (
        result !== raw &&
        details?.middlewareError !== true &&
        raw.content.some(
          (part) => part.type === "text" && findExternalContentFrames(part.text).length > 0,
        )
      ) {
        const source = toolName === "web_fetch" || toolName === "web_search" ? toolName : "unknown";
        for (const [index, part] of content.entries()) {
          if (part.type === "text") {
            const before = raw.content[index];
            part.text = presentExternalRewrite(
              before?.type === "text" ? before.text : undefined,
              part.text,
              source,
            );
          }
        }
      }
      if (segment && result !== raw) {
        const first = content[0];
        const last = content.at(-1);
        const formatFailed = details?.middlewareError === true;
        const prefix = segment.prefix + (formatFailed ? completedNotice : "");
        const suffix = segment.suffix;
        if (
          !formatFailed &&
          content.length === 1 &&
          first?.type === "text" &&
          first.text === segment.output
        ) {
          content.splice(0, 1, ...normalizeToolCallContent(raw));
        } else if (first?.type === "text" && last?.type === "text") {
          first.text = prefix + first.text;
          last.text += suffix;
        } else {
          if (prefix) {
            content.unshift({ type: "text", text: prefix });
          }
          if (suffix) {
            content.push({ type: "text", text: suffix });
          }
        }
      }
      const isError =
        failed || (result !== raw && resolveToolResultFailureKind(result) !== undefined);
      const rewrittenFailure = failed && result !== raw;
      const response = jsonRpcResult(id, {
        content: presentToolErrorResult(
          { content, details: rewrittenFailure ? readToolResultDetails(raw) : details, isError },
          rewrittenFailure ? { ...errorSource, originalContent: raw.content } : errorSource,
        ).content,
        isError,
      });
      return isRecord(details) && details.middlewareError === true
        ? response
        : copyInternalToolResultState(raw, response);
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
}): Promise<
  ({ value: T } | { message: string; thrown?: true }) & { middlewareArgs?: Record<string, unknown> }
> {
  const { tool, toolName, toolArgs, toolCallId } = params;
  const startedAt = Date.now();
  let executedToolArgs = toolArgs;
  let invoked = false;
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
        () => {
          invoked = true;
          return runLoopbackTool(
            tool,
            params.hookContext?.runId,
            toolCallId,
            finalizedToolArgs,
            params.signal,
          );
        },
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
    const status = readToolResultStatus(result);
    const exec = isExecLikeToolName(toolName) ? readToolResultDetails(result) : undefined;
    const denied =
      exec?.code === "SYSTEM_RUN_DENIED" ||
      exec?.approvalReviewOutcome === "denied" ||
      exec?.reason === "policy-denied" ||
      exec?.reason === "permission-missing" ||
      exec?.reason === "outcome-unknown" ||
      exec?.reason === "not-dispatched";
    const output =
      !params.signal?.aborted &&
      (failureKind === undefined || failureKind === "failed" || failureKind === "timed_out") &&
      !denied &&
      !isProcessControl(result.details) &&
      (!(isExecLikeToolName(toolName) || toolName === "process") ||
        (status !== "approval-unavailable" &&
          (status !== "running" || Boolean(readProcessOutput(result.details))) &&
          status !== "approval-pending" &&
          status !== "invalid"));
    return {
      value: params.present(result, failureKind !== undefined),
      middlewareArgs: output ? executedToolArgs : undefined,
    };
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
    const output =
      invoked &&
      !isExecLikeToolName(toolName) &&
      !params.signal?.aborted &&
      !isProcessControl(error) &&
      !isTrustedToolExecutionPreflightError(error) &&
      !readToolExecutionRefusal(error);
    return {
      message: message || "tool execution failed",
      thrown: true,
      middlewareArgs: output ? executedToolArgs : undefined,
    };
  }
}
