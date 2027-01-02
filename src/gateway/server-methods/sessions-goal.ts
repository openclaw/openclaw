import { isRecord } from "@openclaw/normalization-core";
import {
  ErrorCodes,
  errorShape,
  validateSessionsGoalClearParams,
  validateSessionsGoalUpdateParams,
  type SessionsGoalClearParams,
  type SessionsGoalUpdateParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { createSessionGoalOperationResult } from "../../config/sessions/goals-operation-policy.js";
import {
  mutateSessionGoal,
  SessionGoalOperationError,
  type SessionGoalOperation,
} from "../../config/sessions/goals-operations.js";
import { captureSessionEntryCurrentCheckAsyncInternal } from "../../config/sessions/session-entry-current-check.js";
import {
  bindExactSessionEntryCheck,
  captureExternalSessionCommitGuard,
  composeSessionSourceAssertion,
  isSessionSourceLocalTo,
  type SessionSourceAssertion,
} from "../../config/sessions/session-source-authority.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import {
  captureSessionTarget,
  runSessionMutation,
} from "../../sessions/session-controller.lifecycle.js";
import { pendingChatSendDedupeKey } from "../server-shared.js";
import { resolvePluginSessionOwnershipError } from "../session-plugin-ownership.js";
import { resolveRequestedSessionAgentId } from "../session-request-agent.js";
import { resolveSessionMutationAuthorizationAsync } from "../session-sharing-authorization-async.js";
import { captureSessionSharingMemoryFacts } from "../session-sharing-incognito.js";
import { captureSessionMutationRouting } from "../session-sharing-preparation.js";
import {
  resolveSessionSharingTargetAsync,
  SessionMutationAuthorizationChangedError,
} from "../session-sharing.js";
import { gatewayClientSessionCreator } from "./gateway-client-identity.js";
import { publishCommittedSessionGoalChange } from "./session-goal-change.js";
import type {
  GatewayRequestHandlerOptions,
  GatewayRequestHandlers,
  SessionMutationAuthorization,
} from "./types.js";
import { defineValidatedGatewayHandler } from "./validation.js";

async function handleSessionGoalMutation(
  options: GatewayRequestHandlerOptions,
  request: SessionsGoalUpdateParams | (SessionsGoalClearParams & { action: "clear" }),
): Promise<void> {
  const { client, context, respond, sessionMutationAuthorization } = options;
  const method = request.action === "clear" ? "sessions.goal.clear" : "sessions.goal.update";
  let targetRead:
    | Awaited<ReturnType<typeof captureSessionEntryCurrentCheckAsyncInternal>>
    | undefined;
  let targetReadTransferred = false;
  try {
    const resolvedAuthorization = options.sessionMutationAuthorization
      ? { authorization: options.sessionMutationAuthorization, error: null }
      : await resolveSessionMutationAuthorizationAsync({
          client,
          method,
          requestParams: request,
          context,
        });
    using authorization = {
      ...resolvedAuthorization,
      [Symbol.dispose]: () => {
        if (!sessionMutationAuthorization) {
          resolvedAuthorization.authorization?.release?.();
        }
      },
    };
    if (authorization.error) {
      respond(false, undefined, authorization.error);
      return;
    }
    const cfg = context.getRuntimeConfig();
    const requestedAgent = resolveRequestedSessionAgentId(cfg, request.sessionKey, request.agentId);
    if (!requestedAgent.ok) {
      respond(false, undefined, requestedAgent.error);
      return;
    }
    const target = await resolveSessionSharingTargetAsync({
      cfg,
      sessionKey: request.sessionKey,
      agentId: requestedAgent.agentId,
    });
    if (!target || (request.sessionId && target.entry.sessionId !== request.sessionId)) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, "Session changed or was removed; refresh its Goal."),
      );
      return;
    }
    const sessionChanged = () =>
      new SessionMutationAuthorizationChangedError(
        errorShape(ErrorCodes.INVALID_REQUEST, "Session changed before its Goal update; retry."),
      );
    const actorFacts = captureSessionSharingMemoryFacts(
      {
        agentId: target.agentId,
        sessionKey: target.storeKey,
        resolved: target,
      },
      () => {
        if (options.hasCurrentClientAuthority?.() === false) {
          throw sessionChanged();
        }
        options.sessionMutationCommitGuard?.();
        options.signal?.throwIfAborted();
      },
      false,
    );
    if (!actorFacts && !isIncognitoSessionKey(target.canonicalKey)) {
      targetRead = await captureSessionEntryCurrentCheckAsyncInternal({
        agentId: target.agentId,
        sessionKey: target.storeKey,
        storePath: target.storePath,
        fields: ["pluginOwnerId"],
        errorMessage: "Session changed before its Goal update; retry.",
      });
    }
    const assertRouting = captureSessionMutationRouting(cfg, sessionChanged, [request]);
    const assertTarget = (
      current: Awaited<ReturnType<typeof resolveSessionSharingTargetAsync>>,
    ) => {
      if (
        !current ||
        current.agentId !== target.agentId ||
        current.storePath !== target.storePath ||
        current.storeKey !== target.storeKey ||
        current.entry.sessionId !== target.entry.sessionId ||
        current.entry.lifecycleRevision !== target.entry.lifecycleRevision
      ) {
        throw sessionChanged();
      }
      const ownershipError = resolvePluginSessionOwnershipError({
        action: "patch",
        entry: current.entry,
        key: current.canonicalKey,
        pluginOwnerId: client?.internal?.pluginRuntimeOwnerId,
      });
      if (ownershipError) {
        throw new SessionMutationAuthorizationChangedError(ownershipError);
      }
    };
    const assertCurrent = () => {
      options.sessionMutationCommitGuard?.();
      authorization.authorization?.assertCurrent();
      if (!actorFacts) {
        assertRouting(context.getRuntimeConfig());
      }
      targetRead?.source.assertScopeCurrent?.();
      assertTarget(
        actorFacts
          ? actorFacts.readCurrent().target
          : targetRead
            ? targetRead.entry
              ? { ...target, entry: targetRead.entry }
              : null
            : null,
      );
    };
    if (!actorFacts) {
      assertCurrent();
    }
    const source: SessionSourceAssertion = targetRead
      ? composeSessionSourceAssertion(
          [
            targetRead.source,
            captureExternalSessionCommitGuard(options.sessionMutationCommitGuard),
            captureExternalSessionCommitGuard(authorization.authorization?.assertCurrent),
          ],
          (assertSources) => {
            assertSources();
            assertCurrent();
          },
        )
      : Object.assign(assertCurrent, {
          async prepareSessionSource() {
            return { assertCurrent, checks: [] };
          },
        });
    const entry = targetRead?.entryCurrent?.source;
    const sharing = authorization.authorization?.assertCurrent;
    if (
      entry &&
      targetRead &&
      isSessionSourceLocalTo(targetRead.source, entry) &&
      (!options.sessionMutationCommitGuard ||
        isSessionSourceLocalTo(options.sessionMutationCommitGuard, entry)) &&
      (!sharing || isSessionSourceLocalTo(sharing, entry))
    ) {
      bindExactSessionEntryCheck(source, entry);
    }
    const identity = { operationId: request.operationId, goalId: request.goalId };
    const resumeAuthorization: SessionMutationAuthorization = {
      retainForRun: authorization.authorization?.retainForRun,
      assertCurrent: source,
      assertTargetCurrent: source,
      takeRelease: () => {
        const releaseSharing =
          authorization.authorization?.takeRelease?.() ??
          authorization.authorization?.retain?.() ??
          authorization.authorization?.release;
        targetReadTransferred = true;
        return () => {
          try {
            targetRead?.release();
          } finally {
            releaseSharing?.();
          }
        };
      },
    };
    const operation = (
      request.action === "edit"
        ? { ...identity, action: "edit", objective: request.objective }
        : request.action === "replace"
          ? {
              ...identity,
              action: "replace",
              objective: request.objective,
              expectedGoalUpdatedAt: request.expectedGoalUpdatedAt,
            }
          : {
              ...identity,
              action: request.action,
              ...("note" in request && request.note ? { note: request.note } : {}),
            }
    ) satisfies SessionGoalOperation;
    const resumeReplay =
      request.action === "resume" &&
      (context.dedupe.has(`chat:${request.operationId}`) ||
        context.dedupe.has(pendingChatSendDedupeKey(request.operationId)));
    const committed = resumeReplay
      ? {
          result: createSessionGoalOperationResult(
            target.entry.sessionId,
            operation,
            target.entry.goal,
          ),
          sessionEntry: undefined,
        }
      : await runSessionMutation({
          target: captureSessionTarget({
            storeScope: target.storePath,
            sessionKey: target.storeKey,
            agentId: target.agentId,
            incarnation: target.entry.sessionId,
          }),
          requiredSessionId: target.entry.sessionId,
          policy: "allow-live",
          assertCurrent: source,
          run: () =>
            mutateSessionGoal({
              agentId: target.agentId,
              sessionKey: target.storeKey,
              storePath: target.storePath,
              expectedSessionId: target.entry.sessionId,
              operation,
              assertCurrent: source,
            }),
        });
    if (committed.sessionEntry) {
      await publishCommittedSessionGoalChange(context, {
        sessionKey: target.canonicalKey,
        agentId: target.agentId,
        entry: committed.sessionEntry,
        actor: gatewayClientSessionCreator(client),
        summary: `goal ${request.action}`,
      });
    }
    if (request.action !== "resume") {
      respond(true, committed.result, undefined);
      return;
    }
    const { handleSessionGoalContinuationChat } = await import("./chat-send-handler.js");
    const message =
      "Continue pursuing the current goal.\nBefore continuing, call get_goal to read its current objective and constraints.";
    await handleSessionGoalContinuationChat({
      ...options,
      sessionMutationAuthorization: resumeAuthorization,
      params: {
        sessionKey: target.canonicalKey,
        agentId: target.agentId,
        sessionId: target.entry.sessionId,
        message: request.note ? `${message}\nOperator note: ${request.note}` : message,
        idempotencyKey: request.operationId,
        deliver: false,
      },
      respond: (ok, payload, error, meta) => {
        if (ok) {
          const runId = isRecord(payload) ? payload.runId : undefined;
          respond(
            true,
            {
              ...committed.result,
              status: "started",
              ...(typeof runId === "string" ? { runId } : {}),
            },
            undefined,
            meta,
          );
        } else if (isRecord(error?.details) && error.details.reason === "goal-session-busy") {
          respond(true, committed.result, undefined, meta);
        } else {
          respond(false, payload, error, meta);
        }
      },
    });
  } catch (error) {
    if (error instanceof SessionMutationAuthorizationChangedError) {
      respond(false, undefined, error.error);
    } else if (error instanceof SessionGoalOperationError) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.INVALID_REQUEST, error.message, {
          details: { code: "GOAL_OPERATION_REJECTED", reason: error.code },
        }),
      );
    } else {
      context.logGateway.warn(`Goal update failed: ${String(error)}`);
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.UNAVAILABLE, "Unable to update the Goal; retry the request."),
      );
    }
  } finally {
    if (!targetReadTransferred) {
      targetRead?.release();
    }
  }
}

export const sessionGoalHandlers: GatewayRequestHandlers = {
  "sessions.goal.update": defineValidatedGatewayHandler(
    "sessions.goal.update",
    validateSessionsGoalUpdateParams,
    (options) => handleSessionGoalMutation(options, options.params),
  ),
  "sessions.goal.clear": defineValidatedGatewayHandler(
    "sessions.goal.clear",
    validateSessionsGoalClearParams,
    (options) => handleSessionGoalMutation(options, { ...options.params, action: "clear" }),
  ),
};
