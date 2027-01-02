import {
  asOptionalObjectRecord,
  asOptionalRecord,
} from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { isGatewayRestartUnavailableError } from "../../../../packages/gateway-protocol/src/restart-unavailable.js";
import { completionRequiresMessageToolDelivery } from "../../../auto-reply/reply/completion-delivery-policy.js";
import { matchesPersistedClientRunId } from "../../../config/sessions/terminal-status.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import type { PreparedSessionRun } from "../../../gateway/in-process-session-run.js";
import { sourceDeliveryTargetsMatch } from "../../../infra/outbound/source-delivery-plan.js";
import { deriveSessionChatTypeFromKey } from "../../../sessions/session-chat-type-shared.js";
import { isNonTerminalAgentRunStatus } from "../../../shared/agent-run-status.js";
import {
  INTERNAL_MESSAGE_CHANNEL,
  normalizeMessageChannel,
} from "../../../utils/message-channel.js";
import { normalizeAgentRunTerminalDeliverySnapshot } from "../../agent-run-terminal-delivery.js";
import { buildAgentRunTerminalOutcomeFromWaitResult } from "../../agent-run-terminal-outcome.js";
import { normalizeAgentRunTerminalReplySnapshot } from "../../agent-run-terminal-reply.js";
import { OPENCLAW_AGENT_RUNTIME_ID } from "../../agent-runtime-id.js";
import {
  CODE_MODE_EXEC_TOOL_NAME,
  CODE_MODE_WAIT_TOOL_NAME,
} from "../../code-mode-control-tools.js";
import { TOOL_CALL_RAW_TOOL_NAME } from "../../core-tool-facts.js";
import {
  hasCommittedSourceReplyDeliveryEvidence,
  hasMessagingToolDeliveryEvidence,
  hasUnaccountedMessagingToolAggregateEvidence,
  resolveExplicitFinalSourceReplyDeliveryEvidence,
  getAgentCommandDeliveryFailure,
  getGatewayAgentResult,
  hasCommittedOutboundDeliveryEvidence,
  getAutomaticDeliveryEvidence,
} from "../../embedded-agent-runner/delivery-evidence.js";
import { hasVisibleAgentPayload } from "../../embedded-agent-runner/message-visibility.js";
import {
  hasFailedSubagentNoOutputCompletion,
  hasVisibleCompletionResult,
} from "../../internal-event-contract.js";
import type { ReplyExpectation } from "../../reply-completion.js";
import { stripOpenClawMcpToolPrefix } from "../../tool-display-call.js";
import {
  failedBeforeVisibleReply,
  summarizeDeliveryError,
} from "./subagent-announce-delivery-retry.js";
import type {
  SubagentAnnounceDirectParams,
  SubagentAnnounceDeliveryResult,
} from "./subagent-announce-dispatch.js";
import { resolveExactSubagentCompletionEvent } from "./subagent-announce-handoff.js";
import { inferDeliveryTargetChatType, type DeliveryContext } from "./subagent-announce-origin.js";

export type DirectAnnounceResponseContext = {
  params: {
    sourceTool?: string;
    expectsCompletionMessage: boolean;
    requesterIsSubagent: boolean;
  };
  parentOnly: boolean;
  requesterSessionBound: boolean;
  boundReview?: PreparedSessionRun;
  replyExpectation: ReplyExpectation | undefined;
  deliveryTarget: Parameters<typeof hasMessagingToolDeliveryToSource>[1];
  shouldDeliverAgentFinal: boolean;
  requiresMessageToolDelivery: boolean;
  isSubagentCompletion: boolean;
  hasSuccessfulTrustedSubagentNoOutputCompletion: boolean;
  hasRequiredSubagentNoOutputCompletion: boolean;
  subagentDirectMessageCompletionRequiresMessageTool: boolean;
  effectiveDirectOrigin: DeliveryContext | undefined;
  requesterSessionOrigin: DeliveryContext | undefined;
};

export type AnnounceResponseDecision =
  | SubagentAnnounceDeliveryResult
  | {
      action: "send-text";
      agentResult?: { payloads?: unknown };
      unavailable: AnnounceResponseDecision;
    };

export function resolveDirectAnnounceResponse(
  context: DirectAnnounceResponseContext,
  directAnnounceResponse: unknown,
): AnnounceResponseDecision {
  const {
    params,
    parentOnly,
    effectiveDirectOrigin,
    shouldDeliverAgentFinal,
    requiresMessageToolDelivery,
    isSubagentCompletion,
    hasSuccessfulTrustedSubagentNoOutputCompletion,
  } = context;
  if (isGatewayAgentRunPending(directAnnounceResponse)) {
    return parentOnly || params.sourceTool === "subagent_settle"
      ? { delivered: false, path: "queued", reason: "requester_turn_pending" }
      : { delivered: true, path: "direct" };
  }

  if (parentOnly) {
    const delivery = resolvePrivateCompletionDeliveryResult(
      asOptionalRecord(directAnnounceResponse),
      params.requesterIsSubagent ? undefined : effectiveDirectOrigin,
    );
    if (delivery.delivered && context.boundReview) {
      delivery.requesterReview = readAnnounceResponseFacts(
        context,
        directAnnounceResponse,
      ).requesterReview;
    }
    return delivery;
  }
  const facts = readAnnounceResponseFacts(context, directAnnounceResponse);
  const {
    directAnnounceResult,
    hasFinalMessagingToolDelivery,
    hasMessagingToolDelivery,
    hasIntentionalSilentCompletionReply,
    hasVisibleNonSilentGatewayPayload,
    requesterCompletedSuccessfully,
    automaticEvidence,
    hasCompletionSideEffect,
    missingVisibleReplyResult,
    requiresAutomaticFinalReceipt,
    directDeliveryFailure,
    terminalDelivery,
    automaticFinalDelivered,
  } = facts;
  if (
    directDeliveryFailure &&
    !(requiresAutomaticFinalReceipt ? hasFinalMessagingToolDelivery : hasMessagingToolDelivery)
  ) {
    return {
      delivered: false,
      path: "direct",
      error: directDeliveryFailure,
      ...(requesterCompletedSuccessfully ? { finalAssistantVisibleText: "" } : {}),
    };
  }
  if (
    (isSubagentCompletion || params.sourceTool === "subagent_settle") &&
    facts.requesterFinished &&
    !hasVisibleNonSilentGatewayPayload
  ) {
    const delivered = buildRequesterCompletionDeliveryResult(
      hasFinalMessagingToolDelivery,
      directAnnounceResult?.meta?.finalAssistantVisibleText,
    );
    if (
      directAnnounceResult &&
      !hasFinalMessagingToolDelivery &&
      !automaticFinalDelivered &&
      !automaticEvidence.mayHaveSent &&
      sentNothing(directAnnounceResult)
    ) {
      delivered.requesterVisibleFinalDelivered = false;
    }
    return delivered;
  }
  if (
    requiresAutomaticFinalReceipt &&
    !hasFinalMessagingToolDelivery &&
    terminalDelivery?.status === "suppressed" &&
    (automaticEvidence.mayHaveSent || automaticEvidence.suppressionReason !== "no_visible_payload")
  ) {
    if (
      automaticEvidence.suppressionReason === "message_tool_only" &&
      !automaticEvidence.mayHaveSent &&
      (!requesterCompletedSuccessfully ||
        directAnnounceResult?.meta?.yielded === true ||
        directAnnounceResult?.meta?.continuationPending === true)
    ) {
      return missingVisibleReplyResult();
    }
    return {
      delivered: false,
      path: "direct",
      reason: automaticEvidence.mayHaveSent ? undefined : "delivery_suppressed",
      ...(requesterCompletedSuccessfully ? { finalAssistantVisibleText: "" } : {}),
      error: automaticEvidence.mayHaveSent
        ? "automatic completion delivery could not be confirmed"
        : (automaticEvidence.suppressionReason ?? "automatic completion delivery suppressed"),
    };
  }
  if (
    requesterCompletedSuccessfully &&
    directAnnounceResult?.meta?.yielded === true &&
    !automaticFinalDelivered
  ) {
    if (
      directAnnounceResult.requesterContinuationSettled === true &&
      !hasFinalMessagingToolDelivery &&
      !hasVisibleNonSilentGatewayPayload
    ) {
      return { delivered: true, path: "direct" };
    }
    if (
      isSubagentCompletion &&
      params.expectsCompletionMessage &&
      requiresMessageToolDelivery &&
      !hasMessagingToolDelivery
    ) {
      return { delivered: false, path: "queued", reason: "completion_handoff_pending" };
    }
  }

  if (
    params.expectsCompletionMessage &&
    shouldDeliverAgentFinal &&
    isSubagentCompletion &&
    !hasVisibleNonSilentGatewayPayload &&
    !hasIntentionalSilentCompletionReply &&
    !hasMessagingToolDelivery
  ) {
    return {
      action: "send-text",
      agentResult: directAnnounceResult ?? undefined,
      unavailable:
        hasSuccessfulTrustedSubagentNoOutputCompletion && !hasCompletionSideEffect
          ? missingVisibleReplyResult()
          : resolveVisibleAnnounceResponse(context, facts),
    };
  }
  return resolveVisibleAnnounceResponse(context, facts);
}

export function resolveFailedAnnounceResponse(
  context: Pick<
    DirectAnnounceResponseContext,
    | "params"
    | "shouldDeliverAgentFinal"
    | "subagentDirectMessageCompletionRequiresMessageTool"
    | "isSubagentCompletion"
  >,
  error: unknown,
): AnnounceResponseDecision {
  const failure: SubagentAnnounceDeliveryResult = {
    delivered: false,
    path: "direct",
    error: summarizeDeliveryError(error),
  };
  if (context.params.sourceTool === "subagent_settle" && isGatewayRestartUnavailableError(error)) {
    return { ...failure, reason: "gateway_restarting" };
  }
  return context.params.expectsCompletionMessage &&
    (context.shouldDeliverAgentFinal ||
      context.subagentDirectMessageCompletionRequiresMessageTool) &&
    context.isSubagentCompletion &&
    failedBeforeVisibleReply(error)
    ? { action: "send-text", unavailable: failure }
    : failure;
}

export type SubagentAnnounceFlowOutcome =
  | "delivered"
  | "session_queued"
  | "requester_waiting"
  | "awaiting_descendants"
  | "undelivered";

export function isDurableAnnounceDelivery(delivery: SubagentAnnounceDeliveryResult): boolean {
  if (!delivery.delivered) {
    return false;
  }
  if (delivery.path === "steered") {
    return true;
  }
  if (delivery.path !== "direct") {
    return false;
  }
  const phases = Array.isArray(delivery.phases) ? delivery.phases : undefined;
  return (
    !phases ||
    phases.some(
      (phase) => phase.phase === "direct-primary" && phase.delivered && phase.path === "direct",
    )
  );
}

export function resolveAnnounceCleanupOutcome(
  outcome: SubagentAnnounceFlowOutcome,
  facts: { delivered: boolean; handedOff: boolean },
): SubagentAnnounceFlowOutcome {
  if (facts.delivered) {
    return "delivered";
  }
  if (outcome === "awaiting_descendants") {
    return outcome;
  }
  return facts.handedOff ? "requester_waiting" : outcome;
}

type AnnounceCleanupAction =
  | "not_required"
  | "delivered"
  | "requester_waiting"
  | "session_queued"
  | "inspect_descendants"
  | "history"
  | "wait_for_descendants";

export function planAnnounceCleanup(params: {
  expectsCompletionMessage: boolean | undefined;
  skipRequesterDelivery: boolean;
  outcome: SubagentAnnounceFlowOutcome;
  delivered: boolean;
  requesterHandedOff?: boolean;
  expired?: boolean;
  activeDescendants?: number;
}): AnnounceCleanupAction {
  if (params.expectsCompletionMessage === false || params.skipRequesterDelivery) {
    return "not_required";
  }
  if (params.outcome === "delivered") {
    return "delivered";
  }
  if (params.outcome === "requester_waiting") {
    return "requester_waiting";
  }
  if (params.outcome === "awaiting_descendants") {
    if (!params.expired) {
      return "wait_for_descendants";
    }
    return params.requesterHandedOff ? "requester_waiting" : "history";
  }
  if (params.outcome === "session_queued") {
    return "session_queued";
  }
  if (params.delivered) {
    return "delivered";
  }
  if (params.expired || (params.activeDescendants !== undefined && params.activeDescendants <= 0)) {
    return "history";
  }
  return params.activeDescendants === undefined ? "inspect_descendants" : "wait_for_descendants";
}

export function acceptsAnnounceDeliveryResult(
  delivery: SubagentAnnounceDeliveryResult,
  facts: { delivered: boolean; handedOff: boolean },
): boolean {
  return !facts.delivered && (delivery.delivered || !facts.handedOff);
}

export function isGatewayAgentRunPending(response: unknown): boolean {
  return isNonTerminalAgentRunStatus(asOptionalObjectRecord(response)?.status);
}

export function resolvePrivateCompletionDeliveryResult(
  response: Record<string, unknown> | undefined,
  origin?: DeliveryContext,
): SubagentAnnounceDeliveryResult {
  const outcome = buildAgentRunTerminalOutcomeFromWaitResult(response);
  if (outcome?.reason === "cancelled" && outcome.stopReason !== "restart") {
    return {
      delivered: false,
      path: "direct",
      reason: "delivery_suppressed",
      error: "private requester continuation was cancelled",
    };
  }
  const delivery: SubagentAnnounceDeliveryResult =
    response?.status === "ok" && response.inputProcessingCompleted === true
      ? { delivered: true, path: "direct" }
      : {
          delivered: false,
          path: "direct",
          reason: "completion_handoff_pending",
          error: "private requester turn has not completed successfully",
        };
  const result = getGatewayAgentResult(response);
  if (
    delivery.delivered &&
    result &&
    result.meta?.yielded !== true &&
    result.meta?.continuationPending !== true
  ) {
    const sentFinal =
      origin?.channel &&
      origin.to &&
      hasMessagingToolDeliveryToSource(result, origin, { requireFinalReply: true });
    if (sentFinal) {
      delivery.requesterVisibleFinalDelivered = true;
    } else if (sentNothing(result)) {
      delivery.requesterVisibleFinalDelivered = false;
    }
  }
  return delivery;
}

const TOOLS_THAT_RUN_TOOLS: ReadonlySet<string> = new Set([
  CODE_MODE_EXEC_TOOL_NAME,
  CODE_MODE_WAIT_TOOL_NAME,
  TOOL_CALL_RAW_TOOL_NAME,
]);

function sentNothing(result: {
  didDeliverSourceReplyViaMessageTool?: unknown;
  didSendViaMessagingTool?: unknown;
  messagingToolSentMediaUrls?: unknown;
  messagingToolSentTargets?: unknown;
  messagingToolSentTexts?: unknown;
  messagingToolSourceReplyPayloads?: unknown;
  meta?: {
    agentMeta?: { agentHarnessId?: unknown };
    toolSummary?: { calls?: unknown; tools?: unknown };
  };
}): boolean {
  const tools = result.meta?.toolSummary?.tools;
  const listsInnerCalls = result.meta?.agentMeta?.agentHarnessId === OPENCLAW_AGENT_RUNTIME_ID;
  const mayHaveUsedMessage = (tool: unknown) => {
    const name = typeof tool === "string" ? stripOpenClawMcpToolPrefix(tool) : "";
    return name === "message" || (!listsInnerCalls && TOOLS_THAT_RUN_TOOLS.has(name));
  };
  return (
    !hasCommittedSourceReplyDeliveryEvidence(result) &&
    !hasMessagingToolDeliveryEvidence(result) &&
    !(Array.isArray(tools) && tools.some(mayHaveUsedMessage))
  );
}

function buildRequesterCompletionDeliveryResult(
  finalCommitted: boolean,
  text: unknown,
): SubagentAnnounceDeliveryResult {
  const finalAssistantVisibleText =
    finalCommitted && typeof text === "string" ? truncateUtf16Safe(text.trim(), 12_000) : "";
  return {
    delivered: true,
    path: "direct",
    ...(finalCommitted ? { requesterVisibleFinalDelivered: true } : {}),
    ...(finalAssistantVisibleText ? { finalAssistantVisibleText } : {}),
  };
}

export function planDirectAnnounceDelivery(
  params: SubagentAnnounceDirectParams,
  facts: {
    cfg: OpenClawConfig;
    sourceToolId: string;
    canonicalRequesterSessionKey: string;
    requesterEntry: SessionEntry | undefined;
    requesterSessionOrigin: DeliveryContext | undefined;
    effectiveDirectOrigin: DeliveryContext | undefined;
    deliveryTarget: { deliver: boolean; channel?: string; to?: string; threadId?: string };
    participating: boolean;
  },
) {
  const {
    cfg,
    sourceToolId,
    canonicalRequesterSessionKey,
    requesterEntry,
    requesterSessionOrigin,
    effectiveDirectOrigin,
    deliveryTarget,
    participating,
  } = facts;
  const parentOnly = params.completionTarget === "parent";
  const isSubagentCompletion = sourceToolId === "subagent_announce";
  const trustedCompletionEvent = resolveExactSubagentCompletionEvent({
    inputProvenance: {
      kind: "inter_session",
      sourceSessionKey: params.sourceSessionKey,
      sourceTool: sourceToolId,
    },
    internalEvents: params.internalEvents,
  });
  const hasRequiredSubagentNoOutputCompletion =
    params.expectsCompletionMessage &&
    isSubagentCompletion &&
    ((trustedCompletionEvent !== undefined &&
      !hasVisibleCompletionResult(trustedCompletionEvent)) ||
      hasFailedSubagentNoOutputCompletion(params.internalEvents));
  const hasSuccessfulTrustedSubagentNoOutputCompletion =
    hasRequiredSubagentNoOutputCompletion && trustedCompletionEvent?.status === "ok";
  const subagentDirectMessageCompletionRequiresMessageTool =
    params.expectsCompletionMessage &&
    isSubagentCompletion &&
    deliveryTarget.deliver &&
    isDirectMessageDeliveryTarget(deliveryTarget, canonicalRequesterSessionKey);
  const requiresMessageToolDelivery =
    subagentDirectMessageCompletionRequiresMessageTool ||
    (!parentOnly &&
      params.expectsCompletionMessage &&
      completionRequiresMessageToolDelivery({
        cfg,
        requesterSessionKey: params.requesterSessionKey,
        targetRequesterSessionKey: canonicalRequesterSessionKey,
        requesterEntry,
        directOrigin: effectiveDirectOrigin,
        requesterSessionOrigin,
      }));
  return {
    isSubagentCompletion,
    trustedCompletionEvent,
    hasRequiredSubagentNoOutputCompletion,
    hasSuccessfulTrustedSubagentNoOutputCompletion,
    subagentDirectMessageCompletionRequiresMessageTool,
    requiresMessageToolDelivery,
    shouldDeliverAgentFinal:
      !participating && deliveryTarget.deliver && !requiresMessageToolDelivery,
    completionSourceReplyDeliveryMode: parentOnly
      ? ("automatic" as const)
      : requiresMessageToolDelivery
        ? ("message_tool_only" as const)
        : undefined,
  };
}

function readAnnounceResponseFacts(
  context: DirectAnnounceResponseContext,
  directAnnounceResponse: unknown,
) {
  const {
    params,
    replyExpectation,
    deliveryTarget,
    shouldDeliverAgentFinal,
    requiresMessageToolDelivery,
  } = context;
  const directAnnounceResult = getGatewayAgentResult(directAnnounceResponse);
  const directAnnounceRecord = asOptionalRecord(directAnnounceResponse);
  const effectiveReplyExpectation =
    directAnnounceResult?.meta?.terminalReplyExpectation === "result-required"
      ? "result-required"
      : replyExpectation;
  const hasFinalMessagingToolDelivery = Boolean(
    directAnnounceResult &&
    hasMessagingToolDeliveryToSource(directAnnounceResult, deliveryTarget, {
      requireFinalReply: true,
    }),
  );
  const hasMessagingToolDelivery = Boolean(
    directAnnounceResult && hasMessagingToolDeliveryToSource(directAnnounceResult, deliveryTarget),
  );
  const terminalReply = normalizeAgentRunTerminalReplySnapshot(
    directAnnounceResult?.meta?.terminalReply,
  );
  const hasIntentionalSilentCompletionReply = terminalReply?.disposition === "silent";
  const hasVisibleNonSilentGatewayPayload = Boolean(
    directAnnounceResult &&
    !hasIntentionalSilentCompletionReply &&
    hasVisibleAgentPayload(directAnnounceResult, {
      includeErrorPayloads: false,
      includeReasoningPayloads: false,
      requireTerminalContent: true,
    }),
  );
  const requesterCompletedSuccessfully =
    directAnnounceRecord?.status === "ok" &&
    !directAnnounceResult?.meta?.error &&
    !directAnnounceResult?.meta?.aborted;
  const automaticEvidence = getAutomaticDeliveryEvidence(directAnnounceResult ?? {});
  const hasCompletionSideEffect = Boolean(
    directAnnounceResult && hasCommittedOutboundDeliveryEvidence(directAnnounceResult),
  );
  const missingVisibleReplyResult = (): SubagentAnnounceDeliveryResult =>
    requesterCompletedSuccessfully
      ? buildRequesterCompletionDeliveryResult(
          false,
          directAnnounceResult?.meta?.finalAssistantVisibleText,
        )
      : {
          delivered: false,
          path: "direct",
          error: summarizeDeliveryError(directAnnounceResult?.meta?.error),
        };
  const requiresSettleReply = params.sourceTool === "subagent_settle";
  const requesterFinished =
    requesterCompletedSuccessfully &&
    directAnnounceResult?.meta?.yielded !== true &&
    directAnnounceResult?.meta?.continuationPending !== true;
  const acceptsIntentionalSilentCompletion =
    effectiveReplyExpectation !== "result-required" &&
    !requiresSettleReply &&
    requesterFinished &&
    hasIntentionalSilentCompletionReply;
  const requiresAutomaticFinalReceipt =
    shouldDeliverAgentFinal &&
    (params.expectsCompletionMessage || params.sourceTool === "subagent_settle");
  const terminalDelivery = normalizeAgentRunTerminalDeliverySnapshot(
    directAnnounceResult?.deliveryStatus,
  );
  const automaticFinalDelivered =
    terminalDelivery !== undefined &&
    terminalDelivery.resultCount > 0 &&
    (terminalDelivery.status === "sent" ||
      (terminalDelivery.status === "partial_failed" &&
        directAnnounceResult?.deliveryStatus?.reason === "attachment_rejected"));
  const directDeliveryFailure =
    (shouldDeliverAgentFinal || requiresMessageToolDelivery) &&
    !automaticFinalDelivered &&
    directAnnounceResult
      ? getAgentCommandDeliveryFailure(directAnnounceResult)
      : undefined;

  return {
    directAnnounceResult,
    directAnnounceRecord,
    effectiveReplyExpectation,
    hasFinalMessagingToolDelivery,
    hasMessagingToolDelivery,
    hasIntentionalSilentCompletionReply,
    hasVisibleNonSilentGatewayPayload,
    requesterCompletedSuccessfully,
    requesterFinished,
    requesterReview:
      requesterFinished &&
      hasVisibleNonSilentGatewayPayload &&
      context.boundReview &&
      typeof directAnnounceRecord?.runId === "string" &&
      matchesPersistedClientRunId(directAnnounceRecord.runId, context.boundReview.runId)
        ? {
            ...context.boundReview,
            spawnedChildren:
              Array.isArray(directAnnounceResult?.acceptedSessionSpawns) &&
              directAnnounceResult.acceptedSessionSpawns.length > 0,
          }
        : undefined,
    automaticEvidence,
    hasCompletionSideEffect,
    missingVisibleReplyResult,
    requiresSettleReply,
    acceptsIntentionalSilentCompletion,
    requiresAutomaticFinalReceipt,
    directDeliveryFailure,
    terminalDelivery,
    automaticFinalDelivered,
  };
}

function resolveVisibleAnnounceResponse(
  context: DirectAnnounceResponseContext,
  facts: ReturnType<typeof readAnnounceResponseFacts>,
): AnnounceResponseDecision {
  const {
    params,
    requiresMessageToolDelivery,
    subagentDirectMessageCompletionRequiresMessageTool,
    hasRequiredSubagentNoOutputCompletion,
    hasSuccessfulTrustedSubagentNoOutputCompletion,
    shouldDeliverAgentFinal,
    requesterSessionBound,
    effectiveDirectOrigin,
    requesterSessionOrigin,
  } = context;
  const {
    directAnnounceResult,
    directAnnounceRecord,
    hasMessagingToolDelivery,
    hasFinalMessagingToolDelivery,
    hasIntentionalSilentCompletionReply,
    hasVisibleNonSilentGatewayPayload,
    requesterCompletedSuccessfully,
    missingVisibleReplyResult,
    automaticFinalDelivered,
    acceptsIntentionalSilentCompletion,
    effectiveReplyExpectation,
    requiresSettleReply,
    hasCompletionSideEffect,
  } = facts;
  if (
    params.expectsCompletionMessage &&
    requiresMessageToolDelivery &&
    !hasMessagingToolDelivery &&
    (!hasIntentionalSilentCompletionReply ||
      subagentDirectMessageCompletionRequiresMessageTool ||
      hasRequiredSubagentNoOutputCompletion)
  ) {
    return subagentDirectMessageCompletionRequiresMessageTool &&
      !hasSuccessfulTrustedSubagentNoOutputCompletion &&
      !hasIntentionalSilentCompletionReply
      ? {
          action: "send-text",
          agentResult: directAnnounceResult ?? undefined,
          unavailable: missingVisibleReplyResult(),
        }
      : missingVisibleReplyResult();
  }
  const hasRequesterVisibleFinalDelivery =
    hasFinalMessagingToolDelivery || (shouldDeliverAgentFinal && automaticFinalDelivered);
  const hasVisibleCompletionReply =
    hasRequesterVisibleFinalDelivery ||
    (!shouldDeliverAgentFinal && hasMessagingToolDelivery) ||
    (!requiresMessageToolDelivery &&
      hasVisibleNonSilentGatewayPayload &&
      (!requesterSessionBound || requesterCompletedSuccessfully) &&
      directAnnounceResult?.deliveryStatus?.status !== "suppressed" &&
      (params.requesterIsSubagent ||
        [effectiveDirectOrigin, requesterSessionOrigin].every((origin) =>
          origin?.channel
            ? normalizeMessageChannel(origin.channel) === INTERNAL_MESSAGE_CHANNEL
            : !origin?.to,
        )));
  if (
    !hasVisibleCompletionReply &&
    !acceptsIntentionalSilentCompletion &&
    (effectiveReplyExpectation === "result-required" ||
      requiresSettleReply ||
      (params.expectsCompletionMessage &&
        (shouldDeliverAgentFinal || (!requiresMessageToolDelivery && !hasCompletionSideEffect))))
  ) {
    return missingVisibleReplyResult();
  }
  const requesterVisibleFinalCommitted =
    !params.requesterIsSubagent &&
    (hasRequesterVisibleFinalDelivery ||
      (!params.expectsCompletionMessage &&
        directAnnounceRecord?.status === "ok" &&
        hasVisibleNonSilentGatewayPayload &&
        hasVisibleCompletionReply));
  const delivered = buildRequesterCompletionDeliveryResult(
    requesterVisibleFinalCommitted,
    directAnnounceResult?.meta?.finalAssistantVisibleText,
  );
  if (hasVisibleCompletionReply && facts.requesterReview) {
    delivered.requesterReview = facts.requesterReview;
  }
  return delivered;
}

export function isDirectMessageDeliveryTarget(
  target: { channel?: string; to?: string; threadId?: string },
  requesterSessionKey: string,
): boolean {
  if (target.threadId) {
    return false;
  }
  const targetChatType = inferDeliveryTargetChatType(target);
  if (targetChatType) {
    return targetChatType === "direct";
  }
  return deriveSessionChatTypeFromKey(requesterSessionKey) === "direct";
}

function hasMessagingToolDeliveryToSource(
  result: {
    didDeliverSourceReplyViaMessageTool?: unknown;
    didSendViaMessagingTool?: unknown;
    messagingToolSentTargets?: unknown;
    messagingToolSourceReplyPayloads?: unknown;
  },
  deliveryTarget: Parameters<typeof sourceDeliveryTargetsMatch>[1],
  options?: { requireFinalReply?: boolean },
): boolean {
  const targets = Array.isArray(result.messagingToolSentTargets)
    ? result.messagingToolSentTargets
    : [];
  const sourceTargets = targets.filter((target) => {
    if (
      !target ||
      typeof target !== "object" ||
      Array.isArray(target) ||
      !deliveryTarget.channel ||
      !deliveryTarget.to
    ) {
      return false;
    }
    // SAFETY: Agent runners produce MessagingToolSend records; the guard excludes non-records.
    const record = target as Parameters<typeof sourceDeliveryTargetsMatch>[0];
    const sourceTarget =
      typeof record.to === "string" && record.to.trim()
        ? record
        : { ...record, to: deliveryTarget.to };
    return sourceDeliveryTargetsMatch(sourceTarget, deliveryTarget);
  });
  if (options?.requireFinalReply) {
    const hasCommittedSourceDelivery =
      hasCommittedSourceReplyDeliveryEvidence(result) ||
      (hasMessagingToolDeliveryEvidence(result) && sourceTargets.length > 0);
    return (
      hasCommittedSourceDelivery &&
      resolveExplicitFinalSourceReplyDeliveryEvidence({
        messagingToolSentTargets: sourceTargets,
        messagingToolSourceReplyPayloads: result.messagingToolSourceReplyPayloads,
      }) !== false
    );
  }
  if (
    hasCommittedSourceReplyDeliveryEvidence(result) ||
    hasUnaccountedMessagingToolAggregateEvidence({ ...result, didSendViaMessagingTool: false })
  ) {
    return true;
  }

  if (targets.length === 0 || !deliveryTarget.channel || !deliveryTarget.to) {
    return hasMessagingToolDeliveryEvidence(result);
  }

  return hasMessagingToolDeliveryEvidence(result) && sourceTargets.length > 0;
}
