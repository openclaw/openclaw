import { performance } from "node:perf_hooks";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createEnteredGate } from "../agents/entered-gate.test-support.js";
import { LegacyPluginSdkResourceHost } from "../plugins/legacy-sdk-resource-host.js";
import { runWithProcessCleanupBudget } from "../process/supervisor/cleanup-budget.js";
import { controllerTarget } from "../sessions/controller-core.test-support.js";
import { beginSessionEffect } from "../sessions/session-controller.lifecycle.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  collectGatewayProcessMemoryUsageMb,
  createGatewayRestartTraceHandoffEnv,
  finishGatewayRestartTrace,
  formatGatewayPendingCloseSteps,
  measureGatewayCloseStep,
  measureGatewayPeriodicMaintenanceChild,
  measureGatewayRestartTrace,
  recordGatewayRestartTraceSpan,
  startGatewayRestartTrace,
} from "./restart-trace.js";
import { createGatewayCloseEntrypoints } from "./server-lifecycle-close.js";
import { prepareGatewayRunShutdown } from "./server-run-shutdown.js";

const logInfo = vi.hoisted(() => vi.fn());
// mock-isolation: Capture diagnostics without opening the process-wide log destination.
vi.mock("../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({ info: logInfo, isEnabled: () => false }),
}));

describe("gateway shutdown diagnostics", () => {
  let clock = 0;
  const waits: Array<{ resolve: () => void; settled: Promise<void> }> = [];
  function wait(
    name: string,
    metrics?: Parameters<typeof measureGatewayCloseStep>[2],
    runtime = false,
  ) {
    const deferred = createDeferredCore();
    const settled = runtime
      ? measureGatewayRestartTrace(name, () => deferred.promise, metrics, true)
      : measureGatewayCloseStep(name, () => deferred.promise, metrics);
    const pending = { ...deferred, settled };
    waits.push(pending);
    return pending;
  }
  async function advance() {
    clock += 5_000;
    await vi.advanceTimersByTimeAsync(5_000);
  }
  beforeEach(() => {
    clock = 0;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    vi.stubEnv("OPENCLAW_GATEWAY_RESTART_TRACE", "0");
  });
  afterEach(async () => {
    for (const pending of waits) {
      pending.resolve();
    }
    await Promise.allSettled(waits.splice(0).map(({ settled }) => settled));
    finishGatewayRestartTrace("test.finish");
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    logInfo.mockClear();
  });

  it.each([false, true])("reports slow close steps once (trace=%s)", async (trace) => {
    vi.stubEnv("OPENCLAW_GATEWAY_RESTART_TRACE", trace ? "1" : "0");
    startGatewayRestartTrace("restart.signal.received");
    await measureGatewayCloseStep("restart.close.fast", () => {
      clock += 999;
    });
    await measureGatewayCloseStep("restart.close.slow", () => {
      clock += 1_000;
    });
    const messages = logInfo.mock.calls.map(([message]) => String(message));
    const completions = messages.filter(
      (line) => line.includes("restart.close.") && !line.includes(".begin "),
    );
    expect(completions).toEqual(
      trace
        ? [
            "restart trace: restart.close.fast 999.0ms total=999.0ms",
            "restart trace: restart.close.slow 1000.0ms total=1999.0ms",
          ]
        : ["shutdown step restart.close.slow settled after 1000ms"],
    );
    expect(formatGatewayPendingCloseSteps()).toBe("none");
  });

  it("retains concurrent same-name joins until each fulfills or rejects", async () => {
    const first = wait("restart.close.channels");
    clock = 100;
    const second = wait("restart.close.channels");
    clock = 250;
    expect(formatGatewayPendingCloseSteps()).toBe(
      "restart.close.channels=250ms, restart.close.channels=150ms",
    );
    first.resolve();
    await first.settled;
    expect(formatGatewayPendingCloseSteps()).toBe("restart.close.channels=150ms");
    const failure = new Error("channel teardown failed");
    const rejected = expect(second.settled).rejects.toBe(failure);
    second.reject(failure);
    await rejected;
    expect(formatGatewayPendingCloseSteps()).toBe("none");
  });

  it("reports live sub-waits every five seconds only while shutdown joins are pending", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const subWait = wait("worker-placement.reconcile.read", undefined, true);
    await advance();
    expect(logInfo).not.toHaveBeenCalled();
    expect(formatGatewayPendingCloseSteps()).toBe("none");

    const first = wait("shutdown.worker-placement");
    await advance();
    expect(logInfo).toHaveBeenLastCalledWith(
      "shutdown pending: count=2 worker-placement.reconcile.read=10000ms, shutdown.worker-placement=5000ms",
    );
    const second = wait("shutdown.worker-environments");
    first.resolve();
    await first.settled;
    await advance();
    expect(logInfo).toHaveBeenLastCalledWith(
      "shutdown pending: count=2 worker-placement.reconcile.read=15000ms, shutdown.worker-environments=5000ms",
    );

    second.resolve();
    await second.settled;
    logInfo.mockClear();
    await advance();
    expect(logInfo).not.toHaveBeenCalled();
    expect(formatGatewayPendingCloseSteps()).toBe("none");
    subWait.resolve();
    await subWait.settled;
    expect(logInfo).not.toHaveBeenCalled();
  });

  it("reports current retained custody while shutdown is pending", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const custody = { sources: 6, operations: 5, sourceWork: 5 };
    const closing = wait("restart.close.session-sources", () => custody);
    await advance();
    expect(logInfo).toHaveBeenLastCalledWith(
      "shutdown pending: count=1 restart.close.session-sources=5000ms sources=6.0 operations=5.0 sourceWork=5.0",
    );
    Object.assign(custody, { sources: 1, operations: 0, sourceWork: 1 });
    await advance();
    expect(logInfo).toHaveBeenLastCalledWith(
      "shutdown pending: count=1 restart.close.session-sources=10000ms sources=1.0 operations=0.0 sourceWork=1.0",
    );
    closing.resolve();
    await closing.settled;
    expect(formatGatewayPendingCloseSteps()).toBe("none");
  });

  it("reports every live maintenance child and effect groups after ten seconds", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const prefix = "restart.close.periodic-maintenance";
    for (let index = 0; index < 8; index++) {
      wait(`runtime-${index}`, undefined, true);
    }
    wait("restart.close.session-markers");
    await advance();
    expect(logInfo.mock.calls.some(([line]) => line.includes("pending details"))).toBe(false);
    function maintenanceChild(name: string) {
      const deferred = createDeferredCore();
      const settled = measureGatewayPeriodicMaintenanceChild(name, () => deferred.promise);
      const child = { ...deferred, settled };
      waits.push(child);
      return child;
    }
    const coldStorage = maintenanceChild("session-cold-storage");
    maintenanceChild("scheduler");
    const worktree = maintenanceChild("worktree");
    maintenanceChild("media-cleanup");
    const pending = createDeferredCore();
    const effects = [
      { producer: "reply-turn", operation: "reply-database-release", activeCallbacks: 1 },
    ];
    const settled = measureGatewayCloseStep(
      "restart.close.session-admissions",
      () => pending.promise,
      undefined,
      () => ({ effects }),
    );
    waits.push({ ...pending, settled });
    await advance();
    expect(logInfo).toHaveBeenCalledWith(
      `shutdown pending details: ${prefix} {"children":["session-cold-storage","scheduler","worktree","media-cleanup"]}`,
    );
    expect(logInfo).toHaveBeenCalledWith(
      `shutdown pending details: restart.close.session-admissions ${JSON.stringify({ effects })}`,
    );
    coldStorage.resolve();
    worktree.resolve();
    await Promise.all([coldStorage.settled, worktree.settled]);
    await advance();
    expect(logInfo).toHaveBeenCalledWith(
      `shutdown pending details: ${prefix} {"children":["scheduler","media-cleanup"]}`,
    );
  });

  it("traces maintenance settlement when draining starts before the restart trace", async () => {
    vi.stubEnv("OPENCLAW_GATEWAY_RESTART_TRACE", "1");
    const coldStorage = wait(
      "restart.close.periodic-maintenance.session-cold-storage",
      undefined,
      true,
    );
    clock = 10;
    startGatewayRestartTrace("restart.signal.received");
    clock = 50;
    coldStorage.resolve();
    await coldStorage.settled;
    expect(logInfo).toHaveBeenCalledWith(
      "restart trace: restart.close.periodic-maintenance.session-cold-storage 50.0ms total=40.0ms",
    );
  });

  it("reports captured effects at ten seconds while restart markers are pending", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const resolveGatewayContext = () => undefined;
    const effect = await beginSessionEffect({
      target: controllerTarget("pending-restart.sqlite", "agent:main:pending-restart"),
      resolveGatewayContext,
      producer: "reply-turn",
      inspectAwaitedOperation: () => "reply-database-release",
      isSettling: () => true,
    });
    const writingGate = createEnteredGate();
    const prepared = runWithProcessCleanupBudget({ deadline: 60_000, warn: vi.fn() }, () =>
      prepareGatewayRunShutdown({
        resolveGatewayContext,
        warnings: [],
        persistRunningSessionsForRestart: () => {
          return writingGate.hold();
        },
      }),
    );
    try {
      await writingGate.entered;
      await advance();
      expect(logInfo.mock.calls.some(([line]) => line.includes("pending details"))).toBe(false);
      await advance();
      expect(logInfo).toHaveBeenCalledWith(
        'shutdown pending details: restart.close.session-abort {"effects":[{"producer":"reply-turn","operation":"reply-database-release","activeCallbacks":0,"effects":1,"settling":1,"releaseRequested":0}]}',
      );
    } finally {
      effect.release();
      writingGate.release();
      await (
        await prepared
      ).released;
    }
  });

  it("keeps the ten-second report on schedule across successive Gateway close phases", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { runClose } = createGatewayCloseEntrypoints(
      new LegacyPluginSdkResourceHost(),
      async () => async () => {},
      async () => {},
    );
    const markers = createDeferredCore();
    const admissions = createDeferredCore();
    const joining = createDeferredCore();
    const closing = runClose(async () => {
      await measureGatewayCloseStep("restart.close.session-abort", () => markers.promise);
      joining.resolve();
      await measureGatewayCloseStep(
        "restart.close.session-admissions",
        () => admissions.promise,
        undefined,
        () => ({ effects: [] }),
      );
    });
    try {
      await advance();
      markers.resolve();
      await joining.promise;
      await advance();
      expect(logInfo).toHaveBeenCalledWith(
        'shutdown pending details: restart.close.session-admissions {"effects":[]}',
      );
    } finally {
      markers.resolve();
      admissions.resolve();
      await closing;
    }
  });

  it("keeps the parent ready duration when recording child spans", () => {
    vi.stubEnv("OPENCLAW_GATEWAY_RESTART_TRACE", "1");
    startGatewayRestartTrace("restart.signal.received");
    clock = 20;
    recordGatewayRestartTraceSpan("restart.ready.runtime.post-attach", 12, 40, [
      ["eventLoopMax", "1.0ms"],
    ]);
    clock = 40;
    finishGatewayRestartTrace("restart.ready");
    expect(logInfo.mock.calls.map(([message]) => String(message))).toEqual(
      expect.arrayContaining([
        "restart trace: restart.ready.runtime.post-attach 12.0ms total=40.0ms eventLoopMax=1.0ms",
        "restart trace: restart.ready 40.0ms total=40.0ms",
      ]),
    );
  });

  it("bounds pending diagnostics and keeps step names on one line", () => {
    for (let index = 0; index < 10; index++) {
      wait(`restart.close.${index}\n${"x".repeat(200)}`);
    }
    clock = 1_234;
    const summary = formatGatewayPendingCloseSteps();
    expect(summary).toContain("restart.close.0_");
    expect(summary).not.toContain("\n");
    expect(summary).not.toContain("x".repeat(121));
    expect(summary).toContain("=1234ms");
    expect(summary).toMatch(/, \+2 more$/u);
    expect(summary.length).toBeLessThan(1_200);
  });
});

describe("gateway restart trace handoff", () => {
  it("keeps timing for slow but valid drains", () => {
    const startedAt = Date.now() - 305_000;
    const lastAt = startedAt + 300_000;

    expect(createGatewayRestartTraceHandoffEnv({ startedAt, lastAt })).toStrictEqual({
      OPENCLAW_GATEWAY_RESTART_TRACE_STARTED_AT_MS: String(startedAt),
      OPENCLAW_GATEWAY_RESTART_TRACE_LAST_AT_MS: String(lastAt),
    });
  });

  it("counts active timer resources", () => {
    const timer = setTimeout(() => {}, 10_000);
    onTestFinished(() => clearTimeout(timer));
    const metrics = Object.fromEntries(collectGatewayProcessMemoryUsageMb());
    expect(metrics.activeTimersCount).toBeGreaterThanOrEqual(1);
  });
});
