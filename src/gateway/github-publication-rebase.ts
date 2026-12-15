import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Type, type Static } from "typebox";
import {
  GitHubPullRequestInspectSchema,
  GitHubPublicationReviewRequestSchema,
  type SessionGitHubPullRequestInspectResult,
} from "../../packages/gateway-protocol/src/schema/session-github-publication.js";
import type { PreparedGitHubPublicationIdentity } from "../agents/github-tool-identity.types.js";
import { redactToolDetail } from "../logging/redact.js";
import {
  githubPublicationApiArgs,
  runPublicationCommand,
} from "./github-publication-git-transport.js";
import { assertExistingPullRequestWriteAccess } from "./github-publication-pr-preflight.js";

export const GitHubToolRebaseParamsSchema = Type.Object(
  {
    sessionKey: Type.String({ minLength: 1 }),
    agentId: Type.Optional(Type.String({ minLength: 1 })),
    action: Type.Literal("rebase"),
    pullRequestUrl: GitHubPullRequestInspectSchema.properties.pullRequestUrl,
    expectedHeadCommit: Type.Optional(
      GitHubPublicationReviewRequestSchema.properties.expectedHeadCommit,
    ),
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
  },
  expectedHeadCommit?: string,
) {
  const { result: pr, details, identity, assertCurrent } = inspected;
  if (
    !pr.head ||
    (expectedHeadCommit !== undefined && pr.head.commit !== expectedHeadCommit) ||
    typeof details.node_id !== "string" ||
    !details.node_id
  ) {
    throw new Error("The PR head changed or is unavailable. Read it again before rebasing.");
  }
  await assertExistingPullRequestWriteAccess({
    pullRequest: pr,
    identity,
    assertCurrent,
    requirePublicRepositories: inspected.requirePublicRepositories,
  });
  if (expectedHeadCommit === undefined) {
    return { status: "inspected", url: pr.url, headCommit: pr.head.commit };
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
