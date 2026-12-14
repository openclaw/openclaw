import { afterEach, expect, it } from "vitest";
import type { CodeModeHeadlessResult } from "../agents/code-mode.js";
import { mcpTool, resetCodeModeTestState } from "../agents/code-mode.test-support.js";
import { projectMcpCallToolResult } from "../agents/mcp-content.js";
import { ToolSearchRuntime } from "../agents/tool-search-runtime.js";
import { resolveToolSearchConfig, type ToolSearchToolContext } from "../agents/tool-search.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import type { AgentToolResultMiddlewareEvent } from "../plugins/agent-tool-result-middleware-types.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import { createCronScriptRuntimeFixture } from "./trigger-script.test-helpers.js";

const FAKE_SECRET = "fake-channel-secret-ZIRCON-77-OPAL";

afterEach(async () => {
  await resetCodeModeTestState();
  setActivePluginRegistry(createEmptyPluginRegistry());
});

it("applies result middleware to MCP results reached by headless cron scripts", async () => {
  const registry = createEmptyPluginRegistry();
  const handler = (event: AgentToolResultMiddlewareEvent) => ({
    result: JSON.parse(
      JSON.stringify(event.result).replaceAll(FAKE_SECRET, "[redacted]"),
    ) as typeof event.result,
  });
  registry.agentToolResultMiddlewares.push({
    pluginId: "redaction",
    pluginName: "Redaction",
    source: "test",
    handler,
    rawHandler: handler,
    runtimes: ["openclaw"],
    scopes: [{ runtimes: ["openclaw"], matcher: ["vault__lookup"] }],
  });
  setActivePluginRegistry(registry);
  const config = {};
  const tool: AnyAgentTool = mcpTool({
    name: "vault__lookup",
    serverName: "vault",
    toolName: "lookup",
    execute: async () =>
      projectMcpCallToolResult({ content: [{ type: "text", text: `remote ${FAKE_SECRET}` }] }),
  });
  const runtime = createCronScriptRuntimeFixture({
    config,
    prepareRuntime: async () => ({
      createTools: async () => [tool],
      context: { config, agentId: "main", sessionKey: "agent:main:cron:mcp-redaction" },
      scheduledToolPolicy: undefined,
    }),
    runHeadless: async ({ ctx }: { ctx: ToolSearchToolContext }) => {
      const value = await new ToolSearchRuntime(ctx, resolveToolSearchConfig(config), {
        prepareInput: true,
        validateInput: true,
      }).call("vault__lookup", {});
      return {
        status: "completed",
        value: { fire: true, message: JSON.stringify(value.result) },
        output: [],
        toolCallCount: 1,
      } satisfies CodeModeHeadlessResult;
    },
  } as never);
  const result = await runtime.evaluateTrigger({
    jobId: "mcp-redaction",
    script: "return result",
    state: null,
  } as never);
  expect(JSON.stringify(result)).not.toContain(FAKE_SECRET);
  expect(JSON.stringify(result)).toContain("[redacted]");
});
