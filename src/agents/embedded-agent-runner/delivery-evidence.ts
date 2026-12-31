import { asPositiveFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { hasNonEmptyString } from "@openclaw/normalization-core/string-coerce";
import { OPENCLAW_AGENT_RUNTIME_ID } from "../agent-runtime-id.js";
import { CODE_MODE_EXEC_TOOL_NAME, CODE_MODE_WAIT_TOOL_NAME } from "../code-mode-control-tools.js";
import { TOOL_CALL_RAW_TOOL_NAME } from "../core-tool-facts.js";
import { hasAnyNonEmptyString as hasNonEmptyStringArray } from "../delivery-evidence-values.js";
import type { ReplyDeliveryState } from "../reply-completion.js";
import { stripOpenClawMcpToolPrefix } from "../tool-display-call.js";
import { hasVisibleAgentPayload } from "./message-visibility.js";
export { hasVisibleAgentPayload } from "./message-visibility.js";

export type AgentDeliveryEvidence = {
  payloads?: unknown;
  payloadsTruncated?: unknown;
  deliveryStatus?: {
    status?: unknown;
    resultCount?: unknown;
    errorMessage?: unknown;
    reason?: unknown;
    payloadOutcomes?: unknown;
  };
  didSendViaMessagingTool?: unknown;
  didSendDeterministicApprovalPrompt?: unknown;
  messagingToolSentTexts?: unknown;
  messagingToolSentMediaUrls?: unknown;
  messagingToolSentTargets?: unknown;
  messagingToolAggregateEvidenceUnaccounted?: unknown;
  restartUnsafeSideEffectsDetected?: unknown;
  messagingToolSentTargetsTruncated?: unknown;
  acceptedSessionSpawns?: unknown;
  requesterContinuationSettled?: unknown;
  successfulCronAdds?: unknown;
  meta?: {
    yielded?: unknown;
    continuationPending?: unknown;
    error?: unknown;
    aborted?: unknown;
    finalAssistantVisibleText?: unknown;
    terminalReply?: unknown;
    terminalReplyExpectation?: unknown;
    toolSummary?: {
      calls?: unknown;
      tools?: unknown;
    };
    agentMeta?: { agentHarnessId?: unknown };
  };
};

type SourceReplyDeliveryEvidence = {
  sourceReplyDelivered?: unknown;
  sourceReplyDeliveryState?: ReplyDeliveryState;
  didDeliverSourceReplyViaMessageTool?: unknown;
  messagingToolSourceReplyPayloads?: unknown;
};

type ExplicitFinalSourceReplyEvidence = {
  messagingToolSentTargets?: unknown;
  messagingToolSourceReplyPayloads?: unknown;
};

export function resolveExplicitFinalSourceReplyDeliveryEvidence(
  result: ExplicitFinalSourceReplyEvidence,
): boolean | undefined {
  let final: boolean | undefined;
  for (const value of [result.messagingToolSentTargets, result.messagingToolSourceReplyPayloads]) {
    for (const entry of Array.isArray(value) ? value : []) {
      const marker = asOptionalRecord(entry)?.sourceReplyFinal;
      if (typeof marker === "boolean") {
        final = final || marker;
      }
    }
  }
  return final;
}

export function hasCompletedSourceReplyDeliveryEvidence(
  result: SourceReplyDeliveryEvidence & ExplicitFinalSourceReplyEvidence,
): boolean {
  return resolveSourceReplyDelivery(result) === "delivered";
}

export function resolveSourceReplyDelivery(
  result: SourceReplyDeliveryEvidence & ExplicitFinalSourceReplyEvidence,
  observedDelivery: ReplyDeliveryState = "missing",
): ReplyDeliveryState {
  if (result.sourceReplyDeliveryState !== undefined) {
    return result.sourceReplyDeliveryState === "missing" || observedDelivery === "delivered"
      ? observedDelivery
      : result.sourceReplyDeliveryState;
  }
  return (resolveExplicitFinalSourceReplyDeliveryEvidence(result) ??
    (result.sourceReplyDelivered === true || hasCommittedSourceReplyDeliveryEvidence(result)))
    ? "delivered"
    : observedDelivery;
}

export function hasCompletedMessagingToolDeliveryEvidence(
  result: AgentDeliveryEvidence & SourceReplyDeliveryEvidence & ExplicitFinalSourceReplyEvidence,
): boolean {
  return (
    resolveExplicitFinalSourceReplyDeliveryEvidence(result) ??
    hasMessagingToolDeliveryEvidence(result)
  );
}

function hasAcceptedSessionSpawnEvidence(value: unknown): boolean {
  return Array.isArray(value)
    ? value.some((entry) => {
        const spawn = asOptionalRecord(entry);
        return hasNonEmptyString(spawn?.runId) && hasNonEmptyString(spawn?.childSessionKey);
      })
    : false;
}

function hasVisibleMessagingToolTarget(value: unknown): boolean {
  const target = asOptionalRecord(value);
  if (!target) {
    return false;
  }
  return (
    !(
      "text" in target ||
      "mediaUrls" in target ||
      "hasRichContent" in target ||
      "visible" in target
    ) ||
    hasNonEmptyString(target.text) ||
    hasNonEmptyStringArray(target.mediaUrls) ||
    target.hasRichContent === true ||
    target.visible === true
  );
}

export function hasMessagingToolDeliveryEvidence(result: AgentDeliveryEvidence): boolean {
  return (
    result.didSendViaMessagingTool === true || hasCommittedMessagingToolDeliveryEvidence(result)
  );
}

export function hasCommittedMessagingToolDeliveryEvidence(
  result: Pick<
    AgentDeliveryEvidence,
    "messagingToolSentTexts" | "messagingToolSentMediaUrls" | "messagingToolSentTargets"
  >,
): boolean {
  return (
    hasNonEmptyStringArray(result.messagingToolSentTexts) ||
    hasNonEmptyStringArray(result.messagingToolSentMediaUrls) ||
    (Array.isArray(result.messagingToolSentTargets) && result.messagingToolSentTargets.length > 0)
  );
}

export function hasVisibleCommittedMessagingToolDeliveryEvidence(
  result: Pick<
    AgentDeliveryEvidence,
    "messagingToolSentTexts" | "messagingToolSentMediaUrls" | "messagingToolSentTargets"
  >,
): boolean {
  return (
    hasNonEmptyStringArray(result.messagingToolSentTexts) ||
    hasNonEmptyStringArray(result.messagingToolSentMediaUrls) ||
    (Array.isArray(result.messagingToolSentTargets) &&
      result.messagingToolSentTargets.some(hasVisibleMessagingToolTarget))
  );
}

export function hasCommittedSourceReplyDeliveryEvidence(
  result: SourceReplyDeliveryEvidence,
): boolean {
  return (
    result.didDeliverSourceReplyViaMessageTool === true ||
    hasVisibleAgentPayload({ payloads: result.messagingToolSourceReplyPayloads })
  );
}

export function hasVisibleOutboundDeliveryEvidence(result: AgentDeliveryEvidence): boolean {
  return (
    hasVisibleCommittedMessagingToolDeliveryEvidence(result) ||
    (result.didSendViaMessagingTool === true &&
      result.messagingToolSentTexts === undefined &&
      result.messagingToolSentMediaUrls === undefined &&
      result.messagingToolSentTargets === undefined) ||
    hasAcceptedSessionSpawnEvidence(result.acceptedSessionSpawns) ||
    asPositiveFiniteNumber(result.successfulCronAdds) !== undefined
  );
}

export function hasCommittedOutboundDeliveryEvidence(result: AgentDeliveryEvidence): boolean {
  return (
    hasMessagingToolDeliveryEvidence(result) ||
    hasAcceptedSessionSpawnEvidence(result.acceptedSessionSpawns) ||
    asPositiveFiniteNumber(result.successfulCronAdds) !== undefined
  );
}

export function hasOutboundDeliveryEvidence(result: AgentDeliveryEvidence): boolean {
  return (
    hasCommittedOutboundDeliveryEvidence(result) ||
    asPositiveFiniteNumber(result.meta?.toolSummary?.calls) !== undefined
  );
}

const TOOLS_THAT_RUN_TOOLS: ReadonlySet<string> = new Set([
  CODE_MODE_EXEC_TOOL_NAME,
  CODE_MODE_WAIT_TOOL_NAME,
  TOOL_CALL_RAW_TOOL_NAME,
]);

export function sentNothing(result: AgentDeliveryEvidence & SourceReplyDeliveryEvidence): boolean {
  const { agentMeta, toolSummary } = result.meta ?? {};
  const tools = Array.isArray(toolSummary?.tools) ? toolSummary.tools : [];
  const listsInnerCalls = agentMeta?.agentHarnessId === OPENCLAW_AGENT_RUNTIME_ID;
  return (
    agentMeta !== undefined &&
    !hasCommittedSourceReplyDeliveryEvidence(result) &&
    !hasMessagingToolDeliveryEvidence(result) &&
    !tools.some((tool) => {
      const name = typeof tool === "string" ? stripOpenClawMcpToolPrefix(tool) : "";
      return name === "message" || (!listsInnerCalls && TOOLS_THAT_RUN_TOOLS.has(name));
    })
  );
}
