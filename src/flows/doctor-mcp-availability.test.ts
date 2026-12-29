import http from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import { materializeBundleMcpToolsForRun } from "../agents/agent-bundle-mcp-materialize.js";
import * as bundleMcpConfig from "../agents/agent-bundle-mcp-runtime-config.js";
import { isMcpServerUnavailableDiagnostic } from "../agents/agent-bundle-mcp-runtime-shared.js";
import { createSessionMcpRuntime } from "../agents/agent-bundle-mcp-runtime.js";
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

type State = Parameters<Parameters<typeof withOpenClawTestState>[1]>[0];
type McpServers = NonNullable<NonNullable<OpenClawConfig["mcp"]>["servers"]>;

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

async function detectMcpFindings(state: State, agents: string[], servers?: McpServers) {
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

type Answer =
  | "silent"
  | "drop"
  | number
  | [first: number, second: number]
  | { challenge: number }
  | { stalled: number }
  | { redirect: number; to: number | "drop" | "silent"; host?: string }
  | { result: object }
  | { error: { code: number; message: string } }
  | { body: string; type: string };

const refusal: Answer = { error: { code: -32601, message: "Method not found" } };
const garbled: Answer = { body: "data: not json\n\n", type: "text/event-stream" };
const connected: Answer = {
  result: {
    protocolVersion: "2025-06-18",
    capabilities: { tools: {} },
    serverInfo: { name: "fixture", version: "1.0.0" },
  },
};
const handshake = ["server/discover", "initialize"];
const retried = [...handshake, "initialize"];
const cleaned = [...handshake, "DELETE"];

function answerWith(response: http.ServerResponse, answer: Answer, id?: number | string) {
  if (answer === "silent" || Array.isArray(answer)) {
    return;
  }
  if (answer === "drop") {
    response.destroy();
  } else if (typeof answer === "object" && "redirect" in answer) {
    const { host = response.req.headers.host, redirect, to } = answer;
    response.writeHead(redirect, { location: `http://${host}/?to=${to}` }).end();
  } else if (typeof answer === "object" && "stalled" in answer) {
    const headers = { "mcp-session-id": "fixture", "content-length": "100" };
    response.writeHead(answer.stalled, headers).write("partial");
  } else if (typeof answer === "object" && "challenge" in answer) {
    const challenge = 'Bearer error="insufficient_scope", scope="tools"';
    response.writeHead(answer.challenge, { "www-authenticate": challenge }).end();
  } else if (typeof answer === "number") {
    response.writeHead(answer, answer === 429 ? { "retry-after": "60" } : {}).end();
  } else if ("body" in answer) {
    response.writeHead(200, { "content-type": answer.type }).end(answer.body);
  } else {
    response
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ jsonrpc: "2.0", id, ...answer }));
  }
}

type HttpCase = [
  discover: Answer,
  initialize: Answer,
  reason: string,
  requests?: string[],
  cleanup?: Answer,
];
const unanswered: Record<string, HttpCase> = {
  "discover 401": [401, connected, "(401)", ["server/discover"]],
  "discover 403": [403, connected, "HTTP 403", ["server/discover"]],
  "discover 401 challenge": [{ challenge: 401 }, connected, "(401)", ["server/discover"]],
  "discover 403 challenge": [{ challenge: 403 }, connected, "", ["server/discover"]],
  "discover dropped": ["drop", connected, "fetch failed", ["server/discover"]],
  "discover 503, initialize 503": [503, 503, "Error POSTing", handshake],
  "discover 503, initialize silent": [503, "silent", "did not complete initialize"],
  "discover 503, initialize 401": [503, 401, "(401)"],
  "discover 503, initialize dropped": [503, "drop", "fetch failed"],
  "discover silent, initialize silent": ["silent", "silent", "did not complete initialize"],
  "discover silent, initialize 503": ["silent", 503, "Error POSTing"],
  "discover silent, initialize 401": ["silent", 401, "(401)"],
  "discover silent, initialize dropped": ["silent", "drop", "fetch failed"],
  "discover 503, initialize 503 stalled, cleanup 200": [
    503,
    { stalled: 503 },
    "did not complete initialize",
    cleaned,
    200,
  ],
  "discover 503 stalled, cleanup 200, initialize silent": [
    { stalled: 503 },
    "silent",
    "did not complete initialize",
    ["server/discover", "DELETE", "initialize"],
    200,
  ],
};
const answered: Record<string, HttpCase> = {
  "discover 429, initialize 405": [429, 405, "Error POSTing"],
  "discover 429, initialize silent": [429, "silent", "did not complete initialize"],
  "discover 429, initialize 503": [429, 503, "Error POSTing"],
  "discover 404, initialize silent": [404, "silent", "did not complete initialize"],
  "discover 404, initialize 503": [404, 503, "Error POSTing"],
  "discover 404, initialize dropped": [404, "drop", "fetch failed"],
  "discover refused, initialize silent": [refusal, "silent", "did not complete initialize"],
  "discover refused, initialize 503": [refusal, 503, "Error POSTing"],
  "discover invalid, initialize silent": [{ result: {} }, "silent", "did not complete initialize"],
  "discover garbled, initialize silent": [garbled, "silent", "did not complete initialize"],
  "discover garbled, initialize 503": [garbled, 503, "Error POSTing"],
  "discover page, initialize silent": [
    { body: "<p>Hi</p>", type: "text/html" },
    "silent",
    "did not complete initialize",
  ],
  "discover silent, initialize 429": ["silent", 429, "HTTP 429"],
  "discover silent, initialize 404": ["silent", 404, "Error POSTing"],
  "discover silent, initialize refused": ["silent", refusal, "Method not found"],
  "discover 503, initialize 429": [503, 429, "HTTP 429"],
  "discover 503, initialize 404": [503, 404, "Error POSTing"],
  "discover 503, initialize garbled": [503, garbled, "did not complete initialize"],
  "discover 503, initialize 429 then 503": [503, [429, 503], "Error POSTing", retried],
  "discover 503, initialize 404 stalled, cleanup 503": [
    503,
    { stalled: 404 },
    "did not complete initialize",
    [...cleaned, "DELETE"],
    503,
  ],
  "discover 503, initialize 404 stalled, cleanup dropped": [
    503,
    { stalled: 404 },
    "did not complete initialize",
    [...cleaned, "DELETE"],
    "drop",
  ],
  "discover 404 stalled, cleanup 503, initialize 503": [
    { stalled: 404 },
    503,
    "Error POSTing",
    ["server/discover", "DELETE", "DELETE", "initialize"],
    503,
  ],
  ...Object.fromEntries(
    [301, 302, 303, 307, 308].map((redirect): [string, HttpCase] => [
      `discover and initialize ${redirect} to 503`,
      [{ redirect, to: 503 }, { redirect, to: 503 }, "Error POSTing"],
    ]),
  ),
  "discover 307 to 503, initialize 503": [{ redirect: 307, to: 503 }, 503, "Error POSTing"],
  "discover 503, initialize 307 to 503": [503, { redirect: 307, to: 503 }, "Error POSTing"],
  "discover silent, initialize 307 to 503": ["silent", { redirect: 307, to: 503 }, "Error POSTing"],
  "discover 307 to 401": [{ redirect: 307, to: 401 }, connected, "(401)", ["server/discover"]],
  "discover 307 dropped": [
    { redirect: 307, to: "drop" },
    connected,
    "fetch failed",
    ["server/discover"],
  ],
  "discover 307 silent, initialize silent": [
    { redirect: 307, to: "silent" },
    "silent",
    "did not complete initialize",
  ],
  "discover 307 to another origin": [
    { redirect: 307, to: 503, host: "localhost" },
    503,
    "",
    ["server/discover"],
  ],
};
const listings: Record<string, [answer: Answer, reason: string, discover?: Answer]> = {
  "tools/list silent": ["silent", "timed out"],
  "tools/list 429": [429, "HTTP 429"],
  "tools/list 503": [503, "HTTP 503"],
  "discover 503, initialize works, tools/list 503": [503, "HTTP 503", 503],
  "discover silent, initialize works, tools/list 503": [503, "HTTP 503", "silent"],
};
const streams: Record<string, [stream: Answer | "open", post: Answer, severity: string]> = {
  "stream silent": ["silent", 202, "warning"],
  "stream dropped": ["drop", 202, "warning"],
  "stream 503": [503, 202, "warning"],
  "stream 401": [401, 202, "warning"],
  "stream 404": [404, 202, "error"],
  "stream 429": [429, 202, "error"],
  "stream 307 to 503": [{ redirect: 307, to: 503 }, 202, "error"],
  "stream 307 dropped": [{ redirect: 307, to: "drop" }, 202, "error"],
  "stream open, initialize silent": ["open", "silent", "error"],
  "stream open, initialize accepted": ["open", 202, "error"],
  "stream open, initialize 503": ["open", 503, "error"],
  "stream open, initialize 429": ["open", 429, "error"],
};

it("warns only about remote MCP servers that gave no answer or only 401, 403 or 5xx", async () => {
  const requests: Record<string, string[]> = {};
  const handler: http.RequestListener = (request, response) => {
    const url = new URL(request.url!, "http://fixture");
    const name = decodeURIComponent(url.pathname.slice(1));
    const destination = url.searchParams.get("to");
    const stream = streams[name];
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      body += chunk;
    });
    request.on("end", () => {
      if (destination) {
        const to = destination === "drop" || destination === "silent" ? destination : null;
        return answerWith(response, to ?? Number(destination));
      }
      if (stream && request.method === "GET") {
        if (stream[0] !== "open") {
          return answerWith(response, stream[0]);
        }
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(`event: endpoint\ndata: ${request.url}\n\n`);
        return;
      }
      if (request.method === "DELETE") {
        (requests[name] ??= []).push("DELETE");
        return answerWith(response, (unanswered[name] ?? answered[name])?.[4] ?? 405);
      }
      if (request.method !== "POST") {
        return answerWith(response, 405);
      }
      const { id, method } = JSON.parse(body) as { id?: number | string; method: string };
      const sent = (requests[name] ??= []);
      sent.push(method);
      const listing = listings[name];
      const [discover, initialize] = unanswered[name] ??
        answered[name] ?? [listing?.[2] ?? refusal, connected];
      const answers: Record<string, Answer | undefined> = {
        "server/discover": discover,
        initialize: stream?.[1] ?? initialize,
        "tools/list": listing?.[0],
      };
      const answer = answers[method] ?? 202;
      if (Array.isArray(answer)) {
        const [first, second] = answer;
        if (sent.indexOf(method) !== sent.length - 1) {
          return answerWith(response, second);
        }
        response.writeHead(first, { "retry-after": "0" }).end();
        return;
      }
      answerWith(response, answer, id);
    });
  };
  await withOpenClawTestState({ env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } }, async (state) => {
    const closed = await acquireTestPortBlock({ offsets: [0] });
    try {
      await withMcpServer(handler, async (port) => {
        const names = [unanswered, answered, listings, streams].flatMap(Object.keys);
        const limits = { connectionTimeoutMs: 1_000, requestTimeoutMs: 1_000 };
        const refused = { url: `http://127.0.0.1:${closed.port}/mcp`, ...limits };
        const servers: McpServers = {
          "refused HTTP": { ...refused, transport: "streamable-http" },
          "refused SSE": { ...refused, transport: "sse" },
          "stdio exit": { command: process.execPath, args: ["-e", "process.exit(1)"] },
          "missing executable": { command: "/missing/mcp" },
          "OAuth sign-in": { url: `http://127.0.0.1:${port}/oauth`, auth: "oauth", ...limits },
        };
        for (const name of names) {
          const url = `http://127.0.0.1:${port}/${encodeURIComponent(name)}`;
          servers[name] = { url, transport: streams[name] ? "sse" : "streamable-http", ...limits };
        }
        const findings = await detectMcpFindings(state, ["alpha"], servers);
        const found = Object.fromEntries(
          Object.keys(servers).map((name) => {
            const finding = findings.find((entry) => entry.path === `mcp.servers.${name}`);
            return [name, [finding?.severity, finding?.errorCode]];
          }),
        );
        const warning = ["warning", "mcp-service-unavailable"];
        const error = ["error", undefined];
        const every = (cases: object, outcome: unknown[]) =>
          Object.fromEntries(Object.keys(cases).map((name) => [name, outcome]));
        expect(found).toEqual({
          "refused HTTP": warning,
          "refused SSE": warning,
          "stdio exit": error,
          "missing executable": error,
          "OAuth sign-in": ["info", undefined],
          ...every(unanswered, warning),
          ...every(answered, error),
          ...every(listings, error),
          ...Object.fromEntries(
            Object.entries(streams).map(([name, stream]) => [
              name,
              stream[2] === "warning" ? warning : error,
            ]),
          ),
        });
        expect(requests.oauth).toBeUndefined();
        for (const [name, httpCase] of Object.entries({ ...unanswered, ...answered })) {
          const finding = findings.find((entry) => entry.path === `mcp.servers.${name}`);
          expect.soft(finding?.requirement, name).toContain(httpCase[2]);
          expect.soft(requests[name], name).toEqual(httpCase[3] ?? handshake);
        }
        for (const [name, [, reason]] of Object.entries(listings)) {
          const finding = findings.find((entry) => entry.path === `mcp.servers.${name}`);
          expect.soft(finding?.requirement, name).toContain(reason);
        }
      });
    } finally {
      await closed.release();
    }
  });
});

it.each([
  ["the first session", "drop", ["down"]],
  ["the first session", "drop", ["down", "broken"]],
  ["the replacement session", 503, ["down"]],
  ["the replacement session", 503, ["down", "broken"]],
] as const)(
  "keeps the outage mark of %s (probe %s) in every catalog of %j",
  async (_session, probe, names) => {
    const methods: string[] = [];
    const handler: http.RequestListener = (request, response) => {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => {
        body += chunk;
      });
      request.on("end", () => {
        if (request.url === "/down") {
          methods.push((JSON.parse(body) as { method: string }).method);
        }
        answerWith(response, request.url === "/down" ? probe : 404);
      });
    };
    await withOpenClawTestState(
      { env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
      async (state) => {
        await withMcpServer(handler, async (port) => {
          const servers: McpServers = {};
          for (const name of names) {
            servers[name] = {
              url: `http://127.0.0.1:${port}/${name}`,
              transport: "streamable-http",
            };
          }
          const runtime = createSessionMcpRuntime({
            sessionId: "outage-mark",
            workspaceDir: state.path("alpha"),
            cfg: { mcp: { servers } },
          });
          try {
            const [first, joined] = await Promise.all([runtime.getCatalog(), runtime.getCatalog()]);
            const cached = await runtime.getCatalog();
            const prepared = await materializeBundleMcpToolsForRun({ runtime });
            const expected = Object.fromEntries(names.map((name) => [name, name === "down"]));
            for (const source of [first, joined, cached, runtime.peekCatalog(), prepared]) {
              const marks = (source?.diagnostics ?? []).map((diagnostic) => [
                diagnostic.serverName,
                isMcpServerUnavailableDiagnostic(diagnostic),
              ]);
              expect(Object.fromEntries(marks)).toEqual(expected);
            }
            expect(methods).toEqual(probe === 503 ? handshake : ["server/discover"]);
          } finally {
            await runtime.dispose();
          }
        });
      },
    );
  },
);

it.each([
  ["down", "broken"],
  ["broken", "down"],
])("keeps the error when agents find the same MCP server %s and then %s", async (first, second) => {
  const handler: http.RequestListener = (request, response) =>
    answerWith(response, request.url === "/down" ? 503 : 404);
  await withOpenClawTestState({ env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } }, async (state) => {
    await withMcpServer(handler, async (port) => {
      const loadSessionMcpConfig = bundleMcpConfig.loadSessionMcpConfig;
      vi.spyOn(bundleMcpConfig, "loadSessionMcpConfig").mockImplementation((params) => {
        const route = params.workspaceDir === state.path("alpha") ? first : second;
        const shared = {
          url: `http://127.0.0.1:${port}/${route}`,
          transport: "streamable-http",
        } as const;
        return loadSessionMcpConfig({
          ...params,
          loaded: { mcpServers: { shared }, diagnostics: [], prepareDataDirsByServer: {} },
        });
      });
      const findings = await detectMcpFindings(state, ["alpha", "beta"]);
      expect(findings.filter((finding) => finding.path === "mcp.servers.shared")).toEqual([
        expect.objectContaining({ severity: "error" }),
      ]);
    });
  });
});
