import { resolveGitHubHost } from "../agents/github-host-runtime.js";
import type { PreparedGitHubPublicationIdentity } from "../agents/github-tool-identity.js";
import type { SessionEntry, SessionGitHubPullRequestBinding } from "../config/sessions/types.js";
import {
  prepareGitHubPublicationRepositoryIdentity,
  type readGitHubPublicationWorktreeOwner,
} from "./github-publication-availability.js";
import {
  GitHubPublicationKnownFailure,
  GitHubPublicationWorkspaceChangedError,
} from "./github-publication-failure.js";
import { requirePublicationCommand } from "./github-publication-git-transport.js";
import type { GitHubPublicationTarget } from "./github-publication-publish.js";
import {
  gitHubBranchPresence,
  resolveRecordedPublicationBaseBranch,
} from "./github-publication-recorded-base.js";
import { parseGitHubRemoteUrl } from "./github-remote.js";
import { resolveGitHubRepositoryTarget } from "./github-repository-target.js";
import { readableFirstPublicationBranch } from "./session-worktree-binding.js";

/** Resolve the authoritative Git remote and GitHub PR parent with the selected publisher. */
export async function prepareGitHubPublicationTarget(params: {
  worktree: Awaited<ReturnType<typeof readGitHubPublicationWorktreeOwner>>["worktree"];
  identity: PreparedGitHubPublicationIdentity;
  pullRequest?: SessionGitHubPullRequestBinding;
  /** A publishing session; its first publication may replace a generated fallback branch. */
  entry?: SessionEntry;
  assertCurrent?: () => void;
}): Promise<GitHubPublicationTarget> {
  const { worktree } = params;
  const githubHost = params.identity.host ?? resolveGitHubHost();
  const repositoryIdentity = await prepareGitHubPublicationRepositoryIdentity({
    worktree,
    assertCurrent: params.assertCurrent ?? (() => {}),
  });
  if (params.pullRequest) {
    const pr = params.pullRequest;
    if (pr.host !== githubHost) {
      throw new GitHubPublicationWorkspaceChangedError(
        `The pull request is on ${pr.host}, but the publisher account is on ${githubHost}`,
      );
    }
    return {
      pushRepository: pr.head.repository,
      repository: pr.base.repository,
      branch: pr.head.branch,
      baseBranch: pr.base.branch,
      pushOwner: pr.head.repository.split("/")[0]!,
      githubHost,
    };
  }
  const remote = parseGitHubRemoteUrl(repositoryIdentity.originUrl, githubHost);
  if (
    !remote ||
    !/^[A-Za-z0-9_.-]+$/u.test(remote.owner) ||
    !/^[A-Za-z0-9_.-]+$/u.test(remote.repo)
  ) {
    throw new GitHubPublicationKnownFailure("The worktree's origin is not a GitHub repository", {
      code: "not_github",
    });
  }
  const pushRepository = `${remote.owner}/${remote.repo}`;
  // Publication pushes HEAD's commit to the recorded session branch; the local name may differ.
  let branch = worktree.branch;
  const readable = readableFirstPublicationBranch(worktree, params.entry);
  if (
    readable &&
    (await gitHubBranchPresence({
      repository: pushRepository,
      host: githubHost,
      env: params.identity.env,
    })(branch)) === false
  ) {
    branch = readable;
  }
  const raw = await requirePublicationCommand(
    [
      "gh",
      "api",
      "--hostname",
      githubHost,
      `repos/${pushRepository}`,
      "--jq",
      "{fork, default_branch, parent: {name: .parent.name, default_branch: .parent.default_branch, owner: {login: .parent.owner.login}}}",
    ],
    { env: params.identity.env },
  );
  const value: unknown = JSON.parse(raw);
  const target = resolveGitHubRepositoryTarget(value, remote);
  if (!target) {
    throw new Error("GitHub repository response omitted its publication target.");
  }
  const repository = `${target.pullRequest.owner}/${target.pullRequest.repo}`;
  let baseBranch = target.fork
    ? target.pullRequest.defaultBranch
    : await resolveRecordedPublicationBaseBranch({
        cwd: worktree.path,
        baseRef: worktree.baseRef,
        defaultBranch: target.pullRequest.defaultBranch,
        remoteBranchExists: gitHubBranchPresence({
          repository,
          host: githubHost,
          env: params.identity.env,
        }),
      });
  if (!target.fork && branch === baseBranch) {
    throw new GitHubPublicationWorkspaceChangedError(
      `The session branch ${branch} is the pull request base`,
    );
  }
  // An open PR for this head branch keeps its current base, including after a retarget.
  const open: unknown = JSON.parse(
    await requirePublicationCommand(
      [
        "gh",
        "api",
        "--hostname",
        githubHost,
        `repos/${repository}/pulls?head=${encodeURIComponent(`${target.push.owner}:${branch}`)}&state=open&per_page=1`,
      ],
      { env: params.identity.env },
    ),
  );
  // SAFETY: optional chaining plus the typeof check below tolerate any GitHub response shape.
  const openPull = (Array.isArray(open) ? open[0] : undefined) as
    | { base?: { ref?: unknown } }
    | undefined;
  const openBase = openPull?.base?.ref;
  if (typeof openBase === "string" && openBase) {
    baseBranch = openBase;
  }
  return {
    pushRepository,
    repository,
    branch,
    baseBranch,
    pushOwner: target.push.owner,
    githubHost,
  };
}
