import fs from "node:fs/promises";
import path from "node:path";
import { ignoreMissingPath } from "../../infra/errno.js";
import { enqueueGitRefMutation, executeGitCommand } from "../../infra/git-exec.js";
import { runTasksWithConcurrency } from "../../utils/run-with-concurrency.js";
import { withWorktreeGitConfig } from "./checkout-git-config.js";
import { commandError, listGitWorktrees, runGit } from "./git.js";

class LocalDefaultBusyError extends Error {}

async function assertWorktreeGitOperationsIdle(
  commonDir: string,
  localRef: string,
  options: NonNullable<Parameters<typeof runGit>[2]>,
): Promise<void> {
  try {
    const worktreesDir = path.join(commonDir, "worktrees");
    const worktrees = await fs
      .readdir(worktreesDir)
      .catch((error: unknown) => ignoreMissingPath(error) ?? []);
    const busy = () =>
      new LocalDefaultBusyError(
        "Local default retained: finish or abort the Git rebase, am, or bisect operation reserving it before advancing it.",
      );
    const primary = await fs.readdir(commonDir);
    if (primary.some((name) => ["rebase-merge", "rebase-apply", "BISECT_LOG"].includes(name))) {
      throw busy();
    }
    const read = (directory: string, file: string) =>
      fs.readFile(path.join(directory, file), "utf8").catch(ignoreMissingPath);
    const rebaseReservations = [
      ["rebase-merge", "rebase-merge/head-name"],
      ["rebase-apply", "rebase-apply/head-name"],
      ["rebase-merge", "rebase-merge/update-refs"],
    ] as const;
    // Git merge does not check linked reservations, even when a rebase reattaches HEAD.
    const checked = await runTasksWithConcurrency({
      limit: 16,
      errorMode: "stop",
      tasks: worktrees.map((name) => async () => {
        options.signal?.throwIfAborted();
        options.beforeRun?.();
        const directory = path.join(worktreesDir, name);
        const names = (await fs.readdir(directory).catch(ignoreMissingPath)) ?? [];
        for (const [state, file] of rebaseReservations) {
          if (
            names.includes(state) &&
            (await read(directory, file))?.trim().split("\n").includes(localRef)
          ) {
            throw busy();
          }
        }
        const bisect = names.includes("BISECT_START")
          ? (await read(directory, "BISECT_START"))?.trim()
          : undefined;
        if (
          (bisect === localRef || bisect === localRef.slice("refs/heads/".length)) &&
          (await read(directory, "BISECT_LOG")) !== undefined
        ) {
          throw busy();
        }
      }),
    });
    if (checked.hasError) {
      throw checked.firstError;
    }
  } catch (error) {
    options.signal?.throwIfAborted();
    options.beforeRun?.();
    if (error instanceof LocalDefaultBusyError) {
      throw error;
    }
    throw new LocalDefaultBusyError(
      "Local default retained: Git worktree operation state could not be checked. Inspect Git worktree metadata before retrying.",
      { cause: error },
    );
  }
}

export async function fastForwardLocalDefault(
  { repoRoot, commonDir }: { repoRoot: string; commonDir: string },
  branch: string,
  commit: string,
  options: NonNullable<Parameters<typeof runGit>[2]>,
): Promise<string | undefined> {
  const localRef = `refs/heads/${branch}`;
  const local = await runGit(repoRoot, ["rev-parse", "--verify", localRef], options);
  if (local.termination !== "exit" || local.code !== 0 || local.stdout.trim() === commit) {
    return undefined;
  }
  const previous = local.stdout.trim();
  const ancestor = await runGit(
    repoRoot,
    ["merge-base", "--is-ancestor", previous, commit],
    options,
  );
  if (ancestor.termination !== "exit" || ancestor.code !== 0) {
    return undefined;
  }
  const primary = await runGit(repoRoot, ["symbolic-ref", "--quiet", "HEAD"], options);
  if (primary.termination !== "exit" || primary.code !== 0 || primary.stdout.trim() !== localRef) {
    return undefined;
  }
  const advanced = await enqueueGitRefMutation(
    repoRoot,
    commonDir,
    () =>
      withWorktreeGitConfig(repoRoot, true, options, async (git) => {
        try {
          const checkouts = (await listGitWorktrees(repoRoot, options)).filter(
            (entry) => entry.branch === localRef,
          );
          const checkout = checkouts[0];
          if (
            !checkout ||
            checkouts.length > 1 ||
            path.resolve(checkout.path) !== path.resolve(repoRoot) ||
            checkout.lockedReason !== undefined
          ) {
            throw new LocalDefaultBusyError();
          }
          const sparse = await runGit(
            repoRoot,
            ["config", "--bool", "core.sparseCheckout"],
            options,
          );
          if (
            sparse.termination !== "exit" ||
            (sparse.code !== 0 && sparse.code !== 1) ||
            sparse.stdout.trim() === "true"
          ) {
            throw new LocalDefaultBusyError();
          }
          const dirty = await git.run(
            repoRoot,
            ["status", "--porcelain", "--untracked-files=all"],
            options,
          );
          if (dirty.termination !== "exit" || dirty.code !== 0 || dirty.stdout.trim()) {
            throw new LocalDefaultBusyError();
          }
          await assertWorktreeGitOperationsIdle(commonDir, localRef, options);
          const current = await runGit(repoRoot, ["symbolic-ref", "--quiet", "HEAD"], options);
          if (
            current.termination !== "exit" ||
            current.code !== 0 ||
            current.stdout.trim() !== localRef
          ) {
            throw new LocalDefaultBusyError();
          }
          // This callback owns the ref queue already. Keep the trusted content
          // configuration without admitting a second, nested merge operation.
          return await git.withContentEnvironment((env) =>
            executeGitCommand(
              repoRoot,
              ["merge", "--ff-only", "--no-edit", "--no-stat", "--no-overwrite-ignore", commit],
              { ...options, env, killProcessTree: true },
            ),
          );
        } catch (error) {
          if (error instanceof LocalDefaultBusyError) {
            return error;
          }
          throw error;
        }
      }),
    options.signal,
  );
  if (advanced instanceof LocalDefaultBusyError) {
    return advanced.message || undefined;
  }
  if (advanced.termination !== "exit" || advanced.code !== 0) {
    return commandError("git fast-forward local default", advanced).message;
  }
  return undefined;
}
