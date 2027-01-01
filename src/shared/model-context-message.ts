import type { AgentMessage } from "@openclaw/agent-core";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  hasUnsettledToolStatus,
  SYNTHETIC_MISSING_TOOL_RESULT_DETAIL_KEY,
  UNSETTLED_TOOL_RESULT_DETAIL_KEY,
} from "../../packages/agent-core/src/harness/session/tool-result-pairing.js";
import { memoizeFrozenPlainDataProjection } from "./immutable-data.js";
import {
  isOwnedTranscriptPayload,
  markOwnedTranscriptPayload,
} from "./transcript-payload-ownership.js";

export const MODEL_CONTEXT_PRIVATE_METADATA_KEYS = ["upstreamUserText"] as const;

const stripDetails = memoizeFrozenPlainDataProjection((record: Record<string, unknown>) => {
  const details = asOptionalRecord(record.details);
  const key =
    details?.[SYNTHETIC_MISSING_TOOL_RESULT_DETAIL_KEY] === true
      ? SYNTHETIC_MISSING_TOOL_RESULT_DETAIL_KEY
      : hasUnsettledToolStatus(details)
        ? UNSETTLED_TOOL_RESULT_DETAIL_KEY
        : undefined;
  if (key && details?.[key] === true && Object.keys(details).length === 1) {
    return record;
  }
  const owned = isOwnedTranscriptPayload(record);
  const sanitized = { ...record };
  if (key) {
    const marker = { [key]: true };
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
