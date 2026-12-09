import type { ChildProcess } from "node:child_process";
import { expectDefined } from "@openclaw/normalization-core";
import { getProcessInstanceStartTime } from "../shared/pid-alive.js";
import type { CommandOutputStream } from "./exec-output.js";
import type { CommandOptions, HostBoundCommandOptions } from "./exec-runner.js";
import {
  resolveScopedCommand,
  reserveCommandProcessCustody,
  spawnCommandWithInvocation,
  waitForCommandSpawn,
} from "./exec-spawn.js";
import { createCommandTerminationController } from "./exec-termination.js";
import { BrokerChild } from "./spawn-broker/child.js";
import { getSpawnBroker } from "./spawn-broker/context-state.js";
import type { ServiceChildRelayAdapter } from "./supervisor/service-child-relay-preparation.js";

type Observers = {
  exit: (code: number | null, signal: NodeJS.Signals | null) => void;
  data: (stream: CommandOutputStream, chunk: Buffer | string) => void;
  error: (error: Error, stream: CommandOutputStream) => void;
};
type Transport = {
  nodeChild?: ChildProcess;
  readonly pid?: number;
  readonly killed: boolean;
  usesWindowsExitCodeShim: boolean;
  ready?: Promise<unknown>;
  result: Promise<{
    exitCode?: number;
    signal?: NodeJS.Signals;
    failed: boolean;
    timedOut?: boolean;
    isCanceled?: boolean;
    isTerminated?: boolean;
    isMaxBuffer?: boolean;
    code?: string;
    cause?: unknown;
  }>;
  observe: (observers: Observers) => void;
  cancel: () => void;
  terminate: () => void;
  settle: ReturnType<typeof createCommandTerminationController>["settle"];
};

export function startHostBoundCommand(
  argv: string[],
  options: HostBoundCommandOptions,
): Transport | undefined {
  if (process.platform !== "linux" || getSpawnBroker()) {
    return undefined;
  }
  const stop = new AbortController();
  let adapter: ServiceChildRelayAdapter | undefined;
  let extinction: Promise<unknown> | undefined;
  let admitted = false;
  const command = resolveScopedCommand(argv, options);
  const reservation = reserveCommandProcessCustody(command.argv);
  const stopTarget = () => adapter?.kill(admitted ? "SIGTERM" : "SIGKILL");
  const created = (async () => {
    const { createServiceChildRelayAdapter } =
      await import("./supervisor/service-child-relay-host.js");
    stop.signal.throwIfAborted();
    return createServiceChildRelayAdapter({
      command: expectDefined(command.argv[0], "command executable"),
      args: command.argv.slice(1),
      cwd: options.cwd,
      env: command.env,
      input: options.input,
      stdinMode: options.input === undefined ? "inherit" : "pipe-closed",
      retainNativeCustody: true,
      terminateOnHostLoss: true,
      oomScoreWrapperSelected: false,
      initiateSpawn: (launch) => {
        stop.signal.throwIfAborted();
        return launch();
      },
      prepareInput: () => stop.signal.throwIfAborted(),
      onSpawnCleanup: (cleanup) => {
        extinction = cleanup;
      },
    });
  })();
  const ready = created.then(async (started) => {
    adapter = started.adapter;
    if (stop.signal.aborted) {
      stopTarget();
    }
    const ownerPid = adapter.memoryRootPid ?? adapter.pid;
    if (reservation && ownerPid !== undefined) {
      reservation.spawned({ pid: ownerPid, startedAt: getProcessInstanceStartTime(ownerPid) });
    }
    await started.ready;
    admitted = true;
    if (stop.signal.aborted) {
      stopTarget();
    }
    return adapter;
  });
  const terminate = () => {
    stop.abort();
    stopTarget();
  };
  return {
    get pid() {
      return adapter?.pid;
    },
    get killed() {
      return stop.signal.aborted && adapter?.pid !== undefined;
    },
    usesWindowsExitCodeShim: false,
    ready,
    result: ready.then(async (owner) => {
      const { code, signal } = await owner.wait();
      return { exitCode: code ?? undefined, signal: signal ?? undefined, failed: false };
    }),
    observe: (observers) => {
      void created.then(
        ({ adapter: owner }) => {
          owner.onExit(observers.exit);
          owner.onError((err, source) => {
            if (source === "stdout" || source === "stderr") {
              observers.error(err, source);
            }
          });
          owner.onStdout(
            () => {},
            (chunk) => observers.data("stdout", chunk),
          );
          owner.onStderr(
            () => {},
            (chunk) => observers.data("stderr", chunk),
          );
        },
        () => {},
      );
    },
    cancel: terminate,
    terminate,
    settle: async () => {
      try {
        adapter?.kill("SIGKILL");
        await extinction;
        reservation?.settled();
        return stop.signal.aborted && admitted ? "cooperative" : "normal";
      } catch {
        return "uncertain";
      } finally {
        adapter?.dispose();
      }
    },
  };
}

export function startExecaCommand(
  argv: string[],
  options: CommandOptions,
  lifecycle: {
    timeoutMs?: number;
    killGraceMs: number;
    isChildExited: () => boolean;
    isCommandSettled: () => boolean;
  },
): Transport {
  const cancelController = new AbortController();
  const { input, killProcessTree, stdinFile, stdinFileDescriptor, killSignal, baseEnv, env } =
    options;
  const guardedInput = options.beforeInput !== undefined || options.prepareInput !== undefined;
  const { child, invocation } = spawnCommandWithInvocation(argv, {
    executionIntent: options.executionIntent,
    executionScopeKey: options.executionScopeKey,
    buffer: false,
    cancelSignal: cancelController.signal,
    inheritScopeCancellation: false,
    cwd: options.cwd,
    detached: Boolean(killProcessTree && process.platform !== "win32"),
    encoding: "buffer",
    executionTimeoutMs: lifecycle.timeoutMs,
    baseEnv,
    env,
    preparedEnv: options.preparedEnv,
    forceKillAfterDelay: lifecycle.killGraceMs,
    killSignal,
    ...(input !== undefined && !guardedInput ? { input } : {}),
    reject: false,
    stdinFile,
    stdin:
      (stdinFileDescriptor as 0 | undefined) ??
      (stdinFile ? undefined : input !== undefined ? "pipe" : "inherit"),
    stripFinalNewline: false,
    windowsVerbatimArguments: options.windowsVerbatimArguments,
  });
  const ready =
    child.pid === undefined || process.platform === "linux" || process.platform === "android"
      ? waitForCommandSpawn(child, Boolean(killProcessTree))
      : undefined;
  const nodeChild = child.nodeChildProcess;
  return {
    nodeChild,
    get pid() {
      return nodeChild.pid;
    },
    get killed() {
      return nodeChild.killed;
    },
    usesWindowsExitCodeShim: invocation.usesWindowsExitCodeShim,
    ready,
    result: child,
    observe: (observers) => {
      nodeChild.once("exit", observers.exit);
      const subscribe = () => {
        for (const stream of ["stdout", "stderr"] as const) {
          child[stream]?.once("error", (error) => observers.error(error, stream));
          child[stream]?.on("data", (chunk: Buffer | string) => observers.data(stream, chunk));
        }
      };
      if (nodeChild instanceof BrokerChild && nodeChild.pid === undefined) {
        nodeChild.once("spawn", subscribe);
      } else {
        subscribe();
      }
    },
    ...createCommandTerminationController({
      child: nodeChild,
      spawned: ready,
      cancelController,
      baseEnv,
      env,
      processTree: killProcessTree ? { mode: "graceful" } : undefined,
      isChildExited: lifecycle.isChildExited,
      isCommandSettled: lifecycle.isCommandSettled,
      killGraceMs: lifecycle.killGraceMs,
      killSignal,
    }),
  };
}
