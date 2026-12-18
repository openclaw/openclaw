import os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as hostMemory from "../infra/host-memory.js";
import { enqueueCommandInLane } from "../process/command-queue.js";
import {
  getActiveGatewayRootWorkCount,
  resetGatewayWorkAdmission,
  tryBeginGatewaySuspendAdmission,
} from "../process/gateway-work-admission.js";
import * as execCgroup from "../process/linux-exec-cgroup.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { mockProcessPlatform } from "../test-utils/vitest-spies.js";
import { GatewayConnectionWork } from "./server-connection-work.js";
import {
  LEAN_POST_READY_FIRST_CHECK_MS,
  schedulePostReadyWorkRelease,
} from "./server-post-ready-release.js";
import {
  createLog,
  createTestCronState,
  createMaintenanceHandles,
  createPostReadyMaintenanceScheduleParams,
  resetRuntimeServiceMocks,
  runtimeServiceMocks,
} from "./server-runtime-services.test-harness.js";

// mock-isolation: Scheduler tests must not start channel or transcript repair lifetimes.
vi.mock("./server-startup-plugins.js", () => ({
  runGatewayPostReadyStartupMaintenance: vi.fn(async () => {}),
}));

const { scheduleGatewayPostReadyMaintenance } = await import("./server-runtime-services.js");

beforeEach(() => {
  vi.spyOn(os, "freemem").mockReturnValue(1024 ** 3);
  vi.spyOn(os, "totalmem").mockReturnValue(1024 ** 3);
  resetGatewayWorkAdmission();
  resetRuntimeServiceMocks();
});
afterEach(() => {
  vi.restoreAllMocks();
  resetGatewayWorkAdmission();
});

describe("post-ready maintenance scheduling", () => {
  it("waits for post-ready work before admitting maintenance, so lean releases when idle", async () => {
    const clock = createGatewaySchedulerClock();
    const scheduler = createTestGatewayScheduler(clock.clock);
    const gate = createDeferredCore();
    const start = vi.fn(async () => {});
    const startMaintenance = vi.fn(async () => null);
    try {
      scheduleGatewayPostReadyMaintenance(
        createPostReadyMaintenanceScheduleParams({
          scheduler,
          waitForPostReadyWork: () => gate.promise,
          startMaintenance,
          cronState: createTestCronState({ start }),
        }),
      );
      const maintenanceWake = clock.advanceBy(1);
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(getActiveGatewayRootWorkCount()).toBe(0);
      const release = vi.fn(gate.resolve);
      schedulePostReadyWorkRelease({
        scheduler,
        profile: "lean",
        release,
        isClosing: () => false,
      });
      await clock.advanceBy(LEAN_POST_READY_FIRST_CHECK_MS);
      expect(release).toHaveBeenCalledOnce();
      await maintenanceWake;
      expect(startMaintenance).not.toHaveBeenCalled();
      await clock.advanceBy(1);
      await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
      expect(startMaintenance).toHaveBeenCalledOnce();
    } finally {
      gate.resolve();
      await scheduler.stop();
    }
  });

  it("sweeps exec cgroups after admission, repeats at idle cadence, and stops watches on close", async () => {
    const platform = mockProcessPlatform("linux");
    const sweep = vi.spyOn(execCgroup, "sweepAgentExecCgroups").mockResolvedValue();
    const startCleanup = vi.spyOn(execCgroup, "startAgentExecCgroupCleanup");
    const ready = createDeferredCore();
    const clock = createGatewaySchedulerClock();
    const scheduler = createTestGatewayScheduler(clock.clock);
    scheduleGatewayPostReadyMaintenance(
      createPostReadyMaintenanceScheduleParams({
        scheduler,
        waitForPostReadyWork: () => ready.promise,
      }),
    );
    const pending = clock.advanceBy(1);
    try {
      expect(sweep).not.toHaveBeenCalled();
      ready.resolve();
      await pending;
      await clock.advanceBy(1);
      expect(sweep).not.toHaveBeenCalled();
      await clock.advanceBy(1_000);
      expect(sweep).toHaveBeenCalledOnce();
      await clock.advanceBy(1_000);
      await clock.advanceBy(15 * 60 * 1000);
      expect(sweep).toHaveBeenCalledTimes(2);
      await scheduler.stop();
      expect(startCleanup.mock.calls[0]![0].aborted).toBe(true);
      await clock.advanceBy(15 * 60 * 1000);
      expect(sweep).toHaveBeenCalledTimes(2);
    } finally {
      ready.resolve();
      await scheduler.stop();
      sweep.mockRestore();
      startCleanup.mockRestore();
      platform.mockRestore();
    }
  });

  it("runs optional maintenance with an unbounded process memory limit", async () => {
    const constrainedMemory = vi.spyOn(process, "constrainedMemory").mockReturnValue(2 ** 64);
    const availableMemory = vi.spyOn(process, "availableMemory").mockReturnValue(128 * 1024 ** 2);
    const clock = createGatewaySchedulerClock();
    const scheduler = createTestGatewayScheduler(clock.clock);
    const { runGatewayPostReadyStartupMaintenance } = await import("./server-startup-plugins.js");
    vi.mocked(runGatewayPostReadyStartupMaintenance).mockClear();
    scheduleGatewayPostReadyMaintenance(createPostReadyMaintenanceScheduleParams({ scheduler }));
    try {
      await Promise.resolve();
      await clock.advanceBy(1);
      await clock.advanceBy(1_000);
      await clock.advanceBy(1_000);
      expect(runGatewayPostReadyStartupMaintenance).toHaveBeenCalledOnce();
    } finally {
      await scheduler.stop();
      availableMemory.mockRestore();
      constrainedMemory.mockRestore();
    }
  });

  it.each(["recovery", "memory pressure"])("defers optional work during %s", async (cause) => {
    const platform = mockProcessPlatform("linux");
    const sweep = vi.spyOn(execCgroup, "sweepAgentExecCgroups").mockResolvedValue();
    const lowMemory = vi
      .spyOn(hostMemory, "isMemoryPressureHigh")
      .mockReturnValue(cause === "memory pressure");
    const clock = createGatewaySchedulerClock();
    const scheduler = createTestGatewayScheduler(clock.clock);
    const ready = createDeferredCore();
    const finishRecovery = createDeferredCore();
    let recovery: Promise<void> | undefined;
    const startMaintenance = vi.fn(async () => null);
    const cron = { start: vi.fn(async () => undefined) };
    const { runGatewayPostReadyStartupMaintenance } = await import("./server-startup-plugins.js");
    const facts = vi.fn();
    vi.mocked(runGatewayPostReadyStartupMaintenance).mockClear();
    scheduleGatewayPostReadyMaintenance(
      createPostReadyMaintenanceScheduleParams({
        scheduler,
        waitForPostReadyWork: () => ready.promise,
        scheduleSessionFactsBackfill: facts,
        startMaintenance,
        cronState: createTestCronState(cron),
      }),
    );
    try {
      const pending = clock.advanceBy(1);
      await Promise.resolve();
      if (cause === "recovery") {
        recovery = enqueueCommandInLane("background", () => finishRecovery.promise);
      }
      ready.resolve();
      await pending;
      await clock.advanceBy(1);
      expect(runGatewayPostReadyStartupMaintenance).not.toHaveBeenCalled();
      expect(facts).toHaveBeenCalledOnce();
      expect(runtimeServiceMocks.warmGatewayDatabasePageCache).not.toHaveBeenCalled();
      expect(startMaintenance).toHaveBeenCalledOnce();
      expect(cron.start).toHaveBeenCalledOnce();
      await clock.advanceBy(1_000);
      expect(runGatewayPostReadyStartupMaintenance).not.toHaveBeenCalled();
      expect(sweep).toHaveBeenCalledTimes(cause === "memory pressure" ? 1 : 0);
      expect(runtimeServiceMocks.warmGatewayDatabasePageCache).not.toHaveBeenCalled();
      finishRecovery.resolve();
      await recovery;
      lowMemory.mockReturnValue(false);
      await clock.advanceBy(1_000);
      await clock.advanceBy(1_000);
      expect(runGatewayPostReadyStartupMaintenance).toHaveBeenCalledOnce();
      expect(facts).toHaveBeenCalledOnce();
      expect(cron.start).toHaveBeenCalledOnce();
    } finally {
      ready.resolve();
      finishRecovery.resolve();
      await recovery;
      await scheduler.stop();
      lowMemory.mockRestore();
      sweep.mockRestore();
      platform.mockRestore();
    }
  });

  it.skipIf(process.platform !== "linux")(
    "warms after readiness, repeats, and cancels with its Gateway",
    async () => {
      const clock = createGatewaySchedulerClock();
      const scheduler = createTestGatewayScheduler(clock.clock);
      const ready = createDeferredCore();
      const connectionWork = new GatewayConnectionWork();
      scheduleGatewayPostReadyMaintenance(
        createPostReadyMaintenanceScheduleParams({
          scheduler,
          signal: connectionWork.signal,
          isClosing: () => connectionWork.signal.aborted,
          waitForPostReadyWork: () => ready.promise,
        }),
      );
      const pending = clock.advanceBy(1);
      await Promise.resolve();
      expect(runtimeServiceMocks.warmGatewayDatabasePageCache).not.toHaveBeenCalled();
      ready.resolve();
      await pending;
      await clock.advanceBy(1);
      await clock.advanceBy(1_000);
      await clock.advanceBy(1_000);
      expect(runtimeServiceMocks.warmGatewayDatabasePageCache).toHaveBeenCalledTimes(1);
      await clock.advanceBy(15 * 60 * 1000);
      expect(runtimeServiceMocks.warmGatewayDatabasePageCache).toHaveBeenCalledTimes(2);
      connectionWork.beginClose();
      await scheduler.stop();
      await clock.advanceBy(15 * 60 * 1000);
      expect(runtimeServiceMocks.warmGatewayDatabasePageCache).toHaveBeenCalledTimes(2);
    },
  );

  it("starts cron and records memory when post-ready maintenance fails", async () => {
    const clock = createGatewaySchedulerClock();
    const scheduler = createTestGatewayScheduler(clock.clock);
    const cron = { start: vi.fn(async () => undefined) };
    const log = createLog();
    const recordPostReadyMemory = vi.fn();

    scheduleGatewayPostReadyMaintenance(
      createPostReadyMaintenanceScheduleParams({
        scheduler,
        startMaintenance: vi.fn(async () => {
          throw new Error("timers unavailable");
        }),
        cronState: createTestCronState(cron),
        log,
        recordPostReadyMemory,
      }),
    );
    await Promise.resolve();
    await clock.advanceBy(1);

    expect(log.warn).toHaveBeenCalledWith(
      "gateway post-ready maintenance startup failed: Error: timers unavailable",
    );
    expect(cron.start).toHaveBeenCalledTimes(1);
    expect(recordPostReadyMemory).toHaveBeenCalledTimes(1);
  });

  it("clears delayed maintenance handles when close starts during maintenance startup", async () => {
    const clock = createGatewaySchedulerClock();
    const scheduler = createTestGatewayScheduler(clock.clock);
    const connectionWork = new GatewayConnectionWork();
    const started = createDeferredCore();
    const pendingMaintenance = createDeferredCore<ReturnType<typeof createMaintenanceHandles>>();
    const startMaintenance = vi.fn(() => {
      started.resolve();
      return pendingMaintenance.promise;
    });
    const applyMaintenance = vi.fn();
    const cron = { start: vi.fn(async () => undefined) };
    const recordPostReadyMemory = vi.fn();

    scheduleGatewayPostReadyMaintenance(
      createPostReadyMaintenanceScheduleParams({
        scheduler,
        signal: connectionWork.signal,
        delayMs: 25,
        isClosing: () => connectionWork.signal.aborted,
        startMaintenance,
        applyMaintenance,
        cronState: createTestCronState(cron),
        recordPostReadyMemory,
      }),
    );

    await Promise.resolve();
    const pendingWake = clock.advanceBy(25);
    await started.promise;
    expect(startMaintenance).toHaveBeenCalledTimes(1);

    connectionWork.beginClose();
    let stopped = false;
    const stopping = scheduler.stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    const maintenance = createMaintenanceHandles();
    pendingMaintenance.resolve(maintenance);
    await pendingWake;
    await stopping;

    expect(applyMaintenance).not.toHaveBeenCalled();
    expect(maintenance.startMediaCleanup).not.toHaveBeenCalled();
    expect(maintenance.stopPeriodicTasks).toHaveBeenCalledTimes(1);
    expect(cron.start).not.toHaveBeenCalled();
    expect(recordPostReadyMemory).not.toHaveBeenCalled();
  });

  it("cancels unadmitted maintenance without reopening the suspension fence", async ({
    signal,
  }) => {
    const clock = createGatewaySchedulerClock();
    const scheduler = createTestGatewayScheduler(clock.clock);
    const connectionWork = new GatewayConnectionWork();
    const suspension = tryBeginGatewaySuspendAdmission(() => {});
    expect(suspension?.commit()).toBe(true);
    const release = () => suspension?.release();
    signal.addEventListener("abort", release, { once: true });
    const startMaintenance = vi.fn(async () => null);
    const log = createLog();
    scheduleGatewayPostReadyMaintenance(
      createPostReadyMaintenanceScheduleParams({
        scheduler,
        signal: connectionWork.signal,
        isClosing: () => connectionWork.signal.aborted,
        startMaintenance,
        log,
      }),
    );
    await Promise.resolve();
    const pendingWake = clock.advanceBy(1);
    try {
      expect(getActiveGatewayRootWorkCount()).toBe(0);
      scheduler.beginClose();
      connectionWork.beginClose();
      await scheduler.stop();
      await pendingWake;
      expect(startMaintenance).not.toHaveBeenCalled();
      expect(log.warn).not.toHaveBeenCalled();
    } finally {
      release();
      connectionWork.beginClose();
      await scheduler.stop();
      signal.removeEventListener("abort", release);
    }
  });
});
