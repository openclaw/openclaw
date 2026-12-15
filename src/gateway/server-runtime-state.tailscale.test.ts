import { request as httpRequest, type RequestOptions } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { resolveRequestClientIp } from "../plugin-sdk/webhook-ingress.js";
import { createEmptyPluginRegistry } from "../plugins/registry.js";
import { getPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { acquireTestPortBlock } from "../test-utils/port-claims.js";
import { createGatewayAuthRateLimiter } from "./auth-rate-limit.js";
import { createPreparedReadinessFixture } from "./server/readiness.test-support.js";
import { createGatewayRuntimeStateForTest } from "./test-helpers.server-runtime-state.js";

async function requestStatus(options: RequestOptions): Promise<{ status: number; body: string }> {
  return await new Promise((resolve, reject) => {
    const req = httpRequest(options, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      res.on("end", () =>
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
      );
    });
    req.once("error", reject);
    req.end();
  });
}

async function requestUpgrade(options: RequestOptions): Promise<{
  status: number;
  body: string;
}> {
  const requestHeaders = options.headers;
  if (Array.isArray(requestHeaders)) {
    throw new Error("upgrade test headers must use object form");
  }
  return await new Promise((resolve, reject) => {
    const req = httpRequest({
      ...options,
      headers: Object.assign({}, requestHeaders, {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        "sec-websocket-version": "13",
      }),
    });
    req.setTimeout(2_000, () => req.destroy(new Error("upgrade rejection timed out")));
    req.once("response", (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      res.once("end", () => {
        resolve({
          status: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString("utf8"),
        });
      });
    });
    req.once("upgrade", (res, socket, head) => {
      socket.destroy();
      resolve({ status: res.statusCode ?? 0, body: head.toString("utf8") });
    });
    req.once("error", reject);
    req.end();
  });
}

describe("managed Tailscale gateway ingress", () => {
  const openServers: Array<Awaited<ReturnType<typeof createGatewayRuntimeStateForTest>>> = [];

  afterEach(async () => {
    for (const runtime of openServers.splice(0)) {
      await Promise.all(
        runtime.httpServers.map(
          (server) =>
            new Promise<void>((resolve) => {
              if (!server.listening) {
                resolve();
                return;
              }
              server.close(() => resolve());
            }),
        ),
      );
      runtime.wss.close();
    }
  });

  it("keeps ordinary ingress closed until the managed route is claimed", async () => {
    const { promise: routeClaim, resolve: releaseRouteClaim } = createDeferred();
    const prepareManagedTailscaleIngress = vi.fn(async () => await routeClaim);
    const runtime = await createGatewayRuntimeStateForTest(undefined, {
      tailscaleMode: "serve",
      prepareManagedTailscaleIngress,
    });
    openServers.push(runtime);

    const starting = runtime.startListening();
    await vi.waitFor(() => expect(prepareManagedTailscaleIngress).toHaveBeenCalledOnce());

    expect(runtime.getTailscaleIngressEndpoint()).toMatchObject({ host: "127.0.0.1" });
    expect(runtime.httpServer.listening).toBe(false);

    releaseRouteClaim();
    await starting;
    expect(runtime.httpServer.listening).toBe(true);
  });

  it.each(["serve", "funnel"] as const)(
    "does not bind or claim managed %s ingress while validating an update",
    async (tailscaleMode) => {
      const prepareManagedTailscaleIngress = vi.fn(async () => {});
      const runtime = await createGatewayRuntimeStateForTest(undefined, {
        tailscaleMode,
        updateCanary: true,
        prepareManagedTailscaleIngress,
      });
      openServers.push(runtime);

      await runtime.startListening();

      expect(prepareManagedTailscaleIngress).not.toHaveBeenCalled();
      expect(runtime.getTailscaleIngressEndpoint()).toBeUndefined();
      expect(runtime.httpServer.listening).toBe(true);
    },
  );

  it("offers a sandbox-only loopback target for managed Serve", async ({
    signal,
    onTestFinished,
  }) => {
    const block = await acquireTestPortBlock({ offsets: [0, 1], signal });
    onTestFinished(() => block.release());
    const runtime = await createGatewayRuntimeStateForTest(undefined, {
      port: block.port,
      tailscaleMode: "serve",
      prepareManagedTailscaleIngress: async (gateway, startSandbox) => {
        if (!startSandbox) {
          throw new Error("Missing managed Serve sandbox target");
        }
        const { targetPort } = await startSandbox();
        expect(targetPort).not.toBe(gateway.port);
        const get = (path: string) => requestStatus({ host: gateway.host, port: targetPort, path });
        const sandbox = await get("/mcp-app-sandbox");
        expect(sandbox.status).toBe(200);
        expect(sandbox.body).toContain("ui/notifications/sandbox-proxy-ready");
        expect(await get("/ready")).toMatchObject({ status: 404 });
        expect(await get("/")).toMatchObject({ status: 404 });
      },
    });
    openServers.push(runtime);
    await runtime.startListening();
  });

  it("keeps loaded MCP App operations on the ticket handler while the Serve sandbox recovers", async ({
    signal,
    onTestFinished,
  }) => {
    const block = await acquireTestPortBlock({ offsets: [0, 1], signal });
    onTestFinished(() => block.release());
    const runtime = await createGatewayRuntimeStateForTest(undefined, {
      port: block.port,
      cfg: { mcp: { apps: { enabled: true } } },
      tailscaleMode: "serve",
      prepareManagedTailscaleIngress: async () => {},
    });
    openServers.push(runtime);
    await runtime.startListening();
    const managed = runtime.getTailscaleIngressEndpoint();
    if (!managed) {
      throw new Error("expected the managed Serve listener");
    }
    const viewRequest = (method: string) =>
      requestStatus({
        host: managed.host,
        port: managed.port,
        method,
        path: "/__openclaw__/mcp-app/view",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": "100.64.0.10",
          "x-forwarded-proto": "https",
          "x-forwarded-host": "gateway.tailnet.ts.net",
        },
      });

    const frame = await viewRequest("GET");
    expect(frame.status).toBe(503);
    expect(frame.body).toContain("managed Tailscale Serve sandbox is unavailable");
    expect(await viewRequest("POST")).toMatchObject({
      status: 401,
      body: expect.stringContaining("Unauthorized"),
    });
  });

  it("binds a distinct private listener and rejects the same headers on the ordinary listener", async () => {
    const runtime = await createGatewayRuntimeStateForTest(undefined, {
      tailscaleMode: "serve",
      getReadiness: createPreparedReadinessFixture(() => ({
        ready: true,
        coreReady: true,
        failing: [],
        uptimeMs: 1,
      })),
    });
    openServers.push(runtime);
    await runtime.startListening();
    const ordinaryAddress = runtime.httpServer.address();
    const tailscaleAddress = runtime.getTailscaleIngressEndpoint();
    if (!ordinaryAddress || typeof ordinaryAddress === "string" || !tailscaleAddress) {
      throw new Error("expected both gateway listeners");
    }
    expect(tailscaleAddress.host).toBe("127.0.0.1");
    expect(tailscaleAddress.port).not.toBe(ordinaryAddress.port);

    const headers = {
      "x-forwarded-for": "100.64.0.10",
      "x-forwarded-proto": "https",
      "x-forwarded-host": "gateway.tailnet.ts.net",
    };
    const ordinaryResponses = await Promise.all(
      ["/ready", "/v1/models", "/api/users/profile-1/avatar"].map((path) =>
        requestStatus({
          host: "127.0.0.1",
          port: ordinaryAddress.port,
          path,
          headers,
        }),
      ),
    );
    const managed = await requestStatus({
      host: tailscaleAddress.host,
      port: tailscaleAddress.port,
      path: "/ready",
      headers,
    });

    for (const ordinary of ordinaryResponses) {
      expect(ordinary).toMatchObject({ status: 403 });
      expect(ordinary.body).toContain("proxy_attribution_required");
    }
    expect(managed.status).toBe(200);
  });

  it("accepts tailnet and public ingress on the dedicated Funnel listener", async () => {
    const runtime = await createGatewayRuntimeStateForTest(undefined, {
      tailscaleMode: "funnel",
      getReadiness: createPreparedReadinessFixture(() => ({
        ready: true,
        coreReady: true,
        failing: [],
        uptimeMs: 1,
      })),
    });
    openServers.push(runtime);
    await runtime.startListening();
    const endpoint = runtime.getTailscaleIngressEndpoint();
    if (!endpoint) {
      throw new Error("expected Funnel listener");
    }
    const baseHeaders = {
      "x-forwarded-for": "203.0.113.10",
      "x-forwarded-proto": "https",
      "x-forwarded-host": "gateway.example",
    };

    const missingMarker = await requestStatus({
      host: endpoint.host,
      port: endpoint.port,
      path: "/ready",
      headers: baseHeaders,
    });
    const marked = await requestStatus({
      host: endpoint.host,
      port: endpoint.port,
      path: "/ready",
      headers: { ...baseHeaders, "tailscale-funnel-request": "?1" },
    });
    const malformedMarker = await requestStatus({
      host: endpoint.host,
      port: endpoint.port,
      path: "/ready",
      headers: { ...baseHeaders, "tailscale-funnel-request": "true" },
    });

    expect(missingMarker.status).toBe(200);
    expect(marked.status).toBe(200);
    expect(malformedMarker.status).toBe(403);
  });

  it("rejects external Funnel ingress when gateway auth is disabled", async () => {
    const auth = { mode: "none" as const, allowTailscale: false };
    const runtime = await createGatewayRuntimeStateForTest(undefined, {
      cfg: { gateway: { trustedProxies: ["127.0.0.1"] } },
      openAiChatCompletionsEnabled: true,
      resolvedAuth: auth,
      getResolvedAuth: () => auth,
    });
    openServers.push(runtime);
    await runtime.startListening();
    const address = runtime.httpServer.address();
    if (!address || typeof address === "string") {
      throw new Error("expected ordinary gateway listener");
    }

    await expect(
      requestStatus({
        host: "127.0.0.1",
        port: address.port,
        path: "/v1/models",
        headers: {
          "x-forwarded-for": "203.0.113.10",
          "x-forwarded-proto": "https",
          "x-forwarded-host": "gateway.example",
          "tailscale-funnel-request": "?1",
        },
      }),
    ).resolves.toMatchObject({ status: 401 });
    await expect(
      requestStatus({ host: "127.0.0.1", port: address.port, path: "/v1/models" }),
    ).resolves.toMatchObject({ status: 200 });
  });

  it("isolates protected Funnel auth lockout by the validated source", async () => {
    const limiter = createGatewayAuthRateLimiter(
      {
        maxAttempts: 1,
        windowMs: 60_000,
        lockoutMs: 60_000,
        pruneIntervalMs: 0,
      },
      { scheduler: createTestGatewayScheduler() },
    );
    const auth = { mode: "token" as const, token: "secret", allowTailscale: false };
    const runtime = await createGatewayRuntimeStateForTest(undefined, {
      tailscaleMode: "funnel",
      openAiChatCompletionsEnabled: true,
      resolvedAuth: auth,
      getResolvedAuth: () => auth,
      rateLimiter: limiter,
    });
    openServers.push(runtime);
    try {
      await runtime.startListening();
      const ordinaryAddress = runtime.httpServer.address();
      const endpoint = runtime.getTailscaleIngressEndpoint();
      if (!ordinaryAddress || typeof ordinaryAddress === "string" || !endpoint) {
        throw new Error("expected both gateway listeners");
      }
      const requestFrom = (clientIp: string, token: string) =>
        requestStatus({
          host: endpoint.host,
          port: endpoint.port,
          path: "/v1/models",
          headers: {
            authorization: `Bearer ${token}`,
            "x-forwarded-for": clientIp,
            "x-forwarded-proto": "https",
            "x-forwarded-host": "gateway.example",
            "tailscale-funnel-request": "?1",
          },
        });

      await expect(requestFrom("203.0.113.10", "wrong")).resolves.toMatchObject({ status: 401 });
      await expect(requestFrom("203.0.113.10", "secret")).resolves.toMatchObject({ status: 429 });
      await expect(requestFrom("203.0.113.11", "secret")).resolves.toMatchObject({ status: 200 });
      await expect(
        requestStatus({
          host: "127.0.0.1",
          port: ordinaryAddress.port,
          path: "/v1/models",
          headers: { authorization: "Bearer secret" },
        }),
      ).resolves.toMatchObject({ status: 200 });
    } finally {
      limiter.dispose();
    }
  });

  it("routes proxy-shaped WebSocket upgrades only to plugin-authenticated routes", async () => {
    const registry = createEmptyPluginRegistry();
    const observedClient = vi.fn();
    registry.httpRoutes.push({
      path: "/plugin-ws",
      auth: "plugin",
      match: "exact",
      handler: () => false,
      handleUpgrade: (req, socket) => {
        observedClient({
          remoteAddress: req.socket.remoteAddress,
          clientIp: resolveRequestClientIp(req, ["127.0.0.1"]),
          runtimeClient: getPluginRuntimeGatewayRequestScope()?.client,
        });
        socket.end(
          "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n",
        );
        return true;
      },
      pluginId: "plugin-ws",
      source: "test",
    });
    const runtime = await createGatewayRuntimeStateForTest(registry, {
      tailscaleMode: "serve",
      getReadiness: createPreparedReadinessFixture(() => ({
        ready: true,
        coreReady: true,
        failing: [],
        uptimeMs: 1,
      })),
    });
    openServers.push(runtime);
    await runtime.startListening();
    const ordinaryAddress = runtime.httpServer.address();
    if (!ordinaryAddress || typeof ordinaryAddress === "string") {
      throw new Error("expected ordinary gateway listener");
    }
    const proxyHeaders = {
      "x-forwarded-for": "198.51.100.20",
      "x-forwarded-proto": "https",
      "x-forwarded-host": "gateway.example",
    };

    await expect(
      requestUpgrade({
        host: "127.0.0.1",
        port: ordinaryAddress.port,
        path: "/plugin-ws",
        headers: proxyHeaders,
      }),
    ).resolves.toMatchObject({ status: 101 });
    expect(observedClient).toHaveBeenCalledExactlyOnceWith({
      remoteAddress: "127.0.0.1",
      clientIp: "127.0.0.1",
      runtimeClient: undefined,
    });

    const rejectedGatewayUpgrade = await requestUpgrade({
      host: "127.0.0.1",
      port: ordinaryAddress.port,
      path: "/ready",
      headers: proxyHeaders,
    });
    expect(rejectedGatewayUpgrade.status).toBe(403);
    expect(rejectedGatewayUpgrade.body).toContain("proxy_attribution_required");
  });
});
