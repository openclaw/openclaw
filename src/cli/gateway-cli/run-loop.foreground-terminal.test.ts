import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { GatewayShutdownCleanupRetainedError } from "../../gateway/server-shutdown.js";
import { withTimeout } from "../../infra/fs-safe.js";
import * as sharedState from "../../shared/global-singleton.js";
import * as stateDb from "../../state/openclaw-state-db-cache.js";
import * as loopExit from "./run-loop-exit.js";
import { runLoopFixture as f } from "./run-loop-mocks.test-support.js";
import { createUpdateRespawnChild } from "./run-loop.test-support.js";

const posix = it.skipIf(process.platform === "win32");
const restores: Array<() => void> = [];
afterEach(() => {
  for (const restore of restores.splice(0).toReversed()) {
    restore();
  }
});

function terminal(descriptor: "stdin" | "stdout" | "none") {
  for (const fd of ["stdin", "stdout", "stderr"] as const) {
    const stream = process[fd];
    const before = Object.getOwnPropertyDescriptor(stream, "isTTY");
    Object.defineProperty(stream, "isTTY", { configurable: true, value: fd === descriptor });
    restores.push(() => {
      if (before) {
        Object.defineProperty(stream, "isTTY", before);
      } else {
        Reflect.deleteProperty(stream, "isTTY");
      }
    });
  }
  const cancelCustodyWatchdog = vi.fn(async () => {});
  const watchdog = vi
    .spyOn(loopExit, "armGatewayShutdownHardExitWatchdog")
    .mockImplementation((ms) => ({
      reportPending: () => {},
      cancel: ms === 15_000 ? cancelCustodyWatchdog : async () => {},
    }));
  restores.push(() => watchdog.mockRestore());
  return cancelCustodyWatchdog;
}

function update(staged: boolean) {
  f.peekGatewayRestartReason.mockReturnValue("update.run");
  if (staged) {
    f.consumeGatewayRestartIntent.mockReturnValueOnce({
      reason: "update.run",
      successorOwner: {
        kind: "managed-update-handoff",
        handoffId: "terminal",
        updateRunId: "d487a6c4-6e2a-4dd8-b59f-3ea2ba0b4648",
        installRoot: "/fixture",
      },
    });
    f.isForegroundUpdateHandoff.mockReturnValue(true);
  } else {
    f.consumeGatewayRestartIntent.mockReturnValueOnce({ reason: "update.run", force: true });
  }
  const child = Object.assign(createUpdateRespawnChild(), { ref: vi.fn(), unref: vi.fn() });
  f.respawnGatewayProcessForUpdate.mockReturnValueOnce({ mode: "spawned", pid: child.pid, child });
  return child;
}

function close(
  child: ReturnType<typeof update>,
  code: number | null,
  signal: NodeJS.Signals | null = null,
) {
  child.exitCode = code;
  child.signalCode = signal;
  child.emit("exit", code, signal);
  child.emit("close", code, signal);
}

posix.each([
  { staged: true, tty: "stdout", signal: "SIGINT", code: null },
  { staged: false, tty: "stdin", signal: "SIGTERM", code: 17 },
  { staged: false, tty: "stdout", signal: "SIGHUP", code: 0 },
] as const)(
  "keeps the foreground terminal through launcher exit ($signal, handoff=$staged)",
  async ({ staged, tty, signal, code }) => {
    const cancelCustodyWatchdog = terminal(tty);
    const child = update(staged);
    const settled = createDeferred<"drained" | "retained">();
    f.waitForGatewayHttpReadiness.mockResolvedValueOnce({
      healthz: 200,
      readyz: staged ? 200 : 503,
    });
    await f.withRunningGateway(
      async ({ captureSignal, runtime, exited }) => {
        try {
          captureSignal("SIGUSR2")();
          await expect(withTimeout(settled.promise, 5_000)).resolves.toBe("drained");
          await setImmediate();
          expect(runtime.exit).not.toHaveBeenCalled();
          expect(cancelCustodyWatchdog).toHaveBeenCalledOnce();
          expect(f.requestSettledExitWatchdog).not.toHaveBeenCalled();
          captureSignal(signal)();
          expect(child.kill).toHaveBeenCalledExactlyOnceWith(signal);
          close(child, code, code === null ? signal : null);
          await expect(exited).resolves.toBe(code ?? 130);
          expect(f.requestSettledExitWatchdog).toHaveBeenCalledOnce();
        } finally {
          close(child, code, code === null ? signal : null);
        }
      },
      true,
      { lockPort: 18789, onProcessResourcesSettled: (state) => settled.resolve(state) },
    );
  },
);

posix.each([
  { owns: true, tty: "none" },
  { owns: false, tty: "stdout" },
] as const)(
  "does not retain the launcher when the caller doesn't own a terminal ($owns, $tty)",
  async ({ owns, tty }) => {
    terminal(tty);
    const child = update(false);
    f.waitForGatewayHttpReadiness.mockResolvedValueOnce({ healthz: 200, readyz: 200 });
    await f.withRunningGateway(
      async ({ captureSignal, exited }) => {
        try {
          captureSignal("SIGUSR2")();
          await expect(withTimeout(exited, 5_000)).resolves.toBe(0);
          expect(child.ref).not.toHaveBeenCalled();
          expect(child.kill).not.toHaveBeenCalled();
        } finally {
          close(child, 0);
        }
      },
      owns,
      { lockPort: 18789 },
    );
  },
);

posix("forwards Stop once while observing the readiness of a standalone update", async () => {
  terminal("stdout");
  const child = update(false);
  const entered = createDeferred();
  const readiness = createDeferred<{ healthz: number; readyz: number }>();
  f.waitForGatewayHttpReadiness.mockImplementationOnce(async () => {
    entered.resolve();
    return readiness.promise;
  });
  await f.withRunningGateway(
    async ({ captureSignal, exited }) => {
      try {
        captureSignal("SIGUSR2")();
        await withTimeout(entered.promise, 5_000);
        captureSignal("SIGTERM")();
        await setImmediate();
        expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
        close(child, 0);
        readiness.resolve({ healthz: 0, readyz: 0 });
        await expect(withTimeout(exited, 5_000)).resolves.toBe(0);
      } finally {
        close(child, 0);
        readiness.resolve({ healthz: 0, readyz: 0 });
      }
    },
    true,
    { lockPort: 18789 },
  );
});

posix("reports a launcher that exits before readiness as a failed handoff", async () => {
  terminal("stdout");
  const child = update(false);
  close(child, 23);
  await f.withRunningGateway(
    async ({ captureSignal, exited }) => {
      captureSignal("SIGUSR2")();
      await expect(withTimeout(exited, 5_000)).resolves.toBe(1);
      expect(child.ref).not.toHaveBeenCalled();
    },
    true,
    { lockPort: 18789 },
  );
});

posix(
  "stops the new launcher rather than retaining it if final resource cleanup fails",
  async () => {
    terminal("stdout");
    const child = update(false);
    f.waitForGatewayHttpReadiness.mockResolvedValueOnce({ healthz: 200, readyz: 200 });
    await f.withRunningGateway(
      async ({ captureSignal, exited }) => {
        try {
          captureSignal("SIGUSR2")();
          await expect(withTimeout(exited, 5_000)).resolves.toBe(1);
          expect(child.ref).toHaveBeenCalledOnce();
          expect(child.unref).toHaveBeenCalledOnce();
          expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
        } finally {
          close(child, 0);
        }
      },
      true,
      {
        lockPort: 18789,
        onProcessResourcesSettled: () => {
          throw new Error("fixture cleanup failed");
        },
      },
    );
  },
);

posix("references the launcher before retiring the old lifetime and watchdog", async () => {
  const undoCustody = terminal("stdout");
  const cancelStarted = createDeferred();
  const cancelled = createDeferred();
  const child = update(false);
  const lifetimeReleased = vi.fn(() => child.ref.mock.calls.length);
  undoCustody.mockImplementationOnce(() => {
    cancelStarted.resolve();
    return cancelled.promise;
  });
  f.waitForGatewayHttpReadiness.mockResolvedValueOnce({ healthz: 200, readyz: 200 });
  await f.withRunningGateway(
    async ({ captureSignal, exited }) => {
      try {
        captureSignal("SIGUSR2")();
        await withTimeout(cancelStarted.promise, 5_000);
        expect(lifetimeReleased).toHaveReturnedWith(1);
        expect(child.ref).toHaveBeenCalledOnce();
        cancelled.resolve();
        close(child, 7);
        await expect(exited).resolves.toBe(7);
      } finally {
        cancelled.resolve();
        close(child, 7);
      }
    },
    true,
    { lockPort: 18789, onProcessResourcesSettled: lifetimeReleased },
  );
});

posix.each([false, true])(
  "does not launch after Stop during custody release (staged=%s)",
  async (staged) => {
    terminal("stdout");
    const child = update(staged);
    const entered = createDeferred();
    const release = createDeferred();
    const custody = vi
      .spyOn(stateDb, "releaseOpenClawStateDatabaseCustody")
      .mockImplementationOnce(() => {
        entered.resolve();
        return release.promise;
      });
    restores.push(() => custody.mockRestore());
    f.waitForGatewayHttpReadiness.mockResolvedValueOnce({ healthz: 200, readyz: 200 });
    await f.withRunningGateway(
      async ({ captureSignal, exited }) => {
        try {
          captureSignal("SIGUSR2")();
          await withTimeout(entered.promise, 5_000);
          captureSignal("SIGTERM")();
          release.resolve();
          await setImmediate();
          expect(f.respawnGatewayProcessForUpdate).not.toHaveBeenCalled();
          await expect(withTimeout(exited, 5_000)).resolves.toBe(0);
        } finally {
          release.resolve();
          close(child, 0);
        }
      },
      true,
      { lockPort: 18789 },
    );
  },
);

posix("joins a stopped launcher even after readiness while the old logs flush", async () => {
  terminal("stdout");
  const child = update(false);
  const entered = createDeferred();
  const flush = createDeferred();
  const oldLogs = vi.spyOn(loopExit, "flushGatewayLogsBeforeExit");
  restores.push(() => oldLogs.mockRestore());
  f.waitForGatewayHttpReadiness.mockImplementationOnce(async () => {
    oldLogs.mockImplementationOnce(() => {
      entered.resolve();
      return flush.promise;
    });
    return { healthz: 200, readyz: 200 };
  });
  await f.withRunningGateway(
    async ({ captureSignal, runtime, exited }) => {
      try {
        captureSignal("SIGUSR2")();
        await withTimeout(entered.promise, 5_000);
        captureSignal("SIGINT")();
        expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGINT");
        flush.resolve();
        await setImmediate();
        expect(runtime.exit).not.toHaveBeenCalled();
        close(child, 0);
        await expect(exited).resolves.toBe(0);
      } finally {
        flush.resolve();
        close(child, 0);
      }
    },
    true,
    { lockPort: 18789 },
  );
});

posix(
  "does not report success if retained old resources require stopping the launcher",
  async () => {
    terminal("stdout");
    const child = update(false);
    const settled = vi.fn();
    const drain = vi
      .spyOn(sharedState, "drainGlobalSingletonLifecycleState")
      .mockRejectedValueOnce(
        new GatewayShutdownCleanupRetainedError([new Error("fixture retained state")]),
      );
    restores.push(() => drain.mockRestore());
    f.waitForGatewayHttpReadiness.mockResolvedValueOnce({ healthz: 200, readyz: 200 });
    await f.withRunningGateway(
      async ({ captureSignal, exited }) => {
        try {
          captureSignal("SIGUSR2")();
          await expect(withTimeout(exited, 5_000)).resolves.toBe(1);
          expect(settled).toHaveBeenCalledWith("retained");
          expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
        } finally {
          close(child, 0);
        }
      },
      true,
      { lockPort: 18789, onProcessResourcesSettled: settled },
    );
  },
);
