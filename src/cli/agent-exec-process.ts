import { spawn, type SpawnOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:os";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveOpenClawCliInvocation } from "../../cli-invocation.mjs";
import {
  bindAgentExecParentSignals,
  publishAgentExecCleanupDeadline,
  requestCliParentTermination,
} from "../../cli-parent-lifetime.mjs";
import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import { getAgentExecOutputMode } from "../infra/cli-root-options.js";
import {
  AGENT_EXEC_RETIRE_TIMEOUT_MS,
  AGENT_EXEC_CANCEL_TIMEOUT_MS,
  GATEWAY_SHUTDOWN_RESERVE_MS,
  RESPAWN_SIGNAL_FORCE_KILL_GRACE_MS,
} from "../infra/gateway-shutdown-budget.js";
import { createDeferredCore } from "../shared/deferred.js";
import { settlesWithin } from "../shared/settle-within.js";
import { AGENT_EXEC_WORKER_ARG, isStandaloneAgentExec } from "./argv-invocation.js";
import { expectedCliError } from "./expected-cli-error.js";
import type { AgentExecState, AgentExecSupervisor } from "./one-shot-exit.js";
import { startSignalObserver } from "./signal-exit-barrier.js";

const readyType = "openclaw.agent-exec.ready";
const startType = "openclaw.agent-exec.start";
const acceptedType = "openclaw.agent-exec.accepted";
const terminalType = "openclaw.agent-exec.terminal";
const stateType = "openclaw.agent-exec.state";
const cleanupType = "openclaw.agent-exec.cleanup-deadline";
const signalType = "openclaw.agent-exec.signal";
const unhandledSignalType = "openclaw.agent-exec.unhandled-signal";

/** Consume the one-child role before command parsing, discovery or plugin evaluation. */
export async function admitAgentExecWorker(
  argv: string[],
): Promise<AgentExecSupervisor & Disposable> {
  if (
    argv[2] !== AGENT_EXEC_WORKER_ARG ||
    !isStandaloneAgentExec(argv.toSpliced(2, 1)) ||
    !process.connected ||
    !process.send
  ) {
    throw new Error("Agent exec worker requires its owning CLI process.");
  }
  argv.splice(2, 1);
  const send = process.send.bind(process);
  const deliver = (message: object) =>
    new Promise<void>((resolve, reject) => {
      send(message, (error) => (error ? reject(error) : resolve()));
    });
  const start = createDeferredCore<string>();
  void start.promise.catch(() => {});
  const disconnected = () =>
    start.reject(new Error("Agent exec owner disconnected before admission."));
  const admit = (message: unknown) => {
    if (isRecord(message) && message.type === startType && typeof message.token === "string") {
      start.resolve(message.token);
    } else {
      start.reject(new Error("Invalid agent exec worker admission."));
    }
  };
  process.once("disconnect", disconnected);
  process.once("message", admit);
  let token: string;
  try {
    await deliver({ type: readyType });
    if (!(await settlesWithin(start.promise, GATEWAY_SHUTDOWN_RESERVE_MS))) {
      throw new Error("Agent exec worker admission timed out.");
    }
    token = await start.promise;
  } finally {
    process.off("disconnect", disconnected);
    process.off("message", admit);
  }
  if (process.platform === "win32") {
    process.once("disconnect", requestCliParentTermination);
  } else {
    process.once("disconnect", () => {
      // A standalone worker leads its own detached group. When its parent dies,
      // no other owner can finish retiring helpers from that group.
      const observed = process.emit("SIGTERM");
      void import("../process/spawn-broker/cleanup.js")
        .then(async ({ drainCurrentBrokerProcessGroup }) => {
          if (
            !(await settlesWithin(drainCurrentBrokerProcessGroup(), AGENT_EXEC_RETIRE_TIMEOUT_MS))
          ) {
            throw new Error("Worker group retirement timed out.");
          }
        })
        .catch(() =>
          process.stderr.write(
            "Agent exec could not confirm worker-group cleanup after owner disconnect.\n",
          ),
        )
        .finally(() =>
          requestCliParentTermination(() => {
            if (!observed) {
              process.kill(process.pid, "SIGTERM");
            }
          }),
        );
    });
  }
  let consoleInterrupt: "handled" | "unhandled" | undefined;
  if (process.platform === "win32") {
    startSignalObserver(() =>
      process.prependListener("SIGINT", () => {
        // Keep the worker alive through a second delivery by the console or parent.
        consoleInterrupt ??= process.listenerCount("SIGINT") > 1 ? "handled" : "unhandled";
      }),
    );
  }
  process.on("message", (message: unknown) => {
    if (
      isRecord(message) &&
      message.type === signalType &&
      message.token === token &&
      (message.signal === "SIGINT" || message.signal === "SIGTERM" || message.signal === "SIGHUP")
    ) {
      // Windows has no cooperative Node child.kill(SIGINT). Route the parent's signal
      // to the real command handlers and let its owner enforce the cancellation deadline.
      if (message.signal === "SIGINT" && consoleInterrupt === "handled") {
        return;
      }
      if (
        !process.emit(message.signal) ||
        (message.signal === "SIGINT" && consoleInterrupt === "unhandled")
      ) {
        // During bootstrap there may be no command handler to observe the signal yet.
        void deliver({ type: unhandledSignalType, token }).catch(() => {});
      }
    }
  });
  // The parent renders startup failures until this child commits to running the CLI.
  await deliver({ type: acceptedType, token });
  // A pending disposer and its deadline can both be unreferenced. Keep the owner
  // channel alive until the terminal receipt, or until this entry abandons the worker.
  process.channel?.ref();
  const release = () => process.channel?.unref();
  return {
    [Symbol.dispose]: release,
    cleanupDeadline: (deadline) => {
      void deliver({ type: cleanupType, token, deadline }).catch(() => {});
    },
    state: (state) => deliver({ type: stateType, token, ...state }),
    terminal: (code, drained) =>
      deliver({ type: terminalType, token, code, drained }).finally(release),
  };
}

export async function runStandaloneAgentExec(argv: string[]): Promise<number> {
  let admitted = false;
  try {
    return await runSupervisedAgentExec(argv, () => {
      admitted = true;
    });
  } catch (error) {
    const { formatCliFailureLines, formatCliJsonFailure } = await import("./failure-output.js");
    // Only the worker writes a command envelope after admission. A later owner
    // failure remains observable on stderr without appending a second JSON value.
    if (!admitted && getAgentExecOutputMode(argv) === "json") {
      process.stdout.write(JSON.stringify(formatCliJsonFailure(error)) + "\n");
    }
    for (const line of formatCliFailureLines({
      title: admitted ? "Agent exec cleanup failed." : "Could not start agent exec.",
      error,
      argv,
    })) {
      process.stderr.write(line + "\n");
    }
    return 1;
  }
}

export async function runSupervisedAgentExec(
  argv: string[],
  onAdmission?: () => void,
): Promise<number> {
  const invocation = resolveOpenClawCliInvocation({
    entryPath: argv[1],
    args: [AGENT_EXEC_WORKER_ARG, ...argv.slice(2)],
  });
  const options: SpawnOptions = {
    stdio: ["inherit", "inherit", "inherit", "ipc"],
    detached: process.platform !== "win32",
    windowsHide: !process.stdin.isTTY && !process.stdout.isTTY,
  };
  const cancelController = new AbortController();
  const posix =
    process.platform === "win32" ? undefined : await import("../process/exec-termination.js");
  const windows =
    process.platform === "win32"
      ? (await import("../../scripts/lib/managed-windows-job.mts")).spawnWindowsJobChild(
          invocation.command,
          invocation.args,
          options,
          undefined,
          true,
        )
      : undefined;
  if (process.platform === "win32" && !windows) {
    throw expectedCliError(
      "Agent exec could not acquire its Windows Job. Repair the OpenClaw installation and retry.",
    );
  }
  const child =
    windows?.child ??
    spawn(invocation.command, invocation.args, { ...options, signal: cancelController.signal });
  let closed = false;
  let failure: Error | undefined;
  const closedResult = createDeferredCore<{ code: number | null; signal: NodeJS.Signals | null }>();
  child.on("error", (error) => {
    failure ??= error;
  });
  child.once("close", (code, signal) => {
    closed = true;
    closedResult.resolve({ code, signal });
  });
  const group = posix?.createCommandTerminationController({
    child,
    cancelController,
    processTree: { mode: "force" },
    killGraceMs: 0,
    isChildExited: () => closed,
    isCommandSettled: () => closed,
  });
  const retirementFailure = createDeferredCore<never>();
  void retirementFailure.promise.catch(() => {});
  let stopping: Promise<void> | undefined;
  const stop = () => {
    if (stopping) {
      return;
    }
    const retire = async () => {
      if (windows) {
        windows.job.stop();
      } else {
        group?.terminate();
      }
      const extinction = windows
        ? windows.job.certify().then((result) => result.status === "confirmed")
        : group!.settle().then((result) => result !== "uncertain");
      const confirmed = Promise.all([extinction, closedResult.promise]);
      if (
        !(await settlesWithin(confirmed, AGENT_EXEC_RETIRE_TIMEOUT_MS)) ||
        !(await confirmed)[0]
      ) {
        throw new Error(
          "Agent exec could not confirm process-tree cleanup. Inspect retained state before retrying.",
        );
      }
    };
    stopping = retire();
    void stopping.catch((error: unknown) => retirementFailure.reject(error));
  };
  const token = randomUUID();
  let startSent = false;
  let admitted = false;
  let reportedCode: number | undefined;
  let state: Exclude<AgentExecState, { disposition: "removed" }> | undefined;
  let forcedTerminal = false;
  let forcedCancel = false;
  let interrupted: NodeJS.Signals | undefined;
  let cancellationTimer: NodeJS.Timeout | undefined;
  let lastCleanupDeadline = 0;
  let cancellationStartedAt = 0;
  const armCancellation = () => {
    if (!interrupted || stopping || reportedCode !== undefined) {
      return;
    }
    const deadline =
      Math.max(cancellationStartedAt, lastCleanupDeadline) + AGENT_EXEC_CANCEL_TIMEOUT_MS;
    publishAgentExecCleanupDeadline(
      deadline + AGENT_EXEC_RETIRE_TIMEOUT_MS + 2 * RESPAWN_SIGNAL_FORCE_KILL_GRACE_MS,
    );
    clearTimeout(cancellationTimer);
    cancellationTimer = setTimeout(
      () => {
        forcedCancel = true;
        stop();
      },
      Math.min(2 ** 31 - 1, Math.max(1, deadline - Date.now())),
    );
  };
  const controlFailure = (error: Error | null) => {
    if (error && !closed) {
      failure ??= error;
      stop();
    }
  };
  child.on("message", (message: unknown) => {
    if (!isRecord(message) || windows?.job.isControlMessage(message)) {
      return;
    }
    if (message.type === readyType && !startSent && !interrupted) {
      startSent = true;
      child.send({ type: startType, token }, controlFailure);
      return;
    }
    if (message.type === acceptedType && startSent && message.token === token && !admitted) {
      admitted = true;
      onAdmission?.();
      return;
    }
    if (!admitted || message.token !== token || reportedCode !== undefined) {
      return;
    }
    if (interrupted && message.type === unhandledSignalType) {
      stop();
    } else if (
      message.type === cleanupType &&
      typeof message.deadline === "number" &&
      Number.isSafeInteger(message.deadline) &&
      message.deadline > lastCleanupDeadline &&
      message.deadline <= Date.now() + 2 ** 31 - 1
    ) {
      lastCleanupDeadline = message.deadline;
      armCancellation();
    } else if (message.type === stateType) {
      if (message.disposition === "removed") {
        state = undefined;
      } else if (
        (message.disposition === "temporary" ||
          message.disposition === "durable" ||
          message.disposition === "retained") &&
        typeof message.directory === "string" &&
        path.isAbsolute(message.directory)
      ) {
        state = {
          disposition: message.disposition,
          directory: sanitizeTerminalText(message.directory),
        };
      }
    } else if (
      message.type === terminalType &&
      typeof message.drained === "boolean" &&
      typeof message.code === "number" &&
      Number.isInteger(message.code) &&
      message.code >= 0 &&
      message.code <= 255
    ) {
      reportedCode = message.code;
      if (!message.drained) {
        failure ??= new Error(
          "Agent exec could not confirm delivery of its output. Check the output destination and inspect the run before retrying because the command may have completed.",
        );
      }
      // No further command work is admitted. Prefer natural close but a rejecting
      // disposer may have stopped tracking its promise while leaving a live handle.
      clearTimeout(cancellationTimer);
      cancellationTimer = setTimeout(() => {
        forcedTerminal = true;
        stop();
      }, RESPAWN_SIGNAL_FORCE_KILL_GRACE_MS);
    }
  });
  const listeners = new Map<NodeJS.Signals, () => void>();
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    const receive = () => {
      if (interrupted || closed) {
        return;
      }
      interrupted = signal;
      cancellationStartedAt = Date.now();
      if (!admitted) {
        stop();
        return;
      }
      if (windows) {
        child.send({ type: signalType, token, signal }, controlFailure);
      } else {
        child.kill(signal);
      }
      armCancellation();
    };
    process.on(signal, receive);
    listeners.set(signal, receive);
  }
  const unbindParent = bindAgentExecParentSignals((signal) => listeners.get(signal)?.());
  try {
    const result = await Promise.race([closedResult.promise, retirementFailure.promise]);
    // An unref'd plugin child can outlive a normally exiting CLI worker. Settle the
    // exact Job or process group even when the leader already wrote a successful result.
    stop();
    await stopping;
    if (state?.disposition === "retained") {
      // A worker may receive a signal directly. It entrusted this diagnostic to
      // the parent regardless of which process first observed the interruption.
      process.stderr.write(`Retained state: ${state.directory}\n`);
    } else if (forcedCancel) {
      process.stderr.write(
        state
          ? `Agent exec cleanup exceeded its cancellation deadline. Inspect this state directory if present: ${state.directory}\n`
          : "Agent exec cleanup exceeded its cancellation deadline. Inspect the invocation state before retrying.\n",
      );
    }
    if (interrupted) {
      return 128 + constants.signals[interrupted];
    }
    if (!admitted) {
      if (failure && !startSent) {
        throw failure;
      }
      // The same ready-then-disconnect can surface as a closed child or an IPC
      // write failure. In both cases the worker never accepted the command.
      throw expectedCliError(
        "Agent exec worker closed before accepting the command. Check the OpenClaw installation and retry.",
      );
    }
    if (failure) {
      throw failure;
    }
    if (result.code === 0 && reportedCode === undefined) {
      const recovery =
        state && state.disposition !== "retained"
          ? `Inspect this state directory if present before retrying: ${state.directory}`
          : "Inspect the run before retrying.";
      throw expectedCliError(
        `Agent exec worker exited before confirming completion. Check the output destination. ${recovery}`,
      );
    }
    return (
      (forcedTerminal ? reportedCode : undefined) ??
      result.code ??
      (result.signal ? 128 + constants.signals[result.signal] : 1)
    );
  } finally {
    clearTimeout(cancellationTimer);
    unbindParent();
    for (const [signal, listener] of listeners) {
      process.off(signal, listener);
    }
    if (!closed) {
      // The owner has already reported uncertain extinction. Drop only its IPC and
      // kernel handle so the standalone caller can return that failure.
      windows?.job.close();
      if (child.connected) {
        child.disconnect();
      }
      child.unref();
    }
  }
}
