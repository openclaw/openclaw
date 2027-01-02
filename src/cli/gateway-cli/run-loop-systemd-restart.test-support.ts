import { expect, it, onTestFinished } from "vitest";
import { setRuntimeTimeoutDefaults } from "../../../packages/normalization-core/src/timeout-defaults.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { runLoopFixture as f } from "./run-loop-mocks.test-support.js";
import { setPlatform } from "./run-loop.test-support.js";

function useSystemdService() {
  process.env.OPENCLAW_SYSTEMD_UNIT = "openclaw-gateway.service";
  f.restartGatewayProcessWithFreshPid.mockReturnValue({ mode: "supervised" });
}

export function registerSystemdRestartOnExitTests() {
  it.each([
    [undefined, 500],
    [100, 100],
    [750, 750],
    [0, 500],
    [1.5, 500],
  ] as const)("uses systemd restart timeout setting %s", async (configured, expected) => {
    useSystemdService();
    await f.withRunningGateway(async ({ captureSignal, close, exited }) => {
      if (configured !== undefined) {
        setRuntimeTimeoutDefaults({ "gateway.systemd-restart-on-exit": configured });
        onTestFinished(() => setRuntimeTimeoutDefaults(undefined));
      }
      const closing = createDeferredCore();
      const entered = createDeferredCore();
      close.mockImplementationOnce(() => {
        setRuntimeTimeoutDefaults(undefined);
        entered.resolve();
        return closing.promise;
      });
      captureSignal("SIGUSR2")();
      await entered.promise;
      expect(f.restartSystemdUserUnitOnCleanExit).not.toHaveBeenCalled();
      closing.resolve();
      await expect(exited).resolves.toBe(0);
      expect(f.restartSystemdUserUnitOnCleanExit).toHaveBeenCalledExactlyOnceWith(expected);
    }, true);
  });

  it.each(["SIGTERM", "SIGINT"] as const)("does not restart the unit after %s", async (signal) => {
    useSystemdService();
    await f.withRunningGateway(async ({ captureSignal, exited }) => {
      captureSignal(signal)();
      await expect(exited).resolves.toBe(0);
      expect(f.restartSystemdUserUnitOnCleanExit).not.toHaveBeenCalled();
    }, true);
  });

  it("does not restart the unit when a stop arrives while the restart is closing", async () => {
    useSystemdService();
    await f.withRunningGateway(async ({ captureSignal, close, exited }) => {
      const closing = createDeferredCore();
      const entered = createDeferredCore();
      close.mockImplementationOnce(() => {
        entered.resolve();
        return closing.promise;
      });
      captureSignal("SIGUSR2")();
      await entered.promise;
      captureSignal("SIGINT")();
      closing.resolve();
      await expect(exited).resolves.toBe(0);
      expect(f.restartSystemdUserUnitOnCleanExit).not.toHaveBeenCalled();
    }, true);
  });

  it("does not restart the unit when shutdown fails", async () => {
    useSystemdService();
    await f.withRunningGateway(async ({ captureSignal, close, exited }) => {
      close.mockRejectedValueOnce(new Error("persistence failed"));
      captureSignal("SIGUSR2")();
      await expect(exited).resolves.toBe(1);
      expect(f.restartSystemdUserUnitOnCleanExit).not.toHaveBeenCalled();
    }, true);
  });

  it.each(["launcher", "external supervisor", "launchd"] as const)(
    "leaves the restart to the %s",
    async (owner) => {
      useSystemdService();
      if (owner === "launcher") {
        process.env.OPENCLAW_LAUNCHER_IPC = "1";
      } else if (owner === "external supervisor") {
        process.env.OPENCLAW_SUPERVISOR_MODE = "external";
      } else {
        setPlatform("darwin");
        process.env.OPENCLAW_LAUNCHD_LABEL = "ai.openclaw.gateway";
        f.restartGatewayProcessWithFreshPid.mockReturnValue({
          mode: "supervised",
          handoffSpawned: Promise.resolve(true),
        });
      }
      try {
        await f.withRunningGateway(async ({ captureSignal, exited }) => {
          captureSignal("SIGUSR2")();
          await expect(exited).resolves.toBe(0);
          expect(f.restartSystemdUserUnitOnCleanExit).not.toHaveBeenCalled();
        }, true);
      } finally {
        delete process.env.OPENCLAW_LAUNCHER_IPC;
      }
    },
  );

  it("does not restart the unit for a loop that does not own the process", async () => {
    useSystemdService();
    await f.withRunningGateway(async ({ captureSignal, exited }) => {
      captureSignal("SIGUSR2")();
      await expect(exited).resolves.toBe(0);
      expect(f.restartSystemdUserUnitOnCleanExit).not.toHaveBeenCalled();
    });
  });
}
