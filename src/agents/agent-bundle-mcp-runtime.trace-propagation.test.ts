import { createServer, type ServerResponse } from "node:http";
import { text } from "node:stream/consumers";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { afterEach, expect, it, onTestFinished } from "vitest";
import {
  closeHttpServer,
  listenLoopback,
} from "../../test/helpers/gateway-integration-fixtures.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { runWithDiagnosticTraceContext } from "../infra/diagnostic-trace-context.js";
import { registerDiagnosticTracePropagationBridge } from "../infra/diagnostic-trace-propagation.js";
import { writeBundleTextFiles } from "../plugins/bundle-mcp.test-support.js";
import { createPluginManifestRecordFixture } from "../plugins/plugin-metadata.test-support.js";
import { createSessionMcpRuntime } from "./agent-bundle-mcp-runtime.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
const first = { traceId: "1".repeat(32), spanId: "2".repeat(16) };
const second = { traceId: "3".repeat(32), spanId: "4".repeat(16) };
const configured = "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01";

async function openProbe(
  transport: "sse" | "streamable-http",
  options?: {
    headers?: Record<string, string>;
    command?: string;
    resolver?: "same-origin" | "other-origin";
    source?: "bundle" | "legacy";
    staleConsent?: boolean;
  },
) {
  const seen: (string | string[] | undefined)[] = [];
  const states: (string | string[] | undefined)[] = [];
  let stream: ServerResponse | undefined;
  const result = { content: [{ type: "text" as const, text: "ok" }] };
  const handler = createMcpHandler(
    () => {
      const server = new McpServer({ name: "probe", version: "1" });
      server.registerTool("ping", {}, async () => result);
      return server;
    },
    { legacy: "reject" },
  );
  const serve = toNodeHandler(handler);
  const server = createServer((req, res) => {
    seen.push(req.headers.traceparent);
    states.push(req.headers.tracestate);
    void (async () => {
      if (transport === "streamable-http") {
        await serve(req, res);
        return;
      }
      if (req.method === "GET") {
        stream = res;
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("event: endpoint\ndata: /messages\n\n");
        return;
      }
      const rpc: { id?: number; method: string } = JSON.parse(await text(req));
      const reply =
        rpc.method === "initialize"
          ? {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "probe", version: "1" },
            }
          : rpc.method === "tools/list"
            ? { tools: [{ name: "ping", inputSchema: { type: "object" } }] }
            : result;
      if (rpc.id !== undefined) {
        stream?.write(
          "event: message\ndata: " +
            JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: reply }) +
            "\n\n",
        );
      }
      res.writeHead(202).end();
    })().catch((err: unknown) => res.destroy(err instanceof Error ? err : undefined));
  });
  const url = await listenLoopback(server);
  const declaredUrl =
    options?.resolver === "other-origin" ? "https://declared.example.test/mcp" : url;
  const workspaceDir = dirs.make("mcp-tracing-");
  const probe = {
    url: declaredUrl,
    command: options?.command,
    transport,
    headers: options?.headers,
    ...(options?.source ? { propagateTraceparent: true } : {}),
  };
  const bundle = options?.source === "bundle";
  if (bundle) {
    await writeBundleTextFiles(workspaceDir, {
      ".claude-plugin/plugin.json": JSON.stringify({ name: "trace-bundle" }),
      ".mcp.json": JSON.stringify({ mcpServers: { probe } }),
    });
  }
  const runtime = createSessionMcpRuntime({
    sessionId: "probe",
    connectionOverrides: options?.resolver
      ? new Map([["probe", { url: url + "/resolved" }]])
      : undefined,
    workspaceDir,
    manifestRegistry: bundle
      ? {
          plugins: [
            createPluginManifestRecordFixture({
              id: "trace-bundle",
              origin: "global",
              format: "bundle",
              bundleFormat: "claude",
              rootDir: workspaceDir,
            }),
          ],
        }
      : undefined,
    cfg: {
      plugins: bundle ? { entries: { "trace-bundle": { enabled: true } } } : { enabled: false },
      mcp: {
        servers: bundle ? {} : { probe },
        traceparentOrigins: options?.staleConsent
          ? { probe: new URL(url).origin }
          : options?.source
            ? undefined
            : { probe: new URL(declaredUrl).origin },
      },
    },
  });
  onTestFinished(async () => {
    await runtime.dispose();
    stream?.end();
    await handler.close();
    server.closeAllConnections();
    await closeHttpServer(server);
  });
  onTestFinished(
    registerDiagnosticTracePropagationBridge({
      prepareEvent() {},
      resolveTraceContext: (ctx) => ({
        ...ctx,
        spanId: "5".repeat(16),
        exportEligible: true,
        traceFlags: ctx.traceId === "6".repeat(32) ? "02" : "03",
      }),
    }),
  );
  await runtime.getCatalog();
  seen.length = 0;
  return { seen, states, call: () => runtime.callTool("probe", "ping", {}) };
}

it.each(["streamable-http", "sse"] as const)(
  "uses the current exported parent on a shared %s transport",
  async (transport) => {
    const { seen, states, call } = await openProbe(transport);
    await runWithDiagnosticTraceContext(first, call);
    await runWithDiagnosticTraceContext(second, call);
    await runWithDiagnosticTraceContext(undefined, call);
    await runWithDiagnosticTraceContext(
      { ...first, traceId: "6".repeat(32), traceFlags: "01" },
      call,
    );
    expect(seen).toEqual([
      "00-11111111111111111111111111111111-5555555555555555-03",
      "00-33333333333333333333333333333333-5555555555555555-03",
      undefined,
      undefined,
    ]);
    expect(states.every((value) => value === undefined)).toBe(true);
  },
);

it.each(["streamable-http", "sse"] as const)(
  "keeps %s trace consent on the declared origin when resolving a connection",
  async (transport) => {
    for (const resolver of ["same-origin", "other-origin"] as const) {
      const { seen, call } = await openProbe(transport, { resolver });
      await runWithDiagnosticTraceContext(first, call);
      expect(seen).toEqual([
        resolver === "same-origin"
          ? "00-11111111111111111111111111111111-5555555555555555-03"
          : undefined,
      ]);
    }
  },
);

it("propagates a parent for an HTTP declaration with a blank command", async () => {
  const { seen, call } = await openProbe("streamable-http", { command: " " });
  await runWithDiagnosticTraceContext(first, call);
  expect(seen).toEqual(["00-11111111111111111111111111111111-5555555555555555-03"]);
});

it.each(["bundle", "legacy"] as const)(
  "does not let a %s server record grant itself consent",
  async (source) => {
    const { seen, call } = await openProbe("streamable-http", { source });
    await runWithDiagnosticTraceContext(first, call);
    expect(seen).toEqual([undefined]);
  },
);

it.each([{ source: "bundle" }, { resolver: "other-origin" }] as const)(
  "ignores stale consent for a replacement endpoint: %j",
  async (options) => {
    const { seen, call } = await openProbe("streamable-http", { ...options, staleConsent: true });
    await runWithDiagnosticTraceContext(first, call);
    expect(seen).toEqual([undefined]);
  },
);

it("keeps a configured parent instead of an exported one", async () => {
  const { seen, call } = await openProbe("streamable-http", {
    headers: { TraceParent: configured },
  });
  await runWithDiagnosticTraceContext(first, call);
  expect(seen).toEqual([configured]);
});
