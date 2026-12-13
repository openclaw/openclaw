import { expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, withinTest } from "../../../test/helpers/promise.js";
import { GATEWAY_STARTUP_MAINTENANCE_REQUIRED_REASON } from "../../infra/startup-maintenance-required.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { setTestEnvValue } from "../../test-utils/env.js";
import { expectCallCount } from "./run-loop-cleanup.test-support.js";
import {
  createCloseMock,
  createGatewayServer,
  createRuntimeWithExitSignal,
  setPlatform,
  withIsolatedSignals,
  type UpdateRespawnFixtures,
} from "./run-loop.test-support.js";

export function registerGatewayStartupFailureSettlementTests(
  gatewayLog: ReturnType<typeof import("./run-loop.test-support.js").createGatewayLogger>,
  fixtures: Pick<
    UpdateRespawnFixtures,
    "hasManagedProviderLocalServices" | "stopManagedProviderLocalServices"
  >,
): void {
  const { hasManagedProviderLocalServices, stopManagedProviderLocalServices } = fixtures;
  it.each([
    "begin-boot",
    "start",
    "deferred-startup",
    "maintenance",
    "acquisition-cleanup",
    "wrapped-acquisition-cleanup",
    "returned-handle-close",
    "stopped-daemon",
    "message-only-error",
    "stopped-daemon-cleanup",
    "truncated-reason",
  ] as const)("settles process snapshot ownership after %s failure", async (phase) => {
    const retainResources = phase.endsWith("cleanup") || phase === "returned-handle-close";
    const { GatewayStartupCleanupError } = await import("../../gateway/server-shutdown.js");
    const { retainSnapshotWork } = await import("../../infra/sqlite-readonly-location-cleanup.js");
    const { SessionStoreMigrationRequiredError } =
      await import("../../config/sessions/migration-required.js");
    const { runGatewayLoop } = await import("./run-loop.js");
    const { TailscaleBackendStoppedError } =
      await import("../../infra/tailscale-backend-stopped-error.js");
    const stopped = new TailscaleBackendStoppedError();
    const failure =
      phase === "maintenance"
        ? new SessionStoreMigrationRequiredError("fixture maintenance required")
        : phase.startsWith("stopped-daemon")
          ? stopped
          : phase === "message-only-error"
            ? new Error(stopped.message)
            : phase === "truncated-reason"
              ? new Error(`${"a".repeat(499)}😀tail`)
              : new Error("fixture initial startup refused");
    const cleanupFailure = new Error("native cleanup unconfirmed");
    const retained = new GatewayStartupCleanupError(failure, cleanupFailure);
    const wrapped = new Error("wrapped startup failure", { cause: retained });
    const snapshotStopped = createDeferredCore();
    const snapshotReleased = createDeferredCore();
    const stopSnapshot = vi.fn(() => snapshotStopped.resolve());
    const receipt = vi.fn();
    const completeBoot = vi.fn<NonNullable<Parameters<typeof runGatewayLoop>[0]["completeBoot"]>>();
    const close = createCloseMock();
    let snapshotWork: Promise<void> | undefined;
    const retainSnapshot = () => {
      snapshotWork = retainSnapshotWork(snapshotReleased.promise, stopSnapshot);
    };
    hasManagedProviderLocalServices.mockReturnValue(true);
    const start = vi.fn<Parameters<typeof runGatewayLoop>[0]["start"]>(async (options) => {
      retainSnapshot();
      if (retainResources) {
        if (phase !== "returned-handle-close") {
          throw phase === "wrapped-acquisition-cleanup" ? wrapped : retained;
        }
        return createGatewayServer(() => Promise.reject(cleanupFailure), Promise.reject(failure));
      }
      if (phase === "deferred-startup") {
        return createGatewayServer(close, Promise.reject(failure));
      }
      return await options!.startupOperation!(() => Promise.reject(failure));
    });
    await withIsolatedSignals(async () => {
      const loop = runGatewayLoop({
        start,
        beginBoot:
          phase === "begin-boot"
            ? async () => {
                retainSnapshot();
                throw failure;
              }
            : undefined,
        onProcessResourcesSettled: receipt,
        completeBoot,
      });
      const outcome = loop.then(
        () => undefined,
        (error: unknown) => error,
      );
      try {
        if (retainResources) {
          if (phase === "wrapped-acquisition-cleanup") {
            await expect(loop).rejects.toBe(wrapped);
          } else {
            await expect(loop).rejects.toMatchObject({
              name: "GatewayStartupCleanupError",
              errors: [failure, cleanupFailure],
            });
          }
          expectCallCount(0, stopManagedProviderLocalServices, stopSnapshot);
          expect(receipt).toHaveBeenCalledExactlyOnceWith("retained");
        } else {
          await awaitGateBeforeSettlement(
            snapshotStopped.promise,
            outcome,
            "startup failure returned before draining its process snapshot owner",
          );
          expect(stopManagedProviderLocalServices).toHaveBeenCalledOnce();
          expect(close).toHaveBeenCalledTimes(phase === "deferred-startup" ? 1 : 0);
          expect(start).toHaveBeenCalledTimes(phase === "begin-boot" ? 0 : 1);
          expect(receipt).not.toHaveBeenCalled();
          snapshotReleased.resolve();
          await expect(loop).rejects.toBe(failure);
          expect(receipt).toHaveBeenCalledExactlyOnceWith("drained");
        }
        if (phase === "truncated-reason") {
          const reason = completeBoot.mock.calls[0]?.[0]?.reason ?? "";
          expect(reason).toHaveLength(499);
          expect(Buffer.from(reason).toString()).toBe(reason);
        } else if (phase.startsWith("stopped-daemon") || phase === "message-only-error") {
          expect(completeBoot).toHaveBeenCalledWith({
            outcome: "startup_failed",
            reason: retainResources
              ? expect.stringContaining("native cleanup unconfirmed")
              : stopped.message,
            ...(phase === "stopped-daemon"
              ? { startupReason: "gateway.tailscale_backend_stopped" }
              : {}),
          });
        }
      } finally {
        snapshotReleased.resolve();
        await outcome;
        await snapshotWork;
      }
    });
  });

  it("completes deferred prerequisite boot accounting when stop interrupts close", async () => {
    const { runGatewayLoop } = await import("./run-loop.js");
    const { TailscaleBackendAuthenticationRequiredError } =
      await import("../../infra/tailscale-backend-ready.js");
    setPlatform("linux");
    setTestEnvValue("OPENCLAW_SYSTEMD_UNIT", "openclaw-gateway.service");
    const failure = new TailscaleBackendAuthenticationRequiredError("NeedsLogin", "serve", {
      bin: "tailscale",
      prefix: [],
    });
    const completeBoot = vi.fn();
    const onRestartStartupFailure = vi.fn();
    await withIsolatedSignals(async ({ captureSignal }) => {
      const loop = runGatewayLoop({
        start: async () =>
          createGatewayServer(async () => captureSignal("SIGINT")(), Promise.reject(failure)),
        completeBoot,
        onRestartStartupFailure,
      });
      await expect(loop).rejects.toBe(failure);
      // Stop records its own clean_stop; the failed startup must still be accounted for.
      expect(completeBoot).toHaveBeenCalledWith({
        outcome: "startup_failed",
        reason: failure.message,
      });
      expect(onRestartStartupFailure).not.toHaveBeenCalled();
    });
  });

  it("retains startup dependencies when prerequisite cleanup exceeds its grace", async () => {
    const { runGatewayLoop } = await import("./run-loop.js");
    const { TailscaleBackendAuthenticationRequiredError } =
      await import("../../infra/tailscale-backend-ready.js");
    const { GatewayStartupCleanupError } = await import("../../gateway/server-shutdown.js");
    setPlatform("linux");
    setTestEnvValue("OPENCLAW_SYSTEMD_UNIT", "openclaw-gateway.service");
    const heldStartup = createDeferredCore();
    const closeEntered = createDeferredCore();
    const failure = new TailscaleBackendAuthenticationRequiredError("NeedsLogin", "serve", {
      bin: "tailscale",
      prefix: [],
    });
    const onRestartStartupFailure = vi.fn();
    const receipt = vi.fn();
    hasManagedProviderLocalServices.mockReturnValue(true);
    let tracked: Promise<void> | undefined;
    await withIsolatedSignals(async () => {
      vi.useFakeTimers();
      const loop = runGatewayLoop({
        start: async (options) => {
          tracked = options!.startupOperation!(() => heldStartup.promise);
          return createGatewayServer(async () => closeEntered.resolve(), Promise.reject(failure));
        },
        onRestartStartupFailure,
        onProcessResourcesSettled: receipt,
      });
      const outcome = loop.catch((error: unknown) => error);
      try {
        await closeEntered.promise;
        await vi.advanceTimersByTimeAsync(3_000);
        expect(await outcome).toBeInstanceOf(GatewayStartupCleanupError);
        expect(stopManagedProviderLocalServices).not.toHaveBeenCalled();
        expect(onRestartStartupFailure).not.toHaveBeenCalled();
        expect(receipt).toHaveBeenCalledExactlyOnceWith("retained");
      } finally {
        heldStartup.resolve();
        await tracked;
        await outcome;
        vi.useRealTimers();
      }
    });
  });

  it.for([
    { cleanup: "clean", supervised: false, platform: "linux" },
    { cleanup: "failed", supervised: false, platform: "linux" },
    { cleanup: "maintenance", supervised: false, platform: "linux" },
    { cleanup: "unrepaired", supervised: false, platform: "linux" },
    { cleanup: "unrepaired", supervised: true, platform: "linux" },
    { cleanup: "repair-failed", supervised: false, platform: "linux" },
    { cleanup: "repair-failed", supervised: true, platform: "linux" },
    { cleanup: "unavailable", supervised: false, platform: "linux" },
    { cleanup: "unavailable", supervised: true, platform: "linux" },
    { cleanup: "unavailable", supervised: false, platform: "win32" },
    { cleanup: "unavailable", supervised: true, platform: "win32" },
  ] as const)(
    "$cleanup restart cleanup ($supervised supervised, $platform)",
    async ({ cleanup, supervised, platform }, { signal }) => {
      const repairFailed = cleanup === "unrepaired" || cleanup === "repair-failed";
      const noRespawn = cleanup === "unavailable" && platform === "linux";
      if (noRespawn) {
        setTestEnvValue("OPENCLAW_NO_RESPAWN", "1");
      }
      setPlatform(platform);
      vi.clearAllMocks();
      if (supervised) {
        setTestEnvValue(
          platform === "win32" ? "OPENCLAW_WINDOWS_TASK_NAME" : "OPENCLAW_SYSTEMD_UNIT",
          "openclaw-gateway",
        );
      }
      await withIsolatedSignals(async ({ captureSignal }) => {
        const { runGatewayLoop } = await import("./run-loop.test-support.js");
        const firstStartup = createDeferredCore();
        const firstStarted = createDeferredCore();
        const triageStarted = createDeferredCore();
        const manualRecovery = createDeferredCore();
        const manualRecoverySpy = vi.fn(manualRecovery.resolve);
        gatewayLog.error.mockImplementation((message: string) => {
          if (message.includes("Process will stay alive for manual recovery")) {
            manualRecoverySpy();
          }
        });
        const thirdStarted = createDeferredCore();
        const { SessionStoreMigrationRequiredError } =
          await import("../../config/sessions/migration-required.js");
        const startupError =
          cleanup === "maintenance"
            ? new SessionStoreMigrationRequiredError("legacy session store requires migration")
            : new Error("gateway.bind: refused configuration");
        const cleanupError = new Error("replacement cleanup failed");
        const retryError = new Error("repaired configuration still refused");
        const closeSecond = createCloseMock();
        if (cleanup === "failed") {
          closeSecond.mockRejectedValueOnce(cleanupError);
        }
        const closeThird = createCloseMock();
        const start = vi
          .fn<Parameters<typeof runGatewayLoop>[0]["start"]>()
          .mockImplementationOnce(async () => {
            firstStarted.resolve();
            return createGatewayServer(createCloseMock(), firstStartup.promise);
          })
          .mockImplementationOnce(async () =>
            createGatewayServer(closeSecond, Promise.reject(startupError)),
          )
          .mockImplementationOnce(async () => {
            thirdStarted.resolve();
            if (cleanup === "unrepaired") {
              throw retryError;
            }
            return createGatewayServer(closeThird);
          });
        const { runtime, exited } = createRuntimeWithExitSignal();
        const onRestartStartupFailure = vi.fn(async (error: unknown) => {
          triageStarted.resolve();
          expect(error).toBe(startupError);
          expect(closeSecond).toHaveBeenCalledExactlyOnceWith({
            retainSharedState: true,
            reason: "gateway startup failed",
            exitAfterClose: false,
          });
          return cleanup === "unavailable"
            ? undefined
            : cleanup === "repair-failed"
              ? ("failed" as const)
              : ("completed" as const);
        });
        const completeBoot =
          vi.fn<NonNullable<Parameters<typeof runGatewayLoop>[0]["completeBoot"]>>();
        const receipt = vi.fn();
        const loop = runGatewayLoop({
          start,
          runtime,
          completeBoot,
          onRestartStartupFailure,
          ownsProcessLifecycle: noRespawn,
          onProcessResourcesSettled: receipt,
        });
        const loopRejected = vi.fn<(error: unknown) => void>();
        const loopSettled = loop.catch(loopRejected);
        let stop: (() => void) | undefined;
        try {
          await withinTest(
            awaitGateBeforeSettlement(firstStarted.promise, loop, "Gateway settled before startup"),
            signal,
          );
          expect(start).toHaveBeenCalledOnce();
          const restart = captureSignal("SIGUSR2");
          stop = captureSignal("SIGTERM");
          restart();
          await withinTest(Promise.race([loopSettled, triageStarted.promise]), signal);
          if (cleanup === "clean") {
            expect(onRestartStartupFailure).toHaveBeenCalledOnce();
            expect(loopRejected).not.toHaveBeenCalled();
            await withinTest(
              awaitGateBeforeSettlement(
                thirdStarted.promise,
                loop,
                "triage did not restart Gateway",
              ),
              signal,
            );
            expect(start).toHaveBeenCalledTimes(3);
            stop();
            await expect(exited).resolves.toBe(0);
          } else if (noRespawn || (supervised && repairFailed)) {
            await withinTest(Promise.race([loopSettled, manualRecovery.promise]), signal);
            if (noRespawn) {
              expect(manualRecoverySpy).not.toHaveBeenCalled();
              expect(receipt).toHaveBeenCalledExactlyOnceWith("drained");
            }
            const error = cleanup === "unrepaired" ? retryError : startupError;
            expect(loopRejected).toHaveBeenCalledExactlyOnceWith(error);
            expect(onRestartStartupFailure).toHaveBeenCalledOnce();
            expect(start).toHaveBeenCalledTimes(cleanup === "unrepaired" ? 3 : 2);
            expect(completeBoot).toHaveBeenLastCalledWith({
              outcome: "startup_failed",
              reason: error.message,
            });
          } else if (cleanup === "unavailable" || repairFailed) {
            await withinTest(
              awaitGateBeforeSettlement(
                manualRecovery.promise,
                loop,
                "Gateway settled without recovery guidance",
              ),
              signal,
            );
            expectCallCount(0, loopRejected, runtime.exit);
            expect(onRestartStartupFailure).toHaveBeenCalledOnce();
            expect(start).toHaveBeenCalledTimes(cleanup === "unrepaired" ? 3 : 2);
            const output = gatewayLog.error.mock.calls.flat().join("\n");
            expect(output).toContain(
              cleanup === "unrepaired" ? retryError.message : "gateway.bind",
            );
            expect(output).toContain("openclaw doctor --fix");
            if (platform === "win32") {
              expect(output).toContain(supervised ? "openclaw gateway restart" : "press Ctrl+C");
              expect(output).not.toContain("kill -USR2");
            } else {
              expect(output).toContain(`kill -USR2 ${process.pid}`);
              const recovered = createDeferredCore();
              start.mockReset().mockImplementation(async () => {
                recovered.resolve();
                return createGatewayServer(closeThird);
              });
              restart();
              await withinTest(
                awaitGateBeforeSettlement(
                  recovered.promise,
                  loop,
                  "operator reload did not restart",
                ),
                signal,
              );
            }
            stop();
            await expect(exited).resolves.toBe(0);
          } else if (cleanup === "maintenance") {
            expect(completeBoot).toHaveBeenCalledWith({
              outcome: "startup_failed",
              reason: startupError.message,
              startupReason: GATEWAY_STARTUP_MAINTENANCE_REQUIRED_REASON,
            });
            expect(onRestartStartupFailure).not.toHaveBeenCalled();
            expect(loopRejected).toHaveBeenCalledExactlyOnceWith(startupError);
            expect(start).toHaveBeenCalledTimes(2);
          } else {
            expect(onRestartStartupFailure).not.toHaveBeenCalled();
            expect(loopRejected).toHaveBeenCalledOnce();
            await expect(loop).rejects.toBeInstanceOf(AggregateError);
            await expect(loop).rejects.toMatchObject({
              cause: startupError,
              errors: expect.arrayContaining([startupError, cleanupError]),
            });
            expect(start).toHaveBeenCalledTimes(2);
            expect(runtime.exit).not.toHaveBeenCalled();
          }
        } finally {
          gatewayLog.error.mockReset();
          firstStartup.resolve();
          await firstStartup.promise;
          if (
            loopRejected.mock.calls.length === 0 &&
            runtime.exit.mock.calls.length === 0 &&
            stop
          ) {
            stop();
            await exited;
          }
          if (loopRejected.mock.calls.length > 0) {
            await loopSettled;
          }
        }
      });
    },
  );
}
