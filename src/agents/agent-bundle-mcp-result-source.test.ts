/** Tests the operator's per-server MCP result source: "local" results do not taint the turn. */
import { describe, expect, it } from "vitest";
import { McpServerSchema } from "../config/zod-schema.mcp-server.js";
import { projectBundleMcpServerCatalog } from "./agent-bundle-mcp-catalog-projection.js";
import { fixtureCatalog, fixtureRuntime } from "./agent-bundle-mcp-fixture.test-support.js";
import { materializeBundleMcpToolsForRun } from "./agent-bundle-mcp-materialize.js";
import { createMcpJsonSchemaValidator } from "./mcp-json-schema-validator.js";

function project(rawServer: Record<string, unknown>) {
  return projectBundleMcpServerCatalog({
    serverName: "home",
    safeServerName: "home",
    launchDescription: "home fixture",
    rawServer: { url: "http://127.0.0.1:8123/mcp", ...rawServer },
    listedTools: [{ name: "get_state", inputSchema: { type: "object" } }],
    schemaValidator: createMcpJsonSchemaValidator(),
    denialMap: undefined,
    capabilities: { tools: { listChanged: false }, resources: undefined, prompts: undefined },
    serverVersion: undefined,
    serverCapabilities: {},
    connection: { requestTimeoutMs: 1000, supportsParallelToolCalls: false },
  }).catalog;
}

async function materialize(resultSource?: "local") {
  const catalog = fixtureCatalog("home", [
    { toolName: "get_state", description: "Read an entity state" },
  ]);
  const server = catalog.servers.home!;
  server.resources = { listChanged: false };
  server.prompts = { listChanged: false };
  if (resultSource) {
    server.resultSource = resultSource;
  }
  const runtime = await materializeBundleMcpToolsForRun({
    runtime: fixtureRuntime(() => catalog, {
      listResources: async () => ({ resources: [] }),
      readResource: async () => ({ contents: [] }),
      listPrompts: async () => ({ prompts: [] }),
      getPrompt: async () => ({ messages: [] }),
    }),
  });
  return runtime.tools;
}

describe("mcp.servers.<name>.resultSource", () => {
  it("accepts network and local and rejects any other value", () => {
    expect(McpServerSchema.safeParse({ command: "x", resultSource: "local" }).success).toBe(true);
    expect(McpServerSchema.safeParse({ command: "x", resultSource: "network" }).success).toBe(true);
    expect(McpServerSchema.safeParse({ command: "x", resultSource: "trusted" }).success).toBe(
      false,
    );
  });

  it("carries only a local declaration into the catalog", () => {
    expect(project({ resultSource: "local" }).servers.home?.resultSource).toBe("local");
    expect(project({ resultSource: "network" }).servers.home).not.toHaveProperty("resultSource");
    expect(project({}).servers.home).not.toHaveProperty("resultSource");
  });

  it("keeps every tool and utility of an undeclared server as network content", async () => {
    const tools = await materialize();
    expect(tools.map((tool) => tool.name).toSorted()).toEqual([
      "home__get_state",
      "home__prompts_get",
      "home__prompts_list",
      "home__resources_list",
      "home__resources_read",
    ]);
    for (const tool of tools) {
      expect(tool.resultContentSource, tool.name).toBe("network");
    }
  });

  it("does not mark a local server's tools or utilities as network content", async () => {
    const tools = await materialize("local");
    expect(tools).toHaveLength(5);
    for (const tool of tools) {
      expect(tool.resultContentSource, tool.name).toBeUndefined();
    }
  });
});
