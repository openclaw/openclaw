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
import { gitHubPublicationUpdateTargetMatches } from "./github-publication-receipt.js";
import {
  hasGitHubPublicationWorkflowChanges,
  prepareGitHubPublicationWorkflowGuard,
} from "./github-publication-workflows.js";

export type GitHubPublicationTarget = {
  pushRepository: string;
  repository: string;
  branch: string;
  baseBranch: string;
  pushOwner: string;
  githubHost: string;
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

function gitHubPublicationFailureLine(output: string, secrets: readonly string[] = []): string {
  const lines = output
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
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

export async function publishGitHubWorktree(params: {
  row: GitHubPublicationContentRow;
  cwd: string;
  storePath: string;
  readCurrentEntry: () => InternalSessionEntry | undefined;
  identity: PreparedGitHubPublicationIdentity;
  target: GitHubPublicationTarget;
  updateTargetDigest?: string;
  lastPublishedHead?: string | null;
  requesterProfileId?: string;
  participantDisplayName?: string;
  assertWorkflowChangesAllowed: () => void;
  confirmed?: { sourceHeadCommit: string; workspaceTree: string };
  materialized?: { sourceHeadCommit: string; workspaceTree: string };
  assertCurrent?: () => void;
  assertPullRequestReuse?: (url: string) => Promise<void>;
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
  const baseRemote = githubRepositoryUrl(target.repository, target.githubHost);
  const remoteHead = async (remote: string, branch: string) =>
    (
      await run(
        ["git", ...CREDENTIAL_ARGS, "ls-remote", "--refs", "--", remote, `refs/heads/${branch}`],
        "push_rejected",
        { env: transportEnv },
      )
    ).stdout.split(/\s/u, 1)[0] ?? "";

  const findOpenPullRequest = async (owner = target.pushOwner) => {
    const head = encodeURIComponent(`${owner}:${target.branch}`);
    const found = await api(`repos/${target.repository}/pulls?head=${head}&state=open&per_page=1`);
    const first = Array.isArray(found) ? (found[0] as unknown) : undefined;
    return isRecord(first) && typeof first.html_url === "string"
      ? { url: first.html_url, pullRequest: first }
      : undefined;
  };
  let existing = target.pullRequestUrl;
  if (params.updateTargetDigest !== undefined) {
    if (!existing) {
      existing = (await findOpenPullRequest())?.url;
      if (
        !gitHubPublicationUpdateTargetMatches(params.updateTargetDigest, existing) &&
        target.pushOwner.toLowerCase() !== identity.account.login.toLowerCase()
      ) {
        const candidate = await findOpenPullRequest(identity.account.login);
        const pr = candidate?.pullRequest;
        const head = isRecord(pr?.head) ? pr.head : undefined;
        const base = isRecord(pr?.base) ? pr.base : undefined;
        const headRepository = isRecord(head?.repo) ? head.repo : undefined;
        const baseRepository = isRecord(base?.repo) ? base.repo : undefined;
        const owner = isRecord(headRepository?.owner) ? headRepository.owner : undefined;
        const repository = headRepository?.full_name;
        const [repositoryOwner, repositoryName, extra] =
          typeof repository === "string" ? repository.split("/") : [];
        if (
          candidate &&
          gitHubPublicationUpdateTargetMatches(params.updateTargetDigest, candidate.url) &&
          pr?.state === "open" &&
          head?.ref === target.branch &&
          owner?.id === identity.account.accountId &&
          typeof owner.login === "string" &&
          owner.login.toLowerCase() === identity.account.login.toLowerCase() &&
          repositoryOwner?.toLowerCase() === identity.account.login.toLowerCase() &&
          repositoryName &&
          /^[A-Za-z0-9_.-]+$/u.test(repositoryName) &&
          repositoryName !== "." &&
          repositoryName !== ".." &&
          extra === undefined &&
          typeof baseRepository?.full_name === "string" &&
          baseRepository.full_name.toLowerCase() === target.repository.toLowerCase() &&
          typeof base?.ref === "string" &&
          base.ref
        ) {
          target.pushRepository = `${repositoryOwner}/${repositoryName}`;
          target.pushOwner = owner.login;
          target.baseBranch = base.ref;
          existing = candidate.url;
        }
      }
    }
    if (!gitHubPublicationUpdateTargetMatches(params.updateTargetDigest, existing)) {
      throw new GitHubPublicationKnownFailure(
        "The requested PR is not open on this publishing branch. No replacement PR was created.",
        {
          code: "github_rejected",
          nextAction:
            "Check that the PR is open, then use its publishing workspace or continue_pr where available to associate your earlier publication with this session. No replacement PR was created.",
        },
      );
    }
    if (existing && !target.pullRequestUrl) {
      await params.assertPullRequestReuse?.(existing);
    }
  }
  const pushRemote = githubRepositoryUrl(target.pushRepository, target.githubHost);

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
  const published = await remoteHead(pushRemote, target.branch);
  const fastForward =
    Boolean(published) && (await isAncestor(published, snapshot.sourceHeadCommit));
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
  const content = await prepareGitHubPublicationContent({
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
    existingPullRequest: existing,
  });
  const canReuseHead = async () => {
    const raw = await git(["cat-file", "commit", headCommit]);
    const separator = raw.indexOf("\n\n");
    const headers = raw.slice(0, separator);
    if (!params.materialized && headers.includes("\ngpgsig -----BEGIN SSH SIGNATURE-----\n")) {
      if (content.trailers.length === 0) {
        return true;
      }
      const trailers = await git([
        "-c",
        "trailer.separators=:",
        "log",
        "-1",
        "--no-show-signature",
        "--encoding=UTF-8",
        "--format=%(trailers:key=Co-authored-by,valueonly,separator=%x00)",
        headCommit,
      ]);
      const credit = new Set(trailers.split("\0").map((value) => `Co-authored-by: ${value}`));
      if (!content.trailers.every((line) => credit.has(line))) {
        throw new GitHubPublicationKnownFailure(
          published === headCommit
            ? "Add the required contributor trailers in a new signed commit on top of the published head, then retry"
            : "Add the required contributor trailers to the unpublished commit, re-sign it, then retry",
          { code: "identity_changed" },
        );
      }
      return true;
    }
    const matchesMarker = (message: string) => {
      const marker = message.trimEnd().split("\n").at(-1) ?? "";
      return (
        marker.startsWith("OpenClaw-Publication: ") &&
        (content.trailers.length === 0 ||
          hasGitHubPublicationMessageFooter(message, content.trailers, marker) ||
          hasGitHubPublicationMessageFooter(message, [...content.trailers, signoff], marker))
      );
    };
    const message = await git([
      "log",
      "-1",
      "--no-show-signature",
      "--encoding=UTF-8",
      "--format=%B",
      headCommit,
    ]);
    return (
      matchesMarker(message) ||
      (/^encoding /mu.test(headers) && matchesMarker(raw.slice(separator + 2)))
    );
  };
  const commit =
    treeChanged || !(await canReuseHead())
      ? await git(
          [
            "-c",
            "i18n.commitEncoding=UTF-8",
            "commit-tree",
            "--no-gpg-sign",
            snapshot.workspaceTree,
            "-p",
            headCommit,
          ],
          {
            input: content.commitMessage,
            env: {
              GIT_AUTHOR_NAME: login,
              GIT_COMMITTER_NAME: login,
              GIT_AUTHOR_EMAIL: email,
              GIT_COMMITTER_EMAIL: email,
            },
          },
        )
      : headCommit;
  await params.recordHead?.({
    sourceHeadCommit: snapshot.sourceHeadCommit,
    workspaceTree: snapshot.workspaceTree,
    headCommit: commit,
  });
  if (commit !== headCommit) {
    await git(["update-ref", "HEAD", commit, headCommit]);
    await git(["reset", "-q", "--no-refresh"]);
    headCommit = commit;
  }

  if (!existing) {
    existing = (await findOpenPullRequest())?.url;
    if (existing) {
      await params.assertPullRequestReuse?.(existing);
    }
  }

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
    if (pushed.code !== 0 && (await remoteHead(pushRemote, target.branch)) !== headCommit) {
      throw new GitHubPublicationKnownFailure(
        gitHubPublicationFailureLine(pushed.stderr, secrets),
        { code: "push_rejected" },
      );
    }
  }
  await params.recordPush?.(headCommit);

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
    const found = await findOpenPullRequest().catch(() => undefined);
    if (found) {
      return { html_url: found.url };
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
