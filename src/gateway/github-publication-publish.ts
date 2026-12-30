import os from "node:os";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { sanitizeForLog } from "../../packages/terminal-core/src/ansi.js";
import { githubRepositoryUrl } from "../agents/github-host.js";
import type { PreparedGitHubPublicationIdentity } from "../agents/github-tool-identity.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import { isAbortError } from "../infra/abort-signal.js";
import { gitNullConfigPath } from "../infra/git-exec.js";
import { withGitObjectStoreTransport } from "../infra/git-object-store-transport.js";
import { redactToolPayloadText } from "../logging/redact.js";
import { prepareGitHubPublicationContent } from "./github-publication-content.js";
import {
  GitHubPublicationKnownFailure,
  GitHubPublicationRecoveryPendingError,
  GitHubPublicationUnconfirmedError,
  GitHubPublicationWorkspaceChangedError,
  isGitHubPublicationRejection,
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
  head_commit?: string | null;
  base_branch?: string | null;
  repository?: string | null;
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
  materialize?: () => Promise<{ sourceHeadCommit: string; workspaceTree: string }>;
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
    options: {
      cwd?: string;
      env?: NodeJS.ProcessEnv;
      input?: string;
      allowFailure?: boolean;
    } = {},
  ) => {
    const result = await runPublicationCommand(argv, {
      ...(argv[0] === "git" ? { cwd: options.cwd ?? cwd } : {}),
      env: options.env ?? (params.materialize && argv[0] === "git" ? transportEnv : undefined),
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
    const result = await runPublicationCommand(
      githubPublicationApiArgs(endpoint, body === undefined ? "GET" : "POST", target.githubHost),
      { env: identity.env, timeoutMs: NETWORK_TIMEOUT_MS, input: JSON.stringify(body) },
    );
    if (result.code !== 0 || result.error) {
      const stderr = result.stderr.toString("utf8");
      const message = gitHubPublicationFailureLine(stderr, secrets);
      if (isGitHubPublicationRejection(stderr, body === undefined)) {
        throw new GitHubPublicationKnownFailure(message, { code: "github_rejected" });
      }
      throw new Error(message);
    }
    try {
      return JSON.parse(result.stdout.toString("utf8")) as unknown;
    } catch {
      throw new Error("GitHub did not return a readable pull request response.");
    }
  };
  const pushRemote = githubRepositoryUrl(target.pushRepository, target.githubHost);
  const baseRemote = githubRepositoryUrl(target.repository, target.githubHost);
  const remoteHead = async (recovering = Boolean(row.head_commit)) => {
    const result = await run(
      [
        "git",
        ...CREDENTIAL_ARGS,
        "ls-remote",
        "--refs",
        "--",
        pushRemote,
        `refs/heads/${target.branch}`,
      ],
      "push_rejected",
      { env: transportEnv, allowFailure: recovering },
    );
    if (result.code !== 0) {
      throw new GitHubPublicationUnconfirmedError("GitHub branch verification is unavailable.");
    }
    return result.stdout.split(/\s/u, 1)[0] ?? "";
  };
  const verifyRecoveredPullRequest = async (url: string, headCommit: string) => {
    if ((await remoteHead(true)) !== headCommit) {
      throw new GitHubPublicationKnownFailure(
        "The pull request branch moved during publication recovery. Review the current head before retrying",
        { code: "push_rejected" },
      );
    }
    return { url, headCommit };
  };

  const findOpenPullRequest = async (expectedHead?: string) => {
    const headFilter = encodeURIComponent(`${target.pushOwner}:${target.branch}`);
    let url: string;
    try {
      const found = await api(
        `repos/${target.repository}/pulls?head=${headFilter}&state=open&per_page=1`,
      );
      if (Array.isArray(found) && found.length === 0) {
        return undefined;
      }
      const first: unknown = Array.isArray(found) ? found[0] : undefined;
      if (!isRecord(first) || typeof first.html_url !== "string" || !first.html_url) {
        throw new Error("GitHub returned an invalid pull request lookup.");
      }
      if (expectedHead) {
        const { head, base } = first;
        if (!isRecord(head) || !isRecord(head.repo) || !isRecord(base) || !isRecord(base.repo)) {
          throw new Error("GitHub omitted the pull request branches.");
        }
        if (
          head.ref !== target.branch ||
          head.sha !== expectedHead ||
          typeof head.repo.full_name !== "string" ||
          head.repo.full_name.toLowerCase() !== target.pushRepository.toLowerCase() ||
          base.ref !== (row.base_branch ?? target.baseBranch) ||
          typeof base.repo.full_name !== "string" ||
          base.repo.full_name.toLowerCase() !== (row.repository ?? target.repository).toLowerCase()
        ) {
          throw new GitHubPublicationKnownFailure(
            "The pull request head or base changed during publication recovery. Review the pull request before retrying",
            { code: "push_rejected" },
          );
        }
        if (
          first.state === "open" &&
          typeof first.number === "number" &&
          Number.isSafeInteger(first.number) &&
          first.number > 0 &&
          first.html_url ===
            `https://${target.githubHost}/${base.repo.full_name}/pull/${first.number}` &&
          isRecord(first.user) &&
          first.user.id === identity.account.accountId &&
          typeof first.body === "string" &&
          first.body.includes(`<!-- openclaw-publication:${row.request_id} -->`)
        ) {
          return first.html_url;
        }
      }
      url = first.html_url;
    } catch (error) {
      if (
        !expectedHead ||
        isAbortError(error) ||
        error instanceof GitHubPublicationKnownFailure ||
        error instanceof GitHubPublicationRecoveryPendingError
      ) {
        throw error;
      }
      throw new GitHubPublicationUnconfirmedError("GitHub pull request lookup is unavailable.");
    }
    await params.assertPullRequestReuse?.(url);
    return url;
  };
  let existing = target.pullRequestUrl;
  if (params.updateTargetDigest !== undefined) {
    if (!existing) {
      existing = await findOpenPullRequest();
    }
    if (!gitHubPublicationUpdateTargetMatches(params.updateTargetDigest, existing)) {
      throw new GitHubPublicationKnownFailure(
        "The requested PR is not open on this publishing branch. No replacement PR was created.",
        { code: "github_rejected" },
      );
    }
  }

  if (row.head_commit && !existing) {
    existing = await findOpenPullRequest(row.head_commit);
    if (existing) {
      const recovered = await verifyRecoveredPullRequest(existing, row.head_commit);
      await params.recordPush?.(recovered.headCommit);
      return recovered;
    }
  }
  const snapshot = await (params.materialize?.() ??
    captureGitHubPublicationWorkspaceSnapshot({ cwd }));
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
    const fetchBase = (staging?: string, objects?: string) =>
      run(
        [
          "git",
          ...CREDENTIAL_ARGS,
          "fetch",
          "--no-tags",
          "--no-write-fetch-head",
          "--recurse-submodules=no",
          ...(objects ? [`--negotiation-tip=${headCommit}`] : []),
          ...(objects || params.materialize ? ["--filter=blob:none"] : []),
          "--",
          baseRemote,
          `refs/heads/${target.baseBranch}`,
        ],
        "unavailable",
        {
          cwd: staging,
          env: objects ? { ...transportEnv, GIT_OBJECT_DIRECTORY: objects } : transportEnv,
        },
      );
    const partialClone =
      !params.materialize &&
      (await git([
        "config",
        "--type=bool",
        "--default=false",
        "--get",
        "remote.origin.promisor",
      ])) === "true";
    if (partialClone) {
      await withGitObjectStoreTransport(
        cwd,
        async (directory, args) =>
          (await run(["git", ...args], "unavailable", { cwd: directory, env: transportEnv }))
            .stdout,
        fetchBase,
      );
    } else {
      await fetchBase();
    }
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
  const published = await remoteHead();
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
    if (!params.materialize && headers.includes("\ngpgsig -----BEGIN SSH SIGNATURE-----\n")) {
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
    existing = await findOpenPullRequest();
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
    if (pushed.code !== 0 && (await remoteHead(true)) !== headCommit) {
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
  const body = {
    title: content.title,
    body: content.pullRequestBody(),
    head: `${target.pushOwner}:${target.branch}`,
    base: target.baseBranch,
    draft: row.draft !== 0,
  };
  try {
    const created = await api(`repos/${target.repository}/pulls`, body);
    if (!isRecord(created) || typeof created.html_url !== "string" || !created.html_url) {
      throw new Error("GitHub did not return the created pull request.");
    }
    return { url: created.html_url, headCommit };
  } catch (error) {
    if (isAbortError(error) || error instanceof GitHubPublicationRecoveryPendingError) {
      throw error;
    }
    const found = await findOpenPullRequest(headCommit).catch((lookupError: unknown) => {
      throw error instanceof GitHubPublicationKnownFailure ? error : lookupError;
    });
    if (found) {
      return await verifyRecoveredPullRequest(found, headCommit);
    }
    throw error instanceof Error && !(error instanceof GitHubPublicationKnownFailure)
      ? new GitHubPublicationKnownFailure(error.message, { code: "github_rejected" })
      : error;
  }
}
