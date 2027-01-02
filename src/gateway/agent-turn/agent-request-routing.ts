import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  ErrorCodes,
  errorShape,
  type ErrorShape,
} from "../../../packages/gateway-protocol/src/index.js";
import { isExecApprovalFollowupSessionRebound } from "../../agents/bash-tools.exec-approval-followup-state.js";
import {
  resolveExistingSessionKeyForRequest,
  resolveSessionKeyForRequestCore,
} from "../../agents/command/session.js";
import { resolveExplicitAgentSessionKey } from "../../config/sessions.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { emitDiagnosticEvent } from "../../infra/diagnostic-events.js";
import { resolveAgentExplicitRecipientSession } from "../../infra/outbound/agent-delivery.js";
import { classifySessionKeyShape } from "../../routing/session-key.js";
import {
  waitForAgentDatabaseWriteAdmission,
  waitForAgentInputAdmission,
} from "../../state/agent-database-preparation-context.js";
import {
  isDeliverableMessageChannel,
  normalizeMessageChannel,
} from "../../utils/message-channel.js";
import {
  validateExpectedExistingSessionTarget,
  type ExpectedExistingSessionConstraint,
} from "../server-methods/agent-expected-session.js";
import type { AgentRunRequest } from "../server-methods/agent-request-types.js";
import { normalizeRpcAttachmentsToChatAttachments } from "../server-methods/attachment-normalize.js";
import type { GatewayRequestHandlerOptions } from "../server-methods/types.js";
import { resolveRequestedSessionAgentId } from "../session-request-agent.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "../session-utils-store-worker.js";
import { resolveSessionStoreKey } from "../session-utils.js";
import { formatForLog } from "../ws-log.js";
import { setGatewayDedupeEntries } from "./agent-dedupe.js";
import { respondUnavailableAgentSession } from "./agent-handler-helpers.js";
import type { AgentTurnContext } from "./types.js";

type ExplicitRecipientSession = Awaited<ReturnType<typeof resolveAgentExplicitRecipientSession>>;

export async function prepareAgentRequestRouting(params: {
  admissionSignal?: AbortSignal;
  request: AgentRunRequest;
  cfg: OpenClawConfig;
  knownAgents: string[];
  requestedAgentId?: string;
  expectedSession?: ExpectedExistingSessionConstraint;
  isRawModelRun: boolean;
  execApprovalFollowupApprovalId?: string;
  runId: string;
  agentDedupeKeys: string[];
  context: AgentTurnContext;
  respond: GatewayRequestHandlerOptions["respond"];
  reserveDedupe: (sessionKey?: string, agentId?: string) => void;
  bindDedupeSessionTarget: (target: {
    sessionKey: string;
    agentId?: string;
    sessionId?: string;
  }) => void;
  clearDedupe: () => void;
  authorizeSession: (
    loaded: Awaited<ReturnType<typeof loadGatewaySessionEntryReadOnlyInWorker>>,
  ) => Promise<ErrorShape | null | undefined>;
  assertCurrent?: () => void;
}) {
  const rejectInvalidRequest = (message: string): undefined => {
    params.respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, message));
    return undefined;
  };
  const normalizedAttachments = normalizeRpcAttachmentsToChatAttachments(
    params.request.attachments,
  );
  const { knownAgents } = params;
  let agentId = params.requestedAgentId;
  const requestedSessionKeyParam = normalizeOptionalString(params.request.sessionKey);
  const requestedSessionId = normalizeOptionalString(params.request.sessionId);
  const requestedToRaw = normalizeOptionalString(params.request.to);
  const sessionKeyFromTo =
    !requestedSessionKeyParam &&
    !requestedSessionId &&
    classifySessionKeyShape(requestedToRaw) === "agent"
      ? requestedToRaw
      : undefined;
  const requestedSessionKeyRaw = requestedSessionKeyParam ?? sessionKeyFromTo;
  const agentSelectionKey =
    requestedSessionKeyRaw ?? (!requestedSessionId && !agentId ? "main" : undefined);
  if (agentSelectionKey) {
    const requestedSessionAgent = resolveRequestedSessionAgentId(
      params.cfg,
      agentSelectionKey,
      agentId,
    );
    if (!requestedSessionAgent.ok) {
      params.respond(false, undefined, requestedSessionAgent.error);
      return undefined;
    }
    agentId = requestedSessionAgent.agentId;
  }
  let sessionIdTarget: Awaited<ReturnType<typeof resolveExistingSessionKeyForRequest>> | undefined;
  if (requestedSessionId && !requestedSessionKeyRaw) {
    try {
      params.reserveDedupe(undefined, agentId);
      const resolveSessionId = params.request.createSessionIfMissing
        ? resolveSessionKeyForRequestCore
        : resolveExistingSessionKeyForRequest;
      sessionIdTarget = await resolveSessionId({
        cfg: params.cfg,
        sessionId: requestedSessionId,
        agentId,
      });
      agentId = sessionIdTarget.agentId ?? agentId;
    } catch (error) {
      params.assertCurrent?.();
      params.clearDedupe();
      return rejectInvalidRequest(formatForLog(error));
    }
  }
  const explicitRecipientChannel = normalizeMessageChannel(params.request.channel);
  const explicitRecipient =
    !requestedSessionKeyRaw &&
    !requestedSessionId &&
    agentId &&
    explicitRecipientChannel &&
    isDeliverableMessageChannel(explicitRecipientChannel) &&
    requestedToRaw
      ? { agentId, channel: explicitRecipientChannel, to: requestedToRaw }
      : undefined;
  let explicitRecipientSession: ExplicitRecipientSession | undefined;
  if (explicitRecipient) {
    params.reserveDedupe(undefined, explicitRecipient.agentId);
    try {
      explicitRecipientSession = await resolveAgentExplicitRecipientSession({
        cfg: params.cfg,
        ...explicitRecipient,
        accountId: normalizeOptionalString(params.request.accountId),
        threadId: params.request.threadId,
      });
    } catch (error) {
      params.assertCurrent?.();
      params.clearDedupe();
      return rejectInvalidRequest(formatForLog(error));
    }
  }
  if (sessionIdTarget || explicitRecipient) {
    params.assertCurrent?.();
  }
  if (explicitRecipientSession?.error) {
    params.clearDedupe();
    return rejectInvalidRequest(explicitRecipientSession.error.message);
  }
  const requestedSessionKey =
    requestedSessionKeyRaw ??
    sessionIdTarget?.sessionKey ??
    explicitRecipientSession?.sessionKey ??
    (!requestedSessionId
      ? resolveExplicitAgentSessionKey({
          cfg: params.cfg,
          agentId: params.requestedAgentId ? agentId : undefined,
        })
      : undefined);
  const expectedSessionTargetError = validateExpectedExistingSessionTarget({
    constraint: params.expectedSession,
    requestedSessionId,
    requestedSessionKey,
  });
  if (expectedSessionTargetError) {
    params.clearDedupe();
    return rejectInvalidRequest(expectedSessionTargetError);
  }
  let loaded: Awaited<ReturnType<typeof loadGatewaySessionEntryReadOnlyInWorker>> | undefined;
  if (requestedSessionKey) {
    params.reserveDedupe(requestedSessionKey, agentId);
    try {
      const owner = params.context.resolveGatewayContext?.()?.agentDatabaseStartup;
      if (agentId && owner?.hasPendingAgents) {
        await waitForAgentDatabaseWriteAdmission(agentId, {
          owner,
          signal: params.admissionSignal,
        });
      }
      const lookup = {
        cfg: params.cfg,
        key: requestedSessionKey,
        agentId,
        projection: "list" as const,
        excludeInternalEffects: true,
        assertActive: params.assertCurrent,
      };
      if (owner?.hasPendingAgents) {
        const target = await loadGatewaySessionEntryReadOnlyInWorker(lookup);
        const refusal = await params.authorizeSession(target);
        if (refusal) {
          params.clearDedupe();
          params.respond(false, undefined, refusal);
          return undefined;
        }
        params.assertCurrent?.();
        await waitForAgentInputAdmission(target.agentId, {
          cfg: params.cfg,
          sessionKey: target.canonicalKey,
          signal: params.admissionSignal,
          owner,
          rejectWhileAccessUnavailable: true,
        });
        params.assertCurrent?.();
      }
      loaded = await loadGatewaySessionEntryReadOnlyInWorker(lookup);
      const unavailable = respondUnavailableAgentSession({
        loaded,
        requestedSessionId,
        isRawModelRun: params.isRawModelRun,
        respond: params.respond,
        assertCurrent: params.assertCurrent,
      });
      if (unavailable instanceof Promise ? await unavailable : unavailable) {
        params.clearDedupe();
        return undefined;
      }
    } catch (error) {
      params.clearDedupe();
      throw error;
    }
  }
  const acceptedSessionId = params.request.acceptedSessionId;
  if (acceptedSessionId && loaded?.entry?.sessionId !== acceptedSessionId) {
    params.clearDedupe();
    return rejectInvalidRequest(
      "Your message already arrived, but its chat was deleted or replaced since. It was not run again.",
    );
  }
  if (params.execApprovalFollowupApprovalId && requestedSessionKeyRaw) {
    const expectedSessionId = normalizeOptionalString(
      params.request.execApprovalFollowupExpectedSessionId,
    );
    const currentSessionId = normalizeOptionalString(loaded?.entry?.sessionId);
    if (
      isExecApprovalFollowupSessionRebound({
        expectedSessionId,
        resolvedSessionId: currentSessionId,
      })
    ) {
      emitDiagnosticEvent({
        type: "exec.approval.followup_suppressed",
        approvalId: params.execApprovalFollowupApprovalId,
        reason: "session_rebound",
        phase: "gateway_preflight",
      });
      params.context.logGateway.info(
        `Dropping stale exec approval followup ${params.execApprovalFollowupApprovalId}: session ${requestedSessionKeyRaw} rebound (expected ${expectedSessionId}, current ${currentSessionId}) before the approval resolved`,
      );
      const droppedPayload = {
        runId: params.runId,
        status: "ok" as const,
        summary: "exec approval followup dropped: session was reset before the approval resolved",
      };
      setGatewayDedupeEntries({
        dedupe: params.context.dedupe,
        keys: params.agentDedupeKeys,
        entry: { ts: Date.now(), ok: true, payload: droppedPayload },
      });
      params.respond(true, droppedPayload, undefined, { runId: params.runId });
      return undefined;
    }
  }
  const preAcceptedReservedSessionKey =
    requestedSessionKey &&
    resolveSessionStoreKey({
      cfg: params.cfg,
      sessionKey: requestedSessionKey,
      storeAgentId: agentId,
    }) === "global"
      ? "global"
      : requestedSessionKey;
  params.reserveDedupe(preAcceptedReservedSessionKey, agentId);
  if (loaded) {
    params.bindDedupeSessionTarget({
      sessionKey: loaded.canonicalKey,
      agentId,
      sessionId: loaded.entry?.sessionId,
    });
  }
  return {
    normalizedAttachments,
    requestedBestEffortDeliver: params.request.bestEffortDeliver,
    knownAgents,
    agentId,
    requestedSessionId,
    requestedToRaw,
    sessionKeyFromTo,
    requestedSessionKeyRaw,
    requestedSessionKey,
    explicitRecipientSession,
    preAcceptedReservedSessionKey,
    preAttachmentSession: loaded?.entry
      ? { canonicalKey: loaded.canonicalKey, sessionId: loaded.entry.sessionId }
      : undefined,
  };
}
