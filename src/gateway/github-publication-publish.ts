import os from "node:os";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { sanitizeForLog } from "../../packages/terminal-core/src/ansi.js";
import { githubRepositoryUrl } from "../agents/github-host.js";
import type { PreparedGitHubPublicationIdentity } from "../agents/github-tool-identity.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import { gitNullConfigPath } from "../infra/git-exec.js";
import { redactToolPayloadText } from "../logging/redact.js";
import { prepareGitHubPublicationContent } from "./github-publication-content.js";
import {
  GitHubPublicationKnownFailure,
  GitHubPublicationWorkspaceChangedError,
  type GitHubPublicationFailureCode,
} from "./github-publication-failure.js";
import {
  captureGitHubPublicationWorkspaceSnapshot,
  githubPublicationApiArgs,
  hasGitHubPublicationMessageFooter,
  readGitHubPublicationBaseSha,
  runPublicationCommand,
} from "./github-publication-git-transport.js";
import {
  hasGitHubPublicationWorkflowChanges,
  prepareGitHubPublicationWorkflowGuard,
} from "./github-publication-workflows.js";

export type GitHubPublicationTarget = {
  /** Repository that receives the branch: the origin, or the publisher's fork. */
  pushRepository: string;
  /** Repository that owns the pull request. */
  repository: string;
  /** The session's recorded `worktree.branch`; the local branch name is irrelevant. */
  branch: string;
  baseBranch: string;
  pushOwner: string;
  githubHost: string;
  /** A bound PR being continued; publication updates it instead of finding or creating one. */
  pullRequestUrl?: string;
};

type GitHubPublicationContentRow = {
  request_id: string;
  agent_id: string;
  session_id: string;
  session_key: string;
  branch: string;
  title: string | null;
  body: string | null;
  draft: number | null;
  created_at_ms: number;
};

const CREDENTIAL_ARGS = [
  "-c",
  "credential.helper=",
  "-c",
  "credential.helper=!gh auth git-credential",
];
const NETWORK_TIMEOUT_MS = 180_000;

/** The single line a user sees: git's `fatal:`/`error:` line or GitHub's message, secrets removed. */
function gitHubPublicationFailureLine(output: string, secrets: readonly string[] = []): string {
  const lines = output
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  // GitHub's documented rejection (GH006 protected branch, ...) beats git's summary. Other
  // remote hook output stays out: it can carry anything, including secrets.
  const remote = lines.find((line) => /^remote:\s*(?:error:\s*)?GH\d{3}:/u.test(line));
  const rejected = lines.find((line) => /^!\s*\[(?:remote )?rejected\]/u.test(line));
  const fatal = lines.find(
    (line) =>
      /^(?:fatal|error):/u.test(line) && !line.startsWith("error: failed to push some refs"),
  );
  const github = lines.find((line) => /^gh:|\(HTTP \d{3}\)/u.test(line));
  let line = remote ?? rejected ?? fatal ?? github ?? lines[0] ?? "Command failed.";
  for (const secret of secrets) {
    if (secret.length >= 8) {
      line = line.replaceAll(secret, "[redacted]");
    }
  }
  return redactToolPayloadText(
    sanitizeForLog(line).replace(/\b[a-z][a-z\d+.-]*:\/\/\S+/giu, "[redacted URL]"),
  ).slice(0, 500);
}

function tokenSecrets(env: NodeJS.ProcessEnv): string[] {
  return [env.GH_TOKEN, env.GITHUB_TOKEN, env.GH_ENTERPRISE_TOKEN].filter(
    (value): value is string => typeof value === "string",
  );
}

/**
 * Publish a session worktree in one pass: commit what is left, push HEAD to the session branch
 * with a lease, then find or create the pull request. Every step is safe to repeat, so a crash
 * anywhere is recovered by running this again.
 */
export async function publishGitHubWorktree(params: {
  row: GitHubPublicationContentRow;
  cwd: string;
  storePath: string;
  readCurrentEntry: () => InternalSessionEntry | undefined;
  identity: PreparedGitHubPublicationIdentity;
  target: GitHubPublicationTarget;
  /** The head this session last published to the branch; a lease for rewriting its own history. */
  lastPublishedHead?: string | null;
  requesterProfileId?: string;
  participantDisplayName?: string;
  assertWorkflowChangesAllowed: () => void;
  /**
   * Personal confirmation consents to this exact source commit and tree; anything else is
   * refused, except this request's own recorded head when a restart resumes it.
   */
  confirmed?: { sourceHeadCommit: string; workspaceTree: string };
  /**
   * A repository checkpoint already built in a temporary blob-less clone (`cwd`): HEAD is its
   * parent and this tree is its content. Missing objects are fetched on demand as the publisher.
   */
  materialized?: { sourceHeadCommit: string; workspaceTree: string };
  /** Throws once the request was cancelled; checked before each remote write. */
  assertCurrent?: () => void;
  /** Refuses continuing a found PR the requester may not write to. */
  assertPullRequestReuse?: (url: string) => Promise<void>;
  /** Runs once the session branch holds the head, before the pull request step. */
  recordPush?: (headCommit: string) => Promise<unknown>;
  recordHead?: (facts: {
    sourceHeadCommit: string;
    workspaceTree: string;
    headCommit: string;
  }) => Promise<unknown>;
}): Promise<{ url: string; headCommit: string }> {
  const { cwd, identity, target, row } = params;
  const secrets = tokenSecrets(identity.env);
  const transportEnv = {
    ...identity.env,
    GIT_CONFIG_GLOBAL: gitNullConfigPath(),
    GIT_CONFIG_SYSTEM: gitNullConfigPath(),
    GIT_TERMINAL_PROMPT: "0",
  };
  const run = async (
    argv: string[],
    code: GitHubPublicationFailureCode,
    options: { env?: NodeJS.ProcessEnv; input?: string; allowFailure?: boolean } = {},
  ) => {
    const result = await runPublicationCommand(argv, {
      ...(argv[0] === "git" ? { cwd } : {}),
      env: options.env ?? (params.materialized && argv[0] === "git" ? transportEnv : undefined),
      input: options.input,
      timeoutMs: NETWORK_TIMEOUT_MS,
    });
    if ((result.code !== 0 || result.error) && !options.allowFailure) {
      throw new GitHubPublicationKnownFailure(
        gitHubPublicationFailureLine(result.stderr.toString("utf8"), secrets),
        { code },
      );
    }
    return {
      code: result.code,
      stdout: result.stdout.toString("utf8").trim(),
      stderr: result.stderr.toString("utf8"),
    };
  };
  // The workspace's own config (fsmonitor, hooks) must not run commands on the Gateway.
  const git = async (args: string[], options?: Parameters<typeof run>[2]) =>
    (
      await run(
        ["git", "-c", "core.fsmonitor=false", "-c", `core.hooksPath=${os.devNull}`, ...args],
        "unavailable",
        options,
      )
    ).stdout;
  const api = async (endpoint: string, body?: unknown) => {
    const { stdout } = await run(
      githubPublicationApiArgs(endpoint, body === undefined ? "GET" : "POST", target.githubHost),
      "github_rejected",
      { env: identity.env, ...(body === undefined ? {} : { input: JSON.stringify(body) }) },
    );
    return JSON.parse(stdout) as unknown;
  };
  const pushRemote = githubRepositoryUrl(target.pushRepository, target.githubHost);
  const baseRemote = githubRepositoryUrl(target.repository, target.githubHost);
  const remoteHead = async (remote: string, branch: string) =>
    (
      await run(
        ["git", ...CREDENTIAL_ARGS, "ls-remote", "--refs", "--", remote, `refs/heads/${branch}`],
        "push_rejected",
        { env: transportEnv },
      )
    ).stdout.split(/\s/u, 1)[0] ?? "";

  // Step 4: settle the workspace (sandbox writes, admitted paths) and commit what is left.
  const snapshot =
    params.materialized ?? (await captureGitHubPublicationWorkspaceSnapshot({ cwd }));
  const { confirmed } = params;
  if (
    confirmed &&
    (snapshot.workspaceTree !== confirmed.workspaceTree ||
      (snapshot.sourceHeadCommit !== confirmed.sourceHeadCommit &&
        snapshot.sourceHeadCommit !== params.lastPublishedHead))
  ) {
    throw new GitHubPublicationWorkspaceChangedError(
      "The workspace changed after this publication was confirmed. Request publication again",
    );
  }
  let headCommit = snapshot.sourceHeadCommit;
  const baseCommit = await readGitHubPublicationBaseSha(
    runPublicationCommand,
    target.repository,
    target.baseBranch,
    target.githubHost,
    identity.env,
  );
  // A worktree usually already holds its base; fetch it only when it does not.
  const baseIsLocal =
    (
      await run(["git", "cat-file", "-e", `${baseCommit}^{commit}`], "unavailable", {
        allowFailure: true,
      })
    ).code === 0;
  if (!baseIsLocal) {
    await run(
      [
        "git",
        ...CREDENTIAL_ARGS,
        "fetch",
        "--no-tags",
        "--no-write-fetch-head",
        "--recurse-submodules=no",
        ...(params.materialized ? ["--filter=blob:none"] : []),
        "--",
        baseRemote,
        `refs/heads/${target.baseBranch}`,
      ],
      "unavailable",
      { env: transportEnv },
    );
  }
  const isAncestor = async (ancestor: string, descendant: string) =>
    (
      await run(["git", "merge-base", "--is-ancestor", ancestor, descendant], "unavailable", {
        allowFailure: true,
      })
    ).code === 0;
  const treeChanged = (await git(["rev-parse", `${headCommit}^{tree}`])) !== snapshot.workspaceTree;
  if (!treeChanged && !target.pullRequestUrl && (await isAncestor(headCommit, baseCommit))) {
    throw new GitHubPublicationKnownFailure(
      `There are no changes to publish against ${target.baseBranch}.`,
      { code: "no_changes" },
    );
  }
  if (
    (
      await run(["git", "merge-base", baseCommit, headCommit], "unavailable", {
        allowFailure: true,
      })
    ).code !== 0
  ) {
    throw new GitHubPublicationKnownFailure(
      `The workspace has no shared Git history with ${target.baseBranch}.`,
      { code: "workspace_changed" },
    );
  }
  // A fast-forward or this session's own last head is the push lease (step 5); anything else
  // someone pushed makes git refuse with "stale info".
  const published = await remoteHead(pushRemote, target.branch);
  const fastForward =
    Boolean(published) && (await isAncestor(published, snapshot.sourceHeadCommit));
  // Restricted requesters may only carry workflow definitions inherited from the base branch.
  await prepareGitHubPublicationWorkflowGuard(params.assertWorkflowChangesAllowed, async () =>
    hasGitHubPublicationWorkflowChanges({
      cwd,
      comparisonCommit: fastForward
        ? published
        : await git(["merge-base", baseCommit, snapshot.sourceHeadCommit]),
      ancestryCommit: fastForward ? published : snapshot.sourceHeadCommit,
      targetCommit: baseCommit,
      accepted: { sourceCommit: snapshot.sourceHeadCommit, tree: snapshot.workspaceTree },
      run: runPublicationCommand,
    }),
  );
  const { login, accountId } = identity.account;
  const email = `${accountId}+${login}@users.noreply.github.com`;
  const signoff = `Signed-off-by: ${login} <${email}>`;
  // A publication commit ends in a marker, so credit trailers survive even when the agent
  // committed everything itself. With nothing new and HEAD already carrying the current credit
  // (a retry, or a repeat request) there is nothing to commit.
  const headMessage = await git(["log", "-1", "--format=%B", headCommit]);
  const content = await prepareGitHubPublicationContent({
    // The default title names the branch this publication pushes, not the local checkout name.
    row: { ...row, branch: target.branch },
    requesterProfileId: params.requesterProfileId,
    participantDisplayName: params.participantDisplayName,
    storePath: params.storePath,
    accountId,
    host: target.githubHost,
    assertCurrent: () => {},
    readCurrentEntry: params.readCurrentEntry,
    defaultDescription: "Published from an OpenClaw session.",
    emptyMarkerSignoff: treeChanged ? undefined : signoff,
    history: { cwd, base: baseCommit, head: headCommit, run: runPublicationCommand },
    existingPullRequest: target.pullRequestUrl,
  });
  const headMarker = headMessage.trimEnd().split("\n").at(-1) ?? "";
  const headCarriesCredit =
    headMarker.startsWith("OpenClaw-Publication: ") &&
    (content.trailers.length === 0 ||
      hasGitHubPublicationMessageFooter(headMessage, content.trailers, headMarker) ||
      hasGitHubPublicationMessageFooter(headMessage, [...content.trailers, signoff], headMarker));
  const commit =
    treeChanged || !headCarriesCredit
      ? await git(["commit-tree", "--no-gpg-sign", snapshot.workspaceTree, "-p", headCommit], {
          input: content.commitMessage,
          env: {
            GIT_AUTHOR_NAME: login,
            GIT_COMMITTER_NAME: login,
            GIT_AUTHOR_EMAIL: email,
            GIT_COMMITTER_EMAIL: email,
          },
        })
      : headCommit;
  // Record the head before HEAD moves, so a restart recognizes this request's own commit.
  await params.recordHead?.({
    sourceHeadCommit: snapshot.sourceHeadCommit,
    workspaceTree: snapshot.workspaceTree,
    headCommit: commit,
  });
  if (commit !== headCommit) {
    // Moves whatever HEAD names (a renamed branch or a detached HEAD), then syncs the index.
    await git(["update-ref", "HEAD", commit, headCommit]);
    await git(["reset", "-q", "--no-refresh"]);
    headCommit = commit;
  }
  // Read the open PR for this head branch before any write, so a refused reuse writes nothing.
  const findOpenPullRequest = async () => {
    const head = encodeURIComponent(`${target.pushOwner}:${target.branch}`);
    const found = await api(`repos/${target.repository}/pulls?head=${head}&state=open&per_page=1`);
    const first = Array.isArray(found) ? (found[0] as unknown) : undefined;
    return isRecord(first) && typeof first.html_url === "string" ? first.html_url : undefined;
  };
  let existing = target.pullRequestUrl;
  if (!existing) {
    existing = await findOpenPullRequest();
    if (existing) {
      await params.assertPullRequestReuse?.(existing);
    }
  }
  // Step 5: push HEAD to the session branch.

  params.assertCurrent?.();
  if (published !== headCommit) {
    const lease = published && !fastForward ? (params.lastPublishedHead ?? "") : published;
    const pushed = await run(
      [
        "git",
        ...CREDENTIAL_ARGS,
        "-c",
        `core.hooksPath=${os.devNull}`,
        "-c",
        "push.pushOption=",
        "push",
        "--no-signed",
        "--no-follow-tags",
        "--recurse-submodules=no",
        `--force-with-lease=refs/heads/${target.branch}:${lease}`,
        "--",
        pushRemote,
        `${headCommit}:refs/heads/${target.branch}`,
      ],
      "push_rejected",
      { env: transportEnv, allowFailure: true },
    );
    // GitHub may accept the push and lose the response: read the branch once before failing.
    if (pushed.code !== 0 && (await remoteHead(pushRemote, target.branch)) !== headCommit) {
      throw new GitHubPublicationKnownFailure(
        gitHubPublicationFailureLine(pushed.stderr, secrets),
        { code: "push_rejected" },
      );
    }
  }
  await params.recordPush?.(headCommit);

  // Step 6: the head branch is the idempotency key for the pull request.
  if (existing) {
    return { url: existing, headCommit };
  }
  params.assertCurrent?.();
  const created = await api(`repos/${target.repository}/pulls`, {
    title: content.title,
    body: content.pullRequestBody(),
    head: `${target.pushOwner}:${target.branch}`,
    base: target.baseBranch,
    draft: row.draft !== 0,
  }).catch(async (error: unknown) => {
    // GitHub may have created the PR and lost the response: look once before failing.
    const found = await findOpenPullRequest().catch(() => undefined);
    if (found) {
      return { html_url: found };
    }
    throw error;
  });
  if (!isRecord(created) || typeof created.html_url !== "string") {
    throw new GitHubPublicationKnownFailure("GitHub did not return the created pull request.", {
      code: "github_rejected",
    });
  }
  return { url: created.html_url, headCommit };
}
