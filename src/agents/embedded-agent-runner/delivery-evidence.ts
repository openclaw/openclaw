import { asPositiveFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import {
  asOptionalObjectRecord,
  asOptionalRecord,
} from "@openclaw/normalization-core/record-coerce";
import {
  hasNonEmptyString,
  normalizeOptionalLowercaseString as normalizeEvidenceStatus,
} from "@openclaw/normalization-core/string-coerce";
import { normalizeTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import { hasAnyNonEmptyString as hasNonEmptyStringArray } from "../delivery-evidence-values.js";
import type { ReplyDeliveryState } from "../reply-completion.js";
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
    };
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

export function hasVisibleNonFinalSourceReplyDeliveryEvidence(
  result: ExplicitFinalSourceReplyEvidence,
): boolean {
  const nonFinal = (value: unknown) =>
    Array.isArray(value)
      ? value.filter((entry) => asOptionalRecord(entry)?.sourceReplyFinal === false)
      : [];
  return (
    nonFinal(result.messagingToolSentTargets).some(hasVisibleMessagingToolTarget) ||
    hasVisibleAgentPayload({ payloads: nonFinal(result.messagingToolSourceReplyPayloads) })
  );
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

function getPayloadDeliveryOutcomes(
  result: Pick<AgentDeliveryEvidence, "deliveryStatus">,
): unknown[] | undefined {
  const outcomes = asOptionalObjectRecord(result.deliveryStatus)?.payloadOutcomes;
  return Array.isArray(outcomes) ? outcomes : undefined;
}

export function getAutomaticDeliveryEvidence(
  result: Pick<AgentDeliveryEvidence, "deliveryStatus">,
): { mayHaveSent: boolean; suppressionReason?: string } {
  let suppressionReason =
    normalizeEvidenceStatus(result.deliveryStatus?.status) === "suppressed" &&
    typeof result.deliveryStatus?.reason === "string"
      ? result.deliveryStatus.reason
      : undefined;
  let mayHaveSent =
    normalizeEvidenceStatus(result.deliveryStatus?.status) === "partial_failed" ||
    suppressionReason === "adapter_returned_no_identity";
  for (const outcome of getPayloadDeliveryOutcomes(result) ?? []) {
    const record = asOptionalRecord(outcome);
    const status = normalizeEvidenceStatus(record?.status);
    mayHaveSent ||=
      status === "sent" ||
      record?.sentBeforeError === true ||
      (status === "suppressed" && record?.reason === "adapter_returned_no_identity");
    if (
      status === "suppressed" &&
      typeof record?.reason === "string" &&
      (!suppressionReason || suppressionReason === "no_visible_payload")
    ) {
      suppressionReason = record.reason;
    }
  }
  return { mayHaveSent, suppressionReason };
}

export function getGatewayAgentResult(response: unknown): AgentDeliveryEvidence | null {
  const record = asOptionalObjectRecord(response);
  const candidate =
    record &&
    (hasAgentDeliveryEvidenceShape(record) ? record : asOptionalObjectRecord(record.result));
  if (!candidate || !hasAgentDeliveryEvidenceShape(candidate)) {
    return null;
  }
  return candidate as AgentDeliveryEvidence;
}

function hasAgentDeliveryEvidenceShape(value: object): boolean {
  return (
    "payloads" in value ||
    "deliveryStatus" in value ||
    "didSendViaMessagingTool" in value ||
    "messagingToolSentTexts" in value ||
    "messagingToolSentMediaUrls" in value ||
    "messagingToolSentTargets" in value ||
    "acceptedSessionSpawns" in value ||
    "successfulCronAdds" in value ||
    "meta" in value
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

function hasUnaccountedStrings(aggregate: string[], accounted: string[]): boolean {
  const remaining = new Map<string, number>();
  for (const value of accounted) {
    remaining.set(value, (remaining.get(value) ?? 0) + 1);
  }
  for (const value of aggregate) {
    const count = remaining.get(value) ?? 0;
    if (count === 0) {
      return true;
    }
    remaining.set(value, count - 1);
  }
  return false;
}

export function hasUnaccountedMessagingToolAggregateEvidence(
  result: Pick<
    AgentDeliveryEvidence,
    | "didSendViaMessagingTool"
    | "messagingToolSentTexts"
    | "messagingToolSentMediaUrls"
    | "messagingToolSentTargets"
  >,
): boolean {
  const routeCheckableTargets = Array.isArray(result.messagingToolSentTargets)
    ? result.messagingToolSentTargets.flatMap((target) => {
        const record = asOptionalRecord(target);
        return record && hasNonEmptyString(record.to) ? [record] : [];
      })
    : [];
  const aggregateTexts = normalizeTrimmedStringList(result.messagingToolSentTexts);
  const aggregateMediaUrls = normalizeTrimmedStringList(result.messagingToolSentMediaUrls);
  const accountedTexts = routeCheckableTargets.flatMap((target) =>
    typeof target.text === "string" && target.text.trim() ? [target.text.trim()] : [],
  );
  const accountedMediaUrls = routeCheckableTargets.flatMap((target) =>
    normalizeTrimmedStringList(target.mediaUrls),
  );
  if (
    hasUnaccountedStrings(aggregateTexts, accountedTexts) ||
    hasUnaccountedStrings(aggregateMediaUrls, accountedMediaUrls)
  ) {
    return true;
  }
  return (
    result.didSendViaMessagingTool === true &&
    routeCheckableTargets.length === 0 &&
    aggregateTexts.length === 0 &&
    aggregateMediaUrls.length === 0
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

export function getAgentCommandDeliveryFailure(result: AgentDeliveryEvidence): string | undefined {
  const status = normalizeEvidenceStatus(result.deliveryStatus?.status);
  if (status !== "failed" && status !== "partial_failed") {
    return undefined;
  }
  const message = result.deliveryStatus?.errorMessage;
  if (hasNonEmptyString(message)) {
    return message;
  }
  return status === "partial_failed" ? "agent delivery partially failed" : "agent delivery failed";
}
