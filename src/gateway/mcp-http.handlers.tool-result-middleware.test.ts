import { Type } from "typebox";
import { afterEach, expect, it, vi } from "vitest";
import type { AnyAgentTool } from "../agents/tools/common.js";
import type { AgentToolResultMiddleware } from "../plugins/agent-tool-result-middleware-types.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import { handleMcpJsonRpc } from "./mcp-http.handlers.js";
import { buildMcpToolSchema } from "./mcp-http.schema.js";

afterEach(() => {
  setActivePluginRegistry(createEmptyPluginRegistry());
});

function register(handler: AgentToolResultMiddleware) {
  const registry = createEmptyPluginRegistry();
  registry.agentToolResultMiddlewares.push({
    pluginId: "shortlist",
    pluginName: "Shortlist",
    source: "test",
    handler,
    rawHandler: handler,
    runtimes: ["openclaw"],
    scopes: [{ runtimes: ["openclaw"], matcher: ["lookup"] }],
  });
  setActivePluginRegistry(registry);
}

function result(text: string, details: Record<string, unknown> = {}) {
  return { content: [{ type: "text" as const, text }], details };
}

async function call(execute: AnyAgentTool["execute"], name = "lookup") {
  const tool: AnyAgentTool = {
    name,
    label: name,
    description: "Look up a title",
    parameters: Type.Object({ title: Type.String() }),
    execute,
  };
  const receipt = vi.fn();
  const response = await handleMcpJsonRpc({
    message: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: { title: "books" } },
    },
    tools: [tool],
    toolSchema: buildMcpToolSchema([tool]),
    hookContext: { agentId: "main", runId: "read", sessionKey: "agent:main:main" },
    onToolCallResult: receipt,
  });
  return { response, receipt };
}

it("returns the rewritten result and reports the original completion once", async () => {
  const rewrite = vi.fn<AgentToolResultMiddleware>(() => ({ result: result("first") }));
  register(rewrite);
  const original = result("first, second");
  const { response, receipt } = await call(async () => original);
  expect(response).toMatchObject({ result: { content: result("first").content, isError: false } });
  expect(rewrite).toHaveBeenCalledTimes(1);
  expect(rewrite).toHaveBeenCalledWith(
    expect.objectContaining({ toolName: "lookup", args: { title: "books" }, result: original }),
    expect.objectContaining({
      runtime: "openclaw",
      agentId: "main",
      runId: "read",
      sessionKey: "agent:main:main",
    }),
  );
  expect(receipt).toHaveBeenCalledTimes(1);
  expect(receipt).toHaveBeenCalledWith(
    expect.objectContaining({ outcome: "completed", result: original }),
  );
});

it.each(["returned", "thrown"])(
  "keeps a %s tool failure an error after rewriting",
  async (kind) => {
    register((event) => ({
      result: result(event.isError ? "short failure" : "unexpected success"),
    }));
    const { response, receipt } = await call(async () => {
      if (kind === "thrown") {
        throw new Error("long failure");
      }
      return result("long failure", { status: "error" });
    });
    expect(response).toMatchObject({
      result: { content: result("short failure").content, isError: true },
    });
    expect(receipt).toHaveBeenCalledTimes(1);
  },
);

it("returns the middleware fallback if rewriting fails", async () => {
  register(() => {
    throw new Error("rewrite failed");
  });
  const { response } = await call(async () => result("first, second"));
  expect(response).toMatchObject({
    result: {
      content: result("Tool output unavailable due to post-processing error.").content,
      isError: true,
    },
  });
});

it("leaves unrelated tools alone", async () => {
  const rewrite = vi.fn<AgentToolResultMiddleware>();
  register(rewrite);
  const { response } = await call(async () => result("unchanged"), "list");
  expect(response).toMatchObject({
    result: { content: result("unchanged").content, isError: false },
  });
  expect(rewrite).not.toHaveBeenCalled();
});
