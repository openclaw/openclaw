import { Type } from "typebox";
import {
  GitHubBaseRefreshSchema,
  GitHubPullRequestInspectSchema,
  GitHubPublicationActionSchema,
  GitHubPublicationAddAssigneeSchema,
  GitHubPublicationEditSchema,
  GitHubPublicationEvidenceSchema,
  GitHubPublicationTitleSchema,
  SessionGitHubPullRequestInspectResultSchema,
  SessionGitHubPublishParamsSchema,
} from "../../../packages/gateway-protocol/src/schema/session-github-publication.js";
import { stringEnum } from "../schema/string-enum.js";
import type { AnyAgentTool } from "./common.js";

export const publicationOperatorActions = [
  ...GitHubPublicationActionSchema.properties.action.anyOf.map((action) => action.const),
  GitHubPublicationAddAssigneeSchema.properties.action.const,
];
export const publicationWorkspaceActions = [
  "publish",
  "readiness",
  "inspect_pr",
  "create_issue",
  "create_comment",
  "prepare_pr",
  "refresh_base",
  "edit",
  "ready",
  "request_review",
  "upload_evidence",
];

const commentIssueNumber = Type.Optional(
  SessionGitHubPullRequestInspectResultSchema.properties.number,
);
const assignee = Type.Optional(GitHubPublicationAddAssigneeSchema.properties.assignee);
const publisher = Type.Optional(
  stringEnum(["personal", "shared"], {
    description:
      'Publish only: use personal when asked to publish "as me", with the requesting human\'s connected GitHub account. Prepare title/body for their Publish as me button; publish immediately only if they enabled conversational publishing in My GitHub. If unavailable, report the connection needed; never fall back to shared. Shared explicitly uses shared credentials.',
  }),
);

export const githubPublishToolDefinition = {
  name: "github_publish",
  parameters: Type.Object(
    {
      publishingSessionKey: GitHubPublicationActionSchema.properties.publishingSessionKey,
      ...GitHubBaseRefreshSchema.properties,
      ...GitHubPublicationEditSchema.properties,
      evidence: Type.Optional(GitHubPublicationEvidenceSchema),
      action: Type.Optional(stringEnum(publicationWorkspaceActions)),
      title: Type.Optional(GitHubPublicationTitleSchema),
      body: GitHubPublicationEditSchema.properties.body,
      issueNumber: commentIssueNumber,
      draft: Type.Optional(Type.Boolean()),
      publisher,
      workspacePath: SessionGitHubPublishParamsSchema.properties.workspacePath,
    },
    { additionalProperties: false },
  ),
};

// Tool construction runs every turn; one schema object per availability combination keeps
// identity-keyed schema normalization and prepared-descriptor caches warm.
const githubPublishParameterSchemas = new Map<string, AnyAgentTool["parameters"]>();
export const githubPublicationObservationParameters = Type.Object(
  {
    action: stringEnum(["readiness"]),
    publishingSessionKey: GitHubPublicationActionSchema.properties.publishingSessionKey,
    requestId: GitHubPublicationActionSchema.properties.requestId,
  },
  { additionalProperties: false },
);

/** Reuse the publication schema for the prepared runtime's available actions. */
export function resolveGitHubPublishParameters(params: {
  publicationAvailable: boolean;
  prepareAvailable: boolean;
  refreshBaseAvailable: boolean;
  evidenceAvailable: boolean;
  workspacePreparationAvailable: boolean;
  workspaceActions: readonly string[];
}): AnyAgentTool["parameters"] {
  const { publicationAvailable, refreshBaseAvailable, evidenceAvailable, workspaceActions } =
    params;
  // workspaceActions derives from the availability flags, so they fully key the schema.
  const key = [
    publicationAvailable,
    params.prepareAvailable,
    refreshBaseAvailable,
    evidenceAvailable,
    params.workspacePreparationAvailable,
  ].join(":");
  let schema = githubPublishParameterSchemas.get(key);
  if (!schema) {
    schema = publicationAvailable
      ? Type.Object(
          {
            ...GitHubPublicationActionSchema.properties,
            ...(refreshBaseAvailable ? GitHubBaseRefreshSchema.properties : {}),
            ...GitHubPublicationEditSchema.properties,
            ...(evidenceAvailable
              ? { evidence: Type.Optional(GitHubPublicationEvidenceSchema) }
              : {}),
            action: Type.Optional(
              stringEnum([...new Set([...workspaceActions, ...publicationOperatorActions])]),
            ),
            title: Type.Optional(GitHubPublicationTitleSchema),
            body: GitHubPublicationEditSchema.properties.body,
            issueNumber: commentIssueNumber,
            assignee,
            draft: Type.Optional(Type.Boolean()),
            publisher,
            ...(params.workspacePreparationAvailable
              ? { workspacePath: SessionGitHubPublishParamsSchema.properties.workspacePath }
              : {}),
          },
          { additionalProperties: false },
        )
      : Type.Object(
          {
            ...GitHubPublicationActionSchema.properties,
            pullRequestUrl: Type.Optional(GitHubPullRequestInspectSchema.properties.pullRequestUrl),
            action: stringEnum([
              "readiness",
              "inspect_pr",
              "create_issue",
              "create_comment",
              ...publicationOperatorActions,
            ]),
            title: Type.Optional(GitHubPublicationTitleSchema),
            body: SessionGitHubPublishParamsSchema.properties.body,
            issueNumber: commentIssueNumber,
            assignee,
          },
          { additionalProperties: false },
        );
    githubPublishParameterSchemas.set(key, schema);
  }
  return schema;
}
