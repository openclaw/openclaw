import { spawn, type SpawnOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:os";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveOpenClawCliInvocation } from "../../cli-invocation.mjs";
import { requestCliParentTermination } from "../../cli-parent-lifetime.mjs";
import { GATEWAY_SHUTDOWN_RESERVE_MS } from "../infra/gateway-shutdown-budget.js";
import { createDeferredCore } from "../shared/deferred.js";
import { settlesWithin } from "../shared/settle-within.js";
import { AGENT_EXEC_WORKER_ARG, isStandaloneAgentExec } from "./argv-invocation.js";

const readyType = "openclaw.agent-exec.ready";
const startType = "openclaw.agent-exec.start";
const retainedType = "openclaw.agent-exec.retained";
const signalType = "openclaw.agent-exec.signal";
const unhandledSignalType = "openclaw.agent-exec.unhandled-signal";

/** Consume the one-child role before command parsing, discovery or plugin evaluation. */
export async function admitAgentExecWorker(
  argv: string[],
): Promise<(code: number) => Promise<void>> {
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
  const reportRetained = (code: number) => deliver({ type: retainedType, token, code });
  process.once("disconnect", requestCliParentTermination);
  process.on("message", (message: unknown) => {
    if (
      isRecord(message) &&
      message.type === signalType &&
      message.token === token &&
      (message.signal === "SIGINT" || message.signal === "SIGTERM" || message.signal === "SIGHUP")
    ) {
      // Windows has no cooperative Node child.kill(SIGINT). Route the parent's signal
      // to the real command handlers and let its owner enforce the cancellation deadline.
      if (!process.emit(message.signal)) {
        // During bootstrap there may be no command handler to observe the signal yet.
        void deliver({ type: unhandledSignalType, token }).catch(() => {});
      }
    }
  });
  process.channel?.unref();
  return reportRetained;
}

export async function runSupervisedAgentExec(argv: string[]): Promise<number> {
  const invocation = resolveOpenClawCliInvocation({
    entryPath: argv[1],
    args: [AGENT_EXEC_WORKER_ARG, ...argv.slice(2)],
  });
  const options: SpawnOptions = {
    stdio: ["inherit", "inherit", "inherit", "ipc"],
    detached: process.platform !== "win32",
    windowsHide: !process.stdin.isTTY && !process.stdout.isTTY,
  };
  const posix =
    process.platform === "win32" ? undefined : await import("../process/exec-termination.js");
  const windows =
    process.platform === "win32"
      ? (await import("../../scripts/lib/managed-windows-job.mts")).spawnWindowsJobChild(
          invocation.command,
          invocation.args,
          options,
        )
      : undefined;
  if (process.platform === "win32" && !windows) {
    throw new Error(
      "Agent exec could not acquire its Windows Job. Repair the OpenClaw installation and retry.",
    );
  }
  const child = windows?.child ?? spawn(invocation.command, invocation.args, options);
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
    cancelController: new AbortController(),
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
        !(await settlesWithin(confirmed, GATEWAY_SHUTDOWN_RESERVE_MS + 2_000)) ||
        !(await confirmed)[0]
      ) {
        throw new Error(
          "Agent exec could not confirm process-tree cleanup. Inspect retained state before retrying.",
        );
      }
    };
    stopping = retire();
    void stopping.catch((error) => retirementFailure.reject(error));
  };
  const token = randomUUID();
  let admitted = false;
  let reportedCode: number | undefined;
  let interrupted: NodeJS.Signals | undefined;
  let cancellationTimer: NodeJS.Timeout | undefined;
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
    if (message.type === readyType && !admitted && !interrupted) {
      admitted = true;
      child.send({ type: startType, token }, controlFailure);
    } else if (
      interrupted &&
      admitted &&
      message.type === unhandledSignalType &&
      message.token === token
    ) {
      stop();
    } else if (
      admitted &&
      message.type === retainedType &&
      message.token === token &&
      reportedCode === undefined &&
      typeof message.code === "number" &&
      Number.isInteger(message.code) &&
      message.code >= 0 &&
      message.code <= 255
    ) {
      // The command has drained its public output and retained its recovery state.
      // Terminate only this invocation's still-running resources.
      reportedCode = message.code;
      stop();
    }
  });
  const listeners = new Map<NodeJS.Signals, () => void>();
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    const receive = () => {
      if (interrupted || closed) {
        return;
      }
      interrupted = signal;
      if (!admitted) {
        stop();
        return;
      }
      if (windows) {
        child.send({ type: signalType, token, signal }, controlFailure);
      } else {
        child.kill(signal);
      }
      cancellationTimer = setTimeout(stop, GATEWAY_SHUTDOWN_RESERVE_MS);
    };
    process.on(signal, receive);
    listeners.set(signal, receive);
  }
  try {
    const result = await Promise.race([closedResult.promise, retirementFailure.promise]);
    if (interrupted && !windows) {
      stop();
    }
    if (stopping) {
      await stopping;
    } else if (windows) {
      // The Job handle remains ours until every admitted process is gone.
      const extinction = windows.job.certify();
      if (!(await settlesWithin(extinction, GATEWAY_SHUTDOWN_RESERVE_MS))) {
        stop();
        await stopping;
        throw new Error(
          "Agent exec exited with live child processes. Inspect retained state before retrying.",
        );
      }
      if ((await extinction).status !== "confirmed") {
        throw new Error(
          "Agent exec could not confirm Windows Job cleanup. Inspect retained state before retrying.",
        );
      }
    }
    if (interrupted) {
      return 128 + constants.signals[interrupted];
    }
    if (failure) {
      throw failure;
    }
    return (
      reportedCode ?? result.code ?? (result.signal ? 128 + constants.signals[result.signal] : 1)
    );
  } finally {
    clearTimeout(cancellationTimer);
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
