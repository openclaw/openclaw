import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Type, type Static } from "typebox";
import {
  GitHubPullRequestInspectSchema,
  GitHubPublicationReviewRequestSchema,
  type SessionGitHubPullRequestInspectResult,
} from "../../packages/gateway-protocol/src/schema/session-github-publication.js";
import { githubRepositoryUrl } from "../agents/github-host.js";
import type { PreparedGitHubPublicationIdentity } from "../agents/github-tool-identity.types.js";
import { gitNullConfigPath } from "../infra/git-exec.js";
import { withGitObjectStoreTransport } from "../infra/git-object-store-transport.js";
import { redactToolDetail } from "../logging/redact.js";
import { readGitHubPublicationWorktreeOwner } from "./github-publication-availability.js";
import {
  captureGitHubPublicationWorkspaceSnapshot,
  createGitHubPublicationCommandRunner,
  githubPublicationPushArgs,
  githubPublicationApiArgs,
  runPublicationCommand,
} from "./github-publication-git-transport.js";
import { createGitHubPublicationJsonReader } from "./github-publication-json-read.js";
import { assertExistingPullRequestWriteAccess } from "./github-publication-pr-preflight.js";
import type { GitHubPublicationRequesterV2 } from "./github-publication-requester.js";
import type { PublicationSessionIdentity } from "./github-publication-session.types.js";
import { prepareGitHubPublicationTarget } from "./github-publication-target.js";
import {
  assertGitHubPublicationWorkflowChangesAllowed,
  hasGitHubPublicationWorkflowChanges,
  prepareGitHubPublicationWorkflowGuard,
} from "./github-publication-workflows.js";

const optionalCommit = Type.Optional(
  GitHubPublicationReviewRequestSchema.properties.expectedHeadCommit,
);
export const GitHubToolRebaseParamsSchema = Type.Object(
  {
    sessionKey: Type.String({ minLength: 1 }),
    agentId: Type.Optional(Type.String({ minLength: 1 })),
    action: Type.Literal("rebase"),
    pullRequestUrl: GitHubPullRequestInspectSchema.properties.pullRequestUrl,
    expectedBaseCommit: optionalCommit,
    resolvedHeadCommit: optionalCommit,
    expectedHeadCommit: optionalCommit,
  },
  { additionalProperties: false },
);
export type GitHubToolRebaseParams = Static<typeof GitHubToolRebaseParamsSchema>;

export async function requestGitHubBranchRebase(
  inspected: {
    result: SessionGitHubPullRequestInspectResult;
    details: Record<string, unknown>;
    identity: PreparedGitHubPublicationIdentity;
    assertCurrent: () => void;
    requirePublicRepositories: boolean;
    publishedWorktreeId?: string;
  },
  params: GitHubToolRebaseParams,
  session: PublicationSessionIdentity,
  requester: GitHubPublicationRequesterV2,
) {
  const { result: pr, details, identity, assertCurrent } = inspected;
  const { expectedHeadCommit, expectedBaseCommit, resolvedHeadCommit } = params;
  if (
    !pr.head ||
    (expectedHeadCommit !== undefined && pr.head.commit !== expectedHeadCommit) ||
    typeof details.node_id !== "string" ||
    !details.node_id
  ) {
    throw new Error("The PR head changed or is unavailable. Read it again before rebasing.");
  }
  const preflight = () =>
    assertExistingPullRequestWriteAccess({
      pullRequest: pr,
      identity,
      assertCurrent,
      requirePublicRepositories: inspected.requirePublicRepositories,
      rebase: true,
    });
  if (expectedBaseCommit !== undefined || resolvedHeadCommit !== undefined) {
    if (
      !expectedHeadCommit ||
      !expectedBaseCommit ||
      !resolvedHeadCommit ||
      expectedBaseCommit !== pr.base.commit
    ) {
      throw new Error(
        "A resolved rebase needs the observed PR head, current base and tested local commit.",
      );
    }
    using owner = await readGitHubPublicationWorktreeOwner({
      ...session,
      allowExistingPullRequest: true,
    });
    const head = pr.head;
    const binding = owner.loaded.entry.worktree?.githubPullRequest;
    const check = () => {
      assertCurrent();
      const current = owner.assertCurrent().loaded.entry.worktree?.githubPullRequest;
      if (
        current
          ? !binding ||
            current.url !== pr.url ||
            current.host !== pr.host ||
            current.number !== pr.number ||
            current.base.repositoryId !== pr.base.repositoryId ||
            current.base.repository !== pr.base.repository ||
            current.base.branch !== pr.base.branch ||
            current.head.repositoryId !== head.repositoryId ||
            current.head.repository !== head.repository ||
            current.head.branch !== head.branch ||
            current.preparedHeadCommit !== expectedHeadCommit
          : binding || inspected.publishedWorktreeId !== owner.worktree.id
      ) {
        throw new Error("The original PR target changed. Prepare the current PR head again.");
      }
    };
    check();
    const target = await prepareGitHubPublicationTarget({
      worktree: owner.worktree,
      identity,
      pullRequest: binding,
      assertCurrent: check,
    });
    if (
      target.githubHost !== pr.host ||
      target.repository !== pr.base.repository ||
      target.baseBranch !== pr.base.branch ||
      target.pushRepository !== head.repository ||
      target.branch !== head.branch
    ) {
      throw new Error("The managed worktree is not bound to this PR and source branch.");
    }
    const cwd = owner.worktree.path;
    const snapshot = await captureGitHubPublicationWorkspaceSnapshot({ cwd, assertCurrent: check });
    const { require: command, run } = createGitHubPublicationCommandRunner(check);
    if (
      snapshot.sourceHeadCommit !== resolvedHeadCommit ||
      (await run(["git", "diff-index", "--cached", "--quiet", resolvedHeadCommit, "--"], { cwd }))
        .code !== 0
    ) {
      throw new Error("The managed workspace does not match the tested local commit.");
    }
    const localEnv = {
      GIT_CONFIG_GLOBAL: gitNullConfigPath(),
      GIT_CONFIG_SYSTEM: gitNullConfigPath(),
      GIT_NO_LAZY_FETCH: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_DIR: undefined,
      GIT_COMMON_DIR: undefined,
      GIT_WORK_TREE: undefined,
      GIT_OBJECT_DIRECTORY: undefined,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
    };
    await withGitObjectStoreTransport(
      cwd,
      (dir, args) => command(["git", ...args], { cwd: dir, env: localEnv }),
      async (dir, objects) => {
        const env = {
          ...localEnv,
          GIT_DIR: dir,
          GIT_COMMON_DIR: dir,
          GIT_ALTERNATE_OBJECT_DIRECTORIES: objects,
        };
        const options = { cwd: dir, env };
        const git = (args: string[]) =>
          command(["git", "-c", "core.commitGraph=false", ...args], options);
        const tree = await git(["rev-parse", resolvedHeadCommit + "^{tree}"]);
        if (
          tree !== snapshot.workspaceTree ||
          tree === (await git(["rev-parse", expectedBaseCommit + "^{tree}"])) ||
          (await git(["merge-base", expectedBaseCommit, resolvedHeadCommit])) !==
            expectedBaseCommit ||
          (await git([
            "rev-list",
            "--max-count=1",
            "--merges",
            expectedBaseCommit + ".." + resolvedHeadCommit,
          ]))
        ) {
          throw new Error(
            "The tested commit must be a clean, non-empty linear rebase onto the pinned base.",
          );
        }
        const workflows = await prepareGitHubPublicationWorkflowGuard(
          () => assertGitHubPublicationWorkflowChangesAllowed(requester),
          () =>
            hasGitHubPublicationWorkflowChanges({
              cwd: dir,
              comparisonCommit: expectedHeadCommit,
              ancestryCommit: expectedHeadCommit,
              targetCommit: expectedBaseCommit,
              accepted: { sourceCommit: resolvedHeadCommit, tree },
              run: (argv, opts) => run(argv, { ...opts, env }),
            }),
        );
        await preflight();
        workflows();
        const push = await run(
          githubPublicationPushArgs(
            githubRepositoryUrl(head.repository, pr.host),
            resolvedHeadCommit,
            head.branch,
            expectedHeadCommit,
          ),
          { cwd: dir, env: { ...identity.env, ...env } },
        );
        check();
        const read = createGitHubPublicationJsonReader({
          host: pr.host,
          env: identity.env,
          assertCurrent: check,
          requireSuccess: true,
          unavailable: () =>
            new Error("Push outcome unconfirmed; inspect the PR head before retrying."),
        });
        const actual = await read(`repos/${pr.base.repository}/pulls/${pr.number}`);
        if (
          !isRecord(actual) ||
          actual.html_url !== pr.url ||
          actual.state !== "open" ||
          !isRecord(actual.base) ||
          !isRecord(actual.base.repo) ||
          actual.base.repo.id !== pr.base.repositoryId ||
          actual.base.ref !== pr.base.branch ||
          actual.base.sha !== expectedBaseCommit ||
          !isRecord(actual.head) ||
          !isRecord(actual.head.repo) ||
          actual.head.repo.id !== head.repositoryId ||
          actual.head.ref !== head.branch ||
          actual.head.sha !== resolvedHeadCommit
        ) {
          throw new Error(
            push.code !== 0
              ? "Rebase push was not confirmed. Inspect the PR for a changed head or a GitHub refusal before retrying."
              : "Rebase push returned success, but the PR base or head was not confirmed. Inspect it before retrying.",
          );
        }
      },
    );
    return {
      status: "published",
      url: pr.url,
      headCommit: resolvedHeadCommit,
      baseCommit: expectedBaseCommit,
    };
  }
  await preflight();
  if (expectedHeadCommit === undefined) {
    return {
      status: "inspected",
      url: pr.url,
      headCommit: pr.head.commit,
      baseCommit: pr.base.commit,
    };
  }
  const result = await runPublicationCommand(githubPublicationApiArgs("graphql", "POST", pr.host), {
    env: identity.env,
    beforeRun: assertCurrent,
    input: JSON.stringify({
      query:
        "mutation($id: ID!, $head: GitObjectID!) { updatePullRequestBranch(input: {pullRequestId: $id, expectedHeadOid: $head, updateMethod: REBASE}) { pullRequest { id } } }",
      variables: { id: details.node_id, head: expectedHeadCommit },
    }),
  });
  assertCurrent();
  const response: unknown = result.code === 0 ? JSON.parse(result.stdout.toString()) : undefined;
  const data =
    isRecord(response) && !response.errors && isRecord(response.data)
      ? response.data.updatePullRequestBranch
      : undefined;
  if (!isRecord(data) || !isRecord(data.pullRequest) || data.pullRequest.id !== details.node_id) {
    throw new Error(
      `GitHub did not confirm the rebase request. Check the PR before retrying. ${redactToolDetail(result.stderr.toString()).slice(0, 1000)}`.trim(),
    );
  }
  return { status: "requested", url: pr.url };
}
