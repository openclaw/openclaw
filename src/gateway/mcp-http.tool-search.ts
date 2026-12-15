import { copyInternalToolResultState } from "../../packages/agent-core/src/internal-hooks.js";
import type { AgentToolSurfacePresentation } from "../../packages/gateway-protocol/src/schema/worker-gateway-tool.js";
import { createPreparedAgentHarnessToolSurfaceRuntime } from "../agents/harness/tool-surface-runtime.js";
import { createToolExecutionMatcher } from "../agents/tool-policy-shared.js";
import { TOOL_CALL_RAW_TOOL_NAME } from "../agents/tool-search-protocol.js";
import type { ToolSearchCatalogToolExecutor } from "../agents/tool-search.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { McpLoopbackRequestContext } from "./mcp-grant-store.js";
import {
  buildMcpToolSchema,
  readMcpLoopbackToolName,
  type McpLoopbackTool,
  type McpToolSchemaEntry,
} from "./mcp-http.schema.js";

type CatalogInvocation = Parameters<ToolSearchCatalogToolExecutor>[0];

export function createMcpLoopbackToolSearchSurface(params: {
  presentation: AgentToolSurfacePresentation;
  tools: readonly McpLoopbackTool[];
  toolSchema: readonly McpToolSchemaEntry[];
  config: OpenClawConfig;
  context: Pick<
    McpLoopbackRequestContext,
    "agentId" | "sessionKey" | "sessionId" | "runId" | "toolExecutionAllow"
  >;
  signal: AbortSignal;
  execute: (
    tool: McpLoopbackTool,
    invocation: CatalogInvocation,
  ) => Promise<Awaited<ReturnType<AnyAgentTool["execute"]>>>;
}) {
  const canRecommendTool =
    params.context.toolExecutionAllow &&
    createToolExecutionMatcher(params.context.toolExecutionAllow);
  const listed = new Set(params.toolSchema.map((entry) => entry.name));
  const served = new Map(
    params.tools.flatMap((tool) => {
      const name = readMcpLoopbackToolName(tool);
      return name && listed.has(name) ? [[name, tool] as const] : [];
    }),
  );
  const targetResults = new Map<string, object>();
  const runtime = createPreparedAgentHarnessToolSurfaceRuntime({
    presentation: params.presentation,
    config: params.config,
    agentId: params.context.agentId,
    sessionKey: params.context.sessionKey,
    sessionId: params.context.sessionId,
    runId: params.context.runId,
    modelToolsEnabled: served.size > 0,
    supportsDeferredToolCalls: false,
    abortSignal: params.signal,
    executeTool: async (invocation) => {
      const tool = served.get(invocation.toolName);
      if (!tool) {
        throw new Error(`Tool not available: ${invocation.toolName}`);
      }
      const result = await params.execute(tool, invocation);
      targetResults.set(invocation.parentToolCallId ?? invocation.toolCallId, result);
      return await invocation.acceptResultBeforeProjection(result);
    },
  });
  try {
    const projected = runtime
      .compactTools([...served.values()], {
        prepared: {
          preserveToolNames: [],
          canRecommendTool,
          toolExecutionAllow: params.context.toolExecutionAllow,
        },
      })
      .promptToolPolicy.apply();
    const callable = new Set(projected.callableToolNames);
    for (const tool of projected.tools) {
      if (tool.name !== TOOL_CALL_RAW_TOOL_NAME) {
        continue;
      }
      const execute = tool.execute;
      tool.execute = async (toolCallId, ...rest) => {
        try {
          const result = await execute(toolCallId, ...rest);
          const target = targetResults.get(toolCallId);
          return target ? copyInternalToolResultState(target, result) : result;
        } finally {
          targetResults.delete(toolCallId);
        }
      };
    }
    return {
      tools: projected.tools,
      toolSchema: buildMcpToolSchema(projected.tools),
      targetToolNames: [...served.keys()].filter(
        (name) => callable.has(name) && (!canRecommendTool || canRecommendTool(name)),
      ),
      instructions: projected.toolSchemaDirectoryPrompt,
      cleanup: runtime.cleanup,
    };
  } catch (error) {
    runtime.cleanup();
    throw error;
  }
}
