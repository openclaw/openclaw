import { readUsageOverviewBatch } from "./session-cost-usage-overview-batch.js";
import type { UsageOverviewLoad } from "./session-cost-usage-overview-load.js";
import {
  USAGE_COST_ROLLUP_VERSION,
  type UsageCostRollupEntry,
} from "./session-cost-usage-rollup-codec.js";

export function createUsageTranscriptEntry(
  totalTokens: number,
  options: { cost?: number } & Partial<
    Record<"timestamp" | "provider" | "model" | "content", string>
  > = {},
) {
  const { timestamp = "2026-09-18T00:00:00Z", cost, ...message } = options;
  return {
    type: "message",
    timestamp,
    message: {
      role: "assistant",
      ...message,
      usage: {
        input: totalTokens,
        output: 0,
        totalTokens,
        ...(cost === undefined ? {} : { cost: { total: cost } }),
      },
    },
  };
}

export function createUsageCheckpoint(size: number, observedMtimeMs = 1, inode = 1) {
  return {
    kind: "jsonl" as const,
    parsedOffset: size,
    observedSize: size,
    observedMtimeMs,
    device: 1,
    inode,
    anchorHash: "anchor",
  };
}

export function createUsageRollupEntry(
  rollup: UsageCostRollupEntry["rollup"],
  overrides: Partial<UsageCostRollupEntry> = {},
): UsageCostRollupEntry {
  return {
    version: USAGE_COST_ROLLUP_VERSION,
    pricingFingerprint: "first",
    scannedAt: 1,
    parsedRecords: 4,
    countedRecords: 4,
    checkpoint: createUsageCheckpoint(4),
    rollup,
    ...overrides,
  };
}

export function overviewRows({ usage, ...load }: UsageOverviewLoad) {
  return {
    ...load,
    rows:
      usage.kind === "packed" ? readUsageOverviewBatch(usage.batch, usage.refreshing) : usage.rows,
  };
}
