import { formatErrorMessage } from "../../infra/errors.js";
import { withWorktreeMutationLease } from "./allocation.js";
import { commandError, listGitWorktrees, requireGit, requireGitPath, runGit } from "./git.js";
import { existingLocalWorktreeSourceBacking, readBranchCopies } from "./local-source.js";
import { readPendingWorktrees } from "./pending-slots.js";
import { readRegistryWorktrees } from "./registry-read.js";
import type { ManagedWorktreeRecord } from "./types.js";

function branchCleanupEnvironment() {
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")),
  );
}

export async function hasUnregisteredManagedBranches(
  repoRoot: string,
  records: readonly ManagedWorktreeRecord[],
  beforeRun: () => void,
): Promise<boolean> {
  const owned = new Set(
    records
      .filter((record) => record.repoRoot === repoRoot)
      .map((record) => `refs/heads/${record.branch}`),
  );
  const refs = await requireGit(
    repoRoot,
    ["for-each-ref", "--format=%(refname)", "refs/heads/openclaw/"],
    {
      baseEnv: branchCleanupEnvironment(),
      beforeRun,
    },
  );
  return refs.split("\n").some((ref) => ref !== "" && !owned.has(ref));
}

type WorktreeBranchCleanupResult = {
  repoRoot: string;
  dryRun: boolean;
  branches: {
    branch: string;
    outcome: "would-delete" | "deleted" | "preserved" | "failed";
    reason?: string;
  }[];
};

export async function collectOrphanWorktreeBranches(params: {
  env: NodeJS.ProcessEnv;
  repoRoot: string;
  dryRun?: boolean;
  retiring?: ManagedWorktreeRecord;
  signal?: AbortSignal;
  commitGuard: () => void;
}): Promise<WorktreeBranchCleanupResult> {
  return withWorktreeMutationLease({ ...params, id: `branches:${params.repoRoot}` }, (guard) =>
    collectOrphanBranches({ ...params, ...guard }),
  );
}

async function collectOrphanBranches(
  params: Parameters<typeof collectOrphanWorktreeBranches>[0],
): Promise<WorktreeBranchCleanupResult> {
  const { repoRoot, retiring } = params;
  const options: NonNullable<Parameters<typeof runGit>[2]> = {
    baseEnv: branchCleanupEnvironment(),
    signal: params.signal,
    beforeRun: params.commitGuard,
    killProcessTree: true,
    env: { GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1", GIT_OPTIONAL_LOCKS: "0" },
  };
  const refs = await requireGit(
    repoRoot,
    [
      "for-each-ref",
      "--format=%(refname)%09%(symref)",
      retiring ? `refs/heads/${retiring.branch}` : "refs/heads/openclaw/",
      "refs/openclaw/snapshots/",
      "refs/openclaw/removals/",
      "refs/openclaw/restores/",
    ],
    options,
  );
  const entries = refs
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split("\t"));
  const result: WorktreeBranchCleanupResult = {
    repoRoot,
    dryRun: params.dryRun === true,
    branches: [],
  };
  if (!entries.some(([ref]) => ref!.startsWith("refs/heads/openclaw/"))) {
    return result;
  }
  const [records, pending, worktrees] = await Promise.all([
    readRegistryWorktrees(params.env),
    readPendingWorktrees(params.env),
    listGitWorktrees(repoRoot, options),
  ]);
  params.commitGuard();
  const owners = [...records, ...pending.map(({ record }) => record)].filter(
    (record) => record.repoRoot === repoRoot,
  );
  // Copies of session branches kept in a Gateway-owned backing repository leave with their
  // session's retirement, or stay with the user once changed; never as orphans of this repository.
  const backing = await existingLocalWorktreeSourceBacking(params.env, repoRoot);
  const protectedBranches = new Set([
    ...owners.filter((record) => record.id !== retiring?.id).map((record) => record.branch),
    ...(backing ? (await readBranchCopies(backing)).keys() : []),
  ]);
  const recoveryRefs = new Set(
    owners.flatMap((record) => [
      record.snapshotRef,
      `refs/openclaw/removals/${record.id}`,
      `refs/openclaw/restores/exact-v1/${record.id}`,
    ]),
  );
  const unknownRecovery = entries.find(
    ([ref]) => ref!.startsWith("refs/openclaw/") && !recoveryRefs.has(ref),
  )?.[0];
  const attached = new Set(worktrees.map((entry) => entry.branch));
  const candidates: string[] = [];
  for (const [ref, symbolic] of entries) {
    if (!ref!.startsWith("refs/heads/openclaw/")) {
      continue;
    }
    const branch = ref!.slice("refs/heads/".length);
    if (retiring && branch !== retiring.branch) {
      continue;
    }
    const reason = symbolic
      ? "symbolic branch"
      : attached.has(ref)
        ? "attached worktree"
        : protectedBranches.has(branch)
          ? "registry or pending recovery owner"
          : unknownRecovery
            ? `unregistered recovery ref: ${unknownRecovery}`
            : undefined;
    if (reason) {
      result.branches.push({ branch, outcome: "preserved", reason });
    } else if (params.dryRun) {
      result.branches.push({ branch, outcome: "would-delete" });
    } else {
      candidates.push(branch);
    }
  }
  if (candidates.length > 0) {
    options.refMutationDirectory = await requireGitPath(
      repoRoot,
      ["rev-parse", "--git-common-dir"],
      options,
    );
  }
  for (let offset = 0; offset < candidates.length; offset += 128) {
    const batch = candidates.slice(offset, offset + 128);
    const deleted = await runGit(repoRoot, ["branch", "-D", "--", ...batch], options);
    if (deleted.code === 0) {
      result.branches.push(...batch.map((branch) => ({ branch, outcome: "deleted" as const })));
      continue;
    }
    const remaining = new Set(
      (
        await requireGit(
          repoRoot,
          ["for-each-ref", "--format=%(refname)", ...batch.map((branch) => `refs/heads/${branch}`)],
          options,
        )
      ).split("\n"),
    );
    const reason = formatErrorMessage(commandError("git branch -D", deleted));
    for (const branch of batch) {
      result.branches.push(
        remaining.has(`refs/heads/${branch}`)
          ? { branch, outcome: "failed", reason }
          : { branch, outcome: "deleted" },
      );
    }
  }
  return result;
}
