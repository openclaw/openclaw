import { performance } from "node:perf_hooks";
import { describe, expect, it, vi, type MockInstance } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import type { GatewayServer, GatewayStartupOperation } from "../../gateway/server-public.js";
import { PluginRuntimeCloseRetainedError } from "../../plugins/runtime-close-error.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { resolveGlobalMap } from "../../shared/global-singleton.js";
import { registerExternalHandoffShutdownTests } from "./run-loop-external-handoff.test-support.js";
import { registerGatewayLogSettlementTests } from "./run-loop-log-settlement.test-support.js";
import { gatewayWorkAdmissionActual, runLoopFixture } from "./run-loop-mocks.test-support.js";
import { registerNaturalExitTests } from "./run-loop-natural-exit.test-support.js";
import { registerGatewayRequestTests } from "./run-loop-request.test-support.js";
import { registerGatewayRestartOwnershipTests } from "./run-loop-restart-ownership.test-support.js";
import {
  registerGracefulGatewayShutdownTests,
  registerShutdownCompletionTests,
} from "./run-loop-shutdown-completion.test-support.js";
import { registerGatewayStartupFailureTests } from "./run-loop-startup.test-support.js";
import { registerHostedUpdateStopTests } from "./run-loop-stop.test-support.js";
import { registerUpdateRespawnTests } from "./run-loop-update-respawn.test-support.js";
import * as testLoop from "./run-loop.test-support.js";

const mocks = runLoopFixture;

const managedUpdateSuccessorOwner = {
  kind: "managed-update-handoff",
  handoffId: "handoff-under-test",
  installRoot: "/openclaw/install",
} as const;

const fixtures = {
  ...runLoopFixture,
  managedUpdateSuccessorOwner,
  isGatewayWorkAdmissionClosed: () => gatewayWorkAdmissionActual.isGatewayWorkAdmissionClosed(),
  withIsolatedSignals: testLoop.withIsolatedSignals,
  createSignaledStart: testLoop.createSignaledStart,
  createRuntimeWithExitSignal: testLoop.createRuntimeWithExitSignal,
  waitForStart: testLoop.waitForStart,
  waitForLoopCondition: testLoop.waitForLoopCondition,
  setPlatform: testLoop.setPlatform,
  originalPlatformDescriptor: testLoop.originalPlatformDescriptor,
};

type GatewayCloseFn = GatewayServer["close"];
type LoopParams = Parameters<typeof testLoop.runGatewayLoop>[0];

function waitForLoopTurn() {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

function launchLoop(
  start: LoopParams["start"],
  options: Omit<LoopParams, "start" | "runtime" | "completeBoot"> = {},
) {
  const { runtime, exited } = testLoop.createRuntimeWithExitSignal();
  const completeBoot = vi.fn();
  const loop = testLoop.runGatewayLoop({ start, runtime, completeBoot, ...options });
  return { runtime, exited, completeBoot, loop };
}

function expectBefore(first: MockInstance, second: MockInstance, firstIndex = 0, secondIndex = 0) {
  expect(first.mock.invocationCallOrder[firstIndex] ?? Infinity).toBeLessThan(
    second.mock.invocationCallOrder[secondIndex] ?? Infinity,
  );
}

function waitForCalls(mock: MockInstance, count: number) {
  return testLoop.waitForLoopCondition(
    () => mock.mock.calls.length === count,
    `expected ${count} calls to ${mock.getMockName()}`,
  );
}

describe("runGatewayLoop", () => {
  it("preserves a pending channel reload when an external restart is rejected", async () => {
    const reload = await vi.importActual<
      typeof import("../../gateway/server-reload-generation.js")
    >("../../gateway/server-reload-generation.js");
    const pendingReload = reload.beginGatewayReloadLifecycle();
    mocks.abortPendingChannelReloads.mockImplementation(reload.abortPendingChannelReloads);
    mocks.consumeGatewayRestartAuthorization.mockReturnValueOnce(false);
    mocks.isGatewayRestartExternallyAllowed.mockReturnValueOnce(true);
    try {
      await mocks.withRunningGateway(
        async ({ captureSignal, close, exited }) => {
          try {
            captureSignal("SIGUSR2")();
            await waitForCalls(mocks.scheduleGatewayRestart, 1);
            expect(pendingReload.aborted).toBe(false);
            // The scheduler mock does not emit; deliver its authorized signal.
            captureSignal("SIGUSR2")();
            await testLoop.waitForLoopCondition(
              () =>
                mocks.gatewayLog.error.mock.calls.some(([message]) =>
                  message.includes("Restart blocked"),
                ),
              "restart refusal",
            );
            expect(pendingReload.aborted).toBe(false);
            expect(close).not.toHaveBeenCalled();
          } finally {
            captureSignal("SIGINT")();
            await exited;
          }
        },
        false,
        {
          beforeRestart: async () => {
            throw new Error("invalid on-disk config");
          },
        },
      );
    } finally {
      mocks.abortPendingChannelReloads.mockReset();
      reload.abortPendingChannelReloads();
    }
  });

  it.each(["SIGINT", "SIGTERM", "supervisor restart", "short stop", "native recovery"] as const)(
    "joins a slow restart preflight within the shutdown budget on %s without a late restart",
    async (action) => {
      const native = action === "native recovery";
      const bounded = native || action === "short stop";
      if (bounded) {
        process.env.OPENCLAW_SYSTEMD_UNIT = "openclaw-gateway.service";
        mocks.systemctl.mockResolvedValue(testLoop.systemdReply(native ? "30s" : "5s"));
        mocks.restartGatewayProcessWithFreshPid.mockReturnValue({ mode: "supervised" });
      }
      const completeBoot = vi.fn();
      const custody = vi.fn();
      const preflight = testLoop.createLifecycleGate();
      await mocks.withRunningGateway(
        async ({ captureSignal, close, start, runtime, exited }) => {
          await testLoop.withLifecycleClock(async () => {
            try {
              captureSignal("SIGUSR2")();
              await vi.advanceTimersByTimeAsync(0);
              await preflight.entered;
              if (action === "supervisor restart") {
                mocks.consumeGatewayRestartIntentPayload.mockResolvedValueOnce({
                  reason: "gateway.restart",
                });
              } else if (native) {
                mocks.peekGatewayRestartReason.mockReturnValueOnce(
                  "gateway.native-worker-unsettled",
                );
                mocks.consumeGatewayRestartIntent.mockReturnValueOnce({
                  force: true,
                  requireFreshProcess: true,
                });
              }
              captureSignal(native ? "SIGUSR2" : action === "SIGINT" ? "SIGINT" : "SIGTERM")();
              await vi.advanceTimersByTimeAsync(0);
              expect(gatewayWorkAdmissionActual.isGatewayRestartDraining()).toBe(true);
              // A slow preflight must not cost the supervisor its stored intent.
              await vi.advanceTimersByTimeAsync(1_001);
              expect(close).not.toHaveBeenCalled();
              expect(runtime.exit).not.toHaveBeenCalled();
              if (bounded) {
                // 5s stop minus margin leaves 3750ms. Native recovery is capped at 10s.
                await vi.advanceTimersByTimeAsync((native ? 5_000 : 1_875) - 1_001);
                expect(close).toHaveBeenCalledOnce();
                expect(mocks.writeGatewayRestartHandoff).toHaveBeenCalledTimes(native ? 1 : 0);
                expect(custody).toHaveBeenCalledExactlyOnceWith("retained");
              }
            } finally {
              preflight.release();
              await vi.advanceTimersByTimeAsync(0);
              await expect(exited).resolves.toBe(0);
            }
            if (action === "supervisor restart") {
              expect(completeBoot).toHaveBeenCalledWith({
                outcome: "planned_restart",
                reason: "restart (SIGTERM: gateway.restart)",
              });
            } else if (!native) {
              testLoop.expectStopCloseCall(close);
            }
            expect(close).toHaveBeenCalledOnce();
            expect(start).toHaveBeenCalledOnce();
          });
        },
        bounded,
        { beforeRestart: preflight.wait, completeBoot, onProcessResourcesSettled: custody },
      );
    },
  );

  it("serves work during validation and bounds stalled reads from each signal receipt", async () => {
    const preflight = testLoop.createLifecycleGate();
    const beforeRestart = vi.fn(preflight.wait);
    await mocks.withRunningGateway(
      async ({ captureSignal, close, start, exited }) => {
        await testLoop.withLifecycleClock(async () => {
          try {
            captureSignal("SIGUSR2")();
            await vi.advanceTimersByTimeAsync(0);
            await preflight.entered;
            const work =
              gatewayWorkAdmissionActual.tryBeginGatewayIndependentRootWorkAdmission(
                "test:config-repair",
              );
            expect(work).not.toBeNull();
            work?.release();
            await vi.advanceTimersByTimeAsync(100_000);
            captureSignal("SIGUSR2")();
            await vi.advanceTimersByTimeAsync(199_999);
            expect(beforeRestart).toHaveBeenCalledOnce();
            // The queued signal has only 100s left when the first decision expires.
            await vi.advanceTimersByTimeAsync(100_002);
            expect(beforeRestart).toHaveBeenCalledTimes(2);
            captureSignal("SIGUSR2")();
            await vi.advanceTimersByTimeAsync(0);
            expect(mocks.gatewayLog.error).toHaveBeenCalledWith(
              expect.stringContaining("two config reads are still pending"),
            );
            expect(beforeRestart).toHaveBeenCalledTimes(2);
            preflight.release();
            await vi.advanceTimersByTimeAsync(0);
            expect(close).not.toHaveBeenCalled();
            expect(mocks.abortPendingChannelReloads).not.toHaveBeenCalled();
            expect(mocks.gatewayLog.error).toHaveBeenCalledWith(
              expect.stringContaining("Restart validation expired"),
            );
            expect(start).toHaveBeenCalledOnce();
            expect(gatewayWorkAdmissionActual.isGatewayWorkAdmissionClosed()).toBe(false);
          } finally {
            preflight.release();
            captureSignal("SIGINT")();
            await vi.advanceTimersByTimeAsync(0);
            await exited;
          }
        });
      },
      false,
      { beforeRestart },
    );
  });

  it("expires a validated restart behind a held fence and lets a queued retry proceed", async () => {
    const first = testLoop.createLifecycleGate();
    const beforeRestart = vi
      .fn<() => Promise<void>>()
      .mockImplementationOnce(first.wait)
      .mockResolvedValue(undefined);
    mocks.restartGatewayProcessWithFreshPid.mockReturnValue({ mode: "supervised" });
    await mocks.withRunningGateway(
      async ({ captureSignal, close, exited, runtime }) => {
        await testLoop.withLifecycleClock(async () => {
          const restart = captureSignal("SIGUSR2");
          restart();
          await vi.advanceTimersByTimeAsync(0);
          await first.entered;
          const fence = gatewayWorkAdmissionActual.beginGatewayRestartSignalAdmission();
          try {
            expect(fence).not.toBeNull();
            first.release();
            await vi.advanceTimersByTimeAsync(200_000);
            restart();
            await vi.advanceTimersByTimeAsync(100_001);
            // The retry must not validate until the other owner releases admission.
            expect(beforeRestart).toHaveBeenCalledOnce();
            expect(mocks.gatewayLog.error).toHaveBeenCalledWith(
              expect.stringContaining("Restart validation expired"),
            );
            expect(close).not.toHaveBeenCalled();
            expect(fence?.rollback()).toBe(true);
            await vi.advanceTimersByTimeAsync(1);
            expect(beforeRestart).toHaveBeenCalledTimes(2);
            expect(close).toHaveBeenCalledOnce();
          } finally {
            fence?.rollback();
            if (!runtime.exit.mock.calls.length) {
              captureSignal("SIGINT")();
              await vi.advanceTimersByTimeAsync(0);
            }
            await exited;
          }
        });
      },
      false,
      { beforeRestart },
    );
  });

  it("reserves the native cleanup budget until ordinary restart preflight passes", async () => {
    const { getProcessCleanupBudget } = await import("../../process/supervisor/cleanup-budget.js");
    process.env.OPENCLAW_SYSTEMD_UNIT = "openclaw-gateway.service";
    mocks.systemctl.mockResolvedValue(testLoop.systemdReply("90s"));
    const clock = vi.spyOn(performance, "now").mockReturnValue(1_000);
    try {
      await mocks.withRunningGateway(
        async ({ captureSignal, close, start, exited }) => {
          let remainingMs: number | undefined;
          close.mockImplementationOnce(async () => {
            const budget = getProcessCleanupBudget();
            remainingMs = budget && budget.deadline - performance.now();
          });
          try {
            captureSignal("SIGUSR2")();
            await waitForCalls(start, 2);
            // 90s native limit, minus 5s supervisor margin and 1s close reserve.
            expect(remainingMs).toBe(84_000);
          } finally {
            captureSignal("SIGINT")();
            await exited;
          }
        },
        false,
        {
          beforeRestart: async () => {
            clock.mockReturnValue(7_000);
          },
        },
      );
    } finally {
      clock.mockRestore();
    }
  });

  it("accepts a durable retry queued behind a slow refused preflight", async () => {
    const first = testLoop.createLifecycleGate();
    const beforeRestart = vi
      .fn<() => Promise<void>>()
      .mockImplementationOnce(first.wait)
      .mockResolvedValue(undefined);
    await mocks.withRunningGateway(
      async ({ captureSignal, start, close, exited }) => {
        try {
          await testLoop.withLifecycleClock(async () => {
            const restart = captureSignal("SIGUSR2");
            restart();
            await vi.advanceTimersByTimeAsync(0);
            await first.entered;
            mocks.consumeGatewayRestartAuthorization.mockReturnValueOnce(false);
            mocks.consumeGatewayRestartIntentPayload.mockResolvedValueOnce({
              reason: "gateway.restart",
            });
            restart();
            await vi.advanceTimersByTimeAsync(1_001);
            expect(close).not.toHaveBeenCalled();
          });
          first.reject(new Error("invalid on-disk config"));
          await waitForCalls(start, 2);
          expect(close).toHaveBeenCalledOnce();
        } finally {
          first.release();
          captureSignal("SIGINT")();
          await exited;
        }
      },
      false,
      { beforeRestart },
    );
  });

  it("keeps the serving Gateway open after failed restart admission and accepts a repaired retry", async () => {
    const beforeRestart = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("invalid on-disk config"))
      .mockResolvedValue(undefined);
    await mocks.withRunningGateway(
      async ({ captureSignal, close, start, exited }) => {
        captureSignal("SIGUSR2")();
        await testLoop.waitForLoopCondition(
          () =>
            mocks.gatewayLog.error.mock.calls.some(([message]) =>
              message.includes("Restart blocked"),
            ),
          "restart refusal",
        );
        expect(close).not.toHaveBeenCalled();
        expect(start).toHaveBeenCalledOnce();
        expect(gatewayWorkAdmissionActual.isGatewayWorkAdmissionClosed()).toBe(false);
        captureSignal("SIGUSR2")();
        await waitForCalls(start, 2);
        expect(close).toHaveBeenCalledOnce();
        captureSignal("SIGINT")();
        await expect(exited).resolves.toBe(0);
      },
      false,
      { beforeRestart },
    );
  });
  it.each([
    { restartMode: "supervised", fatal: false },
    { restartMode: "disabled", fatal: false },
    { restartMode: "disabled", fatal: true },
  ] as const)(
    "keeps service child custody without runtime reuse (mode=$restartMode, fatal=$fatal)",
    async ({ restartMode, fatal }) => {
      if (restartMode === "supervised") {
        process.env.OPENCLAW_SUPERVISOR_MODE = "external";
      }
      mocks.restartGatewayProcessWithFreshPid.mockReturnValueOnce({ mode: restartMode });
      const child = {
        stop: async () => {
          const retained = new PluginRuntimeCloseRetainedError(
            new Error("service child cleanup did not complete before its hard deadline"),
          );
          throw fatal
            ? new AggregateError([new Error("real persistence failure"), retained])
            : retained;
        },
      };
      const custody = vi.fn();
      const shared = resolveGlobalMap<string, boolean>(Symbol("retained-runtime"), "shared-state");
      shared.set("owned", true);
      await mocks.withRunningGateway(
        async ({ captureSignal, close, exited, start }) => {
          close.mockImplementationOnce(() => child.stop());
          captureSignal("SIGUSR2")();
          await expect(exited).resolves.toBe(fatal ? 1 : 0);
          expect(start).toHaveBeenCalledOnce();
          expect(custody).toHaveBeenCalledExactlyOnceWith("retained");
          expect(shared.get("owned")).toBe(true);
          if (!fatal) {
            expect(mocks.gatewayLog.warn).toHaveBeenCalledWith(
              expect.stringContaining("resources remain"),
            );
          }
        },
        false,
        { onProcessResourcesSettled: custody },
      );
    },
  );
  registerNaturalExitTests(waitForLoopTurn);
  registerGatewayRequestTests(fixtures);

  registerExternalHandoffShutdownTests(fixtures);

  it("does not grant process control to a nonexclusive embedded host", async () => {
    await mocks.withRunningGateway(async ({ captureSignal, start, close, exited, runtime }) => {
      const host = start.mock.calls[0]?.[0]?.hostLifecycle;
      await expect(host!.request("start", () => {})).resolves.toMatchObject({
        ok: true,
        value: { outcome: "already-running" },
      });
      for (const action of ["stop", "restart"] as const) {
        await expect(host!.request(action, () => {})).resolves.toMatchObject({
          ok: false,
          error: expect.stringContaining("does not own the process lifecycle"),
        });
      }
      testLoop.expectUncalled(close, runtime.exit, mocks.hostedStopExecute);
      captureSignal("SIGINT")();
      await expect(exited).resolves.toBe(0);
    });
  });

  it("retains the initiating root after stop acceptance and joins close before native stop", async () => {
    await mocks.withRunningGateway(async ({ close, start, exited }) => {
      const startOptions = start.mock.calls[0]?.[0];
      const host = startOptions?.hostLifecycle;
      expect(host).toBeDefined();
      const joined = createDeferredCore();
      close.mockImplementationOnce(() => joined.promise);
      try {
        await gatewayWorkAdmissionActual.runWithGatewayIndependentRootWorkAdmission(async () => {
          await expect(host!.request("stop", () => {})).resolves.toEqual({
            ok: true,
            value: { outcome: "scheduled" },
          });
          // Audit/history/response work remains in the admitted handler after acceptance.
          await Promise.resolve();
          expect(gatewayWorkAdmissionActual.getActiveGatewayRootWorkCount()).toBe(1);
          expect(mocks.hostedStopExecute).not.toHaveBeenCalled();
        }, "rpc:system-agent.chat");
        expect(gatewayWorkAdmissionActual.getActiveGatewayRootWorkCount()).toBe(0);
        await waitForCalls(close, 1);
        expect(mocks.hostedStopExecute).not.toHaveBeenCalled();
        joined.resolve();
        await expect(exited).resolves.toBe(0);
        expect(mocks.hostedStopExecute).toHaveBeenCalledOnce();
        await expect(host!.request("start", () => {})).resolves.toMatchObject({ ok: false });
      } finally {
        joined.resolve();
      }
    }, true);
  });

  registerHostedUpdateStopTests(fixtures);

  it.each([
    { outcome: "refused", detail: "same native generation; stop denied" },
    { outcome: "uncertain", detail: "native acknowledgement lost" },
  ] as const)("recovers only after a definitive native stop refusal ($outcome)", async (result) => {
    await testLoop.withIsolatedSignals(async ({ captureSignal }) => {
      mocks.hostedStopExecute.mockResolvedValueOnce(result);
      const disposed = createDeferredCore();
      mocks.hostedStopDispose.mockImplementationOnce(() => disposed.promise);
      const { start, exited, runtime } = await mocks.createSignaledLoopHarness(undefined, true);
      const host = start.mock.calls[0]![0]!.hostLifecycle!;
      try {
        await host.request("stop", () => {});
        await waitForCalls(mocks.hostedStopDispose, 1);
        expect(start).toHaveBeenCalledOnce();
        expect(runtime.exit).not.toHaveBeenCalled();
        disposed.resolve();
        if (result.outcome === "refused") {
          await waitForCalls(start, 2);
          expect(runtime.exit).not.toHaveBeenCalled();
          await expect(host.request("restart", () => {})).resolves.toMatchObject({ ok: false });
          captureSignal("SIGINT")();
        }
        await expect(exited).resolves.toBe(result.outcome === "refused" ? 0 : 1);
        expect(start).toHaveBeenCalledTimes(result.outcome === "refused" ? 2 : 1);
        expect(mocks.gatewayLog.error).toHaveBeenCalledWith(expect.stringContaining(result.detail));
      } finally {
        disposed.resolve();
      }
    });
  });

  it("rejects an unclean replacement acquisition before admitting another lifecycle", async () => {
    await testLoop.withIsolatedSignals(async ({ captureSignal }) => {
      const { GatewayStartupCleanupError } = await import("../../gateway/server-shutdown.js");
      const startupError = new Error("replacement listener failed");
      const cleanupError = new Error("replacement required cleanup failed");
      const failure = new GatewayStartupCleanupError(startupError, cleanupError);
      let lockCallsAtFailure = 0;
      let cancellationsAtFailure = 0;
      let commitsAtFailure = 0;
      const start = vi
        .fn<LoopParams["start"]>()
        .mockResolvedValueOnce(testLoop.createGatewayServer(testLoop.createCloseMock()))
        .mockImplementationOnce(async () => {
          lockCallsAtFailure = mocks.acquireGatewayLock.mock.calls.length;
          cancellationsAtFailure = mocks.cancelManagedServiceUpdateHandoff.mock.calls.length;
          commitsAtFailure = mocks.commitManagedServiceUpdateHandoff.mock.calls.length;
          throw failure;
        });
      const onRestartStartupFailure = vi.fn();
      const { runtime, exited, completeBoot, loop } = launchLoop(start, {
        onRestartStartupFailure,
      });
      const rejected = vi.fn<(error: unknown) => void>();
      const settled = loop.catch(rejected);
      let stop: (() => void) | undefined;
      try {
        await waitForCalls(start, 1);
        await waitForLoopTurn();
        stop = captureSignal("SIGTERM");
        captureSignal("SIGUSR2")();
        await testLoop.waitForLoopCondition(
          () =>
            rejected.mock.calls.length > 0 ||
            mocks.gatewayLog.error.mock.calls.some(([message]) =>
              String(message).startsWith("gateway startup failed:"),
            ),
          "expected replacement acquisition failure",
        );
        expect(rejected).toHaveBeenCalledExactlyOnceWith(failure);
        await expect(loop).rejects.toBe(failure);
        expect(start).toHaveBeenCalledTimes(2);
        expect(onRestartStartupFailure).not.toHaveBeenCalled();
        expect(mocks.acquireGatewayLock).toHaveBeenCalledTimes(lockCallsAtFailure);
        expect(mocks.cancelManagedServiceUpdateHandoff).toHaveBeenCalledTimes(
          cancellationsAtFailure,
        );
        expect(mocks.commitManagedServiceUpdateHandoff).toHaveBeenCalledTimes(commitsAtFailure);
        expect(completeBoot).toHaveBeenCalledWith({
          outcome: "startup_failed",
          reason: expect.stringContaining(startupError.message),
        });
        expect(runtime.exit).not.toHaveBeenCalled();
      } finally {
        if (rejected.mock.calls.length === 0 && stop) {
          stop();
          await exited;
        }
        if (rejected.mock.calls.length > 0) {
          await settled;
        }
      }
    });
  });

  it("cancels and joins triage before stopping a failed in-process restart", async () => {
    await testLoop.withIsolatedSignals(async ({ captureSignal }) => {
      const triage = testLoop.createLifecycleGate();
      let triageSignal: AbortSignal | undefined;
      const start = vi
        .fn()
        .mockResolvedValueOnce(testLoop.createGatewayServer(testLoop.createCloseMock()))
        .mockRejectedValueOnce(new Error("replacement startup failed"));
      const { runtime, exited } = launchLoop(start, {
        onRestartStartupFailure: async (_error, signal) => {
          triageSignal = signal;
          await triage.wait();
        },
      });
      await waitForCalls(start, 1);
      captureSignal("SIGUSR2")();
      await triage.entered;
      captureSignal("SIGINT")();
      try {
        expect(triageSignal?.aborted).toBe(true);
        expect(runtime.exit).not.toHaveBeenCalled();
      } finally {
        triage.release();
      }
      await expect(exited).resolves.toBe(0);
      expect(start).toHaveBeenCalledTimes(2);
    });
  });

  registerGatewayStartupFailureTests(mocks.gatewayLog, fixtures);

  registerGracefulGatewayShutdownTests(fixtures);

  it.each(["close", "native stop"])(
    "records the thrown %s error during a hosted stop",
    async (step) => {
      await testLoop.withIsolatedSignals(async () => {
        const error = new TypeError("fixture hosted stop failed");
        const { close, start, exited } = await mocks.createSignaledLoopHarness(undefined, true);
        if (step === "close") {
          close.mockRejectedValueOnce(error);
        } else {
          mocks.hostedStopExecute.mockRejectedValueOnce(error);
        }
        const host = start.mock.calls[0]?.[0]?.hostLifecycle;
        expect(host).toBeDefined();
        await expect(host?.request("stop", () => {})).resolves.toMatchObject({ ok: true });
        await expect(exited).resolves.toBe(1);
        expect(mocks.writeDiagnosticStabilityBundleForFailureSync).toHaveBeenCalledWith(
          step === "close" ? "gateway.stop_close_failed" : "gateway.stop_native_unconfirmed",
          error,
          { shutdownStep: step === "close" ? "gateway-server-close" : "hosted-gateway-stop" },
        );
      });
    },
  );

  registerGatewayLogSettlementTests(fixtures);

  it("exits instead of reusing a failed lifecycle after managed restoration", async () => {
    mocks.consumeGatewayRestartIntent.mockReturnValueOnce({
      reason: "update.run",
      successorOwner: managedUpdateSuccessorOwner,
    });
    mocks.cancelManagedServiceUpdateHandoff
      .mockResolvedValueOnce("restart-after-exit")
      .mockResolvedValueOnce("restored-in-process");
    mocks.commitManagedServiceUpdateHandoff.mockResolvedValueOnce(false);
    await testLoop.withIsolatedSignals(async ({ captureSignal }) => {
      const close = vi.fn<GatewayCloseFn>(async () => {
        throw new TypeError("close owner failed");
      });
      const { start, runtime, exited } = await mocks.createSignaledLoopHarness(undefined, false, {
        close,
      });
      const stop = captureSignal("SIGINT");
      try {
        captureSignal("SIGUSR2")();
        await testLoop.waitForLoopCondition(
          () => runtime.exit.mock.calls.length > 0 || start.mock.calls.length > 1,
          "expected restart close failure to exit or start a new lifecycle",
        );
        expect(runtime.exit).toHaveBeenCalledWith(1);
        await expect(exited).resolves.toBe(1);
        expect(start).toHaveBeenCalledOnce();
        expect(mocks.gatewayLog.error).toHaveBeenCalledWith(
          "shutdown step failed (gateway server close): close owner failed",
        );
      } finally {
        if (runtime.exit.mock.calls.length === 0) {
          stop();
        }
        await exited;
      }
    });
  });

  registerShutdownCompletionTests(fixtures);

  registerGatewayRestartOwnershipTests(fixtures);

  it("resets runtime state and retires cron work for each SIGUSR2 iteration", async () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    mocks.markUpdateRestartSentinelFailure.mockClear();
    const firstCronDrain = createDeferredCore<{ drained: boolean; active: number }>();
    mocks.waitForActiveCronTaskRuns.mockImplementationOnce(() => firstCronDrain.promise);
    mocks.waitForActiveCronJobs.mockResolvedValueOnce({ drained: false, active: 1 });

    await testLoop
      .withIsolatedSignals(async ({ captureSignal }) => {
        const closeFirst = testLoop.createCloseMock();
        const closeSecond = testLoop.createCloseMock();
        const closeThird = testLoop.createCloseMock();
        const lifecycleSlot = resolveGlobalMap<string, number>(
          Symbol("run-loop-lifecycle-slot"),
          (state) => state.clear(),
        );
        const agentEventsActual = await vi.importActual<
          typeof import("../../infra/agent-events.js")
        >("../../infra/agent-events.js");
        const firstAgentEventGeneration = agentEventsActual.getAgentEventLifecycleGeneration();

        const { start, started: startedFirst } = testLoop.createSignaledStart(closeFirst);
        const startedSecond = createDeferredCore();
        const startedThird = createDeferredCore();
        start.mockImplementationOnce(start.getMockImplementation()!);
        let secondAgentEventGeneration: string | undefined;
        let secondRestartDrainSignal: AbortSignal | undefined;
        start.mockImplementationOnce(async () => {
          expect(lifecycleSlot.size).toBe(0);
          secondAgentEventGeneration = agentEventsActual.getAgentEventLifecycleGeneration();
          secondRestartDrainSignal = gatewayWorkAdmissionActual.getGatewayRestartDrainSignal();
          expect(secondRestartDrainSignal.aborted).toBe(false);
          lifecycleSlot.set("second", 2);
          startedSecond.resolve();
          return testLoop.createGatewayServer(closeSecond);
        });

        start.mockImplementationOnce(async () => {
          expect(lifecycleSlot.size).toBe(0);
          startedThird.resolve();
          return testLoop.createGatewayServer(closeThird);
        });

        const { exited } = launchLoop(start);

        await startedFirst;
        lifecycleSlot.set("first", 1);
        const restartSignal = captureSignal("SIGUSR2");
        const sigterm = captureSignal("SIGTERM");
        expect(start).toHaveBeenCalledTimes(1);
        await waitForLoopTurn();

        restartSignal();

        await waitForCalls(mocks.waitForActiveCronTaskRuns, 1);
        restartSignal();
        firstCronDrain.resolve({ drained: true, active: 0 });
        await startedSecond.promise;
        expect(secondAgentEventGeneration).not.toBe(firstAgentEventGeneration);

        testLoop.expectRestartCloseCall(closeFirst);
        await startedThird.promise;
        expect(secondRestartDrainSignal?.aborted).toBe(true);
        const thirdAgentEventGeneration = agentEventsActual.getAgentEventLifecycleGeneration();
        expect(thirdAgentEventGeneration).not.toBe(secondAgentEventGeneration);
        expect(gatewayWorkAdmissionActual.isGatewayWorkAdmissionClosed()).toBe(false);
        await waitForLoopTurn();
        testLoop.expectRestartCloseCall(closeSecond);
        expect(mocks.markGatewayRestartHandled).toHaveBeenCalledTimes(2);
        expect(mocks.waitForActiveCronTaskRuns).toHaveBeenCalledTimes(2);
        expect(mocks.waitForActiveCronJobs).toHaveBeenCalledTimes(2);
        expect(mocks.advanceCronActiveJobGeneration).toHaveBeenCalledTimes(2);
        expect(mocks.retireActiveCronTaskRunTracking).toHaveBeenCalledTimes(2);
        expect(mocks.resetCronActiveJobs).toHaveBeenCalledTimes(2);
        expect(mocks.clearRuntimeConfigSnapshot).toHaveBeenCalledTimes(2);
        expect(mocks.resetGatewaySuspendCoordinatorForLifecycleRestart).toHaveBeenCalledTimes(2);
        expect(mocks.resetGatewayRestartStateForInProcessRestart).toHaveBeenCalledTimes(2);
        expect(mocks.abortActiveCronTaskRuns).toHaveBeenCalledTimes(4);
        expect(mocks.acquireGatewayLock).toHaveBeenCalledTimes(3);
        expectBefore(mocks.advanceCronActiveJobGeneration, mocks.abortActiveCronTaskRuns, 0, 1);
        expectBefore(mocks.abortActiveCronTaskRuns, closeFirst);
        expectBefore(mocks.waitForActiveCronJobs, mocks.retireActiveCronTaskRunTracking);
        expectBefore(mocks.retireActiveCronTaskRunTracking, mocks.resetCronActiveJobs);
        expect(mocks.abortActiveCronTaskRuns).toHaveBeenCalledWith(undefined);
        expect(mocks.waitForActiveCronTaskRuns).toHaveBeenCalledWith(1_000);
        expect(mocks.waitForActiveCronJobs).toHaveBeenCalledWith(1_000);
        expect(mocks.gatewayLog.warn).toHaveBeenCalledWith(
          "cron run drain timed out during restart lifecycle reset after retiring old cron admission; 0 task handle(s) and 1 active marker(s) remain after aborting old cron runs",
        );

        sigterm();
        await expect(exited).resolves.toBe(0);
        testLoop.expectStopCloseCall(closeThird);
      })
      .finally(() => clock.mockRestore());
  });

  it.each([false, true])(
    "processes SIGUSR2 queued before startup returns a server (startup fails: %s)",
    async (fails) => {
      await testLoop.withIsolatedSignals(async ({ captureSignal }) => {
        const firstClose = testLoop.createCloseMock();
        const enterStartup = createDeferredCore();
        const startedReplacement = createDeferredCore();
        const start = vi.fn<LoopParams["start"]>();
        if (fails) {
          start.mockResolvedValueOnce(testLoop.createGatewayServer(firstClose));
        }
        start.mockImplementationOnce(async () => {
          await enterStartup.promise;
          captureSignal("SIGUSR2")();
          await waitForCalls(mocks.markGatewayRestartHandled, fails ? 2 : 1);
          expect(gatewayWorkAdmissionActual.isGatewayWorkAdmissionClosed()).toBe(true);
          if (fails) {
            throw new Error("restart startup failed");
          }
          return testLoop.createGatewayServer(firstClose);
        });
        start.mockImplementationOnce(async () => {
          startedReplacement.resolve();
          return testLoop.createGatewayServer(testLoop.createCloseMock());
        });
        const { exited } = launchLoop(start);
        await waitForLoopTurn();
        const sigterm = captureSignal("SIGTERM");
        try {
          if (fails) {
            captureSignal("SIGUSR2")();
          }
          enterStartup.resolve();
          await startedReplacement.promise;
          expect(start).toHaveBeenCalledTimes(fails ? 3 : 2);
          testLoop.expectRestartCloseCall(firstClose);
          expect(gatewayWorkAdmissionActual.isGatewayWorkAdmissionClosed()).toBe(false);
          expect(mocks.markGatewayRestartHandled).toHaveBeenCalledTimes(fails ? 2 : 1);
          expect(mocks.resetGatewaySuspendCoordinatorForLifecycleRestart).toHaveBeenCalledTimes(
            fails ? 2 : 1,
          );
          expect(mocks.resetGatewayRestartStateForInProcessRestart).toHaveBeenCalledTimes(
            fails ? 2 : 1,
          );
          expect(mocks.acquireGatewayLock).toHaveBeenCalledTimes(fails ? 3 : 2);
          if (fails) {
            expect(mocks.gatewayLog.error).toHaveBeenCalledWith(
              expect.stringContaining("gateway startup failed: restart startup failed."),
            );
          }
        } finally {
          enterStartup.resolve();
          sigterm();
          await expect(exited).resolves.toBe(0);
        }
      });
    },
  );

  it("expires a queued startup restart using the refreshed budget after an update upgrade", async () => {
    mocks.peekGatewayRestartReason.mockReturnValue(undefined);
    process.env.OPENCLAW_SYSTEMD_UNIT = "openclaw-gateway.service";
    testLoop.setPlatform("linux");
    mocks.systemctl.mockResolvedValue(testLoop.systemdReply());
    await testLoop.withLifecycleClock(async () => {
      await testLoop.withIsolatedSignals(async ({ captureSignal }) => {
        const close = vi.fn(async () => {});
        const startup = testLoop.createLifecycleGate();
        const start = vi.fn(async () => {
          await startup.wait();
          return testLoop.createGatewayServer(close);
        });

        const { runtime, exited, completeBoot } = launchLoop(start);
        await vi.advanceTimersByTimeAsync(0);
        await startup.entered;
        const restartSignal = captureSignal("SIGUSR2");

        const refreshed = testLoop.systemdReply("330s");
        mocks.systemctl.mockResolvedValue(refreshed);
        const query = createDeferredCore<typeof refreshed>();
        mocks.systemctl.mockImplementationOnce(() => query.promise);
        restartSignal();
        await vi.advanceTimersByTimeAsync(0);
        mocks.peekGatewayRestartReason.mockReturnValue("update.run");
        mocks.consumeGatewayRestartIntent.mockReturnValueOnce({
          reason: "update.run",
          force: true,
        });
        restartSignal();
        await vi.advanceTimersByTimeAsync(0);
        expect(mocks.gatewayLog.info).toHaveBeenCalledWith(
          "received SIGUSR2 during shutdown; upgrading to update.run",
        );
        query.resolve(refreshed);
        await vi.advanceTimersByTimeAsync(0);
        expect(mocks.markGatewayRestartHandled).toHaveBeenCalledTimes(2);
        expect(gatewayWorkAdmissionActual.isGatewayWorkAdmissionClosed()).toBe(true);
        expect(runtime.exit).not.toHaveBeenCalled();

        await testLoop.advanceWithoutCalls(324_999, runtime.exit);
        await vi.advanceTimersByTimeAsync(1);

        expect(runtime.exit).not.toHaveBeenCalled();
        startup.release();
        await expect(exited).resolves.toBe(1);
        expect(completeBoot).toHaveBeenCalledWith({
          outcome: "forced_stop",
          reason: "gateway.restart_startup_request_timeout",
        });
        expect(close).toHaveBeenCalledExactlyOnceWith({
          retainSharedState: true,
          reason: "gateway stopping",
        });
        expect(start).toHaveBeenCalledTimes(1);
        expect(mocks.gatewayLog.error).toHaveBeenCalledWith(
          "startup restart request timed out before gateway returned a close handle; exiting for supervisor recovery",
        );
      });
    });
  });

  it.each(["restart-then-stop", "cleanup-failure", "repaired-systemd"] as const)(
    "joins admitted startup cleanup for %s before exiting",
    async (scenario) => {
      if (scenario === "repaired-systemd") {
        process.env.OPENCLAW_SYSTEMD_UNIT = "openclaw-gateway.service";
        mocks.systemctl.mockResolvedValue(testLoop.systemdReply());
      }
      await testLoop.withIsolatedSignals(async ({ captureSignal }) => {
        const entered = createDeferredCore<AbortSignal>();
        const cleanup = createDeferredCore();
        const cleanupFailure = new Error("startup snapshot cleanup failed");
        const close = testLoop.createCloseMock();
        const start: LoopParams["start"] = async (options) => {
          await options!.startupOperation!(async (signal) => {
            entered.resolve(signal);
            await new Promise<void>((resolve) => {
              signal.addEventListener("abort", () => resolve(), { once: true });
            });
            await cleanup.promise;
            throw scenario === "cleanup-failure" ? cleanupFailure : signal.reason;
          });
          return testLoop.createGatewayServer(close);
        };
        const { runtime, exited, completeBoot, loop } = launchLoop(start);
        const settled = Promise.allSettled([loop]);
        const signal = await entered.promise;
        const stopSignal = scenario === "repaired-systemd" ? "SIGTERM" : "SIGINT";
        if (scenario === "repaired-systemd") {
          mocks.systemctl.mockResolvedValue(testLoop.systemdReply("330s"));
          vi.useFakeTimers();
        }
        const flush = async () => {
          if (scenario === "repaired-systemd") {
            await vi.advanceTimersByTimeAsync(0);
          } else {
            await waitForLoopTurn();
          }
        };
        try {
          if (scenario === "restart-then-stop") {
            captureSignal("SIGUSR2")();
            await testLoop.waitForLoopCondition(
              () => mocks.markGatewayRestartHandled.mock.calls.length > 0,
              "expected queued startup restart",
            );
            expect(signal.aborted).toBe(false);
          }
          captureSignal(stopSignal)();
          await flush();
          expect(signal.aborted).toBe(true);
          // A duplicate signal cannot bypass the already admitted cleanup join.
          captureSignal(stopSignal)();
          if (scenario === "repaired-systemd") {
            await vi.advanceTimersByTimeAsync(2_999);
          }
          await flush();
          testLoop.expectUncalled(runtime.exit, completeBoot);
          cleanup.resolve();
          await flush();
          if (scenario === "cleanup-failure") {
            expect(await settled).toEqual([{ status: "rejected", reason: cleanupFailure }]);
            expect(completeBoot).toHaveBeenCalledExactlyOnceWith({
              outcome: "forced_stop",
              reason: "gateway.stop_close_failed",
            });
          } else {
            await expect(exited).resolves.toBe(0);
            expect(await settled).toEqual([{ status: "fulfilled", value: 0 }]);
            expect(completeBoot).toHaveBeenCalledExactlyOnceWith({
              outcome: "clean_stop",
              reason: `stop (${stopSignal})`,
            });
          }
          expect(close).not.toHaveBeenCalled();
        } finally {
          if (!signal.aborted) {
            captureSignal("SIGINT")();
          }
          cleanup.resolve();
          await flush();
          await settled;
          vi.useRealTimers();
        }
      });
    },
  );

  it.each([
    { signal: "SIGTERM", cleanStop: true },
    { signal: "SIGKILL", cleanStop: false },
  ] as const)(
    "joins an accepted stop before classifying an independent startup worker: $signal",
    async ({ signal, cleanStop }) => {
      const { SqliteIntegrityWorkerInterruptedError } =
        await import("../../infra/sqlite-integrity-worker-error.js");
      await testLoop.withIsolatedSignals(async ({ captureSignal }) => {
        const inspection = testLoop.createLifecycleGate();
        const failure = new SqliteIntegrityWorkerInterruptedError(signal, "starting");
        const close = testLoop.createCloseMock();
        const { runtime, exited, completeBoot, loop } = launchLoop(async () => {
          await inspection.wait();
          return testLoop.createGatewayServer(close);
        });
        const settled = Promise.allSettled([loop]);
        try {
          await inspection.entered;
          captureSignal("SIGTERM")();
          await waitForLoopTurn();
          expect(runtime.exit).not.toHaveBeenCalled();
          if (cleanStop) {
            expect(completeBoot).not.toHaveBeenCalled();
          }
          inspection.reject(failure);
          if (cleanStop) {
            await expect(exited).resolves.toBe(0);
            expect(await settled).toEqual([{ status: "fulfilled", value: 0 }]);
            expect(completeBoot).toHaveBeenCalledExactlyOnceWith({
              outcome: "clean_stop",
              reason: "stop (SIGTERM)",
            });
          } else {
            expect(await settled).toEqual([{ status: "rejected", reason: failure }]);
            expect(completeBoot).toHaveBeenCalledWith({
              outcome: "startup_failed",
              reason: failure.message,
            });
          }
          expect(close).not.toHaveBeenCalled();
        } finally {
          inspection.reject(failure);
          await settled;
          if (cleanStop) {
            await exited;
          }
        }
      });
    },
  );

  it.each(["stopped", "started"] as const)(
    "refuses retained startup work after %s",
    async (phase) => {
      await testLoop.withIsolatedSignals(async ({ captureSignal }) => {
        const entered = createDeferredCore<GatewayStartupOperation>();
        const resumeStartup = createDeferredCore();
        const close = testLoop.createCloseMock();
        const acquireResource = vi.fn(async () => {});
        const start: LoopParams["start"] = async (options) => {
          entered.resolve(options!.startupOperation!);
          if (phase === "stopped") {
            await resumeStartup.promise;
            await options!.startupOperation!(acquireResource);
          }
          return testLoop.createGatewayServer(close);
        };
        const { runtime, exited, loop } = launchLoop(start);
        const observed = loop.catch(() => {});
        const startupOperation = await entered.promise;
        try {
          if (phase === "stopped") {
            captureSignal("SIGINT")();
            await waitForLoopTurn();
            expect(runtime.exit).not.toHaveBeenCalled();
          } else {
            await waitForLoopTurn();
          }
          await expect(startupOperation(acquireResource)).rejects.toMatchObject({
            name: "AbortError",
          });
          expect(acquireResource).not.toHaveBeenCalled();
        } finally {
          resumeStartup.resolve();
          if (phase === "started") {
            captureSignal("SIGINT")();
            await exited;
          } else {
            await observed;
          }
        }
      });
    },
  );

  it.each([true, false])(
    "clears the SIGUSR2 token before applying external restart policy (allowed: %s)",
    async (allowed) => {
      mocks.consumeGatewayRestartAuthorization.mockReturnValueOnce(false);
      mocks.isGatewayRestartExternallyAllowed.mockReturnValueOnce(allowed);
      await mocks.withRunningGateway(async ({ captureSignal, close, start }) => {
        const restartDrainSignal = gatewayWorkAdmissionActual.getGatewayRestartDrainSignal();
        captureSignal("SIGUSR2")();
        await waitForLoopTurn();
        expect(mocks.markGatewayRestartHandled).toHaveBeenCalledOnce();
        expect(close).not.toHaveBeenCalled();
        expect(start).toHaveBeenCalledOnce();
        if (allowed) {
          expect(mocks.scheduleGatewayRestart).toHaveBeenCalledWith({
            delayMs: 0,
            reason: "SIGUSR2",
          });
          expect(mocks.markGatewayRestartHandled.mock.invocationCallOrder[0]).toBeLessThan(
            mocks.scheduleGatewayRestart.mock.invocationCallOrder[0] ?? 0,
          );
        } else {
          expect(mocks.scheduleGatewayRestart).not.toHaveBeenCalled();
          expect(restartDrainSignal.aborted).toBe(false);
          expect(gatewayWorkAdmissionActual.isGatewayRestartDraining()).toBe(false);
          expect(mocks.gatewayLog.warn.mock.calls).toEqual([
            ["SIGUSR2 restart ignored (not authorized; commands.restart=false)."],
            [
              "An unauthorized SIGUSR2 restart signal was received and ignored. " +
                "If a pending gateway restart needs to be applied, run `openclaw gateway restart` " +
                "or restart the gateway through your service manager.",
            ],
          ]);
        }
      });
    },
  );

  it.each([true, false])(
    "consumes file-intent SIGUSR2 and cancels pending reloads (authorized=%s)",
    async (authorized) => {
      mocks.consumeGatewayRestartIntentPayload.mockResolvedValueOnce({
        force: true,
        reason: "file-intent restart",
      });
      mocks.consumeGatewayRestartAuthorization.mockReturnValueOnce(authorized);

      await mocks.withRunningGateway(async ({ captureSignal, start, exited }) => {
        captureSignal("SIGUSR2")();
        await waitForCalls(start, 2);

        expect(mocks.abortPendingChannelReloads).toHaveBeenCalledOnce();
        expect(mocks.consumeGatewayRestartAuthorization).toHaveBeenCalledOnce();
        expect(mocks.markGatewayRestartHandled).toHaveBeenCalledOnce();
        expect(start).toHaveBeenCalledTimes(2);

        captureSignal("SIGINT")();
        await expect(exited).resolves.toBe(0);
      });
    },
  );

  it("exits when lock reacquire fails during in-process restart fallback", async () => {
    mocks.peekGatewayRestartReason.mockReturnValue(undefined);

    await testLoop.withIsolatedSignals(async ({ captureSignal }) => {
      const lockRelease = vi.fn(async () => {});
      mocks.acquireGatewayLock
        .mockResolvedValueOnce({
          release: lockRelease,
        })
        .mockRejectedValueOnce(
          new Error("failed to acquire gateway state ownership", {
            cause: new Error("owner lease inspection failed", {
              cause: new Error("fixture native read failed"),
            }),
          }),
        );

      mocks.restartGatewayProcessWithFreshPid.mockReturnValueOnce({
        mode: "disabled",
      });

      const { start, exited } = await mocks.createSignaledLoopHarness();
      const restartSignal = captureSignal("SIGUSR2");
      restartSignal();

      await expect(exited).resolves.toBe(1);
      expect(mocks.acquireGatewayLock).toHaveBeenCalledTimes(2);
      expect(start).toHaveBeenCalledTimes(1);
      expect(mocks.gatewayLog.error).toHaveBeenCalledWith(
        "failed to reacquire gateway lock for in-process restart: failed to acquire gateway state ownership | owner lease inspection failed | fixture native read failed",
      );
    });
  });

  testLoop.registerUpdateRespawnProgressTests(fixtures);

  registerUpdateRespawnTests(fixtures);

  it("keeps SIGTERM restart ownership when an update arrives during shutdown", async () => {
    mocks.consumeGatewayRestartIntentPayload.mockResolvedValueOnce({ reason: "gateway.restart" });
    mocks.peekGatewayRestartReason.mockReturnValueOnce("update.run");
    const closing = createDeferred();
    const close = vi.fn<GatewayCloseFn>(() => closing.promise);

    await testLoop.withIsolatedSignals(async ({ captureSignal }) => {
      const completeBoot = vi.fn();
      const { start, runtime, exited } = await mocks.createSignaledLoopHarness(undefined, false, {
        close,
        completeBoot,
      });
      try {
        captureSignal("SIGTERM")();
        await waitForCalls(close, 1);
        captureSignal("SIGUSR2")();
        await waitForCalls(mocks.markGatewayRestartHandled, 1);
        closing.resolve();
        await testLoop.waitForLoopCondition(
          () => runtime.exit.mock.calls.length > 0 || start.mock.calls.length > 1,
          "SIGTERM restart did not finish",
        );
        expect(start).toHaveBeenCalledOnce();
        await expect(exited).resolves.toBe(0);
        expect(completeBoot).toHaveBeenCalledWith({
          outcome: "planned_restart",
          reason: "restart (SIGTERM: gateway.restart)",
        });
        testLoop.expectUncalled(
          mocks.restartGatewayProcessWithFreshPid,
          mocks.respawnGatewayProcessForUpdate,
        );
      } finally {
        closing.resolve();
      }
    });
  });

  it.each(["SIGTERM", "SIGINT"] as const)(
    "exits instead of restarting when %s arrives while an in-place restart drains",
    async (stopSignal) => {
      const closing = createDeferred();
      const close = vi.fn<GatewayCloseFn>(() => closing.promise);

      await testLoop.withIsolatedSignals(async ({ captureSignal }) => {
        const completeBoot = vi.fn();
        const { start, runtime, exited } = await mocks.createSignaledLoopHarness(undefined, false, {
          close,
          completeBoot,
        });
        try {
          captureSignal("SIGUSR2")();
          await waitForCalls(close, 1);
          captureSignal(stopSignal)();
          // A repeated stop stays a no-op for the shutdown that is already exiting.
          captureSignal(stopSignal)();
          closing.resolve();
          await testLoop.waitForLoopCondition(
            () => runtime.exit.mock.calls.length > 0 || start.mock.calls.length > 1,
            "restart drain did not settle",
          );
          expect(start).toHaveBeenCalledOnce();
          await expect(exited).resolves.toBe(0);
          expect(close).toHaveBeenCalledOnce();
          expect(mocks.gatewayLog.info).toHaveBeenCalledWith(
            `received ${stopSignal} during shutdown; finishing shutdown without restart`,
          );
          expect(completeBoot).toHaveBeenLastCalledWith({
            outcome: "clean_stop",
            reason: `stop (${stopSignal})`,
          });
        } finally {
          closing.resolve();
          if (start.mock.calls.length > 1) {
            captureSignal("SIGINT")();
            await exited;
          }
        }
      });
    },
  );

  it.each(["close", "lock release"] as const)(
    "upgrades an accepted restart when an update arrives during %s",
    async (phase) => {
      mocks.peekGatewayRestartReason
        .mockReturnValueOnce("config.patch")
        .mockReturnValueOnce("update.auto");
      mocks.restartGatewayProcessWithFreshPid.mockReturnValueOnce({ mode: "supervised" });
      const gate = testLoop.createLifecycleGate();
      if (phase === "close") {
        testLoop.setPlatform("freebsd");
      } else {
        mocks.acquireGatewayLock.mockResolvedValueOnce({ release: vi.fn(gate.wait) });
      }
      process.env.OPENCLAW_SUPERVISOR_MODE = "external";
      try {
        await mocks.withRunningGateway(async ({ captureSignal, close, exited }) => {
          if (phase === "close") {
            close.mockImplementationOnce(gate.wait);
          }
          captureSignal("SIGUSR2")();
          await gate.entered;
          captureSignal("SIGUSR2")();
          await waitForCalls(mocks.markGatewayRestartHandled, 2);
          gate.release();
          await expect(exited).resolves.toBe(0);
          expect(mocks.restartGatewayProcessWithFreshPid).toHaveBeenCalledOnce();
          mocks.expectRestartHandoffCall({
            restartKind: "update-process",
            reason: "update.auto",
            supervisorMode: "external",
          });
        }, phase === "close");
      } finally {
        gate.release();
        delete process.env.OPENCLAW_SUPERVISOR_MODE;
      }
    },
  );

  it.each(["replacement owner", "broken control pipe"] as const)(
    "reopens admission only after exact helper cancellation for %s",
    async (scenario) => {
      const replacement = scenario === "replacement owner";
      const replacementOwner = { ...managedUpdateSuccessorOwner, handoffId: "replacement-handoff" };
      mocks.consumeGatewayRestartIntent.mockReturnValueOnce({
        reason: "update.run",
        successorOwner: managedUpdateSuccessorOwner,
      });
      const helper = testLoop.createLifecycleGate();
      if (replacement) {
        mocks.consumeGatewayRestartIntent.mockReturnValueOnce({
          reason: "update.auto",
          successorOwner: replacementOwner,
        });
        mocks.cancelManagedServiceUpdateHandoff
          .mockResolvedValueOnce("restored-in-process")
          .mockResolvedValueOnce("restored-in-process");
        mocks.commitManagedServiceUpdateHandoff.mockImplementationOnce(async () => {
          await helper.wait();
          return true;
        });
      } else {
        mocks.requestManagedServiceUpdateHandoffPark.mockResolvedValueOnce(false);
        mocks.cancelManagedServiceUpdateHandoff.mockImplementationOnce(async () => {
          await helper.wait();
          return "restored-in-process";
        });
      }
      testLoop.setPlatform("linux");
      process.env.OPENCLAW_SERVICE_MARKER = "openclaw";
      process.env.OPENCLAW_SERVICE_KIND = "gateway";
      try {
        await mocks.withRunningGateway(async ({ captureSignal, start, runtime, exited }) => {
          const restartSignal = captureSignal("SIGUSR2");
          restartSignal();
          await helper.entered;
          if (replacement) {
            expect(mocks.commitManagedServiceUpdateHandoff).toHaveBeenCalledOnce();
            restartSignal();
            await waitForCalls(mocks.consumeGatewayRestartIntent, 2);
          } else {
            expect(mocks.cancelManagedServiceUpdateHandoff).toHaveBeenCalledOnce();
            expect(start).toHaveBeenCalledOnce();
            expect(gatewayWorkAdmissionActual.isGatewayWorkAdmissionClosed()).toBe(true);
          }
          helper.release();
          await waitForCalls(start, 2);
          if (replacement) {
            expect(mocks.requestManagedServiceUpdateHandoffPark).toHaveBeenCalledExactlyOnceWith(
              managedUpdateSuccessorOwner,
            );
            expect(mocks.commitManagedServiceUpdateHandoff).toHaveBeenCalledExactlyOnceWith(
              managedUpdateSuccessorOwner,
              "update",
            );
            expect(mocks.cancelManagedServiceUpdateHandoff.mock.calls.slice(0, 2)).toEqual([
              [managedUpdateSuccessorOwner],
              [replacementOwner],
            ]);
          } else {
            expect(mocks.cancelManagedServiceUpdateHandoff).toHaveBeenCalledExactlyOnceWith(
              managedUpdateSuccessorOwner,
            );
            expect(mocks.commitManagedServiceUpdateHandoff).not.toHaveBeenCalled();
          }
          expect(runtime.exit).not.toHaveBeenCalled();
          if (replacement) {
            expect(start).toHaveBeenCalledTimes(2);
          }
          expect(gatewayWorkAdmissionActual.isGatewayWorkAdmissionClosed()).toBe(false);
          captureSignal("SIGINT")();
          await expect(exited).resolves.toBe(0);
        });
      } finally {
        helper.release();
      }
    },
  );

  it("recovers a dead update child when readiness reports it stopped", async () => {
    mocks.peekGatewayRestartReason.mockReturnValue("update.run");
    const kill = vi.fn();
    mocks.respawnGatewayProcessForUpdate.mockReturnValueOnce({
      mode: "spawned",
      pid: 8888,
      child: Object.assign(testLoop.createUpdateRespawnChild(8888), { kill, exitCode: 1 }),
    });

    mocks.waitForGatewayHealthyRestart.mockResolvedValueOnce(
      mocks.respawnHealth({
        healthy: false,
        waitOutcome: "stopped-free",
        runtime: { status: "stopped" },
      }),
    );
    await mocks.withRunningGateway(
      async ({ captureSignal, start, exited }) => {
        captureSignal("SIGUSR2")();
        await waitForCalls(start, 2);

        expect(mocks.waitForGatewayHealthyRestart).toHaveBeenCalledWith(
          expect.objectContaining({ port: 18789, probeHosts: ["10.0.0.25"] }),
        );
        expect(kill).toHaveBeenCalledTimes(1);
        expect(mocks.markUpdateRestartSentinelFailure).toHaveBeenCalledWith("restart-unhealthy");
        expect(start).toHaveBeenCalledTimes(2);

        captureSignal("SIGTERM")();
        await expect(exited).resolves.toBe(0);
      },
      false,
      { lockPort: 18789, healthHost: "10.0.0.25" },
    );
  });

  it("catches SIGTERM handler errors, logs them, and falls back to stop (#83131)", async () => {
    mocks.consumeGatewayRestartIntentPayload.mockRejectedValueOnce(
      new Error("dynamic import failed"),
    );

    await mocks.withRunningGateway(async ({ captureSignal, close, runtime, exited }) => {
      captureSignal("SIGTERM")();

      await expect(exited).resolves.toBe(0);
      expect(mocks.gatewayLog.error).toHaveBeenCalledWith(
        "failed to handle SIGTERM: Error: dynamic import failed",
      );
      testLoop.expectStopCloseCall(close);
      expect(runtime.exit).toHaveBeenCalledWith(0);
    });
  });

  it("keeps a state-owner failure outside shutdown at error level", async () => {
    mocks.consumeGatewayRestartIntentPayload.mockRejectedValueOnce(
      new Error("OpenClaw state process owner is no longer current"),
    );

    await mocks.withRunningGateway(async ({ captureSignal, exited }) => {
      captureSignal("SIGTERM")();

      await expect(exited).resolves.toBe(0);
      expect(mocks.gatewayLog.error).toHaveBeenCalledWith(
        "failed to handle SIGTERM: Error: OpenClaw state process owner is no longer current",
      );
    });
  });

  it.each(["SIGUSR2", "SIGTERM"] as const)(
    "handles SIGTERM during %s shutdown without reopening restart-intent storage",
    async (signal) => {
      const closing = createDeferred();
      const close = vi.fn<GatewayCloseFn>(() => closing.promise);
      await testLoop.withIsolatedSignals(async ({ captureSignal }) => {
        const completeBoot = vi.fn();
        const { start, exited } = await mocks.createSignaledLoopHarness(undefined, false, {
          close,
          completeBoot,
        });
        try {
          captureSignal(signal)();
          await waitForCalls(close, 1);
          captureSignal("SIGTERM")();
          captureSignal("SIGTERM")();
          expect(
            mocks.gatewayLog.info.mock.calls.filter(
              ([message]) => message === "duplicate SIGTERM ignored",
            ),
          ).toHaveLength(1);
          closing.resolve();
          await expect(exited).resolves.toBe(0);
          expect(start).toHaveBeenCalledOnce();
          expect(mocks.consumeGatewayRestartIntentPayload).toHaveBeenCalledOnce();
          expect(mocks.gatewayLog.error).not.toHaveBeenCalled();
          expect(completeBoot).toHaveBeenLastCalledWith({
            outcome: "clean_stop",
            reason: "stop (SIGTERM)",
          });
        } finally {
          closing.resolve();
          if (start.mock.calls.length > 1) {
            captureSignal("SIGINT")();
          }
        }
      });
    },
  );

  it("recloses restart admission after a failed SIGUSR2 handler rolls it back", async () => {
    mocks.markGatewayRestartHandled.mockImplementationOnce(() => {
      throw new Error("restart token cleanup failed");
    });

    await mocks.withRunningGateway(async ({ captureSignal, close, start, exited }) => {
      const restartSignal = captureSignal("SIGUSR2");
      const sigterm = captureSignal("SIGTERM");

      restartSignal();
      await waitForCalls(mocks.rollbackGatewayRestartSignalAdmission, 1);

      restartSignal();
      await waitForCalls(start, 2);

      expect(close).toHaveBeenCalledTimes(1);
      expect(gatewayWorkAdmissionActual.isGatewayWorkAdmissionClosed()).toBe(false);

      sigterm();
      await expect(exited).resolves.toBe(0);
    });
  });
  it("waits for the launchd restart throttle before settling a successful handoff", async () => {
    testLoop.setPlatform("darwin");
    process.env.OPENCLAW_LAUNCHD_LABEL = "ai.openclaw.gateway";
    mocks.restartGatewayProcessWithFreshPid.mockReturnValueOnce({
      mode: "supervised",
      handoffSpawned: Promise.resolve(true),
    });
    await mocks.withRunningGateway(async ({ captureSignal, runtime, exited }) => {
      vi.useFakeTimers();
      captureSignal("SIGUSR2")();
      await testLoop.advanceWithoutCalls(1499, runtime.exit);
      await vi.advanceTimersByTimeAsync(1);
      await expect(exited).resolves.toBe(0);
      expect(runtime.exit).toHaveBeenCalledWith(0);
      mocks.expectRestartHandoffCall({
        restartKind: "full-process",
        reason: undefined,
        supervisorMode: "launchd",
      });
    });
  });
});

/* oxlint-disable max-lines -- TODO: split this grandfathered oversized file. */
