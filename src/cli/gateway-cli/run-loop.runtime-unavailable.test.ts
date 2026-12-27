import { randomUUID } from "node:crypto";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { readGatewayServiceState } from "../../daemon/service-state.js";
import {
  classifyChildRuntimeFailure,
  readChildRuntimeViability,
} from "../../infra/child-runtime-viability.js";
import type { GatewayRuntimeRecoveryResult } from "../../infra/gateway-native-worker-recovery.js";
import { inspectors } from "../../infra/gateway-suspend-coordinator.test-support.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { resolveTestNodeExecPath } from "../../test-utils/node-process.js";
import { gatewayWorkAdmissionActual, runLoopFixture as f } from "./run-loop-mocks.test-support.js";
import {
  createLifecycleGate,
  createSignaledStart,
  withLifecycleClock,
} from "./run-loop.test-support.js";

// mock-isolation: Runtime recovery must inspect fixture service state, never the host service.
vi.mock("../../daemon/service-state.js", () => ({ readGatewayServiceState: vi.fn() }));
// mock-isolation: The fixture's systemd capability is independent of the host native addon.
vi.mock("@openclaw/proc-safe/systemd", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openclaw/proc-safe/systemd")>()),
  isSupported: () => true,
}));

const originalExecPath = process.execPath;
const serviceNodeExecPath = resolveTestNodeExecPath();
afterEach(() => {
  process.execPath = originalExecPath;
  f.consumeGatewayRestartAuthorization.mockReset();
  f.markGatewayRestartHandled.mockReset();
  f.requestGatewayRestartWithSignalAdmission.mockReset().mockReturnValue({ status: "emitted" });
});

function mockRunningService() {
  process.env.OPENCLAW_SYSTEMD_UNIT = "openclaw-fixture.service";
  vi.mocked(readGatewayServiceState).mockResolvedValue({
    installed: true,
    loadState: { status: "loaded" },
    running: true,
    env: {},
    command: { programArguments: [serviceNodeExecPath, "/fixture/openclaw.mjs", "gateway", "run"] },
  });
}

function diagnose() {
  // Each loop owns a distinct retained executable; its replacement remains a real Node.
  process.execPath = `/fixture/unavailable-${randomUUID()}/node`;
  classifyChildRuntimeFailure({ stderr: "dyld[123]: Library not loaded: /fixture/libnode.dylib" });
}

it("closes admission before handing runtime recovery to the supervisor", async () => {
  mockRunningService();
  f.restartGatewayProcessWithFreshPid.mockReturnValue({ mode: "supervised" });
  await f.withRunningGateway(async ({ captureSignal, close, start, exited, loopPromise }) => {
    close.mockImplementationOnce(async () => {
      expect(gatewayWorkAdmissionActual.isGatewayWorkAdmissionClosed()).toBe(true);
    });
    f.requestGatewayRestartWithSignalAdmission.mockImplementation((reason) => {
      f.peekGatewayRestartReason.mockReturnValue(reason);
      captureSignal("SIGUSR2")();
      return { status: "emitted" };
    });
    try {
      diagnose();
      await expect(exited).resolves.toBe(0);
      expect(f.requestGatewayRestartWithSignalAdmission).toHaveBeenCalledExactlyOnceWith(
        "gateway.runtime-unavailable",
      );
      expect(close).toHaveBeenCalledOnce();
      expect(f.restartGatewayProcessWithFreshPid).toHaveBeenCalledOnce();
      expect(close.mock.invocationCallOrder[0]).toBeLessThan(
        f.restartGatewayProcessWithFreshPid.mock.invocationCallOrder[0]!,
      );
      expect(start).toHaveBeenCalledOnce();
      expect(f.writeGatewayRestartHandoff.mock.calls[0]?.[0]).toMatchObject({
        reason: "gateway.runtime-unavailable",
        restartKind: "full-process",
      });
      expect(readChildRuntimeViability()).toEqual({ execPath: process.execPath, available: false });
    } finally {
      if (!close.mock.calls.length) {
        captureSignal("SIGINT")();
      }
      await loopPromise;
    }
  }, true);
});

it("finishes cleanup instead of restarting in-process when a fresh-process handoff fails", async () => {
  f.restartGatewayProcessWithFreshPid.mockReturnValue({
    mode: "failed",
    detail: "fixture handoff refused",
  });
  await f.withRunningGateway(async ({ captureSignal, close, start, exited }) => {
    diagnose();
    captureSignal("SIGUSR2")();
    await expect(exited).resolves.toBe(1);
    expect(close).toHaveBeenCalledOnce();
    expect(start).toHaveBeenCalledOnce();
    expect(f.gatewayLog.error).toHaveBeenCalledWith(
      expect.stringContaining("cannot recover in-process"),
    );
  });
});

it.each(["disabled", "failed"] as const)(
  "exits instead of restarting in-process when a native-worker handoff is %s",
  async (mode) => {
    f.restartGatewayProcessWithFreshPid.mockReturnValue({ mode });
    f.consumeGatewayRestartIntent.mockReturnValueOnce({
      force: true,
      waitMs: 0,
      requireFreshProcess: true,
    });
    await f.withRunningGateway(async ({ captureSignal, close, start, exited }) => {
      expect(readChildRuntimeViability().available).toBe(true);
      captureSignal("SIGUSR2")();
      await expect(exited).resolves.toBe(1);
      expect(close).toHaveBeenCalledOnce();
      expect(start).toHaveBeenCalledOnce();
      expect(f.acquireGatewayLock).toHaveBeenCalledOnce();
      expect(f.gatewayLog.error).toHaveBeenCalledWith(
        expect.stringContaining("unsettled native worker cannot recover in-process"),
      );
    });
  },
);

it("keeps the process hard-exit watchdog armed while native-worker close is unsettled", async () => {
  mockRunningService();
  f.restartGatewayProcessWithFreshPid.mockReturnValue({ mode: "supervised" });
  const closing = createLifecycleGate();
  // A pending operator intent cannot downgrade the process owner's recovery requirement.
  f.consumeGatewayRestartIntentPayload.mockResolvedValueOnce({ waitMs: 60_000 });
  await f.withRunningGateway(async ({ captureSignal, close, start, exited, loopPromise }) => {
    close.mockImplementationOnce(() => closing.wait());
    f.requestGatewayRestartWithSignalAdmission.mockImplementation((reason, intent) => {
      f.peekGatewayRestartReason.mockReturnValue(reason);
      f.consumeGatewayRestartIntent.mockReturnValueOnce(intent ?? null);
      captureSignal("SIGUSR2")();
      return { status: "emitted" };
    });
    try {
      // Let the shared lifecycle fixture install its partial restart mocks before
      // loading this owner, whose imports also reach the restart module.
      const { requestGatewayNativeWorkerRecovery } =
        await import("../../infra/gateway-native-worker-recovery.js");
      const recovery = await requestGatewayNativeWorkerRecovery({ isCurrent: () => true });
      expect(recovery.status, recovery.reason).toBe("restart-requested");
      await closing.entered;
      expect(gatewayWorkAdmissionActual.isGatewayWorkAdmissionClosed()).toBe(true);
      expect(start).toHaveBeenCalledOnce();
      expect(f.restartGatewayProcessWithFreshPid).not.toHaveBeenCalled();
      const watchdog = f.armShutdownHardExitWatchdog.mock.calls.at(-1)?.[0];
      expect(watchdog?.delayMs).toBeLessThanOrEqual(12_000);
      expect(watchdog?.delayMs).toBeGreaterThan(2_000);
      // The startup-budget watchdog is replaced by the forced-restart budget.
      expect(f.cancelShutdownHardExitWatchdog).toHaveBeenCalledTimes(
        f.armShutdownHardExitWatchdog.mock.calls.length - 1,
      );
    } finally {
      closing.release();
      if (!close.mock.calls.length) {
        captureSignal("SIGINT")();
      }
      await loopPromise;
    }
    await expect(exited).resolves.toBe(0);
    expect(start).toHaveBeenCalledOnce();
  }, true);
});

async function installProductionRestart() {
  // All signals use the same production token and admission owner.
  const restart =
    await vi.importActual<typeof import("../../infra/restart.js")>("../../infra/restart.js");
  f.consumeGatewayRestartAuthorization.mockImplementation(
    restart.consumeGatewayRestartAuthorization,
  );
  f.consumeGatewayRestartIntent.mockImplementation(restart.consumeGatewayRestartIntent);
  f.peekGatewayRestartReason.mockImplementation(restart.peekGatewayRestartReason);
  f.markGatewayRestartHandled.mockImplementation(restart.markGatewayRestartHandled);
  f.requestGatewayRestartWithSignalAdmission.mockImplementation(
    restart.requestGatewayRestartWithSignalAdmission,
  );
  return {
    request: () =>
      gatewayWorkAdmissionActual.runWithGatewayIndependentRootWorkAdmission(async () =>
        restart.requestGatewayRestartWithSignalAdmission("gateway.restart"),
      ),
    defer: restart.deferGatewayRestartUntilIdle,
    schedule: restart.scheduleGatewayRestart,
    update: () =>
      gatewayWorkAdmissionActual.runWithGatewayIndependentRootWorkAdmission(async () =>
        restart.requestGatewayRestartWithSignalAdmission("update.run", {
          reason: "update.run",
          successorOwner: {
            kind: "managed-update-handoff",
            handoffId: "test-update",
            installRoot: "/fixture/install",
          },
        }),
      ),
  };
}

async function startNativeRecovery() {
  const { requestGatewayNativeWorkerRecovery } =
    await import("../../infra/gateway-native-worker-recovery.js");
  const verified = createDeferredCore();
  const recovery = requestGatewayNativeWorkerRecovery({
    isCurrent: () => {
      verified.resolve();
      return true;
    },
  });
  return { verified: verified.promise, recovery };
}

it.each([
  "resume",
  "lease expiry",
  "request expiry",
  "stop",
  "targeted restart",
  "targeted over recovery",
  "resume during target validation",
] as const)(
  "respects host suspension prepared during ordinary validation until %s",
  async (scenario) => {
    const suspend = await vi.importActual<
      typeof import("../../infra/gateway-suspend-coordinator.js")
    >("../../infra/gateway-suspend-coordinator.js");
    mockRunningService();
    const restart = await installProductionRestart();
    const checking = createLifecycleGate();
    const targetCheck = createLifecycleGate();
    const resumed = scenario === "resume during target validation";
    const targeted =
      scenario === "targeted restart" || scenario === "targeted over recovery" || resumed;
    let recovery: Promise<GatewayRuntimeRecoveryResult> | undefined;
    const resumeScheduling = vi.fn();
    f.restartGatewayProcessWithFreshPid.mockReturnValue({ mode: "supervised" });
    await f.withRunningGateway(
      async ({ captureSignal, close, start, exited, runtime }) => {
        await withLifecycleClock(async () => {
          try {
            expect((await restart.request()).status).toBe("emitted");
            await vi.advanceTimersByTimeAsync(0);
            await checking.entered;
            if (scenario === "request expiry") {
              await vi.advanceTimersByTimeAsync(250_000);
            }
            expect(
              suspend.prepareGatewaySuspend({
                requestId: "sleep",
                createSuspensionId: () => "sleep-lease",
                pauseScheduling: vi.fn(),
                resumeScheduling,
                inspect: inspectors({
                  getRootRequests: () => gatewayWorkAdmissionActual.getActiveGatewayRootWorkCount(),
                }),
              }).status,
            ).toBe("ready");
            checking.release();
            await vi.advanceTimersByTimeAsync(1);
            expect(suspend.getGatewaySuspendStatus("sleep-lease").status).toBe("ready");
            expect(close).not.toHaveBeenCalled();
            expect(f.abortPendingChannelReloads).not.toHaveBeenCalled();
            if (scenario === "stop") {
              captureSignal("SIGTERM")();
            } else if (targeted) {
              if (scenario === "targeted over recovery" || resumed) {
                const pending = await startNativeRecovery();
                recovery = pending.recovery;
                await pending.verified;
                expect(f.requestGatewayRestartWithSignalAdmission).not.toHaveBeenCalled();
              }
              const target =
                gatewayWorkAdmissionActual.tryBeginGatewayPreparedRestartRootWorkAdmission();
              try {
                expect(
                  await target?.run(async () =>
                    f.requestGatewayRestartWithSignalAdmission("targeted", {
                      targetsCurrentGateway: true,
                    }),
                  ),
                ).toEqual({ status: "emitted" });
              } finally {
                target?.release();
              }
              if (resumed) {
                await vi.advanceTimersByTimeAsync(0);
                await targetCheck.entered;
                expect(suspend.resumeGatewaySuspend("sleep-lease")).toMatchObject({
                  resumed: true,
                });
                targetCheck.release();
              }
            } else if (scenario === "lease expiry") {
              await vi.advanceTimersByTimeAsync(120_000);
            } else {
              if (scenario === "request expiry") {
                await vi.advanceTimersByTimeAsync(50_000);
                expect(f.gatewayLog.error).toHaveBeenCalledWith(
                  expect.stringContaining("Restart validation expired"),
                );
              }
              expect(suspend.resumeGatewaySuspend("sleep-lease")).toMatchObject({ resumed: true });
            }
            await vi.advanceTimersByTimeAsync(1);
            expect(resumeScheduling).toHaveBeenCalledTimes(
              scenario === "stop" || (targeted && !resumed) ? 0 : 1,
            );
            expect(close).toHaveBeenCalledTimes(scenario === "request expiry" ? 0 : 1);
            expect(f.writeGatewayRestartHandoff).toHaveBeenCalledTimes(
              scenario === "stop" || scenario === "request expiry" ? 0 : 1,
            );
            if (targeted) {
              expect(f.writeGatewayRestartHandoff.mock.calls[0]?.[0].reason).toBe(
                resumed ? "gateway.native-worker-unsettled" : "targeted",
              );
            }
            expect(start).toHaveBeenCalledOnce();
          } finally {
            checking.release();
            targetCheck.release();
            suspend.resetGatewaySuspendCoordinatorForLifecycleRestart();
            if (!runtime.exit.mock.calls.length) {
              captureSignal("SIGINT")();
              await vi.advanceTimersByTimeAsync(0);
            }
            await exited;
            if (recovery) {
              expect((await recovery).status).toBe(resumed ? "restart-requested" : "report-only");
            }
          }
        });
      },
      true,
      {
        beforeRestart: resumed
          ? vi.fn(targetCheck.wait).mockImplementationOnce(checking.wait)
          : checking.wait,
      },
    );
  },
);

it.each(["update.run", "update.auto"])(
  "validates ordinary restart RPCs with display reason %s",
  async (reason) => {
    const restart = await installProductionRestart();
    const scheduler = await import("../../infra/restart.js");
    using schedule = vi
      .spyOn(scheduler, "scheduleGatewayRestart")
      .mockImplementation(restart.schedule);
    const work = await import("../../infra/gateway-active-work.js");
    const snapshot = work.createGatewayActiveWorkSnapshot(inspectors());
    using idle = vi.spyOn(work, "createGatewayActiveWorkSnapshot");
    idle.mockReturnValue(snapshot);
    const { restartHandlers } = await import("../../gateway/server-methods/restart.js");
    const { createContext } =
      await import("../../gateway/server-plugin-in-process-dispatch.test-support.js");
    const params = { reason, skipDeferral: true };
    const beforeRestart = vi.fn(async () => {
      throw new Error("invalid on-disk config");
    });
    f.restartGatewayProcessWithFreshPid.mockReturnValue({ mode: "supervised" });
    await f.withRunningGateway(
      async ({ captureSignal, close, exited, runtime }) => {
        await withLifecycleClock(async () => {
          try {
            const respond = vi.fn();
            await restartHandlers["gateway.restart.request"]!({
              req: { type: "req", id: "ordinary", method: "gateway.restart.request", params },
              params,
              respond,
              client: null,
              context: createContext(),
              isWebchatConnect: () => false,
            });
            expect(respond).toHaveBeenCalledWith(
              true,
              expect.objectContaining({ ok: true, restart: expect.objectContaining({ reason }) }),
            );
            const scheduled = schedule.mock.results[0];
            if (scheduled?.type !== "return") {
              throw new Error("restart was not scheduled");
            }
            await vi.advanceTimersByTimeAsync(scheduled.value.delayMs + 1);
            expect(f.markGatewayRestartHandled).toHaveBeenCalledOnce();
            expect(close).not.toHaveBeenCalled();
            expect(beforeRestart).toHaveBeenCalledOnce();
            expect(f.abortPendingChannelReloads).not.toHaveBeenCalled();
            expect(gatewayWorkAdmissionActual.isGatewayWorkAdmissionClosed()).toBe(false);
          } finally {
            if (!runtime.exit.mock.calls.length) {
              captureSignal("SIGINT")();
              await vi.advanceTimersByTimeAsync(0);
            }
            await exited;
          }
        });
      },
      true,
      { beforeRestart },
    );
  },
);

it.each(["success", "failure"] as const)(
  "admits a corrected restart before an expired disk read returns %s",
  async (late) => {
    mockRunningService();
    const restart = await installProductionRestart();
    const stalled = createLifecycleGate();
    const beforeRestart = vi
      .fn<() => Promise<void>>()
      .mockImplementationOnce(stalled.wait)
      .mockResolvedValue(undefined);
    const custody = vi.fn();
    f.restartGatewayProcessWithFreshPid.mockReturnValue({ mode: "supervised" });
    await f.withRunningGateway(
      async ({ captureSignal, close, start, exited }) => {
        await withLifecycleClock(async () => {
          try {
            expect((await restart.request()).status).toBe("emitted");
            await vi.advanceTimersByTimeAsync(0);
            await stalled.entered;
            await vi.advanceTimersByTimeAsync(300_001);
            expect(close).not.toHaveBeenCalled();
            expect((await restart.request()).status).toBe("emitted");
            await vi.advanceTimersByTimeAsync(0);
            expect(beforeRestart).toHaveBeenCalledTimes(2);
            expect(gatewayWorkAdmissionActual.getGatewayRestartDrainSignal().aborted).toBe(true);
            expect(close).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(5_000);
            expect(custody).toHaveBeenCalledExactlyOnceWith("retained");
            expect(f.writeGatewayRestartHandoff).toHaveBeenCalledOnce();
          } finally {
            if (late === "success") {
              stalled.release();
            } else {
              stalled.reject(new Error("late invalid snapshot"));
            }
            await vi.advanceTimersByTimeAsync(0);
            if (!close.mock.calls.length) {
              captureSignal("SIGINT")();
            }
            await vi.advanceTimersByTimeAsync(0);
            await exited;
          }
          expect(start).toHaveBeenCalledOnce();
          expect(close).toHaveBeenCalledOnce();
          expect(f.writeGatewayRestartHandoff).toHaveBeenCalledOnce();
        });
      },
      true,
      { beforeRestart, onProcessResourcesSettled: custody },
    );
  },
);

it.each(["unmanaged", "no-respawn"] as const)(
  "keeps the %s Gateway serving while an expired read prevents reuse",
  async (mode) => {
    if (mode === "no-respawn") {
      mockRunningService();
      process.env.OPENCLAW_NO_RESPAWN = "1";
    }
    const restart = await installProductionRestart();
    const stalled = createLifecycleGate();
    const beforeRestart = vi
      .fn<() => Promise<void>>()
      .mockImplementationOnce(stalled.wait)
      .mockResolvedValue(undefined);
    f.restartGatewayProcessWithFreshPid.mockReturnValue({ mode: "disabled" });
    await f.withRunningGateway(
      async ({ captureSignal, close, start, exited, runtime }) => {
        try {
          await withLifecycleClock(async () => {
            expect((await restart.request()).status).toBe("emitted");
            await vi.advanceTimersByTimeAsync(300_001);
            await stalled.entered;
            expect((await restart.request()).status).toBe("emitted");
            await vi.advanceTimersByTimeAsync(5_001);
            expect(close).not.toHaveBeenCalled();
            expect(runtime.exit).not.toHaveBeenCalled();
            expect(f.abortPendingChannelReloads).not.toHaveBeenCalled();
            expect(gatewayWorkAdmissionActual.isGatewayWorkAdmissionClosed()).toBe(false);
            expect(f.gatewayLog.error).toHaveBeenCalledWith(
              expect.stringContaining("must restart in place"),
            );
            stalled.release();
            await vi.advanceTimersByTimeAsync(0);
            expect(close).not.toHaveBeenCalled();
          });
          const replacement = createSignaledStart(close);
          start.mockImplementationOnce(replacement.start);
          expect((await restart.request()).status).toBe("emitted");
          await Promise.race([replacement.started, exited]);
          expect(close).toHaveBeenCalledOnce();
          expect(start).toHaveBeenCalledTimes(2);
        } finally {
          stalled.release();
          if (!runtime.exit.mock.calls.length) {
            captureSignal("SIGINT")();
          }
          await exited;
        }
      },
      true,
      { beforeRestart },
    );
  },
);

it.each([
  "single",
  "deferred emission",
  "immediate validation",
  "validation before emission",
  "validation during delivery",
  "ignored only",
  "ignored with recovery",
  "queued",
  "preflight settles",
  "preflight ready first",
  "preflight refused",
  "stop",
  "failed stop read",
  "supervisor",
  "update label",
  "update",
] as const)("orders verified native recovery with ordinary preflight and %s", async (scenario) => {
  mockRunningService();
  const recording = createLifecycleGate();
  const closing = createLifecycleGate();
  const preflight = createLifecycleGate();
  const preparing = createLifecycleGate();
  const delivered = createLifecycleGate();
  let deferral: { cancel: () => void } | undefined;
  const read = createLifecycleGate();
  const completeBoot = vi.fn(() => recording.wait());
  f.restartGatewayProcessWithFreshPid.mockReturnValue({ mode: "supervised" });
  await f.withRunningGateway(
    async ({ captureSignal, close, start, loopPromise }) => {
      close.mockImplementationOnce(() => closing.wait());
      const watchdogsBefore = f.armShutdownHardExitWatchdog.mock.calls.length;
      try {
        const restart = await installProductionRestart();
        const readyFirst =
          scenario === "validation before emission" || scenario === "validation during delivery";
        const deferred =
          readyFirst || scenario === "deferred emission" || scenario === "immediate validation";
        if (readyFirst) {
          expect((await restart.request()).status).toBe("emitted");
          await preflight.entered;
        }
        f.consumeGatewayRestartIntentPayload.mockImplementationOnce(async () => {
          await delivered.wait();
          return null;
        });
        if (deferred) {
          deferral = restart.defer({
            getPendingCount: () => 0,
            reason: "gateway.restart",
            emitHooks: { beforeEmit: preparing.wait },
          });
          await preparing.entered;
          if (scenario === "validation before emission") {
            preflight.release();
            await nextTurn();
          }
        } else {
          expect((await restart.request()).status).toBe("emitted");
          await delivered.entered;
        }
        expect(gatewayWorkAdmissionActual.isGatewayWorkAdmissionClosed()).toBe(true);
        if (!deferred) {
          delivered.release();
          await preflight.entered;
        }
        const ignored = scenario === "ignored only" || scenario === "ignored with recovery";
        const supervisor =
          scenario === "stop" || scenario === "failed stop read" || scenario === "supervisor";
        if (scenario !== "single" && !deferred) {
          f.consumeGatewayRestartIntentPayload.mockImplementationOnce(async () => {
            await read.wait();
            if (scenario === "failed stop read") {
              throw new Error("intent unavailable");
            }
            return scenario === "stop" || ignored
              ? null
              : { reason: scenario === "update label" ? "update.run" : "gateway.restart" };
          });
          if (scenario === "update") {
            expect((await restart.update()).status).toBe("emitted");
          } else {
            captureSignal(supervisor ? "SIGTERM" : "SIGUSR2")();
          }
          await read.entered;
          if (scenario === "preflight ready first") {
            preflight.release();
          }
        }
        if (ignored) {
          read.release();
          await nextTurn();
          expect(f.scheduleGatewayRestart).not.toHaveBeenCalled();
          expect(close).not.toHaveBeenCalled();
          if (scenario === "ignored only") {
            preflight.release();
            await nextTurn();
            expect(close).toHaveBeenCalledOnce();
            closing.release();
            recording.release();
            await loopPromise;
            expect(f.writeGatewayRestartHandoff.mock.calls[0]?.[0].reason).toBe("gateway.restart");
            expect(f.restartGatewayProcessWithFreshPid).toHaveBeenCalledOnce();
            return;
          }
        }
        const { verified, recovery } = await startNativeRecovery();
        if (deferred) {
          await verified;
          await nextTurn();
          expect(f.requestGatewayRestartWithSignalAdmission).not.toHaveBeenCalled();
          preparing.release();
          await delivered.entered;
          if (scenario === "validation during delivery") {
            preflight.release();
            await nextTurn();
          }
          expect(gatewayWorkAdmissionActual.isGatewayWorkAdmissionClosed()).toBe(true);
          expect(f.requestGatewayRestartWithSignalAdmission).not.toHaveBeenCalled();
          delivered.release();
          // Native recovery may win before the ordinary config read even starts.
          await nextTurn();
          expect(f.requestGatewayRestartWithSignalAdmission).toHaveBeenCalledOnce();
        } else if (scenario !== "single") {
          await verified;
          if (ignored) {
            await nextTurn();
            expect(f.requestGatewayRestartWithSignalAdmission).toHaveBeenCalledOnce();
          } else if (scenario === "preflight refused") {
            preflight.reject(new Error("invalid on-disk config"));
            await nextTurn();
          } else if (scenario === "preflight settles") {
            preflight.release();
            await nextTurn();
          }
          if (!ignored) {
            expect(gatewayWorkAdmissionActual.isGatewayWorkAdmissionClosed()).toBe(true);
            expect(f.requestGatewayRestartWithSignalAdmission).not.toHaveBeenCalled();
            expect(gatewayWorkAdmissionActual.getGatewayRestartDrainSignal().aborted).toBe(false);
            read.release();
          }
        }
        if (supervisor || scenario === "update") {
          expect((await recovery).status).toBe("report-only");
          expect(f.requestGatewayRestartWithSignalAdmission).not.toHaveBeenCalled();
          expect(gatewayWorkAdmissionActual.getGatewayRestartDrainSignal().aborted).toBe(true);
          return;
        }
        expect((await recovery).status).toBe("restart-requested");
        await recording.entered;
        expect(f.requestGatewayRestartWithSignalAdmission).toHaveBeenCalledOnce();
        expect(completeBoot).toHaveBeenCalledExactlyOnceWith({
          outcome: "planned_restart",
          reason: "restart (SIGUSR2: gateway.native-worker-unsettled)",
        });
        expect(f.armShutdownHardExitWatchdog).toHaveBeenCalledTimes(watchdogsBefore);
        expect(close).not.toHaveBeenCalled();
        recording.release();
        preflight.release();
        await closing.entered;
        expect(f.armShutdownHardExitWatchdog.mock.calls.length).toBeGreaterThan(watchdogsBefore);
      } finally {
        preparing.release();
        deferral?.cancel();
        delivered.release();
        read.release();
        preflight.release();
        recording.release();
        closing.release();
        if (!close.mock.calls.length) {
          captureSignal("SIGINT")();
        }
        await loopPromise;
      }
      expect(start).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledOnce();
      expect(f.restartGatewayProcessWithFreshPid).toHaveBeenCalledOnce();
      expect(f.writeGatewayRestartHandoff).toHaveBeenCalledOnce();
    },
    true,
    {
      completeBoot,
      beforeRestart: scenario === "immediate validation" ? () => Promise.resolve() : preflight.wait,
    },
  );
});
