import { syncBuiltinESMExports } from "node:module";
import timersPromises from "node:timers/promises";
import { promisify } from "node:util";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QaSuiteInfraError } from "./errors.js";
import {
  applyConfig,
  fetchJson,
  patchConfig,
  restartGatewayWithConfigPatch,
  waitForConfigRestartSettle,
  waitForGatewayHealthy,
  waitForTransportReady,
} from "./suite-runtime-gateway.js";
import type { QaSuiteRuntimeEnv } from "./suite-runtime-types.js";

const fetchWithSsrFGuardMock = vi.hoisted(() => vi.fn());
const writeGatewayRestartIntentSyncMock = vi.hoisted(() => vi.fn());
const baseUrl = "http://127.0.0.1:43123";
let env: QaSuiteRuntimeEnv;
let gatewayCall: ReturnType<typeof mockGateway>;
let waitReady: ReturnType<typeof vi.fn<(params: unknown) => Promise<void>>>;

vi.mock("openclaw/plugin-sdk/qa-runtime", () => ({
  writeGatewayRestartIntentSync: writeGatewayRestartIntentSyncMock,
}));
vi.mock("openclaw/plugin-sdk/ssrf-runtime", () => ({
  fetchWithSsrFGuard: fetchWithSsrFGuardMock,
}));

beforeEach(() => {
  gatewayCall = mockGateway();
  waitReady = vi.fn(async () => {});
  env = {
    gateway: { baseUrl, call: gatewayCall },
    transport: { waitReady },
    providerMode: "mock-openai",
    primaryModel: "openai/gpt-5.6-luna",
    alternateModel: "openai/gpt-5.6-luna-mini",
  } as unknown as QaSuiteRuntimeEnv;
});

afterEach(() => {
  fetchWithSsrFGuardMock.mockReset();
  writeGatewayRestartIntentSyncMock.mockReset();
  vi.useRealTimers();
  vi.restoreAllMocks();
  syncBuiltinESMExports();
});

function mockGateway(config: Record<string, unknown> = {}) {
  return vi.fn(async (method: string) => {
    if (method === "config.get") {
      return { hash: "hash-1", config };
    }
    return method === "system.info" ? { pid: 43_123 } : { ok: true };
  });
}

function mockHealthyResponse() {
  fetchWithSsrFGuardMock.mockResolvedValue({ response: { ok: true }, release: async () => {} });
}

function useFakePromiseTimers() {
  vi.useFakeTimers();
  vi.spyOn(timersPromises, "setTimeout").mockImplementation(promisify(globalThis.setTimeout));
  syncBuiltinESMExports();
}

function guardedStream(events: string[], name: string, release: () => Promise<void>, status = 200) {
  return {
    response: new Response(
      new ReadableStream<Uint8Array>({
        cancel() {
          events.push(`${name}:cancel`);
          if (status !== 200) {
            throw new Error("cancel failed");
          }
        },
      }),
      { status },
    ),
    release: async () => {
      events.push(`${name}:release`);
      await release();
    },
  };
}

describe("qa suite gateway helpers", () => {
  it.each([
    { configured: undefined, explicit: undefined, expected: 45_000 },
    { configured: 120, explicit: undefined, expected: 120 },
    { configured: 90_000, explicit: undefined, expected: 90_000 },
    { configured: 0, explicit: undefined, expected: 45_000 },
    { configured: 90_000, explicit: 50, expected: 50 },
  ])(
    "passes the selected readiness budget to the transport ($expected ms)",
    async ({ configured, explicit, expected }) => {
      env.cfg =
        configured === undefined
          ? {}
          : { timeouts: { "plugin.qa-lab.transport-ready": configured } };
      await waitForTransportReady(env, explicit);
      expect(waitReady).toHaveBeenCalledWith({ gateway: env.gateway, timeoutMs: expected });
    },
  );

  it("classifies transport readiness failures without replacing typed infrastructure errors", async () => {
    const readinessError = new Error("transport readiness failed: proxy returned 502");
    waitReady.mockRejectedValueOnce(readinessError);
    const failure = await waitForTransportReady(env, 1_234).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(QaSuiteInfraError);
    expect(failure).toMatchObject({
      code: "transport_ready_timeout",
      cause: readinessError,
      message: expect.stringContaining(readinessError.message),
    });

    const typedError = new QaSuiteInfraError("gateway_ready_timeout", "gateway stayed down");
    waitReady.mockRejectedValueOnce(typedError);
    await expect(waitForTransportReady(env)).rejects.toBe(typedError);
  });

  it("forces an authenticated restart even when the config patch was already applied", async () => {
    vi.useFakeTimers();
    mockHealthyResponse();
    writeGatewayRestartIntentSyncMock.mockReturnValue(true);
    const patch = { tools: { codeMode: { enabled: false } } };
    gatewayCall.mockImplementation(
      mockGateway({ gateway: { auth: { token: "keep-me" } }, ...patch }),
    );
    const runtimeEnv = { OPENCLAW_STATE_DIR: "/isolated/qa-gateway" };
    env.gateway.runtimeEnv = runtimeEnv;
    const restartAfterStateMutation = vi.fn();
    env.gateway.restartAfterStateMutation = restartAfterStateMutation;

    const restarting = restartGatewayWithConfigPatch({ env, patch });
    await vi.advanceTimersByTimeAsync(1_750);

    await expect(restarting).resolves.toEqual({ ok: true });
    expect(gatewayCall.mock.calls[2]?.slice(0, 2)).toEqual([
      "config.patch",
      {
        raw: JSON.stringify(patch, null, 2),
        baseHash: "hash-1",
        restartDelayMs: 1_000,
        replacePaths: ["gateway.controlUi.allowedOrigins"],
      },
    ]);
    expect(gatewayCall).toHaveBeenLastCalledWith(
      "gateway.restart.request",
      { reason: "config.patch", skipDeferral: true },
      { timeoutMs: 180_000 },
    );
    expect(writeGatewayRestartIntentSyncMock).toHaveBeenCalledWith({
      env: runtimeEnv,
      targetPid: 43_123,
      reason: "config.patch",
      intent: { force: true, waitMs: 0 },
    });
    expect(writeGatewayRestartIntentSyncMock).toHaveBeenCalledOnce();
    const intentOrder = writeGatewayRestartIntentSyncMock.mock.invocationCallOrder[0]!;
    expect(intentOrder).toBeGreaterThan(gatewayCall.mock.invocationCallOrder[2]!);
    expect(intentOrder).toBeLessThan(gatewayCall.mock.invocationCallOrder[3]!);
    expect(fetchWithSsrFGuardMock).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "http://127.0.0.1:43123/readyz",
        auditContext: "qa-lab-suite-wait-for-gateway-healthy",
      }),
    );
    expect(waitReady).toHaveBeenCalledOnce();
    expect(restartAfterStateMutation).not.toHaveBeenCalled();
  });

  it("does not signal a restart when the immediate drain intent cannot be persisted", async () => {
    writeGatewayRestartIntentSyncMock.mockReturnValue(false);

    await expect(
      restartGatewayWithConfigPatch({ env, patch: { tools: { codeMode: { enabled: true } } } }),
    ).rejects.toThrow("could not persist a forced restart intent");
    expect(gatewayCall.mock.calls.map(([method]) => method)).toEqual([
      "config.get",
      "system.info",
      "config.patch",
    ]);
    expect(waitReady).not.toHaveBeenCalled();
    expect(fetchWithSsrFGuardMock).not.toHaveBeenCalled();
  });

  it.each(["JSON body", "gateway health"] as const)("bounds a stalled %s request", async (kind) => {
    vi.useFakeTimers();
    const release = vi.fn(async () => {});
    fetchWithSsrFGuardMock.mockImplementation(async ({ timeoutMs }: { timeoutMs: number }) => {
      if (kind === "gateway health") {
        return await new Promise((_, reject) => {
          setTimeout(() => reject(new Error("request timed out")), timeoutMs);
        });
      }
      const response = new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"pending":'));
            setTimeout(() => controller.error(new Error("request timed out")), timeoutMs);
          },
        }),
        { headers: { "content-type": "application/json" } },
      );
      return { response, release };
    });

    const request =
      kind === "JSON body"
        ? fetchJson(`${baseUrl}/config`, 1_000)
        : waitForGatewayHealthy(env, 1_000);
    const rejection = expect(request).rejects.toThrow(
      kind === "JSON body" ? "request timed out" : "timed out after 1000ms",
    );

    await vi.advanceTimersByTimeAsync(1_000);
    await rejection;
    expect(fetchWithSsrFGuardMock).toHaveBeenCalledWith(
      expect.objectContaining({ timeoutMs: 1_000 }),
    );
    expect(release).toHaveBeenCalledTimes(kind === "JSON body" ? 1 : 0);
  });

  it("cancels failed suite gateway JSON response bodies before releasing their guard", async () => {
    const events: string[] = [];
    fetchWithSsrFGuardMock.mockResolvedValue(guardedStream(events, "failed", async () => {}, 503));

    await expect(fetchJson("http://127.0.0.1:43123/config")).rejects.toThrow(
      "request failed 503: http://127.0.0.1:43123/config",
    );
    expect(events).toEqual(["failed:cancel", "failed:release"]);
  });

  it("retries healthy gateway responses until their guard releases successfully", async () => {
    useFakePromiseTimers();
    const released = createDeferred<void>();
    let settled = Promise.resolve();
    try {
      const events: string[] = [];
      fetchWithSsrFGuardMock
        .mockResolvedValueOnce(
          guardedStream(events, "first", async () => {
            throw new Error("release failed");
          }),
        )
        .mockResolvedValueOnce(guardedStream(events, "second", () => released.promise));
      const onReady = vi.fn<() => void>();
      const readiness = waitForGatewayHealthy(env, 1_000).then(onReady);
      settled = readiness.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(249);
      expect(events).toEqual(["first:cancel", "first:release"]);
      expect(fetchWithSsrFGuardMock).toHaveBeenCalledOnce();
      expect(onReady).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(events).toEqual(["first:cancel", "first:release", "second:cancel", "second:release"]);
      expect(fetchWithSsrFGuardMock).toHaveBeenCalledTimes(2);
      expect(onReady).not.toHaveBeenCalled();

      released.resolve();
      await expect(readiness).resolves.toBeUndefined();
      expect(onReady).toHaveBeenCalledOnce();
    } finally {
      released.resolve();
      await vi.advanceTimersByTimeAsync(1_000);
      await settled;
    }
  });

  it.each(["unchanged snapshot", "prototype keys"])("skips cleanup writes for %s", async (kind) => {
    const config = {
      tools: { profile: "coding" },
      meta: { updatedAt: "2026-04-25T10:00:00.000Z" },
    };
    gatewayCall.mockImplementation(async (method: string) => {
      if (method === "config.get") {
        return { hash: "hash-1", config };
      }
      throw new Error(`unexpected ${method}`);
    });

    const patch =
      kind === "unchanged snapshot"
        ? { tools: { deny: null } }
        : (JSON.parse(
            '{"tools":{"profile":"coding"},"__proto__":{"polluted":true},"constructor":{"polluted":true},"prototype":{"polluted":true}}',
          ) as Record<string, unknown>);
    await expect(patchConfig({ env, patch, restartDelayMs: 0 })).resolves.toEqual({
      ok: true,
      noop: true,
    });
    if (kind === "unchanged snapshot") {
      await expect(
        applyConfig({ env, nextConfig: { tools: config.tools }, restartDelayMs: 0 }),
      ).resolves.toEqual({ ok: true, noop: true });
    }
    expect(gatewayCall).toHaveBeenCalledTimes(kind === "unchanged snapshot" ? 2 : 1);
  });

  it("observes a saved-but-deferred patch until its exact revision is active without rewriting it", async () => {
    useFakePromiseTimers();
    mockHealthyResponse();
    const cause = Object.assign(new Error("plugin busy"), {
      name: "GatewayClientRequestError",
      gatewayCode: "UNAVAILABLE",
      retryable: false,
      details: { application: { status: "deferred" }, persistedConfig: { hash: "saved" } },
    });
    const call = vi
      .fn()
      .mockResolvedValueOnce({ hash: "old", config: {} })
      .mockRejectedValueOnce(new Error("QA gateway RPC failed", { cause }))
      .mockResolvedValueOnce({ hash: "saved", configRevisionHash: "new", appliedConfigHash: "old" })
      .mockResolvedValueOnce({
        hash: "saved",
        configRevisionHash: "new",
        appliedConfigHash: "new",
      });
    env.gateway.call = call;
    const patching = patchConfig({
      env,
      patch: { memory: {} },
      restartDelayMs: 0,
      restartSettleBufferMs: 0,
    });
    await Promise.all([
      expect(patching).resolves.toMatchObject({ ok: true, hash: "saved" }),
      vi.advanceTimersByTimeAsync(250),
    ]);
    expect(call.mock.calls.map(([method]) => method)).toEqual([
      "config.get",
      "config.patch",
      "config.get",
      "config.get",
    ]);
  });

  it.each([
    [0, 180_000],
    [1, 179_999],
    [37, 179_963],
  ])("deducts %i ms of health work from a deferred restart", async (elapsed, expected) => {
    vi.useFakeTimers();
    fetchWithSsrFGuardMock.mockResolvedValue({
      response: { ok: true },
      release: async () => {
        vi.advanceTimersByTime(elapsed);
      },
    });
    gatewayCall.mockImplementation(mockGateway({ tools: {} }));

    await patchConfig({
      env,
      patch: { tools: { deny: ["read"] } },
      restartDelayMs: 300_000,
    });

    expect(waitReady).toHaveBeenCalledExactlyOnceWith({
      gateway: env.gateway,
      timeoutMs: expected,
    });
  });

  describe.each([false, true])("restart settle (deferred: %s)", (restartDeferred) => {
    function settle() {
      return waitForConfigRestartSettle(env, 0, { mutationTimeoutMs: 100, restartDeferred }, 0);
    }

    it.each([
      [100, 0],
      [101, 0],
      [40, 60],
      [40, 61],
    ])(
      "rejects late readiness after %i ms health and %i ms transport",
      async (health, transport) => {
        useFakePromiseTimers();
        fetchWithSsrFGuardMock.mockResolvedValue({
          response: { ok: true },
          release: async () => {
            vi.advanceTimersByTime(health);
          },
        });
        waitReady.mockImplementation(async () => {
          vi.advanceTimersByTime(transport);
        });
        await Promise.all([
          expect(settle()).rejects.toBeInstanceOf(QaSuiteInfraError),
          vi.runAllTimersAsync(),
        ]);
        if (health >= 100) {
          expect(waitReady).not.toHaveBeenCalled();
        } else {
          expect(waitReady).toHaveBeenCalledExactlyOnceWith({
            gateway: env.gateway,
            timeoutMs: 60,
          });
        }
        expect(fetchWithSsrFGuardMock).toHaveBeenCalledOnce();
      },
    );

    it("rejects readiness when the deadline timer is still queued", async () => {
      vi.useFakeTimers();
      const clock = vi.spyOn(performance, "now").mockReturnValue(0);
      mockHealthyResponse();
      waitReady.mockImplementation(async () => {
        clock.mockReturnValue(100);
      });
      await expect(settle()).rejects.toMatchObject({ code: "transport_ready_timeout" });
      expect(waitReady).toHaveBeenCalledOnce();
    });

    it.each(["health", "transport"])(
      "stops waiting for pending %s at the shared deadline",
      async (phase) => {
        useFakePromiseTimers();
        const pending = createDeferred<void>();
        if (phase === "health") {
          fetchWithSsrFGuardMock.mockResolvedValue({
            response: { ok: true },
            release: () => pending.promise,
          });
        } else {
          mockHealthyResponse();
          waitReady.mockReturnValue(pending.promise);
        }
        const failed = vi.fn();
        const result = settle().catch(failed);
        try {
          await vi.advanceTimersByTimeAsync(99);
          expect(failed).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1);
          expect(failed).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ code: "transport_ready_timeout" }),
          );
        } finally {
          pending.resolve();
          await vi.runAllTimersAsync();
          await result;
        }
        expect(waitReady).toHaveBeenCalledTimes(phase === "health" ? 0 : 1);
      },
    );
  });

  it("does not accept HTTP health released at the probe deadline", async () => {
    vi.useFakeTimers();
    fetchWithSsrFGuardMock.mockResolvedValue({
      response: { ok: true },
      release: async () => {
        vi.advanceTimersByTime(100);
      },
    });
    await expect(waitForGatewayHealthy(env, 100)).rejects.toMatchObject({
      code: "gateway_ready_timeout",
    });
  });

  it("rechecks health when a pre-restart response is released after the restart", async () => {
    useFakePromiseTimers();
    mockHealthyResponse();
    fetchWithSsrFGuardMock.mockResolvedValueOnce({
      response: { ok: true },
      release: async () => {
        vi.advanceTimersByTime(60);
      },
    });
    const settling = waitForConfigRestartSettle(env, 50, 100, 0);
    await vi.runAllTimersAsync();
    await settling;
    expect(fetchWithSsrFGuardMock).toHaveBeenCalledTimes(2);
    expect(waitReady).toHaveBeenCalledExactlyOnceWith({ gateway: env.gateway, timeoutMs: 40 });
  });

  it("does not accept pre-restart health when a scheduled restart outlasts the settle budget", async () => {
    useFakePromiseTimers();
    mockHealthyResponse();
    env.cfg = { timeouts: { "plugin.qa-lab.config-restart-settle": 250 } };
    const patching = patchConfig({
      env,
      patch: { tools: { deny: ["read"] } },
      restartDelayMs: 500,
      restartSettleBufferMs: 0,
    });
    await Promise.all([
      expect(patching).rejects.toThrow(
        "timed out after 250ms waiting for config restart readiness",
      ),
      vi.advanceTimersByTimeAsync(500),
    ]);
    expect(waitReady).not.toHaveBeenCalled();
  });

  it("never accepts old health when the Gateway schedules a restart beyond the mutation RPC budget", async () => {
    useFakePromiseTimers();
    mockHealthyResponse();
    env.cfg = {
      timeouts: {
        "plugin.qa-lab.config-mutation": 500,
        "plugin.qa-lab.config-restart-settle": 5_000,
      },
    };
    env.gateway.call = vi
      .fn()
      .mockImplementationOnce(mockGateway())
      .mockResolvedValueOnce({
        ok: true,
        restart: { delayMs: 2_000 },
      });
    const patching = patchConfig({ env, patch: { gateway: { port: 43124 } } });
    await vi.advanceTimersByTimeAsync(2_749);
    expect(waitReady).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await patching;
    expect(waitReady).toHaveBeenCalledOnce();
  });

  it("can wait for post-restart health beyond the mutation RPC budget", async () => {
    useFakePromiseTimers();
    const started = Date.now();
    fetchWithSsrFGuardMock.mockImplementation(async () => ({
      response: { ok: Date.now() - started >= 2_000 },
      release: async () => {},
    }));
    env.cfg = {
      timeouts: {
        "plugin.qa-lab.config-mutation": 1_000,
        "plugin.qa-lab.config-restart-settle": 4_000,
      },
    };
    const patching = patchConfig({
      env,
      patch: { tools: { deny: ["read"] } },
      restartDelayMs: 500,
      restartSettleBufferMs: 0,
    });
    await Promise.all([
      expect(patching).resolves.toEqual({ ok: true }),
      vi.advanceTimersByTimeAsync(4_000),
    ]);
    expect(gatewayCall).toHaveBeenCalledWith("config.patch", expect.anything(), {
      timeoutMs: 1_000,
    });
    expect(waitReady).toHaveBeenCalledOnce();
  });

  it("keeps polling gateway health instead of sleeping blindly through restart settle", async () => {
    vi.useFakeTimers();
    mockHealthyResponse();
    fetchWithSsrFGuardMock.mockRejectedValueOnce(new Error("restart boundary"));
    const settling = waitForConfigRestartSettle(env, 500, 5_000);

    await vi.advanceTimersByTimeAsync(1_250);
    await settling;

    expect(fetchWithSsrFGuardMock).toHaveBeenCalledTimes(2);
    expect(waitReady).toHaveBeenCalledTimes(1);
  });
});
