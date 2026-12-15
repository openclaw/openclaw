import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type {
  SessionGitHubActionParams,
  SessionGitHubActionResult,
} from "../../packages/gateway-protocol/src/schema/session-github-publication.js";
import { prepareGitCoauthorAttribution } from "../agents/git-coauthor-attribution.js";
import { getGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import { redactToolDetail } from "../logging/redact.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { preparePublishingSession, pullRequestState } from "./github-publication-action-target.js";
import {
  assertExpectedSharedGitHubPublisher,
  currentGitHubPublicationConfig,
} from "./github-publication-availability.js";
import { uploadGitHubPublicationEvidence } from "./github-publication-evidence.js";
import {
  githubPublicationApiArgs,
  runPublicationCommand,
} from "./github-publication-git-transport.js";
import { inspectOwnGitHubPullRequest } from "./github-publication-inspect.js";
import { assertExistingPullRequestWriteAccess } from "./github-publication-pr-preflight.js";
import {
  captureGitHubPublicationActionAuthority,
  admitGitHubPublicationRequester,
} from "./github-publication-requester.js";
import { prepareSelectedGitHubPullRequestReader } from "./github-publication-selected-read.js";
import { OperatorRefusalError } from "./operator-refusal.js";
import type { GatewayRequestHandlerOptions } from "./server-methods/types.js";

type Options = Omit<GatewayRequestHandlerOptions, "params"> & {
  params: Exclude<
    SessionGitHubActionParams,
    { action: "refresh_base" | "inspect_pr" | "prepare_pr" | "create_issue" }
  >;
};
const COAUTHOR_TRAILER = /^Co-authored-by:\s*([^<>\r\n]+?)\s*<([^<>\s]+@[^<>\s]+)>$/iu;
const GITHUB_APP_BOT_EMAIL = /^(?:\d+\+)?[^@\s]*\[bot\]@users\.noreply\.github\.com$/iu;

const TRAILER_LINE = /^[A-Za-z0-9-]+:[ \t]/u;
// GitHub's pull request commits API returns at most 250 commits.
const PULL_REQUEST_COMMIT_LIMIT = 250;
const PULL_REQUEST_COMMITS_JQ =
  ".[] | {type: .author.type, id: .author.id, name: .commit.author.name, email: .commit.author.email, message: .commit.message} | tojson";

/**
 * Human commit authors and terminal Co-authored-by trailers, minus bots and the publisher.
 * Input is one compact commit per line from PULL_REQUEST_COMMITS_JQ.
 */
function sourceCommitCredit(
  lines: string,
  publisher: { accountId: number; login: string },
): string[] {
  const commits = lines
    .split("\n")
    .filter(Boolean)
    .map((line): unknown => JSON.parse(line));
  if (commits.length >= PULL_REQUEST_COMMIT_LIMIT) {
    throw new Error(
      `GitHub lists only the first ${PULL_REQUEST_COMMIT_LIMIT} PR commits, so contributor credit cannot be verified; land this PR with a reviewed squash message instead.`,
    );
  }
  const publisherEmail =
    `${publisher.accountId}+${publisher.login}@users.noreply.github.com`.toLowerCase();
  const human = (email: string) =>
    !GITHUB_APP_BOT_EMAIL.test(email) && email.toLowerCase() !== publisherEmail;
  return commits.filter(isRecord).flatMap((commit) => {
    const credit: string[] = [];
    const { name, email, message } = commit;
    if (
      commit.type === "User" &&
      commit.id !== publisher.accountId &&
      typeof name === "string" &&
      typeof email === "string" &&
      !/[<>\r\n]/u.test(name) &&
      /^[^<>\s]+@[^<>\s]+$/u.test(email) &&
      human(email)
    ) {
      credit.push(`Co-authored-by: ${name.trim()} <${email}>`);
    }
    // Only a terminal trailer block after the subject is Git credit.
    const paragraphs =
      typeof message === "string" ? message.trimEnd().split(/\r?\n(?:[ \t]*\r?\n)+/u) : [];
    const block = paragraphs.length > 1 ? (paragraphs.at(-1)?.split(/\r?\n/u) ?? []) : [];
    // Git folds indented continuation lines into the preceding trailer.
    if (
      TRAILER_LINE.test(block[0] ?? "") &&
      block.every((line) => TRAILER_LINE.test(line) || /^[ \t]/u.test(line))
    ) {
      for (const line of block) {
        const match = COAUTHOR_TRAILER.exec(line.trimEnd());
        if (match?.[1] && match[2] && human(match[2])) {
          credit.push(`Co-authored-by: ${match[1]} <${match[2]}>`);
        }
      }
    }
    return credit;
  });
}

function assertPreservedPublicationFooter(before: string, after: string) {
  const start = before.search(
    /\n\n(?:Requested by [^\r\n]* via OpenClaw(?:\n|$)|## Worked on by\n\n|<!-- openclaw-publication:)/u,
  );
  if (start >= 0 && !after.includes(before.slice(start))) {
    throw new Error("Keep the existing PR attribution, publication marker and footer unchanged.");
  }
}

export async function performSessionGitHubAction(options: Options): Promise<void> {
  const { params, context } = options;
  const caller = getGatewayToolCallerIdentity();
  if (
    caller &&
    (params.sessionKey !== caller.sessionKey ||
      (params.agentId && normalizeAgentId(params.agentId) !== normalizeAgentId(caller.agentId)))
  ) {
    throw new Error("GitHub action session does not match the current conversation.");
  }
  const edit = params.action === "edit" ? params : undefined;
  const explicitPullRequestUrl = "pullRequestUrl" in params ? params.pullRequestUrl : undefined;
  if (explicitPullRequestUrl && params.requestId) {
    throw new Error("An explicit PR URL accepts no publication requestId; read that PR with edit.");
  }
  if (explicitPullRequestUrl && "publishingSessionKey" in params && params.publishingSessionKey) {
    throw new Error("Select a PR by pullRequestUrl or publishingSessionKey, not both.");
  }
  const evidenceUpload = params.action === "upload_evidence" ? params : undefined;
  const requestReview = params.action === "request_review";
  const assignment = params.action === "add_assignee" ? params : undefined;
  const ownPublicationAction = Boolean(edit || requestReview || evidenceUpload);
  const editsMetadata = edit && (edit.title !== undefined || edit.body !== undefined);
  if (
    edit &&
    ((edit.title !== undefined) !== (edit.expectedTitle !== undefined) ||
      (edit.body !== undefined) !== (edit.expectedBody !== undefined))
  ) {
    throw new Error(
      "Supply the observed expectedTitle or expectedBody for each field being edited.",
    );
  }
  if (params.action !== "inspect" && (!edit || editsMetadata) && !params.expectedHeadCommit) {
    throw new Error(
      "Read the current PR with edit or inspect, then supply its expectedHeadCommit and publication requestId when present.",
    );
  }
  if (params.action === "merge" && !params.mergeMethod) {
    throw new Error("Select the repository's intended mergeMethod before merging.");
  }
  const service = context.githubPublicationService;
  if (!service) {
    throw new Error("GitHub publication is unavailable on this Gateway.");
  }
  using resources = new DisposableStack();
  const target = await preparePublishingSession(
    { ...params, agentId: caller?.agentId ?? params.agentId },
    () => options.signal?.throwIfAborted(),
    resources,
  );
  const loaded = target.selected.readCurrent();
  const entry = loaded.entry!;
  const session = {
    sessionKey: loaded.canonicalKey,
    sessionId: entry.sessionId,
    agentId: loaded.agentId,
    lifecycleRevision: entry.lifecycleRevision ?? null,
  };
  const admitted = await admitGitHubPublicationRequester(session, { request: options });
  resources.defer(admitted.release);
  if (params.action === "merge") {
    const authority = captureGitHubPublicationActionAuthority(admitted.requester);
    if (!authority.operatorWrite) {
      throw new OperatorRefusalError(authority.refusal, {
        action: `run the ${params.action} action on this PR`,
      });
    }
  }
  const assertRequester = () => {
    target.assertCurrent();
    admitted.requester.assertCurrent();
  };
  const explicit = explicitPullRequestUrl
    ? await inspectOwnGitHubPullRequest({
        pullRequestUrl: explicitPullRequestUrl,
        session,
        requester: admitted.requester,
        assertCurrent: assertRequester,
      })
    : undefined;
  let explicitPullRequest: Parameters<typeof pullRequestState>[1] | undefined;
  if (explicit) {
    const head = explicit.details.head;
    if (!isRecord(head) || typeof head.ref !== "string" || !head.ref) {
      throw new Error(
        "GitHub returned an invalid PR head reference; inspect the PR before retrying.",
      );
    }
    explicitPullRequest = {
      url: explicit.result.url,
      repository: explicit.result.base.repository,
      branch: head.ref,
    };
  }
  let inspection = explicit;
  const binding = explicit ? undefined : entry.worktree?.githubPullRequest;
  const originalTarget = explicit?.result ?? binding;
  const readCurrent = () => target.selected.readCurrent();
  let receipt =
    explicit || binding
      ? undefined
      : ownPublicationAction
        ? await service.latestPublishedShared(session, readCurrent)
        : await service.latestShared(session, undefined, readCurrent);
  if (receipt?.result.status === "failed") {
    receipt = await service.latestPublishedShared(session, readCurrent);
  }
  const publication = receipt?.result.status === "published" ? receipt.result : undefined;
  if (!explicit && !binding && !publication) {
    throw new Error(
      edit
        ? "This session has no completed shared publication to edit."
        : "This session has no completed shared publication. For delegated work, select its publishingSessionKey explicitly.",
    );
  }
  if (binding && params.requestId) {
    throw new Error(
      "This PR is selected by its workspace association. Read it again and use expectedHeadCommit without a publication requestId.",
    );
  }
  if (
    publication &&
    ((params.action !== "inspect" && (!edit || editsMetadata) && !params.requestId) ||
      (params.requestId && params.requestId !== publication.requestId) ||
      (!editsMetadata &&
        params.expectedHeadCommit &&
        params.expectedHeadCommit !== publication.headCommit))
  ) {
    throw new Error(
      "The publication changed; inspect the current PR and review its head before retrying.",
    );
  }
  const pullRequest =
    explicitPullRequest ??
    (binding
      ? { url: binding.url, repository: binding.base.repository, branch: binding.head.branch }
      : publication!);
  const nativeReader = await prepareSelectedGitHubPullRequestReader({
    session,
    pullRequest,
    binding,
    requester: admitted.requester,
    assertCurrent: assertRequester,
  });
  const { identity, endpoint } = nativeReader;
  const host = identity.host ?? "github.com";
  const number = endpoint.split("/").at(-1);
  if (publication) {
    assertExpectedSharedGitHubPublisher(publication.publisher, {
      source: identity.source,
      ...identity.account,
    });
  }
  const assertIdentity = nativeReader.assertCurrent;
  const assertCurrent = () => {
    assertIdentity();
    inspection?.assertCurrent();
  };
  const read = async () => {
    if (explicitPullRequestUrl) {
      inspection = await inspectOwnGitHubPullRequest({
        pullRequestUrl: explicitPullRequestUrl,
        session,
        requester: admitted.requester,
        assertCurrent: assertIdentity,
      });
      return pullRequestState(
        inspection.details,
        pullRequest,
        originalTarget,
        explicit?.result.author.accountId,
      );
    }
    const value = await nativeReader.readJson(endpoint);
    inspection = nativeReader.inspection;
    return pullRequestState(value, pullRequest, binding, inspection?.result.author.accountId);
  };
  const present = (
    state: ReturnType<typeof pullRequestState>,
    extra?: Pick<SessionGitHubActionResult, "reviewRequest" | "evidence" | "assignment">,
  ): void => {
    const { nodeId: _, title, body, assignees: _assignees, ...facts } = state;
    const result: SessionGitHubActionResult = {
      ...(publication ? { publication } : { pullRequest }),
      publishingSessionKey: session.sessionKey,
      ...facts,
      ...(edit ? { title, body } : {}),
      ...extra,
    };
    assertCurrent();
    options.respond(true, result);
  };
  let before = explicit
    ? pullRequestState(
        explicit.details,
        pullRequest,
        originalTarget,
        explicit.result.author.accountId,
      )
    : await read();
  if (params.action === "inspect" || (edit && !editsMetadata)) {
    return present(before);
  }
  const assertHead = (state: ReturnType<typeof pullRequestState>, detail = "") => {
    if (state.headCommit !== params.expectedHeadCommit) {
      throw new Error(
        `The GitHub PR head changed; inspect and review the new publication before retrying. A previous action may already have completed.${detail}`,
      );
    }
  };
  assertHead(before);
  const prepareImportedEffect = async () => {
    if (explicitPullRequestUrl) {
      const current = await read();
      assertHead(current);
      if (current.state === "closed" || current.state === "merged") {
        throw new Error("The PR is closed; no action was performed.");
      }
      return current;
    }
    if (inspection) {
      const current = await assertExistingPullRequestWriteAccess({
        pullRequest: inspection.result,
        identity,
        assertCurrent,
        requirePublicRepositories: inspection.requirePublicRepositories,
      });
      return pullRequestState(current, pullRequest, binding, inspection.result.author.accountId);
    }
    return null;
  };
  if (evidenceUpload) {
    const assertOpen = (state: ReturnType<typeof pullRequestState>) => {
      assertHead(state);
      if (state.state === "closed" || state.state === "merged") {
        throw new Error("Evidence can be uploaded only for this session's open PR.");
      }
    };
    assertOpen(before);
    const evidence = await uploadGitHubPublicationEvidence({
      evidence: evidenceUpload.evidence,
      sandbox: caller?.workspaceEvidenceSandbox,
      sessionKey: session.sessionKey,
      repository: pullRequest.repository,
      identity,
      signal: admitted.requester.signal,
      assertCurrent,
      prepareEffect: async () => {
        if (publication) {
          const current = await service.latestPublishedShared(session, () =>
            target.selected.readCurrent(),
          );
          assertCurrent();
          if (
            current?.result.status !== "published" ||
            current.result.requestId !== publication.requestId ||
            current.result.headCommit !== publication.headCommit ||
            current.result.url !== publication.url
          ) {
            throw new Error(
              "The publication changed; read the current PR before uploading evidence.",
            );
          }
        }
        assertOpen(await read());
        await prepareImportedEffect();
        assertCurrent();
      },
    });
    return present(before, { evidence });
  }
  const metadataMatches = (state: ReturnType<typeof pullRequestState>) =>
    edit &&
    (edit.title === undefined || state.title === edit.title) &&
    (edit.body === undefined || state.body === edit.body);
  if (edit) {
    if (metadataMatches(before)) {
      return present(before);
    }
    const current = await prepareImportedEffect();
    if (current) {
      before = current;
      assertHead(before);
      if (metadataMatches(before)) {
        return present(before);
      }
    }
    if (
      (edit.title !== undefined &&
        before.title !== edit.title &&
        before.title !== edit.expectedTitle) ||
      (edit.body !== undefined && before.body !== edit.body && before.body !== edit.expectedBody)
    ) {
      throw new Error(
        "The PR metadata changed; read it with edit and reconcile the requested changes before retrying.",
      );
    }
    if (edit.body !== undefined) {
      assertPreservedPublicationFooter(before.body, edit.body);
    }
    if (before.state === "merged" || before.state === "closed") {
      throw new Error("The published PR is closed; its metadata and saved work are unchanged.");
    }
  }
  if (requestReview && (before.state === "merged" || before.state === "closed")) {
    throw new Error("The published PR is closed; no re-review request was posted.");
  }
  const assignedLogin = (state: ReturnType<typeof pullRequestState>) =>
    state.assignees?.find((login) => login.toLowerCase() === assignment?.assignee.toLowerCase());
  if (assignment) {
    if (before.state === "merged" || before.state === "closed") {
      throw new Error("The PR is closed; no assignee was added.");
    }
    if (!before.assignees) {
      throw new Error("GitHub did not return the current PR assignees; no assignee was added.");
    }
    const login = assignedLogin(before);
    if (login) {
      return present(before, { assignment: { status: "already_assigned", login } });
    }
  }
  if (
    before.state === "merged" ||
    (params.action === "ready" && before.state === "open") ||
    (params.action === "close" && before.state === "closed")
  ) {
    return present(before);
  }
  if (before.state === "closed") {
    throw new Error("The published PR is closed without merging; saved work is unchanged.");
  }
  if (params.action === "merge" && before.state === "draft") {
    throw new Error("Mark the reviewed draft ready before requesting merge.");
  }
  if (
    params.action === "merge" &&
    (before.mergeable !== true || !["clean", "unstable", "has_hooks"].includes(before.mergeState))
  ) {
    throw new Error(
      "GitHub does not report this PR ready to merge; inspect its required reviews, checks and conflicts before retrying.",
    );
  }
  const attribution =
    params.action === "merge" && params.mergeMethod === "squash"
      ? await prepareGitCoauthorAttribution({
          ...session,
          config: currentGitHubPublicationConfig(),
          storePath: loaded.storePath,
          excludeAccountId: identity.account.accountId,
        })
      : undefined;
  // An explicit squash message replaces GitHub's default body, which carries every
  // published commit's credit. Keep that credit beside this session's participants.
  let squashCredit: string[] = [];
  if (attribution?.attribution) {
    const result = await runPublicationCommand(
      [
        ...githubPublicationApiArgs(`${endpoint}/commits?per_page=100`, "GET", host),
        "--paginate",
        "--jq",
        PULL_REQUEST_COMMITS_JQ,
      ],
      // 250 compact commits; messages dominate the size.
      { env: identity.env, beforeRun: assertCurrent, maxOutputBytes: 16 * 1024 * 1024 },
    );
    assertCurrent();
    if (result.code !== 0) {
      throw new Error(
        result.code === null
          ? "GitHub PR commits could not be read within the time or size limit, so contributor credit cannot be verified; land this PR with a reviewed squash message instead."
          : "GitHub PR commits are unavailable; check the publisher's repository access and retry merge.",
      );
    }
    const seen = new Set<string>();
    squashCredit = [
      ...attribution.attribution.trailers,
      ...sourceCommitCredit(result.stdout.toString("utf8"), identity.account),
    ].filter((line) => {
      const email = /<([^<>]+)>$/u.exec(line)?.[1]?.toLowerCase();
      return email !== undefined && !seen.has(email) && Boolean(seen.add(email));
    });
  }
  if (binding && attribution) {
    const current = await read();
    assertHead(current);
    if (
      current.state !== before.state ||
      current.title !== before.title ||
      current.body !== before.body ||
      current.mergeable !== before.mergeable ||
      current.mergeState !== before.mergeState
    ) {
      throw new Error(
        "The original PR changed during merge preparation; inspect it again before merging.",
      );
    }
  }
  if (!edit) {
    const current = await prepareImportedEffect();
    if (assignment && current) {
      assertHead(current);
      const login = assignedLogin(current);
      if (login) {
        return present(current, { assignment: { status: "already_assigned", login } });
      }
    }
  }
  const assertEffect = () => {
    assertCurrent();
    if (attribution && !attribution.isCurrent()) {
      throw new Error(
        "GitHub contributor credit changed; inspect the publication before retrying.",
      );
    }
  };
  let commandResult: string;
  let reviewCommentUrl: string | undefined;
  const reviewCommand = "@clawsweeper re-review";
  try {
    const result = await runPublicationCommand(
      githubPublicationApiArgs(
        assignment || requestReview
          ? `repos/${pullRequest.repository}/issues/${number}/${assignment ? "assignees" : "comments"}`
          : params.action === "ready"
            ? "graphql"
            : params.action === "close" || edit
              ? endpoint
              : `${endpoint}/merge`,
        assignment || requestReview || params.action === "ready"
          ? "POST"
          : params.action === "close" || edit
            ? "PATCH"
            : "PUT",
        host,
      ),
      {
        env: identity.env,
        beforeRun: assertEffect,
        input: JSON.stringify(
          assignment
            ? { assignees: [assignment.assignee] }
            : requestReview
              ? { body: reviewCommand }
              : params.action === "ready"
                ? {
                    query:
                      "mutation($id: ID!) { markPullRequestReadyForReview(input: {pullRequestId: $id}) { pullRequest { id } } }",
                    variables: { id: before.nodeId },
                  }
                : edit
                  ? {
                      ...(edit.title !== undefined ? { title: edit.title } : {}),
                      ...(edit.body !== undefined ? { body: edit.body } : {}),
                    }
                  : params.action === "close"
                    ? { state: "closed" }
                    : {
                        sha: params.expectedHeadCommit,
                        merge_method: params.action === "merge" ? params.mergeMethod : undefined,
                        ...(params.action === "merge" && params.mergeMethod === "squash"
                          ? { commit_title: before.title }
                          : {}),
                        ...(squashCredit.length ? { commit_message: squashCredit.join("\n") } : {}),
                      },
        ),
      },
    );
    if (requestReview && result.code === 0) {
      const comment: unknown = JSON.parse(result.stdout.toString("utf8"));
      if (
        isRecord(comment) &&
        typeof comment.id === "number" &&
        Number.isSafeInteger(comment.id) &&
        comment.id > 0 &&
        comment.body === reviewCommand &&
        isRecord(comment.user) &&
        comment.user.id === identity.account.accountId &&
        comment.html_url === `${pullRequest.url}#issuecomment-${comment.id}`
      ) {
        reviewCommentUrl = comment.html_url;
      }
    }
    commandResult = [
      `gh api ${result.code === null ? result.termination : `exit ${result.code}`}`,
      result.stderr.toString("utf8").trim(),
      result.stdout.toString("utf8").trim(),
      result.error?.message,
    ]
      .filter(Boolean)
      .join(": ");
  } catch (error) {
    assertEffect();
    commandResult = error instanceof Error ? error.message : String(error);
  }
  const failureDetail = commandResult
    ? ` Command result: ${redactToolDetail(commandResult).slice(0, 2000)}`
    : "";
  if (requestReview) {
    if (reviewCommentUrl) {
      return present(before, {
        reviewRequest: {
          status: "posted",
          url: reviewCommentUrl,
          message:
            "ClawSweeper re-review request posted; review acceptance and completion are not confirmed.",
        },
      });
    }
    throw new Error(
      `GitHub has not confirmed the re-review comment; it may already have been posted. Read the PR comments before another request; do not retry blindly.${failureDetail}`,
    );
  }
  const after = await read().catch((error: unknown) => {
    assertCurrent();
    if (failureDetail && error instanceof Error) {
      throw new Error(`${error.message}${failureDetail}`);
    }
    throw error;
  });
  if (assignment) {
    const login = assignedLogin(after);
    if (login) {
      return present(after, { assignment: { status: "assigned", login } });
    }
    throw new Error(
      `GitHub did not confirm that ${assignment.assignee} was assigned. Check the PR assignees and repository permissions before retrying.${failureDetail}`,
    );
  }
  assertHead(after, failureDetail);
  if (edit) {
    if (metadataMatches(after)) {
      return present(after);
    }
    throw new Error(
      `GitHub has not confirmed the metadata edit; read the PR with edit before retrying. Saved work is unchanged.${failureDetail}`,
    );
  }
  if (
    after.state === "merged" ||
    (params.action === "ready" && after.state === "open") ||
    (params.action === "close" && after.state === "closed")
  ) {
    return present(after);
  }
  if (params.action === "close") {
    throw new Error(
      `GitHub has not confirmed close; inspect the PR state and repository permissions before retrying. Saved work is unchanged.${failureDetail}`,
    );
  }
  throw new Error(
    `GitHub has not confirmed ${params.action}; inspect the PR's required reviews, checks, conflicts and repository permissions before retrying. Saved work is unchanged.${failureDetail}`,
  );
}
