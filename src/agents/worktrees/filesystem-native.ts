import fs from "node:fs/promises";
import { deserialize } from "node:v8";
import { getFsSafeNativeConfig } from "@openclaw/fs-safe/config";
import {
  prepareSessionSourceEffect,
  type PreparedSessionSourceEffect,
} from "../../config/sessions/session-source-authority.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import type {
  FsSafeCopyRead,
  FsSafeCopyReply,
  FsSafeCopyWrite,
} from "../../infra/fs-safe-copy-worker-contract.js";
import { withContentGitSlot } from "../../infra/git-content-budget.js";
import { LruCache } from "../../infra/lru-cache.js";
import { runtimeProcessEntrypoints } from "../../infra/runtime-process-entrypoints.js";
import {
  resolveRuntimeWorkerArgv,
  resolveRuntimeWorkerUrl,
} from "../../infra/runtime-worker-url.js";
import { WorkerTaskError, WorkerTaskPool } from "../../infra/worker-task-pool.js";
import { runCommandBuffersWithTimeout } from "../../process/exec-runner.js";
import { idleIoPriorityArgv } from "../../process/idle-io-priority.js";
import { withChildProcessOperation } from "../../process/spawn-diagnostics.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { prepareSandboxStateOwnerPath } from "../sandbox/state-owner-path.js";
import { validateWorkspaceFilesystemEvidence } from "../workspace-state-guard.js";
import type { WorktreeFilesystemOptions } from "./filesystem-backend.types.js";
import { WORKTREE_CHECKOUT_TIMEOUT_MS } from "./git.js";
import { recordWorktreeNativeClone, setWorktreePreparationTemplate } from "./preparation-timing.js";

type ReadRuntime = {
  pool?: WorkerTaskPool<FsSafeCopyRead, FsSafeCopyReply>;
  closing?: Promise<void>;
};

type ProbeCacheEntry = {
  backend: Extract<FsSafeCopyReply, { type: "probe" }>["backend"];
  nativeMode: Extract<FsSafeCopyReply, { type: "probe" }>["nativeMode"];
};

function nativeEnvSignature(): string {
  return [
    process.env.FS_SAFE_NATIVE_MODE ?? "",
    process.env.OPENCLAW_FS_SAFE_NATIVE_MODE ?? "",
    process.env.FS_SAFE_PYTHON_MODE ?? "",
    process.env.OPENCLAW_FS_SAFE_PYTHON_MODE ?? "",
  ].join("\0");
}

function probeCache(): LruCache<ProbeCacheEntry> {
  return resolveGlobalSingleton<LruCache<ProbeCacheEntry>>(
    Symbol.for("openclaw.worktreeFilesystemProbeCache"),
    () => new LruCache<ProbeCacheEntry>(64),
    (cache) => {
      cache.clear();
    },
  );
}

function workerUrl(): URL {
  return resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.fsSafeCopy);
}

function assertActive(options: WorktreeFilesystemOptions): void {
  options.signal?.throwIfAborted();
  options.commitGuard();
}

function checkReply(reply: FsSafeCopyReply): void {
  if (reply.type === "failed") {
    throw Object.assign(new Error(reply.message), { code: reply.code });
  }
}

async function read(
  command: FsSafeCopyRead,
  options: WorktreeFilesystemOptions,
): Promise<FsSafeCopyReply> {
  assertActive(options);
  const runtime = resolveGlobalSingleton<ReadRuntime>(
    Symbol.for("openclaw.worktreeFilesystemReads"),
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
    throw new WorkerTaskError(
      "Native worktree reads are closing; retry the operation",
      "unavailable",
    );
  }
  const pool = (runtime.pool ??= new WorkerTaskPool<FsSafeCopyRead, FsSafeCopyReply>({
    workerUrl: workerUrl(),
    workerClass: "reader",
    idleTimeoutMs: resolveTimeoutMs("agents.filesystem-native.idle", 30_000),
  }));
  const reply = await pool.run(command, {
    inputBytes:
      command.type === "probe"
        ? Buffer.byteLength(command.parent)
        : command.type === "acl"
          ? Buffer.byteLength(command.path)
          : command.paths.reduce((bytes, pathname) => bytes + Buffer.byteLength(pathname), 0),
    signal: options.signal,
    timeoutMs: resolveTimeoutMs("agents.worktree-checkout", WORKTREE_CHECKOUT_TIMEOUT_MS),
  });
  assertActive(options);
  checkReply(reply);
  return reply;
}

export async function prepareWorktreeFilesystemMutation(
  options: WorktreeFilesystemOptions,
  source: PreparedSessionSourceEffect,
): Promise<void> {
  for (const evidence of new Set([
    ...(options.workerAuthority?.workspaceEvidence ?? []),
    ...(source.workspaceEvidence ?? []),
  ])) {
    await validateWorkspaceFilesystemEvidence(evidence);
  }
  if (options.workerAuthority?.stateOwnerPath) {
    await prepareSandboxStateOwnerPath(options.workerAuthority.stateOwnerPath);
  }
  options.signal?.throwIfAborted();
  source.assertCurrent();
}

async function write(command: FsSafeCopyWrite, options: WorktreeFilesystemOptions): Promise<void> {
  assertActive(options);
  const source = await prepareSessionSourceEffect(options.commitGuard);
  await using _ = { [Symbol.asyncDispose]: async () => await source.release?.() };
  const result = await withChildProcessOperation("worktree.filesystem", () =>
    runCommandBuffersWithTimeout(
      idleIoPriorityArgv(
        [process.execPath, ...resolveRuntimeWorkerArgv(workerUrl())],
        options.idleIoPriority,
      ),
      {
        input: JSON.stringify(command),
        prepareInput: () => prepareWorktreeFilesystemMutation(options, source),
        beforeInput: () => {
          options.signal?.throwIfAborted();
          source.assertCurrent();
        },
        signal: options.signal,
        timeoutMs: resolveTimeoutMs("agents.worktree-checkout", WORKTREE_CHECKOUT_TIMEOUT_MS),
        killGraceMs: resolveTimeoutMs("agents.worktree-checkout", WORKTREE_CHECKOUT_TIMEOUT_MS),
        killProcessTree: true,
        requireProcessTreeExtinction: true,
        maxOutputBytes: 64 * 1024,
      },
    ),
  );
  options.signal?.throwIfAborted();
  source.assertCurrent();
  if (result.code !== 0 || result.termination !== "exit") {
    throw new Error(`Native worktree ${command.type} failed: ${result.termination}`);
  }
  // SAFETY: The private child returns a serialized reply only after its native call settles.
  const reply = deserialize(result.stdout) as FsSafeCopyReply;
  checkReply(reply);
  if (reply.type !== "written") {
    throw new Error("Native worktree operation returned no completion receipt");
  }
  if (command.type === "copy") {
    recordWorktreeNativeClone(reply.cloneWriteBytes);
  }
}

export const nativeWorktreeFilesystem = {
  async probe(this: void, parent: string, options: WorktreeFilesystemOptions) {
    assertActive(options);
    const stat = await fs.stat(parent).catch(() => undefined);
    const cacheKey = stat
      ? `${parent}\0${stat.dev}\0${nativeEnvSignature()}\0${getFsSafeNativeConfig().mode ?? ""}`
      : undefined;
    const cache = probeCache();
    let cached = cacheKey ? cache.get(cacheKey) : undefined;
    if (!cached) {
      const reply = await read({ type: "probe", parent }, options);
      if (reply.type !== "probe") {
        throw new Error("Native worktree check returned an invalid reply");
      }
      cached = { backend: reply.backend, nativeMode: reply.nativeMode };
      if (cacheKey) {
        cache.set(cacheKey, cached);
      }
    }
    const entry = cached;
    setWorktreePreparationTemplate("unavailable", {
      backend: entry.backend ?? "none",
      reason: entry.backend
        ? "filesystem-supported"
        : entry.nativeMode === "off"
          ? "native-disabled"
          : "filesystem-unsupported-or-native-unavailable",
    });
    return entry.backend;
  },
  async readAcl(this: void, path: string, options: WorktreeFilesystemOptions) {
    const reply = await read({ type: "acl", path }, options);
    if (reply.type !== "acl") {
      throw new Error("Native worktree ACL inspection returned an invalid reply");
    }
    return reply.acl;
  },
  async readMetadata(this: void, paths: string[], options: WorktreeFilesystemOptions) {
    const reply = await read({ type: "metadata", paths }, options);
    if (reply.type !== "metadata") {
      throw new Error("Native worktree metadata returned an invalid reply");
    }
    return reply.entries;
  },
  createSource(this: void, destination: string, options: WorktreeFilesystemOptions) {
    return write({ type: "create", destination }, options);
  },
  remove(this: void, destination: string, options: WorktreeFilesystemOptions) {
    return withContentGitSlot(
      () => write({ type: "remove", destination }, options),
      options.signal,
    );
  },
  copy(this: void, source: string, destination: string, options: WorktreeFilesystemOptions) {
    return write({ type: "copy", source, destination }, options);
  },
};
