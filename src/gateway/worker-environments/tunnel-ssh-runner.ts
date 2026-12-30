import { spawn } from "node:child_process";
import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { redactSensitiveText } from "../../logging/redact.js";
import { releaseChildProcessOutputAfterExit } from "../../process/child-process.js";
import {
  runCommandWithTimeout,
  type CommandOptions,
  type SpawnResult,
} from "../../process/exec.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { settlesWithin } from "../../shared/settle-within.js";

export const WORKER_TUNNEL_READY_MARKER = "OPENCLAW_WORKER_TUNNEL_READY";

const STOP_GRACE_MS = 1_500;
const STOP_KILL_WAIT_MS = 2_000;
const STDERR_LIMIT = 4_096;

type WorkerSshProcessExit = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderrTail?: string;
};

export type WorkerSshProcess = {
  ready: Promise<void>;
  exited: Promise<WorkerSshProcessExit>;
  stop(): Promise<void>;
};

export type WorkerSshRunner = {
  start(argv: string[], options: CommandOptions): WorkerSshProcess;
  run(argv: string[], options: CommandOptions): Promise<SpawnResult>;
};

export function workerSshProcessError(stderr: string): Error {
  const detail = workerSshStderrTail(stderr);
  return new Error(detail ? `Worker SSH tunnel failed: ${detail}` : "Worker SSH tunnel failed");
}

function workerSshStderrTail(stderr: string): string | undefined {
  const redacted = redactSensitiveText(stderr, { mode: "tools" }).replace(/\s+/gu, " ").trim();
  return redacted ? sliceUtf16Safe(redacted, -STDERR_LIMIT) : undefined;
}

export const workerSshRunner: WorkerSshRunner = {
  run: runCommandWithTimeout,
  start(argv, options) {
    const [command, ...args] = argv;
    if (!command) {
      throw new Error("Worker SSH runner requires a command");
    }
    const child = spawn(command, args, {
      env: options.baseEnv,
      signal: options.signal,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const releaseOutput = releaseChildProcessOutputAfterExit(child);
    let exitedSettled = false;
    let readySettled = false;
    let childExited = false;
    const readiness = createDeferredCore();
    const exit = createDeferredCore<WorkerSshProcessExit>();
    const ready = readiness.promise;
    const exited = exit.promise;
    void ready.catch(() => {});
    let stdout = "";
    let stderr = "";
    const settleReadyError = () => {
      if (readySettled) {
        return;
      }
      readySettled = true;
      readiness.reject(workerSshProcessError(stderr));
    };
    const settleExited = (result: WorkerSshProcessExit) => {
      if (exitedSettled) {
        return;
      }
      exitedSettled = true;
      releaseOutput();
      const stderrTail = workerSshStderrTail(stderr);
      exit.resolve({ ...result, ...(stderrTail ? { stderrTail } : {}) });
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("error", () => {});
    child.stdout.on("data", (chunk: string) => {
      if (readySettled || childExited) {
        return;
      }
      stdout = sliceUtf16Safe(`${stdout}${chunk}`, -STDERR_LIMIT);
      if (stdout.split(/\r?\n/u).includes(WORKER_TUNNEL_READY_MARKER)) {
        readySettled = true;
        readiness.resolve();
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("error", () => {});
    child.stderr.on("data", (chunk: string) => {
      stderr = sliceUtf16Safe(`${stderr}${chunk}`, -STDERR_LIMIT);
    });
    child.once("error", () => {
      settleReadyError();
      if (child.pid === undefined) {
        settleExited({ code: null, signal: null });
      }
    });
    child.once("exit", () => {
      childExited = true;
      child.stdin.destroy();
    });
    child.once("close", (code, signal) => {
      settleReadyError();
      settleExited({ code, signal });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(options.input);

    let stopPromise: Promise<void> | undefined;
    return {
      ready,
      exited,
      stop() {
        return (stopPromise ??= (async () => {
          if (exitedSettled) {
            return;
          }
          child.kill("SIGTERM");
          await settlesWithin(exited, resolveTimeoutMs("gateway.stop-grace", STOP_GRACE_MS));
          if (!exitedSettled) {
            const killDelivered = child.kill("SIGKILL");
            if (
              !(await settlesWithin(
                exited,
                resolveTimeoutMs("gateway.stop-kill-wait", STOP_KILL_WAIT_MS),
              ))
            ) {
              throw workerSshProcessError(
                killDelivered
                  ? "SSH child did not exit after SIGKILL; it may still be running"
                  : "SIGKILL delivery failed; SSH child may still be running",
              );
            }
          }
        })().catch((error: unknown) => {
          stopPromise = undefined;
          throw error;
        }));
      },
    };
  },
};
