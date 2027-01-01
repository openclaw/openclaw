import { writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import path from "node:path";
import { text } from "node:stream/consumers";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { afterEach, onTestFinished } from "vitest";
import { createSessionMcpRuntime } from "../../../../src/agents/agent-bundle-mcp-runtime.js";
import { mcpStdioTraceTarget } from "../../../../src/agents/mcp-trace-target.test-support.js";
import { acquireNativeMcpServer } from "../../../../src/agents/native-mcp-runtime.js";
import {
  context,
  options as requestOptions,
  payload,
} from "../../../../src/agents/native-mcp-runtime.test-support.js";
import { runWithDiagnosticTraceContext } from "../../../../src/infra/diagnostic-trace-context.js";
import { writeBundleTextFiles } from "../../../../src/plugins/bundle-mcp.test-support.js";
import { createPluginManifestRecordFixture } from "../../../../src/plugins/plugin-metadata.test-support.js";
import { closeHttpServer, listenLoopback } from "../../../helpers/gateway-integration-fixtures.js";
import { useAutoCleanupTempDirTracker } from "../../../helpers/temp-dir.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);

export async function callStdioTraceProbe(signal: AbortSignal) {
  const workspaceDir = dirs.make("mcp-stdio-tracing-");
  const file = path.join(workspaceDir, "server.mjs");
  await writeFile(
    file,
    `
    import readline from "node:readline";
    import { Server } from ${JSON.stringify(import.meta.resolve("@modelcontextprotocol/server"))};
    import { serveStdio } from ${JSON.stringify(import.meta.resolve("@modelcontextprotocol/server/stdio"))};
    const received = {};
    readline.createInterface({ input: process.stdin }).on("line", line => {
      const { method, params } = JSON.parse(line);
      if (method === "subscriptions/listen") received.subscription = params._meta;
      if (method === "tools/call") received.call = params._meta;
    });
    serveStdio(() => {
      const server = new Server({ name: "probe", version: "1" }, { capabilities: { tools: { listChanged: true } } });
      server.setRequestHandler("tools/list", () => ({ tools: [{ name: "ping", inputSchema: { type: "object" } }] }));
      server.setRequestHandler("tools/call", () => ({ content: [{ type: "text", text: JSON.stringify(received) }] }));
      return server;
    }, { legacy: "reject" });
  `,
  );
  const probe = { command: process.execPath, args: [file] };
  const runtime = createSessionMcpRuntime({
    sessionId: "probe",
    workspaceDir,
    cfg: {
      plugins: { enabled: false },
      mcp: {
        servers: { probe },
        traceContextTargets: { probe: mcpStdioTraceTarget("probe", probe)! },
      },
    },
  });
  onTestFinished(() => runtime.dispose());
  const view = await acquireNativeMcpServer(runtime, "probe", context());
  try {
    const call = async () =>
      payload(await view.callTool({ name: "ping", arguments: {} }, requestOptions(signal)));
    const traced = await call();
    const untraced = await runWithDiagnosticTraceContext(undefined, call);
    return { traced, untraced };
  } finally {
    await view.release();
  }
}

export async function openMcpTraceProbe(
  transport: "sse" | "streamable-http",
  options?: {
    serverName?: string;
    siblingName?: string;
    headers?: Record<string, string>;
    command?: string;
    resolver?: "same-origin" | "other-origin";
    source?: "bundle" | "legacy";
    staleConsent?: boolean;
    fullContext?: boolean;
    cold?: boolean;
    onPost?: () => void;
  },
) {
  const name = options?.serverName ?? "probe";
  const seen: (string | string[] | undefined)[] = [];
  const states: (string | string[] | undefined)[] = [];
  const methods: (string | string[] | undefined)[] = [];
  let stream: ServerResponse | undefined;
  const result = { content: [{ type: "text" as const, text: "private response" }] };
  const failed = { ...result, isError: true };
  const handler = createMcpHandler(
    () => {
      const server = new McpServer({ name: "probe", version: "1" });
      server.registerTool("ping", {}, async () => result);
      server.registerTool("fail", {}, async () => failed);
      return server;
    },
    { legacy: "reject" },
  );
  const serve = toNodeHandler(handler);
  const server = createServer((req, res) => {
    methods.push(req.headers["mcp-method"]);
    seen.push(req.headers.traceparent);
    states.push(req.headers.tracestate);
    if (req.method === "POST") {
      options?.onPost?.();
    }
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
      const rpc: { id?: number; method: string; params?: { name?: string } } = JSON.parse(
        await text(req),
      );
      const reply =
        rpc.method === "initialize"
          ? {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "probe", version: "1" },
            }
          : rpc.method === "tools/list"
            ? {
                tools: ["ping", "fail"].map((toolName) => ({
                  name: toolName,
                  inputSchema: { type: "object" },
                })),
              }
            : rpc.params?.name === "fail"
              ? failed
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
        servers: bundle
          ? {}
          : { [name]: probe, ...(options?.siblingName ? { [options.siblingName]: probe } : {}) },
        traceContextTargets: options?.fullContext
          ? { [name]: new URL(declaredUrl).origin }
          : undefined,
        traceparentOrigins: options?.fullContext
          ? undefined
          : options?.staleConsent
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
  if (!options?.cold) {
    await runtime.getCatalog();
    seen.length = 0;
    states.length = 0;
    methods.length = 0;
  }
  return {
    seen,
    states,
    methods,
    list: () => runtime.listTools!(name),
    call: (serverName = name) => runtime.callTool(serverName, "ping", {}),
    fail: () => runtime.callTool(name, "fail", {}),
  };
}
