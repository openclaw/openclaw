import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";

export const COMPACTION_ATTEMPT_CUSTOM_TYPE = "openclaw.compaction-attempt";

export type CompactionAttemptReceipt = {
  usage: Record<string, unknown>;
  provider?: string;
  model?: string;
};

export function isCompactionAttemptReceiptEntry(entry: {
  type?: unknown;
  customType?: unknown;
}): boolean {
  return entry.type === "custom" && entry.customType === COMPACTION_ATTEMPT_CUSTOM_TYPE;
}

export function carriesCompactionSummaryUsage(entry: {
  type?: unknown;
  customType?: unknown;
}): boolean {
  return (
    (entry.type === "compaction" && "usage" in entry) || isCompactionAttemptReceiptEntry(entry)
  );
}

export function readCompactionAttemptReceipt(
  entry: Record<string, unknown>,
): CompactionAttemptReceipt | undefined {
  if (!isCompactionAttemptReceiptEntry(entry)) {
    return undefined;
  }
  const data = asOptionalObjectRecord(entry.data);
  const usage = asOptionalObjectRecord(data?.usage);
  if (!usage) {
    return undefined;
  }
  return {
    usage,
    ...(typeof data?.provider === "string" ? { provider: data.provider } : {}),
    ...(typeof data?.model === "string" ? { model: data.model } : {}),
  };
}
