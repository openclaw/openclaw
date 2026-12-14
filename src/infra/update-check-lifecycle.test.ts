import { describe, expect, it, vi } from "vitest";
import { trackAsyncWork } from "../shared/async-work-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { createGatewayUpdateLifecycle } from "./update-check-lifecycle.js";
import { createDevGitStatus } from "./update-startup-git.test-support.js";

const schedulerLog = vi.hoisted(() => ({ debug: vi.fn(), trace: vi.fn(), error: vi.fn() }));
vi.mock("../logging/subsystem.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../logging/subsystem.js")>()),
  createSubsystemLogger: () => schedulerLog,
}));

describe("Gateway update lifecycle", () => {
  it.each([false, true])("reports scheduled failures unless closing, aborted=%s", async (abort) => {
    schedulerLog.error.mockClear();
    const time = createGatewaySchedulerClock();
    const scheduler = createTestGatewayScheduler(time.clock);
    const lifecycle = createGatewayUpdateLifecycle(scheduler);
    lifecycle.schedule("update.check", async () => {
      if (abort) {
        scheduler.beginClose();
      }
      throw new Error("synthetic update task failure");
    });
    try {
      await time.wake();
      const failure = /^update\.check failed: Error: synthetic update task failure\b/u;
      expect(schedulerLog.error.mock.calls).toEqual(
        abort ? [] : [[expect.stringMatching(failure)]],
      );
      expect(scheduler.nextWakeAtMs).toBeNull();
    } finally {
      await Promise.all([lifecycle.stop(), scheduler.stop()]);
    }
  });

  it.each(["scheduled", "manual"] as const)(
    "fences %s discovery at Gateway close and joins its admitted work",
    async (entry) => {
      const time = createGatewaySchedulerClock();
      const scheduler = createTestGatewayScheduler(time.clock);
      const lifecycle = createGatewayUpdateLifecycle(scheduler);
      const entered = createDeferredCore<AbortSignal>();
      const release = createDeferredCore<number>();
      const returned = createDeferredCore();
      const tail = createDeferredCore();
      const lateWork = vi.fn(async () => undefined);
      const stopped = vi.fn();
      const work = async (signal: AbortSignal) => {
        entered.resolve(signal);
        void trackAsyncWork(() => tail.promise);
        const nextDelay = await release.promise;
        returned.resolve();
        return nextDelay;
      };
      let running: Promise<unknown> | void;
      if (entry === "scheduled") {
        lifecycle.schedule("update.check", () => work(lifecycle.signal));
        running = time.wake();
      } else {
        running = lifecycle.run(work);
      }
      try {
        const signal = await entered.promise;
        scheduler.beginClose();
        expect(signal.aborted).toBe(true);
        await expect(lifecycle.run(lateWork)).rejects.toThrow();
        expect(lateWork).not.toHaveBeenCalled();

        const stopping = lifecycle.stop().then(stopped);
        release.resolve(100);
        await returned.promise;
        expect(stopped).not.toHaveBeenCalled();
        tail.resolve();
        await Promise.all([running, stopping]);
        expect(stopped).toHaveBeenCalledOnce();
        expect(scheduler.nextWakeAtMs).toBeNull();
      } finally {
        release.resolve(100);
        tail.resolve();
        await Promise.all([running, lifecycle.stop(), scheduler.stop()]);
      }
    },
  );
});

it.each([false, true])("reuses only healthy initialization (Git error=%s)", async (failed) => {
  const scheduler = createTestGatewayScheduler();
  const lifecycle = createGatewayUpdateLifecycle(scheduler);
  const healthy = {
    root: "/fixture",
    status: createDevGitStatus({ fetchOk: false }),
    installReceipt: null,
  };
  const first = failed
    ? {
        ...healthy,
        status: {
          ...healthy.status,
          git: {
            ...healthy.status.git,
            identityKnown: true as const,
            error: "metadata unavailable",
          },
        },
      }
    : healthy;
  const resolve = vi
    .spyOn(await import("./update-install-status.js"), "resolveStartupInstallStatus")
    .mockResolvedValueOnce(first)
    .mockResolvedValue(healthy);
  try {
    expect(await lifecycle.initialize()).toBe(first);
    await Promise.resolve();
    expect(await lifecycle.initialize()).toBe(healthy);
    expect(resolve).toHaveBeenCalledTimes(failed ? 2 : 1);
  } finally {
    await lifecycle.stop();
    await scheduler.stop();
    resolve.mockRestore();
  }
});
