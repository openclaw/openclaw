import { createHash } from "node:crypto";
import { constants, fstatSync, readSync, type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import { isPathInside } from "@openclaw/fs-safe/path";
import { resolveOpenedFileRealPathForHandle } from "@openclaw/fs-safe/root";
import {
  workspaceCtimeIsReusable,
  workspaceStatIdentity,
  type WorkspaceHashMetrics,
} from "./workspace-hash-memo.js";
import { gitFileMode } from "./workspace-manifest.js";

export type WorkspaceFileSnapshot =
  | { type: "file"; mode: number; size: number; sha256: string }
  | { type: "unsupported" };

export const WORKSPACE_HASH_ABORT_STOP = 1;
export const WORKSPACE_HASH_ABORT_BYTE_LIMIT = 2;

export type WorkspaceFileHashWorkerInput = {
  root: string;
  rootPrefix: string;
  files: readonly string[];
  owner: "gateway" | "worker";
  startedAtMs: number;
  maxTotalBytes: bigint;
  abortFlag: Int32Array;
  sharedTotalBytes: BigInt64Array;
};

export type WorkspaceFileHashWorkerResult =
  | {
      kind: "file";
      path: string;
      mode: number;
      size: number;
      sha256: string;
      identity: string;
      reusable: boolean;
      memoHit: boolean;
    }
  | { kind: "byteLimit" };

export const WORKSPACE_FILE_OPEN_FLAGS =
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

export type WorkspaceFileReadPlan =
  | { type: "unsupported" }
  | {
      type: "ready";
      byteLimit: number;
      identity: string;
      reusable: boolean;
      cachedSha256: string | undefined;
    };

export function resolveWorkspaceFileReadPlan(params: {
  before: BigIntStats;
  realPath: string;
  root?: string;
  maxBytes: number | ((openedSize: number) => number);
  owner: "gateway" | "worker";
  startedAtMs: number;
  hashMemo?: Map<string, string>;
  metrics?: WorkspaceHashMetrics;
  needContents: boolean;
}): WorkspaceFileReadPlan {
  if (!params.before.isFile() || (params.root && !isPathInside(params.root, params.realPath))) {
    throw new Error("Gateway workspace file changed while it was being read");
  }
  const byteLimit =
    typeof params.maxBytes === "number"
      ? params.maxBytes
      : params.maxBytes(Number(params.before.size));
  if (params.before.size > BigInt(byteLimit)) {
    return { type: "unsupported" };
  }
  const identity = workspaceStatIdentity(params.owner, params.before);
  const reusable = workspaceCtimeIsReusable(params.before.ctimeNs, params.startedAtMs);
  const cachedSha256 =
    params.needContents || !reusable ? undefined : params.hashMemo?.get(identity);
  if (cachedSha256 && params.metrics) {
    params.metrics.memoHitCount += 1;
  }
  return {
    type: "ready",
    byteLimit,
    identity,
    reusable,
    cachedSha256,
  };
}

export function finalizeWorkspaceFileSnapshot(params: {
  owner: "gateway" | "worker";
  size: number;
  after: BigIntStats;
  identity: string;
  reusable: boolean;
  sha256: string;
  hashMemo?: Map<string, string>;
  onIdentity?: (identity: string, reusable: boolean) => void;
}): Extract<WorkspaceFileSnapshot, { type: "file" }> {
  if (
    params.after.size !== BigInt(params.size) ||
    workspaceStatIdentity(params.owner, params.after) !== params.identity
  ) {
    throw new Error("Gateway workspace file changed while it was being read");
  }
  if (params.reusable) {
    params.hashMemo?.set(params.identity, params.sha256);
  }
  params.onIdentity?.(params.identity, params.reusable);
  return {
    type: "file",
    mode: gitFileMode(Number(params.after.mode & 0o777n)),
    size: params.size,
    sha256: params.sha256,
  };
}

export type WorkerHashAbortState = 0 | 1 | 2;

export async function readWorkspaceFileSnapshotInHashWorker(params: {
  expectedPath: string;
  maxBytes: number | ((openedSize: number) => number);
  root: string;
  owner: "gateway" | "worker";
  startedAtMs: number;
  hashMemo: Map<string, string>;
  chunkBuffer: Buffer;
  getAbortState: () => WorkerHashAbortState;
  onIdentity: (identity: string, reusable: boolean) => void;
  onMemoHit?: () => void;
}): Promise<WorkspaceFileSnapshot | { type: "aborted" }> {
  const checkAbort = (): "continue" | "byteLimit" | "stop" => {
    const state = params.getAbortState();
    if (state === WORKSPACE_HASH_ABORT_BYTE_LIMIT) {
      return "byteLimit";
    }
    if (state !== 0) {
      return "stop";
    }
    return "continue";
  };
  const preOpen = checkAbort();
  if (preOpen !== "continue") {
    return preOpen === "byteLimit" ? { type: "unsupported" } : { type: "aborted" };
  }
  const handle = await fs.open(params.expectedPath, WORKSPACE_FILE_OPEN_FLAGS);
  try {
    const postOpen = checkAbort();
    if (postOpen !== "continue") {
      return postOpen === "byteLimit" ? { type: "unsupported" } : { type: "aborted" };
    }
    const before = fstatSync(handle.fd, { bigint: true });
    const realPath = await resolveOpenedFileRealPathForHandle(handle, params.expectedPath);
    const plan = resolveWorkspaceFileReadPlan({
      before,
      realPath,
      root: params.root,
      maxBytes: params.maxBytes,
      owner: params.owner,
      startedAtMs: params.startedAtMs,
      hashMemo: params.hashMemo,
      needContents: false,
    });
    if (plan.type === "unsupported") {
      return plan;
    }
    let sha256 = plan.cachedSha256;
    let size = Number(before.size);
    if (sha256) {
      params.onMemoHit?.();
    } else {
      const hash = createHash("sha256");
      size = 0;
      for (;;) {
        const loopState = checkAbort();
        if (loopState !== "continue") {
          return loopState === "byteLimit" ? { type: "unsupported" } : { type: "aborted" };
        }
        const bytesRead = readSync(
          handle.fd,
          params.chunkBuffer,
          0,
          params.chunkBuffer.length,
          null,
        );
        if (bytesRead === 0) {
          break;
        }
        size += bytesRead;
        if (size > plan.byteLimit) {
          if (typeof params.maxBytes !== "number") {
            throw new Error("Gateway workspace file changed while it was being read");
          }
          return { type: "unsupported" };
        }
        hash.update(params.chunkBuffer.subarray(0, bytesRead));
      }
      sha256 = hash.digest("hex");
    }
    const after = fstatSync(handle.fd, { bigint: true });
    const postRead = checkAbort();
    if (postRead !== "continue") {
      return postRead === "byteLimit" ? { type: "unsupported" } : { type: "aborted" };
    }
    return finalizeWorkspaceFileSnapshot({
      owner: params.owner,
      size,
      after,
      identity: plan.identity,
      reusable: plan.reusable,
      sha256,
      hashMemo: params.hashMemo,
      onIdentity: params.onIdentity,
    });
  } finally {
    await handle.close();
  }
}
