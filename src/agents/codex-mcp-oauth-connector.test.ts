import { once } from "node:events";
import http from "node:http";
import { createConnection } from "node:net";
import { STDIO_DEFAULT_MAX_BUFFER_SIZE } from "@modelcontextprotocol/client";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { rawDataToString } from "../infra/ws.js";
import { isSecretValueRegisteredForRedaction } from "../logging/secret-redaction-registry.js";
import { createDeferredCore } from "../shared/deferred.js";
import { reserveTestPortListener } from "../test-utils/port-claims.js";
import { createCodexMcpOAuthConnector } from "./codex-mcp-oauth-connector.js";

const ROUTE_TOKEN = "synthetic-mcp-route-token";
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup();
  }
  vi.unstubAllEnvs();
});

async function fixture(
  handler: (request: http.IncomingMessage, response: http.ServerResponse) => unknown = (
    _request,
    response,
  ) => response.end("adapter"),
  requestTimeoutMs?: number,
  routes: Record<string, string> = { "/mcp": ROUTE_TOKEN },
) {
  let calls = 0;
  const reservation = await reserveTestPortListener({
    offsets: [0],
    createListener: () =>
      http.createServer((request, response) => {
        calls++;
        Promise.resolve(handler(request, response)).catch(() => response.destroy());
      }),
  });
  const { listener: server, claim } = reservation;
  const origin = "http://127.0.0.1:" + claim.port;
  const signal = new AbortController();
  const connector = createCodexMcpOAuthConnector({
    server,
    origin,
    signal: signal.signal,
    authorize: (url, headers) => {
      const route = Object.entries(routes).find(
        ([path, token]) =>
          url === origin + path && headers.get("authorization") === "Bearer " + token,
      );
      return route ? { path: route[0], requestTimeoutMs } : false;
    },
  });
  const sockets: WebSocket[] = [];
  const agent = new http.Agent({ keepAlive: false });
  agent.createConnection = () => createConnection({ host: "127.0.0.1", port: claim.port });
  cleanups.push(async () => {
    for (const socket of sockets) {
      socket.terminate();
    }
    await connector.close();
    agent.destroy();
    server.closeAllConnections();
    await reservation.releaseListener();
    await claim.release();
  });
  const open = async (headers: Record<string, string> = {}, path?: string) => {
    const socket = new WebSocket(
      path === undefined
        ? connector.registration.execServerUrl
        : "ws://127.0.0.1:" + claim.port + path,
      {
        agent,
        headers: { authorization: "Bearer " + connector.registration.authBearerToken, ...headers },
      },
    );
    sockets.push(socket);
    const queued: Record<string, unknown>[] = [];
    const waiters: {
      match: (message: Record<string, unknown>) => boolean;
      resolve: (message: Record<string, unknown>) => void;
    }[] = [];
    socket.on("message", (data) => {
      const message: unknown = JSON.parse(rawDataToString(data));
      if (!isRecord(message)) {
        throw new Error("Expected a JSON-RPC object.");
      }
      const index = waiters.findIndex((waiter) => waiter.match(message));
      if (index >= 0) {
        waiters.splice(index, 1)[0]?.resolve(message);
      } else {
        queued.push(message);
      }
    });
    socket.on("error", () => {});
    await once(socket, "open");
    const read = (match: (message: Record<string, unknown>) => boolean) => {
      const index = queued.findIndex(match);
      if (index >= 0) {
        return Promise.resolve(queued.splice(index, 1)[0]!);
      }
      return new Promise<Record<string, unknown>>((resolve) => {
        waiters.push({ match, resolve });
      });
    };
    let nextId = 0;
    const rpc = (method: string, params: unknown = {}) => {
      const id = ++nextId;
      socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      return read((message) => message.id === id);
    };
    const request = (params: Record<string, unknown> = {}) =>
      rpc("http/request", {
        requestId: "http-" + (nextId + 1),
        url: origin + "/mcp",
        method: "POST",
        headers: [{ name: "authorization", value: "Bearer " + ROUTE_TOKEN }],
        ...params,
      });
    const bodyDelta = () => read((message) => message.method === "http/request/bodyDelta");
    return { socket, rpc, request, read, bodyDelta };
  };
  const connect = async () => {
    const client = await open();
    const initialized = await client.rpc("initialize", { clientName: "connector-test" });
    client.socket.send(JSON.stringify({ method: "initialized" }));
    return { ...client, initialized };
  };
  return { connector, server, origin, signal, open, connect, calls: () => calls };
}

it("rejects a listener mismatch or an already-aborted owner", async () => {
  const local = await fixture();
  expect(() =>
    createCodexMcpOAuthConnector({
      server: local.server,
      origin: "http://127.0.0.1:1",
      signal: new AbortController().signal,
      authorize: () => false,
    }),
  ).toThrow("listening loopback HTTP server");
  expect(() =>
    createCodexMcpOAuthConnector({
      server: local.server,
      origin: local.origin,
      signal: AbortSignal.abort(),
      authorize: () => false,
    }),
  ).toThrow();
});

it("does not start HTTP if its owner aborts during authorization", async () => {
  const local = await fixture();
  await local.connector.close();
  const owner = new AbortController();
  const connector = createCodexMcpOAuthConnector({
    server: local.server,
    origin: local.origin,
    signal: owner.signal,
    authorize: () => {
      owner.abort();
      return { path: "/mcp" };
    },
  });
  cleanups.push(connector.close);
  const client = await local.open({
    authorization: "Bearer " + connector.registration.authBearerToken,
  });
  await client.rpc("initialize", { clientName: "connector-test" });
  const disconnected = once(client.socket, "close");
  client.socket.send(
    JSON.stringify({
      id: "cancelled",
      method: "http/request",
      params: { requestId: "cancelled", method: "POST", url: local.origin + "/mcp" },
    }),
  );
  await disconnected;
  await connector.close();
  expect(local.calls()).toBe(0);
});

it("authenticates the loopback upgrade and exposes only connector methods", async () => {
  const local = await fixture();
  const { initialized, rpc, request } = await local.connect();
  expect(initialized).toMatchObject({ result: { sessionId: expect.any(String) } });
  expect(isSecretValueRegisteredForRedaction(local.connector.registration.authBearerToken)).toBe(
    true,
  );
  expect(await rpc("environment/info")).toMatchObject({
    result: {
      shell: { name: "sh", path: "/bin/sh" },
      cwd: null,
      capabilities: { networkProxyLaunch: false },
    },
  });
  expect(await rpc("environment/status")).toMatchObject({ result: { status: "ready" } });
  for (const method of ["fs/getMetadata", "fs/readFile", "process/start", "anything/else"]) {
    expect(await rpc(method)).toMatchObject({ error: { code: -32601 } });
  }
  expect(await request()).toMatchObject({
    result: { status: 200, bodyBase64: Buffer.from("adapter").toString("base64") },
  });
  expect(local.calls()).toBe(1);
});

it("rejects wrong bearer, Origin, Host, and upgrade path before any HTTP call", async () => {
  const local = await fixture();
  const invalidHeaders: Array<Record<string, string>> = [
    { authorization: "Bearer wrong" },
    { authorization: "Bearer " + ROUTE_TOKEN },
    { origin: "https://example.test" },
    { origin: "" },
    { host: "example.test" },
  ];
  for (const headers of invalidHeaders) {
    await expect(local.open(headers)).rejects.toThrow("403");
  }
  await expect(local.open({}, "/different")).rejects.toThrow("403");
  expect(local.calls()).toBe(0);
});

it("accepts an equivalent endpoint spelling only with the registered capability", async () => {
  const local = await fixture();
  const { request } = await local.connect();
  const url = local.origin + "/sub/../mcp";
  expect(await request({ url, headers: [] })).toMatchObject({ error: { code: -32602 } });
  expect(await request({ url })).toMatchObject({ result: { status: 200 } });
  expect(local.calls()).toBe(1);
});

it("rejects other destinations and route credentials without issuing HTTP", async () => {
  const local = await fixture();
  const { request, rpc } = await local.connect();
  for (const params of [
    { url: "http://example.test/mcp" },
    { url: "http://127.0.0.1:1/mcp" },
    { url: local.origin + "/different" },
    { url: local.origin + "/mcp?different" },
    { url: local.origin + "/mcp#fragment" },
    { url: local.origin.replace("http://", "http://user:secret@") + "/mcp" },
    { url: "not-a-url" },
    { method: "CONNECT" },
    { headers: [{ name: "authorization", value: "Bearer wrong" }] },
    {
      headers: [
        { name: "authorization", value: "Bearer " + local.connector.registration.authBearerToken },
      ],
    },
    { headers: [{ name: "authorization", value: "", valueEnvVar: "HOME" }] },
    { headers: [{ name: "host", value: "example.test" }] },
    { headers: [{ name: "origin", value: "https://example.test" }] },
    { bodyBase64: "not base64!" },
  ]) {
    expect(await request(params)).toMatchObject({ error: { code: -32602 } });
  }
  expect(await rpc("environment/status")).toMatchObject({ result: { status: "ready" } });
  expect(local.calls()).toBe(0);
});

it("requires initialization and safely rejects malformed messages", async () => {
  const local = await fixture();
  const { socket, rpc, read } = await local.open();
  expect(await rpc("http/request")).toMatchObject({ error: { code: -32000 } });
  socket.send("{");
  expect(await read((message) => message.id === null)).toMatchObject({ error: { code: -32700 } });
  socket.send(JSON.stringify([]));
  expect(await read((message) => message.id === null)).toMatchObject({ error: { code: -32600 } });
  expect(local.calls()).toBe(0);
});

it("uses the same listener directly and forwards bytes and response headers without following redirects", async () => {
  const observed = createDeferredCore<{ body: Buffer; headers: http.IncomingHttpHeaders }>();
  const local = await fixture(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) {
      chunks.push(chunk);
    }
    observed.resolve({ body: Buffer.concat(chunks), headers: request.headers });
    response.writeHead(307, {
      location: "http://unreachable.example.test/mcp",
      "x-values": ["one", "two"],
    });
    response.end(Buffer.from([0, 255, 127]));
  });
  const trap = await fixture((_request, response) => response.writeHead(502).end());
  for (const key of [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
  ]) {
    vi.stubEnv(key, trap.origin);
  }
  vi.stubEnv("NO_PROXY", "unmatched.example.test");
  vi.stubEnv("no_proxy", "unmatched.example.test");
  const { request } = await local.connect();
  const body = Buffer.from([1, 2, 0, 255]);
  expect(
    await request({
      bodyBase64: body.toString("base64"),
      headers: [
        { name: "authorization", value: "Bearer " + ROUTE_TOKEN },
        { name: "content-type", value: "application/json" },
        { name: "content-length", value: "999" },
      ],
      redirectPolicy: "follow",
    }),
  ).toMatchObject({
    result: {
      status: 307,
      headers: expect.arrayContaining([
        { name: "x-values", value: "one" },
        { name: "x-values", value: "two" },
      ]),
      bodyBase64: "AP9/",
    },
  });
  expect(await observed.promise).toEqual({
    body,
    headers: {
      host: new URL(local.origin).host,
      authorization: "Bearer " + ROUTE_TOKEN,
      connection: "close",
      "x-openclaw-mcp-url": local.origin + "/mcp",
      "x-openclaw-mcp-redirect": "follow",
      "x-openclaw-mcp-connection": expect.any(String),
      "content-type": "application/json",
      "content-length": "4",
    },
  });
  expect(local.calls()).toBe(1);
  expect(trap.calls()).toBe(0);
});

it("returns headers before streaming ordered response deltas and EOF", async () => {
  const responseReady = createDeferredCore<http.ServerResponse>();
  const local = await fixture((_request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.flushHeaders();
    responseReady.resolve(response);
  });
  const { request, bodyDelta } = await local.connect();
  expect(await request({ requestId: "stream", streamResponse: true })).toMatchObject({
    result: { status: 200, bodyBase64: "" },
  });
  const response = await responseReady.promise;
  response.write("data: first\n\n");
  expect(await bodyDelta()).toMatchObject({
    params: {
      requestId: "stream",
      seq: 1,
      deltaBase64: Buffer.from("data: first\n\n").toString("base64"),
      done: false,
      error: null,
    },
  });
  response.end("data: second\n\n");
  expect(await bodyDelta()).toMatchObject({
    params: {
      requestId: "stream",
      seq: 2,
      deltaBase64: Buffer.from("data: second\n\n").toString("base64"),
      done: false,
      error: null,
    },
  });
  expect(await bodyDelta()).toMatchObject({
    params: { requestId: "stream", seq: 3, deltaBase64: "", done: true, error: null },
  });
});

it("sends a terminal stream error when the adapter disconnects", async () => {
  const responseReady = createDeferredCore<http.ServerResponse>();
  const local = await fixture((_request, response) => {
    response.flushHeaders();
    responseReady.resolve(response);
  });
  const { request, bodyDelta } = await local.connect();
  expect(await request({ requestId: "broken", streamResponse: true })).toHaveProperty("result");
  (await responseReady.promise).destroy();
  expect(await bodyDelta()).toMatchObject({
    params: {
      requestId: "broken",
      seq: 1,
      deltaBase64: "",
      done: true,
      error: "The MCP adapter request failed.",
    },
  });
});

it("cancels in-flight HTTP when the client owner aborts and leaves the HTTP listener owned by its caller", async () => {
  const responseClosed = createDeferredCore();
  const local = await fixture((_request, response) => {
    response.once("close", () => responseClosed.resolve());
    response.flushHeaders();
  });
  const { socket, request } = await local.connect();
  expect(await request({ streamResponse: true })).toHaveProperty("result");
  const disconnected = once(socket, "close");
  local.signal.abort();
  await disconnected;
  await responseClosed.promise;
  await local.connector.close();
  local.connector.dispose();
  expect(local.server.listening).toBe(true);
});

it("resumes the connector session without replaying HTTP requests after a disconnect", async () => {
  const started = createDeferredCore();
  const responseClosed = createDeferredCore();
  const local = await fixture((_request, response) => {
    response.once("close", () => responseClosed.resolve());
    started.resolve();
  });
  const first = await local.connect();
  first.socket.send(
    JSON.stringify({
      id: "uncertain",
      method: "http/request",
      params: {
        requestId: "uncertain",
        method: "POST",
        url: local.origin + "/mcp",
        headers: [{ name: "authorization", value: "Bearer " + ROUTE_TOKEN }],
      },
    }),
  );
  await started.promise;
  const disconnected = once(first.socket, "close");
  first.socket.terminate();
  await disconnected;
  await responseClosed.promise;
  const second = await local.open();
  const result = first.initialized.result;
  expect(isRecord(result)).toBe(true);
  expect(await second.rpc("initialize", { resumeSessionId: "unknown" })).toMatchObject({
    error: { code: -32602 },
  });
  const resumed = await second.rpc("initialize", {
    clientName: "connector-test",
    resumeSessionId: isRecord(result) ? result.sessionId : "",
  });
  expect(resumed.result).toEqual(result);
  expect(await second.rpc("environment/status")).toMatchObject({ result: { status: "ready" } });
  expect(local.calls()).toBe(1);
});

it("allows concurrent buffered cleanup with the native placeholder on distinct authenticated routes", async () => {
  const firstReady = createDeferredCore<http.ServerResponse>();
  const secondReady = createDeferredCore<http.ServerResponse>();
  const local = await fixture(
    (request, response) => {
      expect(request.method).toBe("DELETE");
      if (request.url === "/mcp") {
        expect(request.headers.authorization).toBe("Bearer " + ROUTE_TOKEN);
        firstReady.resolve(response);
      } else {
        expect(request.url).toBe("/mcp/other");
        expect(request.headers.authorization).toBe("Bearer other-route-token");
        secondReady.resolve(response);
      }
    },
    undefined,
    { "/mcp": ROUTE_TOKEN, "/mcp/other": "other-route-token" },
  );
  const { request } = await local.connect();
  const first = request({ requestId: "buffered-request", method: "DELETE" });
  const firstResponse = await firstReady.promise;
  const second = request({
    requestId: "buffered-request",
    method: "DELETE",
    url: local.origin + "/mcp/other",
    headers: [{ name: "authorization", value: "Bearer other-route-token" }],
  });
  const secondResponse = await Promise.race([
    secondReady.promise,
    second.then((result) => {
      throw new Error(JSON.stringify(result));
    }),
  ]);
  secondResponse.writeHead(204).end();
  expect(await second).toMatchObject({ result: { status: 204 } });
  firstResponse.writeHead(204).end();
  expect(await first).toMatchObject({ result: { status: 204 } });
  expect(local.calls()).toBe(2);
});

it("refuses duplicate active stream identifiers without duplicating the HTTP request", async () => {
  const responseReady = createDeferredCore<http.ServerResponse>();
  const local = await fixture((_request, response) => {
    response.flushHeaders();
    responseReady.resolve(response);
  });
  const { request, bodyDelta } = await local.connect();
  expect(await request({ requestId: "same", streamResponse: true })).toHaveProperty("result");
  expect(await request({ requestId: "same", streamResponse: true })).toMatchObject({
    error: { code: -32602 },
  });
  (await responseReady.promise).end();
  expect(await bodyDelta()).toMatchObject({ params: { seq: 1, done: true } });
  expect(local.calls()).toBe(1);
});

it("enforces the admitted timeout even when the caller requests a longer timeout", async () => {
  const local = await fixture(() => {}, 0);
  const { request } = await local.connect();
  expect(await request({ timeoutMs: 60_000 })).toMatchObject({
    error: { code: -32603, message: "The MCP adapter request timed out." },
  });
});

it("accepts a 10 MiB request and refuses larger or malformed request bodies before effects", async () => {
  const local = await fixture(async (request, response) => {
    let bytes = 0;
    for await (const chunk of request) {
      bytes += chunk.length;
    }
    response.end(String(bytes));
  });
  const { request } = await local.connect();
  expect(STDIO_DEFAULT_MAX_BUFFER_SIZE).toBe(10 * 1024 * 1024);
  expect(
    await request({ bodyBase64: Buffer.alloc(10 * 1024 * 1024).toString("base64") }),
  ).toMatchObject({
    result: { bodyBase64: Buffer.from("10485760").toString("base64") },
  });
  expect(
    await request({ bodyBase64: Buffer.alloc(10 * 1024 * 1024 + 1).toString("base64") }),
  ).toMatchObject({
    error: { code: -32602 },
  });
  expect(local.calls()).toBe(1);
});

it("limits buffered responses to 10 MiB", async () => {
  const local = await fixture((_request, response) =>
    response.end(Buffer.alloc(10 * 1024 * 1024 + 1)),
  );
  const { request } = await local.connect();
  expect(await request()).toMatchObject({
    error: { code: -32603, message: "The MCP response body exceeds the supported size." },
  });
});

it("closes an oversized WebSocket frame without issuing HTTP", async () => {
  const local = await fixture();
  const { socket } = await local.connect();
  const closed = once(socket, "close");
  socket.send(" ".repeat(15 * 1024 * 1024));
  await closed;
  expect(local.calls()).toBe(0);
});
