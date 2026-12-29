import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ensureSqliteLibrarySelected,
  mockBunSqliteNativeBoundary,
} from "../../infra/bun-sqlite-library.test-support.js";
import * as processSupervisor from "../../process/supervisor/index.js";
import type {
  ManagedRun,
  ProcessSupervisor,
  RunExit,
  SpawnInput,
} from "../../process/supervisor/types.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { mockProcessPlatform } from "../../test-utils/vitest-spies.js";
import { checkNativeGatewayDesktop, startComputerHostProcess } from "./computer-process.js";
import { ComputerHostFinalizationError, type ComputerHostInput } from "./computer-protocol.js";
import {
  computerCapabilities,
  observeSettlement as observe,
  runExit,
  whileHeld,
} from "./computer.test-support.js";
import * as mac from "./mac-gateway-desktop.js";
import * as nativeLaunch from "./native-computer-launch.js";

const computerUse = computerCapabilities({
  id: "fixture",
  label: "Fixture",
  generation: "native-generation",
});
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
});

function createChildFixture(
  options: {
    native?: boolean;
    onLoginBound?: Parameters<typeof startComputerHostProcess>[0]["onLoginBound"];
    startupError?: string;
    spawnError?: Error;
    finalizationError?: RegExp;
    check?: "verified" | "ordinary";
  } = {},
) {
  const exited = createDeferredCore<RunExit>();
  const extinction = createDeferredCore();
  const cleanupStarted = createDeferredCore();
  const stopReceived = createDeferredCore();
  const invocationReceived = createDeferredCore<Extract<ComputerHostInput, { type: "invoke" }>>();
  const messages: ComputerHostInput[] = [];
  const inputs: SpawnInput[] = [];
  const activity = { resultSettled: false, lastOutputAtMs: 0 };
  const exit = (exitCode = 0) => {
    activity.resultSettled = true;
    exited.resolve(runExit({ exitCode, durationMs: 1 }));
  };
  const emit = (message: unknown) => inputs.at(-1)?.onStdout?.(`${JSON.stringify(message)}\n`);
  const run: ManagedRun = {
    runId: "synthetic-computer",
    startedAtMs: 0,
    activity,
    wait: () => exited.promise,
    cancel: vi.fn(() => exit()),
    stdin: {
      write(data, callback) {
        const message = JSON.parse(data.toString()) as ComputerHostInput;
        messages.push(message);
        if (message.type === "check") {
          emit(
            options.check === "verified"
              ? { type: "checked", verified: true, computerUse }
              : { type: "ready", computerUse },
          );
        }
        if (message.type === "start") {
          emit(
            options.startupError
              ? { type: "error", message: options.startupError }
              : { type: "ready", computerUse },
          );
        }
        if (message.type === "invoke") {
          invocationReceived.resolve(message);
        }
        if (message.type === "stop") {
          stopReceived.resolve();
        }
        callback?.();
      },
      end() {},
    },
  };
  const cleanupScope = vi.fn(async () => {
    cleanupStarted.resolve();
    await extinction.promise;
  });
  const supervisor: ProcessSupervisor = {
    acquireScopeCleanup: () => cleanupScope,
    spawn: async (params) => {
      params.assertCurrent?.();
      inputs.push(params);
      if (options.spawnError) {
        throw options.spawnError;
      }
      return run;
    },
    cancel: () => run.cancel(),
    release: async () => undefined,
    cancelScope: () => run.cancel(),
  };
  const env = {
    PATH: path.dirname(process.execPath),
    DISPLAY: ":99",
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/fixture/bus",
  };
  using _ = vi.spyOn(processSupervisor, "getProcessSupervisor").mockReturnValue(supervisor);
  const child = startComputerHostProcess({
    env,
    pluginIds: ["fixture"],
    native: options.native,
    onLoginBound: options.onLoginBound,
    check: options.check ? { signal: new AbortController().signal, update: vi.fn() } : undefined,
    assertCurrent: () => {},
  });
  cleanups.push(async () => {
    exit();
    extinction.resolve();
    const closing = child.close();
    if (options.finalizationError) {
      await expect(closing).rejects.toThrow(options.finalizationError);
    } else {
      await closing;
    }
  });
  return {
    child,
    env,
    inputs,
    messages,
    emit,
    exit,
    extinction,
    cleanupStarted,
    cleanupScope,
    stopReceived,
    invocationReceived,
    run,
    invoke: (overrides: Partial<Parameters<typeof child.invoke>[0]> = {}) =>
      child.invoke({
        command: "computer.act",
        params: { action: "left_click" },
        assertCurrent: () => {},
        ...overrides,
      }),
    async joinCleanup(observation: ReturnType<typeof observe>, beforeJoin?: () => Promise<void>) {
      await whileHeld(extinction, async () => {
        await beforeJoin?.();
        await cleanupStarted.promise;
        expect(observation.settled).not.toHaveBeenCalled();
      });
      await observation.done;
    },
  };
}

async function expectJoinedFailure(
  f: ReturnType<typeof createChildFixture>,
  beforeJoin?: () => Promise<void>,
) {
  const closing = f.child.close();
  const observed = observe(closing);
  const rejected = expect(closing).rejects.toBeInstanceOf(ComputerHostFinalizationError);
  await f.joinCleanup(observed, beforeJoin);
  await rejected;
  expect(f.child.isCurrent()).toBe(false);
}

describe("Gateway computer process", () => {
  it.each([undefined, 200, 500_000])(
    "uses separate startup and Mac readiness timers (%s)",
    async (ms) => {
      const platform = mockProcessPlatform("darwin");
      using acquire = vi.spyOn(mac, "acquireMacGatewayDesktop").mockResolvedValue({
        env: {},
        isCurrent: () => true,
        release: async () => {},
      });
      vi.stubEnv(
        "OPENCLAW_TIMEOUTS",
        JSON.stringify({ "desktop.startup": ms, "desktop.check": ms && ms + 1 }),
      );
      const timers = vi.spyOn(globalThis, "setTimeout");
      try {
        const worker = createChildFixture();
        await worker.child.ready;
        expect(timers).toHaveBeenCalledWith(expect.any(Function), ms ?? 60_000);
        const check = createChildFixture({ check: "verified" });
        await check.child.ready;
        expect(acquire).toHaveBeenCalledOnce();
        expect(timers).toHaveBeenCalledWith(
          expect.any(Function),
          ms === undefined ? 480_000 : ms + 1,
        );
        for (const f of [worker, check]) {
          const closing = f.child.close();
          await f.stopReceived.promise;
          f.exit();
          f.extinction.resolve();
          await closing;
        }
      } finally {
        timers.mockRestore();
        vi.unstubAllEnvs();
        platform.mockRestore();
      }
    },
  );

  it("checks the interactive Windows worker rather than the service login", async () => {
    const platform = mockProcessPlatform("win32");
    using launch = vi
      .spyOn(nativeLaunch, "prepareNativeComputerLaunch")
      .mockImplementation(async (command) => command);
    try {
      const bound =
        vi.fn<NonNullable<Parameters<typeof startComputerHostProcess>[0]["onLoginBound"]>>();
      const f = createChildFixture({ native: true, onLoginBound: bound });
      await f.child.ready;
      expect(launch).toHaveBeenCalledOnce();
      expect(bound).toHaveBeenCalledOnce();
      const check = bound.mock.calls[0]![0];
      vi.useFakeTimers();
      try {
        for (const ms of [undefined, 100, 80000]) {
          vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify({ "desktop.windows-login": ms }));
          const result = check();
          const rejected = expect(result).rejects.toThrow("Windows login check timed out");
          const observation = observe(result);
          await vi.advanceTimersByTimeAsync((ms ?? 60000) - 1);
          expect(observation.settled).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1);
          await rejected;
        }
      } finally {
        vi.useRealTimers();
        vi.unstubAllEnvs();
      }
      for (const active of [true, false]) {
        const result = check();
        const message = f.messages.at(-1);
        if (message?.type !== "login") {
          throw new Error("Expected interactive login check");
        }
        f.emit(
          active
            ? { type: "result", id: message.id, payload: "true" }
            : { type: "error", id: message.id, message: "locked" },
        );
        if (active) {
          await result;
        } else {
          await expect(result).rejects.toThrow("locked");
        }
      }
      const abort = new AbortController();
      const cancelled = check(abort.signal);
      abort.abort(new Error("cancelled"));
      await expect(cancelled).rejects.toThrow("cancelled");
      expect(f.messages.at(-1)?.type).toBe("cancel");
      const closing = f.child.close();
      await f.stopReceived.promise;
      f.exit();
      f.extinction.resolve();
      await closing;
    } finally {
      platform.mockRestore();
    }
  });
  it("retains the worker identity across unconfirmed relay cleanup and retry", async () => {
    const platform = mockProcessPlatform("win32");
    const cleanup = vi.fn(async () => {}).mockRejectedValueOnce(new Error("cleanup incomplete"));
    using launch = vi
      .spyOn(nativeLaunch, "prepareNativeComputerLaunch")
      .mockImplementation(async (command) => ({ ...command, cleanup }));
    try {
      const f = createChildFixture({ native: true, finalizationError: /shutdown failed/ });
      await f.child.ready;
      expect(launch).toHaveBeenCalledOnce();
      f.emit({ type: "worker", pid: 42 });
      const closing = f.child.close();
      await f.stopReceived.promise;
      f.exit(1);
      f.extinction.resolve();
      await expect(closing).rejects.toThrow("cleanup incomplete");
      await expect(f.child.close()).rejects.toBeInstanceOf(ComputerHostFinalizationError);
      expect(cleanup.mock.calls).toEqual([
        [{ acknowledged: false, workerPid: 42 }],
        [{ acknowledged: false, workerPid: 42 }],
      ]);
    } finally {
      platform.mockRestore();
    }
  });
  it("does not accept a zero relay exit without the worker completion marker", async () => {
    const platform = mockProcessPlatform("win32");
    const cleanup = vi.fn(async () => {});
    using launch = vi
      .spyOn(nativeLaunch, "prepareNativeComputerLaunch")
      .mockImplementation(async (command) => ({ ...command, cleanup }));
    try {
      const f = createChildFixture({ check: "verified", finalizationError: /completion/ });
      await f.child.ready;
      expect(launch).toHaveBeenCalledOnce();
      f.emit({ type: "worker", pid: 42 });
      await expectJoinedFailure(f, async () => {
        await f.stopReceived.promise;
        f.exit();
      });
      expect(cleanup).toHaveBeenCalledWith({ acknowledged: false, workerPid: 42 });
    } finally {
      platform.mockRestore();
    }
  });
  it.each([
    ["nonzero", undefined],
    ["late", undefined],
    ["late", 100],
    ["late", 45_000],
  ] as const)("rejects a %s Windows relay exit after checked (shutdown %s)", async (result, ms) => {
    vi.stubEnv("OPENCLAW_TIMEOUTS", JSON.stringify({ "desktop.shutdown": ms }));
    const platform = mockProcessPlatform("win32");
    using launch = vi
      .spyOn(nativeLaunch, "prepareNativeComputerLaunch")
      .mockImplementation(async (command) => command);
    vi.useFakeTimers();
    try {
      const f = createChildFixture({
        check: "verified",
        finalizationError: result === "late" ? /DESKTOP_CHECK_FAILED:cleanup/ : /shutdown failed/,
      });
      await f.child.ready;
      expect(launch).toHaveBeenCalledOnce();
      await expectJoinedFailure(f, async () => {
        await f.stopReceived.promise;
        if (result === "late") {
          await vi.advanceTimersByTimeAsync((ms ?? 30_000) - 1);
          expect(f.run.cancel).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1);
          expect(f.run.cancel).toHaveBeenCalledWith("manual-cancel");
        } else {
          f.exit(1);
        }
      });
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      platform.mockRestore();
    }
  });
  it.each([
    ["accessibility", "accessibility"],
    ["screenRecording", "screenRecording"],
    ["eventPosting", "eventPosting"],
    ["cached", "cached"],
    ["download", "download"],
    ["install", "install"],
    ["console", undefined],
    ["/fixture/diagnostic", undefined],
    [undefined, undefined],
  ])("retains only supported Mac reasons through setup close (%s)", async (reason, expected) => {
    const platform = mockProcessPlatform("darwin");
    vi.stubEnv("OPENCLAW_CUA_DRIVER_ENDPOINT", undefined);
    try {
      const failure = new Error("fixture diagnostic");
      if (reason) {
        Object.assign(failure, { reason });
      }
      using acquire = vi.spyOn(mac, "acquireMacGatewayDesktop").mockRejectedValue(failure);
      const cleanup = vi.fn(async () => {});
      using scope = vi
        .spyOn(processSupervisor.getProcessSupervisor(), "acquireScopeCleanup")
        .mockReturnValue(cleanup);
      const check = () =>
        checkNativeGatewayDesktop({
          signal: new AbortController().signal,
          assertCurrent: vi.fn(),
          update: vi.fn(),
        });
      const error = await check().catch((caught: unknown) => caught);
      expect(acquire).toHaveBeenCalledOnce();
      expect(scope).toHaveBeenCalledOnce();
      expect(cleanup).toHaveBeenCalledOnce();
      expect(error).toBeInstanceOf(ComputerHostFinalizationError);
      expect(error instanceof Error && "reason" in error ? error.reason : undefined).toBe(expected);
      if (reason === "accessibility") {
        const blocked = new Error("cleanup incomplete");
        cleanup.mockRejectedValueOnce(blocked);
        await expect(check()).rejects.toBe(blocked);
      }
    } finally {
      vi.unstubAllEnvs();
      platform.mockRestore();
    }
  });
  it.each(["setup", "native", "unselected"])(
    "uses only the selected Mac SQLite library (%s)",
    async (mode) => {
      const library = "/fixture/runtime/lib/libsqlite3.dylib";
      const env = { OPENCLAW_PROFILE: "example", OPENCLAW_CUA_DRIVER_ENDPOINT: "fixture" };
      mockBunSqliteNativeBoundary({ env: { OPENCLAW_SQLITE_LIBRARY: library } });
      if (mode !== "unselected") {
        ensureSqliteLibrarySelected();
      }
      vi.stubEnv(
        "OPENCLAW_SQLITE_LIBRARY",
        mode === "native" ? undefined : "/fixture/unselected.dylib",
      );
      vi.stubEnv("FIXTURE_MISSING_DATABASE", "database-sentinel");
      using acquire = vi.spyOn(mac, "acquireMacGatewayDesktop").mockResolvedValue({
        env: { ...env },
        isCurrent: () => true,
        release: async () => {},
      });
      const f = createChildFixture(mode === "setup" ? { check: "verified" } : { native: true });
      await f.child.ready;
      expect(acquire).toHaveBeenCalledOnce();
      const closing = f.child.close();
      await f.stopReceived.promise;
      f.exit();
      f.extinction.resolve();
      await closing;
      expect(f.inputs[0]).toMatchObject({ mode: "child", exactEnv: true });
      expect(f.inputs[0]?.env).toStrictEqual(
        mode === "unselected" ? env : { ...env, OPENCLAW_SQLITE_LIBRARY: library },
      );
    },
  );
  it.each([true, false])("joins Mac release before settling setup (clean=%s)", async (clean) => {
    const gate = createDeferredCore();
    const entered = createDeferredCore();
    const platform = mockProcessPlatform("darwin");
    try {
      using acquire = vi
        .spyOn(mac, "acquireMacGatewayDesktop")
        .mockImplementation(async ({ signal }) => ({
          env: { DISPLAY: ":fixture" },
          isCurrent: () => !signal.aborted,
          release: async () => {
            entered.resolve();
            expect(signal.aborted).toBe(true);
            await gate.promise;
            if (!clean) {
              throw new Error(
                "COMPUTER_DRIVER_UNAVAILABLE: Could not confirm a clean desktop shutdown.",
              );
            }
          },
        }));
      const f = createChildFixture({
        check: "verified",
        finalizationError: clean ? undefined : /clean desktop shutdown/,
      });
      await f.child.ready;
      expect(acquire).toHaveBeenCalledOnce();
      const closing = f.child.close();
      const observed = observe(closing);
      await f.stopReceived.promise;
      f.exit();
      f.extinction.resolve();
      await whileHeld(gate, async () => {
        await entered.promise;
        expect(observed.settled).not.toHaveBeenCalled();
      });
      if (clean) {
        await closing;
      } else {
        await expect(closing).rejects.toBeInstanceOf(ComputerHostFinalizationError);
      }
    } finally {
      platform.mockRestore();
    }
  });
  it.runIf(process.platform === "linux")(
    "joins native launch cleanup even when spawn fails",
    async () => {
      const gate = createDeferredCore();
      const cleanup = vi.fn(() => gate.promise);
      using launch = vi.spyOn(nativeLaunch, "prepareNativeComputerLaunch");
      launch.mockImplementationOnce(async (command) => ({ ...command, cleanup }));
      const f = createChildFixture({
        check: "verified",
        spawnError: new Error("spawn failed"),
        finalizationError: /spawn failed/,
      });
      await expect(f.child.ready).rejects.toThrow("spawn failed");
      const closing = f.child.close();
      const observed = observe(closing);
      const rejected = expect(closing).rejects.toThrow("spawn failed");
      f.extinction.resolve();
      await whileHeld(gate, async () => {
        await vi.waitFor(() => expect(cleanup).toHaveBeenCalledOnce());
        expect(observed.settled).not.toHaveBeenCalled();
      });
      await rejected;
    },
  );
  it.runIf(process.platform === "linux").each(["verified", "ordinary"] as const)(
    "binds the check-only worker to the selected seat and requires proof: %s",
    async (check) => {
      using launch = vi
        .spyOn(nativeLaunch, "prepareNativeComputerLaunch")
        .mockImplementation(async ({ argv }) => ({ argv, env: { DISPLAY: ":7" } }));
      const f = createChildFixture({
        check,
        finalizationError: check === "ordinary" ? /Invalid Gateway computer response/ : undefined,
      });
      if (check === "ordinary") {
        await expect(f.child.ready).rejects.toThrow("Invalid Gateway computer response");
      } else {
        expect(await f.child.ready).toEqual(computerUse);
        const closing = f.child.close();
        await f.stopReceived.promise;
        f.exit();
        f.extinction.resolve();
        await closing;
      }
      expect(launch).toHaveBeenCalledOnce();
      expect(f.messages[0]).toEqual({ type: "check" });
      expect(f.inputs[0]?.env).toEqual({ DISPLAY: ":7" });
    },
  );
  it("carries the acquired desktop environment and selected provider into the child, then finalizes through its scope owner", async () => {
    const originalDisplay = process.env.DISPLAY;
    const originalBus = process.env.DBUS_SESSION_BUS_ADDRESS;
    const f = createChildFixture();
    const { child } = f;
    expect(f.inputs).toHaveLength(0);
    expect(await child.ready).toEqual(computerUse);
    expect(f.inputs[0]).toMatchObject({ env: f.env, exactEnv: true, stdinMode: "pipe-open" });
    expect(f.messages[0]).toEqual({ type: "start", pluginIds: ["fixture"] });
    expect(process.env.DISPLAY).toBe(originalDisplay);
    expect(process.env.DBUS_SESSION_BUS_ADDRESS).toBe(originalBus);

    const result = f.invoke({
      command: "screen.snapshot",
      params: { executionId: "fixture" },
    });
    const invocation = await f.invocationReceived.promise;
    f.emit({
      type: "result",
      id: invocation.id,
      payload: JSON.stringify({ format: "png", base64: "cGl4ZWxz" }),
    });
    await expect(result).resolves.toEqual({ format: "png", base64: "cGl4ZWxz" });
    const close = child.close();
    const closing = observe(close);
    await f.stopReceived.promise;
    expect(child.isCurrent()).toBe(false);
    expect(closing.settled).not.toHaveBeenCalled();
    f.exit();
    await f.joinCleanup(closing);
    await close;
    expect(f.run.cancel).not.toHaveBeenCalled();
  });

  it.each(["malformed-envelope", "malformed-result-payload"])(
    "settles pending callers and joins cleanup after a %s",
    async (kind) => {
      const f = createChildFixture({ finalizationError: /Invalid Gateway computer response/ });
      const { child } = f;
      await child.ready;
      const result = f.invoke();
      const rejected = expect(result).rejects.toThrow("Invalid Gateway computer response");
      const invocation = await f.invocationReceived.promise;
      f.emit(
        kind === "malformed-envelope"
          ? { type: "not-a-message" }
          : { type: "result", id: invocation.id, payload: "{" },
      );
      await f.stopReceived.promise;
      expect(child.isCurrent()).toBe(false);
      f.exit();
      await f.cleanupStarted.promise;
      f.extinction.resolve();
      await rejected;
    },
  );

  it("retains the eager cleanup handle when startup and the first physical cleanup attempt fail", async () => {
    const f = createChildFixture({
      startupError: "synthetic provider startup failed",
      finalizationError: /synthetic provider startup failed/,
    });
    const joinFailure = new Error("descendant cleanup could not join");
    f.cleanupScope.mockRejectedValueOnce(joinFailure);
    expect(f.inputs).toHaveLength(0);
    await expect(f.child.ready).rejects.toThrow("synthetic provider startup failed");
    const firstClose = f.child.close();
    f.exit(1);
    await expect(firstClose).rejects.toBe(joinFailure);

    await expectJoinedFailure(f, async () => {
      await f.cleanupStarted.promise;
      expect(f.cleanupScope).toHaveBeenCalledTimes(2);
    });
  });

  it.each(["graceful exit", "idle exit", "fatal transport error"])(
    "preserves %s failure through joined finalization",
    async (failure) => {
      const graceful = failure === "graceful exit";
      const f = createChildFixture({
        finalizationError: graceful ? /shutdown failed/ : /process exited|fatal transport error/,
      });
      await f.child.ready;
      if (!graceful) {
        if (failure === "fatal transport error") {
          f.emit({ type: "error", message: failure });
        }
        f.exit(failure === "idle exit" ? 1 : 0);
        await f.cleanupStarted.promise;
        expect(f.child.isCurrent()).toBe(false);
      }
      await expectJoinedFailure(f, async () => {
        if (graceful) {
          await f.stopReceived.promise;
          f.exit(1);
        }
      });
    },
  );

  it("cancels an aborted invocation and joins native exit and descendant cleanup before rejecting", async () => {
    const f = createChildFixture();
    const { child } = f;
    await child.ready;
    const controller = new AbortController();
    const reason = new Error("caller cancelled");
    const result = f.invoke({ signal: controller.signal });
    const rejected = expect(result).rejects.toBe(reason);
    const observed = observe(result);
    const invocation = await f.invocationReceived.promise;
    controller.abort(reason);
    await f.stopReceived.promise;
    expect(f.messages).toContainEqual({ type: "cancel", id: invocation.id });
    expect(observed.settled).not.toHaveBeenCalled();
    f.exit();
    await f.joinCleanup(observed);
    await rejected;
    await expect(f.invoke({ command: "screen.snapshot", params: {} })).rejects.toThrow();
    expect(f.messages.filter((message) => message.type === "invoke")).toHaveLength(1);
  });
});
