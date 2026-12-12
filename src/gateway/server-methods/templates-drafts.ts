import { readFile } from "node:fs/promises";
import {
  type TemplateDraftReviewChoices,
  type TemplatesDraftsPublishResult,
  type TemplatesDraftsReviewResult,
  type TemplatesDraftsReviewParams,
  ErrorCodes,
  errorShape,
  validateTemplatesDraftsCreateParams,
  validateTemplatesDraftsReadParams,
  validateTemplatesDraftsSaveParams,
  validateTemplatesDraftsReviewParams,
  validateTemplatesDraftsPublishParams,
  validateTemplatesDraftsSignInParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../packages/gateway-protocol/src/schema/users.js";
import { resolveAgentWorkspaceDir } from "../../agents/agent-scope.js";
import { getAgentWorkspaceAccess } from "../../agents/workspace-access.js";
import {
  fetchClawHubJson,
  resolveClawHubAuthToken,
  resolveClawHubBaseUrl,
  type ClawHubFetchOptions,
} from "../../infra/clawhub-client.js";
import {
  fetchClawHubPackageVersion,
  fetchClawHubPackageSecurity,
} from "../../infra/clawhub-packages.js";
import { readPersonalTemplateClawHubToken } from "../../secrets/store/secret-store-clawhub-template.js";
import { assertTemplatesEnabled, TemplatesDisabledError } from "../../templates/availability.js";
import { templateDraftPrompt } from "../../templates/draft-prompt.js";
import {
  prepareTemplateDraft,
  createTemplateDraft,
  readTemplateDraft,
  templateDraftRelativePath,
  templateDraftRevision,
  MAX_TEMPLATE_DRAFT_BYTES,
} from "../../templates/draft.js";
import { TemplateProjectError } from "../../templates/project.js";
import {
  authorizeCurrentOperatorRoleScopes,
  authorizeGatewaySessionCreation,
} from "../operator-role-policy.js";
import { resolveRequestedSessionAgentId } from "../session-request-agent.js";
import { resolveSessionMutationAuthorizationAsync } from "../session-sharing-authorization-async.js";
import {
  createTemplateClawHubSignIn,
  readTemplateClawHubPublisher,
} from "../template-clawhub-sign-in.js";
import { hasCurrentPersonalGatewaySource } from "./gateway-personal-caller.js";
import type { GatewayRequestHandlerOptions, GatewayRequestHandlers } from "./types.js";
import { defineValidatedGatewayMethod } from "./validation.js";
import { updateWorkspaceFile } from "./workspace-fs.js";

type DraftTarget = { workspaceDir: string; draftId: string; choices?: TemplateDraftReviewChoices };

const signInOwners = new WeakMap<
  NonNullable<GatewayRequestHandlerOptions["context"]["getClientConnIds"]>,
  ReturnType<typeof createTemplateClawHubSignIn>
>();

function personalClawHubTarget(options: GatewayRequestHandlerOptions) {
  const profileId = options.client?.authenticatedUserProfile?.profileId;
  if (!profileId) {
    throw new TemplateProjectError(
      "human_required",
      "Connect with a personal Gateway profile to sign in to ClawHub.",
    );
  }
  return { profileId, baseUrl: resolveClawHubBaseUrl() };
}

async function templateClawHubConnection(
  options: GatewayRequestHandlerOptions,
  assertCurrent: () => void,
) {
  const target = personalClawHubTarget(options);
  // The legacy environment/CLI credential belongs to the Gateway owner, never
  // to another administrator who happens to connect to the same Gateway.
  const token =
    (await readPersonalTemplateClawHubToken(target)) ??
    (target.profileId === GATEWAY_OWNER_PROFILE_ID
      ? await resolveClawHubAuthToken(target.baseUrl)
      : undefined);
  assertCurrent();
  return { token, baseUrl: target.baseUrl };
}

async function personalPublisher(options: ClawHubFetchOptions) {
  const baseUrl = resolveClawHubBaseUrl(options.baseUrl);
  const token = options.token;
  const publisher = token ? await readTemplateClawHubPublisher(baseUrl, token) : null;
  if (!token || !publisher) {
    throw new TemplateProjectError(
      "clawhub_login_required",
      "Sign in to ClawHub before reviewing or publishing this Template.",
    );
  }
  // Capture the same credential and registry for identity, review, and publication.
  return { publisher, connection: { ...options, token, baseUrl } };
}

function reviewToken(
  target: DraftTarget,
  snapshot: { revision: string; integrity: string },
  publisher: string,
  baseUrl: string,
) {
  return templateDraftRevision(
    JSON.stringify([
      target.workspaceDir,
      target.draftId,
      snapshot.revision,
      snapshot.integrity,
      publisher,
      baseUrl,
    ]),
  );
}

function publicationReceipt(
  snapshot: { name: string; version: string },
  publisher: string,
  baseUrl: string,
  publicationStatus: "pending" | "published",
  attemptId?: string,
): TemplatesDraftsPublishResult {
  const slug = snapshot.name.split("/").at(-1) ?? snapshot.name;
  return {
    name: snapshot.name,
    version: snapshot.version,
    url: `${baseUrl}/${encodeURIComponent(publisher)}/templates/${encodeURIComponent(slug)}`,
    publicationStatus,
    ...(attemptId ? { attemptId } : {}),
  };
}

async function observeTemplatePublication(
  snapshot: { name: string; version: string; integrity: string },
  publisher: string,
  connection: ClawHubFetchOptions & { baseUrl: string },
  attemptId?: string,
): Promise<NonNullable<TemplatesDraftsReviewResult["publicationState"]>> {
  const digest = snapshot.integrity.replace(/^sha256:/, "");
  const unconfirmed = { status: "unconfirmed" } as const;
  // Public presence cannot recover the original attempt binding after a lost receipt.
  if (!attemptId) {
    return unconfirmed;
  }
  try {
    const attempt = await fetchClawHubJson<{
      attemptId?: string;
      name?: string;
      version?: string;
      artifactSha256?: string;
      publicationStatus?: string;
      status?: string;
    }>({ ...connection, path: `/api/v1/publish/attempts/${encodeURIComponent(attemptId)}` });
    if (
      attempt.attemptId !== attemptId ||
      attempt.name !== snapshot.name ||
      attempt.version !== snapshot.version ||
      attempt.artifactSha256 !== digest
    ) {
      return unconfirmed;
    }
    if (
      attempt.publicationStatus === "pending" &&
      ["pending_checks", "ready_to_finalize", "finalizing"].includes(attempt.status ?? "")
    ) {
      return {
        status: "pending",
        publication: publicationReceipt(
          snapshot,
          publisher,
          connection.baseUrl,
          "pending",
          attemptId,
        ),
      };
    }
    if (
      (attempt.publicationStatus === "blocked" ||
        attempt.publicationStatus === "failed" ||
        attempt.publicationStatus === "expired") &&
      attempt.status === attempt.publicationStatus
    ) {
      return { status: "failed", reason: attempt.publicationStatus };
    }
    if (attempt.publicationStatus !== "published" || attempt.status !== "finalized") {
      return unconfirmed;
    }
    const [release, security] = await Promise.all([
      fetchClawHubPackageVersion({ ...connection, name: snapshot.name, version: snapshot.version }),
      fetchClawHubPackageSecurity({
        ...connection,
        name: snapshot.name,
        version: snapshot.version,
      }),
    ]);
    // Exact release reads exclude pending publications. A clean scan alone is not publication proof.
    if (
      release.package?.name !== snapshot.name ||
      release.package.family !== "template" ||
      release.version?.version !== snapshot.version ||
      release.version.artifact?.sha256 !== digest ||
      security.package?.name !== snapshot.name ||
      security.package.family !== "template" ||
      security.release?.version !== snapshot.version ||
      security.release.artifactSha256 !== digest ||
      security.trust.pending ||
      security.trust.stale ||
      security.trust.blockedFromDownload
    ) {
      return unconfirmed;
    }
    return {
      status: "published",
      publication: publicationReceipt(
        snapshot,
        publisher,
        connection.baseUrl,
        "published",
        attemptId,
      ),
    };
  } catch {
    // A missing/invisible version or a read failure never proves that a write did not happen.
    return unconfirmed;
  }
}

async function reviewTemplateDraft(
  target: DraftTarget &
    Pick<TemplatesDraftsReviewParams, "checkPublication" | "reviewToken" | "attemptId">,
  options: ClawHubFetchOptions = {},
): Promise<TemplatesDraftsReviewResult> {
  const { publisher, connection } = await personalPublisher(options);
  await using snapshot = await prepareTemplateDraft({ ...target, publisher });
  const token = reviewToken(target, snapshot, publisher, connection.baseUrl);
  if (
    (target.reviewToken && target.reviewToken !== token) ||
    (target.attemptId && (!target.checkPublication || !target.reviewToken))
  ) {
    throw new TemplateProjectError(
      "draft_review_required",
      "The draft or publisher changed. Review the current files before publishing.",
    );
  }
  const publicationState = target.checkPublication
    ? await observeTemplatePublication(snapshot, publisher, connection, target.attemptId)
    : undefined;
  return {
    revision: snapshot.revision,
    reviewToken: token,
    publisher,
    name: snapshot.name,
    displayName: snapshot.displayName,
    version: snapshot.version,
    description: snapshot.description,
    items: snapshot.items,
    files: snapshot.files,
    scope: snapshot.scope,
    ...(snapshot.skippedBinaryFiles ? { skippedBinaryFiles: snapshot.skippedBinaryFiles } : {}),
    ...(snapshot.iconUrl ? { iconUrl: snapshot.iconUrl } : {}),
    ...(publicationState ? { publicationState } : {}),
  };
}

async function publishTemplateDraft(
  target: DraftTarget & { reviewToken: string },
  assertCurrent: () => void,
  markPublicationStarted: () => void,
  options: ClawHubFetchOptions = {},
): Promise<TemplatesDraftsPublishResult> {
  assertCurrent();
  const { publisher, connection } = await personalPublisher(options);
  await using snapshot = await prepareTemplateDraft({ ...target, publisher });
  if (target.reviewToken !== reviewToken(target, snapshot, publisher, connection.baseUrl)) {
    throw new TemplateProjectError(
      "draft_review_required",
      "The draft or publisher changed. Review the current files before publishing.",
    );
  }
  const bytes = await readFile(snapshot.artifact);
  const digest = snapshot.integrity.replace(/^sha256:/, "");
  const form = new FormData();
  form.set(
    "payload",
    JSON.stringify({
      name: snapshot.name,
      version: snapshot.version,
      family: "template",
      ownerHandle: publisher,
      channel: "community",
      changelog: "Created from a reviewed private agent workflow.",
      expectedArtifactSha256: digest,
    }),
  );
  form.set(
    "clawpack",
    new Blob([new Uint8Array(bytes)], { type: "application/gzip" }),
    "template.tgz",
  );
  assertCurrent();
  // Never retry this write: a timeout may follow a committed publication. The
  // immutable name/version identifies the result for the creator to reconcile.
  let result: {
    ok?: boolean;
    publicationStatus?: "pending" | "published";
    artifactSha256?: string;
    attemptId?: string;
  };
  try {
    markPublicationStarted();
    result = await fetchClawHubJson({
      ...connection,
      path: "/api/v1/packages",
      method: "POST",
      form,
    });
  } catch {
    throw new TemplateProjectError(
      "publication_unconfirmed",
      `Publication of ${snapshot.name}@${snapshot.version} was not confirmed. Check that version on ClawHub before trying again.`,
    );
  }
  if (
    !result ||
    typeof result !== "object" ||
    result.ok !== true ||
    (result.artifactSha256 && result.artifactSha256 !== digest)
  ) {
    throw new TemplateProjectError(
      "publication_unconfirmed",
      `ClawHub did not confirm the reviewed artifact for ${snapshot.name}@${snapshot.version}. Check that version before trying again.`,
    );
  }
  return publicationReceipt(
    snapshot,
    publisher,
    connection.baseUrl,
    result.publicationStatus === "published" && result.artifactSha256 === digest
      ? "published"
      : "pending",
    typeof result.attemptId === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(result.attemptId)
      ? result.attemptId
      : undefined,
  );
}

function draftAuthority(
  options: GatewayRequestHandlerOptions,
  agentId: string,
  sourceSessionKey?: string,
) {
  const initialWorkspace = resolveAgentWorkspaceDir(options.context.getRuntimeConfig(), agentId);
  const assertCurrent = () => {
    const { client, context } = options;
    if (
      !hasCurrentPersonalGatewaySource(client, context) ||
      !client.connect.scopes?.includes("operator.admin")
    ) {
      throw new TemplateProjectError(
        "human_required",
        "Create, review, and publish Templates from the OpenClaw app while connected as an administrator.",
      );
    }
    options.sessionMutationCommitGuard?.();
    const cfg = context.getRuntimeConfig();
    assertTemplatesEnabled(cfg);
    const resolved = resolveRequestedSessionAgentId(cfg, sourceSessionKey, agentId);
    if (!resolved.ok) {
      throw new TemplateProjectError("invalid_agent", resolved.error.message);
    }
    const denied =
      authorizeCurrentOperatorRoleScopes(client, cfg) ??
      authorizeGatewaySessionCreation({ client, cfg, agentId });
    if (denied) {
      throw new TemplateProjectError("forbidden", denied.message);
    }
    if (resolveAgentWorkspaceDir(cfg, agentId) !== initialWorkspace) {
      throw new TemplateProjectError(
        "workspace_changed",
        "The agent's workspace changed. Reopen the draft before continuing.",
      );
    }
    if (getAgentWorkspaceAccess(initialWorkspace)) {
      throw new TemplateProjectError(
        "remote_workspace",
        "Template drafts currently require a workspace on this Gateway host.",
      );
    }
  };
  assertCurrent();
  return { workspaceDir: initialWorkspace, assertCurrent };
}

function draftError(error: unknown, publishing = false, publicationStarted = false) {
  const known = error instanceof TemplateProjectError || error instanceof TemplatesDisabledError;
  const code = error instanceof TemplateProjectError ? error.code : "templates_disabled";
  const unconfirmed = publicationStarted || code === "publication_unconfirmed";
  const publication =
    publishing && known
      ? {
          retryable: !unconfirmed,
          details: {
            templatePublication: {
              effect: unconfirmed ? "unconfirmed" : "none",
              code,
            },
          },
        }
      : known && code === "clawhub_login_required"
        ? { details: { templateSignIn: { required: true } } }
        : {};
  if (
    error instanceof TemplatesDisabledError ||
    (error instanceof TemplateProjectError &&
      ["human_required", "forbidden", "source_forbidden"].includes(error.code))
  ) {
    return errorShape(ErrorCodes.FORBIDDEN, error.message, publication);
  }
  return errorShape(
    ErrorCodes.INVALID_REQUEST,
    error instanceof TemplateProjectError
      ? error.message
      : "The Template draft could not be processed. Check its contents and try again.",
    publication,
  );
}

export const templatesDraftsHandlers: GatewayRequestHandlers = {
  "templates.drafts.create": defineValidatedGatewayMethod(
    "templates.drafts.create",
    validateTemplatesDraftsCreateParams,
    async (options) => {
      const { params } = options;
      const authority = draftAuthority(options, params.agentId, params.sourceSessionKey);
      const source = params.sourceSessionKey
        ? await resolveSessionMutationAuthorizationAsync({
            client: options.client,
            context: options.context,
            method: "chat.history",
            requestParams: { sessionKey: params.sourceSessionKey, agentId: params.agentId },
            sessionScope: "operator.sessions.read",
            assertInvocationCurrent: authority.assertCurrent,
          })
        : undefined;
      try {
        if (source?.error) {
          throw new TemplateProjectError("source_forbidden", source.error.message);
        }
        const assertCurrent = () => {
          authority.assertCurrent();
          source?.authorization?.assertCurrent();
        };
        const draft = await createTemplateDraft(authority.workspaceDir, assertCurrent);
        assertCurrent();
        options.respond(true, {
          draftId: draft.draftId,
          prompt: templateDraftPrompt(),
        });
      } finally {
        source?.authorization?.release?.();
      }
    },
    draftError,
  ),
  "templates.drafts.read": defineValidatedGatewayMethod(
    "templates.drafts.read",
    validateTemplatesDraftsReadParams,
    async (options) => {
      const { params } = options;
      const authority = draftAuthority(options, params.agentId);
      const draft = await readTemplateDraft(authority.workspaceDir, params.draftId);
      authority.assertCurrent();
      options.respond(true, draft);
    },
    draftError,
  ),
  "templates.drafts.save": defineValidatedGatewayMethod(
    "templates.drafts.save",
    validateTemplatesDraftsSaveParams,
    async (options) => {
      const { params } = options;
      const authority = draftAuthority(options, params.agentId);
      if (Buffer.byteLength(params.content, "utf8") > MAX_TEMPLATE_DRAFT_BYTES) {
        throw new TemplateProjectError(
          "draft_too_large",
          "The Template draft exceeds the 1 MB size limit.",
        );
      }
      const result = await updateWorkspaceFile(
        authority.workspaceDir,
        templateDraftRelativePath(params.draftId),
        params.content,
        params.expectedRevision,
        authority.assertCurrent,
        { maxBytes: MAX_TEMPLATE_DRAFT_BYTES },
      );
      if (result.status !== "updated") {
        throw new TemplateProjectError(
          "draft_changed",
          "The draft changed or could not be safely saved. Reload it before saving again.",
        );
      }
      authority.assertCurrent();
      options.respond(true, {
        content: params.content,
        revision: templateDraftRevision(params.content),
      });
    },
    draftError,
  ),
  "templates.drafts.signIn": defineValidatedGatewayMethod(
    "templates.drafts.signIn",
    validateTemplatesDraftsSignInParams,
    async (options) => {
      const { params, context } = options;
      const authority = draftAuthority(options, params.agentId, params.sourceSessionKey);
      const source = await resolveSessionMutationAuthorizationAsync({
        client: options.client,
        context,
        method: "chat.history",
        requestParams: { sessionKey: params.sourceSessionKey, agentId: params.agentId },
        sessionScope: "operator.sessions.read",
        assertInvocationCurrent: authority.assertCurrent,
      });
      try {
        if (source.error || !context.getClientConnIds) {
          throw new TemplateProjectError(
            "source_forbidden",
            source.error?.message ?? "The conversation is unavailable.",
          );
        }
        const identity = personalClawHubTarget(options);
        const target = {
          ...identity,
          sourceSessionKey: params.sourceSessionKey,
          draftId: params.draftId,
          assertCurrent: () => {
            // Request lifetime only; administrator policy was admitted when sign-in started.
            if (!hasCurrentPersonalGatewaySource(options.client, context)) {
              throw new TemplateProjectError(
                "human_required",
                "Create, review, and publish Templates from the OpenClaw app while connected as an administrator.",
              );
            }
            options.sessionMutationCommitGuard?.();
            if (resolveClawHubBaseUrl() !== identity.baseUrl) {
              throw new TemplateProjectError(
                "clawhub_registry_changed",
                "ClawHub settings changed. Start sign-in again.",
              );
            }
          },
        };
        target.assertCurrent();
        let owner = signInOwners.get(context.getClientConnIds);
        if (!owner) {
          owner = createTemplateClawHubSignIn();
          signInOwners.set(context.getClientConnIds, owner);
        }
        if (params.action === "status") {
          await readTemplateDraft(authority.workspaceDir, params.draftId);
          const connection = await templateClawHubConnection(options, target.assertCurrent);
          const publisher = connection.token
            ? await readTemplateClawHubPublisher(connection.baseUrl, connection.token)
            : null;
          target.assertCurrent();
          options.respond(true, { status: publisher ? "connected" : "required" });
          return;
        }
        if (params.action === "start") {
          await readTemplateDraft(authority.workspaceDir, params.draftId);
        }
        const result =
          params.action === "start"
            ? await owner.start(target)
            : params.action === "poll"
              ? await owner.poll(target, params.requestId)
              : owner.cancel(target, params.requestId);
        target.assertCurrent();
        options.respond(true, result);
      } finally {
        source.authorization?.release?.();
      }
    },
    draftError,
  ),
  "templates.drafts.review": defineValidatedGatewayMethod(
    "templates.drafts.review",
    validateTemplatesDraftsReviewParams,
    async (options) => {
      const { params } = options;
      const authority = draftAuthority(options, params.agentId);
      const review = await reviewTemplateDraft(
        {
          workspaceDir: authority.workspaceDir,
          draftId: params.draftId,
          choices: params.choices,
          checkPublication: params.checkPublication,
          reviewToken: params.reviewToken,
          attemptId: params.attemptId,
        },
        await templateClawHubConnection(options, authority.assertCurrent),
      );
      authority.assertCurrent();
      options.respond(true, review);
    },
    draftError,
  ),
  "templates.drafts.publish": defineValidatedGatewayMethod(
    "templates.drafts.publish",
    validateTemplatesDraftsPublishParams,
    async (options) => {
      const { params } = options;
      let publicationStarted = false;
      try {
        const authority = draftAuthority(options, params.agentId);
        const result = await publishTemplateDraft(
          {
            workspaceDir: authority.workspaceDir,
            draftId: params.draftId,
            reviewToken: params.reviewToken,
            choices: params.choices,
          },
          authority.assertCurrent,
          () => {
            publicationStarted = true;
          },
          await templateClawHubConnection(options, authority.assertCurrent),
        );
        authority.assertCurrent();
        options.respond(true, result);
      } catch (error) {
        // Once POST starts, even a known authority/cleanup failure cannot prove no write.
        options.respond(false, undefined, draftError(error, true, publicationStarted));
      }
    },
  ),
};
