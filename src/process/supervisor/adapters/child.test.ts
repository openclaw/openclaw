import { Writable, type WritableOptions } from "node:stream";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { closeOwnedStdioProcess } from "../../owned-stdio.js";
import type { ProcessExtinctionResult } from "../types.js";
import { createChildAdapter } from "./child.js";
import {
  createStubChild,
  firstSpawnAndWaitParams,
  readyChildAdapter,
  setPlatform,
} from "./child.test-support.js";
import { createPtyAdapter } from "./pty.js";
import { expectWaitStaysPendingUntilSigkillFallback } from "./test-support.js";

const { spawnMock, signalMock, decoderMock, ptySpawnMock, ptyKillMock, signalPtySessionTreeMock } =
  vi.hoisted(() => ({
    spawnMock: vi.fn(),
    ptySpawnMock:
      vi.fn<
        (
          params: Parameters<typeof import("../../terminal-pty.js").spawnTerminalPty>[0],
        ) => ReturnType<typeof createStubPty> | Promise<ReturnType<typeof createStubPty>>
      >(),
    ptyKillMock: vi.fn(),
    signalPtySessionTreeMock: vi.fn(),
    signalMock: vi.fn<typeof import("../../kill-tree.js").signalProcessTree>(),
    decoderMock:
      vi.fn<typeof import("../../../infra/windows-encoding.js").createWindowsOutputDecoder>(),
  }));
vi.mock("../../spawn-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../spawn-utils.js")>()),
  spawnAndWait: spawnMock,
}));
vi.mock("../../kill-tree.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../kill-tree.js")>()),
  signalProcessTree: signalMock,
  signalPtySessionTree: signalPtySessionTreeMock,
}));
vi.mock("../../../infra/windows-encoding.js", () => ({ createWindowsOutputDecoder: decoderMock }));
// mock-isolation: Child-adapter tests own process fixtures and must not initialize the service relay.
vi.mock("../service-child-relay-host.js", () => ({ createServiceChildRelayAdapter: vi.fn() }));

vi.mock("../../terminal-pty.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../terminal-pty.js")>()),
  spawnTerminalPty: ptySpawnMock,
}));

const start = readyChildAdapter(createChildAdapter);
const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
const decode = (chunk: Buffer | string) => chunk.toString();
type Input = Partial<
  Omit<Parameters<typeof start>[0], "anchoredShellCommand" | "stdoutConsumption">
>;
function createSecretChild(options: WritableOptions = { write() {} }) {
  const child = createStubChild();
  const secret = new Writable(options);
  const transient = Buffer.from("selected-secret");
  Object.defineProperty(child.child, "stdio", {
    value: [child.child.stdin, child.child.stdout, child.child.stderr, secret],
    configurable: true,
  });
  spawnMock.mockResolvedValue(child.child);
  return {
    ...child,
    secret,
    transient,
    startSecret: (input: Input = {}) =>
      start({
        argv: ["node", "worker"],
        secretInput: { fd: 3, createData: () => transient },
        ...input,
      }),
  };
}
async function setup(input: Input = {}) {
  const { argv = ["node", "worker"], ...options } = input;
  const stub = createStubChild();
  spawnMock.mockResolvedValue(stub.child);
  const adapter = await start({ argv, stdinMode: "pipe-open", ...options });
  return { ...stub, adapter };
}
function setupTimed(platform = process.platform, input: Input = {}) {
  vi.useFakeTimers();
  setPlatform(platform);
  return setup(input);
}

const spawnArgs = () => firstSpawnAndWaitParams(spawnMock);
function watch(promise: Promise<unknown>) {
  const settled = vi.fn();
  void promise.then(settled, settled);
  return settled;
}
async function advancePending(settled: ReturnType<typeof watch>, ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
  expect(settled).not.toHaveBeenCalled();
}
function observeOutput(adapter: Awaited<ReturnType<typeof start>>) {
  const stdout = vi.fn(),
    stderr = vi.fn();
  adapter.onStdout(stdout);
  adapter.onStderr(stderr);
  return { stdout, stderr };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  Object.defineProperty(process, "platform", originalPlatform);
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("createChildAdapter", () => {
  beforeEach(() => {
    spawnMock.mockReset();
    signalMock.mockReset().mockImplementation((_pid, _signal, options) => options?.onComplete?.());
    decoderMock.mockReset().mockImplementation(() => ({ decode, flush: () => "" }));
    vi.stubEnv("OPENCLAW_SERVICE_MARKER", "");
  });

  it.each([false, true])(
    "waits for target preparation before a direct spawn (refused=%s)",
    async (refused) => {
      setPlatform("darwin");
      const gate = createDeferred();
      const preparing = createDeferred();
      const failure = new Error("saved credential removed");
      const stub = createStubChild();
      spawnMock.mockResolvedValue(stub.child);
      const starting = start({
        argv: ["synthetic-command"],
        prepareTargetSpawn: async () => {
          preparing.resolve();
          await gate.promise;
          if (refused) {
            throw failure;
          }
        },
      });
      const outcome = refused ? expect(starting).rejects.toBe(failure) : starting;
      await preparing.promise;
      expect(spawnMock).not.toHaveBeenCalled();
      gate.resolve();
      await outcome;
      expect(spawnMock).toHaveBeenCalledTimes(refused ? 0 : 1);
      if (!refused) {
        (await starting).dispose();
      }
    },
  );

  it("joins worker exit, closed pipes and the queued IPC disconnect", async () => {
    const { adapter, child, disconnectMock, emitExit } = await setupTimed("darwin", {
      ownedWorker: true,
    });
    disconnectMock.mockImplementation(() => {
      Object.defineProperty(child, "connected", { value: false });
    });
    const settled = watch(adapter.wait());
    adapter.closeStartGate?.();
    for (const stream of [child.stdout, child.stderr]) {
      stream?.emit("end");
      await advancePending(settled);
      stream?.emit("close");
    }
    emitExit(7);
    await advancePending(settled);
    child.emit("disconnect");
    await expect(adapter.wait()).resolves.toEqual({ code: 7, signal: null });
    expect(signalMock).not.toHaveBeenCalled();
    adapter.dispose();
  });

  it.each(["error", "close"])(
    "retains the first worker %s outcome for early and late waits",
    async (first) => {
      const { adapter, child } = await setup({ ownedWorker: true });
      const error = new Error("kill EPERM");
      const pending = first === "close" ? adapter.wait() : undefined;
      child.emit(first, first === "error" ? error : 0, null);
      child.emit(first === "error" ? "close" : "error", first === "error" ? 0 : error, null);
      await nextTurn();
      if (first === "error") {
        await expect(adapter.wait()).rejects.toBe(error);
      } else {
        const result = await pending;
        expect(result).toEqual({ code: 0, signal: null });
        expect(await adapter.wait()).toBe(result);
      }
      adapter.dispose();
    },
  );

  it("captures close while secret delivery is still pending", async () => {
    setPlatform("win32");
    let delivered = "";
    const child = createSecretChild({
      write(chunk, _encoding, callback) {
        delivered = chunk.toString();
        child.emitClose(0);
        setImmediate(callback);
      },
    });
    const adapter = await child.startSecret({ argv: ["claude", "-p"] });
    await expect(adapter.wait()).resolves.toEqual({ code: 0, signal: null });
    expect(delivered).toBe("selected-secret");
    expect(child.transient.equals(Buffer.alloc(child.transient.length))).toBe(true);
  });

  it("withholds scheduled acknowledgement when direct stdin closes before the write", async () => {
    const { child, emitClose } = createStubChild();
    spawnMock.mockResolvedValue(child);
    const onInputSubmitted = vi.fn();
    const result = await Promise.allSettled([
      start({
        argv: ["agent-cli"],
        env: { OPENCLAW_CHILD_OOM_SCORE_ADJ: "0" },
        input: "prompt",
        prepareInput: () => {
          child.stdin!.destroy();
          emitClose(0);
        },
        onInputSubmitted,
      }),
    ]);
    expect(onInputSubmitted).not.toHaveBeenCalled();
    expect(result[0]).toMatchObject({ status: "rejected", reason: { code: "EPIPE" } });
  });

  it("rejects writes after stdin ends and tracks destruction", async () => {
    const { adapter } = await setup();
    expect(adapter.stdin).toMatchObject({ writable: true, writableEnded: false });
    adapter.stdin?.end();
    expect(adapter.stdin).toMatchObject({ writable: false, writableEnded: true });
    const callback = vi.fn();
    adapter.stdin?.write("late", callback);
    expect(callback).toHaveBeenCalledWith(expect.any(Error));
    adapter.stdin?.destroy?.();
    expect(adapter.stdin?.destroyed).toBe(true);
  });

  it("detaches only decoder-owned listeners after the kill fallback", async () => {
    const flush = vi.fn(() => "flushed tail");
    decoderMock.mockImplementation(() => ({
      decode: (chunk) => `decoded:${decode(chunk)}`,
      flush,
    }));
    const { adapter, child } = await setupTimed();
    const stdoutClose = vi.fn(),
      stderrClose = vi.fn();
    child.stdout?.on("close", stdoutClose);
    child.stderr?.on("close", stderrClose);
    const { stdout, stderr } = observeOutput(adapter);
    child.stdout?.emit("data", Buffer.from("drained stdout"));
    child.stderr?.emit("data", Buffer.from("drained stderr"));
    expect(stdout).toHaveBeenCalledExactlyOnceWith("decoded:drained stdout");
    expect(stderr).toHaveBeenCalledExactlyOnceWith("decoded:drained stderr");
    await expectWaitStaysPendingUntilSigkillFallback(adapter.wait(), () => adapter.kill());
    const error = new Error("queued output error");
    child.stderr!.destroy(error);
    adapter.dispose();
    expect([child.stdout?.destroyed, child.stderr?.destroyed]).toEqual([true, true]);
    expect(child.stderr!.errored).toBe(error);
    child.stdout!.emit("data", Buffer.from("late stdout"));
    child.stderr!.emit("data", Buffer.from("late stderr"));
    await vi.runAllTimersAsync();
    expect(stdout).toHaveBeenCalledOnce();
    expect(stderr).toHaveBeenCalledOnce();
    expect(flush).not.toHaveBeenCalled();
    expect(stdoutClose).toHaveBeenCalledOnce();
    expect(stderrClose).toHaveBeenCalledOnce();
  });

  it("does not renew Windows cleanup deadlines or invent extinction on repeated KILL", async () => {
    signalMock.mockImplementationOnce(() => {}).mockImplementationOnce(() => {});
    const { adapter } = await setupTimed("win32");
    const settled = watch(adapter.wait());
    const rejected = expect(closeOwnedStdioProcess(adapter, { force: true })).rejects.toThrow(
      "before the kill deadline",
    );
    await vi.advanceTimersByTimeAsync(3_000);
    adapter.kill("SIGKILL");
    await advancePending(settled, 999);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledExactlyOnceWith({ code: null, signal: "SIGKILL" });
    await rejected;
    adapter.kill("SIGKILL");
    await vi.advanceTimersByTimeAsync(4_000);
    await expect(adapter.waitForExtinction!()).rejects.toThrow("before the kill deadline");
    adapter.dispose();
  });

  it.each(["open", "closed"] as const)(
    "joins Windows tree kill before settling %s streams",
    async (streams) => {
      let complete: (() => void) | undefined;
      signalMock.mockImplementationOnce((_pid, _signal, options) => {
        complete = options?.onComplete;
      });
      const { adapter, child, emitExit, emitClose } = await setupTimed("win32", {
        stdinMode: "pipe-closed",
      });
      const settled = watch(adapter.wait());
      adapter.kill("SIGKILL");
      adapter.closeStartGate?.();
      emitExit(null, "SIGKILL");
      if (streams === "closed") {
        emitClose(null, "SIGKILL");
      }
      await advancePending(settled, 1_000);
      expect([child.stdout?.destroyed, child.stderr?.destroyed]).toEqual([false, false]);
      complete?.();
      await vi.advanceTimersByTimeAsync(0);
      if (streams === "open") {
        await advancePending(settled, 249);
        await vi.advanceTimersByTimeAsync(1);
        expect([child.stdout?.destroyed, child.stderr?.destroyed]).toEqual([true, true]);
      }
      expect(settled).toHaveBeenCalledWith({ code: null, signal: "SIGKILL" });
    },
  );

  it("preserves descendant output after ordinary Windows exit", async () => {
    const { adapter, emitExit, child } = await setupTimed("win32", { stdinMode: "pipe-closed" });
    const { stdout, stderr } = observeOutput(adapter);
    const settled = watch(adapter.wait());
    emitExit(0);
    await advancePending(settled, 1_000);
    expect([child.stdout?.destroyed, child.stderr?.destroyed]).toEqual([false, false]);
    child.stdout?.emit("data", Buffer.from("late stdout"));
    child.stderr?.emit("data", Buffer.from("late stderr"));
    child.stdout?.emit("end");
    child.stderr?.emit("end");
    await vi.runAllTimersAsync();
    expect(stdout).toHaveBeenCalledWith("late stdout");
    expect(stderr).toHaveBeenCalledWith("late stderr");
    expect(settled).toHaveBeenCalledWith({ code: 0, signal: null });
  });

  it.each(["event", "exitCode", "signalCode"] as const)(
    "does not signal an exited Windows fallback root with held output (%s)",
    async (observation) => {
      const { adapter, child, emitExit, killMock } = await setupTimed("win32");
      const settled = watch(adapter.wait());
      const cleanup = watch(adapter.waitForExtinction!());
      try {
        adapter.kill("SIGTERM");
        if (observation === "event") {
          emitExit(0);
        } else if (observation === "exitCode") {
          Object.defineProperty(child, "exitCode", { value: 0 });
        } else {
          Object.defineProperty(child, "signalCode", { value: "SIGTERM" });
        }
        adapter.kill("SIGKILL");
        expect(signalMock).toHaveBeenCalledExactlyOnceWith(
          child.pid,
          "SIGTERM",
          expect.objectContaining({ detached: false }),
        );
        expect(killMock).not.toHaveBeenCalled();
        await advancePending(settled, 3_999);
        expect(cleanup).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(settled).toHaveBeenCalledExactlyOnceWith({ code: null, signal: "SIGKILL" });
        expect(cleanup).toHaveBeenCalledExactlyOnceWith(
          new Error("child cleanup could not be confirmed before the kill deadline"),
        );
      } finally {
        adapter.dispose();
      }
    },
  );

  it.each([undefined, true] as const)(
    "preserves the exact environment for application and owned workers (%s)",
    async (ownedWorker) => {
      setPlatform("linux");
      const argv = ["/usr/bin/node", "worker"];
      const env = { HOME: "/worker-home", PATH: "/usr/bin", DROP_ME: undefined };
      await setup({ argv, exactEnv: true, env, ownedWorker });
      expect(spawnArgs().argv).toEqual(argv);
      expect(spawnArgs().options?.env).toEqual({
        HOME: "/worker-home",
        PATH: "/usr/bin",
      });
    },
  );

  it("retains the cleanup deadline after out-of-order close and disposal", async () => {
    const { adapter, emitClose } = await setupTimed(process.platform, {
      onSpawnCleanup: (cleanup) => void cleanup.catch((error: unknown) => (failure = error)),
    });
    let failure: unknown;
    signalMock.mockImplementationOnce(() => {});
    adapter.kill("SIGKILL");
    adapter.kill("SIGKILL");
    emitClose(0);
    await expect(adapter.wait()).resolves.toEqual({ code: 0, signal: null });
    adapter.dispose();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(failure).toEqual(
      new Error("child cleanup could not be confirmed before the kill deadline"),
    );
  });

  it("records tree signaling rejection in cleanup without an unhandled rejection", async () => {
    const failure = new Error("synthetic tree signaling failed");
    signalMock.mockImplementationOnce(() => {
      throw failure;
    });
    let cleanup: Promise<ProcessExtinctionResult> | undefined;
    const { adapter } = await setup({
      onSpawnCleanup: (promise) => {
        cleanup = promise;
      },
    });
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      adapter.kill("SIGKILL");
      await nextTurn();
      await nextTurn();
      expect(unhandled).not.toHaveBeenCalled();
      await expect(cleanup).rejects.toBe(failure);
    } finally {
      adapter.dispose();
      process.off("unhandledRejection", unhandled);
    }
  });

  it.each(["process", "stdin", "stdout"] as const)(
    "retains startup %s errors and forwards live errors",
    async (source) => {
      const { adapter, ...stub } = await setup();
      const emitter = source === "process" ? stub.child : stub.child[source]!;
      const early = new Error("startup transport failure");
      emitter.emit("error", early);
      emitter.emit("error", new Error("duplicate startup failure"));
      const onError = vi.fn();
      adapter.onError(onError);
      expect(onError).toHaveBeenCalledExactlyOnceWith(early, source);
      const settled = watch(adapter.wait());
      for (let attempt = 0; attempt < 2; attempt++) {
        const live = Object.assign(new Error("kill EPERM"), { code: "EPERM", syscall: "kill" });
        emitter.emit("error", live);
        expect(onError).toHaveBeenLastCalledWith(live, source);
        await Promise.resolve();
        expect(settled).not.toHaveBeenCalled();
      }
      stub.emitExit(0);
      stub.child.stdout?.emit("close");
      stub.child.stderr?.emit("close");
      await Promise.resolve();
      expect(settled).not.toHaveBeenCalled();
      stub.emitClose(0);
      await expect(adapter.wait()).resolves.toEqual({ code: 0, signal: null });
      adapter.dispose();
    },
  );

  it("preserves startup failure when a worker error arrives during secret delivery", async () => {
    setPlatform("win32");
    const deliveryError = new Error("secret delivery failed");
    const { child, killMock, emitClose, transient, startSecret } = createSecretChild({
      write(_chunk, _encoding, callback) {
        child.emit("error", new Error("worker IPC failed"));
        setImmediate(() => callback(deliveryError));
      },
    });
    killMock.mockImplementation(() => {
      setImmediate(() => emitClose(null, "SIGKILL"));
      return true;
    });
    await expect(startSecret({ ownedWorker: true })).rejects.toBe(deliveryError);
    expect(killMock).toHaveBeenCalledWith("SIGKILL");
    expect(transient.equals(Buffer.alloc(transient.length))).toBe(true);
  });

  it("withholds input and secret bytes when request authority retires during spawn", async () => {
    setPlatform("darwin");
    const secretBytes = vi.fn();
    const { child, killMock, emitClose, secret } = createSecretChild({ write: secretBytes });
    const startup = createDeferred<typeof child>();
    const input = vi.spyOn(child.stdin!, "write");
    const createData = vi.fn(() => Buffer.from("synthetic-selected-secret"));
    spawnMock.mockReturnValueOnce(startup.promise);
    const retired = new Error("request authority retired during spawn");
    let current = true;
    const run = start({
      argv: ["agent-cli", "--prompt"],
      input: "private prompt",
      secretInput: { fd: 3, createData },
      assertCurrent: () => {
        if (!current) {
          throw retired;
        }
      },
    });
    const outcome = Promise.allSettled([run]);
    expect(spawnMock).toHaveBeenCalledOnce();
    current = false;
    startup.resolve(child);
    try {
      await nextTurn();
      expect(killMock).toHaveBeenCalledWith("SIGKILL");
      emitClose(null, "SIGKILL");
      expect(await outcome).toEqual([{ status: "rejected", reason: retired }]);
      expect(createData).not.toHaveBeenCalled();
      expect(secretBytes).not.toHaveBeenCalled();
      expect(input).not.toHaveBeenCalled();
    } finally {
      emitClose(0);
      secret.destroy();
      child.removeAllListeners();
    }
  });

  it("joins child closure after tree-first cancellation of blocked secret delivery", async () => {
    setPlatform("win32");
    signalMock.mockImplementationOnce(() => {});
    // The default writer never acknowledges data, leaving construction blocked.
    const { child, killMock, emitClose, startSecret } = createSecretChild();
    const abort = new AbortController();
    const starting = startSecret({
      argv: ["claude", "-p"],
      stdinMode: "pipe-open",
      abortSignal: abort.signal,
    });
    await nextTurn();
    const outcome = Promise.allSettled([starting]);
    const settled = watch(outcome);
    abort.abort();
    await nextTurn();
    expect(signalMock).toHaveBeenCalledWith(
      child.pid,
      "SIGKILL",
      expect.objectContaining({ detached: false }),
    );
    expect(killMock).not.toHaveBeenCalled();
    signalMock.mock.calls[0]?.[2]?.onComplete?.();
    await Promise.resolve();
    expect(killMock).toHaveBeenCalledWith("SIGKILL");
    expect(settled).not.toHaveBeenCalled();
    emitClose(null, "SIGKILL");
    await expect(starting).rejects.toMatchObject({ message: "secret delivery aborted" });
  });
});

function createStubPty(pid = 1234) {
  let exitListener: ((event: { exitCode: number; signal?: number }) => void) | null = null;
  const disposeData = vi.fn();
  const disposeExit = vi.fn();
  return {
    pid,
    write: vi.fn(),
    onData: () => ({ dispose: disposeData }),
    onExit: (listener: (event: { exitCode: number; signal?: number }) => void) => {
      exitListener = listener;
      return { dispose: disposeExit };
    },
    kill: (signal?: string) => ptyKillMock(signal),
    emitExit: (event: { exitCode: number; signal?: number }) => exitListener?.(event),
    disposeData,
    disposeExit,
  };
}

const expectSpawnOptions = () => ptySpawnMock.mock.calls[0]![0];

describe("createPtyAdapter", () => {
  const startPty = (params: Partial<Parameters<typeof createPtyAdapter>[0]> = {}) =>
    createPtyAdapter({ shell: "bash", args: ["-lc", "sleep 10"], ...params });
  async function setupPty(params: Parameters<typeof startPty>[0] = {}) {
    const stub = createStubPty();
    ptySpawnMock.mockReturnValue(stub);
    return { stub, adapter: await startPty(params) };
  }

  it("kills a PTY acquired after construction was aborted", async () => {
    const abort = new AbortController();
    const pending = createDeferred<ReturnType<typeof createStubPty>>();
    const stub = createStubPty();
    ptySpawnMock.mockReturnValue(pending.promise);
    const starting = startPty({ args: ["-lc", "echo started"], abortSignal: abort.signal });
    await vi.waitFor(() => expect(ptySpawnMock).toHaveBeenCalledOnce());
    abort.abort();
    pending.resolve(stub);
    await expect(starting).rejects.toThrow("PTY construction aborted");
    expect(ptyKillMock).toHaveBeenCalledOnce();
  });

  it("prefers the explicit child TERM without merging the Windows ambient env", async () => {
    setPlatform("win32");
    vi.stubEnv("TERM", "ambient-term");
    vi.stubEnv("OPENCLAW_PTY_TEST_SENTINEL", "ambient");
    await setupPty({
      shell: "powershell.exe",
      args: ["-NoLogo"],
      env: { Term: "screen-256color", ONLY_CHILD: "yes", COUNT: "12", DROP_ME: undefined },
    });
    expect(expectSpawnOptions().name).toBe("screen-256color");
    expect(expectSpawnOptions().env).toEqual({
      TERM: "screen-256color",
      ONLY_CHILD: "yes",
      COUNT: "12",
    });
  });

  it("keeps terminal fallback distinct from unconfirmed PTY cleanup", async () => {
    setPlatform("win32");
    vi.useFakeTimers();
    const onSpawnCleanup = vi.fn<(cleanup: Promise<ProcessExtinctionResult>) => void>();
    const { adapter } = await setupPty({ onSpawnCleanup });
    await expectWaitStaysPendingUntilSigkillFallback(adapter.wait(), () => adapter.kill());
    expect(signalPtySessionTreeMock).toHaveBeenCalledWith(1234, "SIGKILL");
    expect(signalMock).not.toHaveBeenCalled();
    expect(ptyKillMock).not.toHaveBeenCalled();
    await expect(onSpawnCleanup.mock.calls[0]![0]).rejects.toThrow(
      "cleanup could not be confirmed",
    );
  });

  it.each([0, 9])(
    "retains PTY exit signal %s over disposal and the kill fallback",
    async (signal) => {
      vi.useFakeTimers();
      const { stub, adapter } = await setupPty();
      const pending = [adapter.wait(), adapter.wait()];
      adapter.kill();
      stub.emitExit({ exitCode: 3, signal });
      await vi.advanceTimersByTimeAsync(4_001);
      const result = await adapter.wait();
      expect(result).toStrictEqual({ code: 3, signal: signal || null });
      expect(adapter.stdin).toMatchObject({ destroyed: true, writable: false });
      stub.emitExit({ exitCode: 9, signal: 15 });
      adapter.dispose();
      for (const wait of [...pending, adapter.wait()]) {
        await expect(wait).resolves.toBe(result);
      }
    },
  );

  it.each([false, true])(
    "ends stdin and disposes listeners (EOF write failed=%s)",
    async (failed) => {
      const { stub, adapter } = await setupPty();
      const failure = new Error("write EIO");
      if (failed) {
        stub.write.mockImplementation(() => {
          throw failure;
        });
      }
      adapter.onStdout(() => undefined);
      expect(adapter.stdin).toMatchObject({ writable: true, writableEnded: false });
      try {
        if (failed) {
          expect(() => adapter.stdin?.end()).toThrow(failure);
        } else {
          adapter.stdin?.end();
          expect(stub.write).toHaveBeenCalledWith(process.platform === "win32" ? "\x1a" : "\x04");
        }
        expect(adapter.stdin).toMatchObject({ writable: false, writableEnded: true });
      } finally {
        const pending = adapter.wait();
        adapter.dispose();
        const result = await pending;
        expect(result).toStrictEqual({ code: null, signal: null });
        await expect(adapter.wait()).resolves.toBe(result);
        expect(adapter.stdin?.destroyed).toBe(true);
        expect(stub.disposeData).toHaveBeenCalledOnce();
        expect(stub.disposeExit).toHaveBeenCalledOnce();
      }
    },
  );
});
