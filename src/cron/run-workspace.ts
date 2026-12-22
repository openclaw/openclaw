import fs from "node:fs/promises";
import path from "node:path";
import { isPathInside } from "@openclaw/fs-safe/path";
import type { SessionEntry } from "../config/sessions/types.js";
import { isSessionWorkStartInvalidatedError } from "../config/sessions/work-start-error.js";
import { isMissingPathError } from "../infra/errno.js";
import { resolveUserPath } from "../utils.js";
import { CronSessionLifecycleClaimError } from "./run-authority.js";

export type CronWorkspaceLease = { release: () => Promise<void> };

export async function prepareCronSessionWorktree(params: {
  sessionKey: string;
  entry?: SessionEntry;
  workspaceDir: string;
  cwd?: string;
  assertCurrent: () => void;
  signal?: AbortSignal;
}): Promise<{ workspaceDir: string; cwd?: string; lease?: CronWorkspaceLease; notice?: string }> {
  const binding = params.entry?.worktree;
  if (!binding) {
    return { workspaceDir: params.workspaceDir, cwd: params.cwd };
  }
  const { captureOpenClawStateWorkerContext } =
    await import("../state/openclaw-state-worker-context.js");
  const { readRegistryWorktree } = await import("../agents/worktrees/registry-read.js");
  const { acquireWorktreeRunLease } = await import("../agents/worktrees/run-lease.js");
  params.assertCurrent();
  const state = captureOpenClawStateWorkerContext();
  const missing = "Bound automation worktree is missing, retired, or mismatched.";
  const mismatch = "Bound automation workspace does not match its managed worktree.";
  const realpath = async (dir: string, message: string) => {
    try {
      return await fs.realpath(resolveUserPath(dir));
    } catch (error) {
      if (isMissingPathError(error)) {
        throw new Error(message, { cause: error });
      }
      throw error;
    }
  };
  const readBoundWorktree = async () => {
    const record = await readRegistryWorktree(state, binding.id);
    params.assertCurrent();
    if (
      record &&
      (record.id !== binding.id ||
        record.ownerKind !== "session" ||
        record.ownerId !== params.sessionKey ||
        record.branch !== binding.branch ||
        path.resolve(record.repoRoot) !== path.resolve(binding.repoRoot))
    ) {
      throw new CronSessionLifecycleClaimError(params.sessionKey, missing);
    }
    return record;
  };
  const validateWorktree = async () => {
    const record = await readBoundWorktree();
    if (!record || record.removedAt !== undefined) {
      throw new CronSessionLifecycleClaimError(params.sessionKey, missing);
    }
    const root = await realpath(record.path, missing);
    const workspaceDir = await realpath(params.workspaceDir, mismatch);
    const cwd = params.cwd ? await realpath(params.cwd, mismatch) : undefined;
    params.assertCurrent();
    if (!isPathInside(root, workspaceDir) || !isPathInside(root, cwd ?? workspaceDir)) {
      throw new CronSessionLifecycleClaimError(params.sessionKey, mismatch);
    }
    return { workspaceDir, cwd };
  };
  const { resolveSessionWorktree, WORKTREE_RECREATED_NOTICE } =
    await import("../agents/worktrees/session-lifecycle.js");
  await readBoundWorktree();
  const prepared = await resolveSessionWorktree({
    binding,
    label: params.entry?.label ?? params.entry?.displayName,
    sessionKey: params.sessionKey,
    createdAt: params.entry?.createdAt,
    updatedAt: params.entry?.updatedAt,
    assertCurrent: params.assertCurrent,
    turn: true,
    restore: { signal: params.signal },
  }).catch((error: unknown) => {
    if (isSessionWorkStartInvalidatedError(error)) {
      throw new CronSessionLifecycleClaimError(params.sessionKey, error.message);
    }
    throw error;
  });
  const notice = prepared?.recreated ? WORKTREE_RECREATED_NOTICE : undefined;
  await validateWorktree();
  const lease = await acquireWorktreeRunLease(binding.id);
  try {
    return { ...(await validateWorktree()), lease, ...(notice ? { notice } : {}) };
  } catch (error) {
    await lease.release();
    throw error;
  }
}
