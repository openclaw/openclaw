import process from "node:process";
import { threadId } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi, type Mock } from "vitest";
import { registerActiveDebugProxyCapture } from "../proxy-capture/runtime-cleanup.js";
import { createDeferredCore } from "../shared/deferred.js";
import { readGlobalSingleton } from "../shared/global-singleton.js";
import { getPendingCliDisposers } from "./runtime-cleanup.js";
import {
  registerSignalExitBarrier,
  registerSignalExitFinalizer,
  waitForSignalExitBarriers,
  waitForCliSignalExit,
} from "./signal-exit-barrier.js";

// Temporary phase-only CI diagnostics: never initialize owners or inspect snapshot contents.
function traceProxyExit(phase: string): void {
  const snapshot = readGlobalSingleton(Symbol.for("openclaw.sqliteSnapshotCleanup"));
  const pending = getPendingCliDisposers();
  const size = (key: string) => {
    const value = readGlobalSingleton(Symbol.for(key));
    return value instanceof Set ? value.size : null;
  };
  const fakeTimers = vi.isFakeTimers();
  const worker = process.env.VITEST_WORKER_ID ?? "";
  process.stderr.write(
    `${JSON.stringify({
      trace: "proxy-exit-diagnostic",
      phase,
      pid: process.pid,
      threadId,
      worker: /^\d+$/u.test(worker) ? Number(worker) : null,
      fakeTimers,
      timerCount: fakeTimers ? vi.getTimerCount() : null,
      pendingDisposers: pending.length,
      managedProxyPending: pending.includes("managed-proxy"),
      snapshotDisposerPending: pending.includes("sqlite-snapshots"),
      snapshotState: isRecord(snapshot),
      directories:
        isRecord(snapshot) && snapshot.directories instanceof Map
          ? snapshot.directories.size
          : null,
      activeWork:
        isRecord(snapshot) && snapshot.activeWork instanceof Map ? snapshot.activeWork.size : null,
      pendingSignalCleanup: isRecord(snapshot) ? Boolean(snapshot.pendingSignalCleanup) : false,
      gates: size("openclaw.signalExitGates"),
      barriers: size("openclaw.signalExitBarriers"),
      finalizers: size("openclaw.signalExitFinalizers"),
    })}\n`,
  );
}

export function makeProxyHandle() {
  return {
    proxyUrl: "http://127.0.0.1:19876",
    stop: vi.fn(async () => {}),
    kill: vi.fn(),
  };
}

export function registerRunMainProxyExitTests({
  runCli,
  startProxyMock,
  stopProxyMock,
  tryRouteCliMock,
}: {
  runCli: (argv: string[]) => Promise<void>;
  startProxyMock: Mock<(config: unknown) => Promise<unknown>>;
  stopProxyMock: Mock<(handle: unknown) => Promise<void>>;
  tryRouteCliMock: Mock;
}): void {
  it.each([
    { signal: "SIGINT" as const, exitCode: 130 },
    { signal: "SIGTERM" as const, exitCode: 143 },
  ])(
    "stops the managed proxy and drains capture before $signal exit",
    async ({ signal, exitCode }) => {
      const previousExitCode = process.exitCode;
      const handle = makeProxyHandle();
      startProxyMock.mockResolvedValueOnce(handle);
      const { promise, resolve: resolveRoute } = createDeferredCore<boolean>();
      tryRouteCliMock.mockReturnValueOnce(promise);

      const processOnceSpy = vi.spyOn(process, "once");
      const exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number | string) => {
        void code;
        return undefined as never;
      }) as typeof process.exit);
      let finishCompanionCleanup: (() => void) | undefined;
      const unregisterCompanionCleanup = registerSignalExitBarrier(
        () =>
          new Promise<void>((resolve) => {
            finishCompanionCleanup = resolve;
          }),
      );
      const captureFinished = createDeferredCore();
      const cleanupOrder: string[] = [];
      const captureFinalizer = vi.fn(async () => {
        await captureFinished.promise;
        cleanupOrder.push("capture");
        unregisterCapture();
      });
      const unregisterCapture = registerActiveDebugProxyCapture(captureFinalizer);
      const retireWorkerSource = vi.fn(async () => {
        cleanupOrder.push("worker-source");
      });
      const unregisterWorkerSource = registerSignalExitFinalizer(retireWorkerSource);
      let runPromise: Promise<unknown> | undefined;

      try {
        runPromise = runCli(["node", "openclaw", "plugins", "marketplace", "list"]);
        await vi.waitFor(() => {
          expect(
            processOnceSpy.mock.calls.some(
              ([event, listener]) => event === signal && typeof listener === "function",
            ),
          ).toBe(true);
        });

        const signalHandler = processOnceSpy.mock.calls.find(([event]) => event === signal)?.[1];
        if (typeof signalHandler !== "function") {
          throw new Error(`${signal} handler was not registered`);
        }
        signalHandler();

        await vi.waitFor(() => {
          expect(stopProxyMock).toHaveBeenCalledWith(handle);
        });
        expect(exitSpy).not.toHaveBeenCalled();
        if (!finishCompanionCleanup) {
          throw new Error("companion signal cleanup did not start");
        }
        finishCompanionCleanup();
        await vi.waitFor(() => expect(captureFinalizer).toHaveBeenCalledOnce());
        expect(exitSpy).not.toHaveBeenCalled();
        expect(retireWorkerSource).not.toHaveBeenCalled();
        captureFinished.resolve();
        expect(await waitForCliSignalExit()).toBe(exitCode);
        expect(process.exitCode).toBe(exitCode);
        expect(exitSpy).not.toHaveBeenCalled();
        expect(cleanupOrder).toEqual(["capture", "worker-source"]);

        resolveRoute(true);
        await runPromise;
        expect(stopProxyMock).toHaveBeenCalledTimes(1);
        expect(captureFinalizer).toHaveBeenCalledOnce();
      } finally {
        captureFinished.resolve();
        finishCompanionCleanup?.();
        resolveRoute(true);
        try {
          await runPromise;
        } finally {
          unregisterCompanionCleanup();
          unregisterCapture();
          unregisterWorkerSource();
          await waitForSignalExitBarriers();
          await waitForCliSignalExit();
          process.exitCode = previousExitCode;
          exitSpy.mockRestore();
          processOnceSpy.mockRestore();
        }
      }
    },
  );

  it("keeps the original signal proxy stop pending through bounded command cleanup", async () => {
    traceProxyExit("start");
    const handle = makeProxyHandle();
    const route = createDeferredCore<boolean>();
    const stopping = createDeferredCore();
    const resume = createDeferredCore();
    startProxyMock.mockResolvedValueOnce(handle);
    tryRouteCliMock.mockReturnValueOnce(route.promise);
    stopProxyMock.mockImplementationOnce(async () => {
      stopping.resolve();
      await resume.promise;
    });
    const running = runCli(["node", "openclaw", "plugins", "marketplace", "list"]);
    let barrier: Promise<void> | undefined;
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await vi.waitFor(() => expect(tryRouteCliMock).toHaveBeenCalled());
      traceProxyExit("routed");
      barrier = waitForSignalExitBarriers();
      traceProxyExit("barrier-started");
      await stopping.promise;
      traceProxyExit("proxy-stopping");
      vi.useFakeTimers();
      route.resolve(true);
      await vi.waitFor(() => expect(getPendingCliDisposers()).toContain("managed-proxy"));
      traceProxyExit("managed-pending");
      await vi.advanceTimersByTimeAsync(5_000);
      traceProxyExit("advanced-5000");
      await running;
      traceProxyExit("run-settled");
      expect(getPendingCliDisposers()).toContain("managed-proxy");
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining("managed-proxy"));
      expect(stopProxyMock).toHaveBeenCalledExactlyOnceWith(handle);
    } finally {
      traceProxyExit("finally-start");
      route.resolve(true);
      resume.resolve();
      vi.useRealTimers();
      await barrier;
      traceProxyExit("barrier-settled");
      await running;
      traceProxyExit("finally-run-settled");
      stderr.mockRestore();
    }
    expect(getPendingCliDisposers()).not.toContain("managed-proxy");
    traceProxyExit("end");
  });

  it("synchronously kills the managed proxy during hard process exit", async () => {
    const handle = makeProxyHandle();
    startProxyMock.mockResolvedValueOnce(handle);
    const { promise, resolve: resolveRoute } = createDeferredCore<boolean>();
    tryRouteCliMock.mockReturnValueOnce(promise);

    const processOnceSpy = vi.spyOn(process, "once");
    try {
      const runPromise = runCli(["node", "openclaw", "plugins", "marketplace", "list"]);
      await vi.waitFor(() => {
        expect(
          processOnceSpy.mock.calls.reduce(
            (count, [event]) => count + (event === "exit" ? 1 : 0),
            0,
          ),
        ).toBe(1);
      });

      const exitHandler = processOnceSpy.mock.calls.find(([event]) => event === "exit")?.[1];
      if (typeof exitHandler !== "function") {
        throw new Error("exit handler was not registered");
      }
      exitHandler(0 as never);

      expect(handle.kill).toHaveBeenCalledWith("SIGTERM");
      resolveRoute(true);
      await runPromise;
      expect(stopProxyMock).not.toHaveBeenCalledWith(handle);
    } finally {
      processOnceSpy.mockRestore();
    }
  });
}
