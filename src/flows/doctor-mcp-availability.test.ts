import http from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import * as bundleMcpConfig from "../agents/agent-bundle-mcp-runtime-config.js";
import { configFor, modelDefinition } from "../agents/model-auth.fixtures.test-support.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { clearPluginMetadataLifecycleCaches } from "../plugins/plugin-metadata-lifecycle.js";
import { resetPluginRuntimeStateForTest } from "../plugins/runtime.js";
import { defaultRuntime } from "../runtime.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { acquireTestPortBlock, reserveTestPortListener } from "../test-utils/port-claims.js";
import { CORE_HEALTH_CHECKS } from "./doctor-core-checks.js";

afterEach(() => {
  vi.restoreAllMocks();
  clearPluginMetadataLifecycleCaches();
  resetPluginRuntimeStateForTest();
});

type RpcMessage = { id?: string | number; method: string; params?: { protocolVersion?: string } };
type State = Parameters<Parameters<typeof withOpenClawTestState>[1]>[0];

async function withMcpServer(handler: http.RequestListener, run: (port: number) => Promise<void>) {
  const { claim, listener, releaseListener } = await reserveTestPortListener({
    offsets: [0],
    createListener: () => http.createServer(handler),
  });
  try {
    await run(claim.port);
  } finally {
    listener.closeAllConnections();
    await releaseListener();
    await claim.release();
  }
}

function answerRpc(
  request: http.IncomingMessage,
  response: http.ServerResponse,
  reply: (message: RpcMessage) => object | string | null | undefined,
  stream?: http.ServerResponse,
) {
  if (request.method !== "POST") {
    response.writeHead(405).end();
    return;
  }
  let body = "";
  request.setEncoding("utf8");
  request.on("data", (chunk: string) => {
    body += chunk;
  });
  request.on("end", () => {
    const message = JSON.parse(body) as RpcMessage;
    const payload = reply(message);
    if (response.writableEnded || payload === null) {
      return;
    }
    if (message.id === undefined) {
      response.writeHead(202).end();
      return;
    }
    const result = {
      protocolVersion: message.params?.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "doctor-fixture", version: "1.0.0" },
    };
    const raw = typeof payload === "string";
    const frame = raw
      ? payload
      : JSON.stringify({ jsonrpc: "2.0", id: message.id, ...(payload ?? { result }) });
    if (stream) {
      stream.write(`data: ${frame}\n\n`);
      response.writeHead(202).end();
      return;
    }
    response
      .writeHead(200, { "content-type": raw ? "text/event-stream" : "application/json" })
      .end(raw ? `data: ${frame}\n\n` : frame);
  });
}

async function detectMcpFindings(
  state: State,
  agents: string[],
  servers?: NonNullable<OpenClawConfig["mcp"]>["servers"],
) {
  const cfg: OpenClawConfig = {
    agents: {
      ownership: "explicit",
      defaults: { systemAgent: { agentId: "alpha" }, model: "fixture/local" },
      entries: Object.fromEntries(agents.map((id) => [id, { workspace: state.path(id) }])),
    },
    ...configFor("fixture", "http://127.0.0.1:1/v1", {
      api: "openai-completions",
      models: [modelDefinition("local", { name: "Local fixture", reasoning: false })],
    }),
    plugins: { slots: { memory: "none" } },
    ...(servers ? { mcp: { servers } } : {}),
  };
  const check = CORE_HEALTH_CHECKS.find((entry) => entry.id === "core/doctor/runtime-tool-schemas");
  return await check!.detect({ mode: "lint", cfg, runtime: defaultRuntime, env: process.env });
}

type Scenario = {
  name: string;
  severity: "warning" | "error";
  reason: string;
  command?: string;
  transport?: "sse";
  httpStatus?: number;
  postStatus?: number;
  rpcFailure?: { method: "initialize" | "tools/list"; code: number };
  scriptedReply?: {
    method: "server/discover" | "initialize" | "tools/list";
    frame?: object | string;
  };
};

const scenarios: Scenario[] = [
  { name: "stdio exit", severity: "error", reason: "closed", command: process.execPath },
  { name: "missing executable", severity: "error", reason: "ENOENT", command: "/missing/mcp" },
  { name: "refused HTTP connection", severity: "warning", reason: "fetch failed" },
  { name: "refused SSE connection", severity: "warning", reason: "ECONNREFUSED", transport: "sse" },
  { name: "catalog deadline", severity: "warning", reason: "timed out after 10000ms" },
  { name: "cyclic pagination", severity: "error", reason: "repeated pagination cursor" },
  ...([503, 404] as const).map((status) => ({
    name: `SSE HTTP ${status}`,
    severity: status === 404 ? ("error" as const) : ("warning" as const),
    reason: String(status),
    transport: "sse" as const,
    httpStatus: status,
  })),
  ...([503, 400] as const).map((status) => ({
    name: `SSE message endpoint HTTP ${status}`,
    severity: status === 400 ? ("error" as const) : ("warning" as const),
    reason: `(HTTP ${status}): [redacted response body]`,
    transport: "sse" as const,
    postStatus: status,
  })),
  ...(
    [
      ["malformed JSON-RPC message", "sse", "initialize", '{"private-marker":1}'],
      ["malformed JSON-RPC message", "sse", "tools/list", "private-marker"],
      ["malformed JSON-RPC message", undefined, "tools/list", "private-marker"],
      ["malformed JSON-RPC message", undefined, "server/discover", "private-marker"],
      ["unknown request id", "sse", "initialize", { id: "private-marker", result: {} }],
      ["unknown request id", "sse", "tools/list", { id: 4242, result: { tools: [] } }],
      ["unknown request id", undefined, "tools/list", { id: 0, result: { tools: [] } }],
      ["unknown request id", undefined, "server/discover", { id: 4242, result: {} }],
      ["unusable reply", undefined, "server/discover", undefined],
      ["invalid result", undefined, "server/discover", { result: { supportedVersions: 1 } }],
    ] as const
  ).map(([fault, transport, method, frame]) => ({
    name: `${transport ?? "HTTP"} ${method} ${fault}`,
    severity: "error" as const,
    reason: `${fault} during ${method}`,
    transport,
    scriptedReply: { method, frame },
  })),
  {
    name: "silence after a valid legacy-only discovery",
    severity: "warning",
    reason: "did not complete initialize",
    scriptedReply: {
      method: "server/discover",
      frame: { result: { supportedVersions: ["2025-06-18"], capabilities: {} } },
    },
  },
  ...([-32000, -32001] as const).flatMap((code) =>
    (["initialize", "tools/list"] as const).map((method) => ({
      name: `${method} remote protocol error ${code}`,
      severity: "error" as const,
      reason: `fixture protocol failure ${code}`,
      rpcFailure: { method, code },
    })),
  ),
];

it.each(scenarios)("reports $name through the real Doctor MCP owner", async (scenario) => {
  await withOpenClawTestState({ env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } }, async (state) => {
    const { name, severity, reason, command, transport, httpStatus, postStatus } = scenario;
    const { rpcFailure, scriptedReply } = scenario;
    let stream: http.ServerResponse | undefined;
    const requests: string[] = [];
    let monotonicTime = 0;
    if (name === "catalog deadline") {
      vi.spyOn(performance, "now").mockImplementation(() => monotonicTime);
    }
    const inspect = async (
      server: NonNullable<Parameters<typeof detectMcpFindings>[2]>[string],
    ) => {
      const findings = await detectMcpFindings(state, ["alpha"], { broken: server });
      const finding = findings.find((entry) => entry.path === "mcp.servers.broken");
      expect(finding).toMatchObject({
        checkId: "core/doctor/runtime-tool-schemas",
        severity,
        requirement: expect.stringContaining(reason),
      });
      expect(finding?.errorCode).toBe(
        severity === "warning" ? "mcp-service-unavailable" : undefined,
      );
      expect(JSON.stringify(findings)).not.toContain("private-marker");
      if (severity === "warning") {
        expect(findings.filter((entry) => entry.severity === "error")).toEqual([]);
      }
    };
    const inspectRemote = (port: number) =>
      inspect({
        url: `http://127.0.0.1:${port}/mcp`,
        transport: transport ?? "streamable-http",
        ...(scriptedReply ? { connectionTimeoutMs: 500, requestTimeoutMs: 500 } : {}),
      });
    if (command) {
      await inspect({ command, args: ["-e", "process.exit(1)"] });
      return;
    }
    if (name.startsWith("refused")) {
      const claim = await acquireTestPortBlock({ offsets: [0] });
      try {
        return await inspectRemote(claim.port);
      } finally {
        await claim.release();
      }
    }
    await withMcpServer((request, response) => {
      requests.push(`${request.method} ${request.url}`);
      if (transport && httpStatus === undefined && request.method === "GET") {
        stream = response.writeHead(200, { "content-type": "text/event-stream" });
        stream.write("event: endpoint\ndata: /messages\n\n");
        return;
      }
      const status = httpStatus ?? postStatus;
      if (status !== undefined) {
        response.writeHead(status, { "content-type": "text/plain" }).end("fixture HTTP refusal");
        return;
      }
      const reply = ({ method }: RpcMessage) => {
        requests.push(method);
        if (scriptedReply?.method === method) {
          if (!scriptedReply.frame) {
            response.writeHead(200, { "content-type": "text/html" }).end("private-marker");
          }
          return scriptedReply.frame;
        }
        if (scriptedReply?.method === "server/discover") {
          return null;
        }
        if (rpcFailure?.method === method) {
          return { error: { code: rpcFailure.code, message: reason } };
        }
        if (method !== "tools/list") {
          return undefined;
        }
        monotonicTime += name === "catalog deadline" ? 10_000 : 0;
        const nextCursor = name === "cyclic pagination" ? { nextCursor: "repeat" } : {};
        return { result: { tools: [], ...nextCursor } };
      };
      answerRpc(request, response, reply, stream);
    }, inspectRemote);
    if (name === "cyclic pagination") {
      expect(requests.filter((method) => method === "tools/list")).toHaveLength(2);
    }
    if (rpcFailure || scriptedReply) {
      expect(requests).toContain((rpcFailure ?? scriptedReply)?.method);
    }
  });
});

it.each([
  ["availability", "invalid", "error", "fixture invalid tools catalog"],
  ["invalid", "availability", "error", "fixture invalid tools catalog"],
  ["availability", "availability", "warning", "(HTTP 503): [redacted response body]"],
] as const)(
  "keeps the strongest legacy MCP finding across %s then %s agent catalogs",
  async (first, second, severity, reason) => {
    await withOpenClawTestState(
      { env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
      async (state) => {
        const listed: Array<string | undefined> = [];
        const handler: http.RequestListener = (request, response) =>
          answerRpc(request, response, ({ method }) => {
            if (method !== "tools/list") {
              return method === "server/discover" ? "malformed" : undefined;
            }
            listed.push(request.url);
            if (request.url === "/availability") {
              response.writeHead(503).end("fixture temporarily unavailable");
            }
            return { error: { code: -32000, message: "fixture invalid tools catalog" } };
          });
        await withMcpServer(handler, async (port) => {
          const loadSessionMcpConfig = bundleMcpConfig.loadSessionMcpConfig;
          vi.spyOn(bundleMcpConfig, "loadSessionMcpConfig").mockImplementation((params) => {
            const route = params.workspaceDir === state.path("alpha") ? first : second;
            const url = `http://127.0.0.1:${port}/${route}`;
            const shared = { url, transport: "streamable-http", connectionTimeoutMs: 500 } as const;
            return loadSessionMcpConfig({
              ...params,
              loaded: { mcpServers: { shared }, diagnostics: [], prepareDataDirsByServer: {} },
            });
          });
          const findings = await detectMcpFindings(state, ["alpha", "beta"]);
          expect(listed).toEqual([...new Set([first, second])].map((route) => `/${route}`));
          expect(findings.filter((finding) => finding.path === "mcp.servers.shared")).toEqual([
            expect.objectContaining({ severity, requirement: expect.stringContaining(reason) }),
          ]);
        });
      },
    );
  },
);
