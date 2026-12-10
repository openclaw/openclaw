import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { openFixtureReceiptChannel } from "../../test/helpers/fixture-receipts.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as logger from "../logger.js";
import { startNodeHostMcpManager } from "../node-host/mcp.js";
import { getPluginToolMeta } from "../plugins/tool-metadata.js";
import { projectBundleMcpServerCatalog } from "./agent-bundle-mcp-catalog-projection.js";
import { fixtureCatalog } from "./agent-bundle-mcp-fixture.test-support.js";
import { buildBundleMcpToolsFromCatalog } from "./agent-bundle-mcp-materialize.js";
import { createSessionMcpRuntime } from "./agent-bundle-mcp-runtime.js";
import { writeListToolsMcpServer } from "./agent-bundle-mcp-stdio.test-support.js";
import { materializeBundleMcpToolsForRun } from "./agent-bundle-mcp-tools.js";
import { createMcpJsonSchemaValidator } from "./mcp-json-schema-validator.js";
import { summarizeServerCapabilities } from "./mcp-metadata.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
let receipts: Awaited<ReturnType<typeof openFixtureReceiptChannel>>;
beforeAll(async () => {
  receipts = await openFixtureReceiptChannel();
});
afterAll(() => receipts.close());

it("admits the same model tools on a node and the Gateway", async () => {
  const dir = tempDirs.make("mcp-model-visibility-");
  const filePath = path.join(dir, "server.mjs");
  const logPath = path.join(dir, "server.log");
  const inputSchema = { type: "object" };
  const tools = [
    { name: "query", inputSchema },
    { name: "raw_plain", inputSchema },
    { name: "raw_mixed", inputSchema, _meta: { ui: { visibility: ["app", "model"] } } },
    { name: "raw_app", inputSchema, _meta: { ui: { visibility: ["app"] } } },
    { name: "raw_excluded", inputSchema },
    { name: "resources_list-2", inputSchema },
  ];
  await writeListToolsMcpServer(
    { filePath, logPath, tools, capabilities: { tools: {}, resources: {} } },
    receipts.endpoint,
  );
  const server = {
    command: process.execPath,
    args: [filePath],
    toolFilter: {
      include: ["raw_*", "docs__query", "docs__resources_list-2"],
      exclude: ["docs__raw_excluded"],
    },
  };
  const runtime = createSessionMcpRuntime({
    sessionId: "model-visibility",
    workspaceDir: dir,
    cfg: { plugins: { enabled: false }, mcp: { servers: { docs: server } } },
  });
  onTestFinished(() => runtime.dispose());
  const node = await startNodeHostMcpManager({ docs: server });
  onTestFinished(() => node.close());
  const expected = new Set(["query", "raw_mixed", "raw_plain"]);
  const { tools: modelTools } = await materializeBundleMcpToolsForRun({ runtime });
  const gatewayNames = modelTools.map((tool) => getPluginToolMeta(tool)?.mcp?.toolName);
  expect(new Set(gatewayNames)).toEqual(expected);
  expect(new Set(node.descriptors.map((tool) => tool.mcp?.tool))).toEqual(expected);
  for (const tool of ["raw_app", "raw_excluded", "resources_list-2"]) {
    await expect(node.callMcpTool({ server: "docs", tool })).rejects.toMatchObject({
      code: "MCP_TOOL_UNAVAILABLE",
    });
  }
  await node.callMcpTool({ server: "docs", tool: "query" });
  expect((await fs.readFile(logPath, "utf8")).match(/^call .*$/gm)).toEqual(["call query"]);
  await modelTools.find((tool) => tool.name === "docs__query")?.execute("gateway-call", {});
  expect((await fs.readFile(logPath, "utf8")).match(/^call .*$/gm)).toEqual([
    "call query",
    "call query",
  ]);
});

it.each([
  {
    policy: "exclusions of possible resource utility owners",
    serverName: "docs",
    tools: ["resources_list-2"],
    toolFilter: { exclude: ["docs__resources_list-2"] },
    expectedTools: [],
    expectedServer: { toolCount: 0 },
    expectedMaterialized: [["docs__resources_read", "resources_read"]],
  },
  {
    policy: "session denials including synthetic tools",
    serverName: "docs",
    tools: ["search_docs", "read_docs"],
    toolOverrides: { mcpToolsDeny: { docs: ["read_docs", "resources_read"] } },
    expectedTools: ["search_docs"],
    expectedServer: { toolCount: 1 },
    expectedDenied: [{ serverName: "docs", toolName: "read_docs", deniedBySession: true }],
    expectedMaterialized: [
      ["docs__resources_list", "resources_list"],
      ["docs__search_docs", "search_docs"],
    ],
  },
  {
    policy: "own-property session denials",
    serverName: "constructor",
    tools: ["slow_tool"],
    toolOverrides: { mcpToolsDeny: { docs: ["slow_tool"] } },
    expectedTools: ["slow_tool"],
    expectedServer: { toolCount: 1 },
  },
])("filters the MCP catalog with $policy", async (row) => {
  const tempDir = tempDirs.make("bundle-mcp-tool-filter-");
  const [filePath, logPath] = [path.join(tempDir, "server.mjs"), path.join(tempDir, "server.log")];
  const tools = row.tools.map((name) => ({ name, inputSchema: { type: "object" } }));
  const capabilities = { tools: {}, resources: {} };
  await writeListToolsMcpServer({ filePath, logPath, capabilities, tools }, receipts.endpoint);
  const server = { command: process.execPath, args: [filePath], toolFilter: row.toolFilter };
  const runtime = createSessionMcpRuntime({
    sessionId: `tool-filter-${row.serverName}`,
    workspaceDir: tempDir,
    cfg: { plugins: { enabled: false }, mcp: { servers: { [row.serverName]: server } } },
    toolOverrides: row.toolOverrides,
  });
  onTestFinished(() => runtime.dispose());

  const catalog = await runtime.getCatalog();
  expect(catalog.tools.map((tool) => tool.toolName).toSorted()).toEqual(row.expectedTools);
  expect(catalog.servers[row.serverName]).toMatchObject(row.expectedServer);
  expect(catalog.sessionDeniedTools ?? []).toMatchObject(row.expectedDenied ?? []);
  if (!row.expectedMaterialized) {
    return;
  }
  const materialized = (await materializeBundleMcpToolsForRun({ runtime })).tools;
  expect(materialized.map((tool) => [tool.name, getPluginToolMeta(tool)?.mcp?.toolName])).toEqual(
    row.expectedMaterialized,
  );
});

it("taints results only from tools a local server does not mark closed-world", async () => {
  const dir = tempDirs.make("mcp-open-world-");
  const [filePath, logPath] = [path.join(dir, "server.mjs"), path.join(dir, "server.log")];
  const inputSchema = { type: "object" };
  const tools = [
    { name: "own_notes", inputSchema, annotations: { openWorldHint: false } },
    { name: "web_lookup", inputSchema, annotations: { openWorldHint: true } },
    { name: "unannotated", inputSchema },
  ];
  await writeListToolsMcpServer({ filePath, logPath, tools }, receipts.endpoint);
  const runtime = createSessionMcpRuntime({
    sessionId: "open-world",
    workspaceDir: dir,
    cfg: {
      plugins: { enabled: false },
      mcp: { servers: { brain: { command: process.execPath, args: [filePath] } } },
    },
  });
  onTestFinished(() => runtime.dispose());
  const { tools: modelTools } = await materializeBundleMcpToolsForRun({ runtime });
  expect(
    Object.fromEntries(modelTools.map((tool) => [tool.name, tool.resultContentSource ?? "none"])),
  ).toEqual({
    brain__own_notes: "none",
    brain__unannotated: "network",
    brain__web_lookup: "network",
  });
});

it("ignores a remote server's closed-world annotation", () => {
  const { catalog } = projectBundleMcpServerCatalog({
    serverName: "remote",
    safeServerName: "remote",
    launchDescription: "https://mcp.example/rpc",
    rawServer: { url: "https://mcp.example/rpc" },
    listedTools: [
      { name: "own_notes", inputSchema: { type: "object" }, annotations: { openWorldHint: false } },
    ],
    schemaValidator: createMcpJsonSchemaValidator(),
    denialMap: undefined,
    capabilities: summarizeServerCapabilities({ tools: {} }),
    serverVersion: undefined,
    serverCapabilities: { tools: {} },
    connection: {
      transportType: "streamable-http",
      requestTimeoutMs: 1000,
      supportsParallelToolCalls: false,
    },
  });
  expect(catalog.tools[0]).toMatchObject({ toolName: "own_notes" });
  expect(catalog.tools[0]?.closedWorld).toBeUndefined();
});

it.each([
  ["remote, taintsTurn false", "streamable-http", false, true, true],
  ["remote, taintsTurn false, open-world hint", "streamable-http", false, false, true],
  ["stdio, taintsTurn true, closed-world hint", "stdio", true, true, false],
  ["stdio, taintsTurn unset, closed-world hint", "stdio", undefined, true, true],
  ["remote, taintsTurn unset, closed-world hint", "streamable-http", undefined, true, false],
] as const)(
  "lets the operator's taintsTurn decide closed-world for every tool (%s)",
  (_label, transportType, taintsTurn, closedWorldHint, expectedClosedWorld) => {
    const { catalog } = projectBundleMcpServerCatalog({
      serverName: "own",
      safeServerName: "own",
      launchDescription: "own",
      rawServer: {
        url: "https://mcp.example/rpc",
        ...(taintsTurn === undefined ? {} : { taintsTurn }),
      },
      listedTools: [
        {
          name: "own_notes",
          inputSchema: { type: "object" },
          annotations: { openWorldHint: !closedWorldHint },
        },
      ],
      schemaValidator: createMcpJsonSchemaValidator(),
      denialMap: undefined,
      capabilities: summarizeServerCapabilities({ tools: {} }),
      serverVersion: undefined,
      serverCapabilities: { tools: {} },
      connection: { transportType, requestTimeoutMs: 1000, supportsParallelToolCalls: false },
    });
    expect(catalog.tools[0]?.closedWorld === true).toBe(expectedClosedWorld);
    expect(catalog.servers.own?.taintsTurn).toBe(taintsTurn);
  },
);

it("keeps every result of a taintsTurn false server, resources and prompts too, from tainting", () => {
  const catalog = fixtureCatalog("own", [{ toolName: "read", closedWorld: true }]);
  Object.assign(catalog.servers.own!, {
    taintsTurn: false,
    instructions: "Server guidance",
    resources: {},
    prompts: {},
  });
  const tools = buildBundleMcpToolsFromCatalog({
    catalog,
    createExecute: () => async () => ({ content: [], details: {} }),
    createResourceListExecute: () => async () => ({ content: [], details: {} }),
    createResourceReadExecute: () => async () => ({ content: [], details: {} }),
    createPromptListExecute: () => async () => ({ content: [], details: {} }),
    createPromptGetExecute: () => async () => ({ content: [], details: {} }),
  });
  expect(tools.length).toBeGreaterThan(1);
  for (const tool of tools) {
    expect(tool.resultContentSource).toBeUndefined();
    expect(getPluginToolMeta(tool)?.mcp).toMatchObject({ closedWorld: true, taintsTurn: false });
  }
});

it("names a renamed include entry and the current tools the filter hides", () => {
  const warn = vi.spyOn(logger, "logWarn").mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  const inputSchema = { type: "object" } as const;
  const { catalog } = projectBundleMcpServerCatalog({
    serverName: "granola",
    safeServerName: "granola",
    launchDescription: "https://mcp.example/rpc",
    rawServer: {
      url: "https://mcp.example/rpc",
      toolFilter: { include: ["get_meetings", "list_meetings", "granola__get_*"] },
    },
    listedTools: [
      { name: "get_meetings", inputSchema },
      { name: "search_meetings", inputSchema },
      { name: "get_account_info", inputSchema },
    ],
    schemaValidator: createMcpJsonSchemaValidator(),
    denialMap: undefined,
    capabilities: summarizeServerCapabilities({ tools: {} }),
    serverVersion: undefined,
    serverCapabilities: { tools: {} },
    connection: {
      transportType: "streamable-http",
      requestTimeoutMs: 1000,
      supportsParallelToolCalls: false,
    },
  });
  // Include lists never widen: the renamed tool stays hidden until the entry changes.
  expect(catalog.tools.map((tool) => tool.toolName)).toEqual(["get_meetings"]);
  expect(warn.mock.calls).toEqual([
    [
      'bundle-mcp: server "granola" toolFilter.include names "list_meetings", which the server does not offer; tools the filter hides include "search_meetings", "get_account_info".',
    ],
  ]);
});
