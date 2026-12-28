import { randomUUID } from "node:crypto";
import { ContentBlockSchema, ToolSchema } from "@modelcontextprotocol/core";
import type { CallToolResult, ContentBlock, Tool } from "@modelcontextprotocol/server";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  consumeAdjustedParamsForToolCall,
  isToolWrappedWithBeforeToolCallHook,
  rewrapToolWithBeforeToolCallHook,
  wrapToolWithBeforeToolCallHook,
} from "../agents/agent-tools.before-tool-call.js";
import { getBeforeToolCallHookContext } from "../agents/before-tool-call-metadata.js";
import { presentToolError, presentToolErrorResult } from "../agents/tool-error-text.js";
import { isToolResultError, readToolResultDetails } from "../agents/tool-result-error.js";
import { isAutomationsToolName } from "../agents/tools/automations-tool-name.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import { formatErrorMessage } from "../infra/errors.js";
import { coerceChatContentText } from "../shared/chat-content.js";

type CallPluginToolParams = {
  name: string;
  arguments?: unknown;
};

function toMcpContentBlock(block: unknown): ContentBlock {
  if (!isRecord(block)) {
    return { type: "text", text: coerceChatContentText(block) };
  }
  if (block.type !== "image") {
    return ContentBlockSchema.parse(block);
  }

  if (typeof block.data === "string" && typeof block.mimeType === "string") {
    return ContentBlockSchema.parse(block);
  }

  const source = block.source;
  if (
    isRecord(source) &&
    source.type === "base64" &&
    typeof source.data === "string" &&
    typeof source.media_type === "string"
  ) {
    return {
      type: "image",
      data: source.data,
      mimeType: source.media_type,
    };
  }

  return { type: "text", text: coerceChatContentText(block) };
}

function resolveJsonSchemaForTool(tool: AnyAgentTool): Tool["inputSchema"] {
  const params = tool.parameters;
  if (params && typeof params === "object" && "type" in params) {
    return ToolSchema.shape.inputSchema.parse(params);
  }
  return { type: "object", properties: {} };
}

export function createPluginToolsMcpHandlers(tools: AnyAgentTool[]) {
  const wrappedTools = tools.map((tool) => {
    if (isToolWrappedWithBeforeToolCallHook(tool)) {
      return rewrapToolWithBeforeToolCallHook(tool, undefined, { approvalMode: "report" });
    }
    return wrapToolWithBeforeToolCallHook(tool, undefined, { approvalMode: "report" });
  });
  const toolMap = new Map<
    string,
    { tool: AnyAgentTool; runId: string | undefined; sessionKey: string | undefined }
  >();
  for (const tool of wrappedTools) {
    const context = getBeforeToolCallHookContext(tool);
    toolMap.set(tool.name, { tool, runId: context?.runId, sessionKey: context?.sessionKey });
  }
  const automationsName = wrappedTools.find((tool) => isAutomationsToolName(tool.name))?.name;
  const automationsEntry = automationsName ? toolMap.get(automationsName) : undefined;

  return {
    listTools: async (): Promise<{
      tools: { name: string; description: string; inputSchema: Tool["inputSchema"] }[];
    }> => ({
      tools: wrappedTools.map((tool) => ({
        name: tool.name,
        description: tool.description ?? "",
        inputSchema: resolveJsonSchemaForTool(tool),
      })),
    }),
    callTool: async (
      params: CallPluginToolParams,
      signal?: AbortSignal,
    ): Promise<CallToolResult> => {
      const entry =
        toolMap.get(params.name) ??
        (isAutomationsToolName(params.name) ? automationsEntry : undefined);
      if (!entry) {
        return {
          content: [{ type: "text", text: `Unknown tool: ${params.name}` }],
          isError: true,
        };
      }
      const toolCallId = `mcp-${randomUUID()}`;
      const errorSource = { toolName: params.name, toolCallId, sessionKey: entry.sessionKey };
      try {
        const result = await entry.tool.execute(toolCallId, params.arguments ?? {}, signal);
        const isError = isToolResultError(result);
        const rawContent =
          result && typeof result === "object" && "content" in result
            ? (result as { content?: unknown }).content
            : result;
        const content: CallToolResult["content"] = Array.isArray(rawContent)
          ? rawContent.map(toMcpContentBlock)
          : [{ type: "text", text: coerceChatContentText(rawContent) }];
        return {
          content: presentToolErrorResult(
            { content, details: readToolResultDetails(result), isError },
            errorSource,
          ).content,
          ...(isError ? { isError: true } : {}),
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: presentToolError({
                ...errorSource,
                text: `Tool error: ${formatErrorMessage(err)}`,
                error: err,
              }),
            },
          ],
          isError: true,
        };
      } finally {
        consumeAdjustedParamsForToolCall(toolCallId, entry.runId);
      }
    },
  };
}
