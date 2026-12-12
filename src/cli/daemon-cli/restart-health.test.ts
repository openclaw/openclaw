// Managed gateway restart inspection tests.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayService } from "../../daemon/service.js";
import { gatewayHealthResponse } from "../../gateway/health-response.test-support.js";
import {
  classifyPortListener,
  inspectAmbiguousOwnershipWithProbe,
  inspectGatewayRestartWithSnapshot,
  inspectPortUsage,
  inspectUnknownListener,
  makeGatewayService,
  monotonicClock,
  portUsage,
  callGateway,
  gatewayResponseError,
  readActiveGatewayLockIdentity,
  resetRestartHealthMocks,
  resolveGatewayServiceProbeHosts,
  restoreRestartHealthMocks,
} from "./restart-health.test-helpers.js";

describe("restart health", () => {
  beforeEach(resetRestartHealthMocks);
  afterEach(restoreRestartHealthMocks);

  it("preserves the recorded owner through the reporter's ordered task restart samples", async () => {
    // #140162's task CSV: the service child outlives its intermediate launcher.
    const samples = [
      { at: "03:39:39.953", runtimePid: 6496, ownerPid: 6464, listenerPid: 6464, ready: true },
      {
        at: "03:39:43.480",
        runtimePid: 11276,
        ownerPid: undefined,
        listenerPid: undefined,
        ready: false,
      },
      {
        at: "03:39:51.184",
        runtimePid: 11276,
        ownerPid: undefined,
        listenerPid: undefined,
        ready: false,
      },
      {
        at: "03:39:58.946",
        runtimePid: 11276,
        ownerPid: undefined,
        listenerPid: undefined,
        ready: false,
      },
      {
        at: "03:40:06.632",
        runtimePid: 11276,
        ownerPid: 2080,
        listenerPid: undefined,
        ready: false,
      },
      {
        at: "03:40:14.378",
        runtimePid: 11276,
        ownerPid: 2080,
        listenerPid: undefined,
        ready: false,
      },
      {
        at: "03:40:22.343",
        runtimePid: 11276,
        ownerPid: 2080,
        listenerPid: undefined,
        ready: false,
      },
      { at: "03:40:31.899", runtimePid: 11276, ownerPid: 2080, listenerPid: 2080, ready: false },
      { at: "03:40:38.591", runtimePid: 11276, ownerPid: 2080, listenerPid: 2080, ready: true },
    ];
    const observed: Array<{ at: string; healthy: boolean; staleGatewayPids: number[] }> = [];
    for (const sample of samples) {
      readActiveGatewayLockIdentity.mockResolvedValue(
        sample.ownerPid === undefined
          ? undefined
          : {
              pid: sample.ownerPid,
              port: 18789,
              ownerId: `owner-${sample.ownerPid}`,
              createdAt: "2026-11-25T00:00:00.000Z",
            },
      );
      if (sample.ready) {
        callGateway.mockImplementation(gatewayHealthResponse());
      } else {
        callGateway.mockRejectedValue(new Error("connect ECONNREFUSED"));
      }
      const snapshot = await inspectGatewayRestartWithSnapshot({
        runtime: { status: "running", pid: sample.runtimePid },
        portUsage: {
          port: 18789,
          status: sample.listenerPid === undefined ? "free" : "busy",
          listeners:
            sample.listenerPid === undefined
              ? []
              : [
                  {
                    pid: sample.listenerPid,
                    ppid: sample.listenerPid === 6464 ? 13256 : 6292,
                    commandLine: "openclaw-gateway",
                  },
                ],
          hints: [],
        },
      });
      observed.push({
        at: sample.at,
        healthy: snapshot.healthy,
        staleGatewayPids: snapshot.staleGatewayPids,
      });
    }
    expect(observed).toEqual(
      samples.map((sample) => ({
        at: sample.at,
        healthy: sample.ready,
        staleGatewayPids: [],
      })),
    );
  });

  it.each([
    { name: "dead owner", pid: 9000, state: "dead", runtime: { status: "stopped" } },
    {
      name: "different live owner",
      pid: 8000,
      state: "live",
      runtime: { status: "running", pid: 8000 },
    },
  ] as const)(
    "classifies stale listeners from the verified file owner ($name)",
    async ({ pid, state, runtime }) => {
      readActiveGatewayLockIdentity.mockResolvedValue(
        state === "dead"
          ? undefined
          : {
              pid,
              port: 18789,
              ownerId: `owner-${pid}`,
              createdAt: "2026-11-25T00:00:00.000Z",
            },
      );
      const snapshot = await inspectGatewayRestartWithSnapshot({
        runtime,
        portUsage: portUsage([{ pid: 9000, commandLine: "openclaw-gateway" }]),
      });
      expect(snapshot.healthy).toBe(false);
      expect(snapshot.staleGatewayPids).toEqual(state === "dead" ? [9000] : []);
    },
  );

  it("verifies a healthy gateway listener child pid without marking it stale", async () => {
    callGateway.mockImplementation(gatewayHealthResponse());
    const snapshot = await inspectGatewayRestartWithSnapshot({
      runtime: { status: "running", pid: 7000 },
      portUsage: {
        port: 18789,
        status: "busy",
        listeners: [{ pid: 7001, ppid: 7000, commandLine: "openclaw-gateway" }],
        hints: [],
      },
    });

    expect(snapshot.healthy).toBe(true);
    expect(snapshot.staleGatewayPids).toStrictEqual([]);
    expect(inspectPortUsage).toHaveBeenCalledWith(18789, {
      probeHosts: ["127.0.0.1"],
      knownRuntimePid: 7000,
    });
  });

  it("probes a Gateway listening below an intermediate launcher", async () => {
    const launcher = spawn(
      process.execPath,
      [
        "-e",
        `
        const listener = require("node:child_process").spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: "inherit" });
        process.send(listener.pid);
      `,
      ],
      { stdio: ["pipe", "ignore", "ignore", "ipc"] },
    );
    const closed = once(launcher, "close");
    try {
      const [pid] = await once(launcher, "message");
      if (typeof pid !== "number") {
        throw new Error("Launcher did not report its child PID");
      }
      inspectPortUsage.mockResolvedValue(portUsage([{ pid, ppid: launcher.pid }]));
      callGateway.mockImplementation(gatewayHealthResponse());
      const { inspectGatewayRestart } = await import("./restart-health.js");
      const snapshot = await inspectGatewayRestart({
        service: makeGatewayService({ status: "running", pid: process.pid }),
        port: 18789,
        requireOwnedListener: true,
      });
      expect(snapshot).toMatchObject({ healthy: true, staleGatewayPids: [] });
    } finally {
      launcher.stdin?.end();
      await closed;
    }
  });

  it.each([{ status: "running", pid: 10920 } as const])(
    "does not classify an unknown Windows listener as stale when runtime is $status",
    async (runtime) => {
      const snapshot = await inspectUnknownListener({ runtime });
      expect(snapshot.staleGatewayPids).toEqual([]);
    },
  );

  it.each(["pairing required: device is asking for more scopes than currently approved"])(
    "treats a correlated Gateway rejection with reason %s as healthy gateway reachability",
    async (reason) => {
      const snapshot = await inspectAmbiguousOwnershipWithProbe(gatewayResponseError(reason));

      expect(snapshot.healthy).toBe(true);
      expect(snapshot.probeError).toBeUndefined();
    },
  );

  it.each(["pairing required"])(
    "does not treat ambiguous 1008 close reason %s as healthy gateway reachability",
    async (reason) => {
      const snapshot = await inspectAmbiguousOwnershipWithProbe(
        new Error(`gateway closed (1008): ${reason}`),
      );

      expect(snapshot.healthy).toBe(false);
    },
  );

  it.each([
    ["linux", [{ address: "127.0.0.1:18789" }], true],
    ["darwin", [{ address: "127.0.0.1:18789" }], true],
    // A listener attributed to another process is still not the runtime's.
    ["linux", [{ pid: 9100, address: "127.0.0.1:18789" }], false],
    ["linux", [{ address: "127.0.0.1:18789" }, { pid: 9100, address: "[::1]:18789" }], false],
    // Windows keeps its own rule for listeners without a visible command line.
    ["win32", [{ address: "127.0.0.1:18789" }], false],
  ] as const)(
    "on %s probes an owned-listener readiness check when listeners are %j",
    async (platform, listeners, healthy) => {
      Object.defineProperty(process, "platform", { value: platform, configurable: true });
      classifyPortListener.mockReturnValue("unknown");
      callGateway.mockImplementation(gatewayHealthResponse());
      inspectPortUsage.mockResolvedValue(portUsage([...listeners]));
      const { inspectGatewayRestart } = await import("./restart-health.js");

      // `ss -ltnp` reports the socket without users:(...) when it cannot read the
      // gateway's /proc/<pid>/fd, as in a sandbox that hides other processes' descriptors.
      const snapshot = await inspectGatewayRestart({
        service: makeGatewayService({ status: "running", pid: 8000 }),
        port: 18789,
        probeHosts: ["127.0.0.1"],
        requireOwnedListener: true,
      });

      expect(snapshot.healthy).toBe(healthy);
      expect(callGateway).toHaveBeenCalledTimes(healthy ? 1 : 0);
    },
  );

  it("does not verify a busy port with unavailable listener details when health fails", async () => {
    const service = {
      readRuntime: vi.fn(async () => ({ status: "running", pid: 8000 })),
    } as unknown as GatewayService;

    inspectPortUsage.mockResolvedValue({
      port: 18789,
      status: "busy",
      listeners: [],
      hints: [
        "Port is in use but process details are unavailable (install lsof or run as an admin user).",
      ],
      errors: ["Error: spawn lsof ENOENT"],
    });

    const { inspectGatewayRestart } = await import("./restart-health.js");
    const snapshot = await inspectGatewayRestart({ service, port: 18789 });

    expect(snapshot.healthy).toBe(false);
    expect(snapshot.probeError).toContain("ECONNREFUSED");
    expect(resolveGatewayServiceProbeHosts).toHaveBeenCalledWith({
      env: process.env,
      command: null,
    });
  });
  it("waits for managed startup after an initially unhealthy foreign listener", async () => {
    const { waitForGatewayHealthyRestart } = await import("./restart-health.js");
    const service = makeGatewayService({ status: "running", pid: 8000 });
    vi.mocked(service.readRuntime).mockResolvedValueOnce({ status: "stopped", missingUnit: true });
    inspectPortUsage.mockResolvedValue({
      port: 18789,
      status: "busy",
      listeners: [{ pid: 8000, command: "socat" }],
      hints: [],
    });
    classifyPortListener.mockImplementation(() =>
      monotonicClock.nowMs === 0 ? "non_gateway" : "gateway",
    );
    callGateway.mockImplementation(gatewayHealthResponse());
    callGateway.mockRejectedValueOnce(new Error("connect ECONNRESET"));

    const snapshot = await waitForGatewayHealthyRestart({
      service,
      port: 18789,
      requireRunningService: true,
      attempts: 3,
      delayMs: 500,
    });

    expect(snapshot).toMatchObject({
      healthy: true,
      waitOutcome: "healthy",
      runtime: { status: "running", pid: 8000 },
      elapsedMs: 500,
    });
  });
});
