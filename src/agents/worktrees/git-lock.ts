import { readFile } from "node:fs/promises";
import path from "node:path";
import { isPidDefinitelyDead } from "../../shared/pid-alive.js";
import { WorktreeRemovalContentionError } from "./errors.js";
import { commandError, runGit, listGitWorktrees, worktreePathExists } from "./git.js";
import type { ManagedWorktreeRecord } from "./types.js";

const WORKTREE_LOCK_REASON_PATTERN = /^openclaw pid=(\d+)$/;

type LockState =
  | { kind: "none" }
  | { kind: "live"; pid: number }
  | { kind: "dead"; pid: number }
  | { kind: "foreign"; reason: string };

export async function lockState(record: ManagedWorktreeRecord): Promise<LockState> {
  const checkout = path.resolve(record.path);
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
  const match = WORKTREE_LOCK_REASON_PATTERN.exec(reason);
  if (!match) {
    return { kind: "foreign", reason };
  }
  const pid = Number(match[1]);
  return isPidDefinitelyDead(pid) ? { kind: "dead", pid } : { kind: "live", pid };
}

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
    return undefined;
  };
}

function heldByThisProcess(state: LockState): boolean {
  return state.kind === "live" && state.pid === process.pid;
}

type LockOptions = Pick<NonNullable<Parameters<typeof runGit>[2]>, "signal" | "beforeRun">;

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

type WorktreeLocation = Pick<ManagedWorktreeRecord, "repoRoot" | "path">;
const processLockReason = () => `openclaw pid=${process.pid}`;

async function runLock(record: WorktreeLocation, options?: LockOptions) {
  return await runGit(
    record.repoRoot,
    ["worktree", "lock", "--reason", processLockReason(), record.path],
    options,
  );
}

export async function lockWorktreeForClone(
  record: WorktreeLocation,
  gitDir: string,
  options: LockOptions,
  rollbackGuard: () => void,
) {
  const result = await runLock(record, options);
  if (result.code !== 0) {
    throw commandError("git worktree lock", result);
  }
  return async () => {
    rollbackGuard();
    // A lost registration has no lock to release. Never unlock a replacement owner's checkout.
    if (!(await worktreePathExists(gitDir))) {
      return;
    }
    const reason = await readFile(path.join(gitDir, "locked"), "utf8");
    if (reason.trimEnd() !== processLockReason()) {
      throw new Error("Worktree clone lock changed; preserve the checkout for recovery.");
    }
    await unlockWorktree(record, { beforeRun: rollbackGuard });
  };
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
  record: WorktreeLocation,
  options?: LockOptions,
): Promise<void> {
  const result = await runGit(record.repoRoot, ["worktree", "unlock", record.path], options);
  if (result.code !== 0) {
    throw commandError("git worktree unlock", result);
  }
}
