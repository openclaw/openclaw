import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Type, type Static } from "typebox";
import {
  GitHubPublicationBodySchema,
  SessionGitHubPullRequestInspectResultSchema,
  type SessionGitHubActionParams,
} from "../../packages/gateway-protocol/src/schema/session-github-publication.js";
import { resolveConfiguredGitHubHost } from "../agents/github-host.js";
import { getGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { parseProjectGitUrl } from "../projects/project-git-url.js";
import { selectStoredProjectRegistry } from "../projects/project-registry.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { roleScopesAllow } from "../shared/operator-scope-compat.js";
import {
  matchesCurrentGitHubPublicationIdentity,
  prepareCurrentGitHubPublicationIdentity,
  prepareGitHubPublicationSession,
} from "./github-publication-availability.js";
import {
  githubPublicationApiArgs,
  runPublicationCommand,
} from "./github-publication-git-transport.js";
import {
  captureGitHubPublicationActionAuthority,
  admitGitHubPublicationRequester,
} from "./github-publication-requester.js";
import { SESSION_WRITE_SCOPE } from "./operator-scopes.js";
import { canRequesterUseProject, projectRequesterForProfile } from "./project-access.js";
import type { GatewayRequestHandlerOptions } from "./server-methods/types.js";

type HandlerOptions = Omit<GatewayRequestHandlerOptions, "params">;

export const GitHubToolCommentParamsSchema = Type.Object(
  {
    action: Type.Literal("create_comment"),
    sessionKey: Type.String({ minLength: 1 }),
    agentId: Type.String({ minLength: 1 }),
    issueNumber: SessionGitHubPullRequestInspectResultSchema.properties.number,
    body: GitHubPublicationBodySchema,
  },
  { additionalProperties: false },
);
export type GitHubToolCommentParams = Static<typeof GitHubToolCommentParamsSchema>;

export async function postSessionGitHubProjectItem(
  options: HandlerOptions & {
    params:
      | Extract<SessionGitHubActionParams, { action: "create_issue" }>
      | GitHubToolCommentParams;
  },
) {
  const { params } = options;
  const isComment = params.action === "create_comment";
  const nothingPosted = isComment ? "Nothing was posted." : "Nothing was filed.";
  const caller = getGatewayToolCallerIdentity();
  if (
    caller &&
    (caller.sessionKey !== params.sessionKey ||
      (params.agentId && normalizeAgentId(params.agentId) !== normalizeAgentId(caller.agentId)))
  ) {
    throw new Error(
      `${isComment ? "Commenting" : "Issue creation"} must use the current conversation.`,
    );
  }
  const getConfig = options.context.getCommittedRuntimeConfig ?? options.context.getRuntimeConfig;
  using selected = await prepareGitHubPublicationSession(params.sessionKey, {
    agentId: caller?.agentId ?? params.agentId,
    cfg: getConfig(),
    fields: [
      "sessionId",
      "lifecycleRevision",
      "archivedAt",
      "projectId",
      "worktree",
      "repositoryWorkspaceId",
    ],
    assertCurrent: () => options.sessionMutationAuthorization?.assertCurrent(),
  });
  const { entry, agentId, canonicalKey } = selected.readCurrent();
  if (entry?.projectId && entry.archivedAt !== undefined) {
    throw new Error(
      "Unarchive this conversation or use another active conversation in the same GitHub project. No worktree is needed.",
    );
  }
  if (!entry?.projectId) {
    const action = isComment ? "Comment" : "File the issue";
    throw new Error(
      `${action} from an active conversation in the intended registered GitHub project. No worktree is needed. ` +
        'If the repository is not registered, ask an administrator (operator.admin) to use Control UI → Sessions → Projects → Register project or run `openclaw gateway call projects.register --params \'{"path":"/absolute/path/on/gateway"}\'`.',
    );
  }
  const admitted = await admitGitHubPublicationRequester(
    {
      agentId,
      sessionKey: canonicalKey,
    },
    { request: options },
  );
  using _ = { [Symbol.dispose]: admitted.release };
  const authority = captureGitHubPublicationActionAuthority(admitted.requester);
  if (
    !roleScopesAllow({
      role: "operator",
      requestedScopes: [SESSION_WRITE_SCOPE],
      allowedScopes: authority.scopes,
    })
  ) {
    throw new Error(
      `${isComment ? "Posting a GitHub comment" : "Filing a GitHub issue"} requires write access to this conversation.`,
    );
  }
  const host = resolveConfiguredGitHubHost(getConfig());
  const unavailable = new Error(
    `This conversation has no registered GitHub repository available to this requester. ${nothingPosted}`,
  );
  const registry = await selectStoredProjectRegistry(entry.projectId);
  const origin = registry?.project.originUrl;
  const target = origin && !URL.parse(origin)?.port && parseProjectGitUrl(origin, host);
  if (!registry || !target) {
    throw unavailable;
  }
  const repository = new URL(target.url).pathname.slice(1, -4);
  const assertSessionCurrent = () => {
    authority.assertCurrent();
    const latest = selected.readCurrent().entry;
    if (!latest || latest.projectId !== entry.projectId || latest.archivedAt !== undefined) {
      throw unavailable;
    }
  };
  const identity = await prepareCurrentGitHubPublicationIdentity(agentId, assertSessionCurrent);
  const assertPublisherCurrent = () => {
    assertSessionCurrent();
    if (
      resolveConfiguredGitHubHost(getConfig()) !== host ||
      (identity.host ?? "github.com") !== host ||
      !matchesCurrentGitHubPublicationIdentity({ agentId, identity })
    ) {
      throw new Error(
        `The selected GitHub account does not match the project's GitHub host. ${nothingPosted}`,
      );
    }
  };
  function recordComment(
    outcome: "not-posted" | "posted" | "rejected" | "unconfirmed",
    url?: string,
  ) {
    if (!isComment) {
      return;
    }
    try {
      createSubsystemLogger("gateway/github-publication").info("GitHub comment", {
        outcome,
        approvalId: null,
        approver: null,
        account: identity.account.login,
        accountId: identity.account.accountId,
        agentId,
        sessionKey: canonicalKey,
        repository,
        issueNumber: params.issueNumber,
        ...(url ? { url } : {}),
      });
    } catch {}
  }
  const unconfirmed = () => {
    recordComment("unconfirmed");
    return new Error(
      isComment
        ? `The GitHub comment is unconfirmed; it may already have been posted. Read https://${host}/${repository}/issues/${params.issueNumber} before posting again.`
        : `GitHub issue creation is unconfirmed. Check https://${host}/${repository}/issues before submitting again.`,
    );
  };
  let dispatched = false;
  const result = await registry
    .withCurrent(async (current) => {
      const project = current.project;
      if (
        !project ||
        project.originUrl !== origin ||
        project.repoRoot !== registry.project.repoRoot ||
        project.source !== registry.project.source ||
        !(await canRequesterUseProject(
          getConfig(),
          project,
          projectRequesterForProfile(
            getConfig(),
            authority.scopes,
            admitted.requester.snapshot.actor.kind === "operator"
              ? admitted.requester.snapshot.actor.profileId
              : undefined,
            admitted.requester.snapshot.openclawIdPrincipal,
          ),
          { fresh: true },
        ))
      ) {
        throw unavailable;
      }
      return await runPublicationCommand(
        [
          ...githubPublicationApiArgs(
            isComment
              ? `repos/${repository}/issues/${params.issueNumber}/comments`
              : `repos/${repository}/issues`,
            "POST",
            host,
          ),
          "--jq",
          isComment
            ? "{id, url: .html_url, body, authorId: .user.id}"
            : "{number, url: .html_url, authorId: .user.id}",
        ],
        {
          env: identity.env,
          input: JSON.stringify(
            isComment ? { body: params.body } : { title: params.title, body: params.body ?? "" },
          ),
          beforeRun: () => {
            current.assertCurrent();
            assertPublisherCurrent();
            dispatched = true;
          },
        },
      );
    })
    .catch((error: unknown) => {
      if (dispatched) {
        throw unconfirmed();
      }
      recordComment("not-posted");
      throw error;
    });
  if (result.code !== 0 || result.error) {
    const status = /\(HTTP (4\d{2})\)/u.exec(result.stderr.toString("utf8"))?.[1];
    if (status && status !== "408" && status !== "499") {
      recordComment("rejected");
      throw new Error(
        isComment
          ? `GitHub rejected the comment (HTTP ${status}). Check that #${params.issueNumber} exists in ${repository} and the selected account can comment there.`
          : `GitHub rejected issue creation (HTTP ${status}). Check that issues are enabled and the selected account can file them.`,
      );
    }
    throw unconfirmed();
  }
  let posted: unknown;
  try {
    posted = JSON.parse(result.stdout.toString("utf8"));
  } catch {
    throw unconfirmed();
  }
  if (
    !isRecord(posted) ||
    posted.authorId !== identity.account.accountId ||
    typeof posted.url !== "string"
  ) {
    throw unconfirmed();
  }
  if (isComment) {
    if (
      typeof posted.id !== "number" ||
      !Number.isSafeInteger(posted.id) ||
      posted.id < 1 ||
      posted.body !== params.body
    ) {
      throw unconfirmed();
    }
    const root = `https://${host}/${repository}/`.toLowerCase();
    const suffix = `/${params.issueNumber}#issuecomment-${posted.id}`;
    const url = posted.url.toLowerCase();
    if (url !== `${root}issues${suffix}` && url !== `${root}pull${suffix}`) {
      throw unconfirmed();
    }
    recordComment("posted", posted.url);
    return { status: "posted" as const, url: posted.url };
  }
  if (
    !Number.isSafeInteger(posted.number) ||
    typeof posted.number !== "number" ||
    posted.number < 1 ||
    posted.url.toLowerCase() !== `https://${host}/${repository}/issues/${posted.number}`
  ) {
    throw unconfirmed();
  }
  return { status: "created" as const, url: posted.url };
}
