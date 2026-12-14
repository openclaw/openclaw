import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gatewayHealthResponse } from "../../gateway/health-response.test-support.js";
import {
  callGateway,
  inspectPortUsage,
  makeGatewayService,
  monotonicClock,
  portUsage,
  requestStartupProbe,
  readActiveGatewayLockIdentity,
  readGatewayOwnerLease,
  resetRestartHealthMocks,
  restoreRestartHealthMocks,
} from "./restart-health.test-helpers.js";

const { waitForGatewayHealthyRestart, formatGatewayRestartFailure } =
  await import("./restart-health.js");

describe("restart startup progress", () => {
  beforeEach(resetRestartHealthMocks);
  afterEach(restoreRestartHealthMocks);

  it("keeps a portless file owner starting through a long migration without opening its store", async () => {
    const readyAtMs = 120_000;
    readActiveGatewayLockIdentity.mockResolvedValue({
      pid: 8000,
      ownerId: "migrating-gateway",
      createdAt: "2026-11-25T00:00:00.000Z",
    });
    readGatewayOwnerLease.mockImplementation(() => {
      throw new Error("restart observer opened a migrating store");
    });
    const service = makeGatewayService({ status: "stopped" });
    vi.mocked(service.readRuntime).mockImplementation(async () =>
      monotonicClock.nowMs < readyAtMs ? { status: "stopped" } : { status: "running", pid: 8000 },
    );
    inspectPortUsage.mockImplementation(async (port) => ({
      port,
      status: monotonicClock.nowMs < readyAtMs ? "free" : "busy",
      listeners: monotonicClock.nowMs < readyAtMs ? [] : [{ pid: 8000 }],
      hints: [],
    }));
    callGateway.mockImplementation(gatewayHealthResponse());
    const onProgress = vi.fn();
    const health = await waitForGatewayHealthyRestart({
      service,
      port: 18789,
      config: {},
      probeHosts: ["127.0.0.1"],
      timeoutMs: 180_000,
      requireOwnedListener: true,
      onProgress,
    });
    expect(health).toMatchObject({
      healthy: true,
      waitOutcome: "healthy",
      elapsedMs: readyAtMs,
    });
    expect(onProgress).toHaveBeenCalledWith("startup migration");
    expect(readGatewayOwnerLease).not.toHaveBeenCalled();
  });

  it("exposes a verified stale file owner to stopped-listener recovery without opening state", async () => {
    inspectPortUsage.mockResolvedValue({
      port: 18789,
      status: "busy",
      listeners: [{ pid: 8000, commandLine: "openclaw-gateway" }],
      hints: [],
    });
    readActiveGatewayLockIdentity.mockResolvedValue({ pid: 8000, port: 18789, startTime: 123 });
    callGateway.mockRejectedValue(
      new Error("gateway install changed; run: openclaw gateway restart"),
    );
    const health = await waitForGatewayHealthyRestart({
      service: makeGatewayService({ status: "stopped" }),
      port: 18789,
      config: {},
      probeHosts: ["127.0.0.1"],
      expectedVersion: "2026.11.8",
      timeoutMs: 1_000,
    });
    expect(health).toMatchObject({
      healthy: false,
      staleConnection: "installation-replaced",
      staleGatewayPids: [8000],
      waitOutcome: "stale-pids",
    });
    expect(readGatewayOwnerLease).not.toHaveBeenCalled();
  });

  it("returns the stopped Gateway after its own installation-replaced response", async () => {
    const pid = 8000;
    const service = makeGatewayService({ status: "stopped" });
    vi.mocked(service.readRuntime).mockResolvedValueOnce({ status: "running", pid });
    vi.spyOn(await import("../../shared/pid-alive.js"), "isPidDefinitelyDead").mockReturnValue(
      true,
    );
    inspectPortUsage.mockResolvedValueOnce(portUsage([{ pid }])).mockResolvedValue(portUsage());
    callGateway.mockRejectedValue(
      new Error("gateway install changed; run: openclaw gateway restart"),
    );
    const result = await waitForGatewayHealthyRestart({
      service,
      port: 18789,
      watchReplacedPid: pid,
      supervisorKeepsAlive: true,
      timeoutMs: 45_000,
    });
    expect(result).toMatchObject({
      waitOutcome: "stopped-free",
      staleConnection: "installation-replaced",
    });
    expect(result.elapsedMs).toBeLessThan(45_000);
  });

  it.each([
    { name: "advancing startup", advances: true, expected: "healthy", elapsedMs: 90_000 },
    { name: "stalled startup", expected: "still-starting", elapsedMs: 60_000 },
    {
      name: "replayed phases",
      advances: true,
      repeats: true,
      readyAtMs: 180_000,
      expected: "still-starting",
      elapsedMs: 105_000,
    },
    {
      name: "another process's phases",
      advances: true,
      replaced: true,
      expected: "still-starting",
      elapsedMs: 60_000,
    },
    {
      name: "explicit deadline",
      advances: true,
      timeoutMs: 60_000,
      expected: "still-starting",
      elapsedMs: 60_000,
    },
    {
      name: "foreign listener phases",
      advances: true,
      listenerPid: 9000,
      expected: "timeout",
      elapsedMs: 60_000,
    },
    {
      name: "dead replacement",
      advances: true,
      dies: true,
      expected: "stopped-free",
      elapsedMs: 47_500,
    },
  ])(
    "observes $name without confusing progress with readiness",
    async ({
      advances,
      repeats,
      replaced,
      readyAtMs = 90_000,
      timeoutMs,
      listenerPid,
      dies,
      expected,
      elapsedMs,
    }) => {
      const runtimePid = () => (replaced && monotonicClock.nowMs >= 45_000 ? 8001 : 8000);
      const service = makeGatewayService({ status: "running", pid: 8000 });
      vi.mocked(service.readRuntime).mockImplementation(async () =>
        dies && monotonicClock.nowMs >= 45_000
          ? { status: "stopped" }
          : { status: "running", pid: runtimePid() },
      );
      inspectPortUsage.mockImplementation(async () => ({
        port: 18789,
        status: dies && monotonicClock.nowMs >= 45_000 ? "free" : "busy",
        listeners:
          dies && monotonicClock.nowMs >= 45_000 ? [] : [{ pid: listenerPid ?? runtimePid() }],
        hints: [],
      }));
      requestStartupProbe.mockImplementation(async () => ({
        statusCode: monotonicClock.nowMs < readyAtMs ? 503 : 200,
        body: JSON.stringify(
          monotonicClock.nowMs < readyAtMs
            ? {
                status: "starting",
                pendingReason:
                  advances &&
                  monotonicClock.nowMs >= 45_000 &&
                  !(repeats && monotonicClock.nowMs >= 75_000 && monotonicClock.nowMs < 105_000)
                    ? "agent-database-inspection"
                    : "startup-sidecars",
              }
            : { status: "started" },
        ),
      }));
      callGateway.mockImplementation(gatewayHealthResponse());
      const onProgress = vi.fn();
      const result = await waitForGatewayHealthyRestart({
        service,
        port: 18789,
        requireOwnedListener: true,
        timeoutMs,
        onProgress,
      });
      expect(result).toMatchObject({
        healthy: expected === "healthy",
        waitOutcome: expected,
        elapsedMs,
      });
      expect(onProgress).toHaveBeenCalledWith("startup-sidecars");
      if (expected === "healthy") {
        expect(callGateway).toHaveBeenCalledOnce();
      } else {
        expect(callGateway).not.toHaveBeenCalled();
      }
    },
  );

  it.each([{ statusCode: 503, body: '{"status":"draining","pendingReason":"shutdown"}' }])(
    "does not mistake another HTTP readiness outcome for startup: %j",
    async (response) => {
      inspectPortUsage.mockResolvedValue({
        port: 18789,
        status: "busy",
        listeners: [{ pid: 8000 }],
        hints: [],
      });
      requestStartupProbe.mockResolvedValue(response);
      callGateway.mockImplementation(gatewayHealthResponse());
      const result = await waitForGatewayHealthyRestart({
        service: makeGatewayService({ status: "running", pid: 8000 }),
        port: 18789,
        requireOwnedListener: true,
      });
      expect(result).toMatchObject({ healthy: true, waitOutcome: "healthy", elapsedMs: 0 });
    },
  );

  it.each([
    {
      name: "owned listener running the wrong build",
      listenerPid: 8000,
      expectedBuildId: "candidate-build",
      outcome: "build-id-mismatch",
      failureReason: /build did not match/,
    },
  ])(
    "does not let HTTP startup hide $name",
    async ({ listenerPid, expectedBuildId, outcome, failureReason }) => {
      inspectPortUsage.mockResolvedValue({
        port: 18789,
        status: "busy",
        listeners: [{ pid: listenerPid }],
        hints: [],
      });
      requestStartupProbe.mockResolvedValue({
        statusCode: 503,
        body: '{"status":"starting","pendingReason":"plugin-convergence"}',
      });
      callGateway.mockImplementation(
        gatewayHealthResponse({
          server: { version: "previous-version", buildId: "previous-build" },
        }),
      );
      const result = await waitForGatewayHealthyRestart({
        service: makeGatewayService({ status: "running", pid: 8000 }),
        port: 18789,
        timeoutMs: 2_000,
        requireRunningService: true,
        requireOwnedListener: true,
        expectedBuildId,
      });
      expect(result).toMatchObject({ healthy: false, waitOutcome: outcome });
      expect(
        formatGatewayRestartFailure({ health: result, port: 18789, defaultTimeoutSeconds: 60 })
          .failMessage,
      ).toMatch(failureReason);
      expect(result.buildIdMismatch).toEqual({
        expected: expectedBuildId,
        actual: "previous-build",
      });
    },
  );

  it.each([null, 1])("observes delayed child readiness with exitCode=%s", async (exitCode) => {
    const child = { pid: process.pid, exitCode, signalCode: null };
    inspectPortUsage.mockImplementation(async (port) => ({
      port,
      status: monotonicClock.nowMs < 12_500 ? "free" : "busy",
      listeners: monotonicClock.nowMs < 12_500 ? [] : [{ pid: child.pid }],
      hints: [],
    }));
    callGateway.mockImplementation(async (opts) => {
      if (monotonicClock.nowMs < 20_000) {
        throw new Error("Gateway is still starting");
      }
      return gatewayHealthResponse({ server: { version: "2026.9.4", bootId: "child-boot" } })(opts);
    });
    const health = await waitForGatewayHealthyRestart({
      child,
      port: 18789,
      requireRunningService: true,
      requireOwnedListener: true,
      expectedVersion: "2026.9.4",
    });
    if (exitCode === null) {
      expect(health).toMatchObject({ healthy: true, waitOutcome: "healthy", elapsedMs: 20_000 });
    } else {
      expect(health.runtime.status).toBe("stopped");
      expect(health.waitOutcome).not.toBe("healthy");
    }
  });

  it("waits through advancing service, listener, and hello phases until health at 180s", async () => {
    const service = makeGatewayService({ status: "running", pid: 8000 });
    vi.mocked(service.readRuntime).mockImplementation(async () =>
      monotonicClock.nowMs < 45_000 ? { status: "unknown" } : { status: "running", pid: 8000 },
    );
    inspectPortUsage.mockImplementation(async (port) => ({
      port,
      status: monotonicClock.nowMs < 95_000 ? "free" : "busy",
      listeners: monotonicClock.nowMs < 95_000 ? [] : [{ pid: 8000 }],
      hints: [],
    }));
    callGateway.mockImplementation(async (opts) => {
      if (monotonicClock.nowMs >= 145_000) {
        await gatewayHealthResponse({ server: { bootId: "stable-boot" } })(opts);
      }
      if (monotonicClock.nowMs < 180_000) {
        throw new Error("Gateway health is not ready");
      }
      return {};
    });
    const health = await waitForGatewayHealthyRestart({
      service,
      port: 18789,
      requireOwnedListener: true,
    });
    expect(health).toMatchObject({ healthy: true, waitOutcome: "healthy", elapsedMs: 180_000 });
  });

  it.each([
    {
      name: "silent startup before its listener",
      migration: false,
      readyAtMs: 120_000,
      expected: "healthy",
      elapsedMs: 120_000,
    },
    {
      name: "supervisor's next process before its listener",
      migration: false,
      replacedAtMs: 30_000,
      expected: "still-starting",
      elapsedMs: 89_500,
      phase: "waiting for Gateway listener",
    },
    { name: "startup migration", expected: "still-starting", elapsedMs: 300_000 },
    {
      name: "startup migration under a published updater",
      updateInProgress: true,
      expected: "still-starting",
      elapsedMs: 300_000,
    },
  ])(
    "bounds a $name",
    async ({
      migration = true,
      replacedAtMs,
      phase,
      readyAtMs,
      expected,
      elapsedMs,
      updateInProgress,
    }) => {
      const service = makeGatewayService({ status: "running", pid: 8000 });
      vi.mocked(service.readRuntime).mockImplementation(async () => ({
        status: "running",
        pid: monotonicClock.nowMs >= (replacedAtMs ?? Infinity) ? 8001 : 8000,
      }));
      if (migration) {
        readActiveGatewayLockIdentity.mockResolvedValue({
          pid: 8000,
          ownerId: "migrating-gateway",
          createdAt: "2026-11-25T00:00:00.000Z",
        });
      }
      if (readyAtMs !== undefined) {
        inspectPortUsage.mockImplementation(async (port) => ({
          port,
          status: monotonicClock.nowMs < readyAtMs ? "free" : "busy",
          listeners: monotonicClock.nowMs < readyAtMs ? [] : [{ pid: 8000 }],
          hints: [],
        }));
        callGateway.mockImplementation(
          gatewayHealthResponse({ server: { bootId: "stable-boot" } }),
        );
      }
      const health = await waitForGatewayHealthyRestart({
        service,
        port: 18789,
        requireOwnedListener: true,
        env: updateInProgress ? { OPENCLAW_UPDATE_IN_PROGRESS: "1" } : {},
      });
      expect(health).toMatchObject({
        healthy: expected === "healthy",
        waitOutcome: expected,
        elapsedMs,
      });
      const message = formatGatewayRestartFailure({
        health,
        port: 18789,
        defaultTimeoutSeconds: 60,
      });
      if (expected === "still-starting") {
        expect(message.failMessage).toContain(
          `still starting after ${Math.round(elapsedMs / 1000)}s`,
        );
        expect(message.failMessage).toContain(phase ?? "startup migration");
        expect(message.failMessage).toContain("openclaw gateway status --deep");
      }
    },
  );

  it.each([
    { listenerPid: 8000, elapsedMs: 90_000 },
    { listenerPid: 9000, elapsedMs: 300_000 },
  ])(
    "only credits new listener progress owned by the service (pid=$listenerPid)",
    async ({ listenerPid, elapsedMs }) => {
      inspectPortUsage.mockImplementation(async (port) => ({
        port,
        status: Math.floor(monotonicClock.nowMs / 30_000) % 2 === 0 ? "free" : "busy",
        listeners:
          Math.floor(monotonicClock.nowMs / 30_000) % 2 === 0 ? [] : [{ pid: listenerPid }],
        hints: [],
      }));
      const health = await waitForGatewayHealthyRestart({
        service: makeGatewayService({ status: "running", pid: 8000 }),
        port: 18789,
        requireOwnedListener: true,
      });
      expect(health).toMatchObject({
        healthy: false,
        waitOutcome: listenerPid === 8000 ? "timeout" : "still-starting",
        elapsedMs,
      });
    },
  );
});
