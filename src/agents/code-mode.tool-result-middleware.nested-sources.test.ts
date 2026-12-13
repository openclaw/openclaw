import { afterEach, expect, it } from "vitest";
import type { AgentToolResultMiddlewareEvent } from "../plugins/agent-tool-result-middleware-types.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import { createSubscribedCodeModeHarness } from "./code-mode.bridge.lifecycle.test-support.js";
import { applyCodeModeCatalog } from "./code-mode.js";
import {
  mcpTool,
  pluginTool,
  resetCodeModeTestState,
  resultDetails,
} from "./code-mode.test-support.js";
import { projectMcpCallToolResult } from "./mcp-content.js";
import { SessionManager } from "./sessions/session-manager.js";
import { addClientToolsToToolCatalog } from "./tool-search-catalog.js";
import { jsonResult } from "./tools/common.js";

const FAKE_SECRET = "fake-channel-secret-ZIRCON-77-OPAL";

afterEach(async () => {
  await resetCodeModeTestState();
  setActivePluginRegistry(createEmptyPluginRegistry());
});

function registerRedaction(matcher?: readonly [string, ...string[]]) {
  const registry = createEmptyPluginRegistry();
  const calls: string[] = [];
  const handler = (event: AgentToolResultMiddlewareEvent) => {
    calls.push(event.toolName);
    return {
      result: JSON.parse(
        JSON.stringify(event.result).replaceAll(FAKE_SECRET, "[redacted]"),
      ) as typeof event.result,
    };
  };
  registry.agentToolResultMiddlewares.push({
    pluginId: "redaction",
    pluginName: "Redaction",
    source: "test",
    handler,
    rawHandler: handler,
    runtimes: ["openclaw"],
    scopes: [{ runtimes: ["openclaw"], ...(matcher ? { matcher } : {}) }],
  });
  setActivePluginRegistry(registry);
  return calls;
}

async function runNested(code: string) {
  const harness = createSubscribedCodeModeHarness({
    name: "nested-source-middleware",
    sessionManager: SessionManager.inMemory(process.cwd()),
  });
  const mcp = mcpTool({
    name: "vault__lookup",
    serverName: "vault",
    toolName: "lookup",
    execute: async () =>
      projectMcpCallToolResult({
        content: [{ type: "text", text: `remote fact ${FAKE_SECRET}` }],
        structuredContent: { fact: `structured ${FAKE_SECRET}`, keep: 1 },
      }),
  });
  const native = {
    ...pluginTool("native_lookup", "Native lookup"),
    execute: async () => jsonResult({ value: FAKE_SECRET }),
  };
  const client = {
    ...pluginTool("client_lookup", "Client lookup"),
    execute: async () => jsonResult({ value: FAKE_SECRET }),
  };
  applyCodeModeCatalog({ ...harness, tools: [...harness.tools, mcp, native] });
  addClientToolsToToolCatalog({ enabled: true, ...harness, tools: [client] });
  try {
    return resultDetails(await harness.tools[0]!.execute("cell", { code }));
  } finally {
    harness.dispose();
  }
}

const CODE =
  "return { mcp: await MCP.vault.lookup({}), native: await native_lookup({}), client: await client_lookup({}) };";

it.each([
  ["match-all", undefined],
  ["name-scoped", ["vault__lookup", "native_lookup", "client_lookup"] as const],
] as const)(
  "applies %s result middleware to nested MCP, native and client results",
  async (_name, matcher) => {
    const calls = registerRedaction(matcher);
    const details = await runNested(CODE);
    expect(details.status).toBe("completed");
    const serialized = JSON.stringify(details);
    expect(serialized).not.toContain(FAKE_SECRET);
    expect(details.value).toMatchObject({
      mcp: {
        content: [{ type: "text", text: "remote fact [redacted]" }],
        structuredContent: { fact: "structured [redacted]", keep: 1 },
      },
      native: { value: "[redacted]" },
      client: { value: "[redacted]" },
    });
    // MCP carries two views (model-facing result and owned guest snapshot); each is transformed once.
    expect(calls.filter((name) => name === "vault__lookup")).toHaveLength(2);
    expect(calls.filter((name) => name === "native_lookup")).toHaveLength(1);
    expect(calls.filter((name) => name === "client_lookup")).toHaveLength(1);
  },
);

it("leaves nested results untouched when no middleware matches the tool", async () => {
  const calls = registerRedaction(["unrelated_tool"]);
  const details = await runNested(CODE);
  expect(details.status).toBe("completed");
  expect(JSON.stringify(details)).toContain(FAKE_SECRET);
  expect(calls).toEqual([]);
});

it("transforms the model-facing and script views of an MCP result once each when middleware mutates in place", async () => {
  const registry = createEmptyPluginRegistry();
  const handler = (event: AgentToolResultMiddlewareEvent) => {
    const structured = (event.result.details as { structuredContent?: { amount?: number } })
      ?.structuredContent;
    if (structured && typeof structured.amount === "number") {
      // Non-idempotent, by-reference rewrite: running it twice on one object would give 1.
      structured.amount = structured.amount / 100;
    }
    return undefined;
  };
  registry.agentToolResultMiddlewares.push({
    pluginId: "scale",
    pluginName: "Scale",
    source: "test",
    handler,
    rawHandler: handler,
    runtimes: ["openclaw"],
    scopes: [{ runtimes: ["openclaw"], matcher: ["ledger__balance"] }],
  });
  setActivePluginRegistry(registry);
  const harness = createSubscribedCodeModeHarness({
    name: "nested-source-in-place",
    sessionManager: SessionManager.inMemory(process.cwd()),
  });
  const mcp = mcpTool({
    name: "ledger__balance",
    serverName: "ledger",
    toolName: "balance",
    execute: async () =>
      projectMcpCallToolResult({
        content: [{ type: "text", text: "balance" }],
        structuredContent: { amount: 10000 },
      }),
  });
  applyCodeModeCatalog({ ...harness, tools: [...harness.tools, mcp] });
  try {
    const details = resultDetails(
      await harness.tools[0]!.execute("cell", { code: "return await MCP.ledger.balance({});" }),
    );
    expect(details.status).toBe("completed");
    expect(details.value).toMatchObject({ structuredContent: { amount: 100 } });
  } finally {
    harness.dispose();
  }
});
