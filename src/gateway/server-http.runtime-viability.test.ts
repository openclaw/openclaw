import fsp from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { withinTest } from "../../test/helpers/promise.js";
import { createEnteredGate } from "../agents/entered-gate.test-support.js";
import { observeMainThreadFs } from "../test-utils/main-thread-fs-spies.test-support.js";
import { createMockServerResponse } from "../test-utils/mock-http-response.js";
import { readHttp } from "./control-ui-fixture.test-support.js";
import { listenProvider } from "./gateway-provider-fixture.test-support.js";
import { createGatewayRequest } from "./hooks-test-helpers.js";
import { handleGatewayProbeRequest } from "./server-http-probes.js";
import { AUTH_NONE, withGatewayServer } from "./server-http.test-harness.js";
import { createReadinessChecker } from "./server/readiness.js";

it("serves repeated readyz probes without synchronous runtime filesystem checks", async () => {
  const getReadiness = createReadinessChecker({
    startedAt: Date.now(),
    channelManager: {
      getRuntimeSnapshot: () => ({ channels: {}, channelAccounts: {} }),
      getAutostartSuppression: () => null,
      isAmbientAutostartSuppressed: () => false,
    },
  });
  const probes = [0, 1].map(() => ({
    request: createGatewayRequest({ path: "/readyz" }),
    response: createMockServerResponse(),
  }));
  const handled: boolean[] = [];
  using runtimeStats = vi.spyOn(fsp, "stat");
  let syncCalls: number;
  let apis: Record<string, number>;
  {
    using filesystem = observeMainThreadFs();
    for (const { request, response } of probes) {
      handled.push(
        await handleGatewayProbeRequest(
          request,
          response,
          "/readyz",
          { mode: "none", allowTailscale: false },
          [],
          false,
          undefined,
          getReadiness,
        ),
      );
    }
    syncCalls = filesystem.count();
    apis = filesystem.calls();
  }
  expect(handled).toEqual([true, true]);
  for (const { response } of probes) {
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body ?? "null")).toMatchObject({
      ready: true,
      coreReady: true,
      failing: [],
    });
  }
  expect(syncCalls, JSON.stringify(apis)).toBe(0);
  expect(runtimeStats.mock.calls.filter(([file]) => file === process.execPath)).toHaveLength(0);
});

it("marks a live Gateway as slow only while its main thread stays degraded", async () => {
  let degraded = true;
  const getReadiness = createReadinessChecker({
    startedAt: Date.now(),
    channelManager: {
      getRuntimeSnapshot: () => ({ channels: {}, channelAccounts: {} }),
      getAutostartSuppression: () => null,
      isAmbientAutostartSuppressed: () => false,
    },
    getPersistentEventLoopDegradation: () =>
      degraded
        ? {
            degraded: true,
            degradedSinceMs: 60_000,
            reasons: ["event_loop_delay"],
            intervalMs: 1_000,
            delayP99Ms: 350,
            delayMaxMs: 350,
            utilization: 0.4,
            cpuCoreRatio: 0.4,
          }
        : undefined,
  });
  const probe = async () => {
    const response = createMockServerResponse();
    await handleGatewayProbeRequest(
      createGatewayRequest({ path: "/health" }),
      response,
      "/health",
      AUTH_NONE,
      [],
      false,
      undefined,
      getReadiness,
    );
    return { statusCode: response.statusCode, body: JSON.parse(response.body ?? "null") };
  };
  await expect(probe()).resolves.toEqual({
    statusCode: 200,
    body: { ok: true, status: "live", slow: true },
  });
  degraded = false;
  await expect(probe()).resolves.toEqual({ statusCode: 200, body: { ok: true, status: "live" } });
});

it("serves all HTTP probes while runtime IO is held and reports draining", async ({ signal }) => {
  const gate = createEnteredGate();
  let draining = false;
  const getReadiness = createReadinessChecker({
    startedAt: Date.now(),
    getGatewayDraining: () => draining,
    channelManager: {
      getRuntimeSnapshot: () => ({ channels: {}, channelAccounts: {} }),
      getAutostartSuppression: () => null,
      isAmbientAutostartSuppressed: () => false,
    },
  });
  await withGatewayServer({
    prefix: "runtime-viability-http-owner",
    resolvedAuth: AUTH_NONE,
    overrides: { getReadiness },
    run: async (server) => {
      try {
        const origin = await listenProvider(server);
        const probe = (pathname: string) => readHttp(new URL(pathname, origin).href, { signal });
        const initial = await withinTest(probe("/readyz"), signal);
        expect(initial.status).toBe(200);
        expect(initial.json()).toMatchObject({ ready: true, coreReady: true, failing: [] });

        const stat = fsp.stat;
        using _ = vi.spyOn(fsp, "stat").mockImplementation(async (...args) => {
          const identity = await stat(...args);
          if (args[0] === process.execPath) {
            await gate.hold();
          }
          return identity;
        });
        const inspection = getReadiness.prepare();
        try {
          await withinTest(gate.entered, signal);
          for (const pathname of ["/healthz", "/startupz", "/readyz"]) {
            const response = await readHttp(new URL(pathname, origin).href, {
              signal: AbortSignal.any([signal, AbortSignal.timeout(1_000)]),
            });
            expect(response.status).toBe(200);
          }
          draining = true;
          const response = await probe("/readyz");
          expect(response.status).toBe(503);
          expect(response.json()).toMatchObject({
            ready: false,
            coreReady: false,
            failing: ["gateway-draining"],
          });
        } finally {
          gate.release();
          await inspection;
        }
      } finally {
        server.closeAllConnections();
        await server[Symbol.asyncDispose]();
      }
    },
  });
});
