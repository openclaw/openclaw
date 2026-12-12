import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { normalizeGitPathForFilesystem } from "../../infra/git-exec.js";
import { withGitProcessOperation } from "../../process/spawn-diagnostics.js";
import { WorktreeRepositoryError } from "./errors.js";
import { commandError, insideGitCheckout, resolveGitRepositoryPaths, runGit } from "./git.js";
import { timeWorktreePreparationPhase } from "./preparation-timing.js";
import type { ManagedWorktreeSource } from "./types.js";

export async function resolveCheckoutRootFromRealPath(
  requested: string,
  requestedLabel: string,
): Promise<{ root: string }> {
  const rootResult = await runGit(requested, [
    "rev-parse",
    "--show-toplevel",
    "--verify",
    "HEAD^{commit}",
  ]);
  if (rootResult.code !== 0) {
    if (rootResult.termination === "exit" && rootResult.stdout.trim()) {
      const head = await runGit(requested, ["symbolic-ref", "--quiet", "HEAD"]);
      const ref = head.stdout.trim();
      if (
        head.termination === "exit" &&
        head.code === 0 &&
        !head.stderr.trim() &&
        ref.startsWith("refs/heads/")
      ) {
        const target = await runGit(requested, ["show-ref", "--verify", "--quiet", ref]);
        if (target.termination === "exit" && target.code === 1 && !target.stderr.trim()) {
          throw new WorktreeRepositoryError(
            `git checkout has no commits: ${requestedLabel}. Create an initial commit, then retry.`,
            { reason: "unborn" },
          );
        }
      }
    }
    if (await insideGitCheckout(requested)) {
      throw new Error(
        `Git metadata is unavailable for ${requested}; checkout preserved. Restore the original repository metadata, then use git worktree repair from that repository. Do not recreate its index or delete the checkout to bypass recovery.`,
      );
    }
    throw new WorktreeRepositoryError(`not a git checkout: ${requestedLabel}`);
  }
  const output = rootResult.stdout.replace(/\n$/, "");
  const separator = output.lastIndexOf("\n");
  const root = separator < 0 ? "" : output.slice(0, separator);
  if (!root) {
    throw new WorktreeRepositoryError(`not a git checkout: ${requestedLabel}`);
  }
  return {
    root: await fs.realpath(normalizeGitPathForFilesystem(root)),
  };
}

export type ResolvedRepository = {
  repoRoot: string;
  sourceRoot: string;
  commonDir: string;
  originUrl: string;
  fingerprint: string;
};

async function resolveRepositoryPathsFromRealPath(requested: string, requestedLabel: string) {
  const { root: sourceRoot } = await resolveCheckoutRootFromRealPath(requested, requestedLabel);
  return { sourceRoot, ...(await resolveGitRepositoryPaths(sourceRoot)) };
}

async function readRepositoryIdentity(
  sourceRoot: string,
  { canonicalRoot, commonDir }: Awaited<ReturnType<typeof resolveGitRepositoryPaths>>,
): Promise<ResolvedRepository> {
  const origin = await runGit(canonicalRoot, ["config", "--get", "remote.origin.url"]);
  if (origin.termination !== "exit" || (origin.code !== 0 && origin.code !== 1)) {
    throw commandError("git config --get remote.origin.url", origin);
  }
  const originUrl = origin.code === 0 ? origin.stdout.trim() : "";
  const fingerprint = createHash("sha256")
    .update(`${commonDir}\n${originUrl}`)
    .digest("hex")
    .slice(0, 16);
  return { repoRoot: canonicalRoot, sourceRoot, commonDir, originUrl, fingerprint };
}

export async function resolveRepositoryFromRealPath(
  requested: string,
  requestedLabel: string,
): Promise<ResolvedRepository> {
  return withGitProcessOperation(
    "repository.identities",
    async () => {
      const { sourceRoot, ...paths } = await resolveRepositoryPathsFromRealPath(
        requested,
        requestedLabel,
      );
      return readRepositoryIdentity(sourceRoot, paths);
    },
    "default",
  );
}

async function withRepositoryRealPath<T>(
  repoRoot: string,
  read: (requested: string, requestedLabel: string) => Promise<T>,
): Promise<T> {
  return await timeWorktreePreparationPhase("repository", async () => {
    const requested = await fs.realpath(repoRoot).catch(() => {
      throw new Error(`repository does not exist: ${repoRoot}`);
    });
    return await read(requested, repoRoot);
  });
}

export async function resolveRepository(
  repoRoot: string,
  source?: ManagedWorktreeSource,
): Promise<ResolvedRepository> {
  return applySourceIdentity(
    await withRepositoryRealPath(repoRoot, resolveRepositoryFromRealPath),
    source,
  );
}

function applySourceIdentity(
  repository: ResolvedRepository,
  source?: ManagedWorktreeSource,
): ResolvedRepository {
  if (!source) {
    return repository;
  }
  if (repository.repoRoot !== source.storagePath) {
    throw new WorktreeRepositoryError("Captured Git source has changed");
  }
  return { ...repository, originUrl: source.originUrl, fingerprint: source.repoFingerprint };
}

/** A linked checkout can record a bare primary repository as its canonical root. */
export async function resolveRegisteredRepository(
  repoRoot: string,
  source?: ManagedWorktreeSource,
): Promise<ResolvedRepository> {
  return applySourceIdentity(
    await withGitProcessOperation(
      "repository.identities",
      () =>
        withRepositoryRealPath(repoRoot, async (requested, label) => {
          const paths = await resolveGitRepositoryPaths(requested);
          const sourceRoot =
            paths.commonDir === requested && paths.canonicalRoot === requested
              ? requested
              : (await resolveCheckoutRootFromRealPath(requested, label)).root;
          return readRepositoryIdentity(sourceRoot, paths);
        }),
      "default",
    ),
    source,
  );
}

export function resolveRepositoryPaths(repoRoot: string) {
  return withGitProcessOperation(
    "repository.identities",
    () => withRepositoryRealPath(repoRoot, resolveRepositoryPathsFromRealPath),
    "default",
  );
}

export async function resolveRepositoryIdentity(repoRoot: string) {
  const resolved = await resolveRepository(repoRoot);
  return {
    checkoutRoot: resolved.sourceRoot,
    repoRoot: resolved.repoRoot,
    originUrl: resolved.originUrl,
    fingerprint: resolved.fingerprint,
  };
}
