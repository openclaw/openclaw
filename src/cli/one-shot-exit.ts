import { ChildProcess } from "node:child_process";
import { writeSync } from "node:fs";
import { drainProcessOutput } from "../process/output-drain.js";
import type { RuntimeEnv } from "../runtime.js";
import { defaultRuntime, ExitError, restoreRuntimeTerminalState } from "../runtime.js";
import { waitForPendingCliDisposers } from "./runtime-cleanup.js";
import { hasCliSignalExit, waitForCliSignalExit } from "./signal-exit-barrier.js";

const reportedExitErrors = new WeakSet<ExitError>();
let requestedExitCode: number | "process" | undefined;
let preserveFailureOverSignal = false;
let settledExitWatchdog:
  | {
      delayMs: number;
      failedExitSignal?: "SIGTERM" | "SIGUSR2";
      flushLogs?: () => Promise<void>;
    }
  | undefined;

function resolveProcessExitCode(fallback = 0): number {
  const value = process.exitCode;
  if (typeof value === "number") {
    return Number.isInteger(value) ? value : fallback;
  }
  if (typeof value === "string" && /^-?\d+$/u.test(value.trim())) {
    return Number.parseInt(value, 10);
  }
  return fallback;
}

export async function runCliWithExitFinalization(params: {
  run: () => Promise<void>;
  onError: (error: unknown) => void | Promise<void>;
  /** Join caller-owned state after command cleanup and before process completion. */
  finalize?: () => Promise<void>;
  runtime?: RuntimeEnv;
}): Promise<void> {
  const runtime = params.runtime ?? defaultRuntime;
  let finalizationFailure: { error: unknown } | undefined;
  try {
    await params.run();
  } catch (error) {
    const signalActive = hasCliSignalExit();
    if (error instanceof ExitError) {
      if (!requestExitAfterOneShotOutput(runtime, error.code)) {
        throw error;
      }
      preserveFailureOverSignal ||= error.code !== 0 && reportedExitErrors.has(error);
    } else {
      await params.onError(error);
      const code = resolveProcessExitCode(1);
      if (requestExitAfterOneShotOutput(runtime, code) && code !== 0 && !signalActive) {
        preserveFailureOverSignal = true;
      }
    }
  } finally {
    let signalExitCode = await waitForCliSignalExit();
    if (runtime === defaultRuntime) {
      // A disposer warning is not completion. Native writers must settle before
      // finalizers close their databases, and before Node tears down the isolate.
      await waitForPendingCliDisposers();
    }
    if (params.finalize) {
      try {
        await params.finalize();
      } catch (error) {
        try {
          await params.onError(error);
        } catch (reportError) {
          finalizationFailure = { error: reportError };
        }
        if (!requestExitAfterOneShotOutput(runtime, 1)) {
          finalizationFailure ??= { error };
        } else {
          preserveFailureOverSignal = true;
        }
      }
    }
    if (runtime === defaultRuntime) {
      await waitForPendingCliDisposers();
      const lateSignalExitCode = await waitForCliSignalExit();
      if (!signalExitCode || signalExitCode === "0") {
        signalExitCode = lateSignalExitCode ?? signalExitCode;
      }
      const requestedCode = requestedExitCode;
      const preserveFailure = preserveFailureOverSignal;
      requestedExitCode = undefined;
      preserveFailureOverSignal = false;
      const resolvedCode = requestedCode === "process" ? resolveProcessExitCode() : requestedCode;
      const finalCode =
        preserveFailure && resolvedCode ? resolvedCode : (signalExitCode ?? resolvedCode);
      if (finalCode !== undefined) {
        process.exitCode = finalCode;
      }
      if (signalExitCode !== undefined || requestedCode !== undefined) {
        // Explicit exits retain runtime.exit's terminal contract after owned cleanup.
        // Ordinary command completion must not add ANSI bytes to its output.
        restoreRuntimeTerminalState("CLI exit", { resumeStdinIfPaused: false });
      }
      // Final disposers can log after the Gateway's earlier flush. Join those writes before
      // bounding leftover handles; natural exit still avoids forcing V8 compiler teardown.
      if (settledExitWatchdog !== undefined) {
        await (
          settledExitWatchdog.flushLogs ??
          (async () => (await import("../logging/logger.js")).flushLogger())
        )();
        await new Promise<void>((resolve) => {
          drainProcessOutput(resolve);
        });
        armSettledExitWatchdog(settledExitWatchdog);
        settledExitWatchdog = undefined;
      }
    }
  }
  // A cleanup failure must not replace an embedded runtime's original exit.
  if (finalizationFailure) {
    throw finalizationFailure.error;
  }
}

/** Unwind an already-reported CLI outcome before shared cleanup and output draining. */
export function exitCliAfterOutput(runtime: RuntimeEnv, exitCode: number): never {
  if (runtime !== defaultRuntime) {
    runtime.exit(exitCode);
  }
  const error = new ExitError(exitCode);
  if (exitCode !== 0) {
    reportedExitErrors.add(error);
  }
  throw error;
}

export function requestExitAfterOneShotOutput(
  runtime: RuntimeEnv = defaultRuntime,
  exitCode?: number,
): boolean {
  if (runtime !== defaultRuntime) {
    return false;
  }
  requestedExitCode = exitCode ?? "process";
  const resolved = exitCode ?? resolveProcessExitCode();
  preserveFailureOverSignal = resolved !== 0 && (preserveFailureOverSignal || !hasCliSignalExit());
  return true;
}

/**
 * Long-lived owners retire their deadline watchdogs once shutdown settles. Ask the CLI to bound
 * a referenced handle nobody closed after every command-owned job, disposer and finalizer ends.
 */
/** A Gateway passes its already-loaded log flush: exit can follow an in-place update. */
export function requestSettledExitWatchdog(
  delayMs: number,
  failedExitSignal?: "SIGTERM" | "SIGUSR2",
  flushLogs?: () => Promise<void>,
): void {
  settledExitWatchdog = { delayMs, failedExitSignal, flushLogs };
}

/**
 * Finite maintenance commands have no supervisor restart status to preserve, and a shell is
 * waiting on them, so a referenced handle nobody closed cannot hold a failed outcome open either.
 */
export function requestOneShotSettledExitWatchdog(delayMs = 10_000): void {
  requestSettledExitWatchdog(delayMs, "SIGTERM");
}

function armSettledExitWatchdog(params: NonNullable<typeof settledExitWatchdog>): void {
  const { delayMs, failedExitSignal } = params;
  // Unref'd: a natural exit is never delayed.
  setTimeout(() => {
    const { TLSSocket } = process.getBuiltinModule("node:tls");
    const summarize = (names: string[]) => {
      const counts = new Map<string, number>();
      for (const name of names) {
        counts.set(name, (counts.get(name) ?? 0) + 1);
      }
      return [...counts].map(([name, count]) => `${name}x${count}`).join(", ") || "unreported";
    };
    const handles =
      // SAFETY: Node's diagnostic API returns handle objects; other runtimes may omit it.
      (process as NodeJS.Process & { _getActiveHandles?: () => object[] })["_getActiveHandles"]?.();
    const resources = summarize(process.getActiveResourcesInfo());
    const handleTypes = summarize(handles?.map((handle) => handle.constructor.name) ?? []);
    const handleDetails = handles?.slice(0, 8).map((handle) => {
      if (handle === process.stdout || handle === process.stderr) {
        return handle === process.stdout ? "stdout" : "stderr";
      }
      if (handle instanceof TLSSocket) {
        return { tls: (handle.servername || "").slice(0, 255), remote: handle.remoteAddress };
      }
      if (handle instanceof ChildProcess) {
        return { argv0: handle.spawnargs[0]?.slice(0, 255) };
      }
      return handle.constructor.name;
    });
    // Only a clean POSIX outcome is ended here unless the caller opted out; a non-zero status
    // can be a supervisor's restart instruction that no signal can carry, so it stays with the
    // supervisor.
    const signal = resolveProcessExitCode() === 0 ? "SIGTERM" : failedExitSignal;
    const terminate = process.platform !== "win32" && signal !== undefined;
    writeSync(
      2,
      `command settled but the process is still alive after ${delayMs}ms; active resources: ${resources}; active handles: ${handleTypes}; handle details: ${JSON.stringify(handleDetails ?? [])}${terminate ? "; terminating" : ""}\n`,
    );
    if (terminate) {
      // Default signal action avoids Node teardown. SIGUSR2 preserves a failed stop
      // for supervisors; SIGTERM represents a clean stop or a finite command exit.
      process.removeAllListeners(signal);
      process.kill(process.pid, signal);
    }
  }, delayMs).unref();
}

/** Report unsettled cleanup without bypassing its native resource owner. */
export function watchCliExitAfterOutput(onStall: () => void): void {
  setTimeout(onStall, 10_000).unref();
}
