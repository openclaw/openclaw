import http from "node:http";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import {
  closeHttpServer,
  listenLoopback,
} from "../../test/helpers/gateway-integration-fixtures.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { runWithDiagnosticTraceContext } from "../infra/diagnostic-trace-context.js";
import { materializeBundleMcpToolsForRun } from "./agent-bundle-mcp-materialize.js";
import { createSessionMcpRuntime } from "./agent-bundle-mcp-runtime.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const handler = createMcpHandler(
  ({ requestInfo }) => {
    const traceparent = requestInfo?.headers.get("traceparent") ?? "none";
    const server = new McpServer({ name: "trace-probe", version: "1.0.0" });
    server.registerTool("trace_probe", {}, async () => ({
      content: [{ type: "text" as const, text: traceparent }],
    }));
    return server;
  },
  { legacy: "reject" },
);
const httpServer = http.createServer((request, response) => {
  void toNodeHandler(handler)(request, response).catch((error: unknown) => {
    response.destroy(error instanceof Error ? error : new Error(String(error)));
  });
});
let url: string;

beforeAll(async () => {
  url = `${await listenLoopback(httpServer)}/mcp`;
});
afterAll(async () => {
  await handler.close();
  httpServer.closeAllConnections();
  await closeHttpServer(httpServer);
});

it("sends the run's traceparent on MCP tool calls over HTTP", async () => {
  const runtime = createSessionMcpRuntime({
    sessionId: "trace-propagation",
    workspaceDir: tempDirs.make("mcp-trace-"),
    cfg: {
      plugins: { enabled: false },
      mcp: { servers: { probe: { transport: "streamable-http", url } } },
    },
  });
  const materialized = await materializeBundleMcpToolsForRun({ runtime });
  try {
    const tool = materialized.tools.find((entry) => entry.name.endsWith("trace_probe"));
    const call = async (id: string) =>
      (await tool!.execute(id, {}, undefined, undefined)).content[0];
    const trace = {
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      spanId: "00f067aa0ba902b7",
      traceFlags: "01",
    };

    expect(await call("untraced")).toMatchObject({ text: "none" });
    expect(await runWithDiagnosticTraceContext(trace, () => call("traced"))).toMatchObject({
      text: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    });
  } finally {
    await materialized.dispose();
  }
});
