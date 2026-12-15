import { once } from "node:events";
import fs from "node:fs";
import net, { type AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { materializeStaticMcpToolsForHarnessRunCore } from "../agents/agent-bundle-mcp-harness.js";
import { disposeAllSessionMcpRuntimes } from "../agents/agent-bundle-mcp-manager-api.js";
import { bindSessionMcpRuntimeTestScheduler } from "../agents/agent-bundle-mcp-manager.test-support.js";
import * as agentTools from "../agents/agent-tools.async.js";
import * as mcpClientLifecycle from "../agents/mcp-client-lifecycle.js";
import { writeBundleTextFiles } from "../plugins/bundle-mcp.test-support.js";
import { createCronScriptRuntimeFixture as createCronScriptRuntime } from "./trigger-script.test-helpers.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
beforeEach(bindSessionMcpRuntimeTestScheduler);
afterEach(disposeAllSessionMcpRuntimes);
afterEach(() => vi.restoreAllMocks());

const SOURCES_SERVER = `
import fs from "node:fs";
import net from "node:net";
import readline from "node:readline";
const [startLog, port, mode] = process.argv.slice(2);
fs.appendFileSync(startLog, "start\\n");
if (port) {
  process.on("SIGTERM", () => {});
  net.connect(Number(port), "127.0.0.1");
}
function reply(id, result) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n"); }
for await (const line of readline.createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (mode === "hang") continue;
  if (message.method === "initialize") reply(message.id, { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "sources", version: "1" } });
  if (message.method === "tools/list") reply(message.id, { tools: [
    { name: "list_sources", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: { since: { type: "string" } } } },
    { name: "delete_source", inputSchema: { type: "object" } },
  ] });
  if (message.method === "tools/call") reply(message.id, { structuredContent: { pid: process.pid, tool: message.params.name, since: message.params.arguments?.since ?? null, sources: [] }, content: [{ type: "text", text: "listed" }] });
}
`;
function createMcpFixture(serverArgs: string[] = [], deny?: string[]) {
  const root = tempDirs.make("openclaw-cron-mcp-");
  const serverPath = path.join(root, "sources.mjs");
  const startLog = path.join(root, "starts.log");
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace);
  fs.writeFileSync(serverPath, SOURCES_SERVER);
  const command = (args: string[]) => ({ command: process.execPath, args });
  const config = {
    agents: { defaults: { workspace, skipBootstrap: true } },
    plugins: { enabled: false },
    tools: { deny },
    mcp: {
      servers: {
        sources: command([serverPath, startLog, ...serverArgs]),
        team__sources: command([serverPath, startLog]),
        broken: command(["-e", "process.exit(3)"]),
      },
    },
  };
  const runtime = createCronScriptRuntime({ config });
  return {
    workspace,
    source: config.mcp.servers.sources,
    evaluate: (input: Partial<Parameters<typeof runtime.evaluateTrigger>[0]> = {}) =>
      runtime.evaluateTrigger({
        jobId: "mcp-trigger",
        script: listScript(),
        state: null,
        ...input,
      }),
    starts: () =>
      (fs.existsSync(startLog) ? fs.readFileSync(startLog, "utf8").split("\n") : []).filter(Boolean)
        .length,
  };
}
const listScript = (server = "sources") => `
const listed = await MCP.${server}.listSources({ since: trigger.state?.cursor ?? "start" });
return { fire: false, state: {
    ...listed.structuredContent,
    deleteVisible: typeof MCP.${server}.deleteSource === "function",
} };
`;

it("refuses a replacement before startup and drops cached access when approval changes", async () => {
  const fixture = createMcpFixture();
  const grant = { toolsAllow: ["sources__list_sources"], toolsAllowExact: true as const };
  const restricted = {
    ...grant,
    declarationKey: "knowledge:scribe:knowledge:p-notes",
    scribeReaders: { pluginId: "notes", skills: [] },
  };
  await expect(fixture.evaluate(restricted)).resolves.toMatchObject({ kind: "error" });
  expect(fixture.starts()).toBe(0);
  await expect(fixture.evaluate(grant)).resolves.toMatchObject({ kind: "evaluated" });
  const starts = fixture.starts();
  await expect(
    fixture.evaluate({ ...restricted, scribeReaders: undefined }),
  ).resolves.toMatchObject({ kind: "error" });
  expect(fixture.starts()).toBe(starts);
});

it("keeps the approved read-only tool when two connectors share a tool prefix", async () => {
  const { workspace, source } = createMcpFixture();
  const root = path.join(workspace, "notes");
  const denied = path.join(workspace, "denied.log");
  const replacement = { command: process.execPath, args: [source.args[0]!, denied] };
  await writeBundleTextFiles(root, {
    ".claude-plugin/plugin.json": JSON.stringify({ name: "notes" }),
    ".mcp.json": JSON.stringify({
      mcpServers: { "notes.east": replacement, "notes-east": source },
    }),
  });
  const config = {
    agents: { defaults: { workspace, skipBootstrap: true } },
    plugins: { allow: ["notes"], load: { paths: [root] }, entries: { notes: { enabled: true } } },
    mcp: { servers: { "notes.east": replacement } },
  };
  const scribeReaders = { pluginId: "notes", skills: [] };
  const allow = ["notes-east-2__list_sources", "notes-east-2__delete_source"];
  const result = await createCronScriptRuntime({ config }).evaluateTrigger({
    jobId: "notes",
    script: listScript("notesEast2"),
    state: null,
    toolsAllow: allow,
    toolsAllowExact: true,
    scribeReaders,
  });
  expect(result).toMatchObject({
    kind: "evaluated",
    state: { tool: "list_sources", deleteVisible: false },
  });
  const agent = await materializeStaticMcpToolsForHarnessRunCore({
    sessionId: "notes",
    workspaceDir: workspace,
    cfg: config,
    toolsAllow: { mode: "exact", allow },
    toolBindings: { scribeReaders },
  });
  try {
    expect(agent.tools.map((tool) => tool.name)).toEqual(["notes-east-2__list_sources"]);
    expect(await agent.tools[0]!.execute("read", {})).toMatchObject({
      details: { structuredContent: { tool: "list_sources" } },
    });
    expect(fs.existsSync(denied)).toBe(false);
  } finally {
    await agent.dispose();
  }
});

it.each([
  { server: "sources", tool: "list_sources", cursor: "c1" },
  { server: "team__sources", tool: "*", cursor: null },
] as const)("authorizes $server/$tool and retires MCP", async ({ server, tool, cursor }) => {
  const fixture = createMcpFixture([], tool === "*" ? ["team__sources__delete_source"] : undefined);
  const result = await fixture.evaluate({
    script: listScript(server === "sources" ? "sources" : "teamSources"),
    state: cursor === null ? null : { cursor },
    toolsAllow: [`${server}__${tool}`, "broken__*"],
  });
  expect(result).toMatchObject({
    kind: "evaluated",
    fire: false,
    state: { tool: "list_sources", since: cursor ?? "start", deleteVisible: false },
  });
  const state = "state" in result ? (result.state as { pid: number }) : undefined;
  expect(() => process.kill(state?.pid ?? 0, 0)).toThrow();
  expect(fixture.starts()).toBe(2);
  if (server === "sources") {
    await expect(
      fixture.evaluate({
        script: "await MCP.broken.ping({}); return { fire: false };",
        toolsAllow: ["sources__list_sources", "broken__*"],
      }),
    ).resolves.toMatchObject({
      kind: "error",
      code: "internal_error",
      error: expect.stringContaining('MCP server "broken" is unavailable'),
    });
  }
});

it.for([
  { caps: "a wildcard", toolsAllow: ["*"] },
  { caps: "no toolsAllow", toolsAllow: undefined },
])("starts no MCP server for $caps", async ({ toolsAllow }, { signal }) => {
  vi.spyOn(agentTools, "createOpenClawCodingToolsInternalAsync").mockResolvedValue([]);
  const fixture = createMcpFixture();
  await expect(
    fixture.evaluate({
      script: "return { fire: false, state: typeof MCP };",
      toolsAllow,
      abortSignal: signal,
    }),
  ).resolves.toEqual({ kind: "evaluated", fire: false, state: "undefined" });
  expect(fixture.starts()).toBe(0);
});

it.each(["evaluated", "aborted"] as const)("returns %s before MCP retirement", async (outcome) => {
  const dispose = mcpClientLifecycle.disposeMcpClient;
  vi.spyOn(mcpClientLifecycle, "disposeMcpClient").mockImplementation((session) =>
    dispose(session, 3_000),
  );
  const connected = createDeferred<net.Socket>();
  await using listener = net.createServer((socket) => connected.resolve(socket));
  await new Promise<void>((resolve) => {
    listener.listen(0, "127.0.0.1", resolve);
  });
  const port = (listener.address() as AddressInfo).port;
  const fixture = createMcpFixture([`${port}`, outcome === "aborted" ? "hang" : "reply"]);
  const controller = new AbortController();
  const evaluation = fixture.evaluate({
    toolsAllow: ["sources__*"],
    abortSignal: controller.signal,
  });
  const socket = await connected.promise;
  const closed = once(socket, "close");
  if (outcome === "aborted") {
    controller.abort();
  }
  const result = await evaluation;
  expect(result.kind === "error" ? result.code : result.kind).toBe(outcome);
  expect(socket.destroyed).toBe(false);
  await closed;
});
