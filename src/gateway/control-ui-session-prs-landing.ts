import fs from "node:fs";
import path from "node:path";
import { runGit } from "../agents/worktrees/git.js";
import {
  createGitCommandError,
  GitCommandTimeoutError,
  requireGitCommandOutput,
} from "../infra/git-exec.js";
import type { GitMergedPullHead as MergedPullHead } from "../infra/git-read-operations.js";
import { readGitHead, readGitRefs, resolveGitRefsBase } from "../infra/git-root.js";
import { canReadGitFilesystemRefs } from "../infra/git-worker-context.js";

export function readCheckoutHead(
  root: string,
  preparedHead?: ReturnType<typeof readGitHead>,
): { sha: string; branch?: string | null; refsBase: string } | null {
  if (!canReadGitFilesystemRefs()) {
    return null;
  }
  try {
    const head = preparedHead ?? readGitHead(root, { maxDepth: 1 });
    if (
      !head?.value ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(head.value) ||
      fs.lstatSync(head.headPath).isSymbolicLink()
    ) {
      return null;
    }
    const sha = head.value.toLowerCase();
    const refsBase = head.refsBase ?? resolveGitRefsBase(head.headPath);
    if (
      fs.existsSync(path.join(refsBase, "reftable")) ||
      (head.ref !== null && !head.ref.startsWith("refs/heads/"))
    ) {
      return null;
    }
    const branch = head.ref?.slice("refs/heads/".length) ?? null;
    if (
      branch !== null &&
      /^(?:[A-Z_]+$|(?:refs|bisect|worktree|rewritten|main-worktree|worktrees)\/)/.test(branch)
    ) {
      return null;
    }
    const headAliases = [
      "refs/HEAD",
      "refs/tags/HEAD",
      "refs/heads/HEAD",
      "refs/remotes/HEAD",
      "refs/remotes/HEAD/HEAD",
    ];
    const branchAliases =
      branch === null
        ? []
        : [
            `refs/${branch}`,
            `refs/tags/${branch}`,
            `refs/remotes/${branch}`,
            `refs/remotes/${branch}/HEAD`,
          ];
    const aliases = readGitRefs(refsBase, [...headAliases, ...branchAliases]);
    if (headAliases.some((ref) => aliases.get(ref) !== null)) {
      return null;
    }
    if (branch === null) {
      return { sha, branch, refsBase };
    }
    const ambiguous =
      fs.existsSync(path.join(refsBase, branch)) ||
      branchAliases.some((ref) => aliases.get(ref) !== null);
    return { sha, refsBase, ...(ambiguous ? {} : { branch }) };
  } catch {
    return null;
  }
}

export async function runPullRequestGit(
  cwd: string,
  args: string[],
  options: Parameters<typeof runGit>[2] = {},
) {
  const result = await runGit(cwd, args, {
    ...options,
    env: { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" },
  });
  if (result.termination === "timeout") {
    throw createGitCommandError(`git ${args[0]}`, result);
  }
  return result;
}

export async function gitOutput(
  cwd: string,
  args: string[],
  onUnavailable?: () => void,
): Promise<string | null> {
  const result = await runPullRequestGit(cwd, args);
  if (result.code !== 0 && result.code !== 1) {
    onUnavailable?.();
  }
  return result.code === 0 ? result.stdout.trim() || null : null;
}

export async function readRemoteRevisions(
  root: string,
  refs: string[],
  head: ReturnType<typeof readCheckoutHead>,
): Promise<Map<string, string>> {
  if (head) {
    try {
      const values = readGitRefs(head.refsBase, refs);
      if (
        refs.every((ref) => {
          const value = values.get(ref);
          return (
            !ref.split("/").includes("..") &&
            !fs
              .lstatSync(path.join(head.refsBase, ref), { throwIfNoEntry: false })
              ?.isSymbolicLink() &&
            (value === null ||
              (typeof value === "string" &&
                value.length === head.sha.length &&
                /^[a-f0-9]+$/i.test(value)))
          );
        })
      ) {
        return new Map(
          [...values].flatMap(([ref, value]) => (value ? [[ref, value.toLowerCase()]] : [])),
        );
      }
    } catch {}
  }
  try {
    const result = await runPullRequestGit(
      root,
      ["for-each-ref", "--format=%(refname)%00%(objectname)", "--", ...refs],
      { maxOutputBytes: 16 * 1024, terminateOnOutputLimit: true },
    );
    const output = requireGitCommandOutput("git for-each-ref", result);
    const revisions = new Map<string, string>();
    for (const line of output.trim().split("\n")) {
      const separator = line.indexOf("\0");
      const ref = line.slice(0, separator);
      if (separator > 0 && refs.includes(ref)) {
        revisions.set(ref, line.slice(separator + 1));
      }
    }
    return revisions;
  } catch (error) {
    if (error instanceof GitCommandTimeoutError) {
      throw error;
    }
    const revisions = new Map<string, string>();
    for (const ref of refs) {
      const revision = await gitOutput(root, ["rev-parse", "--verify", "--quiet", ref]);
      if (revision) {
        revisions.set(ref, revision);
      }
    }
    return revisions;
  }
}

export async function isAncestor(
  root: string,
  ancestor: string,
  descendant: string,
  onUnavailable?: () => void,
): Promise<boolean> {
  const result = await runPullRequestGit(root, [
    "merge-base",
    "--is-ancestor",
    ancestor,
    descendant,
  ]);
  if (result.code !== 0 && result.code !== 1) {
    onUnavailable?.();
  }
  return result.code === 0;
}

async function maximalCommit(
  root: string,
  candidates: readonly string[],
  onUnavailable: () => void,
): Promise<string | null> {
  const unique = [...new Set(candidates)];
  const first = unique[0];
  if (first === undefined || unique.length === 1) {
    return first ?? null;
  }
  const second = unique[1];
  if (unique.length === 2 && second !== undefined) {
    return (await isAncestor(root, first, second, onUnavailable)) ? second : first;
  }
  const out = await gitOutput(root, ["merge-base", "--independent", ...unique], onUnavailable);
  if (!out) {
    return first;
  }
  const independent = new Set(
    out
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean),
  );
  const maxima = unique.filter((candidate) => independent.has(candidate));
  for (const candidate of maxima) {
    if (
      candidate === first ||
      maxima.length === 1 ||
      (await isAncestor(root, first, candidate, onUnavailable))
    ) {
      return candidate;
    }
  }
  return maxima[0] ?? first;
}

export async function resolveBranchLanding(
  root: string,
  params: {
    branch: string;
    defaultBranch?: string;
    mergedHeads: readonly MergedPullHead[];
  },
) {
  let complete = true;
  const onUnavailable = () => {
    complete = false;
  };
  const pushedRef = `refs/remotes/origin/${params.branch}`;
  const defaultRef = params.defaultBranch ? `refs/remotes/origin/${params.defaultBranch}` : null;
  const checkoutHead = readCheckoutHead(root);
  const revisions = await readRemoteRevisions(
    root,
    [pushedRef, ...(defaultRef ? [defaultRef] : [])],
    checkoutHead,
  );
  const pushedSha = revisions.get(pushedRef) ?? null;
  const headSha =
    checkoutHead?.sha ?? (await gitOutput(root, ["rev-parse", "--verify", "--quiet", "HEAD"]));
  const defaultSha = defaultRef ? (revisions.get(defaultRef) ?? null) : null;
  const possibleLandings = params.mergedHeads.filter(
    (head) =>
      head.baseRef === params.defaultBranch || Boolean(params.defaultBranch && head.mergeCommitSha),
  );
  const landedHeads: MergedPullHead[] = [];
  for (const head of possibleLandings) {
    if (head.baseRef === params.defaultBranch) {
      landedHeads.push(head);
    } else if (
      defaultSha &&
      head.mergeCommitSha &&
      (await isAncestor(root, head.mergeCommitSha, defaultSha, onUnavailable))
    ) {
      landedHeads.push(head);
    }
  }
  const landedShas = new Set(landedHeads.map((head) => head.sha));
  const mergeBase =
    defaultSha && headSha
      ? defaultSha === headSha
        ? headSha
        : await gitOutput(root, ["merge-base", defaultSha, headSha], onUnavailable)
      : null;
  const baselines: string[] = mergeBase ? [mergeBase] : [];
  if (headSha) {
    for (const merged of landedShas) {
      if (await isAncestor(root, merged, headSha, onUnavailable)) {
        baselines.push(merged);
      } else if (await isAncestor(root, headSha, merged, onUnavailable)) {
        baselines.push(headSha);
      }
    }
  }
  const statsBase = await maximalCommit(root, baselines, onUnavailable);
  let provenNewPushedWork = false;
  if (pushedSha && mergeBase && !landedShas.has(pushedSha.toLowerCase())) {
    provenNewPushedWork = landedHeads.length > 0;
    for (const head of landedHeads) {
      const incorporated =
        (head.mergeCommitSha
          ? await isAncestor(root, head.mergeCommitSha, mergeBase, onUnavailable)
          : false) || (await isAncestor(root, head.sha, mergeBase, onUnavailable));
      if (!incorporated) {
        provenNewPushedWork = false;
        break;
      }
    }
  }
  return {
    complete,
    pushedSha,
    defaultSha,
    statsBase,
    hasLandedPullRequest: landedHeads.length > 0,
    provenNewPushedWork,
  };
}
