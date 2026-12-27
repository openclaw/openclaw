import { AsyncLocalStorage } from "node:async_hooks";
import { ChildProcess } from "node:child_process";
import { writeSync } from "node:fs";
import { drainProcessOutput } from "../process/output-drain.js";
import type { RuntimeEnv } from "../runtime.js";
import { defaultRuntime, ExitError, restoreRuntimeTerminalState } from "../runtime.js";
import { waitForPendingCliDisposers } from "./runtime-cleanup.js";
import { waitForCliSignalExit } from "./signal-exit-barrier.js";

let requestedExitCode: number | "process" | undefined;
export type AgentExecState =
  | { disposition: "temporary" | "durable" | "retained"; directory: string }
  | { disposition: "removed" };
export type AgentExecSupervisor = {
  cleanupDeadline?: (deadline: number) => void;
  state: (state: AgentExecState) => Promise<void>;
  terminal: (code: number, drained: boolean) => Promise<void>;
};
const agentExecOwner = new AsyncLocalStorage<AgentExecSupervisor>();

export function reportAgentExecCleanupDeadline(deadline: number): void {
  agentExecOwner.getStore()?.cleanupDeadline?.(deadline);
}

export function reportAgentExecState(state: AgentExecState): Promise<void> | undefined {
  return agentExecOwner.getStore()?.state(state);
}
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
  finalize?: () => Promise<void>;
  supervisor?: AgentExecSupervisor;
  runtime?: RuntimeEnv;
}): Promise<void> {
  const runtime = params.runtime ?? defaultRuntime;
  let finalizationFailure: { error: unknown } | undefined;
  try {
    await (params.supervisor ? agentExecOwner.run(params.supervisor, params.run) : params.run());
  } catch (error) {
    if (error instanceof ExitError) {
      if (!requestExitAfterOneShotOutput(runtime, error.code)) {
        throw error;
      }
    } else {
      await params.onError(error);
      requestExitAfterOneShotOutput(runtime, resolveProcessExitCode(1));
    }
  } finally {
    let signalExitCode = await waitForCliSignalExit();
    if (runtime === defaultRuntime) {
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
        }
      }
    }
    if (runtime === defaultRuntime) {
      await waitForPendingCliDisposers();
      signalExitCode = (await waitForCliSignalExit()) ?? signalExitCode;
      const requestedCode = requestedExitCode;
      requestedExitCode = undefined;
      if (signalExitCode !== undefined) {
        process.exitCode = signalExitCode;
      } else if (requestedCode !== undefined) {
        process.exitCode = requestedCode === "process" ? resolveProcessExitCode() : requestedCode;
      }
      if (signalExitCode !== undefined || requestedCode !== undefined) {
        restoreRuntimeTerminalState("CLI exit", { resumeStdinIfPaused: false });
      }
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
  if (finalizationFailure) {
    throw finalizationFailure.error;
  }
  if (params.supervisor && runtime === defaultRuntime) {
    const drained = await new Promise<boolean>((resolve) => {
      drainProcessOutput(
        () => resolve(true),
        () => resolve(false),
      );
    });
    await params.supervisor.terminal(resolveProcessExitCode(), drained);
  }
}

export function exitCliAfterOutput(runtime: RuntimeEnv, exitCode: number): never {
  if (runtime !== defaultRuntime) {
    runtime.exit(exitCode);
  }
  throw new ExitError(exitCode);
}

export function requestExitAfterOneShotOutput(
  runtime: RuntimeEnv = defaultRuntime,
  exitCode?: number,
): boolean {
  if (runtime !== defaultRuntime) {
    return false;
  }
  requestedExitCode = exitCode ?? "process";
  return true;
}

export function requestSettledExitWatchdog(
  delayMs: number,
  failedExitSignal?: "SIGTERM" | "SIGUSR2",
  flushLogs?: () => Promise<void>,
): void {
  settledExitWatchdog = { delayMs, failedExitSignal, flushLogs };
}

export function requestOneShotSettledExitWatchdog(delayMs = 10_000): void {
  requestSettledExitWatchdog(delayMs, "SIGTERM");
}

function armSettledExitWatchdog(params: NonNullable<typeof settledExitWatchdog>): void {
  const { delayMs, failedExitSignal } = params;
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
    const signal = resolveProcessExitCode() === 0 ? "SIGTERM" : failedExitSignal;
    const terminate = process.platform !== "win32" && signal !== undefined;
    writeSync(
      2,
      `command settled but the process is still alive after ${delayMs}ms; active resources: ${resources}; active handles: ${handleTypes}; handle details: ${JSON.stringify(handleDetails ?? [])}${terminate ? "; terminating" : ""}\n`,
    );
    if (terminate) {
      process.removeAllListeners(signal);
      process.kill(process.pid, signal);
    }
  }, delayMs).unref();
}

export function watchCliExitAfterOutput(onStall: () => void): void {
  setTimeout(onStall, 10_000).unref();
}
