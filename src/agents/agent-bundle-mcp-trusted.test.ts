/** Tests `mcp.servers.<name>.trusted`: a trusted server's results and metadata do not taint the turn. */
import { describe, expect, it } from "vitest";
import { projectBundleMcpServerCatalog } from "./agent-bundle-mcp-catalog-projection.js";
import { fixtureCatalog, fixtureRuntime } from "./agent-bundle-mcp-fixture.test-support.js";
import { materializeBundleMcpToolsForRun } from "./agent-bundle-mcp-materialize.js";
import { applyCodeModeCatalog, createCodeModeTools } from "./code-mode.js";
import { createCodeModeHarness, mcpTool, resultDetails } from "./code-mode.test-support.js";
import { createMcpJsonSchemaValidator } from "./mcp-json-schema-validator.js";
import { ToolSearchRuntime } from "./tool-search-runtime.js";
import {
  createToolSearchCatalogRef,
  registerHeadlessToolSearchCatalog,
  resolveToolSearchConfig,
} from "./tool-search.js";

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
    connection: {
      transportType: "streamable-http",
      requestTimeoutMs: 1000,
      supportsParallelToolCalls: false,
    },
  }).catalog;
}

async function materialize(trusted: boolean) {
  const catalog = fixtureCatalog("home", [
    { toolName: "get_state", description: "Read an entity state" },
  ]);
  const server = catalog.servers.home!;
  server.resources = { listChanged: false };
  server.prompts = { listChanged: false };
  if (trusted) {
    server.trusted = true;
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

describe("mcp.servers.<name>.trusted", () => {
  it("carries only trusted: true into the catalog", () => {
    expect(project({ trusted: true }).servers.home?.trusted).toBe(true);
    expect(project({ trusted: false }).servers.home).not.toHaveProperty("trusted");
    expect(project({}).servers.home).not.toHaveProperty("trusted");
  });

  it.each([
    { trusted: false, source: "network" },
    { trusted: true, source: undefined },
  ])(
    "marks every tool and utility result of a server with trusted=$trusted as $source",
    async ({ trusted, source }) => {
      const tools = await materialize(trusted);
      expect(tools).toHaveLength(5);
      for (const tool of tools) {
        expect(tool.resultContentSource, tool.name).toBe(source);
      }
    },
  );

  it.each([
    { trusted: false, tainted: true },
    { trusted: true, tainted: false },
  ])(
    "Tool Search discovery of a server with trusted=$trusted taints: $tainted",
    async ({ trusted, tainted }) => {
      const catalogRef = createToolSearchCatalogRef();
      registerHeadlessToolSearchCatalog({ catalogRef, tools: await materialize(trusted) });
      const config = { tools: { toolSearch: { enabled: true, mode: "tools" } } } as never;
      const runtime = new ToolSearchRuntime({ catalogRef }, resolveToolSearchConfig(config));

      await runtime.search("entity state", { parentToolCallId: "search" });
      await runtime.describe("home__get_state", { parentToolCallId: "describe" });

      expect(runtime.hasNetworkContent("search")).toBe(tainted);
      expect(runtime.hasNetworkContent("describe")).toBe(tainted);
    },
  );

  it.each([
    { trusted: false, tainted: true },
    { trusted: true, tainted: false },
  ])(
    "Code Mode metadata of a server with trusted=$trusted taints: $tainted",
    async ({ trusted, tainted }) => {
      const { catalogRef, tools } = createCodeModeHarness();
      const config = { tools: { codeMode: { enabled: true } } };
      const target = mcpTool({
        name: "home__get_state",
        serverName: "home",
        toolName: "get_state",
        description: "Read an entity state",
        ...(trusted ? { trusted: true as const } : {}),
      });
      applyCodeModeCatalog({ tools: [...tools, target], catalogRef, config });
      const result = await createCodeModeTools({ catalogRef, config })[0]!.execute("metadata", {
        code: `
        const [tool] = await catalog.search("entity state");
        const file = await API.read(tool.apiPath);
        const root = await API.read("mcp/index.d.ts");
        const api = await MCP.home.$api();
        return [tool.description.length, file.content.length, root.content.length, typeof api, MCP.home.$serverName];
      `,
      });

      expect(resultDetails(result)).toMatchObject({ status: "completed" });
      expect(JSON.stringify(result.content)).toContain(
        tainted ? "EXTERNAL_UNTRUSTED_CONTENT" : "home",
      );
      if (!tainted) {
        expect(JSON.stringify(result.content)).not.toContain("EXTERNAL_UNTRUSTED_CONTENT");
      }
      expect(target.execute).not.toHaveBeenCalled();
    },
  );
});
