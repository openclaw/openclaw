import fs from "node:fs/promises";
import path from "node:path";
import {
  prepareSandboxStateOwnerPath,
  type SandboxStateOwnerPath,
} from "../agents/sandbox/state-owner-path.js";
import { validateWorkspaceFilesystemEvidence } from "../agents/workspace-state-guard.js";
import {
  prepareSessionSourceEffect,
  type SessionSourceAssertion,
} from "../config/sessions/session-source-authority.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { KeyedAsyncQueue } from "../plugin-sdk/keyed-async-queue.js";
import { createCommandError } from "../process/command-error.js";
import type { CommandStdinFile } from "../process/command-stdin-file.js";
import {
  CommandProcessCleanupError,
  readCommandProcessCleanup,
  recordCommandProcessFailure,
  type SpawnResult,
} from "../process/exec-result.js";
import type { BufferSpawnResult } from "../process/exec-runner.js";
import type {
  BufferedCommandOptions,
  BufferedCommandResult,
  CommandOptions,
} from "../process/exec.js";
import { idleIoPriorityArgv } from "../process/idle-io-priority.js";
import { withGitProcessOperation, type GitProcessOperation } from "../process/spawn-diagnostics.js";
import { createDeferredCore } from "../shared/deferred.js";
import { resolveGlobalMap, resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  gitCommandName,
  retryableGitNetworkOperation,
  withGitNetworkRetry,
  type GitOperationStarter,
} from "./git-network-retry.js";
import { startGitOperationTiming } from "./git-operation-timing.js";
import { isLocalOnlyGit, localOnlyGitEnvironment } from "./git-transport-policy.js";
import { decodeWindowsOutputBuffer } from "./windows-encoding.js";

export const GIT_TIMEOUT_MS = 120_000;
export const WORKSPACE_GIT_TIMEOUT_MS = 10 * 60_000;
const WORKSPACE_GIT_CAPTURE_BYTES = 1024 * 1024;

export function gitReadOnlyEnvironment(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  if (isLocalOnlyGit()) {
    return localOnlyGitEnvironment(args, env);
  }
  const command = gitCommandName(args);
  return command &&
    (/^(?:cat-file|check-attr|check-ignore|config|describe|diff|diff-files|diff-index|diff-tree|for-each-ref|log|ls-files|ls-tree|merge-base|name-rev|rev-list|rev-parse|show|show-ref|status)$/.test(
      command,
    ) ||
      (command === "worktree" && args[args.indexOf(command) + 1] === "list") ||
      (command === "branch" && args.includes("--list")))
    ? command === "config"
      ? { ...env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" }
      : localOnlyGitEnvironment(args, env)
    : env;
}

export class GitCommandTimeoutError extends Error {
  override name = "GitCommandTimeoutError";
}

const gitRefMutations = resolveGlobalSingleton(
  Symbol.for("openclaw.gitRefMutations"),
  () => new KeyedAsyncQueue(),
);
const gitRefWaitTimers = resolveGlobalMap<string, Set<NodeJS.Timeout>>(
  Symbol.for("openclaw.gitRefWaitTimers"),
);
const refMutationLog = createSubsystemLogger("git/ref-mutation");

export async function enqueueGitRefMutation<T>(
  cwd: string,
  commonDirectory: string,
  run: () => Promise<T>,
  signal?: AbortSignal,
  waitTimer?: NodeJS.Timeout,
): Promise<T> {
  const timing = startGitOperationTiming("ref-mutation", refMutationLog);
  let outcome: "returned" | "threw" = "threw";
  const admitted = { run, signal, timing, completion: createDeferredCore<T>() };
  let waiting: typeof admitted | undefined = admitted;
  let stopWatching: (() => void) | undefined;
  const abort = () => {
    const cancelled = waiting;
    waiting = undefined;
    cancelled?.completion.reject(cancelled.signal?.reason);
  };
  try {
    signal?.throwIfAborted();
    const commonPath = normalizeGitPathForFilesystem(commonDirectory);
    const commonDir = await fs.realpath(path.resolve(cwd, commonPath));
    signal?.throwIfAborted();
    const key = process.platform === "win32" ? commonDir.toLowerCase() : commonDir;
    timing?.markPhase();
    if (waitTimer) {
      const timers = gitRefWaitTimers.get(key) ?? new Set<NodeJS.Timeout>();
      gitRefWaitTimers.set(key, timers);
      timers.add(waitTimer);
      stopWatching = () => {
        if (timers.delete(waitTimer) && timers.size === 0) {
          gitRefWaitTimers.delete(key);
        }
      };
    }
    signal?.addEventListener("abort", abort, { once: true });
    const queued = gitRefMutations.enqueue(key, async () => {
      const active = waiting;
      waiting = undefined;
      if (!active) {
        return;
      }
      stopWatching?.();
      try {
        active.signal?.removeEventListener("abort", abort);
        active.timing?.markPhase();
        active.completion.resolve(await active.run());
      } catch (error) {
        active.completion.reject(error);
      } finally {
        for (const timer of gitRefWaitTimers.get(key) ?? []) {
          timer.refresh();
        }
      }
    });
    void queued.catch((error: unknown) => waiting?.completion.reject(error));
    const result = await admitted.completion.promise;
    outcome = "returned";
    return result;
  } finally {
    stopWatching?.();
    signal?.removeEventListener("abort", abort);
    timing?.finish(outcome);
  }
}

type GitCommandResult = SpawnResult & { timeoutMs: number };

export function normalizeGitPathForFilesystem(
  value: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== "win32") {
    return value;
  }
  const match = /^\/([a-zA-Z])(?:\/(.*))?$/.exec(value);
  const drive = match?.[1];
  if (!drive) {
    return value;
  }
  return path.win32.normalize(`${drive.toUpperCase()}:/${match[2] ?? ""}`);
}

export function gitCommandArgv(cwd: string, args: string[], config: string[] = []): string[] {
  return [
    "git",
    ...config.flatMap((value) => ["-c", value]),
    ...(process.platform === "win32" ? ["-c", "core.longpaths=true"] : []),
    "-C",
    cwd,
    ...args,
  ];
}

function gitExecutionArgv(
  cwd: string,
  args: string[],
  options: { killProcessTree?: boolean; lowerPriority?: boolean; idleIoPriority?: boolean },
): string[] {
  const argv = gitCommandArgv(
    cwd,
    args,
    options.killProcessTree ? ["maintenance.autoDetach=false", "gc.autoDetach=false"] : [],
  );
  return idleIoPriorityArgv(
    options.lowerPriority && process.platform !== "win32" ? ["nice", "-n", "10", ...argv] : argv,
    options.idleIoPriority,
  );
}

export type GitCommandOptions = Pick<
  CommandOptions,
  | "executionIntent"
  | "timeoutMs"
  | "noOutputTimeoutMs"
  | "baseEnv"
  | "env"
  | "input"
  | "signal"
  | "killProcessTree"
  | "requireProcessTreeExtinction"
  | "killGraceMs"
  | "maxOutputBytes"
  | "terminateOnOutputLimit"
> & {
  refMutationDirectory?: string;
  lowerPriority?: boolean;
  idleIoPriority?: boolean;
  maxPatchBytes?: number;
  operation?: GitProcessOperation;
  waitForExit?: boolean;
  beforeRun?: SessionSourceAssertion;
  stateOwnerPath?: SandboxStateOwnerPath;
  startRun?: GitOperationStarter;
};
export type GitCommandBytesResult = BufferSpawnResult & { timeoutMs: number };

export async function executeGitCommand(
  cwd: string,
  args: string[],
  options: GitCommandOptions = {},
): Promise<GitCommandResult> {
  const { runCommandWithTimeout } = await import("../process/exec.js");
  return withGitProcessOperation(options.operation, () =>
    executeGitCommandWithOutput(
      runCommandWithTimeout,
      (result, stdout) => ({ ...result, stdout: decodeWindowsOutputBuffer({ buffer: stdout }) }),
      cwd,
      args,
      options,
    ),
  );
}

export async function executeGitCommandBytes(
  cwd: string,
  args: string[],
  options: GitCommandOptions = {},
): Promise<GitCommandBytesResult> {
  const { runCommandBuffersWithTimeout } = await import("../process/exec-runner.js");
  return withGitProcessOperation(options.operation, () =>
    executeGitCommandWithOutput(
      runCommandBuffersWithTimeout,
      (result, stdout) => ({ ...result, stdout }),
      cwd,
      args,
      options,
    ),
  );
}

function createGitPatchCapture(maxPatchBytes: number) {
  const separator = Buffer.from("\ndiff --git ");
  const chunks: Buffer[] = [];
  let pending = Buffer.alloc(0);
  let captured = 0;
  let lastByte: number | undefined;
  const append = (chunk: Buffer) => {
    const kept = chunk.subarray(0, Math.max(0, maxPatchBytes + 1 - captured));
    if (kept.length > 0) {
      chunks.push(Buffer.from(kept));
      captured += kept.length;
      lastByte = kept[kept.length - 1];
    }
  };
  const finishPatch = () => {
    if (captured > maxPatchBytes && lastByte !== 10) {
      chunks.push(Buffer.from("\n"));
    }
    captured = 0;
    lastByte = undefined;
  };
  return {
    append(chunk: Buffer) {
      const input = pending.length > 0 ? Buffer.concat([pending, chunk]) : chunk;
      let start = 0;
      let boundary = input.indexOf(separator);
      while (boundary !== -1) {
        append(input.subarray(start, boundary + 1));
        finishPatch();
        start = boundary + 1;
        boundary = input.indexOf(separator, start);
      }
      const end = Math.max(start, input.length - separator.length + 1);
      append(input.subarray(start, end));
      pending = Buffer.from(input.subarray(end));
    },
    finish() {
      append(pending);
      finishPatch();
      return Buffer.concat(chunks);
    },
  };
}

async function executeGitCommandWithOutput<Result extends SpawnResult | BufferSpawnResult>(
  run: (argv: string[], options: CommandOptions) => Promise<Result>,
  replaceStdout: (result: Result, stdout: Buffer) => Result,
  cwd: string,
  args: string[],
  options: GitCommandOptions,
): Promise<Result & { timeoutMs: number }> {
  const env = gitReadOnlyEnvironment(args, { ...(options.baseEnv ?? process.env), ...options.env });
  const timeoutMs = options.timeoutMs ?? GIT_TIMEOUT_MS;
  const argv = gitExecutionArgv(cwd, args, options);
  const runAttempt = (attemptOptions: CommandOptions) =>
    withGitAttemptSource(options, async () => {
      const capture =
        options.maxPatchBytes === undefined
          ? undefined
          : createGitPatchCapture(options.maxPatchBytes);
      let result = await run(
        argv,
        capture
          ? {
              ...attemptOptions,
              outputCapture: "discard",
              tolerateOutputError: { stderr: true },
              onOutputChunk: (chunk, stream) => {
                if (stream === "stdout") {
                  capture.append(chunk);
                }
              },
            }
          : attemptOptions,
      );
      const cleanup = readCommandProcessCleanup(result);
      if (cleanup) {
        result = {
          ...result,
          cleanup: await cleanup.catch((cause: unknown) => {
            throw new CommandProcessCleanupError({ cause });
          }),
        };
      }
      return capture
        ? replaceStdout({ ...result, stdoutTruncatedBytes: undefined }, capture.finish())
        : result;
    });
  if (options.waitForExit === true) {
    const start = () => {
      options.beforeRun?.();
      return runAttempt({
        ...options,
        executionIntent: options.executionIntent ?? "gateway-internal",
        env,
        timeoutMs: undefined,
      });
    };
    const result = await (options.startRun ? options.startRun(start) : start());
    return { ...result, timeoutMs: 0 };
  }
  const result = await withGitNetworkRetry(
    retryableGitNetworkOperation(args),
    { ...options, timeoutMs },
    (attemptTimeoutMs) =>
      runAttempt({
        ...options,
        executionIntent: options.executionIntent ?? "gateway-internal",
        env,
        timeoutMs: attemptTimeoutMs,
      }),
  );
  return { ...result, timeoutMs };
}

export type GitBufferedCommandOptions = BufferedCommandOptions & {
  refMutationDirectory?: string;
  lowerPriority?: boolean;
  idleIoPriority?: boolean;
  beforeRun?: SessionSourceAssertion;
  stateOwnerPath?: SandboxStateOwnerPath;
  startRun?: GitOperationStarter;
  operation?: GitProcessOperation;
};

export async function executeGitCommandBuffered(
  cwd: string,
  args: string[],
  options: GitBufferedCommandOptions = {},
): Promise<BufferedCommandResult> {
  const { runCommandBuffered } = await import("../process/exec.js");
  const env = gitReadOnlyEnvironment(args, { ...(options.baseEnv ?? process.env), ...options.env });
  const argv = gitExecutionArgv(cwd, args, {
    ...options,
    killProcessTree: options.killProcessTree !== false,
  });
  return await withGitProcessOperation(options.operation, () =>
    withGitNetworkRetry(
      retryableGitNetworkOperation(args),
      { ...options, timeoutMs: options.timeoutMs ?? GIT_TIMEOUT_MS },
      (timeoutMs) =>
        withGitAttemptSource(options, () =>
          runCommandBuffered(argv, {
            ...options,
            executionIntent: options.executionIntent ?? "gateway-internal",
            env,
            timeoutMs,
          }),
        ),
    ),
  );
}

async function withGitAttemptSource<T>(
  options: Pick<GitCommandOptions, "beforeRun" | "stateOwnerPath">,
  run: () => Promise<T>,
): Promise<T> {
  const source = options.beforeRun?.prepareSessionSourceEffect
    ? await prepareSessionSourceEffect(options.beforeRun)
    : undefined;
  try {
    for (const evidence of source?.workspaceEvidence ?? []) {
      await validateWorkspaceFilesystemEvidence(evidence);
    }
    if (options.stateOwnerPath) {
      await prepareSandboxStateOwnerPath(options.stateOwnerPath);
    }
    if (source || options.stateOwnerPath) {
      (source?.assertCurrent ?? options.beforeRun)?.();
    }
    return await run();
  } finally {
    await source?.release?.();
  }
}

export function createGitCommandError(
  command: string,
  result: (SpawnResult | BufferedCommandResult) & { timeoutMs?: number },
): Error {
  const timeoutMs = result.timeoutMs ?? GIT_TIMEOUT_MS;
  const error = createCommandError(command, result, {
    timeoutMs,
  });
  if (result.termination === "timeout") {
    return new GitCommandTimeoutError(
      `${error.message}\nGit did not finish within its ${timeoutMs / 1000}s budget; check remote reachability, repository locks, and clone shape (partial clones fetch missing objects lazily).`,
    );
  }
  return error;
}

export async function requireGitCommand(
  cwd: string,
  args: string[],
  options: Pick<GitCommandOptions, "env" | "input" | "timeoutMs" | "operation"> = {},
): Promise<string> {
  return requireGitCommandOutput(
    `git ${args.join(" ")}`,
    await executeGitCommand(cwd, args, options),
  ).trim();
}

export function requireGitCommandOutput(
  command: string,
  result: GitCommandResult,
  createError: (command: string, result: GitCommandResult) => Error = createGitCommandError,
): string {
  let failed: GitCommandResult | undefined;
  if (result.termination !== "exit" || result.code !== 0) {
    failed = result;
  } else if (result.stdoutTruncatedBytes) {
    failed = { ...result, code: null, outputLimitExceeded: true };
  }
  if (failed) {
    throw recordCommandProcessFailure(createError(command, failed), {
      pid: result.pid,
      code: result.code,
      cleanup: result.cleanup,
      termination: result.termination,
      killIssuedByAbort: result.killIssuedByAbort,
      outputLimitExceeded: result.outputLimitExceeded,
    });
  }
  return result.stdout;
}

export function gitNullConfigPath(): string {
  return process.platform === "win32" ? "NUL" : "/dev/null";
}

export function quoteGitConfig(value: string): string {
  return `"${value.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"').replace(/\n/gu, "\\n").replace(/\t/gu, "\\t").replaceAll("\b", "\\b")}"`;
}

export type WorkspaceGitCommand = { cwd: string; args: string[] } & (
  | { kind: "command"; input?: Uint8Array; gitDir?: string; stdinSocket?: string }
  | { kind: "import"; file: CommandStdinFile }
  | { kind: "output"; path: string; maxBytes: number; input?: Uint8Array }
);

export async function runWorkspaceGitCommand(
  command: WorkspaceGitCommand,
  baseEnv: NodeJS.ProcessEnv,
  signal: AbortSignal,
  directories: ReadonlySet<string>,
): Promise<{ stdout: string; outputLimitExceeded?: true }> {
  const inOperationDirectory = (file: string) => {
    const relative = path.relative(command.cwd, file);
    return (
      directories.has(command.cwd) &&
      relative !== "" &&
      !relative.startsWith(`..${path.sep}`) &&
      relative !== ".." &&
      !path.isAbsolute(relative)
    );
  };
  const { runCommandWithTimeout, runExec } = await import("../process/exec.js");
  const args = ["-C", command.cwd, ...command.args];
  const options = {
    timeoutMs: WORKSPACE_GIT_TIMEOUT_MS,
    baseEnv,
    signal,
    joinBrokerCleanup: true,
  } as const;
  if (command.kind === "import") {
    if (!inOperationDirectory(command.file.source.path)) {
      throw new Error("Workspace Git input is outside the operation directory");
    }
    return await runExec("git", args, {
      ...options,
      stdinFile: command.file,
      maxBuffer: WORKSPACE_GIT_CAPTURE_BYTES,
    });
  }
  const finish = (
    result: Awaited<ReturnType<typeof runCommandWithTimeout>>,
    limitExceeded = false,
  ) => {
    if (result.cleanup === "uncertain") {
      throw new CommandProcessCleanupError();
    }
    if (limitExceeded) {
      return { stdout: "", outputLimitExceeded: true as const };
    }
    if (result.termination !== "exit" || result.code !== 0) {
      const fallback = `git ${command.args[0]} failed`;
      throw new Error(
        command.kind === "output"
          ? result.stderr.trim() || fallback
          : (result.stderr || result.stdout || fallback).trim(),
      );
    }
    return { stdout: result.stdout.trim() };
  };
  if (command.kind === "command") {
    if (command.gitDir && !directories.has(path.dirname(command.gitDir))) {
      throw new Error("Workspace Git directory is outside the operation directory");
    }
    if (
      command.stdinSocket &&
      (!command.gitDir ||
        (await fs.realpath(command.stdinSocket)) !==
          path.join(await fs.realpath(path.dirname(command.gitDir)), "in"))
    ) {
      throw new Error("Workspace Git input socket is outside the operation directory");
    }
    return finish(
      await runCommandWithTimeout(["git", ...args], {
        ...options,
        input: command.input,
        env: command.gitDir === undefined ? undefined : { GIT_DIR: command.gitDir, LC_ALL: "C" },
        stdinSocket: command.stdinSocket,
        maxOutputBytes: WORKSPACE_GIT_CAPTURE_BYTES,
      }),
    );
  }
  if (
    !inOperationDirectory(command.path) ||
    !Number.isSafeInteger(command.maxBytes) ||
    command.maxBytes <= 0
  ) {
    throw new Error("Invalid workspace Git output file or byte limit");
  }
  const output = await fs.open(command.path, "wx", 0o600);
  let bytes = 0;
  let limitExceeded = false;
  try {
    const result = await runCommandWithTimeout(["git", ...args], {
      ...options,
      input: command.input,
      killProcessTree: true,
      outputCapture: { stdout: "discard", stderr: "head" },
      maxOutputBytes: { stdout: command.maxBytes, stderr: WORKSPACE_GIT_CAPTURE_BYTES },
      terminateOnOutputLimit: true,
      onOutputChunk(chunk, stream) {
        if (stream === "stdout") {
          bytes += chunk.byteLength;
          if (bytes > command.maxBytes) {
            limitExceeded = true;
            return false;
          }
        }
        return true;
      },
      async writeStdoutChunk(chunk) {
        let offset = 0;
        while (offset < chunk.byteLength) {
          const { bytesWritten } = await output.write(chunk, offset, chunk.byteLength - offset);
          if (bytesWritten === 0) {
            throw new Error("Cloud workspace Git output write made no progress");
          }
          offset += bytesWritten;
        }
      },
    });
    return finish(result, limitExceeded);
  } finally {
    await output.close();
  }
}
