import fs from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { normalizeTypeBoxValidationErrors } from "@openclaw/normalization-core/json-schema";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { ok } from "@openclaw/normalization-core/result";
import { WorkerTaskError } from "@openclaw/worker-runtime";
import { Errors } from "typebox/schema";
import { Value } from "typebox/value";
import {
  ErrorCodes,
  type ErrorShape,
  type GatewayCoreRequestParams,
  errorShape,
  validateSessionGitHubPublishParams,
  validateSessionGitHubActionParams,
  validateSessionGitHubReadinessParams,
  validateSessionGitHubOptionsParams,
  validateSessionGitHubStatusParams,
  validateSessionGitHubConfirmParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { SessionGitHubCreateIssueParamsSchema, type SessionGitHubOptionsResult } from "../../../packages/gateway-protocol/src/schema/session-github-publication.js";
import { raceWithTimeout } from "../../../packages/retry/src/index.js";
import { GitHubIdentityError } from "../../agents/github-read-identity.js";
import { getGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import { classifyGatewayStorageFailure } from "../../infra/sqlite-error-diagnostics.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { githubAccountAvatarUrl } from "../../shared/github-account-avatar.js";
import { OpenClawStateLeaseAcquisitionError } from "../../state/openclaw-state-lease-error.js";
import { errorShapeFromError } from "../error-shape.js";
import { performSessionGitHubPreparation } from "../github-pr-workspace-preparation.js";
import { performSessionGitHubAction } from "../github-publication-actions.js";
import {
  prepareCurrentGitHubPublicationOptionsIdentity,
  qualifyGitHubPublicationSource,
  prepareGitHubPublicationSession,
} from "../github-publication-availability.js";
import { GitHubPublicationKnownFailure } from "../github-publication-failure.js";
import { performSelectedGitHubPullRequestAction } from "../github-publication-inspect.js";
import {
  GitHubToolCommentParamsSchema,
  postSessionGitHubProjectItem,
  type GitHubToolCommentParams,
} from "../github-publication-issue.js";
import { readParticipantPublicationAuthority } from "../github-publication-participation.js";
import { readGitHubPublicationReadiness } from "../github-publication-readiness.js";
import {
  GitHubToolRebaseParamsSchema,
  type GitHubToolRebaseParams,
} from "../github-publication-rebase.js";
import { admitGitHubPublicationRequester } from "../github-publication-requester.js";
import { readSharedGitHubPublication } from "../github-publication-shared-read.js";
import { prepareGitHubPublicationTaskWorkspace } from "../github-publication-task-workspace.js";
import { WRITE_SCOPE, authorizeOperatorScopesForRequiredScope } from "../method-scopes.js";
import {
  isGitHubPublicationReadMethod,
  isParticipantPublicationMethod,
} from "../session-method-policy.js";
import { resolveRequestedSessionAgentId } from "../session-request-agent.js";
import { SessionMutationFactsUnavailableError } from "../session-sharing-preparation.js";
import { SessionMutationAuthorizationChangedError } from "../session-sharing.js";
import { SessionStoreUnavailableError } from "../session-utils-store-error.js";
import { resolveLocalWorkspaceOwner } from "../worker-environments/local-workspace-projection.js";
import { SessionWorkspaceReservationBusyError } from "../worker-environments/placement-workspace-reservation.kernel.js";
import { workerCapacityErrorShape } from "../worker-overload-error.js";
import {
  prepareGitHubPublicationOptionsRead,
  preparePersonalGitHubSessionActionV2,
} from "./github-personal-authorization.js";
import { createPhaseTimings } from "./phase-timings.js";
import { respondError } from "./response.js";
import { prepareSessionCreateRequestedCwd } from "./session-create-root.js";
import type { GatewayRequestHandlers } from "./types.js";
import { defineValidatedGatewayHandler, type Validator } from "./validation.js";
import { resolveWriteScopedManagedWorktree } from "./worktrees.js";

type SessionGitHubMethod = Extract<keyof GatewayCoreRequestParams, `sessions.github.${string}`>;
type SessionGitHubMethodParams<Method extends SessionGitHubMethod> =
  | GatewayCoreRequestParams[Method]
  | (Method extends "sessions.github.action"
      ? GitHubToolCommentParams | GitHubToolRebaseParams
      : never);

const validateGitHubAction: Validator<SessionGitHubMethodParams<"sessions.github.action">> = (
  params,
): params is SessionGitHubMethodParams<"sessions.github.action"> => {
  const valid = validateSessionGitHubActionParams(params);
  validateGitHubAction.errors =
    !valid && isRecord(params) && params.action === "create_issue"
      ? normalizeTypeBoxValidationErrors(Errors(SessionGitHubCreateIssueParamsSchema, params)[1])
      : validateSessionGitHubActionParams.errors;
  return (
    valid ||
    (getGatewayToolCallerIdentity() !== undefined &&
      (Value.Check(GitHubToolCommentParamsSchema, params) ||
        Value.Check(GitHubToolRebaseParamsSchema, params)))
  );
};
const GITHUB_OPTIONS_TIMEOUT_MS = 5_000;
const PUBLICATION_SOURCE_WITHOUT_ADMIN =
  "Without it, workspacePath must be this conversation's own checkout, a folder inside an agent workspace, or a managed worktree of a registered project that is not owned by a session. Nothing was published.";
type OptionsReadPhase =
  | "session"
  | "identity"
  | "personalStatus"
  | "pendingPersonal"
  | "sharedReceipt"
  | "workspace";
function trackOptionsReads() {
  const timing = createPhaseTimings<OptionsReadPhase>();
  const pending = new Set<OptionsReadPhase>();
  return {
    async measure<T>(phase: OptionsReadPhase, run: () => Promise<T>) {
      const duration = timing.scope(phase);
      pending.add(phase);
      try {
        return await run();
      } finally {
        duration.finish();
        pending.delete(phase);
      }
    },
    snapshot() {
      timing.flush(performance.now());
      timing.close();
      return {
        githubOptionsPending: [...pending].join(","),
        ...Object.fromEntries(
          [...timing.totals].map(([name, ms]) => [`${name}Ms`, Math.round(ms)]),
        ),
      };
    },
  };
}

class GitHubOptionsTimeoutError extends Error {
  readonly logMeta?: Record<string, unknown>;
  constructor(logMeta?: Record<string, unknown>) {
    super("GitHub publication options timed out after 5 seconds; retry the request.");
    this.logMeta = logMeta;
  }
}
const sessionGitHubFailureMessages = {
  "sessions.github.publish": "GitHub publication request failed",
  "sessions.github.action":
    "GitHub pull request action failed; inspect its current state before retrying.",
  "sessions.github.options": "GitHub publication options are unavailable.",
  "sessions.github.readiness": "GitHub publication readiness is unavailable.",
  "sessions.github.status": "GitHub publication status is unavailable.",
  "sessions.github.confirm": "GitHub publication confirmation failed.",
};

function publicationStateUnavailableError() {
  return errorShape(
    ErrorCodes.UNAVAILABLE,
    "GitHub publication state is unavailable; retry after Gateway startup.",
  );
}

function defineSessionGitHubMethod<Method extends SessionGitHubMethod>(
  method: Method,
  validate: Validator<SessionGitHubMethodParams<NoInfer<Method>>>,
  handler: Parameters<
    typeof defineValidatedGatewayHandler<SessionGitHubMethodParams<NoInfer<Method>>>
  >[2],
) {
  return defineValidatedGatewayHandler(method, validate, async (options) => {
    const participant =
      options.sessionMutationAuthorization?.participationCeiling ??
      readParticipantPublicationAuthority(method, options.params)?.participationCeiling;
    if (
      participant &&
      !isParticipantPublicationMethod(method, options.params) &&
      !isGitHubPublicationReadMethod(method)
    ) {
      throw new Error(
        "Participation does not authorize this GitHub action or publisher selection.",
      );
    }
    const { agentId, sessionKey } = options.params;
    const key = sessionKey ?? getGatewayToolCallerIdentity()?.sessionKey;
    if (agentId !== undefined && key) {
      const owner = resolveRequestedSessionAgentId(
        options.context.getRuntimeConfig(),
        key,
        agentId,
      );
      if (!owner.ok) {
        options.respond(false, undefined, owner.error);
        return;
      }
    }
    try {
      return await handler(options);
    } catch (error) {
      const publishing = method === "sessions.github.publish";
      if (publishing && error instanceof SessionMutationAuthorizationChangedError) {
        throw error;
      }
      const acquisition =
        error instanceof OpenClawStateLeaseAcquisitionError ? error.outcome : undefined;
      const busy = error instanceof SessionWorkspaceReservationBusyError;
      const timedOut = error instanceof GitHubOptionsTimeoutError;
      const reading = isGitHubPublicationReadMethod(method);
      const factsUnavailable = error instanceof SessionMutationFactsUnavailableError;
      const unavailable =
        busy ||
        timedOut ||
        (reading &&
          (factsUnavailable ||
            error instanceof SessionStoreUnavailableError ||
            (error instanceof WorkerTaskError && error.code !== "failed") ||
            classifyGatewayStorageFailure(error) !== undefined));
      const forbidden = acquisition
        ? acquisition.kind === "held"
        : !publishing && method !== "sessions.github.action" && !unavailable;
      options.respond(
        false,
        undefined,
        (reading ? workerCapacityErrorShape(error, method) : undefined) ??
          errorShapeFromError(forbidden ? ErrorCodes.FORBIDDEN : ErrorCodes.UNAVAILABLE, error, {
            message: error instanceof Error ? error.message : sessionGitHubFailureMessages[method],
            ...(acquisition
              ? {
                  retryable: acquisition.kind === "store-unavailable",
                  details: { leaseAcquisition: acquisition },
                }
              : unavailable
                ? { retryable: !factsUnavailable || error.retryable }
                : publishing &&
                    error instanceof GitHubPublicationKnownFailure &&
                    "idempotencyKey" in options.params &&
                    error.rejection?.idempotencyKey === options.params.idempotencyKey
                  ? { details: error.rejection }
                  : {}),
          }),
        ...(timedOut && error.logMeta ? [error.logMeta] : []),
      );
    }
  });
}

export const sessionsGitHubHandlers: GatewayRequestHandlers = {
  "sessions.github.action": defineSessionGitHubMethod(
    "sessions.github.action",
    validateGitHubAction,
    async (options) => {
      const { params } = options;
      if (params.action === "create_issue" || params.action === "create_comment") {
        options.respond(true, await postSessionGitHubProjectItem({ ...options, params }));
        return;
      }
      if (params.action === "prepare_pr" || params.action === "refresh_base") {
        await performSessionGitHubPreparation({ ...options, params });
        return;
      }
      if (params.action === "inspect_pr" || params.action === "rebase") {
        await performSelectedGitHubPullRequestAction({ ...options, params });
        return;
      }
      await performSessionGitHubAction({ ...options, params });
    },
  ),
  "sessions.github.publish": defineSessionGitHubMethod(
    "sessions.github.publish",
    validateSessionGitHubPublishParams,
    async (options) => {
      const { params, respond, context, sessionMutationAuthorization } = options;

      const coordinator = context.githubPublicationService;
      if (!coordinator) {
        respondError(
          respond,
          ErrorCodes.UNAVAILABLE,
          "GitHub publication is unavailable on this Gateway",
        );
        return;
      }
      const caller = getGatewayToolCallerIdentity();
      caller?.assertToolAllowed?.("github_publish");
      const sessionKey = caller?.sessionKey ?? params.sessionKey;
      if (
        !sessionKey ||
        (caller && params.sessionKey && params.sessionKey !== caller.sessionKey) ||
        (caller &&
          params.agentId &&
          normalizeAgentId(params.agentId) !== normalizeAgentId(caller.agentId))
      ) {
        respondError(respond, ErrorCodes.INVALID_REQUEST, "GitHub publication session is invalid");
        return;
      }
      const agentId = caller?.agentId ?? params.agentId;
      const participant =
        sessionMutationAuthorization?.participationCeiling ??
        readParticipantPublicationAuthority("sessions.github.publish", params)
          ?.participationCeiling;
      if (participant && params.selection && params.selection.source !== "shared") {
        throw new Error(
          "Participant publication uses the shared publisher; account selection is unavailable.",
        );
      }
      if (!participant && params.selection?.source === "personal") {
        if (params.pullRequestUrl !== undefined) {
          throw new Error("Updating a named PR requires shared publication.");
        }
        if (params.workspacePath !== undefined) {
          throw new Error("workspacePath requires the local agent publication handoff.");
        }
        if (!params.sessionKey) {
          throw new Error("My GitHub publication requires an explicit session.");
        }
        const admitted = await preparePersonalGitHubSessionActionV2(options, {
          sessionKey: params.sessionKey,
          agentId,
        });
        using _ = { [Symbol.dispose]: () => admitted.release() };

        const result = await coordinator.requestPersonalForSessionV2(params, admitted.action);
        admitted.action.assertCurrent();
        respond(true, result);

        return;
      }
      sessionMutationAuthorization?.assertCurrent();
      using selectedSession = await prepareGitHubPublicationSession(sessionKey, {
        agentId,
        fields:
          params.workspacePath === undefined
            ? undefined
            : [
                "sessionId",
                "lifecycleRevision",
                "archivedAt",
                "repositoryWorkspaceId",
                "projectId",
                "worktree",
                "owner",
                "createdActor",
                "visibility",
                "incognito",
                "spawnDepth",
                "inheritedToolAllow",
                "inheritedToolDeny",
                "delegatedToolPolicy",
                "permissionMode",
              ],
      });
      const loaded = selectedSession.loaded;
      if (!loaded.entry?.sessionId) {
        respondError(
          respond,
          ErrorCodes.INVALID_REQUEST,
          "GitHub publication session was not found",
        );
        return;
      }
      const session = {
        sessionKey: loaded.canonicalKey,
        agentId: caller?.agentId ?? loaded.agentId,
      };
      const admitted = await admitGitHubPublicationRequester(session, { request: options });
      using _ = { [Symbol.dispose]: () => admitted.release() };

      if (params.workspacePath !== undefined && admitted.requester.snapshot.participation) {
        const root = admitted.requester.snapshot.participation.ceiling.source.root;
        const sourcePath = await fs.realpath(path.resolve(root, params.workspacePath));
        if (sourcePath !== (await fs.realpath(root))) {
          throw new Error(
            "Participant publication must use this conversation's exact workspace root.",
          );
        }
        admitted.requester.assertCurrent();
      }
      let task: { agentId: string; sessionKey: string } | undefined;
      if (params.workspacePath !== undefined) {
        if (!caller || caller.workspacePrAdoptionSessionId !== loaded.entry.sessionId) {
          throw new Error("Local checkout publication requires an agent handoff.");
        }
        let ownedCheckout = false;
        if (loaded.entry.worktree) {
          using owner = await resolveLocalWorkspaceOwner({
            ...session,
            cfg: context.getRuntimeConfig(),
            assertCurrent: () => {
              selectedSession.readCurrent();
              admitted.requester.assertCurrent();
            },
          });
          const requestedPath = path.isAbsolute(params.workspacePath)
            ? await fs.realpath(params.workspacePath)
            : undefined;
          owner?.assertCurrent();
          ownedCheckout = Boolean(owner && requestedPath && owner.worktree.path === requestedPath);
        }
        if (!ownedCheckout) {
          const cfg = context.getRuntimeConfig();
          const scopes = admitted.requester.snapshot.scopes;
          const managedWorktree = authorizeOperatorScopesForRequiredScope(WRITE_SCOPE, scopes)
            .allowed
            ? await resolveWriteScopedManagedWorktree(params.workspacePath, cfg)
            : undefined;
          const source = managedWorktree
            ? ok<string, ErrorShape>(managedWorktree)
            : await prepareSessionCreateRequestedCwd({
                cfg,
                requestedCwd: params.workspacePath,
                clientPresent: true,
                clientScopes: scopes,
              });
          admitted.requester.assertCurrent();
          if (!source.ok) {
            const missingScope = source.error.code === ErrorCodes.FORBIDDEN;
            throw new Error(
              missingScope
                ? `${source.error.message}. ${PUBLICATION_SOURCE_WITHOUT_ADMIN}`
                : source.error.message,
            );
          }
          const placements = context.workerSessionPlacementService;
          if (!placements?.withLocalWorkspaceReservation) {
            throw new Error("Workspace preparation is unavailable during Gateway startup.");
          }
          task = await placements.withLocalWorkspaceReservation(
            { ...session, sessionId: loaded.entry.sessionId },
            (assertOwned) =>
              prepareGitHubPublicationTaskWorkspace({
                options,
                parent: { ...loaded, entry: loaded.entry! },
                requester: admitted.requester,
                operatorAuthority: admitted.authority,
                source: source.value!,
                idempotencyKey: params.idempotencyKey,
                pullRequestUrl: params.pullRequestUrl,
                expectedPublisher:
                  params.selection?.source === "shared" ? params.selection.expected : undefined,
                policy: caller.workspacePublicationPolicy,
                assertCurrent: () => {
                  selectedSession.readCurrent();
                  assertOwned();
                },
              }),
          );
        }
      } else {
        const receipt = await readSharedGitHubPublication(
          {
            ...session,
            sessionId: loaded.entry.sessionId,
            lifecycleRevision: loaded.entry.lifecycleRevision ?? null,
          },
          { idempotencyKey: params.idempotencyKey },
          () => selectedSession.readCurrent(),
        );
        admitted.requester.assertCurrent();
        if (receipt && receipt.session_key !== session.sessionKey) {
          task = { agentId: receipt.agent_id, sessionKey: receipt.session_key };
        }
      }
      if (task) {
        const runId = caller?.workspacePublicationRunId ?? caller?.operationalRunInstance?.runId;
        const taskRequester = await admitGitHubPublicationRequester(task, {
          transfer: admitted.requester,
          origin: {
            ...session,
            sessionId: loaded.entry.sessionId,
            lifecycleRevision: loaded.entry.lifecycleRevision ?? null,
            ...(runId ? { runId } : {}),
          },
          getCommittedRuntimeConfig: context.getCommittedRuntimeConfig ?? context.getRuntimeConfig,
        });
        using taskLifetime = {
          requester: taskRequester.requester,
          [Symbol.dispose]: taskRequester.release,
        };
        const result = await coordinator.requestForSessionV2({
          ...params,
          ...task,
          requester: taskLifetime.requester,
        });
        admitted.requester.assertCurrent();
        selectedSession.readCurrent();
        respond(true, result);
        return;
      }
      selectedSession.readCurrent();
      selectedSession.release();
      const result = await coordinator.requestForSessionV2({
        ...params,
        ...session,
        requester: admitted.requester,
        ...(caller?.operationalRunInstance?.runId
          ? { expectedRunId: caller.operationalRunInstance.runId }
          : {}),
      });
      admitted.requester.assertCurrent();
      respond(true, result);
    },
  ),
  "sessions.github.readiness": defineSessionGitHubMethod(
    "sessions.github.readiness",
    validateSessionGitHubReadinessParams,
    async (options) => {
      const deadline = new AbortController();
      const result = await raceWithTimeout(
        () => readGitHubPublicationReadiness(options, options.params, deadline.signal),
        GITHUB_OPTIONS_TIMEOUT_MS,
        () => {
          const error = new GitHubOptionsTimeoutError();
          deadline.abort(error);
          throw error;
        },
        { ref: false },
      );
      options.respond(true, result);
    },
  ),
  "sessions.github.options": defineSessionGitHubMethod(
    "sessions.github.options",
    validateSessionGitHubOptionsParams,
    async (options) => {
      const deadline = new AbortController();
      const reads = trackOptionsReads();
      await raceWithTimeout(
        async () => {
          using read = await reads.measure("session", () =>
            prepareGitHubPublicationOptionsRead(options, options.params, deadline.signal),
          );

          const coordinator = options.context.githubPublicationService;
          if (!coordinator) {
            options.respond(false, undefined, publicationStateUnavailableError());
            return;
          }
          const service = options.context.githubOAuthService?.personal;
          if (read.personal.kind === "eligible" && !service) {
            throw new Error("GitHub connections are unavailable; retry after Gateway startup.");
          }
          const action = read.personal.kind === "eligible" ? read.personal.action : null;
          const session = read.currentSession();
          const assertResponseCurrent = () => read.assertSessionUnchanged(session);
          let sharedUnavailableReason: SessionGitHubOptionsResult["sharedUnavailableReason"];
          const [identity, personalSnapshot, pendingPersonal, latestShared] = await Promise.all([
            reads
              .measure("identity", () =>
                prepareCurrentGitHubPublicationOptionsIdentity(
                  read.session.agentId,
                  assertResponseCurrent,
                ),
              )
              .catch((error: unknown) => {
                sharedUnavailableReason =
                  error instanceof GitHubIdentityError ? error.reason : "unverified";
                return null;
              }),
            action ? reads.measure("personalStatus", () => service!.status(action)) : null,
            action
              ? reads.measure("pendingPersonal", () => coordinator.personalPending(action, session))
              : null,
            reads.measure("sharedReceipt", () =>
              coordinator.latestShared(
                session,
                options.params.idempotencyKey,
                read.currentSessionRead,
              ),
            ),
          ]);
          let shared: SessionGitHubOptionsResult["shared"] = identity
            ? {
                source: identity.source,
                accountId: identity.account.accountId,
                login: identity.account.login,
              }
            : null;
          if (shared && read.sessionScoped) {
            const source = await reads.measure("workspace", () =>
              qualifyGitHubPublicationSource(
                session,
                assertResponseCurrent,
                read.currentSessionRead,
              ),
            );
            if (!source.ok) {
              throw source.cause;
            }
            source.assertCurrent();
            if (source.target.kind !== "supported") {
              shared = null;
              sharedUnavailableReason = "unsupported_workspace";
            }
          }
          assertResponseCurrent();
          const personal =
            action && personalSnapshot
              ? service!.revalidateStatus(action, personalSnapshot)
              : personalSnapshot;
          const avatarUrls = {
            ...(shared && identity?.host
              ? { shared: githubAccountAvatarUrl(identity.host, shared.accountId) }
              : {}),
            ...(personal?.account
              ? { personal: githubAccountAvatarUrl("github.com", personal.account.accountId) }
              : {}),
          };
          options.respond(true, {
            personal,
            shared,
            ...(Object.keys(avatarUrls).length ? { avatarUrls } : {}),
            ...(identity?.stale || personal?.stale ? { stale: true } : {}),
            ...(sharedUnavailableReason ? { sharedUnavailableReason } : {}),
            pendingPersonal,
            latestShared,
          });
        },
        GITHUB_OPTIONS_TIMEOUT_MS,
        () => {
          const error = new GitHubOptionsTimeoutError(reads.snapshot());
          deadline.abort(error);
          throw error;
        },
        { ref: false },
      );
    },
  ),
  "sessions.github.status": defineSessionGitHubMethod(
    "sessions.github.status",
    validateSessionGitHubStatusParams,
    async (options) => {
      using read = await prepareGitHubPublicationOptionsRead(options, options.params);

      const service = options.context.githubPublicationService;
      if (!service) {
        options.respond(false, undefined, publicationStateUnavailableError());
        return;
      }
      const prepared =
        read.personal.kind === "eligible"
          ? await service.preparePersonalStatus(options.params.requestId)
          : undefined;
      using _ = { [Symbol.dispose]: () => prepared?.release() };

      const session = read.currentSession();
      const shared = await service.sharedStatus(session, options.params.requestId);
      if (shared) {
        read.assertSessionUnchanged(session);
        options.respond(true, shared);
        return;
      }
      if (read.personal.kind !== "eligible") {
        throw new Error("GitHub publication was not found for this session and caller.");
      }
      const result = await service.personalStatusAsync(
        read.personal.action,
        session,
        options.params.requestId,
        prepared,
      );
      read.assertSessionUnchanged(session);
      options.respond(true, result);
    },
  ),
  "sessions.github.confirm": defineSessionGitHubMethod(
    "sessions.github.confirm",
    validateSessionGitHubConfirmParams,
    async (options) => {
      const service = options.context.githubPublicationService;
      if (!service) {
        throw new Error("GitHub publication is unavailable.");
      }
      const admitted = await preparePersonalGitHubSessionActionV2(options, options.params);
      using _ = { [Symbol.dispose]: () => admitted.release() };

      const result = await service.confirmPersonalV2(options.params, admitted.action);
      admitted.action.assertCurrent();
      options.respond(true, result);
    },
  ),
};
