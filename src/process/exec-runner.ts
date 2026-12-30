import process from "node:process";
import type { Readable } from "node:stream";
import { expectDefined } from "@openclaw/normalization-core";
import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
import {
  asPositiveFiniteNumber,
  clampPositiveTimerTimeoutMs,
  resolveOptionalIntegerOption,
  resolveTimerTimeoutMs,
} from "@openclaw/normalization-core/number-coercion";
import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { hasErrnoCode, isErrno } from "../infra/errno.js";
import {
  decodeWindowsOutputBuffer,
  resolveWindowsConsoleEncoding,
} from "../infra/windows-encoding.js";
import { createDeferredCore } from "../shared/deferred.js";
import { copyOwnedBuffer } from "../shared/owned-buffer.js";
import {
  createChildProcessOutputRelease,
  EXIT_STDIO_GRACE_MS,
  hasChildProcessExited,
} from "./child-process.js";
import type { CommandInputOptions } from "./command-stdin-file.js";
import {
  appendCapturedOutput,
  appendPreservedOutputLines,
  createCapturedOutputBuffers,
  finalizeCapturedOutput,
  trackUtf8Output,
  flushPreservedOutputLine,
  MAX_PRESERVED_PENDING_LINE_BYTES,
  resolveMaxOutputBytes,
  resolveOutputCapture,
  shouldTerminateOnOutput,
  type CapturedOutputBuffers,
  type CommandOutputCaptureMode,
  type CommandOutputCaptureOption,
  type CommandOutputErrorOption,
  type CommandOutputLimitOption,
  type CommandOutputStream,
  type PreserveOutputLine,
} from "./exec-output.js";
import {
  createInterruptedCommandOutcome,
  createSanitizedCommandError,
  hasCommandProcessCleanupError,
  isPlainCommandExitFailure,
  isPlainCommandSignalFailure,
  recordCommandProcessCleanup,
  recordCommandProcessFailure,
  resolveProcessExitCode,
  TIMEOUT_EXIT_CODE,
  type SpawnResult,
} from "./exec-result.js";
import {
  COMMAND_PROCESS_TREE_KILL_GRACE_MS,
  resolveCommandProcessSignal,
  retainCommandProcessCleanup,
  spawnCommandWithInvocation,
  type HostBoundTree,
  waitForCommandSpawn,
} from "./exec-spawn.js";
import type { SpawnCommandOptions } from "./exec-spawn.types.js";
import { createCommandTerminationController } from "./exec-termination.js";
import type { ProcessExecutionIntent } from "./linux-exec-cgroup.js";
import { setProcessTimeout } from "./process-deadline.js";
import { BrokerChild } from "./spawn-broker/child.js";

type CommandTerminationReason = SpawnResult["termination"] | "output-limit";

export type CommandOptions = CommandInputOptions & {
  hostBoundTree?: HostBoundTree;
  executionIntent?: ProcessExecutionIntent;
  executionScopeKey?: string;
  timeoutMs?: number;
  cwd?: string;
  beforeInput?: (pid: number, argv?: readonly string[]) => void;
  prepareInput?: (pid: number, argv?: readonly string[]) => Promise<void>;
  stdinSocket?: string;
  joinBrokerCleanup?: true;
  baseEnv?: NodeJS.ProcessEnv;
  env?: NodeJS.ProcessEnv;
  preparedEnv?: NodeJS.ProcessEnv;
  windowsVerbatimArguments?: boolean;
  noOutputTimeoutMs?: number;
  signal?: AbortSignal;
  maxOutputBytes?: number | { stdout?: number; stderr?: number };
  maxCombinedOutputBytes?: number;
  outputCapture?: CommandOutputCaptureOption;
  onOutputChunk?: (chunk: Buffer, stream: CommandOutputStream) => boolean | void;
  writeStdoutChunk?: (chunk: Buffer) => Promise<void>;
  tolerateOutputError?: { stdout?: boolean; stderr?: boolean };
  terminateOnOutputError?: CommandOutputErrorOption;
  terminateOnOutputLimit?: CommandOutputLimitOption;
  maxPreservedOutputLines?: number;
  preserveOutputLine?: PreserveOutputLine;
  killProcessTree?: boolean;
  requireProcessTreeExtinction?: boolean;
  killSignal?: NodeJS.Signals | number;
  killGraceMs?: number;
};

// Not part of CommandOptions, which the plugin SDK exports.
export type AttachedCommandOptions = CommandOptions & { killAttachedProcessTree?: boolean };

export async function runCommandWithTimeout(
  argv: string[],
  optionsOrTimeout: number | CommandOptions,
): Promise<SpawnResult> {
  return await runCommandWithOutputEncoding(argv, optionsOrTimeout, false);
}

export async function runUtf8CommandWithTimeout(
  argv: string[],
  optionsOrTimeout: number | CommandOptions,
): Promise<SpawnResult> {
  return await runCommandWithOutputEncoding(argv, optionsOrTimeout, true);
}

export type BufferSpawnResult = Omit<SpawnResult, "stdout" | "stderr"> & {
  stdout: Buffer;
  stderr: Buffer;
  windowsEncoding: string | null;
};

export async function runCommandBuffersWithTimeout(
  argv: string[],
  optionsOrTimeout: number | CommandOptions,
): Promise<BufferSpawnResult> {
  return await runCommandWithOutputEncoding(argv, optionsOrTimeout, false, true);
}

export async function runUtf8CommandBuffersWithTimeout(
  argv: string[],
  optionsOrTimeout: number | CommandOptions,
): Promise<BufferSpawnResult> {
  return await runCommandWithOutputEncoding(argv, optionsOrTimeout, true, true);
}

async function runCommandWithOutputEncoding(
  argv: string[],
  optionsOrTimeout: number | CommandOptions,
  forceUtf8: boolean,
): Promise<SpawnResult>;
async function runCommandWithOutputEncoding(
  argv: string[],
  optionsOrTimeout: number | CommandOptions,
  forceUtf8: boolean,
  raw: true,
): Promise<BufferSpawnResult>;
async function runCommandWithOutputEncoding(
  argv: string[],
  optionsOrTimeout: number | CommandOptions,
  forceUtf8: boolean,
  raw = false,
): Promise<SpawnResult | BufferSpawnResult> {
  const options: AttachedCommandOptions =
    typeof optionsOrTimeout === "number" ? { timeoutMs: optionsOrTimeout } : optionsOrTimeout;
  const {
    timeoutMs,
    cwd,
    input,
    stdinFile,
    stdinFileDescriptor,
    baseEnv,
    env,
    noOutputTimeoutMs,
    killProcessTree,
    killAttachedProcessTree,
    killSignal,
    killGraceMs,
  } = options;
  const signal = resolveCommandProcessSignal(options.signal);
  const resolvedTimeoutMs =
    typeof timeoutMs === "number" ? resolveTimerTimeoutMs(timeoutMs, 1) : undefined;
  if (options.requireProcessTreeExtinction && !killProcessTree) {
    throw new Error("Process-tree extinction requires process-tree ownership");
  }
  const hasInput = input !== undefined;
  const guardedInput = options.beforeInput !== undefined || options.prepareInput !== undefined;
  if (stdinFileDescriptor !== undefined) {
    if (!Number.isInteger(stdinFileDescriptor) || stdinFileDescriptor < 0) {
      throw new Error("stdinFileDescriptor must be a nonnegative integer");
    }
    if (hasInput) {
      throw new Error("Command accepts either input or stdinFileDescriptor, not both");
    }
  }
  if (guardedInput && !hasInput) {
    throw new Error("Child input admission requires explicit input");
  }
  if (stdinFile && hasInput) {
    throw new Error("Command stdin file cannot be combined with input");
  }
  const resolvedKillGraceMs = resolveTimerTimeoutMs(
    killGraceMs,
    resolveTimeoutMs(
      "process.exec-spawn.command-process-tree-kill-grace",
      COMMAND_PROCESS_TREE_KILL_GRACE_MS,
    ),
    0,
  );

  if (signal?.aborted) {
    const interrupted = {
      code: null,
      signal: null,
      killed: false,
      termination: "signal" as const,
      cleanup: "normal" as const,
      noOutputTimedOut: false,
    };
    return raw
      ? { ...interrupted, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), windowsEncoding: null }
      : { ...interrupted, stdout: "", stderr: "" };
  }

  const stdoutCapture = createCapturedOutputBuffers();
  const stderrCapture = createCapturedOutputBuffers();
  const maxStdoutBytes = resolveMaxOutputBytes(options.maxOutputBytes, "stdout");
  const maxStderrBytes = resolveMaxOutputBytes(options.maxOutputBytes, "stderr");
  const maxCombinedOutputBytes = resolveOptionalIntegerOption(
    asPositiveFiniteNumber(options.maxCombinedOutputBytes),
    { min: 1 },
  );
  const stdoutCaptureMode = resolveOutputCapture(options.outputCapture, "stdout");
  const stderrCaptureMode = resolveOutputCapture(options.outputCapture, "stderr");
  if (maxCombinedOutputBytes !== undefined && stdoutCaptureMode !== stderrCaptureMode) {
    throw new Error("maxCombinedOutputBytes requires matching stdout and stderr capture modes");
  }
  const combinedLimit = maxCombinedOutputBytes ?? Infinity;
  const usesCombinedTailCapture =
    maxCombinedOutputBytes !== undefined && stdoutCaptureMode === "tail";
  const maxPreservedPendingLineBytes = Math.min(
    Math.max(maxStdoutBytes, maxStderrBytes),
    MAX_PRESERVED_PENDING_LINE_BYTES,
  );
  const maxPreservedOutputLines = Math.max(0, Math.floor(options.maxPreservedOutputLines ?? 16));
  const windowsEncoding = forceUtf8 ? null : resolveWindowsConsoleEncoding();
  const cancelController = new AbortController();
  let termination: CommandTerminationReason | undefined;
  let childExitState: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  let commandSettled = false;
  const combinedTailChunks: Array<{ capture: CapturedOutputBuffers; buffer: Buffer }> = [];
  let noOutputTimer: ReturnType<typeof setProcessTimeout> | undefined;
  let eofGraceTimer: ReturnType<typeof setProcessTimeout> | undefined;
  let outputObserverFailure: { cause: unknown } | undefined;
  let outputErrorStream: CommandOutputStream | undefined;
  let terminatingOutputError: Error | undefined;

  const ownsExitedProcessTree = Boolean(killProcessTree && process.platform !== "win32");
  const spawnOptions = {
    executionIntent: options.executionIntent,
    executionScopeKey: options.executionScopeKey,
    buffer: false,
    cancelSignal: cancelController.signal,
    ...(killAttachedProcessTree ? { cleanup: false } : {}),
    inheritScopeCancellation: false,
    cwd,
    detached: ownsExitedProcessTree,
    encoding: "buffer",
    executionTimeoutMs: resolvedTimeoutMs,
    baseEnv,
    env,
    preparedEnv: options.preparedEnv,
    forceKillAfterDelay: resolvedKillGraceMs,
    joinBrokerCleanup: options.joinBrokerCleanup,
    killSignal,
    ...(hasInput && !guardedInput ? { input } : {}),
    reject: false,
    stdinFile,
    stdinSocket: options.stdinSocket,
    stdin:
      // SAFETY: Execa passes numeric descriptors through to Node despite its fd-0 type.
      (stdinFileDescriptor as 0 | undefined) ??
      (stdinFile || options.stdinSocket ? undefined : hasInput ? "pipe" : "inherit"),
    stripFinalNewline: false,
    windowsVerbatimArguments: options.windowsVerbatimArguments,
  } satisfies SpawnCommandOptions;
  const launch = spawnCommandWithInvocation(argv, spawnOptions, options.hostBoundTree);
  const { invocation } = launch;
  const child = "child" in launch ? launch.child : undefined;
  const supervised = "supervised" in launch ? launch.supervised : undefined;
  const nodeChild = child?.nodeChildProcess;
  let supervisor: Awaited<NonNullable<typeof supervised>["startup"]> | undefined;
  const pid = () => supervisor?.adapter.pid ?? nodeChild?.pid;
  const killed = () => supervisor?.killed ?? nodeChild?.killed ?? false;
  const readsProcessStartTimeAsync = process.platform === "linux" || process.platform === "android";
  const startupReady =
    supervised?.ready ??
    (child && (child.pid === undefined || readsProcessStartTimeAsync)
      ? waitForCommandSpawn(child, Boolean(killProcessTree))
      : undefined);
  const directChild = nodeChild !== undefined && !(nodeChild instanceof BrokerChild);
  let waitingForSpawn = startupReady !== undefined;
  let sawDirectChildOutput = false;
  const startupCanceled = createDeferredCore<Exclude<CommandTerminationReason, "exit">>();
  let inputReleased = guardedInput ? false : undefined;
  const failProcess = (error: unknown, cleanup: SpawnResult["cleanup"] = "uncertain"): never => {
    let failure = recordCommandProcessFailure(error, {
      pid: pid(),
      code: childExitState?.code ?? nodeChild?.exitCode ?? null,
      cleanup,
      inputReleased,
      termination:
        termination === "output-limit"
          ? "signal"
          : (termination ?? (nodeChild?.signalCode ? "signal" : "exit")),
    });
    try {
      Object.assign(failure, { cleanup });
    } catch {
      failure = Object.assign(new Error(failure.message, { cause: failure }), { cleanup });
    }
    throw failure;
  };
  const resolvedNoOutputTimeoutMs = clampPositiveTimerTimeoutMs(noOutputTimeoutMs);
  const ownsOutputDeadline =
    ownsExitedProcessTree &&
    (resolvedTimeoutMs !== undefined || resolvedNoOutputTimeoutMs !== undefined);

  const nativeTermination =
    nodeChild &&
    createCommandTerminationController({
      child: nodeChild,
      spawned: startupReady,
      cancelController,
      baseEnv,
      env,
      processTree: killProcessTree
        ? { mode: "graceful" }
        : killAttachedProcessTree
          ? { mode: "attached" }
          : undefined,
      isChildExited: () => childExitState !== undefined,
      isCommandSettled: () => commandSettled,
      killGraceMs: resolvedKillGraceMs,
      killSignal,
    });
  const abort = () => cancelController.abort();
  const terminationController = nativeTermination ?? { terminate: abort, cancel: abort };
  const completion = child ?? supervised!.startup.then((owner) => owner.result);
  const processCleanup =
    supervised?.cleanup ??
    (async () => {
      await completion.catch(() => undefined);
      commandSettled = true;
      await startupReady?.catch(() => {});
      return await nativeTermination!.settle();
    })();
  retainCommandProcessCleanup(processCleanup);
  void processCleanup.catch(() => {});
  void completion.catch(() => {});
  let acceptingOutput = true;
  let release: ReturnType<typeof createChildProcessOutputRelease> | undefined;
  const boundOutput = () => {
    if (release) {
      return;
    }
    release = createChildProcessOutputRelease(() => {
      acceptingOutput = false;
      if (nodeChild) {
        nodeChild.stdout?.destroy();
        nodeChild.stderr?.destroy();
      } else if (!supervisor?.stdout?.readableEnded || !supervisor?.stderr?.readableEnded) {
        cancelController.abort();
      }
    });
    release.onExit();
  };
  const onExit = (code: number | null, signalValue: NodeJS.Signals | null) => {
    childExitState = { code, signal: signalValue };
    if (!ownsOutputDeadline || code !== 0 || termination) {
      boundOutput();
    }
    if (killProcessTree && !termination && (code !== 0 || options.requireProcessTreeExtinction)) {
      terminationController.terminate();
    }
  };

  const cancel = (reason: Exclude<CommandTerminationReason, "exit">, eofGraceElapsed = false) => {
    if (termination || commandSettled) {
      return;
    }
    const deadline = reason === "timeout" || reason === "no-output-timeout";
    const exited =
      childExitState !== undefined || (deadline && nodeChild && hasChildProcessExited(nodeChild));
    if (exited) {
      const code = childExitState ? childExitState.code : nodeChild?.exitCode;
      if (reason !== "output-limit" && (!ownsExitedProcessTree || code !== 0)) {
        return;
      }
      if (deadline) {
        const streams = supervisor ?? nodeChild;
        if (
          (!streams?.stdout || streams.stdout.readableEnded) &&
          (!streams?.stderr || streams.stderr.readableEnded)
        ) {
          return;
        }
        if (!eofGraceElapsed) {
          eofGraceTimer ??= setProcessTimeout(
            () => cancel(reason, true),
            resolveTimeoutMs("process.exit-stdio-grace", EXIT_STDIO_GRACE_MS),
          );
          return;
        }
      }
    }
    eofGraceTimer?.clear();
    termination = reason;
    const joinRunningChild = reason === "signal" && sawDirectChildOutput && !guardedInput;
    if (waitingForSpawn && !stdinFile && !joinRunningChild && !options.joinBrokerCleanup) {
      startupCanceled.resolve(reason);
    }
    if (childExitState) {
      boundOutput();
    }
    terminationController.cancel();
  };
  const armNoOutputTimer = () => {
    if (
      resolvedNoOutputTimeoutMs === undefined ||
      commandSettled ||
      termination ||
      (childExitState && !ownsExitedProcessTree)
    ) {
      return;
    }
    if (noOutputTimer) {
      noOutputTimer.refresh();
    } else {
      noOutputTimer = setProcessTimeout(
        () => cancel("no-output-timeout"),
        resolvedNoOutputTimeoutMs,
      );
    }
  };

  const timeoutTimer =
    resolvedTimeoutMs === undefined
      ? undefined
      : setProcessTimeout(() => cancel("timeout"), resolvedTimeoutMs);
  const onAbort = () => cancel("signal");
  signal?.addEventListener("abort", onAbort, { once: true });
  armNoOutputTimer();
  const clearTimers = () => {
    timeoutTimer?.clear();
    noOutputTimer?.clear();
    eofGraceTimer?.clear();
    noOutputTimer = undefined;
    signal?.removeEventListener("abort", onAbort);
  };
  const receivedBytes = (capture: CapturedOutputBuffers) => capture.bytes + capture.truncatedBytes;
  const captureOutput = (
    capture: CapturedOutputBuffers,
    buffer: Buffer,
    maxBytes: number,
    stream: CommandOutputStream,
    captureMode: CommandOutputCaptureMode,
  ) => {
    trackUtf8Output(capture, buffer);
    const combinedBytesBeforeChunk = receivedBytes(stdoutCapture) + receivedBytes(stderrCapture);
    if (usesCombinedTailCapture) {
      combinedTailChunks.push({ capture, buffer });
      capture.bytes += buffer.byteLength;

      const removeCapturedBytes = (index: number, requestedBytes: number) => {
        const entry = expectDefined(combinedTailChunks[index], "combined tail chunk");
        const removedBytes = Math.min(requestedBytes, entry.buffer.byteLength);
        if (removedBytes === entry.buffer.byteLength) {
          combinedTailChunks.splice(index, 1);
        } else {
          entry.buffer = copyOwnedBuffer(entry.buffer.subarray(removedBytes));
        }
        entry.capture.bytes -= removedBytes;
        entry.capture.truncatedBytes += removedBytes;
        return removedBytes;
      };

      while (capture.bytes > maxBytes) {
        const index = combinedTailChunks.findIndex((entry) => entry.capture === capture);
        removeCapturedBytes(index, capture.bytes - maxBytes);
      }
      let combinedOverflow = stdoutCapture.bytes + stderrCapture.bytes - combinedLimit;
      while (combinedOverflow > 0) {
        combinedOverflow -= removeCapturedBytes(0, combinedOverflow);
      }
    } else {
      const remaining = Math.max(0, combinedLimit - combinedBytesBeforeChunk);
      const maxCaptureBytes = Math.min(maxBytes, capture.bytes + remaining);
      appendCapturedOutput(capture, buffer, maxCaptureBytes, captureMode);
    }
    if (
      (combinedBytesBeforeChunk + buffer.byteLength > combinedLimit &&
        shouldTerminateOnOutput(options.terminateOnOutputLimit, "combined")) ||
      (receivedBytes(capture) > maxBytes &&
        shouldTerminateOnOutput(options.terminateOnOutputLimit, stream))
    ) {
      cancel("output-limit");
    }
  };

  const onOutputError = (error: unknown, stream: CommandOutputStream) => {
    outputErrorStream ??= stream;
    if (
      termination ||
      options.tolerateOutputError?.[stream] === true ||
      !shouldTerminateOnOutput(options.terminateOnOutputError, stream)
    ) {
      return;
    }
    terminatingOutputError = toErrorObject(error, `Command ${stream} stream failed`);
    Object.assign(terminatingOutputError, { outputErrorStream: stream });
    cancel("signal");
  };
  const outputStreams = [
    { stream: "stdout", capture: stdoutCapture, maxBytes: maxStdoutBytes, mode: stdoutCaptureMode },
    { stream: "stderr", capture: stderrCapture, maxBytes: maxStderrBytes, mode: stderrCaptureMode },
  ] as const;
  const lineOptions = {
    preserveOutputLine: options.preserveOutputLine,
    maxPreservedOutputLines,
    maxPendingLineBytes: maxPreservedPendingLineBytes,
  };
  const finalizeOutput = (cleanup: SpawnResult["cleanup"]) => {
    try {
      for (const { stream, capture } of outputStreams) {
        flushPreservedOutputLine({ capture, stream, ...lineOptions });
      }
    } catch (cause) {
      failProcess(toErrorObject(cause, "Command output observer failed"), cleanup);
    }

    for (const { capture, buffer } of combinedTailChunks) {
      capture.chunks.push(buffer);
    }

    const stdout = finalizeCapturedOutput(stdoutCapture, stdoutCaptureMode, forceUtf8);
    const stderr = finalizeCapturedOutput(stderrCapture, stderrCaptureMode, forceUtf8);
    const captured = {
      stdoutTruncatedBytes: stdoutCapture.truncatedBytes || undefined,
      stderrTruncatedBytes: stderrCapture.truncatedBytes || undefined,
      preservedStdoutLines:
        stdoutCapture.preservedLines.length > 0 ? stdoutCapture.preservedLines : undefined,
      preservedStderrLines:
        stderrCapture.preservedLines.length > 0 ? stderrCapture.preservedLines : undefined,
    };
    const decodeOutput = (buffer: Buffer) =>
      forceUtf8 ? buffer.toString("utf8") : decodeWindowsOutputBuffer({ buffer, windowsEncoding });
    return raw
      ? { ...captured, stdout, stderr, windowsEncoding }
      : {
          ...captured,
          stdout: decodeOutput(stdout),
          stderr: decodeOutput(stderr),
        };
  };
  let stdoutWrite: Promise<void> | undefined;
  const subscribeOutput = (streams: { stdout: Readable | null; stderr: Readable | null }) => {
    streams.stdout?.once("error", (error) => onOutputError(error, "stdout"));
    streams.stderr?.once("error", (error) => onOutputError(error, "stderr"));
    for (const { stream, capture, maxBytes, mode } of outputStreams) {
      const source = streams[stream];
      if (!source) {
        continue;
      }
      source.on("data", (chunk: Buffer | string) => {
        if (!acceptingOutput) {
          return;
        }
        if (directChild) {
          sawDirectChildOutput = true;
        }
        release?.onData();
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (!outputObserverFailure) {
          try {
            if (!termination) {
              if (options.onOutputChunk?.(buffer, stream) === false) {
                cancel("output-limit");
              } else if (stream === "stdout" && options.writeStdoutChunk) {
                const write = options.writeStdoutChunk;
                source.pause();
                const pending = (stdoutWrite ?? Promise.resolve())
                  .then(() => (outputObserverFailure ? undefined : write(buffer)))
                  .catch((cause: unknown) => {
                    outputObserverFailure = { cause };
                    cancel("output-limit");
                  })
                  .finally(() => {
                    if (stdoutWrite === pending) {
                      source.resume();
                    }
                  });
                stdoutWrite = pending;
              }
            }
            appendPreservedOutputLines({ capture, chunk: buffer, stream, ...lineOptions });
          } catch (cause) {
            outputObserverFailure = { cause };
            cancel("output-limit");
          }
        }
        captureOutput(capture, buffer, maxBytes, stream, mode);
        armNoOutputTimer();
      });
    }
  };
  if (nodeChild) {
    nodeChild.once("exit", onExit);
    if (nodeChild instanceof BrokerChild && nodeChild.pid === undefined) {
      nodeChild.once("spawn", () => subscribeOutput(nodeChild));
    } else {
      subscribeOutput(nodeChild);
    }
  } else if (supervised) {
    void supervised.startup.then(
      (owner) => {
        supervisor = owner;
        subscribeOutput(owner);
        owner.adapter.onExit(onExit);
      },
      () => {},
    );
  }
  const throwOutputError = (cleanup: SpawnResult["cleanup"]) => {
    if (terminatingOutputError || outputObserverFailure) {
      failProcess(
        terminatingOutputError ??
          toErrorObject(outputObserverFailure?.cause, "Command output observer failed"),
        cleanup,
      );
    }
  };
  if (startupReady) {
    let interrupted: Exclude<CommandTerminationReason, "exit"> | undefined;
    try {
      interrupted = await Promise.race([
        startupReady.then(() => undefined),
        startupCanceled.promise,
      ]);
    } catch (error) {
      clearTimers();
      release?.dispose();
      failProcess(
        supervised && isErrno(error) && /^(?:spawn|posix_spawn)(?: |$)/u.test(error.syscall ?? "")
          ? createSanitizedCommandError(error)
          : error,
        supervised || options.joinBrokerCleanup
          ? await processCleanup
          : nodeChild instanceof BrokerChild && nodeChild.notStarted
            ? "normal"
            : "uncertain",
      );
    }
    if (interrupted) {
      clearTimers();
      void processCleanup.finally(() => release?.dispose()).catch(() => {});
      const stopped = createInterruptedCommandOutcome({
        reason: interrupted,
        pid: pid(),
        killed: killed(),
      });
      throwOutputError("uncertain");
      return recordCommandProcessCleanup(
        { ...stopped, ...finalizeOutput(stopped.cleanup) },
        supervised ||
          ((killProcessTree || killAttachedProcessTree) &&
            nodeChild?.pid !== undefined &&
            readsProcessStartTimeAsync)
          ? processCleanup
          : undefined,
      );
    }
    waitingForSpawn = false;
  }

  let inputAdmissionError: Error | undefined;
  if (guardedInput && nodeChild) {
    nodeChild.stdin?.once("error", (cause) => {
      if (hasErrnoCode(cause, "EPIPE")) {
        return;
      }
      inputAdmissionError ??= toErrorObject(cause, "Command input failed");
      cancel("signal");
    });
    try {
      if (nodeChild.pid === undefined || !nodeChild.stdin) {
        throw new Error("Child input admission has no spawned process");
      }
      if (options.prepareInput) {
        await options.prepareInput(nodeChild.pid, nodeChild.spawnargs);
      }
      signal?.throwIfAborted();
      if (termination || hasChildProcessExited(nodeChild)) {
        throw new Error("Child retired before input admission");
      }
      const admitted: unknown = options.beforeInput?.(nodeChild.pid, nodeChild.spawnargs);
      if (admitted !== undefined) {
        if (isPromiseLike(admitted)) {
          void Promise.resolve(admitted).catch(() => undefined);
        }
        throw new TypeError("Child input admission must complete synchronously");
      }
      inputReleased = true;
      nodeChild.stdin.end(input);
    } catch (cause) {
      inputAdmissionError = toErrorObject(cause, "Child input admission failed");
      cancel("signal");
    }
  }

  const complete = async () => {
    try {
      return await completion;
    } finally {
      if (stdoutWrite) {
        await stdoutWrite;
      }
      commandSettled = true;
      clearTimers();
      release?.dispose();
    }
  };
  const completed = await complete().catch(async (error: unknown) => {
    const cleanup =
      options.joinBrokerCleanup && !hasCommandProcessCleanupError(error)
        ? await processCleanup
        : "uncertain";
    return failProcess(error, cleanup);
  });
  const result = "failed" in completed ? completed : undefined;
  const exitCode = "failed" in completed ? completed.exitCode : completed.code;
  if (result?.timedOut) {
    termination ??= "timeout";
  }
  let cleanup = await processCleanup.catch(failProcess);
  const resolvedSignal =
    completed.signal ?? childExitState?.signal ?? nodeChild?.signalCode ?? null;
  if (
    cleanup === "normal" &&
    resolvedSignal &&
    !options.joinBrokerCleanup &&
    !(ownsExitedProcessTree && options.requireProcessTreeExtinction)
  ) {
    cleanup = "uncertain";
  }
  if (inputAdmissionError) {
    failProcess(inputAdmissionError, cleanup);
  }
  throwOutputError(cleanup);
  const isCauseLessWindowsShimResult =
    result &&
    invocation.usesWindowsExitCodeShim &&
    typeof pid() === "number" &&
    result.code === undefined &&
    result.cause === undefined &&
    !result.isCanceled &&
    !result.isMaxBuffer &&
    !result.isTerminated;
  if (
    result?.failed &&
    !termination &&
    !isPlainCommandExitFailure(result) &&
    !isPlainCommandSignalFailure(result) &&
    !isCauseLessWindowsShimResult &&
    !(
      result.exitCode === 0 &&
      outputErrorStream !== undefined &&
      options.tolerateOutputError?.[outputErrorStream] === true
    )
  ) {
    const error = createSanitizedCommandError(result);
    const failedCleanup =
      typeof pid() === "number" ? (cleanup === "normal" ? "uncertain" : cleanup) : "normal";
    if (outputErrorStream) {
      Object.assign(error, { outputErrorStream });
    }
    failProcess(error, failedCleanup);
  }

  const killIssuedByAbort = termination === "signal" || termination === "output-limit";
  const timedOut = termination === "timeout";
  const noOutputTimedOut = termination === "no-output-timeout";
  const killIssuedByTimeout = timedOut || noOutputTimedOut;
  const resolvedCode = resolveProcessExitCode({
    explicitCode: exitCode ?? childExitState?.code,
    childExitCode: nodeChild?.exitCode ?? null,
    resolvedSignal,
    usesWindowsExitCodeShim: invocation.usesWindowsExitCodeShim,
    timedOut,
    noOutputTimedOut,
    killIssuedByTimeout,
    killIssuedByAbort,
  });
  termination ??= resolvedSignal != null || result?.isTerminated ? "signal" : "exit";
  const normalizedCode =
    killIssuedByTimeout && (resolvedCode == null || resolvedCode === 0)
      ? TIMEOUT_EXIT_CODE
      : resolvedCode;

  const settled = {
    pid: pid(),
    code: normalizedCode,
    signal: resolvedSignal,
    killed: killed(),
    killIssuedByAbort: killIssuedByAbort || undefined,
    cleanup,
    termination: termination === "output-limit" ? ("signal" as const) : termination,
    noOutputTimedOut,
    outputLimitExceeded: termination === "output-limit" || undefined,
    ...(outputErrorStream ? { outputErrorStream } : {}),
  };
  return { ...settled, ...finalizeOutput(cleanup) };
}
