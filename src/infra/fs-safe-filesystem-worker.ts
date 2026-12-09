import { getFsSafeNativeConfig } from "@openclaw/fs-safe/config";
import { FsSafeError } from "@openclaw/fs-safe/errors";
import type {
  WorkspaceFilesystemCommand,
  WorkspaceFilesystemReadCommand,
  WorkspaceFilesystemReadReply,
  WorkspaceFilesystemReply,
} from "../agents/workspace-filesystem.types.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type {
  FsSafeBundledIdentityCommand,
  FsSafeBundledIdentityReply,
  FsSafeCanonicalPathsCommand,
  FsSafeCanonicalPathsReply,
  FsSafeExecCommand,
  FsSafeExecReply,
  FsSafeFilesystemCommand,
  FsSafeFilesystemReply,
  FsSafeStoreCommand,
  FsSafeStoreOperation,
  FsSafeStoreReply,
} from "./fs-safe-copy-worker-contract.js";
import { getGatewayResourceProfile } from "./gateway-resource-profile.js";
import { runtimeProcessEntrypoints } from "./runtime-process-entrypoints.js";
import { resolveRuntimeWorkerUrl } from "./runtime-worker-url.js";
import { decodeNativeWorkerFailure } from "./worker-native-error.js";
import { WorkerTaskError, createOwnedWorkerTaskPool } from "./worker-task-pool.js";
import type { WorkerTaskOptions } from "./worker-task-pool.types.js";

type Runtime = {
  pool?: ReturnType<
    typeof createOwnedWorkerTaskPool<FsSafeFilesystemCommand, FsSafeFilesystemReply>
  >;
  closing?: Promise<void>;
};
type Options = Pick<WorkerTaskOptions<FsSafeFilesystemCommand>, "onNotification" | "inputBytes">;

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
export function runFsSafeFilesystemTask<T extends FsSafeExecCommand | FsSafeBundledIdentityCommand>(
  command: T,
  options?: Options,
): Promise<
  Extract<
    FsSafeExecReply | FsSafeBundledIdentityReply | FsSafeStoreReply,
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
  const runtime = resolveGlobalSingleton<Runtime>(
    Symbol.for("openclaw.workspaceFilesystem"),
    () => ({}),
    (owned) => {
      owned.closing ??= (owned.pool?.close() ?? Promise.resolve()).finally(() => {
        owned.pool = undefined;
        owned.closing = undefined;
      });
      return owned.closing;
    },
  );
  if (runtime.closing) {
    throw new WorkerTaskError("Filesystem worker is closing; retry the operation", "unavailable");
  }
  const retainIdle = getGatewayResourceProfile()?.profile === "standard";
  const pool = (runtime.pool ??= createOwnedWorkerTaskPool<
    FsSafeFilesystemCommand,
    FsSafeFilesystemReply
  >(
    {
      workerUrl: resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.fsSafeCopy),
      maxWorkers: 2,
      idleTimeoutMs: retainIdle ? 10 * 60_000 : 30_000,
    },
    retainIdle ? { retainOneIdleWorker: true } : undefined,
  ));
  return pool.run(command, options);
}

/** Keep store mutation checks and native policy inside the existing filesystem owner. */
export async function runFsSafeStoreOperation(command: FsSafeStoreOperation): Promise<void> {
  const reply = await runFsSafeFilesystemTask({
    ...command,
    nativeMode: getFsSafeNativeConfig().mode,
  });
  assertFsSafeFilesystemSuccess(reply);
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
    ? new FsSafeError(reply.fsSafeCode, reply.message, options)
    : Object.assign(new Error(reply.message, options), { code: reply.code });
}
