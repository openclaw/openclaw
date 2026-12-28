import {
  type AnyAgentTool,
  formatToolExecutionErrorMessage,
  isToolResultError,
  runAgentHarnessAfterToolCallHook,
  sanitizeToolResult,
  toolPolicy,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { createAgentHarnessToolSurfaceRuntimeAsync } from "openclaw/plugin-sdk/agent-harness-tool-runtime";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { CodexRunAttemptParams } from "./attempt-params.js";
import { projectCodexDynamicTools } from "./dynamic-tool-catalog.js";
import type { CodexDynamicToolHookContextBase } from "./dynamic-tool-executable-projection.js";
import { normalizeCodexDynamicToolName } from "./dynamic-tool-profile.js";
import { failedToolResult } from "./dynamic-tool-response-state.js";
import { notifyAgentToolResult } from "./dynamic-tools.js";

const MAX_DIRECT_MCP_SCHEMA_BYTES = 8_192;
const NO_DEFERRED_TOOLS = "Deferred tools: none.";
const TEXT_RESULT_NOTE =
  "Inside exec this returns a plain text string, not an object: print it with text(), or JSON.parse it when it is JSON. It has no .content.";

export async function deferCodexMcpTools(input: {
  params: CodexRunAttemptParams;
  tools: AnyAgentTool[];
  deny?: string[];
  excluded?: readonly string[];
  matchesSavedDirectCatalog: () => boolean;
  modelId: string;
  agentId: string;
  cwd: string;
  signal: AbortSignal;
  hookContext: CodexDynamicToolHookContextBase & { channelId?: string };
}) {
  const { params, hookContext } = input;
  const projected = projectCodexDynamicTools(input.tools, { config: params.config }).tools;
  const schemaBytes = projected.reduce(
    (bytes, { name, description, inputSchema: parameters }) =>
      bytes + Buffer.byteLength(JSON.stringify({ name, description, parameters })),
    0,
  );
  if (schemaBytes <= MAX_DIRECT_MCP_SCHEMA_BYTES || input.matchesSavedDirectCatalog()) {
    return undefined;
  }
  const runtime = await createAgentHarnessToolSurfaceRuntimeAsync({
    abortSignal: input.signal,
    agentId: input.agentId,
    config: params.config,
    codeModeOverride: false,
    toolResultMiddlewareRuntime: "codex",
    executeTool: async (call) => {
      // SAFETY: only MCP tools are catalogued here; client tool definitions never reach this surface.
      const tool = call.tool as AnyAgentTool;
      const startedAt = Date.now();
      let args = call.input;
      const report = (result: unknown, error?: string) => {
        const isError = error !== undefined || isToolResultError(result);
        notifyAgentToolResult(params.onAgentToolResult, call.toolName, result, isError);
        void runAgentHarnessAfterToolCallHook({
          toolName: call.toolName,
          toolCallId: call.toolCallId,
          runId: params.runId,
          agentId: input.agentId,
          sessionId: params.sessionId,
          sessionKey: hookContext.sessionKey,
          channelId: hookContext.channelId,
          startArgs: asOptionalRecord(args) ?? {},
          ...(error === undefined ? { result } : { error }),
          startedAt,
        });
      };
      try {
        args = tool.prepareArguments ? tool.prepareArguments(call.input) : call.input;
        const result = await call.acceptResultBeforeProjection(
          await tool.execute(call.toolCallId, args, call.signal, call.onUpdate),
        );
        report(sanitizeToolResult(result));
        return result;
      } catch (error) {
        const message = formatToolExecutionErrorMessage(error, "Tool execution failed.");
        report(failedToolResult(message), message);
        throw error;
      }
    },
    model: params.model,
    contextTokenBudget: params.contextTokenBudget,
    modelId: input.modelId,
    modelProvider: params.provider,
    modelToolsEnabled: true,
    supportsDeferredToolCalls: false,
    runId: params.runId,
    sessionId: params.sessionId,
    sessionKey: params.sessionKey,
    trigger: params.trigger,
  });
  try {
    const tools = projected.map(({ tool }) => tool);
    const compacted = runtime.compactTools(tools, { hookContext, localModelLeanApplied: true });
    const direct = new Set(compacted.tools.map((tool) => tool.name));
    const deferred = tools.filter((tool) => !direct.has(tool.name));
    const source = new Set(tools.map((tool) => tool.name));
    const controls = compacted.tools.filter((tool) => !source.has(tool.name));
    const excluded = input.excluded?.map(normalizeCodexDynamicToolName);
    const allowed = toolPolicy.createToolPolicyMatcher({ deny: input.deny });
    const blocked = controls.some(({ name }) => !allowed(name) || excluded?.includes(name));
    if (!deferred.length || blocked) {
      runtime.cleanup();
      return undefined;
    }
    const directory = (compacted.promptToolPolicy.apply().toolSchemaDirectoryPrompt ?? "")
      .split("\n\n")
      .filter((block) => block !== NO_DEFERRED_TOOLS)
      .join("\n\n");
    for (const tool of controls) {
      tool.description += ` ${TEXT_RESULT_NOTE}`;
      if (tool.name === "tool_search" && directory) {
        tool.description += `\n\n${directory}`;
      }
    }
    return {
      controls: params.hostCapabilities.bindToolSurface(controls, { cwd: input.cwd }),
      deferred,
      cleanup: runtime.cleanup,
    };
  } catch (error) {
    runtime.cleanup();
    throw error;
  }
}
