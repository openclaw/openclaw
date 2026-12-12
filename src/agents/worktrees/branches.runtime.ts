import fs from "node:fs/promises";
import path from "node:path";
import { readGitHead, resolveGitRefsBase } from "../../infra/git-root.js";
import { WorktreeRepositoryError } from "./errors.js";
import { findGitCheckoutRoot, runGit, type GitResult } from "./git.js";
import { resolveCheckoutRootFromRealPath } from "./repository-paths.js";
import type { ManagedWorktreeBranch, ManagedWorktreeBranchesResult } from "./types.js";

const BRANCH_SUGGESTIONS_PER_KIND = 100;
// Names keep their 256 KiB budget; each row's NUL and Unix commit time add at most 12 bytes.
const BRANCH_INVENTORY_MAX_OUTPUT_BYTES = 256 * 1024 + BRANCH_SUGGESTIONS_PER_KIND * 12;

type RepositoryBranchRef = {
  ref: string;
  branchName: string;
  committedAt: number;
  branch: ManagedWorktreeBranch;
};

export type RepositoryBranchCommand = (
  args: string[],
  options: { timeoutMs: number; maxOutputBytes?: number },
) => Promise<Pick<GitResult, "code" | "stdout" | "termination" | "stdoutTruncatedBytes">>;

async function listRepositoryBranchRefs(
  run: RepositoryBranchCommand,
  patterns: string[],
  count: number,
): Promise<RepositoryBranchRef[]> {
  const result = await run(
    [
      "--no-optional-locks",
      "-c",
      "core.warnAmbiguousRefs=true",
      "for-each-ref",
      `--count=${count}`,
      // Recent work is what people branch from; the bound keeps those refs, not the alphabet's head.
      "--sort=-committerdate",
      "--format=%(refname)%00%(refname:short)%00%(committerdate:unix)",
      ...patterns,
    ],
    {
      timeoutMs: 1_500,
      maxOutputBytes: BRANCH_INVENTORY_MAX_OUTPUT_BYTES,
    },
  );
  if (result.code !== 0 || result.termination !== "exit" || result.stdoutTruncatedBytes) {
    throw new Error("Git branch inventory is unavailable");
  }
  const output = result.stdout;
  const branches: RepositoryBranchRef[] = [];
  for (const line of output.trim().split("\n")) {
    const [ref, name, date] = line.split("\0");
    if (!ref || !name) {
      continue;
    }
    const committedAt = Number(date) || 0;
    if (ref.startsWith("refs/heads/")) {
      branches.push({
        ref,
        branchName: ref.slice("refs/heads/".length),
        committedAt,
        branch: { name, kind: "local" },
      });
    } else if (ref.startsWith("refs/remotes/")) {
      const remoteRef = ref.slice("refs/remotes/".length);
      const slash = remoteRef.indexOf("/");
      const branchName = slash > 0 ? remoteRef.slice(slash + 1) : "";
      branches.push({ ref, branchName, committedAt, branch: { name, kind: "remote" } });
    }
  }
  return branches;
}

export async function readRepositoryBranches(
  repoRoot: string,
  options: { includeRepositoryStatus?: boolean } = {},
): Promise<ManagedWorktreeBranchesResult> {
  let sourceRoot: string;
  let requested: string;
  try {
    requested = await fs.realpath(repoRoot).catch(() => {
      throw new Error(`repository does not exist: ${repoRoot}`);
    });
    if (options.includeRepositoryStatus && !(await fs.stat(requested)).isDirectory()) {
      return { branches: [], repositoryStatus: "unavailable" };
    }
    const candidate = await findGitCheckoutRoot(requested);
    if (options.includeRepositoryStatus && !candidate) {
      return { branches: [], repositoryStatus: "not_git" };
    }
    const admitted = await resolveCheckoutRootFromRealPath(requested, repoRoot);
    sourceRoot = admitted.root;
  } catch (error) {
    if (options.includeRepositoryStatus) {
      // An unborn checkout supports direct sessions, but has no worktree base yet.
      if (error instanceof WorktreeRepositoryError && error.reason === "unborn") {
        return { branches: [], repositoryStatus: "not_git" };
      }
      return { branches: [], repositoryStatus: "unavailable" };
    }
    throw error;
  }
  return readRepositoryBranchInventory(
    (args, commandOptions) => runGit(sourceRoot, args, commandOptions),
    options,
  );
}

export async function readRepositoryBranchInventory(
  run: RepositoryBranchCommand,
  options: { includeRepositoryStatus?: boolean } = {},
): Promise<ManagedWorktreeBranchesResult> {
  const branches = new Map<string, RepositoryBranchRef>();
  let branchesUnavailable = false;
  for (const prefix of ["refs/remotes/", "refs/heads/"]) {
    try {
      const entries = await listRepositoryBranchRefs(run, [prefix], BRANCH_SUGGESTIONS_PER_KIND);
      for (const entry of entries) {
        if (!entry.branchName) {
          continue;
        }
        // Keep one suggestion per short name: local branches win, then origin.
        if (
          entry.branch.kind === "remote" &&
          (entry.branchName === "HEAD" ||
            branches.get(entry.branchName)?.ref.startsWith("refs/remotes/origin/"))
        ) {
          continue;
        }
        branches.set(entry.branchName, entry);
      }
    } catch {
      branchesUnavailable = true;
    }
  }
  const remoteHead = await run(["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], {
    timeoutMs: 1_500,
  });
  const defaultRef = remoteHead.code === 0 ? remoteHead.stdout.trim() : undefined;
  const head = await run(["symbolic-ref", "--quiet", "HEAD"], { timeoutMs: 1_500 });
  const headRef = head.code === 0 ? head.stdout.trim() : undefined;
  branchesUnavailable ||= remoteHead.termination !== "exit" || head.termination !== "exit";
  const resolveBranch = async (ref: string | undefined) => {
    if (!ref) {
      return undefined;
    }
    const known = [...branches.values()].find((entry) => entry.ref === ref);
    if (known) {
      return known?.branchName && (known.branch.kind !== "remote" || known.branchName !== "HEAD")
        ? known
        : undefined;
    }
    try {
      // Patterns can match descendants; only the exact priority ref is eligible.
      return (await listRepositoryBranchRefs(run, [ref], 1)).find(
        (entry) =>
          entry.ref === ref &&
          entry.branchName &&
          (entry.branch.kind !== "remote" || entry.branchName !== "HEAD"),
      );
    } catch {
      branchesUnavailable = true;
      return undefined;
    }
  };
  const localDefaultRef = defaultRef?.startsWith("refs/remotes/origin/")
    ? `refs/heads/${defaultRef.slice("refs/remotes/origin/".length)}`
    : undefined;
  // Priority refs must survive the inventory bound and use the same disambiguation.
  const defaultEntry = (await resolveBranch(localDefaultRef)) ?? (await resolveBranch(defaultRef));
  const headEntry = headRef === defaultEntry?.ref ? defaultEntry : await resolveBranch(headRef);
  for (const entry of [defaultEntry, headEntry]) {
    if (entry) {
      branches.set(entry.branchName, entry);
    }
  }
  const rank = (entry: RepositoryBranchRef) =>
    entry.ref === defaultEntry?.ref ? 0 : entry.ref === headEntry?.ref ? 1 : 2;
  const result: ManagedWorktreeBranchesResult = {
    branches: [...branches.values()]
      .toSorted(
        (a, b) =>
          rank(a) - rank(b) ||
          b.committedAt - a.committedAt ||
          a.branch.name.localeCompare(b.branch.name),
      )
      .map((entry) => entry.branch),
    ...(defaultEntry ? { defaultBranch: defaultEntry.branch.name } : {}),
    ...(headEntry ? { headBranch: headEntry.branch.name } : {}),
    ...(branchesUnavailable ? { branchesUnavailable: true } : {}),
  };
  return {
    ...result,
    ...(options.includeRepositoryStatus ? { repositoryStatus: "git" } : {}),
  };
}

/** Worker-only observation paths keep ref watching independent of checkout/object inventories. */
export async function readRepositoryBranchSnapshot(
  repoRoot: string,
  options: { includeRepositoryStatus?: boolean } = {},
) {
  const result = await readRepositoryBranches(repoRoot, options);
  try {
    const head = readGitHead(repoRoot);
    if (head) {
      const gitDir = path.dirname(head.headPath);
      const root = (await findGitCheckoutRoot(repoRoot)) ?? repoRoot;
      return {
        ...result,
        observation: { root, gitDir, commonDir: resolveGitRefsBase(head.headPath) },
      };
    }
  } catch {
    // Unavailable metadata is already represented by the discovery result.
  }
  return result;
}
