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
  const status = details?.status;
  if (
    details?.reason === "missing_tool_result" ||
    details?.reason === "outcome-unknown" ||
    (typeof status === "string" && UNSETTLED_TOOL_RESULT_STATUSES.includes(status))
  ) {
    sanitized.openclawUnsettledToolResult = true;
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
