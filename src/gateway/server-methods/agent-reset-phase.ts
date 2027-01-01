import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import {
  ErrorCodes,
  errorShape,
  type ErrorShape,
  missingScopeErrorShape,
} from "../../../packages/gateway-protocol/src/index.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { assertAgentRunLifecycleGenerationCurrent } from "../../infra/agent-events.js";
import { assertPreparedSkillLibrarySelection } from "../../skills/library/selection.js";
import { matchAgentSessionResetCommand } from "../agent-command-policy.js";
import { setGatewayDedupeEntries } from "../agent-turn/agent-dedupe.js";
import { prepareGatewayOperatorRunAuthority } from "../operator-run-authority.js";
import { ADMIN_SCOPE, hasGatewayAdminScope } from "../operator-scopes.js";
import { resolveAgentRunSessionCreation } from "../session-creation-provenance.js";
import { performGatewaySessionReset } from "../session-reset-service.js";
import { prepareSkillLibrarySessionCreation } from "../skill-library-session.js";
import { formatForLog } from "../ws-log.js";
import type { AgentRunRequest } from "./agent-request-types.js";
import {
  buildBareSessionResetResponse,
  loadBareSessionResetDeliverySession,
  resolveBareSessionResetResult,
} from "./agent-session-reset.js";
import { emitSessionsChanged } from "./session-change-event.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

export type CommittedResetCompletion = {
  reason: "new" | "reset";
  sessionId?: string;
  sessionKey: string;
  agentId?: string;
  followUpPending: boolean;
  replyError?: ErrorShape;
};

type AgentResetPhaseResult = {
  stop: boolean;
  accepted: boolean;
  requestedSessionKey?: string;
  resolvedSessionId?: string;
  effectiveTranscriptInputText: string;
  message: string;
};

export async function runAgentResetPhase(params: {
  assertAdmissionCurrent?: () => void;
  request: AgentRunRequest;
  cfg: OpenClawConfig;
  requestedSessionKey?: string;
  resolvedSessionId?: string;
  effectiveTranscriptInputText: string;
  message: string;
  agentId?: string;
  sessionKeyFromTo?: string;
  lifecycleGeneration: string;
  runId: string;
  agentDedupeKeys: readonly string[];
  client: GatewayRequestHandlerOptions["client"];
  context: GatewayRequestHandlerOptions["context"];
  respond: GatewayRequestHandlerOptions["respond"];
  setCommittedResetCompletion: (completion: CommittedResetCompletion) => void;
}): Promise<AgentResetPhaseResult> {
  const base = {
    requestedSessionKey: params.requestedSessionKey,
    resolvedSessionId: params.resolvedSessionId,
    effectiveTranscriptInputText: params.effectiveTranscriptInputText,
    message: params.message,
  };
  const resetCommandMatch = matchAgentSessionResetCommand(
    params.message,
    params.runId,
    params.client,
  );
  if (!resetCommandMatch || !params.requestedSessionKey) {
    return { ...base, stop: false, accepted: false };
  }
  const requestedSessionKey = params.requestedSessionKey;
  const postResetMessage = normalizeOptionalString(resetCommandMatch[2]) ?? "";
  if (!hasGatewayAdminScope(params.client)) {
    params.respond(
      false,
      undefined,
      missingScopeErrorShape({ missingScope: ADMIN_SCOPE, requiredScopes: [ADMIN_SCOPE] }),
    );
    return { ...base, stop: true, accepted: false };
  }
  const resetReason =
    normalizeOptionalLowercaseString(resetCommandMatch[1]) === "new" ? "new" : "reset";
  params.assertAdmissionCurrent?.();
  const creation = await prepareSkillLibrarySessionCreation(
    params.client,
    params.context.getRuntimeConfig,
    resolveAgentRunSessionCreation(params.client),
  );
  const captured = await prepareGatewayOperatorRunAuthority({
    client: params.client,
    context: params.context,
    invocationAuthority: { assertCurrent: () => params.assertAdmissionCurrent?.() },
  });
  const resetResult = await (async () => {
    try {
      return await performGatewaySessionReset({
        operatorAuthority: captured?.authority,
        key: requestedSessionKey,
        requestId: params.runId,
        ...(params.agentId ? { agentId: params.agentId } : {}),
        reason: resetReason,
        commandSource: "gateway:agent",
        armSessionDiffBaselineCapture: true,
        creation,
        ...(params.client?.authenticatedUserProfile?.profileId
          ? { requestingOperatorProfileId: params.client.authenticatedUserProfile.profileId }
          : {}),
        ...(params.client?.internal?.operatorRoleActor
          ? { operatorRoleActor: params.client.internal.operatorRoleActor }
          : {}),
        assertCurrent: () => {
          params.assertAdmissionCurrent?.();
          assertAgentRunLifecycleGenerationCurrent(params.lifecycleGeneration);
          assertPreparedSkillLibrarySelection(creation.skillLibrarySelections);
        },
        onCommitted: (commit) => {
          params.setCommittedResetCompletion({
            reason: resetReason,
            sessionId: commit.sessionId,
            sessionKey: commit.key,
            agentId: params.agentId,
            followUpPending: Boolean(postResetMessage),
          });
        },
      });
    } finally {
      captured?.release();
    }
  })();
  if (!resetResult.ok) {
    params.respond(false, undefined, resetResult.error);
    return { ...base, stop: true, accepted: false };
  }
  const resetSessionId =
    "incognitoDeleted" in resetResult ? undefined : resetResult.entry.sessionId;
  const next = {
    ...base,
    requestedSessionKey: resetResult.key,
    resolvedSessionId: resetSessionId ?? params.resolvedSessionId,
  };
  const completion: CommittedResetCompletion = {
    reason: resetReason,
    sessionId: resetSessionId,
    sessionKey: resetResult.key,
    agentId: params.agentId,
    followUpPending: Boolean(postResetMessage),
  };
  params.setCommittedResetCompletion(completion);
  params.assertAdmissionCurrent?.();
  if (postResetMessage) {
    return {
      ...next,
      stop: false,
      accepted: false,
      effectiveTranscriptInputText: postResetMessage,
      message: postResetMessage,
    };
  }

  const repeated = "repeated" in resetResult;
  const deliver = params.request.deliver === true && !repeated;
  try {
    const deliverySession = deliver
      ? await loadBareSessionResetDeliverySession({
          sessionKey: resetResult.key,
          ...(params.agentId ? { agentId: params.agentId } : {}),
        })
      : undefined;
    const resetAckResult = await resolveBareSessionResetResult({
      cfg: deliverySession?.cfg ?? params.cfg,
      context: params.context,
      reason: resetReason,
      sessionId: resetSessionId,
      sessionKey: resetResult.key,
      agentId: deliverySession?.agentId ?? params.agentId,
      sessionEntry: deliverySession?.entry,
      request: {
        ...params.request,
        deliver,
        ...(params.sessionKeyFromTo ? { to: undefined } : {}),
      },
      runId: params.runId,
      assertCurrent: () => {
        params.assertAdmissionCurrent?.();
        assertAgentRunLifecycleGenerationCurrent(params.lifecycleGeneration);
      },
    });
    params.assertAdmissionCurrent?.();
    const responsePayload = buildBareSessionResetResponse({
      runId: params.runId,
      result: resetAckResult,
    });
    setGatewayDedupeEntries({
      dedupe: params.context.dedupe,
      keys: params.agentDedupeKeys,
      entry: { ts: Date.now(), ok: true, payload: responsePayload },
    });
    params.respond(true, responsePayload, undefined, { runId: params.runId });
    if (!repeated) {
      emitSessionsChanged(params.context, {
        sessionKey: resetResult.key,
        ...(params.agentId ? { agentId: params.agentId } : {}),
        reason: resetReason,
      });
    }
    return { ...next, stop: true, accepted: true };
  } catch (err) {
    const error = errorShape(ErrorCodes.INVALID_REQUEST, formatForLog(err));
    if (params.request.deliver === true) {
      params.setCommittedResetCompletion({ ...completion, replyError: error });
    }
    params.respond(false, undefined, error);
    return { ...next, stop: true, accepted: false };
  }
}
