import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";

export function readConfirmedSourceReply(value: unknown) {
  const fact = asOptionalRecord(value);
  if (
    fact?.status !== "settled" ||
    fact.partialDelivery !== false ||
    fact.sourceReplyDelivered !== true
  ) {
    return undefined;
  }
  const sourceTurnId = normalizeOptionalString(fact.sourceTurnId);
  return { sourceReplyDelivered: true as const, ...(sourceTurnId ? { sourceTurnId } : {}) };
}
