import path from "node:path";
import { isPidDefinitelyDead } from "../../shared/pid-alive.js";
import { WorktreeRemovalContentionError } from "./errors.js";
import { commandError, runGit, listGitWorktrees, worktreePathExists } from "./git.js";
import type { ManagedWorktreeRecord } from "./types.js";

const OPENCLAW_LOCK_PATTERN = /^openclaw pid=(\d+)$/;

type LockState =
  | { kind: "none" }
  | { kind: "live"; pid: number }
  | { kind: "dead"; pid: number }
  | { kind: "foreign"; reason: string };

export async function lockState(record: ManagedWorktreeRecord): Promise<LockState> {
  const checkout = path.resolve(record.path);
  // Git writes canonical registrations, with forward slashes on Windows.
  const gitCheckout = path.sep === "\\" ? checkout.replaceAll("\\", "/") : checkout;
  const entry = (await listGitWorktrees(record.repoRoot)).find(
    (candidate) => candidate.path === gitCheckout || candidate.path === checkout,
  );
  return classifyLockReason(entry?.lockedReason);
}

function classifyLockReason(reason: string | undefined): LockState {
  if (reason === undefined) {
    return { kind: "none" };
  }
  const match = OPENCLAW_LOCK_PATTERN.exec(reason);
  if (!match) {
    return { kind: "foreign", reason };
  }
  const pid = Number(match[1]);
  // A cross-user (EPERM) OpenClaw lock is treated as live so a run's checkout is
  // never removed under it; only an ESRCH/zombie owner counts as dead.
  return isPidDefinitelyDead(pid) ? { kind: "dead", pid } : { kind: "live", pid };
}

/** An absent root protects every checkout in this pass. Other Git failures still reach the caller. */
async function readGcRepositoryEntries(root: string) {
  try {
    const entries = await listGitWorktrees(root);
    return new Map(entries.map((entry) => [path.resolve(entry.path), entry]));
  } catch (error) {
    if (await worktreePathExists(root)) {
      throw error;
    }
    return undefined;
  }
}

/** One GC pass may skip these paths; removal still rechecks locks and HEAD under its lease. */
export function createWorktreeGcPrefilter() {
  const repositories = new Map<string, ReturnType<typeof readGcRepositoryEntries>>();
  return async (record: ManagedWorktreeRecord) => {
    const root = path.resolve(record.repoRoot);
    let inventory = repositories.get(root);
    if (!inventory) {
      inventory = readGcRepositoryEntries(root);
      repositories.set(root, inventory);
    }
    const entries = await inventory;
    if (!entries) {
      return "repository root is missing";
    }
    const entry = entries.get(path.resolve(record.path));
    const state = classifyLockReason(entry?.lockedReason);
    if (state.kind === "live" || state.kind === "foreign") {
      return "worktree has a live or foreign lock";
    }
    if (entry?.branch !== undefined && entry.branch !== `refs/heads/${record.branch}`) {
      return "branch-moved";
    }
    return undefined;
  };
}

function heldByThisProcess(state: LockState): boolean {
  return state.kind === "live" && state.pid === process.pid;
}

type LockOptions = Pick<NonNullable<Parameters<typeof runGit>[2]>, "signal" | "beforeRun">;

/** A pending ref owns recovery even after its remover exits or registry activity changes. */
export async function assertManagedWorktreeRemovalComplete(
  record: Pick<ManagedWorktreeRecord, "id" | "repoRoot">,
  options?: LockOptions,
): Promise<void> {
  const pending = await runGit(
    record.repoRoot,
    ["show-ref", "--verify", "--quiet", `refs/openclaw/removals/${record.id}`],
    options,
  );
  options?.signal?.throwIfAborted();
  options?.beforeRun?.();
  if (pending.termination !== "exit" || (pending.code !== 0 && pending.code !== 1)) {
    throw commandError("git show-ref --verify pending removal", pending);
  }
  if (pending.code === 0) {
    throw new WorktreeRemovalContentionError(
      "busy",
      "Worktree removal is incomplete; recover its preserved snapshot before continuing",
    );
  }
}

async function runLock(record: ManagedWorktreeRecord, options?: LockOptions) {
  return await runGit(
    record.repoRoot,
    ["worktree", "lock", "--reason", `openclaw pid=${process.pid}`, record.path],
    options,
  );
}

export async function lockWorktreeForProcess(
  record: ManagedWorktreeRecord,
  options?: LockOptions,
): Promise<boolean> {
  const result = await runLock(record, options);
  if (result.code === 0) {
    return true;
  }
  const state = await lockState(record);
  if (heldByThisProcess(state)) {
    return false;
  }
  // Reclaim dead-pid residue, as remove()/release() do. Concurrent reclaimers can
  // both win this observe-then-unlock race; fixing it requires a guard shared by
  // all three paths (openclaw#114129).
  if (state.kind !== "dead") {
    throw commandError("git worktree lock", result);
  }
  await unlockWorktree(record, options);
  const retry = await runLock(record, options);
  if (retry.code !== 0 && !heldByThisProcess(await lockState(record))) {
    throw commandError("git worktree lock", retry);
  }
  return retry.code === 0;
}

export async function unlockWorktree(
  record: ManagedWorktreeRecord,
  options?: Pick<NonNullable<Parameters<typeof runGit>[2]>, "signal" | "beforeRun">,
): Promise<void> {
  const result = await runGit(record.repoRoot, ["worktree", "unlock", record.path], options);
  if (result.code !== 0) {
    throw commandError("git worktree unlock", result);
  }
}
