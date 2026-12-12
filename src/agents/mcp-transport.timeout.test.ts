import { AsyncLocalStorage } from "node:async_hooks";
import { channel } from "node:diagnostics_channel";
import { createServer, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { text } from "node:stream/consumers";
import { Client } from "@modelcontextprotocol/client";
import type { DiagnosticsChannel } from "undici";
import { beforeEach, expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import {
  withGuardedFetchBeforeRequest,
  withGuardedFetchRequestAuthority,
} from "../infra/net/fetch-request-authority.js";
import {
  globalUndiciStreamTimeoutMs,
  setGlobalUndiciStreamTimeoutMs,
} from "../infra/net/undici-dispatcher-options.js";
import { reserveTestPortListener } from "../test-utils/port-claims.js";
import { resolveMcpTransport } from "./mcp-transport.js";

// Advance Undici's own clock while keeping the HTTP and MCP clients real.
const undiciTimers: { tick: (delay: number) => void } = createRequire(import.meta.url)(
  "undici/lib/util/timers.js",
);

beforeEach(() => {
  const previousStreamTimeoutMs = globalUndiciStreamTimeoutMs;
  setGlobalUndiciStreamTimeoutMs(1_000);
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]) {
    vi.stubEnv(name, "");
    vi.stubEnv(name.toLowerCase(), "");
  }
  return () => {
    setGlobalUndiciStreamTimeoutMs(previousStreamTimeoutMs);
    vi.unstubAllEnvs();
  };
});

it.for(["headers", "body"] as const)("survives silent %s", async (stage, { signal }) => {
  const completion = { content: [{ type: "text", text: "completed" }] };
  const toolReceived = createDeferred();
  const bodyReceived = createDeferred();
  const finishTool = createDeferred();
  const fixture = await reserveTestPortListener({
    offsets: [0],
    createListener: () =>
      createServer((request, response) => {
        if (request.method !== "POST") {
          response.writeHead(405).end();
          return;
        }
        response.setHeader("content-type", "application/json");
        void (async () => {
          const message = JSON.parse(await text(request)) as { id?: number; method: string };
          const reply = (result: unknown, event = false) => {
            const json = JSON.stringify({ jsonrpc: "2.0", id: message.id, result });
            response.end(event ? `data: ${json}\n\n` : json);
          };
          if (message.method === "initialize") {
            return reply({
              protocolVersion: "2025-03-26",
              capabilities: { tools: {}, logging: {} },
              serverInfo: { name: "timeout-fixture", version: "1" },
            });
          }
          if (message.method !== "tools/call") {
            response.writeHead(202).end();
            return;
          }
          if (stage === "body") {
            response.writeHead(200, { "content-type": "text/event-stream" });
            response.write(
              'data: {"jsonrpc":"2.0","method":"notifications/message","params":{"level":"info","data":"ready"}}\n\n',
            );
          }
          toolReceived.resolve();
          await finishTool.promise;
          reply(completion, stage === "body");
        })().catch((error: unknown) =>
          response.destroy(error instanceof Error ? error : undefined),
        );
      }),
  });
  const client = new Client({ name: "timeout-test", version: "1" });
  client.setNotificationHandler("notifications/message", () => bodyReceived.resolve());
  const resolved = resolveMcpTransport("slow", {
    url: `http://127.0.0.1:${fixture.claim.port}/mcp`,
    transport: "streamable-http",
    requestTimeoutMs: 10_000,
  });

  try {
    if (!resolved) {
      throw new Error("Expected HTTP MCP transport");
    }
    await withinTest(client.connect(resolved.transport), signal);
    const pending = client.callTool({ name: "slow" }, { timeout: resolved.requestTimeoutMs });
    const result = expect(pending).resolves.toMatchObject(completion);
    await withinTest(toolReceived.promise, signal);
    if (stage === "body") {
      await withinTest(bodyReceived.promise, signal);
    }
    undiciTimers.tick(0);
    undiciTimers.tick(2_000);
    finishTool.resolve();
    await withinTest(result, signal);
  } finally {
    finishTool.resolve();
    await client.close();
    fixture.listener.closeAllConnections();
    await fixture.releaseListener();
    await fixture.claim.release();
  }
});

it("checks current request authority before opening or writing to a shared SSE stream", async ({
  signal,
}) => {
  const requests: (string | undefined)[] = [];
  let stream: ServerResponse | undefined;
  const fixture = await reserveTestPortListener({
    offsets: [0],
    createListener: () =>
      createServer((request, response) => {
        requests.push(request.method);
        if (request.method === "GET") {
          stream = response;
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.write("retry: 1\n\nevent: endpoint\ndata: /messages\n\n");
        } else {
          request.resume();
          response.writeHead(202).end();
        }
      }),
  });
  const open = () => {
    const result = resolveMcpTransport("guarded", {
      url: `http://127.0.0.1:${fixture.claim.port}/mcp`,
      transport: "sse",
    });
    if (result?.transportType !== "sse") {
      throw new Error("Expected SSE MCP transport");
    }
    return result.transport;
  };
  const denied = open();
  const shared = open();
  const reconnectRefusal = createDeferred();
  Object.assign(shared, {
    onerror(error: Error) {
      if (error.message.includes("Guarded request authority is no longer active")) {
        reconnectRefusal.resolve();
      }
    },
  });
  const deny = () => {
    throw new Error("Fixture request authority ended");
  };
  const message = { jsonrpc: "2.0", method: "notifications/initialized" } as const;
  try {
    await withinTest(
      expect(withGuardedFetchBeforeRequest(deny, () => denied.start())).rejects.toThrow(
        "Fixture request authority ended",
      ),
      signal,
    );
    expect(requests).toEqual([]);
    const callerContext = new AsyncLocalStorage<boolean>();
    const authorize = vi.fn(() => expect(callerContext.getStore()).toBeUndefined());
    await withinTest(
      callerContext.run(true, () =>
        withGuardedFetchRequestAuthority(undefined, () => shared.start(), authorize),
      ),
      signal,
    );
    expect(authorize).toHaveBeenCalledOnce();
    const bodyEvents = channel("undici:request:bodyChunkReceived");
    const checkpoint = createDeferred<boolean | undefined>();
    const observe = (value: unknown) => {
      const { request, chunk } = value as DiagnosticsChannel.RequestBodyChunkReceivedMessage;
      if (
        request.origin === `http://127.0.0.1:${fixture.claim.port}` &&
        request.path === "/mcp" &&
        request.method === "GET" &&
        chunk.includes("retention-checkpoint")
      ) {
        checkpoint.resolve(callerContext.getStore());
      }
    };
    bodyEvents.subscribe(observe);
    try {
      if (!stream) {
        throw new Error("Expected the shared SSE stream to remain connected");
      }
      stream.write(": retention-checkpoint\n\n");
      expect(await withinTest(checkpoint.promise, signal)).toBeUndefined();
    } finally {
      bodyEvents.unsubscribe(observe);
    }
    await withinTest(
      expect(withGuardedFetchBeforeRequest(deny, () => shared.send(message))).rejects.toThrow(
        "Fixture request authority ended",
      ),
      signal,
    );
    expect(requests).toEqual(["GET"]);
    await withinTest(shared.send(message), signal);
    expect(requests).toEqual(["GET", "POST"]);
    stream?.end();
    await withinTest(reconnectRefusal.promise, signal);
    expect(requests).toEqual(["GET", "POST"]);
  } finally {
    await Promise.all([denied.close(), shared.close()]);
    fixture.listener.closeAllConnections();
    await fixture.releaseListener();
    await fixture.claim.release();
  }
});
