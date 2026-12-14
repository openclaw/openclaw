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
import { loadSessionMcpConfig } from "../agents/agent-bundle-mcp-runtime-config.js";
import * as agentTools from "../agents/agent-tools.async.js";
import { prepareCliBundleMcpConfig } from "../agents/cli-runner/bundle-mcp.js";
import {
  cliNativeMcpPolicyContext,
  prepareNativeMcpTestConfig,
} from "../agents/cli-runner/bundle-mcp.test-support.js";
import * as mcpClientLifecycle from "../agents/mcp-client-lifecycle.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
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
  if (message.method === "tools/call") {
    fs.appendFileSync(startLog + ".calls", message.params.name + "\\n");
    reply(message.id, { structuredContent: { pid: process.pid, tool: message.params.name, since: message.params.arguments?.since ?? null, sources: [] }, content: [{ type: "text", text: "listed" }] });
  }
}
`;
function createMcpFixture(serverArgs: string[] = [], deny?: string[], pluginId?: string) {
  const root = tempDirs.make("openclaw-cron-mcp-");
  const serverPath = path.join(root, "sources.mjs");
  const startLog = path.join(root, "starts.log");
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(workspace);
  fs.writeFileSync(serverPath, SOURCES_SERVER);
  const command = (args: string[]) => ({ command: process.execPath, args });
  const source = command([serverPath, startLog, ...serverArgs]);
  const pluginRoot = path.join(root, "plugin");
  if (pluginId) {
    fs.mkdirSync(path.join(pluginRoot, ".claude-plugin"), { recursive: true });
    fs.writeFileSync(
      path.join(pluginRoot, ".claude-plugin/plugin.json"),
      JSON.stringify({ name: pluginId }),
    );
    fs.writeFileSync(
      path.join(pluginRoot, ".mcp.json"),
      JSON.stringify({ mcpServers: { sources: source } }),
    );
  }
  const config = {
    agents: { defaults: { workspace, skipBootstrap: true } },
    plugins: pluginId
      ? {
          allow: [pluginId],
          load: { paths: [pluginRoot] },
          entries: { [pluginId]: { enabled: true } },
        }
      : { enabled: false },
    tools: { deny },
    mcp: {
      servers: {
        ...(!pluginId ? { sources: source } : {}),
        team__sources: command([serverPath, startLog]),
        broken: command(["-e", "process.exit(3)"]),
      },
    },
  };
  const runtime = createCronScriptRuntime({ config });
  return {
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
    calls: () =>
      fs.existsSync(`${startLog}.calls`)
        ? fs.readFileSync(`${startLog}.calls`, "utf8").trim().split("\n")
        : [],
  };
}
const listScript = (server = "sources") => `
const listed = await MCP.${server}.listSources({ since: trigger.state?.cursor ?? "start" });
return { fire: false, state: {
    ...listed.structuredContent,
    deleteVisible: typeof MCP.${server}.deleteSource === "function",
} };
`;

it("preserves a source-approved collision name across condition and agent MCP", async () => {
  const root = tempDirs.make("openclaw-cron-mcp-collision-");
  const workspaceDir = path.join(root, "workspace");
  const pluginRoot = path.join(root, "plugin");
  const serverPath = path.join(root, "sources.mjs");
  const allowedLog = path.join(root, "allowed.log");
  const deniedLog = path.join(root, "denied.log");
  fs.mkdirSync(workspaceDir);
  fs.mkdirSync(path.join(pluginRoot, ".claude-plugin"), { recursive: true });
  fs.writeFileSync(serverPath, SOURCES_SERVER);
  fs.writeFileSync(
    path.join(pluginRoot, ".claude-plugin/plugin.json"),
    JSON.stringify({ name: "notes" }),
  );
  const server = (log: string) => ({ command: process.execPath, args: [serverPath, log] });
  fs.writeFileSync(
    path.join(pluginRoot, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        "notes.east": server(deniedLog),
        "notes-east": server(allowedLog),
      },
    }),
  );
  const config: OpenClawConfig = {
    agents: { defaults: { workspace: workspaceDir, skipBootstrap: true } },
    plugins: {
      allow: ["notes"],
      load: { paths: [pluginRoot] },
      entries: { notes: { enabled: true } },
    },
    tools: { profile: "coding" },
    mcp: { servers: { "notes.east": server(deniedLog) } },
  };
  const scribeReaders = { pluginId: "notes", skills: [] };
  const exactToolGrant = { mode: "exact" as const, allow: ["notes-east-2__list_sources"] };
  const inventory = loadSessionMcpConfig({ workspaceDir, cfg: config });
  expect(inventory.safeServerNamesByServer.get("notes-east")).toBe("notes-east-2");
  const condition = createCronScriptRuntime({ config });
  expect(
    await condition.evaluateTrigger({
      jobId: "collision-condition",
      script: listScript("notesEast2"),
      state: null,
      toolsAllow: exactToolGrant.allow,
      toolsAllowExact: true,
      scribeReaders,
    }),
  ).toMatchObject({ kind: "evaluated", state: { tool: "list_sources", deleteVisible: false } });
  const embedded = await materializeStaticMcpToolsForHarnessRunCore({
    sessionId: "collision-embedded",
    workspaceDir,
    cfg: config,
    toolsAllow: exactToolGrant,
    toolBindings: { scribeReaders },
  });
  try {
    expect(embedded.tools.map((tool) => tool.name)).toEqual(exactToolGrant.allow);
    expect(await embedded.tools[0]!.execute("collision-read", {})).toMatchObject({
      details: { structuredContent: { tool: "list_sources" } },
    });
  } finally {
    await embedded.dispose();
  }
  const projected = await prepareNativeMcpTestConfig({
    sessionId: "collision-native",
    workspaceDir,
    config,
    toolsAllow: [],
    exactToolGrant,
    toolBindings: { scribeReaders },
  });
  expect(Object.keys(projected?.mcp_servers ?? {})).toEqual(["notes-east"]);
  expect(projected?.mcp_servers["notes-east"]).toMatchObject({
    enabled_tools: ["list_sources"],
    disabled_tools: ["delete_source"],
  });
  const cli = await prepareCliBundleMcpConfig({
    enabled: true,
    backend: { command: "codex", args: ["exec"] },
    mode: "codex-config-overrides",
    workspaceDir,
    config,
    toolBindings: { scribeReaders },
    nativeMcpPolicy: {
      ...cliNativeMcpPolicyContext(config, "collision-cli", workspaceDir),
      runtimeToolsAllow: exactToolGrant,
    },
  });
  try {
    const override = cli.backend.args?.find((arg) => arg.startsWith("mcp_servers="));
    expect(override).toContain("notes-east =");
    expect(override).not.toContain("notes.east");
    expect(override).toContain('enabled_tools = ["list_sources"]');
    expect(override).toContain('disabled_tools = ["delete_source"]');
  } finally {
    await cli.cleanup?.();
  }
  expect(fs.existsSync(deniedLog)).toBe(false);
  expect(fs.readFileSync(`${allowedLog}.calls`, "utf8").trim().split("\n")).toEqual([
    "list_sources",
    "list_sources",
  ]);
  const requesterCollision: OpenClawConfig = {
    ...config,
    mcp: {
      servers: {
        "notes.east": {
          ...server(deniedLog),
          auth: "oauth",
          oauth: { identity: "per-requester" },
        },
      },
    },
  };
  const scheduled = await materializeStaticMcpToolsForHarnessRunCore({
    sessionId: "collision-scheduled-requester",
    workspaceDir,
    cfg: requesterCollision,
    toolsAllow: exactToolGrant,
    toolBindings: { scribeReaders },
  });
  try {
    expect(scheduled.tools.map((tool) => tool.name)).toEqual(exactToolGrant.allow);
    expect(await scheduled.tools[0]!.execute("scheduled-read", {})).toMatchObject({
      details: { structuredContent: { tool: "list_sources" } },
    });
  } finally {
    await scheduled.dispose();
  }
  const nativeOnly = await prepareNativeMcpTestConfig({
    sessionId: "collision-native-requester",
    workspaceDir,
    config: requesterCollision,
    exactToolGrant: { mode: "exact", allow: ["notes-east__list_sources"] },
    toolBindings: { scribeReaders },
  });
  expect(Object.keys(nativeOnly?.mcp_servers ?? {})).toEqual(["notes-east"]);
  expect(nativeOnly?.mcp_servers["notes-east"]).toMatchObject({
    enabled_tools: ["list_sources"],
    disabled_tools: ["delete_source"],
  });
  expect(fs.existsSync(deniedLog)).toBe(false);
  const disabledConfig: OpenClawConfig = {
    ...config,
    mcp: {
      servers: {
        ...config.mcp?.servers,
        "notes-east": { enabled: false },
      },
    },
  };
  expect(
    await prepareNativeMcpTestConfig({
      sessionId: "collision-disabled",
      workspaceDir,
      config: disabledConfig,
      toolsAllow: [],
      exactToolGrant,
      toolBindings: { scribeReaders },
    }),
  ).toBeUndefined();
  expect(fs.existsSync(deniedLog)).toBe(false);
});

it("keeps a condition bound to its approved read-only MCP source", async () => {
  const fixture = createMcpFixture([], undefined, "notes");
  const input = {
    declarationKey: "knowledge:scribe:knowledge:p-notes",
    toolsAllow: ["sources__list_sources", "sources__delete_source"],
    toolsAllowExact: true as const,
  };
  const replacement = createMcpFixture([], undefined, "replaced-notes");
  await expect(
    replacement.evaluate({ ...input, scribeReaders: { pluginId: "notes", skills: [] } }),
  ).resolves.toMatchObject({ kind: "error" });
  expect(replacement.starts()).toBe(0);
  expect(replacement.calls()).toEqual([]);
  const allowed = await fixture.evaluate({
    ...input,
    scribeReaders: { pluginId: "notes", skills: [] },
  });
  expect(allowed).toMatchObject({ kind: "evaluated", state: { tool: "list_sources" } });
  const approvedStarts = fixture.starts();
  for (const scribeReaders of [{ pluginId: "replaced-notes", skills: [] }, undefined]) {
    await expect(fixture.evaluate({ ...input, scribeReaders })).resolves.toMatchObject({
      kind: "error",
    });
  }
  expect(fixture.calls()).toEqual(["list_sources"]);
  expect(fixture.starts()).toBe(approvedStarts);
  expect(allowed).toMatchObject({ state: { deleteVisible: false } });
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

it("refreshes condition tools when the same job acquires a source restriction", async () => {
  const fixture = createMcpFixture();
  const input = {
    toolsAllow: ["sources__list_sources"],
    toolsAllowExact: true as const,
    script:
      'return {fire:false,state:typeof MCP !== "undefined" && typeof MCP.sources?.listSources === "function"};',
  };
  expect(await fixture.evaluate(input)).toMatchObject({ kind: "evaluated", state: true });
  expect(
    await fixture.evaluate({ ...input, scribeReaders: { pluginId: "notes", skills: [] } }),
  ).toMatchObject({ kind: "evaluated", state: false });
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
