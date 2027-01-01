import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { rawDataToString } from "../infra/ws.js";
import { reserveTestPortListener } from "../test-utils/port-claims.js";
import { bindCodexMcpOAuth, createCodexMcpOAuthProjection } from "./codex-mcp-oauth.js";
import * as authorization from "./mcp-oauth-authorization.js";
import { operatorMcpOAuthIdentity } from "./mcp-oauth-identity.js";
import * as oauth from "./mcp-oauth.js";

it("returns native stop responses and admits only the matching single-use redirect hop", async () => {
  using grant = vi
    .spyOn(authorization, "captureMcpOAuthAuthorization")
    .mockImplementation(async ({ assertCurrent }) => ({
      authorizationId: "synthetic-grant",
      retirementSignal: new AbortController().signal,
      assertCurrent,
      revalidateStream: async () => assertCurrent(),
      revalidate: async () => assertCurrent(),
      dispose() {},
    }));
  using token = vi
    .spyOn(oauth, "resolveMcpOAuthAccessToken")
    .mockResolvedValue("synthetic-upstream");
  const calls: Array<{ url: string | undefined; method: string | undefined; body: string }> = [];
  let location = "/next";
  let status = 307;
  const upstream = await reserveTestPortListener({
    offsets: [0],
    createListener: () =>
      http.createServer((req, res) => {
        void (async () => {
          let body = "";
          for await (const chunk of req) {
            body += chunk;
          }
          calls.push({ url: req.url, method: req.method, body });
          expect(req.headers.authorization).toBe("Bearer synthetic-upstream");
          expect(req.headers.host).toBe(new URL(url).host);
          expect(req.headers.origin).toBeUndefined();
          expect(req.headers["x-tenant"]).toBeUndefined();
          expect(req.headers["x-openclaw-mcp-url"]).toBeUndefined();
          expect(req.headers["x-openclaw-mcp-redirect"]).toBeUndefined();
          if (req.url === "/resource") {
            res.writeHead(status, { location }).end();
          } else {
            res.writeHead(200, { "content-type": "application/json" }).end("{}");
          }
        })().catch(() => res.destroy());
      }),
  });
  const url = "http://127.0.0.1:" + upstream.claim.port + "/resource";
  const owner = new AbortController();
  const projection = createCodexMcpOAuthProjection({
    signal: owner.signal,
    bindingKey: "redirect",
  });
  const sockets: WebSocket[] = [];
  try {
    const identity = operatorMcpOAuthIdentity("fixture", url);
    const binding = await bindCodexMcpOAuth(projection.connection, identity, {
      kind: "http",
      transportType: "streamable-http",
      url,
      auth: "oauth",
      headers: { Host: "${MCP_HOST}", Origin: "${MCP_ORIGIN}", "x-tenant": "${MCP_TENANT}" },
      description: "fixture",
      connectionTimeoutMs: 5000,
      requestTimeoutMs: 5000,
      supportsParallelToolCalls: true,
    });
    let registration: { execServerUrl: string; authBearerToken: string } | undefined;
    await projection.register(async (value) => {
      registration = value;
    });
    assert(registration);
    const connect = async () => {
      assert(registration);
      const socket = new WebSocket(registration.execServerUrl, {
        headers: { authorization: "Bearer " + registration.authBearerToken },
      });
      sockets.push(socket);
      const pending = new Map<number, (value: Record<string, unknown>) => void>();
      let id = 0;
      socket.on("message", (data) => {
        const message: unknown = JSON.parse(rawDataToString(data));
        assert(isRecord(message));
        if (typeof message.id === "number") {
          pending.get(message.id)?.(message);
          pending.delete(message.id);
        }
      });
      await once(socket, "open");
      const rpc = (method: string, params: unknown) =>
        new Promise<Record<string, unknown>>((resolve) => {
          pending.set(++id, resolve);
          socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
        });
      await rpc("initialize", {});
      return (
        options: {
          target?: string;
          method?: string;
          body?: string;
          session?: string;
          headers?: Record<string, string>;
        } = {},
      ) =>
        rpc("http/request", {
          requestId: "buffered-request",
          method: options.method ?? "POST",
          url: options.target ?? url,
          redirectPolicy: "stop",
          headers: Object.entries({
            authorization: "Bearer " + binding.token,
            "content-type": "application/json",
            "mcp-session-id": options.session ?? "session-one",
            ...options.headers,
          }).map(([name, value]) => ({ name, value })),
          bodyBase64:
            options.body === undefined ? undefined : Buffer.from(options.body).toString("base64"),
        });
    };
    const request = await connect();
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "resources/read",
      params: { uri: "fixture" },
    });
    const target = new URL("/next", url).href;
    expect(await request({ target, body })).toHaveProperty("error");
    expect(calls).toHaveLength(0);
    expect(grant).toHaveBeenCalledTimes(1);
    expect(token).toHaveBeenCalledTimes(1);
    expect(
      await request({
        body,
        headers: {
          "x-openclaw-mcp-url": "http://example.test/",
          "x-openclaw-mcp-redirect": "follow",
        },
      }),
    ).toMatchObject({
      result: {
        status: 307,
        headers: expect.arrayContaining([{ name: "location", value: "/next" }]),
      },
    });
    expect(calls).toHaveLength(1);
    expect(await request({ target, body, session: "another-session" })).toMatchObject({
      result: { status: 403 },
    });
    expect(await request({ target, body: body.replace('"id":1', '"id":2') })).toMatchObject({
      result: { status: 403 },
    });
    expect(
      await request({ target, body, headers: { "mcp-protocol-version": "2026-07-28" } }),
    ).toMatchObject({ result: { status: 403 } });
    const otherConnection = await connect();
    expect(await otherConnection({ target, body })).toMatchObject({ result: { status: 403 } });
    expect(calls).toHaveLength(1);
    expect(token).toHaveBeenCalledTimes(2);
    expect(await request({ target, body })).toMatchObject({ result: { status: 200 } });
    expect(calls).toEqual([
      { url: "/resource", method: "POST", body },
      { url: "/next", method: "POST", body },
    ]);
    expect(await request({ target, body })).toHaveProperty("error");
    for (const method of ["GET", "DELETE"]) {
      expect(await request({ method })).toMatchObject({ result: { status: 307 } });
      expect(await request({ method, target })).toMatchObject({ result: { status: 200 } });
    }
    status = 303;
    expect(await request({ body })).toMatchObject({ result: { status: 303 } });
    expect(await request({ target, body })).toMatchObject({ result: { status: 403 } });
    expect(await request({ target, method: "GET" })).toMatchObject({ result: { status: 200 } });
    status = 307;
    const beforeTool = calls.length;
    const tool = JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "write", arguments: {} },
    });
    expect(await request({ body: tool })).toMatchObject({ result: { status: 502 } });
    expect(await request({ target, body: tool })).toHaveProperty("error");
    expect(calls).toHaveLength(beforeTool + 1);
    const restrictedHeaders: Record<string, string>[] = [
      { "x-openai-agent-assertion": "synthetic" },
      { "mcp-protocol-version": "2026-07-28" },
    ];
    for (const headers of restrictedHeaders) {
      expect(await request({ body, headers })).toMatchObject({ result: { status: 307 } });
      expect(await request({ target, body })).toHaveProperty("error");
    }
    for (location of [
      "http://127.0.0.1:1/next",
      "http://user:pass@127.0.0.1:" + upstream.claim.port + "/next",
      "/next#fragment",
    ]) {
      expect(await request({ body })).toMatchObject({ result: { status: 307 } });
      expect(await request({ target: new URL(location, url).href, body })).toHaveProperty("error");
    }
    location = "/next";
    for (let id = 10; id <= 20; id++) {
      const pendingBody = body.replace('"id":1', '"id":' + id);
      expect(await request({ body: pendingBody })).toMatchObject({ result: { status: 307 } });
    }
    expect(await request({ target, body: body.replace('"id":1', '"id":10') })).toMatchObject({
      result: { status: 403 },
    });
    expect(await request({ target, body: body.replace('"id":1', '"id":20') })).toMatchObject({
      result: { status: 200 },
    });
    const disconnected = sockets.map((socket) => {
      const closed = once(socket, "close");
      socket.close();
      return closed;
    });
    await Promise.all(disconnected);
  } finally {
    for (const socket of sockets) {
      socket.terminate();
    }
    owner.abort();
    projection.dispose();
    upstream.listener.closeAllConnections();
    await upstream.releaseListener();
    await upstream.claim.release();
  }
});
