import { createServer, type ServerResponse } from "node:http";
import { promisify } from "node:util";
import * as Lark from "@larksuiteoapi/node-sdk";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import { withinTest } from "openclaw/plugin-sdk/test-fixtures";
import { WebSocketServer } from "openclaw/plugin-sdk/websocket-runtime";
import { afterEach, expect, it, vi } from "vitest";
import { listenOnLoopback } from "../../test-support/hanging-loopback-server.js";
import savedConfig from "./__fixtures__/saved-ws-account.json" with { type: "json" };
import { resolveFeishuRuntimeAccount } from "./accounts.js";
import { createEventDispatcher, createFeishuWSClient } from "./client.js";
import { FeishuConfigSchema } from "./config-schema.js";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

it.for([
  { discovery: undefined, expectedTimeout: 15_000, expectedResult: "connected" },
  { discovery: 500, expectedTimeout: 500, expectedResult: "timeout of 500ms exceeded" },
  { discovery: 60_000, expectedTimeout: 60_000, expectedResult: "connected" },
])(
  "discovers the endpoint for a saved account (override: $discovery)",
  async ({ discovery, expectedTimeout, expectedResult }, { signal }) => {
    for (const key of [
      "OPENCLAW_FEISHU_HTTP_TIMEOUT_MS",
      "OPENCLAW_TIMEOUTS",
      "OPENCLAW_PROXY_ACTIVE",
      "HTTPS_PROXY",
      "https_proxy",
      "HTTP_PROXY",
      "http_proxy",
      "ALL_PROXY",
      "all_proxy",
    ]) {
      vi.stubEnv(key, undefined);
    }
    const account = resolveFeishuRuntimeAccount({
      cfg: {
        channels: { feishu: FeishuConfigSchema.parse(savedConfig.channels.feishu) },
        ...(discovery === undefined
          ? {}
          : { timeouts: { "plugin.feishu.websocket.discovery": discovery } }),
      },
    });
    expect(account).toMatchObject({
      accountId: "ops",
      configured: true,
      config: { httpTimeoutMs: 1000 },
    });

    const received = createDeferred<ServerResponse>();
    const server = createServer((req, res) => {
      if (req.method === "POST" && req.url === "/callback/ws/endpoint") {
        received.resolve(res);
      } else {
        res.writeHead(404).end();
      }
    });
    const port = await listenOnLoopback(server);
    const ws = new WebSocketServer({ server });
    const outcome = createDeferred<string>();
    const http = Lark.defaultHttpInstance;
    let timeout: number | undefined;
    const route = http.interceptors.request.use((req) => {
      timeout = req.timeout;
      req.url = `http://127.0.0.1:${port}${new URL(req.url!).pathname}`;
      req.proxy = false;
      return req;
    });
    const failure = http.interceptors.response.use(undefined, (error: Error) => {
      outcome.resolve(error.message);
      throw error;
    });
    const client = await createFeishuWSClient(account, {
      onReady: () => outcome.resolve("connected"),
    });
    try {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await client.start({ eventDispatcher: createEventDispatcher(account) });
      const response = await withinTest(received.promise, signal);
      await vi.advanceTimersByTimeAsync(2_000);
      response.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          code: 0,
          data: {
            URL: `ws://127.0.0.1:${port}/?device_id=1&service_id=1`,
            ClientConfig: {
              PingInterval: 60,
              ReconnectCount: 1,
              ReconnectInterval: 60,
              ReconnectNonce: 0,
            },
          },
        }),
      );
      expect(await withinTest(outcome.promise, signal)).toBe(expectedResult);
      expect(timeout).toBe(expectedTimeout);
    } finally {
      client.close({ force: true });
      http.interceptors.request.eject(route);
      http.interceptors.response.eject(failure);
      vi.useRealTimers();
      for (const socket of ws.clients) {
        socket.terminate();
      }
      await promisify(ws.close.bind(ws))();
      server.closeAllConnections();
      await promisify(server.close.bind(server))();
    }
  },
);
