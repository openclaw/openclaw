import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  GatewayProtocolRequestError,
  retainGatewayResponsePayload,
} from "../../../packages/gateway-client/src/protocol-request.js";
import type {
  GatewaySuspendBlocker,
  GatewaySuspendPrepareResult,
} from "../../../packages/gateway-protocol/src/index.js";
import { GatewayServiceStopUnsafeError } from "../../daemon/service-inspection-error.js";
import type { GatewayServiceState } from "../../daemon/service-types.js";
import type { CallGatewayCliOptions } from "../../gateway/call.js";
import { GATEWAY_STALE_INSTALL_CLOSE_REASON } from "../../gateway/stale-install.js";
import { createGatewayCloseTransportError } from "../../gateway/transport-error.js";
import {
  prepareGatewaySuspend,
  resetGatewaySuspendCoordinatorForLifecycleRestart,
} from "../../infra/gateway-suspend-coordinator.js";
import { inspectors } from "../../infra/gateway-suspend-coordinator.test-support.js";
import type { PortUsage } from "../../infra/ports-types.js";
import { resetGatewayWorkAdmission } from "../../process/gateway-work-admission.js";
import { gatewayHello } from "./update-command-service-fixtures.test-support.js";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  call: vi.fn(),
  managerTimeout: vi.fn(),
  legacyLock: vi.fn(),
  portUsage: vi.fn(),
  processStat: vi.fn(),
}));
vi.mock("../../gateway/call-device-auth.js", async (actual) => ({
  ...(await actual<typeof import("../../gateway/call-device-auth.js")>()),
  resolveReadOnlyLocalGatewayAuth: mocks.auth,
}));
vi.mock("../../gateway/call.js", () => ({ callGatewayCli: mocks.call }));
vi.mock("../../infra/gateway-lock-legacy.js", () => ({
  readLegacyGatewayLockIdentity: mocks.legacyLock,
}));
vi.mock("../../infra/ports-inspect.js", () => ({ inspectPortUsage: mocks.portUsage }));
vi.mock("../../shared/pid-alive.js", async (actual) => ({
  ...(await actual<typeof import("../../shared/pid-alive.js")>()),
  readLinuxProcessStat: mocks.processStat,
}));
vi.mock("../../daemon/systemd-stop-policy.js", async (actual) => ({
  ...(await actual<typeof import("../../daemon/systemd-stop-policy.js")>()),
  readSystemdGatewayStopTimeout: mocks.managerTimeout,
}));
vi.mock("../../gateway/local-http-probe.js", () => ({
  createConfiguredGatewayLocalProbe: () => ({
    resolveWebSocketTarget: async () => ({ url: "ws://127.0.0.1:18789" }),
  }),
}));
// mock-isolation: Drain policy uses explicit fixture credentials, independent of device storage.
vi.mock("../daemon-cli/restart-health-probe.js", () => ({
  resolveGatewayRestartProbeContext: async () => ({
    config: {},
    auth: { token: "fixture-token" },
  }),
}));
vi.mock("./update-command-service-plan.js", () => ({
  resolveUpdatedGatewayRestartPort: async () => 18789,
}));

const { withGatewayMaintenanceDrain } = await import("./update-command-service-drain.js");

function wrapCall(
  wrap: (
    request: CallGatewayCliOptions,
    call: (request: CallGatewayCliOptions) => unknown,
  ) => unknown,
) {
  const call = expectDefined(mocks.call.getMockImplementation(), "Missing Gateway call fixture");
  mocks.call.mockImplementation(async (request: CallGatewayCliOptions) => wrap(request, call));
}

function failLaterObservations() {
  let observations = 0;
  wrapCall((request, call) => {
    if (request.method === "gateway.suspend.prepare" && observations++ > 0) {
      throw new Error("resident unavailable");
    }
    return call(request);
  });
}

function portUsage(
  status: PortUsage["status"] = "busy",
  listeners: PortUsage["listeners"] = [{ pid: 42 }],
): PortUsage {
  return { port: 18789, status, listeners, hints: [] };
}

function expectResume() {
  expect(mocks.call).toHaveBeenCalledWith(
    expect.objectContaining({
      method: "gateway.suspend.resume",
      params: { suspensionId: "resident-suspension" },
    }),
  );
}

const delay = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
  mocks.auth.mockReset().mockResolvedValue({ token: "fixture-token" });
  mocks.call.mockReset();
  mocks.managerTimeout.mockReset().mockResolvedValue(330_000);
  mocks.legacyLock.mockReset().mockResolvedValue(undefined);
  mocks.portUsage.mockReset().mockResolvedValue(portUsage());
  mocks.processStat.mockReset().mockReturnValue(null);
});
afterEach(() => {
  resetGatewaySuspendCoordinatorForLifecycleRestart();
  resetGatewayWorkAdmission();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function ready(): Extract<GatewaySuspendPrepareResult, { status: "ready" }> {
  return {
    status: "ready",
    suspensionId: "resident-suspension",
    expiresAtMs: Date.now() + 120_000,
    activeCount: 0,
    blockers: [],
    writeCustody: [],
  };
}

function draining(
  kind: GatewaySuspendBlocker["kind"],
  message: string,
  retryAfterMs = 100,
): Extract<GatewaySuspendPrepareResult, { status: "draining" }> {
  return {
    ...ready(),
    status: "draining",
    retryAfterMs,
    activeCount: 1,
    blockers: [{ kind, count: 1, message }],
    writeCustody:
      kind === "session-mutation" || kind === "terminal-persistence"
        ? [{ phase: kind, count: 1 }]
        : [],
  };
}

/** Package updates wait in freeze mode: an active resident answers busy and holds no lease. */
function busy(
  kind: GatewaySuspendBlocker["kind"],
  message: string,
  retryAfterMs = 100,
): Extract<GatewaySuspendPrepareResult, { status: "busy" }> {
  return {
    status: "busy",
    reason: "active-work",
    retryAfterMs,
    activeCount: 1,
    blockers: [{ kind, count: 1, message }],
    writeCustody:
      kind === "session-mutation" || kind === "terminal-persistence"
        ? [{ phase: kind, count: 1 }]
        : [],
  };
}

function fixture(
  options: {
    resident?: { pid: number; shutdownBudget?: { timeoutMs: number } };
    observations?: GatewaySuspendPrepareResult[];
    bootId?: (method: string) => string;
    afterObservation?: () => void;
  } = {},
) {
  const events: string[] = [];
  const observations = options.observations ?? [ready()];
  let observationIndex = 0;
  let current = true;
  const state: GatewayServiceState = {
    installed: true,
    loadState: { status: "loaded" },
    running: true,
    env: {},
    command: null,
    runtime: { status: "running", pid: 42 },
  };
  const assertCurrent = () => {
    if (!current) {
      throw new Error("service operation authority lost");
    }
  };
  const warn = vi.fn((message: string) => events.push(`warning:${message}`));
  const stop = vi.fn(
    async ({ prepareEffect }: { prepareEffect: (beforeCommit: () => void) => Promise<void> }) => {
      await prepareEffect(() => {});
      events.push("stop");
      return "stopped";
    },
  );
  mocks.call.mockImplementation(async (request: CallGatewayCliOptions) => {
    // The real client swallows hello observer errors before checking dispatch authority.
    try {
      request.onHelloOk?.(
        gatewayHello(options.bootId?.(request.method) ?? "resident-boot", "fixture-connection"),
      );
    } catch {}
    request.assertDispatchCurrent?.();
    if (request.method === "status") {
      events.push("status");
      return options.resident ?? { pid: 42, shutdownBudget: { timeoutMs: 25_000 } };
    }
    if (request.method === "system.info") {
      return { pid: options.resident?.pid ?? 42, processInstanceId: "resident-instance" };
    }
    if (request.method === "gateway.suspend.prepare") {
      const observed = expectDefined(
        observations[Math.min(observationIndex++, observations.length - 1)],
        "Missing resident lifecycle observation fixture",
      );
      events.push(`observe:${observed.status}`);
      options.afterObservation?.();
      return observed;
    }
    if (request.method === "gateway.suspend.resume") {
      events.push("resume");
      return { ok: true, status: "running", resumed: true };
    }
    if (request.method === "gateway.suspend.handoff") {
      events.push("handoff");
      const observed = observations.at(-1);
      return {
        status: "committed",
        suspensionId: "resident-suspension",
        expiresAtMs: observed?.status !== "busy" ? observed?.expiresAtMs : undefined,
      };
    }
    throw new Error(`Unexpected Gateway method: ${request.method}`);
  });
  const params = { state, assertCurrent, warn, timeoutMs: 1_000 };
  const run = (overrides: Partial<Parameters<typeof withGatewayMaintenanceDrain>[0]> = {}) =>
    withGatewayMaintenanceDrain({ ...params, ...overrides }, stop);
  return {
    events,
    warn,
    stop,
    params,
    run,
    interrupt: (overrides: Partial<Parameters<typeof withGatewayMaintenanceDrain>[0]> = {}) =>
      run({ drainPolicy: "interrupt-after-drain", ...overrides }),
    async outcome(interrupt = true, extraMs = 0) {
      const work = run(interrupt ? { drainPolicy: "interrupt-after-drain" } : {}).catch(
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(params.timeoutMs + extraMs);
      return work;
    },
    loseAuthority: () => {
      current = false;
    },
  };
}

it.each([
  { residentTimeout: undefined, managerTimeout: 330_000, warning: false },
  { residentTimeout: 325_000, managerTimeout: 330_000, warning: false },
  { residentTimeout: 325_000, managerTimeout: 30_000, warning: true },
  { residentTimeout: 325_000, managerTimeout: undefined, warning: true },
])(
  "stops an idle resident with budgets $residentTimeout/$managerTimeout",
  async ({ residentTimeout, managerTimeout, warning }) => {
    const f = fixture({
      resident: {
        pid: 42,
        ...(residentTimeout === undefined
          ? {}
          : { shutdownBudget: { timeoutMs: residentTimeout } }),
      },
    });
    mocks.managerTimeout.mockResolvedValue(managerTimeout);
    await expect(f.run()).resolves.toBe("stopped");
    expect(f.events.filter((event) => !event.startsWith("warning:"))).toEqual([
      "status",
      "observe:ready",
      "stop",
    ]);
    if (warning) {
      expect(f.warn).toHaveBeenCalledOnce();
      expect(f.warn.mock.calls[0]?.[0]).toContain("using lifecycle drain");
    } else {
      expect(f.warn).not.toHaveBeenCalled();
    }
  },
);

it.each(["running", "stopped"] as const)(
  "waits for resident work even when the service reports %s",
  async (status) => {
    const f = fixture({ observations: [busy("embedded-run", "1 active agent turn"), ready()] });
    f.params.state.running = status === "running";
    f.params.state.runtime = { status, pid: 42 };
    const running = withGatewayMaintenanceDrain(f.params, f.stop);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.events).toEqual(["status", "observe:busy"]);
    expect(f.stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    await expect(running).resolves.toBe("stopped");
    expect(f.events).toEqual(["status", "observe:busy", "observe:ready", "stop"]);
    expect(f.warn).not.toHaveBeenCalled();
  },
);

it("lets a running agent turn finish before a package update stops the Gateway", async () => {
  // Package installs refresh the unit to 330s and residents report 325s: the
  // ordinary npm update. The resident's real coordinator decides readiness.
  let activeTurns = 1;
  const f = fixture({ resident: { pid: 42, shutdownBudget: { timeoutMs: 325_000 } } });
  wrapCall((request, call) => {
    if (request.method !== "gateway.suspend.prepare") {
      return call(request);
    }
    const result = prepareGatewaySuspend({
      ...(request.params as Parameters<typeof prepareGatewaySuspend>[0]),
      pauseScheduling: () => {},
      resumeScheduling: () => {},
      inspect: inspectors({ getChatRuns: () => activeTurns }),
    });
    f.events.push(`observe:${result.status}`);
    return result;
  });
  const running = f.run({ timeoutMs: undefined });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(f.stop).not.toHaveBeenCalled();
  expect(f.events).toContain("observe:busy");
  activeTurns = 0;
  await vi.advanceTimersByTimeAsync(5_000);
  await expect(running).resolves.toBe("stopped");
  expect(f.events.slice(-2)).toEqual(["observe:ready", "stop"]);
  expect(f.warn).not.toHaveBeenCalled();
});

it.each([
  { status: "stopped", port: "free", skip: true },
  { status: "running", port: "free", skip: false },
  { status: "unknown", port: "free", skip: false },
  { status: "stopped", port: "busy", skip: false },
  { status: "stopped", port: "unknown", skip: false },
] as const)(
  "handles connection refusal with a $status service and $port port (skip=$skip)",
  async ({ status, port, skip }) => {
    const f = fixture();
    f.params.state.running = status === "running";
    f.params.state.runtime = { status };
    mocks.call.mockRejectedValue(
      Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
    );
    mocks.portUsage.mockResolvedValue(portUsage(port, []));
    if (!skip) {
      await expectNormalDeadline(f);
      return;
    }
    const running = f.run({ timeoutMs: undefined });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.stop).toHaveBeenCalledOnce();
    await expect(running).resolves.toBe("stopped");
    expect(f.warn).not.toHaveBeenCalled();
  },
);

it("retains stop authority after checking an offline Gateway port", async () => {
  const f = fixture();
  f.params.state.running = false;
  f.params.state.runtime = { status: "stopped" };
  mocks.call.mockRejectedValue(
    Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
  );
  mocks.portUsage.mockImplementation(async () => {
    f.loseAuthority();
    return portUsage("free", []);
  });
  expect(await f.outcome(false)).toMatchObject({ message: "service operation authority lost" });
  expect(f.stop).not.toHaveBeenCalled();
});

it("stops an offline Gateway without waiting on unavailable client credentials", async () => {
  const f = fixture();
  f.params.state.running = false;
  f.params.state.runtime = { status: "stopped" };
  mocks.auth.mockRejectedValue(new Error("Client credential directory is unsafe."));
  mocks.portUsage.mockResolvedValue(portUsage("free", []));

  const running = f.run();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.stop).toHaveBeenCalledOnce();
  await expect(running).resolves.toBe("stopped");
  expect(f.warn).not.toHaveBeenCalled();
  expect(mocks.auth).not.toHaveBeenCalled();
});

it("keeps explicit drain requirements for an offline Gateway with unavailable credentials", async () => {
  const f = fixture();
  f.params.state.running = false;
  f.params.state.runtime = { status: "stopped" };
  mocks.auth.mockRejectedValue(new Error("Client credential directory is unsafe."));
  mocks.portUsage.mockResolvedValue(portUsage("free", []));

  expect(await f.outcome()).toMatchObject({ message: "Client credential directory is unsafe." });
  expect(f.stop).not.toHaveBeenCalled();
});

it.each(["admitted work", "published resident", "expired observation"] as const)(
  "warns before stopping at the drain deadline: %s",
  async (scenario) => {
    const observation: GatewaySuspendPrepareResult =
      scenario === "admitted work"
        ? busy("embedded-run", "1 active agent turn", 20_000)
        : scenario === "published resident"
          ? {
              ...busy("root-request", "2 active gateway requests"),
              writeCustody: undefined,
              activeCount: 5,
              blockers: [
                { kind: "root-request", count: 2, message: "2 active gateway requests" },
                { kind: "cron-run", count: 3, message: "3 active cron runs" },
              ],
            }
          : {
              ...busy("cron-run", "1 active cron run"),
              writeCustody: [{ phase: "backup", count: 1 }],
            };
    const f = fixture({
      observations: [observation],
      ...(scenario === "published resident" ? { resident: { pid: 42 } } : {}),
    });
    if (scenario === "expired observation") {
      failLaterObservations();
    }
    const timeoutMs = scenario === "admitted work" ? undefined : f.params.timeoutMs;
    const running = f.run({ timeoutMs });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(timeoutMs ?? 30_000);
    await expect(running).resolves.toBe("stopped");
    expect(f.warn).toHaveBeenCalledOnce();
    expect(f.warn).toHaveBeenCalledWith(
      expect.stringMatching(
        scenario === "admitted work"
          ? /25000ms.*1 active agent turn.*interrupted.*330s/
          : scenario === "published resident"
            ? /WARNING:.*budget unknown.*root-request=2, cron-run=3.*cannot distinguish migrations\/backups from ordinary work.*next Gateway starts with a 330s/
            : /cron-run=1.*Current lifecycle observation unavailable.*resident unavailable/,
      ),
    );
    expect(f.stop).toHaveBeenCalledOnce();
    expect(f.events.at(-1)).toBe("stop");
    expect(f.events.at(-2)).toMatch(/^warning:/);
  },
);

it.each(
  (["session-mutation", "backup"] as const).flatMap((phase) =>
    [false, true].map((immutable) => ({ phase, immutable })),
  ),
)(
  "refuses deadline custody in $phase and releases any held suspension with a full final RPC budget (immutable=$immutable)",
  async ({ phase, immutable }) => {
    const observe = immutable ? draining : busy;
    const f = fixture({
      observations: [
        phase === "session-mutation"
          ? observe(phase, `1 active ${phase} owner`)
          : { ...observe("root-request", "1 request"), writeCustody: [{ phase, count: 1 }] },
      ],
    });
    if (phase === "backup") {
      wrapCall(async (request, call) => {
        if (request.method === "gateway.suspend.prepare") {
          if ((request.timeoutMs ?? 0) < 2) {
            throw new Error("observation timed out during connection");
          }
          await delay(2);
        }
        return await call(request);
      });
    }
    const error = await f.outcome(immutable, phase === "backup" ? 100 : 0);
    expect(error).toBeInstanceOf(GatewayServiceStopUnsafeError);
    expect(error).toMatchObject({ message: expect.stringContaining(`owner phase ${phase} (1)`) });
    expect(f.stop).not.toHaveBeenCalled();
    expect(f.warn).not.toHaveBeenCalled();
    if (immutable) {
      expect(f.events.at(-1)).toBe("resume");
      expectResume();
    } else {
      // A busy package wait never took a lease, so nothing needs resuming.
      expect(f.events).not.toContain("resume");
    }
  },
);

it.each([
  { timeoutMs: undefined, drainMs: 30_000 },
  { timeoutMs: 60_000, drainMs: 30_000 },
  { timeoutMs: 200, drainMs: 200 },
])("leaves handoff grace with an update timeout of $timeoutMs", async ({ timeoutMs, drainMs }) => {
  const f = fixture({
    observations: [
      { ...draining("embedded-run", "1 active turn", 60_000), expiresAtMs: Date.now() + 45_000 },
    ],
  });
  const running = f.interrupt({ timeoutMs });
  await vi.advanceTimersByTimeAsync(drainMs - 1);
  expect(f.stop).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(f.events).toContain("handoff");
  await expect(running).resolves.toBe("stopped");
});

it("keeps the handoff transport open while late writes settle within the drain budget", async () => {
  const f = fixture({ observations: [{ ...ready(), expiresAtMs: Date.now() + 45_000 }] });
  wrapCall((request, call) => {
    if (request.method !== "gateway.suspend.handoff") {
      return call(request);
    }
    return new Promise((resolve, reject) => {
      const deadline = setTimeout(
        () => reject(new Error("transport deadline")),
        request.timeoutMs ?? undefined,
      );
      setTimeout(() => {
        clearTimeout(deadline);
        resolve(call(request));
      }, 20_000);
    });
  });
  const outcome = f.interrupt({ timeoutMs: undefined }).catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(await outcome).toBe("stopped");
  expect(f.events).toContain("handoff");
  expect(f.events).not.toContain("resume");
});

it.each([
  { stage: "status", delayMs: 5_000, timeoutMs: 1_000, elapsedMs: 6_000 },
  { stage: "gateway.suspend.prepare", delayMs: 8_000, timeoutMs: undefined, elapsedMs: 30_000 },
])(
  "anchors the drain to its lease after slow $stage",
  async ({ stage, delayMs, timeoutMs, elapsedMs }) => {
    const observation = draining("embedded-run", "1 active turn", 60_000);
    const f = fixture({ observations: [observation] });
    let prepared = false;
    let delayed = false;
    wrapCall(async (request, call) => {
      if (request.method === "gateway.suspend.prepare" && !prepared) {
        prepared = true;
        observation.expiresAtMs = Date.now() + 45_000;
      }
      if (request.method === stage && !delayed) {
        delayed = true;
        await delay(delayMs);
      }
      return await call(request);
    });
    const running = f.interrupt({ timeoutMs });
    await vi.advanceTimersByTimeAsync(elapsedMs - 1);
    expect(f.stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.events).toContain("handoff");
    await expect(running).resolves.toBe("stopped");
  },
);

it.each(["expired", "replaced"] as const)(
  "does not reacquire or stop after its suspension is %s",
  async (reason) => {
    const initial = {
      ...draining("embedded-run", "1 active turn"),
      expiresAtMs: Date.now() + 45_000,
    };
    const f = fixture({
      observations: [initial, { ...ready(), suspensionId: "replacement-suspension" }],
    });
    const outcome = f.interrupt().catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    if (reason === "expired") {
      vi.setSystemTime(Date.now() + 45_000);
    }
    await vi.advanceTimersByTimeAsync(100);
    expect(await outcome).toBeInstanceOf(GatewayServiceStopUnsafeError);
    expect(f.stop).not.toHaveBeenCalled();
    expect(f.events).not.toContain("handoff");
    expect(f.events.filter((event) => event.startsWith("observe:"))).toHaveLength(
      reason === "expired" ? 1 : 2,
    );
    expectResume();
  },
);

it.each(["busy", "expired", "unknown-custody", "held-custody", "unavailable"] as const)(
  "refuses immutable interruption with a %s lifecycle observation",
  async (reason) => {
    const observed = draining("embedded-run", "1 active turn");
    const observation: GatewaySuspendPrepareResult =
      reason === "busy"
        ? {
            status: "busy",
            reason: "gateway-draining",
            retryAfterMs: 100,
            activeCount: 1,
            blockers: [],
            writeCustody: [],
          }
        : {
            ...observed,
            ...(reason === "expired" ? { expiresAtMs: Date.now() - 1 } : {}),
            ...(reason === "unknown-custody" ? { writeCustody: undefined } : {}),
            ...(reason === "held-custody" ? { writeCustody: [{ phase: "backup", count: 1 }] } : {}),
          };
    const f = fixture({ observations: [observation] });
    if (reason === "unavailable") {
      failLaterObservations();
    }
    expect(await f.outcome()).toBeInstanceOf(GatewayServiceStopUnsafeError);
    expect(f.stop).not.toHaveBeenCalled();
    expect(f.events).not.toContain("handoff");
    expect(f.events.includes("resume")).toBe(reason !== "busy");
  },
);

it.each(["refused", "legacy", "foreign", "mismatched-expiry", "stop-failed"] as const)(
  "releases its reversible suspension when native handoff is %s",
  async (failure) => {
    const f = fixture({ observations: [draining("embedded-run", "1 active turn")] });
    wrapCall(async (request, call) => {
      if (request.method === "gateway.suspend.handoff") {
        if (failure === "refused") {
          throw new Error("handoff refused");
        }
        if (failure === "legacy" || failure === "foreign" || failure === "mismatched-expiry") {
          return {
            status: failure === "legacy" ? "armed" : "committed",
            suspensionId: failure === "foreign" ? "foreign" : "resident-suspension",
            expiresAtMs: failure === "mismatched-expiry" ? Date.now() - 1 : Date.now() + 120_000,
          };
        }
      }
      return await call(request);
    });
    if (failure === "stop-failed") {
      f.stop.mockRejectedValue(new Error("native stop failed"));
    }
    expect(await f.outcome()).toBeInstanceOf(Error);
    expect(f.stop).toHaveBeenCalledOnce();
    expect(f.events).not.toContain("stop");
    expect(f.events.at(-1)).toBe("resume");
  },
);

it("does not retry a failed native stop and resumes its suspension", async () => {
  const f = fixture({ resident: { pid: 42, shutdownBudget: { timeoutMs: 325_000 } } });
  const failure = new Error("native stop failed");
  f.stop.mockRejectedValue(failure);
  await expect(withGatewayMaintenanceDrain(f.params, f.stop)).rejects.toBe(failure);
  expect(f.stop).toHaveBeenCalledOnce();
  expect(f.events.filter((event) => event === "resume")).toHaveLength(1);
});

it("warns when resume fails without replacing the native stop error", async () => {
  const f = fixture();
  const failure = new Error("native stop failed");
  f.stop.mockRejectedValue(failure);
  wrapCall(async (request, call) => {
    if (request.method === "gateway.suspend.resume") {
      throw new Error("resume transport failed");
    }
    return await call(request);
  });
  await expect(f.run()).rejects.toBe(failure);
  expect(f.warn).toHaveBeenCalledWith(
    expect.stringMatching(
      /resident-suspension.*resume transport failed.*the Gateway reopens admission automatically when the drain lease expires/,
    ),
  );
});

it.each(["authority", "boot"] as const)(
  "refuses a changed %s while observing the resident",
  async (change) => {
    const f = fixture(
      change === "authority"
        ? { afterObservation: () => f.loseAuthority() }
        : { bootId: (method) => (method === "status" ? "resident" : "replacement") },
    );
    await expect(f.run()).rejects.toThrow(
      change === "authority" ? "service operation authority lost" : "Gateway process changed",
    );
    expect(f.events).toEqual(change === "authority" ? ["status", "observe:ready"] : ["status"]);
    expect(f.stop).not.toHaveBeenCalled();
  },
);

// The resident launcher (release installs, and runtime recovery of a Gateway whose
// Node fails admission) is systemd's main process; its child serves (#202954).
// When no listener names its process (no lsof or ss, or ss cannot see the owner),
// the kernel parent of the reporting process still binds it to the service.
const unattributedPort: PortUsage = {
  port: 18789,
  status: "busy",
  listeners: [],
  hints: [
    "Port is in use but process details are unavailable (install lsof or run as an admin user).",
  ],
  errors: ["spawn lsof ENOENT", "spawn ss ENOENT"],
};
it.each([
  { port: portUsage("busy", [{ pid: 43, ppid: 42 }]), parent: null, explicit: false, stops: true },
  { port: portUsage("busy", [{ pid: 43, ppid: 42 }]), parent: null, explicit: true, stops: true },
  { port: portUsage("busy", [{ pid: 43, ppid: 7 }]), parent: null, explicit: false, stops: false },
  { port: portUsage("busy", [{ pid: 44, ppid: 42 }]), parent: null, explicit: false, stops: false },
  // Attributed listener evidence is not overridden by the kernel parent.
  { port: portUsage("busy", [{ pid: 44, ppid: 42 }]), parent: 42, explicit: false, stops: false },
  { port: unattributedPort, parent: 42, explicit: false, stops: true },
  { port: unattributedPort, parent: 42, explicit: true, stops: true },
  { port: unattributedPort, parent: 7, explicit: false, stops: false },
  { port: unattributedPort, parent: 7, explicit: true, stops: false },
  { port: unattributedPort, parent: null, explicit: false, stops: false },
  // ss lists the socket but cannot name its owner (another account's process).
  {
    port: portUsage("busy", [{ address: "127.0.0.1:18789" }]),
    parent: 42,
    explicit: false,
    stops: true,
  },
  {
    port: portUsage("busy", [{ address: "127.0.0.1:18789" }, { pid: 44, ppid: 42 }]),
    parent: 42,
    explicit: false,
    stops: false,
  },
])(
  "drains resident 43 under launcher 42: listeners $port.listeners, kernel parent $parent (explicit=$explicit, stops=$stops)",
  async ({ port, parent, explicit, stops }) => {
    const f = fixture({ resident: { pid: 43 } });
    mocks.portUsage.mockResolvedValue(port);
    mocks.processStat.mockImplementation((pid: number) =>
      pid === 43 && parent !== null ? { parentPid: parent, startedAt: 1 } : null,
    );
    const running = explicit ? f.interrupt() : f.run();
    if (stops) {
      await expect(running).resolves.toBe("stopped");
      // Immutable activation drains behind its handoff; package updates wait for idle.
      expect(mocks.call).toHaveBeenCalledWith(
        expect.objectContaining({
          method: "gateway.suspend.prepare",
          params: expect.objectContaining({ drain: explicit }),
        }),
      );
      expect(f.events).toEqual(
        explicit
          ? ["status", "observe:ready", "handoff", "stop"]
          : ["status", "observe:ready", "stop"],
      );
      return;
    }
    await expect(running).rejects.toThrow(
      explicit ? "the resident process identity could not be verified" : "Gateway process changed",
    );
    expect(f.stop).not.toHaveBeenCalled();
  },
);

const juneStaleConnection = "gateway closed (1011): gateway message handler unavailable";
const legacyResident = { pid: 42, state: "alive", path: "/tmp/openclaw-fixture/gateway.lock" };

async function expectNormalDeadline(f: ReturnType<typeof fixture>) {
  const running = f.run();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.stop).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(f.params.timeoutMs);
  await expect(running).resolves.toBe("stopped");
  expect(f.warn).toHaveBeenCalledWith(expect.stringContaining("drain deadline reached"));
}

function staleConnectionError(message: string) {
  return message === juneStaleConnection
    ? createGatewayCloseTransportError({
        code: 1011,
        reason: "gateway message handler unavailable",
        connectionDetails: {
          url: "ws://127.0.0.1:18789",
          urlSource: "local loopback",
          message: "Gateway target: ws://127.0.0.1:18789",
        },
        requestDispatched: false,
      })
    : new Error(message);
}

it.each(
  (["before", "during"] as const).flatMap((phase) =>
    [GATEWAY_STALE_INSTALL_CLOSE_REASON, juneStaleConnection].map((reason) => ({ phase, reason })),
  ),
)("stops an identified resident replaced $phase the drain: $reason", async ({ phase, reason }) => {
  const f = fixture(
    phase === "during" ? { observations: [busy("embedded-run", "1 active agent turn")] } : {},
  );
  mocks.legacyLock.mockResolvedValue(legacyResident);
  let calls = 0;
  wrapCall(async (request, call) => {
    if (phase === "before" || (request.method === "gateway.suspend.prepare" && ++calls > 1)) {
      throw staleConnectionError(reason);
    }
    return call(request);
  });
  const running = f.run({ timeoutMs: phase === "before" ? undefined : f.params.timeoutMs });
  await vi.advanceTimersByTimeAsync(0);
  if (phase === "during") {
    expect(f.events).toEqual(["status", "observe:busy"]);
    await vi.advanceTimersByTimeAsync(100);
  }
  expect(f.stop).toHaveBeenCalledOnce();
  await expect(running).resolves.toBe("stopped");
  const warning = expect.stringMatching(new RegExp(`^warning:.*replaced ${phase} this stop`));
  expect(f.events.at(-1)).toBe("stop");
  expect(f.events.at(-2)).toEqual(warning);
  if (phase === "before") {
    expect(f.events).toEqual([warning, "stop"]);
    if (reason === GATEWAY_STALE_INSTALL_CLOSE_REASON) {
      expect(mocks.legacyLock).not.toHaveBeenCalled();
      expect(mocks.portUsage).not.toHaveBeenCalled();
    }
  }
});

it.each<{
  name: string;
  legacy?: typeof legacyResident;
  usage?: PortUsage;
}>([
  { name: "absent lock" },
  { name: "unverified lock", legacy: { ...legacyResident, state: "unknown" } },
  { name: "different lock PID", legacy: { ...legacyResident, pid: 43 } },
  {
    name: "unknown port",
    legacy: legacyResident,
    usage: portUsage("unknown", []),
  },
  {
    name: "unattributed listener",
    legacy: legacyResident,
    usage: portUsage("busy", [{}]),
  },
  {
    name: "mixed listeners",
    legacy: legacyResident,
    usage: portUsage("busy", [{ pid: 42 }, { pid: 43 }]),
  },
])(
  "keeps the June deadline without owned listener attribution: $name",
  async ({ legacy, usage }) => {
    const f = fixture();
    mocks.legacyLock.mockResolvedValue(legacy);
    if (usage) {
      mocks.portUsage.mockResolvedValue(usage);
    }
    mocks.call.mockRejectedValue(staleConnectionError(juneStaleConnection));
    await expectNormalDeadline(f);
  },
);

it.each(["plain error", "protocol response", "extended close reason"])(
  "does not shorten the June deadline for a %s lookalike",
  async (kind) => {
    const f = fixture();
    mocks.legacyLock.mockResolvedValue(legacyResident);
    let error: Error;
    if (kind === "protocol response") {
      const response = new GatewayProtocolRequestError({
        code: "UNAVAILABLE",
        message: juneStaleConnection,
      });
      retainGatewayResponsePayload(response, undefined);
      error = response;
    } else if (kind === "extended close reason") {
      error = createGatewayCloseTransportError({
        code: 1011,
        reason: "gateway message handler unavailable\nfor a different reason",
        connectionDetails: {
          url: "ws://127.0.0.1:18789",
          urlSource: "local loopback",
          message: "Gateway target: ws://127.0.0.1:18789",
        },
        requestDispatched: false,
      });
    } else {
      error = new Error(juneStaleConnection);
    }
    mocks.call.mockRejectedValue(error);
    await expectNormalDeadline(f);
    expect(mocks.legacyLock).not.toHaveBeenCalled();
  },
);

it.each([
  { phase: "listener", change: "listener" },
  { phase: "listener", change: "authority" },
  { phase: "lock", change: "lock" },
  { phase: "lock", change: "native PID" },
  { phase: "lock", change: "authority" },
])(
  "does not stop when $change changes during June $phase revalidation",
  async ({ phase, change }) => {
    const f = fixture();
    mocks.call.mockRejectedValue(staleConnectionError(juneStaleConnection));
    mocks.legacyLock.mockResolvedValue(legacyResident);
    if (phase === "listener") {
      mocks.portUsage.mockResolvedValueOnce(portUsage()).mockImplementationOnce(async () => {
        if (change === "authority") {
          f.loseAuthority();
        }
        return portUsage("busy", [{ pid: 43 }]);
      });
    } else {
      mocks.legacyLock.mockResolvedValueOnce(legacyResident).mockImplementationOnce(async () => {
        if (change === "lock") {
          return undefined;
        }
        if (change === "native PID") {
          f.params.state.runtime = { status: "running", pid: 43 };
        } else {
          f.loseAuthority();
        }
        return legacyResident;
      });
    }
    await expect(f.run()).rejects.toThrow(
      change === "authority"
        ? "service operation authority lost"
        : phase === "listener"
          ? "Legacy Gateway listener changed"
          : "Legacy Gateway identity changed",
    );
    expect(f.stop).not.toHaveBeenCalled();
  },
);
