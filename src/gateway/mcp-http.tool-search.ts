import type { AgentToolSurfacePresentation } from "../../packages/gateway-protocol/src/schema/worker-gateway-tool.js";
import { createPreparedAgentHarnessToolSurfaceRuntime } from "../agents/harness/tool-surface-runtime.js";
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

/**
 * Serves a grant's tools through the turn's Tool Search controls. MCP clients can call
 * only listed names, so the catalog uses tools mode; each dispatched call runs the served
 * tool through the caller's loopback execution gate under the tool's own name.
 */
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
  const listed = new Set(params.toolSchema.map((entry) => entry.name));
  const served = new Map(
    params.tools.flatMap((tool) => {
      const name = readMcpLoopbackToolName(tool);
      return name && listed.has(name) ? [[name, tool] as const] : [];
    }),
  );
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
      return await invocation.acceptResultBeforeProjection(await params.execute(tool, invocation));
    },
  });
  try {
    const projected = runtime
      .compactTools([...served.values()], {
        prepared: {
          preserveToolNames: [],
          toolExecutionAllow: params.context.toolExecutionAllow,
        },
      })
      .promptToolPolicy.apply();
    return {
      tools: projected.tools,
      toolSchema: buildMcpToolSchema(projected.tools),
      instructions: projected.toolSchemaDirectoryPrompt,
      cleanup: runtime.cleanup,
    };
  } catch (error) {
    runtime.cleanup();
    throw error;
  }
}
