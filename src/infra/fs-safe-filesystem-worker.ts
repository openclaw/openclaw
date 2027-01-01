import fs from "node:fs/promises";
import path from "node:path";
import { getFsSafeNativeConfig } from "@openclaw/fs-safe/config";
import { FsSafeError } from "@openclaw/fs-safe/errors";
import { DEFAULT_WORKER_PENDING_TASKS } from "@openclaw/worker-runtime";
import type {
  WorkspaceFilesystemCommand,
  WorkspaceFilesystemReadCommand,
  WorkspaceFilesystemReadReply,
  WorkspaceFilesystemReply,
} from "../agents/workspace-filesystem.types.js";
import { enqueueKeyedTask } from "../plugin-sdk/keyed-async-queue.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { settlesWithin } from "../shared/settle-within.js";
import type {
  FsSafeBundledIdentityCommand,
  FsSafeBundledIdentityReply,
  FsSafeCanonicalPathsCommand,
  FsSafeCanonicalPathsReply,
  FsSafeExecCommand,
  FsSafeExecReply,
  FsSafeFilesystemCommand,
  FsSafeFilesystemReply,
  FsSafeSessionMemoryCommand,
  FsSafeStoreCommand,
  FsSafeStoreOperation,
  FsSafeStoreReply,
  FsSafeWorkspaceObservationCommand,
  FsSafeWorkspaceObservationReply,
} from "./fs-safe-copy-worker-contract.js";
import { SESSION_MEMORY_LOCK_WAIT_MS } from "./fs-safe-copy-worker-contract.js";
import { runtimeProcessEntrypoints } from "./runtime-process-entrypoints.js";
import { resolveRuntimeWorkerUrl } from "./runtime-worker-url.js";
import { decodeNativeWorkerFailure } from "./worker-native-error.js";
import { WorkerTaskError, WorkerTaskPool } from "./worker-task-pool.js";
import type { WorkerTaskOptions } from "./worker-task-pool.types.js";

type Runtime = {
  pool?: WorkerTaskPool<FsSafeFilesystemCommand, FsSafeFilesystemReply>;
  closing?: Promise<void[]>;
  draining: Set<Promise<void>>;
};
type Options = Pick<
  WorkerTaskOptions<FsSafeFilesystemCommand>,
  "onNotification" | "inputBytes" | "signal"
> & {
  beforeDispatch?: () => void;
};
const sessionMemoryWrites = new Map<string, Promise<void>>();
type WorkspaceProbeInput = FsSafeFilesystemCommand | (() => FsSafeFilesystemCommand);
type WorkspaceProbeWaiter = {
  input: WorkspaceProbeInput;
  options: Options;
  resolve: (reply: FsSafeFilesystemReply) => void;
  reject: (error: unknown) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
  started: boolean;
};
type WorkspaceProbeQueue = {
  active: boolean;
  waiters: WorkspaceProbeWaiter[];
};
const workspaceProbeQueues = new Map<string, WorkspaceProbeQueue>();
let workspaceProbeAdmissions = 0;

function workspaceProbeAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  return reason instanceof Error
    ? reason
    : new WorkerTaskError("Workspace file probe expired while queued", "timeout");
}

function workspaceProbeError(error: unknown): Error {
  return error instanceof Error ? error : new WorkerTaskError(String(error), "unavailable");
}

function pumpWorkspaceProbeQueue(workspaceKey: string, queue: WorkspaceProbeQueue) {
  if (queue.active) {
    return;
  }
  const waiter = queue.waiters.shift();
  if (!waiter) {
    workspaceProbeQueues.delete(workspaceKey);
    return;
  }
  waiter.started = true;
  if (waiter.signal && waiter.onAbort) {
    waiter.signal.removeEventListener("abort", waiter.onAbort);
  }
  if (waiter.signal?.aborted) {
    waiter.reject(workspaceProbeAbortError(waiter.signal));
    pumpWorkspaceProbeQueue(workspaceKey, queue);
    return;
  }
  queue.active = true;
  let task: Promise<FsSafeFilesystemReply>;
  try {
    task = getFsSafeFilesystemObservationPool().run(waiter.input, waiter.options);
  } catch (error) {
    queue.active = false;
    waiter.reject(error);
    pumpWorkspaceProbeQueue(workspaceKey, queue);
    return;
  }
  task.then(waiter.resolve, waiter.reject).finally(() => {
    queue.active = false;
    pumpWorkspaceProbeQueue(workspaceKey, queue);
  });
}

function runWorkspaceProbe(
  workspaceKey: string,
  input: WorkspaceProbeInput,
  options: Options,
): Promise<FsSafeFilesystemReply> {
  if (options.signal?.aborted) {
    return Promise.reject(workspaceProbeAbortError(options.signal));
  }
  if (workspaceProbeAdmissions >= DEFAULT_WORKER_PENDING_TASKS) {
    return Promise.reject(
      new WorkerTaskError("Workspace file probe capacity is full", "overloaded"),
    );
  }
  workspaceProbeAdmissions++;
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (complete: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      workspaceProbeAdmissions--;
      complete();
    };
    const queue = workspaceProbeQueues.get(workspaceKey) ?? { active: false, waiters: [] };
    const waiter: WorkspaceProbeWaiter = {
      input,
      options,
      resolve: (reply) => settle(() => resolve(reply)),
      reject: (error) => settle(() => reject(workspaceProbeError(error))),
      signal: options.signal,
      started: false,
    };
    if (options.signal) {
      waiter.onAbort = () => {
        if (waiter.started) {
          return;
        }
        const index = queue.waiters.indexOf(waiter);
        if (index >= 0) {
          queue.waiters.splice(index, 1);
        }
        waiter.reject(workspaceProbeAbortError(options.signal));
        if (!queue.active && queue.waiters.length === 0) {
          workspaceProbeQueues.delete(workspaceKey);
        }
      };
      options.signal.addEventListener("abort", waiter.onAbort, { once: true });
    }
    queue.waiters.push(waiter);
    workspaceProbeQueues.set(workspaceKey, queue);
    pumpWorkspaceProbeQueue(workspaceKey, queue);
  });
}

export function runFsSafeFilesystemTask(
  command: FsSafeCanonicalPathsCommand,
): Promise<FsSafeCanonicalPathsReply | Extract<FsSafeStoreReply, { type: "failed" }>>;
export function runFsSafeFilesystemTask(
  command: WorkspaceFilesystemReadCommand,
  options?: Options,
): Promise<WorkspaceFilesystemReadReply>;
export function runFsSafeFilesystemTask(
  command: WorkspaceFilesystemCommand,
  options?: Options,
): Promise<WorkspaceFilesystemReply>;
export function runFsSafeFilesystemTask<
  T extends FsSafeExecCommand | FsSafeBundledIdentityCommand | FsSafeWorkspaceObservationCommand,
>(
  command: T,
  options?: Options,
): Promise<
  Extract<
    | FsSafeExecReply
    | FsSafeBundledIdentityReply
    | FsSafeStoreReply
    | FsSafeWorkspaceObservationReply,
    { type: T["type"] | "failed" }
  >
>;
export function runFsSafeFilesystemTask(
  command: FsSafeStoreCommand,
  options?: Options,
): Promise<FsSafeStoreReply>;
export function runFsSafeFilesystemTask(
  command: FsSafeFilesystemCommand,
  options: Options = {},
): Promise<FsSafeFilesystemReply> {
  const beforeDispatch = options.beforeDispatch;
  const input = beforeDispatch
    ? () => {
        beforeDispatch();
        return command;
      }
    : command;
  if (command.type === "search-workspace-text") {
    return getFsSafeFilesystemPoolFor(Symbol.for("openclaw.workspaceTextSearch"), 1).run(
      input,
      options,
    );
  }
  if (command.type === "probe-workspace-file") {
    const workspaceKey = path.resolve(
      command.workspaceKey ?? command.rootDir ?? path.dirname(command.path),
    );
    return runWorkspaceProbe(workspaceKey, input, options);
  }
  return getFsSafeFilesystemPool().run(input, options);
}

function getFsSafeFilesystemPool(): WorkerTaskPool<FsSafeFilesystemCommand, FsSafeFilesystemReply> {
  return getFsSafeFilesystemPoolFor(Symbol.for("openclaw.workspaceFilesystem"), 2);
}

function getFsSafeFilesystemObservationPool(): WorkerTaskPool<
  FsSafeFilesystemCommand,
  FsSafeFilesystemReply
> {
  return getFsSafeFilesystemPoolFor(Symbol.for("openclaw.workspaceFileObservations"), 2);
}

function getFsSafeFilesystemPoolFor(
  symbol: symbol,
  maxWorkers: number,
): WorkerTaskPool<FsSafeFilesystemCommand, FsSafeFilesystemReply> {
  const runtime = resolveGlobalSingleton<Runtime>(
    symbol,
    () => ({ draining: new Set() }),
    async (owned) => {
      if (owned.pool) {
        const closing = owned.pool.close().finally(() => {
          owned.draining.delete(closing);
        });
        owned.draining.add(closing);
        owned.pool = undefined;
      }
      const closing = (owned.closing ??= Promise.all(owned.draining));
      try {
        if (!(await settlesWithin(closing, 3_000))) {
          throw new WorkerTaskError("Filesystem worker cleanup is still pending", "unavailable");
        }
      } finally {
        if (owned.closing === closing) {
          owned.closing = undefined;
        }
      }
    },
  );
  if (runtime.closing || runtime.draining.size >= 2) {
    throw new WorkerTaskError("Filesystem worker is closing; retry the operation", "unavailable");
  }
  return (runtime.pool ??= new WorkerTaskPool<FsSafeFilesystemCommand, FsSafeFilesystemReply>({
    workerUrl: resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.fsSafeCopy),
    maxWorkers,
    idleTimeoutMs: 30_000,
  }));
}

export async function runFsSafeStoreOperation(command: FsSafeStoreOperation): Promise<void> {
  const reply = await runFsSafeFilesystemTask({
    ...command,
    nativeMode: getFsSafeNativeConfig().mode,
  });
  assertFsSafeFilesystemSuccess(reply);
}

export async function publishSessionMemoryNote(
  note: Pick<FsSafeSessionMemoryCommand, "memoryDir" | "basename" | "content">,
): Promise<string> {
  const pool = getFsSafeFilesystemPool();
  const identity = await fs.stat(note.memoryDir, { bigint: true });
  const key =
    identity.dev === 0n || identity.ino === 0n
      ? await fs.realpath(note.memoryDir)
      : `${identity.dev}:${identity.ino}`;
  const nativeMode = getFsSafeNativeConfig().mode;
  let command: FsSafeSessionMemoryCommand | undefined = {
    ...note,
    type: "publish-session-memory-note",
    nativeMode,
  };
  const admission = new AbortController();
  const timer = setTimeout(() => {
    admission.abort(new WorkerTaskError("Session memory publication queue timed out", "timeout"));
  }, SESSION_MEMORY_LOCK_WAIT_MS).unref();
  try {
    return await enqueueKeyedTask({
      tails: sessionMemoryWrites,
      key,
      signal: admission.signal,
      task: async () => {
        const input = command;
        if (!input) {
          throw new WorkerTaskError("Session memory publication was cancelled", "unavailable");
        }
        const reply = await pool.run(
          () => {
            clearTimeout(timer);
            return input;
          },
          { inputBytes: Buffer.byteLength(input.content), signal: admission.signal },
        );
        assertFsSafeFilesystemSuccess(reply);
        if (reply.type !== "publish-session-memory-note") {
          throw new WorkerTaskError("Invalid session memory publication response", "failed");
        }
        return reply.path;
      },
    });
  } finally {
    clearTimeout(timer);
    command = undefined;
  }
}

export async function resolveFilesystemPathPair(
  paths: FsSafeCanonicalPathsCommand["paths"],
  options?: Pick<FsSafeCanonicalPathsCommand, "requireExistingRoot">,
): Promise<FsSafeCanonicalPathsReply["paths"]> {
  const reply = await runFsSafeFilesystemTask({
    type: "canonical-path-pair",
    paths,
    ...options,
    nativeMode: getFsSafeNativeConfig().mode,
  });
  assertFsSafeFilesystemSuccess(reply);
  return reply.paths;
}

export function assertFsSafeFilesystemSuccess<T extends FsSafeFilesystemReply>(
  reply: T,
): asserts reply is Exclude<T, { type: "failed" }> {
  if (reply.type !== "failed") {
    return;
  }
  const options =
    reply.cause === undefined ? undefined : { cause: decodeNativeWorkerFailure(reply.cause) };
  throw reply.fsSafeCode
    ? new FsSafeError(reply.fsSafeCode, reply.message, { ...options, details: reply.details })
    : Object.assign(new Error(reply.message, options), { code: reply.code });
}
