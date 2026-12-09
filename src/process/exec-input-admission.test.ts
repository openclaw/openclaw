import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred, nextEventLoopTurn, withinTest } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { isPidAlive } from "../shared/pid-alive.js";
import { readCommandProcessFailure } from "./exec-result.js";
import * as execSpawn from "./exec-spawn.js";
import { runCommandWithTimeout } from "./exec.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const unbufferedExecSpawn: {
  spawnCommandWithInvocation: typeof execSpawn.spawnCommandWithInvocation<{ buffer: false }>;
} = execSpawn;

describe("child input admission", () => {
  it.for(["retired", "cancelled", "exited"] as const)(
    "withholds input and joins preparation when its child is %s",
    async (kind, { signal }) => {
      const effect = path.join(tempDirs.make("openclaw-prepared-input-"), "effect");
      const entered = createDeferred();
      const resume = createDeferred();
      const abort = new AbortController();
      let pid: number | undefined;
      let active = true;
      let childCleanup: Promise<unknown> | undefined;
      const retain = execSpawn.retainCommandProcessCleanup;
      const observeCleanup = vi
        .spyOn(execSpawn, "retainCommandProcessCleanup")
        .mockImplementation((cleanup) => {
          childCleanup = cleanup;
          retain(cleanup);
        });
      const releaseSource = vi.fn();
      const work = runCommandWithTimeout(
        [
          process.execPath,
          "-e",
          kind === "exited"
            ? "process.exit(0)"
            : `process.stdin.on('data',()=>{require('node:fs').writeFileSync(${JSON.stringify(effect)},'effect');process.exit(0)});setInterval(()=>{},1000)`,
        ],
        {
          input: "withheld",
          signal: abort.signal,
          killProcessTree: true,
          timeoutMs: 5_000,
          prepareInput: async (childPid) => {
            pid = childPid;
            entered.resolve();
            await resume.promise;
          },
          beforeInput: () => {
            if (!active) {
              throw new Error("input owner retired");
            }
          },
        },
      )
        .finally(releaseSource)
        .catch((error: unknown) => error);
      try {
        await withinTest(
          Promise.race([
            entered.promise,
            work.then(() => {
              throw new Error("Child finished without preparing its input");
            }),
          ]),
          signal,
        );
        active = false;
        if (kind === "cancelled") {
          abort.abort(new Error("input cancelled"));
        }
        if (kind !== "retired") {
          expect(childCleanup).toBeDefined();
          await withinTest(childCleanup!, signal);
          expect(isPidAlive(pid!)).toBe(false);
          await nextEventLoopTurn();
          expect(releaseSource).not.toHaveBeenCalled();
        }
        resume.resolve();
        const failure = await work;
        expect(failure).toBeInstanceOf(Error);
        expect(readCommandProcessFailure(failure)?.inputReleased).toBe(false);
        expect(existsSync(effect)).toBe(false);
        expect(isPidAlive(pid!)).toBe(false);
        expect(releaseSource).toHaveBeenCalledOnce();
      } finally {
        resume.resolve();
        abort.abort();
        await work;
        observeCleanup.mockRestore();
      }
    },
  );

  it("publishes input only after binding the actual spawned PID and argv", async () => {
    let admittedPid: number | undefined;
    let admittedArgv: readonly string[] | undefined;
    const result = await runCommandWithTimeout(
      [
        process.execPath,
        "-e",
        "let input='';process.stdin.on('data',x=>input+=x);process.stdin.on('end',()=>process.stdout.write(JSON.stringify({pid:process.pid,argv:[process.argv0,...process.execArgv,...process.argv.slice(1)],input})))",
      ],
      {
        input: "owned",
        timeoutMs: 5_000,
        beforeInput: (pid, argv) => {
          admittedPid = pid;
          admittedArgv = argv;
        },
      },
    );
    expect(result.code).toBe(0);
    expect(admittedArgv).toBeDefined();
    expect(JSON.parse(result.stdout)).toEqual({
      pid: admittedPid,
      argv: admittedArgv,
      input: "owned",
    });
  });

  it.each(["refused", "EPIPE", "async"] as const)(
    "joins the child without delivering input when admission is %s",
    async (kind) => {
      let pid: number | undefined;
      const refusal = Object.assign(new Error("authority lost before input"), {
        code: kind === "EPIPE" ? kind : undefined,
      });
      const options = {
        input: "forbidden",
        timeoutMs: 5_000,
        killProcessTree: true,
        beforeInput: (childPid: number) => {
          pid = childPid;
          throw refusal;
        },
      };
      if (kind === "async") {
        // An untyped caller can violate the synchronous callback contract.
        Reflect.set(options, "beforeInput", async (childPid: number) => {
          pid = childPid;
          throw refusal;
        });
      }
      const work = runCommandWithTimeout(
        [
          process.execPath,
          "-e",
          "process.stdin.on('data',()=>process.stdout.write('effect'));setInterval(()=>{},1000)",
        ],
        options,
      );
      if (kind === "async") {
        await expect(work).rejects.toThrow("must complete synchronously");
      } else {
        await expect(work).rejects.toBe(refusal);
        expect(refusal).toMatchObject({
          cleanup: process.platform === "win32" ? "forced" : "cooperative",
        });
      }
      expect(pid).toBeTypeOf("number");
      expect(isPidAlive(pid!)).toBe(false);
    },
  );

  it.runIf(process.platform !== "win32").each([
    { admitted: false, exitCode: 23 },
    { admitted: true, exitCode: 0 },
    { admitted: true, exitCode: 23 },
  ])(
    "preserves results after early stdin closure (admitted=$admitted, exit=$exitCode)",
    { timeout: 5_000 },
    async ({ admitted, exitCode }) => {
      const beforeInput = vi.fn();
      const result = await runCommandWithTimeout(
        [
          process.execPath,
          "-e",
          `require('node:fs').closeSync(0);process.stderr.write('stdin closed\\n');process.exitCode=${exitCode};`,
        ],
        {
          timeoutMs: 3_000,
          // Exceed the pipe buffer so early closure exercises the pending write.
          input: "x".repeat(8 * 1024 * 1024),
          ...(admitted ? { beforeInput } : {}),
        },
      );
      expect(result).toMatchObject({
        code: exitCode,
        stderr: "stdin closed\n",
        termination: "exit",
      });
      expect(beforeInput).toHaveBeenCalledTimes(admitted ? 1 : 0);
    },
  );

  it("cancels and joins the child after a non-EPIPE input fault", async () => {
    const spawn = execSpawn.spawnCommandWithInvocation;
    let child: Pick<ChildProcess, "pid" | "stdin"> | undefined;
    const observeSpawn = vi
      .spyOn(execSpawn, "spawnCommandWithInvocation")
      .mockImplementation((...args) => {
        const spawned = spawn(...args);
        child = spawned.child.nodeChildProcess;
        return spawned;
      });
    const failure = Object.assign(new Error("synthetic stdin failure"), { code: "EIO" });
    const controller = new AbortController();
    let running: ReturnType<typeof runCommandWithTimeout> | undefined;
    try {
      running = runCommandWithTimeout([process.execPath, "-e", "setInterval(()=>{},1000)"], {
        input: "x".repeat(8 * 1024 * 1024),
        beforeInput: () => {
          queueMicrotask(() => child!.stdin!.destroy(failure));
        },
        signal: controller.signal,
        killProcessTree: true,
        timeoutMs: 3_000,
      });
      await expect(running).rejects.toBe(failure);
      expect(child?.pid).toBeTypeOf("number");
      expect(isPidAlive(child!.pid!)).toBe(false);
    } finally {
      controller.abort();
      await running?.catch(() => {});
      observeSpawn.mockRestore();
    }
  });

  it.skipIf(process.platform === "win32")(
    "withholds EOF from a rejected child until its process exits",
    async ({ signal }) => {
      const dir = tempDirs.make("openclaw-exec-input-admission-");
      const effect = path.join(dir, "effect");
      const argv = [
        process.execPath,
        "-e",
        [
          "const fs=require('node:fs')",
          "process.on('SIGTERM',()=>process.exit(0))",
          "fs.writeSync(1,'ready')",
          "fs.readFileSync(0,'utf8')",
          `fs.writeFileSync(${JSON.stringify(effect)},'unauthorized')`,
          "setInterval(()=>{},1000)",
        ].join(";"),
      ];
      const spawnOptions = {
        buffer: false,
        detached: true,
        encoding: "buffer",
        reject: false,
        stdio: ["pipe", "pipe", "pipe"],
      } satisfies Parameters<typeof execSpawn.spawnCommandWithInvocation>[1];
      const spawned = execSpawn.spawnCommandWithInvocation<{ buffer: false }>(argv, spawnOptions);
      let restoreSpawn: (() => void) | undefined;
      try {
        // The real child must install its signal handler before admission rejects.
        // Its synchronous read prevents SIGTERM handling until input reaches EOF.
        expect(await once(spawned.child.stdout!, "data", { signal })).toEqual([
          Buffer.from("ready"),
        ]);
        const spawnSpy = vi
          .spyOn(unbufferedExecSpawn, "spawnCommandWithInvocation")
          .mockImplementationOnce((_argv, options) => {
            expect(options?.buffer).toBe(false);
            return spawned;
          });
        restoreSpawn = () => spawnSpy.mockRestore();
        const refusal = new Error("authority lost before input");
        const work = runCommandWithTimeout(argv, {
          input: "forbidden",
          timeoutMs: 5_000,
          killProcessTree: true,
          beforeInput: () => {
            throw refusal;
          },
        });
        await expect(work).rejects.toBe(refusal);
        expect(existsSync(effect)).toBe(false);
        expect(refusal).toMatchObject({ cleanup: "forced" });
        expect(isPidAlive(spawned.child.pid!)).toBe(false);
      } finally {
        restoreSpawn?.();
        if (
          spawned.child.nodeChildProcess.exitCode === null &&
          spawned.child.nodeChildProcess.signalCode === null
        ) {
          spawned.child.kill("SIGKILL");
        }
        await spawned.child;
      }
    },
  );

  it.skipIf(process.platform === "win32").for([
    { kind: "empty text", input: "" },
    { kind: "empty bytes", input: new Uint8Array(0) },
  ])(
    "preserves $kind completion when an admitted child has closed stdin",
    async ({ input }, { signal }) => {
      const argv = [
        process.execPath,
        "-e",
        "const fs=require('node:fs');fs.closeSync(0);fs.readFile(3,'utf8',(error,text)=>process.exit(!error&&text==='finish'?0:1));fs.writeSync(1,'ready')",
      ];
      const spawnOptions = {
        buffer: false,
        detached: true,
        encoding: "buffer",
        reject: false,
        stdio: ["pipe", "pipe", "pipe", "pipe"],
      } satisfies Parameters<typeof execSpawn.spawnCommandWithInvocation>[1];
      const spawned = execSpawn.spawnCommandWithInvocation<{ buffer: false }>(argv, spawnOptions);
      let restoreSpawn: (() => void) | undefined;
      try {
        expect(await once(spawned.child.stdout!, "data", { signal })).toEqual([
          Buffer.from("ready"),
        ]);
        const spawnSpy = vi
          .spyOn(unbufferedExecSpawn, "spawnCommandWithInvocation")
          .mockImplementationOnce((_argv, options) => {
            expect(options?.buffer).toBe(false);
            return spawned;
          });
        restoreSpawn = () => spawnSpy.mockRestore();
        const control = spawned.child.nodeChildProcess.stdio[3];
        if (!(control instanceof Writable)) {
          throw new Error("Expected a writable child control pipe");
        }
        const beforeInput = vi.fn(() => {
          // Release the control pipe only after admission has published stdin.
          setImmediate(() => control.end("finish"));
        });
        const work = runCommandWithTimeout(argv, {
          input,
          timeoutMs: 5_000,
          killProcessTree: true,
          beforeInput,
        });
        await expect(work).resolves.toMatchObject({ code: 0, cleanup: "normal" });
        expect(beforeInput).toHaveBeenCalledExactlyOnceWith(
          spawned.child.pid,
          spawned.child.nodeChildProcess.spawnargs,
        );
        expect(isPidAlive(spawned.child.pid!)).toBe(false);
      } finally {
        restoreSpawn?.();
        if (
          spawned.child.nodeChildProcess.exitCode === null &&
          spawned.child.nodeChildProcess.signalCode === null
        ) {
          spawned.child.kill("SIGKILL");
        }
        await spawned.child;
      }
    },
  );
});
