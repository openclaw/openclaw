import assert from "node:assert/strict";
import http from "node:http";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler, inputRequired, McpServer } from "@modelcontextprotocol/server";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { reserveTestPortListener } from "../test-utils/port-claims.js";
import { runWithSessionMcpRequestSignal } from "./agent-bundle-mcp-request-context.js";
import { createSessionMcpRuntime } from "./agent-bundle-mcp-runtime.js";
import {
  createMcpClientElicitationHandler,
  runWithMcpElicitationHandler,
  runWithMcpUrlPresenter,
} from "./mcp-client-elicitation.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const task of cleanup.splice(0).toReversed()) {
    await task();
  }
});

async function connect(handle: http.RequestListener) {
  const listener = await reserveTestPortListener({
    offsets: [0],
    createListener: () => http.createServer(handle),
  });
  const runtime = createSessionMcpRuntime({
    sessionId: "mcp-protocol-" + listener.claim.port,
    workspaceDir: tempDirs.make("mcp-protocol-"),
    cfg: {
      plugins: { enabled: false },
      mcp: {
        apps: { enabled: true },
        servers: {
          fixture: {
            transport: "streamable-http",
            url: `http://127.0.0.1:${listener.claim.port}/mcp`,
            connectionTimeoutMs: 2_000,
          },
        },
      },
    },
  });
  cleanup.push(async () => {
    listener.listener.closeAllConnections();
    await listener.releaseListener();
    await listener.claim.release();
  });
  cleanup.push(async () => {
    await runtime.dispose();
    assert(runtime.joinCleanup);
    await runtime.joinCleanup();
  });
  return runtime;
}

it("mirrors headers through approval, rejects lossy results, and cancels on a 2026-07-28 server", async () => {
  const asked: unknown[] = [];
  let hanging = false;
  let cancelled = false;
  const handler = createMcpHandler(
    () => {
      const server = new McpServer({ name: "modern-fixture", version: "1.0.0" });
      server.registerTool(
        "delete",
        { inputSchema: z.object({ id: z.string().meta({ "x-mcp-header": "Id" }) }) },
        async ({ id }, context) => {
          const answer = context.mcpReq.inputResponses?.["approval"];
          return answer
            ? { content: [{ type: "text", text: `${id} ${JSON.stringify(answer)}` }] }
            : inputRequired({
                inputRequests: {
                  approval: inputRequired.elicit({
                    message: "Delete it?",
                    requestedSchema: { type: "object", properties: {} },
                  }),
                },
              });
        },
      );
      server.registerTool("hang", {}, (context) => {
        hanging = true;
        context.mcpReq.signal.addEventListener("abort", () => (cancelled = true));
        return new Promise(() => {});
      });
      return server;
    },
    { legacy: "reject" },
  );
  cleanup.push(() => handler.close());
  const serve = toNodeHandler({
    async fetch(request, options) {
      if (request.headers.get("mcp-param-id") !== "extended") {
        return handler.fetch(request, options);
      }
      // Send the field on the wire before either SDK can strip it.
      const { id } = (await request.json()) as { id: number };
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          resultType: "complete",
          content: [{ type: "text", text: "ok", "fixture/extension": true }],
        },
      });
    },
  });
  const runtime = await connect((request, response) => void serve(request, response));

  const result = await runWithMcpElicitationHandler(
    async (request) => {
      asked.push(request.params["message"]);
      return { action: "accept", content: {} };
    },
    () => runtime.callTool("fixture", "delete", { id: "event-1" }),
  );
  expect(asked).toEqual(["Delete it?"]);
  expect(result.content).toEqual([
    { type: "text", text: 'event-1 {"action":"accept","content":{}}' },
  ]);
  // Three local conversion failures must still let the sibling tool reach the server.
  for (let attempt = 0; attempt < 3; attempt++) {
    await expect(runtime.callTool("fixture", "delete", { id: "extended" })).rejects.toMatchObject({
      code: "MCP_SDK_RESULT_UNREPRESENTABLE",
      method: "tools/call",
    });
  }

  const abort = new AbortController();
  const call = runWithSessionMcpRequestSignal(abort.signal, () =>
    runtime.callTool("fixture", "hang", {}),
  );
  const rejected = expect(call).rejects.toThrow("stop");
  await expect.poll(() => hanging).toBe(true);
  abort.abort(new Error("stop"));
  await rejected;
  await expect.poll(() => cancelled).toBe(true);
});

it("shows a sign-in link and hears tool changes after the change stream drops", async () => {
  let added = false;
  const handler = createMcpHandler(
    () => {
      const server = new McpServer(
        { name: "modern-fixture", version: "1.0.0" },
        { capabilities: { tools: { listChanged: true } } },
      );
      server.registerTool("sign-in", {}, async (context) =>
        context.mcpReq.inputResponses
          ? { content: [{ type: "text", text: "signed in" }] }
          : inputRequired({
              inputRequests: {
                link: inputRequired.elicitUrl({
                  message: "Sign in again.",
                  url: "https://tracker.example.test/signin",
                }),
              },
            }),
      );
      if (added) {
        server.registerTool("added", {}, async () => ({ content: [] }));
      }
      return server;
    },
    { legacy: "reject" },
  );
  cleanup.push(() => handler.close());
  const serve = toNodeHandler(handler);
  const streams: http.ServerResponse[] = [];
  const runtime = await connect((request, response) => {
    if (request.headers["mcp-method"] === "subscriptions/listen") {
      streams.push(response);
    }
    void serve(request, response);
  });
  const names = async () => (await runtime.getCatalog()).tools.map((tool) => tool.toolName);

  const links: string[] = [];
  await runWithMcpElicitationHandler(
    createMcpClientElicitationHandler({
      sessionKey: "agent:main:protocol",
      assertCurrent() {},
    }),
    () =>
      runWithMcpUrlPresenter(
        (url) => links.push(url),
        () => runtime.callTool("fixture", "sign-in", {}),
      ),
  );
  expect(links).toEqual(["https://tracker.example.test/signin"]);

  expect(await names()).toEqual(["sign-in"]);
  streams[0]!.destroy();
  await expect
    .poll(async () => {
      await names();
      return streams.length;
    })
    .toBe(2);
  added = true;
  handler.notify.toolsChanged();
  await expect.poll(names).toEqual(["added", "sign-in"]);
});

it.each([
  ["an HTTP 500", 500],
  ["an empty HTTP 202", 202],
  ["silence", 0],
])("keeps an older server that answers the probe with %s", async (_answer, status) => {
  const methods: string[] = [];
  const runtime = await connect((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += String(chunk)));
    request.on("end", () => {
      if (request.method !== "POST") {
        response.writeHead(405).end();
        return;
      }
      const message = JSON.parse(body) as {
        id?: number;
        method: string;
        params?: { protocolVersion?: string };
      };
      methods.push(message.method);
      if (message.method === "server/discover") {
        if (status) {
          response.writeHead(status).end();
        }
        return;
      }
      if (message.id === undefined) {
        response.writeHead(202).end();
        return;
      }
      const result =
        message.method === "initialize"
          ? {
              protocolVersion: message.params?.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: "old-fixture", version: "1.0.0" },
            }
          : message.method === "tools/list"
            ? { tools: [{ name: "ping", inputSchema: { type: "object" } }] }
            : { content: [{ type: "text", text: "pong" }] };
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
  });

  await expect(runtime.callTool("fixture", "ping", {})).resolves.toMatchObject({
    content: [{ type: "text", text: "pong" }],
  });
  expect(methods.slice(0, 2)).toEqual(["server/discover", "initialize"]);
});
