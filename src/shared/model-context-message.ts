import type { AgentMessage } from "@openclaw/agent-core";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { SYNTHETIC_MISSING_TOOL_RESULT_DETAIL_KEY } from "../../packages/agent-core/src/harness/session/tool-result-pairing.js";
import { memoizeFrozenPlainDataProjection } from "./immutable-data.js";
import {
  isOwnedTranscriptPayload,
  markOwnedTranscriptPayload,
} from "./transcript-payload-ownership.js";

export const MODEL_CONTEXT_PRIVATE_METADATA_KEYS = ["upstreamUserText"] as const;

export const UNSETTLED_TOOL_RESULT_STATUSES: readonly string[] = [
  "running",
  "started",
  "queued",
  "pending",
  "approval-pending",
  "skipped",
  "waiting",
  "inProgress",
  "in_progress",
  "interrupted",
  "unknown",
  "accepted",
];

export const DISPATCH_RECEIPT_TOOLS: readonly string[] = ["dispatch_action", "tool_call"];
export const UNSETTLED_TOOL_RESULT_REASONS: readonly string[] = [
  "missing_tool_result",
  "outcome-unknown",
];

function isPendingReceipt(details: unknown): boolean {
  const receipt = asOptionalRecord(details);
  const status = receipt?.status;
  return (
    (typeof receipt?.reason === "string" &&
      UNSETTLED_TOOL_RESULT_REASONS.includes(receipt.reason)) ||
    (typeof status === "string" && UNSETTLED_TOOL_RESULT_STATUSES.includes(status))
  );
}

export function isUnsettledToolReceipt(
  message: Extract<AgentMessage, { role: "toolResult" }>,
): boolean {
  if (isPendingReceipt(message.details)) {
    return true;
  }
  if (!DISPATCH_RECEIPT_TOOLS.includes(message.toolName)) {
    return false;
  }
  const target = asOptionalRecord(asOptionalRecord(message.details)?.result);
  return isPendingReceipt(target?.details);
}

const stripDetails = memoizeFrozenPlainDataProjection((record: Record<string, unknown>) => {
  const details = asOptionalRecord(record.details);
  if (
    details?.[SYNTHETIC_MISSING_TOOL_RESULT_DETAIL_KEY] === true &&
    Object.keys(details).length === 1
  ) {
    return record;
  }
  const owned = isOwnedTranscriptPayload(record);
  const sanitized = { ...record };
  if (details?.[SYNTHETIC_MISSING_TOOL_RESULT_DETAIL_KEY] === true) {
    const marker = { [SYNTHETIC_MISSING_TOOL_RESULT_DETAIL_KEY]: true };
    sanitized.details = owned ? Object.freeze(marker) : marker;
  } else {
    delete sanitized.details;
  }
  if (owned) {
    markOwnedTranscriptPayload(Object.freeze(sanitized));
  }
  return sanitized;
});

export function stripToolResultDetails(messages: AgentMessage[]): AgentMessage[];
export function stripToolResultDetails(messages: unknown[]): unknown[];
export function stripToolResultDetails(messages: unknown[]): unknown[] {
  let touched = false;
  const out = messages.map((message) => {
    const record = asOptionalRecord(message);
    if (record?.role !== "toolResult" || !("details" in record)) {
      return message;
    }
    const sanitized = stripDetails(record);
    touched ||= sanitized !== record;
    return sanitized;
  });
  return touched ? out : messages;
}

export function projectModelContextMessages(
  messages: AgentMessage[],
  onFreshMetadata?: (metadata: Record<string, unknown>) => void,
): AgentMessage[];
export function projectModelContextMessages(
  messages: unknown[],
  onFreshMetadata?: (metadata: Record<string, unknown>) => void,
): unknown[];
export function projectModelContextMessages(
  messages: unknown[],
  onFreshMetadata?: (metadata: Record<string, unknown>) => void,
): unknown[] {
  const output: unknown[] = [];
  for (const message of stripToolResultDetails(messages)) {
    const record = asOptionalRecord(message);
    const metadata = asOptionalRecord(record?.["__openclaw"]);
    if (!metadata || !MODEL_CONTEXT_PRIVATE_METADATA_KEYS.some((key) => key in metadata)) {
      output.push(message);
      continue;
    }
    const projected = { ...metadata };
    for (const key of MODEL_CONTEXT_PRIVATE_METADATA_KEYS) {
      delete projected[key];
    }
    onFreshMetadata?.(projected);
    output.push({ ...record, __openclaw: projected });
  }
  return output;
}

/** Carry settlement only when hydrating replay, never when estimating model or fork budgets. */
export function projectSessionReplayMessage(
  message: AgentMessage,
  onFreshMetadata?: (metadata: Record<string, unknown>) => void,
): AgentMessage {
  const projected = projectModelContextMessages([message], onFreshMetadata)[0]!;
  if (message.role !== "toolResult" || !isUnsettledToolReceipt(message)) {
    return projected;
  }
  const replay = { ...projected, openclawUnsettledToolResult: true };
  return replay;
}
