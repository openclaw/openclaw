import fs from "node:fs/promises";
import { getFsSafeNativeConfig } from "@openclaw/fs-safe/config";
import { FsSafeError } from "@openclaw/fs-safe/errors";
import type {
  WorkspaceFilesystemCommand,
  WorkspaceFilesystemReadCommand,
  WorkspaceFilesystemReadReply,
  WorkspaceFilesystemReply,
} from "../agents/workspace-filesystem.types.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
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
>;
const sessionMemoryWrites = new Map<string, Promise<void>>();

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
  return getFsSafeFilesystemPool().run(command, options);
}

function getFsSafeFilesystemPool(): WorkerTaskPool<FsSafeFilesystemCommand, FsSafeFilesystemReply> {
  const runtime = resolveGlobalSingleton<Runtime>(
    Symbol.for("openclaw.workspaceFilesystem"),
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
        if (
          !(await settlesWithin(
            closing,
            resolveTimeoutMs("infra.filesystem-worker.cleanup", 3_000),
          ))
        ) {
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
    maxWorkers: 2,
    idleTimeoutMs: resolveTimeoutMs("infra.fs-safe-filesystem.idle", 30_000),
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
  const timer = setTimeout(
    () => {
      admission.abort(new WorkerTaskError("Session memory publication queue timed out", "timeout"));
    },
    resolveTimeoutMs(
      "infra.fs-safe-copy-worker-contract.session-memory-lock-wait",
      SESSION_MEMORY_LOCK_WAIT_MS,
    ),
  ).unref();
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
