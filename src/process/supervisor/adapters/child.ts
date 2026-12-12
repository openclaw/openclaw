import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptions } from "node:child_process";
import type { Writable } from "node:stream";
import {
  spawnWindowsJobChild,
  WindowsJobSetupError,
  type ManagedWindowsJob,
  type WindowsJobExtinction,
} from "../../../../scripts/lib/managed-windows-job.mts";
import { toErrorObject } from "../../../infra/errors.js";
import {
  resolveWindowsExecutablePath,
  resolveWindowsSpawnProgramCandidate,
} from "../../../plugin-sdk/windows-spawn.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import { joinProcessCompletionAndOutput, onDecodedOutput } from "../../decoded-output.js";
import { signalProcessTree } from "../../kill-tree.js";
import { prepareOomScoreAdjustedSpawn } from "../../linux-oom-score.js";
import { pipeProcessOutput } from "../../pipe-output.js";
import { scheduleAdoptedChildZombieReapAfterExit } from "../../scoped-child-reaper.js";
import { BrokerChild } from "../../spawn-broker/child.js";
import { getSpawnBroker } from "../../spawn-broker/context.js";
import { SpawnBrokerError } from "../../spawn-broker/protocol.js";
import { prepareSecretInputStdio, type SpawnStdioEntry } from "../../spawn-secret-input.js";
import { spawnAndWait, spawnProcess } from "../../spawn-utils.js";
import {
  buildWindowsCmdExeCommandLine,
  isWindowsBatchCommand,
  resolveTrustedWindowsCmdExe,
  resolveWindowsCommandShim,
} from "../../windows-command.js";
import { createOutputRelay } from "../service-child-output-relay.js";
import { createServiceChildRelayAdapter } from "../service-child-relay-host.js";
import type {
  AwaitedStdoutConsumer,
  ChildStdinMode,
  ProcessAdapterConstruction,
  ProcessAdapterStartup,
  SpawnProcessAdapter,
  SpawnSecretInput,
} from "../types.js";
import { createManagedChildStdin, submitChildInput } from "./child-stdin.js";
import { toStringEnv } from "./env.js";
import { createProcessAdapterEvents } from "./process-events.js";

const FORCE_KILL_WAIT_FALLBACK_MS = 4000;
const FORCED_WINDOWS_CLOSE_SETTLE_MS = 250;
const WINDOWS_PACKAGE_MANAGER_SHIMS = ["npm", "pnpm", "yarn", "npx"] as const;

function resolveChildInvocation(params: {
  argv: string[];
  env?: NodeJS.ProcessEnv;
  windowsVerbatimArguments?: boolean;
}): {
  args: string[];
  command: string;
  windowsVerbatimArguments?: boolean;
} {
  const command = params.argv[0] ?? "";
  const candidate = resolveWindowsSpawnProgramCandidate({
    command,
    env: params.env,
    // npm shims invoke `node` from PATH; process.execPath may be a packaged OpenClaw executable.
    execPath:
      process.platform === "win32"
        ? resolveWindowsExecutablePath("node", params.env ?? process.env)
        : undefined,
  });
  const args = [...candidate.leadingArgv, ...params.argv.slice(1)];
  // Keep the historical package-manager fallback when PATH probing cannot see
  // its shim; every resolved wrapper takes the direct Node/exe path above.
  const resolvedCommand =
    candidate.resolution === "direct" && candidate.command === command
      ? resolveWindowsCommandShim({
          command,
          cmdCommands: WINDOWS_PACKAGE_MANAGER_SHIMS,
        })
      : candidate.command;
  if (!isWindowsBatchCommand(resolvedCommand)) {
    return {
      command: resolvedCommand,
      args,
      windowsVerbatimArguments: params.windowsVerbatimArguments,
    };
  }
  return {
    command: resolveTrustedWindowsCmdExe(),
    args: ["/d", "/s", "/c", buildWindowsCmdExeCommandLine(resolvedCommand, args)],
    windowsVerbatimArguments: true,
  };
}

type ChildAdapter = SpawnProcessAdapter<NodeJS.Signals | null> &
  Required<Pick<SpawnProcessAdapter<NodeJS.Signals | null>, "onExit" | "onError">>;
type WorkerChildAdapter = ChildAdapter & {
  readonly jobKillOnClose?: true;
  closeStartGate?: () => void;
  openStartGate?: () => Promise<void>;
};
export type AwaitedStdoutChildAdapter = WorkerChildAdapter & AwaitedStdoutConsumer;

const WORKER_START_MESSAGE = { type: "openclaw-worker-start-v1" } as const;

type ChildAdapterInput = ProcessAdapterConstruction & {
  /** Retain a local tree owner independently of Gateway service markers. */
  ownProcessTree?: true;
  /** Keep strict native cleanup custody outside the command anchor. */
  retainNativeCustody?: true;
  /** A tree owner hands off descendants after the root exits normally. */
  releaseOnRootExit?: true;
  terminateOnHostLoss?: true;
  /** Preserve an owner-materialized Windows shell invocation without parsing it again. */
  windowsShell?: true;
  /** Own a separately signalable tree whose private IPC channel gates worker startup. */
  ownedWorker?: true;
  /** Preserve the supplied environment exactly by skipping environment-mutating spawn wrappers. */
  exactEnv?: true;
  onWorkerMessage?: (message: unknown) => void;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  argv0?: string;
  windowsVerbatimArguments?: boolean;
  input?: string;
  prepareInput?: () => void | Promise<void>;
  onInputSubmitted?: () => void;
  prepareTargetSpawn?: () => void | Promise<void>;
  stdinMode?: ChildStdinMode;
  secretInput?: SpawnSecretInput;
  stderrDestination?: Writable;
} & (
    | { argv: string[]; anchoredShellCommand?: never; stdoutConsumption?: "awaited" }
    | { argv?: never; anchoredShellCommand: string; stdoutConsumption?: never }
  );

export function createChildAdapter(
  params: ChildAdapterInput & { stdoutConsumption: "awaited" },
): Promise<ProcessAdapterStartup<AwaitedStdoutChildAdapter>>;
export function createChildAdapter(
  params: ChildAdapterInput,
): Promise<ProcessAdapterStartup<WorkerChildAdapter>>;
export async function createChildAdapter(
  params: ChildAdapterInput,
): Promise<ProcessAdapterStartup<WorkerChildAdapter>> {
  if (params.anchoredShellCommand !== undefined) {
    return await createServiceChildRelayAdapter({
      executionIntent: params.executionIntent,
      executionScopeKey: params.executionScopeKey,
      assertCurrent: params.assertCurrent,
      beforeSpawn: params.beforeSpawn,
      initiateSpawn: params.initiateSpawn,
      command: process.platform === "win32" ? params.anchoredShellCommand : "/bin/sh",
      args: process.platform === "win32" ? [] : ["-c", params.anchoredShellCommand],
      windowsShellCommand: process.platform === "win32" ? params.anchoredShellCommand : undefined,
      cwd: params.cwd,
      env: params.env,
      stdinMode: "pipe-closed",
      oomScoreWrapperSelected: false,
      abortSignal: params.abortSignal,
      onSpawnCleanup: params.onSpawnCleanup,
      stderrDestination: params.stderrDestination,
    });
  }

  const baseEnv = params.env ? toStringEnv(params.env) : undefined;
  const windowsShell = process.platform === "win32" && params.windowsShell === true;
  const invocation = windowsShell
    ? {
        command: params.argv[0]!,
        args: params.argv.slice(1),
        windowsVerbatimArguments: params.windowsVerbatimArguments,
      }
    : resolveChildInvocation({
        argv: params.argv,
        env: baseEnv,
        windowsVerbatimArguments: params.windowsVerbatimArguments,
      });
  const argv0 = invocation.command === params.argv[0] ? params.argv0 : undefined;
  const onArgvSubmitted = params.input ? undefined : params.onInputSubmitted;
  const adjusted = params.exactEnv
    ? { command: invocation.command, args: invocation.args, argv0, env: baseEnv, wrapped: false }
    : prepareOomScoreAdjustedSpawn(invocation.command, invocation.args, { env: baseEnv, argv0 });
  const nativeTarget = params.onInputSubmitted && adjusted.wrapped;
  const preparedSpawn = nativeTarget
    ? { ...invocation, argv0: adjusted.argv0, env: adjusted.env, wrapped: false }
    : adjusted;

  const stdinMode = params.stdinMode ?? (params.input !== undefined ? "pipe-closed" : "inherit");

  if (
    process.platform !== "win32" &&
    params.ownedWorker === undefined &&
    (params.ownProcessTree === true ||
      process.env.OPENCLAW_SERVICE_MARKER?.trim() ||
      (nativeTarget && (!getSpawnBroker() || params.secretInput || stdinMode === "overlapped")))
  ) {
    return await createServiceChildRelayAdapter({
      executionIntent: params.executionIntent,
      executionScopeKey: params.executionScopeKey,
      assertCurrent: params.assertCurrent,
      beforeSpawn: params.beforeSpawn,
      prepareTargetSpawn: params.prepareTargetSpawn,
      initiateSpawn: params.initiateSpawn,
      command: preparedSpawn.command,
      args: preparedSpawn.args,
      argv0: preparedSpawn.argv0,
      cwd: params.cwd,
      env: preparedSpawn.env,
      stdinMode: stdinMode === "overlapped" ? "pipe-open" : stdinMode,
      input: params.input,
      prepareInput: params.prepareInput,
      onPendingArgv: params.onPendingArgv,
      onInputSubmitted: params.onInputSubmitted,
      secretInput: params.secretInput,
      oomScoreWrapperSelected: preparedSpawn.wrapped,
      abortSignal: params.abortSignal,
      onSpawnCleanup: params.onSpawnCleanup,
      stderrDestination: params.stderrDestination,
      stdoutConsumption: params.stdoutConsumption,
      terminateOnHostLoss: params.terminateOnHostLoss,
      releaseOnRootExit: params.releaseOnRootExit,
      retainNativeCustody: params.retainNativeCustody,
    });
  }

  // A detached POSIX child is still a descendant in the service cgroup/job, but
  // owns a process group that can be killed without touching the node host.
  const useDetached = process.platform !== "win32";

  const stdio: SpawnStdioEntry[] = [
    stdinMode === "inherit" || stdinMode === "overlapped" ? stdinMode : "pipe",
    "pipe",
    "pipe",
  ];
  // Readiness delivers the secret after stdin input and Windows Job readiness, both awaited;
  // construction failures before that release the pipe here.
  using secretOwner = new DisposableStack();
  const secretDelivery = secretOwner.use(prepareSecretInputStdio(stdio, params.secretInput));
  if (params.ownedWorker !== undefined) {
    stdio.push("ipc");
  }

  const options: SpawnOptions = {
    cwd: params.cwd,
    env: preparedSpawn.env,
    argv0: preparedSpawn.argv0,
    stdio,
    detached: useDetached,
    windowsHide: true,
    windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    ...(windowsShell ? { shell: true } : {}),
  };

  const assertCurrent = () => {
    params.assertCurrent?.();
    if (params.abortSignal?.aborted) {
      throw new Error("child construction aborted");
    }
  };
  let windowsJob: ManagedWindowsJob | undefined;
  let brokerChild: BrokerChild | undefined;
  const mayHaveStarted = () => (windowsJob ?? brokerChild)?.notStarted === false;
  if (onArgvSubmitted) {
    params.onPendingArgv?.(mayHaveStarted);
  }
  const launchFailed = (error: unknown): never => {
    if (mayHaveStarted()) {
      onArgvSubmitted?.();
    }
    throw error;
  };
  let windowsCleanup: Promise<WindowsJobExtinction> | undefined;
  const launchGate = createDeferredCore();
  let windowsFallback: WindowsJobExtinction = { status: "uncertain", reason: "job-unavailable" };
  let tryWindowsJob = true;
  const spawnChild = async () => {
    if (params.prepareTargetSpawn) {
      await params.prepareTargetSpawn();
    }
    return spawnAndWait({
      ...(process.platform === "win32"
        ? {
            spawnImpl: (command, args, spawnOptions, initiateSpawn) => {
              const launchNative = () => spawn(command, args, spawnOptions);
              if (!tryWindowsJob) {
                return initiateSpawn ? initiateSpawn(launchNative) : launchNative();
              }
              const owned = spawnWindowsJobChild(
                command,
                args,
                { ...spawnOptions, signal: params.abortSignal },
                async (launch) => {
                  await launchGate.promise;
                  if (params.prepareTargetSpawn) {
                    await params.prepareTargetSpawn();
                  }
                  assertCurrent();
                  params.beforeSpawn?.();
                  if (initiateSpawn) {
                    // A failed Job observation is uncertainty, not permission to release custody.
                    const settlement = windowsJob?.ready.catch(async () => {
                      const outcome = await windowsJob?.certify();
                      if (outcome?.status !== "confirmed") {
                        throw new Error("Windows Job launch retirement is unconfirmed");
                      }
                    });
                    void settlement?.catch(() => {});
                    initiateSpawn(launch, settlement);
                  } else {
                    launch();
                  }
                },
              );
              if (!owned) {
                return initiateSpawn ? initiateSpawn(launchNative) : launchNative();
              }
              windowsJob = owned.job;
              windowsCleanup = owned.job.certify();
              void windowsCleanup.catch(() => {});
              params.onSpawnCleanup?.(windowsCleanup);
              return owned.child;
            },
          }
        : onArgvSubmitted
          ? {
              spawnImpl: (...args) => {
                const child = spawnProcess(...args);
                if (child instanceof BrokerChild) {
                  brokerChild = child;
                }
                return child;
              },
            }
          : {}),
      assertCurrent: () => {
        assertCurrent();
        params.beforeSpawn?.();
      },
      initiateSpawn: params.initiateSpawn,
      argv: [preparedSpawn.command, ...preparedSpawn.args],
      executionIntent: params.executionIntent,
      executionScopeKey: params.executionScopeKey,
      options,
    });
  };

  let spawned: Awaited<ReturnType<typeof spawnChild>>;
  try {
    spawned = await spawnChild();
    if (windowsJob) {
      await windowsJob.admission;
    }
  } catch (error) {
    if (!(error instanceof WindowsJobSetupError)) {
      return launchFailed(error);
    }
    // No command has been admitted. Retire the launcher before the ordinary spawn.
    await windowsJob?.certify();
    windowsFallback = { status: "uncertain", reason: error.reason, cause: error.cause };
    windowsJob = undefined;
    windowsCleanup = undefined;
    tryWindowsJob = false;
    spawned = await spawnChild();
  }

  const child = spawned as ChildProcessWithoutNullStreams;
  const events = createProcessAdapterEvents();
  if (params.onWorkerMessage) {
    child.on("message", (message) => {
      try {
        if (!windowsJob?.isControlMessage(message)) {
          params.onWorkerMessage?.(message);
        }
      } catch {
        // Worker diagnostics cannot change child supervision.
      }
    });
  }
  const disconnectWorkerIpc = () => {
    if (!child.connected) {
      return;
    }
    try {
      child.disconnect();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ERR_IPC_DISCONNECTED") {
        throw error;
      }
    }
  };
  // Pipe errors can arrive before output subscribers attach. Close remains
  // responsible for decoder flush and Windows drain completion.
  child.stdout.on("error", (error) => events.emitError(error, "stdout"));
  child.stderr.on("error", (error) => events.emitError(error, "stderr"));
  child.stdin?.on("error", (error) => events.emitError(error, "stdin"));
  const childStdin = child.stdin;
  const stdin = createManagedChildStdin(childStdin);
  const outputUnsubscribers: Array<() => void> = [];
  const stdoutRelay = createOutputRelay(
    child.stdout,
    false,
    params.stdoutConsumption === "awaited"
      ? () => {
          if (!hardKillRequested) {
            kill("SIGKILL");
          }
        }
      : undefined,
  );
  if (params.stderrDestination) {
    outputUnsubscribers.push(
      pipeProcessOutput(child.stderr, params.stderrDestination, (error) =>
        events.emitError(error, "stderr"),
      ),
    );
  }
  const completion = createDeferredCore<{ code: number | null; signal: NodeJS.Signals | null }>();
  const cleanup = createDeferredCore();
  // Worker errors can precede wait(), including while secret delivery is still pending.
  void completion.promise.catch(() => {});
  let waitSettled = false;
  let processClosed = false;
  let forceKillWaitFallbackTimer: NodeJS.Timeout | null = null;
  let forcedWindowsCloseTimer: NodeJS.Timeout | null = null;
  let hardKillRequested = false;
  let treeSignaling: Promise<void> | undefined;
  const cleanupOutcome = Promise.allSettled([cleanup.promise]).then((outcomes) => {
    clearForceKillWaitFallback();
    return outcomes;
  });
  let windowsTreeKillCompleted = false;
  let childExitState: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  let childCloseState: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  const pendingOutput = new Set([child.stdout, child.stderr].filter((stream) => stream != null));
  let workerIpcDisconnected = false;
  let openWorkerStdio = 0;

  const clearForceKillWaitFallback = () => {
    if (!forceKillWaitFallbackTimer) {
      return;
    }
    clearTimeout(forceKillWaitFallbackTimer);
    forceKillWaitFallbackTimer = null;
  };

  const clearForcedWindowsCloseTimer = () => {
    if (!forcedWindowsCloseTimer) {
      return;
    }
    clearTimeout(forcedWindowsCloseTimer);
    forcedWindowsCloseTimer = null;
  };

  const settleWait = (value: { code: number | null; signal: NodeJS.Signals | null }) => {
    if (waitSettled) {
      return;
    }
    waitSettled = true;
    clearForcedWindowsCloseTimer();
    completion.resolve(value);
  };

  const settleObservedClose = (value: { code: number | null; signal: NodeJS.Signals | null }) => {
    processClosed = true;
    // Native close fences new signals; join all already-admitted deliveries before success.
    if (treeSignaling) {
      treeSignaling = treeSignaling.then(() => cleanup.resolve(), cleanup.reject);
    } else {
      cleanup.resolve();
    }
    settleWait(value);
  };

  const rejectPendingWait = (error: unknown) => {
    if (waitSettled) {
      return;
    }
    waitSettled = true;
    clearForcedWindowsCloseTimer();
    completion.reject(error);
  };

  const scheduleForceKillWaitFallback = (signal: NodeJS.Signals) => {
    // Repeated hard cancellation must not postpone the owner's terminal result.
    if (forceKillWaitFallbackTimer || waitSettled) {
      return;
    }
    // Some Windows child processes never emit `close` after a hard kill.
    forceKillWaitFallbackTimer = setTimeout(() => {
      cleanup.reject(new Error("child cleanup could not be confirmed before the kill deadline"));
      if (stdoutRelay.consume) {
        stdoutRelay.clear();
      }
      settleWait({ code: null, signal });
    }, FORCE_KILL_WAIT_FALLBACK_MS);
    forceKillWaitFallbackTimer.unref?.();
  };

  const scheduleForcedWindowsCloseSettlement = () => {
    if (
      process.platform !== "win32" ||
      !hardKillRequested ||
      !windowsTreeKillCompleted ||
      childExitState == null ||
      forcedWindowsCloseTimer
    ) {
      return;
    }
    const exitState = childExitState;
    forcedWindowsCloseTimer = setTimeout(() => {
      child.stdout?.destroy();
      child.stderr?.destroy();
      settleWait(childExitState ?? exitState);
    }, FORCED_WINDOWS_CLOSE_SETTLE_MS);
    forcedWindowsCloseTimer.unref?.();
  };

  const isWindowsHardKillSettlementBlocked = () =>
    process.platform === "win32" && hardKillRequested && !windowsTreeKillCompleted;

  const maybeSettleAfterExit = () => {
    if (
      (process.platform !== "win32" && (!workerIpcDisconnected || openWorkerStdio > 0)) ||
      isWindowsHardKillSettlementBlocked() ||
      childExitState == null ||
      pendingOutput.size > 0
    ) {
      return;
    }
    settleObservedClose(childExitState);
  };

  if (params.ownedWorker) {
    // Parent-initiated IPC disconnect can suppress Node's child close event.
    // Preserve its exit-and-closed-pipes boundary, including secret descriptors.
    child.once("disconnect", () => {
      workerIpcDisconnected = true;
      maybeSettleAfterExit();
    });
    for (const stream of child.stdio.slice(1)) {
      if (!stream || stream.closed) {
        continue;
      }
      openWorkerStdio += 1;
      stream.once("close", () => {
        openWorkerStdio -= 1;
        maybeSettleAfterExit();
      });
    }
  }

  for (const stream of pendingOutput) {
    const markDrained = () => {
      pendingOutput.delete(stream);
      maybeSettleAfterExit();
    };
    stream.once("end", markDrained);
    stream.once("close", markDrained);
  }

  // Worker IPC failures close authority; ordinary post-spawn errors are nonterminal.
  child.on("error", (error) => {
    events.emitError(error, "process");
    if (params.ownedWorker || error instanceof SpawnBrokerError) {
      rejectPendingWait(error);
    }
  });
  child.once("exit", (code, signal) => {
    childExitState = { code, signal };
    events.emitExit(code, signal);
    scheduleForcedWindowsCloseSettlement();
    maybeSettleAfterExit();
  });
  child.once("close", (code, signal) => {
    childCloseState = { code, signal };
    childExitState ??= childCloseState;
    if (isWindowsHardKillSettlementBlocked()) {
      return;
    }
    settleObservedClose(childExitState);
  });

  const scheduleAdoptedReapForChild = () => {
    // Reap after Node exit/adoption — not at signal time — and never waitpid
    // the tracked root (libuv owns that ChildProcess).
    scheduleAdoptedChildZombieReapAfterExit(child, useDetached);
  };
  const signalProcessTreeForChildAndWait = (pid: number) =>
    new Promise<void>((resolve) => {
      signalProcessTree(pid, "SIGKILL", {
        detached: useDetached,
        onComplete: () => {
          scheduleAdoptedReapForChild();
          resolve();
        },
      });
    });
  const signalChild = (signal?: NodeJS.Signals) => {
    try {
      child.kill(signal);
    } catch {
      // The native close observation still owns confirmation.
    }
  };
  const kill = (signal?: NodeJS.Signals) => {
    if (windowsJob) {
      try {
        windowsJob.stop();
      } catch (error) {
        cleanup.reject(error);
        rejectPendingWait(error);
      }
      scheduleForceKillWaitFallback(signal ?? "SIGKILL");
      return;
    }
    // A delayed private-input failure must not signal a PID whose child has closed.
    if (processClosed) {
      return;
    }
    if (
      process.platform === "win32" &&
      (childExitState !== null || child.exitCode !== null || child.signalCode !== null)
    ) {
      // A descendant can retain output after root exit, but taskkill must not target its reusable PID.
      scheduleForceKillWaitFallback(signal ?? "SIGKILL");
      return;
    }
    const pid = child.pid ?? undefined;
    if (signal === undefined || signal === "SIGKILL") {
      hardKillRequested = true;
      scheduleForcedWindowsCloseSettlement();
      if (pid) {
        // Let the tree owner traverse the live root before directly killing it.
        // On Windows, killing the root first can make `taskkill /T` lose the
        // descendant relationship.
        const previousSignal = treeSignaling;
        treeSignaling = (async () => {
          try {
            await signalProcessTreeForChildAndWait(pid);
            signalChild("SIGKILL");
            windowsTreeKillCompleted = true;
            if (childCloseState) {
              settleObservedClose(childExitState ?? childCloseState);
              return;
            }
            maybeSettleAfterExit();
            scheduleForcedWindowsCloseSettlement();
          } catch (error) {
            cleanup.reject(error);
            rejectPendingWait(error);
          } finally {
            await previousSignal;
          }
        })();
      } else {
        windowsTreeKillCompleted = true;
        signalChild("SIGKILL");
      }
      scheduleForceKillWaitFallback("SIGKILL");
      return;
    }
    if (signal === "SIGTERM" && pid) {
      signalProcessTree(pid, "SIGTERM", { detached: useDetached });
      scheduleAdoptedReapForChild();
      return;
    }
    signalChild(signal);
  };

  const dispose = () => {
    stdoutRelay.clear();
    clearForcedWindowsCloseTimer();
    if (params.ownedWorker !== undefined) {
      disconnectWorkerIpc();
    }
    for (const unsubscribe of outputUnsubscribers.splice(0)) {
      unsubscribe();
    }
    // Error handling and Node's child-close bookkeeping must remain attached during destroy.
    child.stdout.destroy();
    child.stderr.destroy();
    if (!windowsJob) {
      child.removeAllListeners();
    }
    events.clear();
  };

  let startGateOpened = false;
  const adapter: WorkerChildAdapter = {
    ...(windowsJob ? { jobKillOnClose: true as const } : {}),
    get pid() {
      return windowsJob?.commandPid ?? child.pid;
    },
    stdin,
    oomScoreWrapperSelected: preparedSpawn.wrapped,
    supportsRawOutput: true,
    onStdout: stdoutRelay.subscribe,
    ...(stdoutRelay.consume ? { consumeStdout: stdoutRelay.consume } : {}),
    onStderr: (listener, onRaw) => {
      outputUnsubscribers.push(onDecodedOutput(child.stderr, listener, onRaw));
    },
    onExit: events.onExit,
    onError: events.onError,
    wait: async () => {
      const output = stdoutRelay.drain();
      return output
        ? await joinProcessCompletionAndOutput(completion.promise, output)
        : await completion.promise;
    },
    ...(process.platform === "win32" && {
      waitForExtinction: () => windowsCleanup ?? cleanup.promise.then(() => windowsFallback),
    }),
    kill,
    dispose,
    closeStartGate: params.ownedWorker ? disconnectWorkerIpc : undefined,
    openStartGate: params.ownedWorker
      ? async () => {
          if (startGateOpened) {
            return;
          }
          startGateOpened = true;
          await new Promise<void>((resolve, reject) => {
            if (!child.connected) {
              reject(new Error("worker lifecycle IPC channel closed before startup"));
              return;
            }
            try {
              child.send(WORKER_START_MESSAGE, (error) => {
                if (error) {
                  reject(error);
                  return;
                }
                resolve();
              });
            } catch (error) {
              reject(toErrorObject(error, "worker lifecycle IPC send failed"));
            }
          });
        }
      : undefined,
  };
  if (!windowsCleanup) {
    params.onSpawnCleanup?.(adapter.waitForExtinction?.() ?? cleanup.promise);
  }
  launchGate.resolve();
  const readyOwner = secretOwner.move();
  const ready = (async () => {
    try {
      if (windowsJob) {
        await windowsJob.ready.catch(launchFailed);
      }
      onArgvSubmitted?.();
      // Construction may outlive admission; publish cleanup before any private input.
      assertCurrent();
      if (params.ownedWorker !== undefined && (!child.connected || !child.channel)) {
        throw new Error("worker lifecycle IPC channel was not created");
      }
      if (params.input !== undefined) {
        if (params.prepareInput) {
          await params.prepareInput();
          assertCurrent();
        }
        if (params.input && params.onInputSubmitted) {
          submitChildInput(stdin, childStdin, params.input, params.onInputSubmitted);
        } else {
          childStdin?.write(params.input);
        }
        stdin?.end();
      } else if (stdinMode === "pipe-closed") {
        stdin?.end();
      }
      if (params.secretInput) {
        assertCurrent();
        // deliverTo transfers its pipe synchronously; readiness retains the writer.
        await secretDelivery?.deliverTo(child, { abortSignal: params.abortSignal });
      }
    } catch (error) {
      kill("SIGKILL");
      try {
        const [outcome] = await cleanupOutcome;
        if (outcome.status === "rejected") {
          throw outcome.reason;
        }
      } finally {
        dispose();
      }
      throw error;
    }
  })().finally(() => readyOwner.dispose());
  void ready.catch(() => {});
  return { adapter, ready };
}
