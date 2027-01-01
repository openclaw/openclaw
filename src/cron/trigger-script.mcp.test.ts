import { once } from "node:events";
import fs from "node:fs";
import net, { type AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  readMcpFixtureMessage,
  replyMcpFixtureResult,
  startMcpHttpFixture,
} from "../agents/agent-bundle-mcp-lifecycle.test-support.js";
import { disposeAllSessionMcpRuntimes } from "../agents/agent-bundle-mcp-manager-api.js";
import { bindSessionMcpRuntimeTestScheduler } from "../agents/agent-bundle-mcp-manager.test-support.js";
import * as agentTools from "../agents/agent-tools.async.js";
import * as mcpClientLifecycle from "../agents/mcp-client-lifecycle.js";
import * as monotonicTime from "../shared/monotonic-time.js";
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
    { name: "list_sources", inputSchema: { type: "object", properties: { since: { type: "string" } } } },
    { name: "delete_source", inputSchema: { type: "object" } },
  ] });
  if (message.method === "tools/call") reply(message.id, { structuredContent: { pid: process.pid, tool: message.params.name, since: message.params.arguments?.since ?? null, sources: [] }, content: [{ type: "text", text: "listed" }] });
}
`;
function createMcpFixture(serverArgs: string[] = [], deny?: string[]) {
  const root = tempDirs.make("openclaw-cron-mcp-");
  const serverPath = path.join(root, "sources.mjs");
  const startLog = path.join(root, "starts.log");
  const prefixLog = path.join(root, "prefix.log");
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
        team: command([serverPath, prefixLog]),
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
    prefixStarted: () => fs.existsSync(prefixLog),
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

it.each([
  { server: "sources", tool: "list_sources", cursor: "c1" },
  { server: "team__sources", tool: "*", cursor: null },
  { server: "team__sources", tool: "list_sources", cursor: null },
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
  expect(fixture.prefixStarted()).toBe(false);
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

async function answerMcpFixture(
  request: Parameters<typeof readMcpFixtureMessage>[0],
  response: Parameters<typeof replyMcpFixtureResult>[0],
  tool: string,
  structuredContent: Record<string, unknown>,
) {
  const message = await readMcpFixtureMessage(request);
  if (message.method === "initialize") {
    replyMcpFixtureResult(response, message, {
      protocolVersion: message.params?.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "fixture", version: "1" },
    });
  } else if (message.method === "tools/list") {
    replyMcpFixtureResult(response, message, {
      tools: [{ name: tool, inputSchema: { type: "object" } }],
    });
  } else if (message.method === "tools/call") {
    replyMcpFixtureResult(response, message, {
      content: [{ type: "text", text: "pong" }],
      structuredContent,
    });
  } else {
    response.writeHead(message.method === "server/discover" ? 400 : 202).end();
  }
  return message.method;
}

it.for([
  {
    script:
      "return { fire: false, state: { replies: [(await MCP.target.ping({})).structuredContent.pong] } };",
    evaluated: { fire: false, state: { replies: [true] } },
  },
  {
    script: "return { fire: !(await MCP.target.ping({})).structuredContent.pong };",
    evaluated: { fire: false },
  },
])(
  "recovers the requested MCP server after startup backoff without waiting for unused grants: $script",
  async ({ script, evaluated }, { onTestFinished }) => {
    let ready = false;
    let requests = 0;
    let calls = 0;
    let unused = 0;
    const server = await startMcpHttpFixture(async (request, response) => {
      if (request.url === "/unused") {
        unused++;
        response.writeHead(503).end();
        return;
      }
      if (request.method !== "POST") {
        response.writeHead(405).end();
        return;
      }
      requests++;
      if (!ready) {
        response.writeHead(503).end();
        return;
      }
      if ((await answerMcpFixture(request, response, "ping", { pong: true })) === "tools/call") {
        calls++;
      }
    });
    onTestFinished(server.close);
    const workspace = tempDirs.make("openclaw-cron-retry-");
    const endpoint = (route: string) => ({
      transport: "streamable-http" as const,
      url: server.url + route,
    });
    const runtime = createCronScriptRuntime({
      config: {
        agents: { defaults: { workspace, skipBootstrap: true } },
        plugins: { enabled: false },
        mcp: { servers: { target: endpoint("/target"), unused: endpoint("/unused") } },
      },
    });
    const evaluate = () =>
      runtime.evaluateTrigger({
        jobId: "mcp-recovery",
        state: null,
        script,
        toolsAllow: ["target__ping", "unused__*"],
      });
    const unavailable = {
      kind: "error",
      error: expect.stringContaining('MCP server "target" is unavailable'),
    };
    await expect(evaluate()).resolves.toMatchObject(unavailable);
    const failures = requests;
    expect(failures).toBeGreaterThan(0);
    ready = true;
    await expect(evaluate()).resolves.toMatchObject(unavailable);
    expect(requests).toBe(failures);
    vi.spyOn(monotonicTime, "monotonicNow").mockImplementation(() => performance.now() + 31_000);
    await expect(evaluate()).resolves.toMatchObject({ kind: "evaluated", ...evaluated });
    expect(calls).toBe(1);
    expect(unused).toBe(0);
  },
);

it("keeps a granted tool name that another granted server's tools determine", async ({
  onTestFinished,
}) => {
  const server = await startMcpHttpFixture(async (request, response) => {
    if (request.method !== "POST") {
      response.writeHead(405).end();
      return;
    }
    await answerMcpFixture(request, response, request.url === "/team" ? "sources__ping" : "ping", {
      route: request.url,
    });
  });
  onTestFinished(server.close);
  const workspace = tempDirs.make("openclaw-cron-names-");
  const endpoint = (route: string) => ({
    transport: "streamable-http" as const,
    url: server.url + route,
  });
  const runtime = createCronScriptRuntime({
    config: {
      agents: { defaults: { workspace, skipBootstrap: true } },
      plugins: { enabled: false },
      mcp: { servers: { team: endpoint("/team"), team__sources: endpoint("/team-sources") } },
    },
  });
  await expect(
    runtime.evaluateTrigger({
      jobId: "mcp-names",
      state: null,
      script:
        "return { fire: false, state: (await MCP.teamSources.ping({})).structuredContent.route };",
      toolsAllow: ["team__other", "team__sources__ping-2"],
    }),
  ).resolves.toMatchObject({ kind: "evaluated", fire: false, state: "/team-sources" });
});

it.each([
  "(await MCP.$api()).servers.length",
  "[MCP.sources, MCP[trigger.state]].filter(Boolean).length",
  "[MCP.sources, MCP.teamSources].filter(Boolean).length",
])("keeps the full granted catalog for %s", async (expression) => {
  const fixture = createMcpFixture();
  await expect(
    fixture.evaluate({
      toolsAllow: ["sources__list_sources", "team__sources__list_sources"],
      script: `return {fire:false,state:${expression}};`,
      state: "teamSources",
    }),
  ).resolves.toMatchObject({ kind: "evaluated", state: 2 });
});

it.each([
  "Boolean(MCP.broken)",
  "Boolean(await MCP.broken?.ping({}))",
  "!!MCP.broken",
  "!!(await MCP.broken?.ping({}))",
])("keeps the namespace available when probing %s", async (probe) => {
  const fixture = createMcpFixture();
  await expect(
    fixture.evaluate({
      toolsAllow: ["sources__list_sources", "broken__*"],
      script: `return { fire: ${probe} };`,
    }),
  ).resolves.toMatchObject({ kind: "evaluated", fire: false });
});

it("keeps other grants visible through the script's global this", async () => {
  const fixture = createMcpFixture();
  await expect(
    fixture.evaluate({
      toolsAllow: ["sources__list_sources", "team__list_sources"],
      script: `
        await MCP.sources.listSources({});
        const other = await this.MCP.team.listSources({ since: "next" });
        return { fire: false, state: other.structuredContent.since };
      `,
    }),
  ).resolves.toMatchObject({ kind: "evaluated", fire: false, state: "next" });
});

it.each([
  [
    "a skipped destructuring default",
    `
      const { cached = await MCP.sources.listSources({}) } = trigger.state;
      return { fire: false, state: cached };
    `,
  ],
  [
    "a negated call behind a short circuit",
    "return { fire: !(trigger.state.cached || (await MCP.sources.listSources({}))), state: trigger.state.cached };",
  ],
])("keeps normal discovery for %s", async (_name, script) => {
  const fixture = createMcpFixture();
  await expect(
    fixture.evaluate({
      toolsAllow: ["sources__list_sources", "team__list_sources"],
      state: { cached: "saved" },
      script,
    }),
  ).resolves.toMatchObject({ kind: "evaluated", fire: false, state: "saved" });
  expect(fixture.prefixStarted()).toBe(true);
});
