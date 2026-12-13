import type { ModelCostConfig } from "@openclaw/llm-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { sha256Base64Url } from "./crypto-digest.js";
import {
  selectBilledUsageEntries,
  projectUsageScanFields,
} from "./session-cost-usage-inherited.js";
import {
  computeUsageTokenTotals,
  parseUsageCostTranscriptRecord,
  needsUsageCostEstimate,
  applyUsageCostEstimate,
  usageCostEstimateUsesPricing,
} from "./session-cost-usage-pricing.js";
import {
  USAGE_COST_ROLLUP_VERSION,
  USAGE_COST_UNPRICED_FINGERPRINT,
  type UsageCostJsonlCheckpoint,
  type UsageCostSqliteCheckpoint,
  type UsageCostRollupEntry,
} from "./session-cost-usage-rollup-codec.js";
import {
  appendSessionUsageRollupContribution,
  createSessionUsageRollupData,
  type SessionUsageRollupContribution,
} from "./session-cost-usage-rollup.js";
import { createEmptyCostUsageTotals as emptyTotals } from "./session-cost-usage-totals.js";
import type {
  CostUsageTotals,
  ParsedTranscriptEntry,
  UsageCostTranscriptFile,
  UsageRollupTiming,
} from "./session-cost-usage.types.js";

type UsageCostRollupScanInput = {
  previous?: UsageCostRollupEntry;
  pricingFingerprint: string;
  resolveCosts: (
    pairs: Array<{ provider?: string; model?: string }>,
  ) => Promise<Array<ModelCostConfig | undefined>>;
};

function hashUsageCostCheckpointEvent(event: unknown): string {
  return sha256Base64Url(JSON.stringify(event));
}

/**
 * Token and cost totals of one parsed entry. An entry without a priced cost, or whose recorded
 * cost is only partial or unavailable, counts as missing.
 */
export function usageEntryTotals(entry: ParsedTranscriptEntry): CostUsageTotals | undefined {
  if (!entry.usage) {
    return undefined;
  }
  const usageTotals: CostUsageTotals = {
    ...emptyTotals(),
    ...computeUsageTokenTotals(entry.usage),
  };
  if (entry.usage.cacheTelemetry?.state === "unavailable") {
    // Without a read count the call's prompt split is unknown; its tokens and cost stay billed.
    usageTotals.cacheUnmeasuredInput = usageTotals.input + usageTotals.cacheWrite;
  }
  const cost = entry.costBreakdown;
  if (cost?.total !== undefined) {
    usageTotals.totalCost += cost.total;
    usageTotals.inputCost += cost.input ?? 0;
    usageTotals.outputCost += cost.output ?? 0;
    usageTotals.cacheReadCost += cost.cacheRead ?? 0;
    usageTotals.cacheWriteCost += cost.cacheWrite ?? 0;
  } else if (entry.costTotal !== undefined) {
    usageTotals.totalCost += entry.costTotal;
  }
  if (
    cost?.status === "partial" ||
    cost?.status === "unavailable" ||
    (cost?.total === undefined && entry.costTotal === undefined)
  ) {
    usageTotals.missingCostEntries = 1;
    const modelKey = `${normalizeOptionalString(entry.provider) ?? "unknown"}/${cost?.status === "partial" ? "unknown" : (normalizeOptionalString(entry.model) ?? "unknown")}`;
    usageTotals.missingCostByModel = { [modelKey]: 1 };
  }
  return usageTotals;
}

export function createUsageRollupScan(params: UsageCostRollupScanInput & { appendOnly: boolean }) {
  const previous = params.appendOnly ? params.previous : undefined;
  // This refresh exclusively owns the decoded body until its projection is published.
  const rollup = previous?.rollup ?? createSessionUsageRollupData();
  let countedRecords = 0;
  let parsedRecords = 0;
  // Catalog prices are inputs only for turns without a recorded cost.
  let priced =
    previous !== undefined && previous.pricingFingerprint !== USAGE_COST_UNPRICED_FINGERPRINT;
  return {
    rollup,
    /**
     * `timing` carries the canonical navigation facts of a full scan: each reply's
     * own user turn and the active path's continuation cursor. Omitted for a flat
     * transcript or an appended tail, which measure in file order.
     */
    async addEntries(
      entries: Iterable<ParsedTranscriptEntry>,
      timing?: UsageRollupTiming,
      sink?: (contribution: SessionUsageRollupContribution) => void,
    ): Promise<void> {
      let batch: ParsedTranscriptEntry[] = [];
      const flush = async () => {
        const estimated = batch.filter(needsUsageCostEstimate);
        priced ||= estimated.some(usageCostEstimateUsesPricing);
        const costs = await params.resolveCosts(
          estimated.map(({ provider, model }) => ({ provider, model })),
        );
        for (let i = 0; i < estimated.length; i++) {
          applyUsageCostEstimate(estimated[i]!, () => costs[i]);
        }
        for (const entry of batch) {
          const usageTotals = usageEntryTotals(entry);
          const timestamp = entry.timestamp?.getTime();
          const contribution: SessionUsageRollupContribution = {
            timestamp,
            role: entry.role,
            durationMs: entry.durationMs,
            provider: entry.provider,
            model: entry.model,
            stopReason: entry.stopReason,
            toolNames: entry.toolNames,
            toolResultCounts: entry.toolResultCounts,
            usageTotals,
            navigated: timing !== undefined,
            userTimestamp: timing?.userTimestamps.get(entry),
          };
          appendSessionUsageRollupContribution(rollup, contribution, sink);
          countedRecords += entry.usage && timestamp ? 1 : 0;
          parsedRecords += entry.usage ? 1 : 0;
        }
        batch = [];
      };
      for (const entry of entries) {
        batch.push(entry);
        if (batch.length === 128) {
          await flush();
        }
      }
      if (batch.length > 0) {
        await flush();
      }
      if (timing) {
        // The cursor is a navigation fact, not a side effect of emission order.
        rollup.lastUserTimestamp = timing.activeUserTimestamp;
      }
    },
    finish(checkpoint: UsageCostJsonlCheckpoint | UsageCostSqliteCheckpoint): UsageCostRollupEntry {
      return {
        version: USAGE_COST_ROLLUP_VERSION,
        pricingFingerprint: priced ? params.pricingFingerprint : USAGE_COST_UNPRICED_FINGERPRINT,
        checkpoint,
        scannedAt: Date.now(),
        includesTimedUsage: true,
        parsedRecords: (previous?.parsedRecords ?? 0) + parsedRecords,
        countedRecords: (previous?.countedRecords ?? 0) + countedRecords,
        rollup,
      };
    },
  };
}

/** Memory snapshots are immutable; no post-scan source probe or database lease is needed. */
export async function scanMemoryUsageCostRollup(params: {
  file: UsageCostTranscriptFile;
  events: Array<{ seq: number; eventJson: string }>;
  pricingFingerprint: string;
  resolveCosts: UsageCostRollupScanInput["resolveCosts"];
}): Promise<UsageCostRollupEntry> {
  let anchorHash = sha256Base64Url("");
  const records = params.events.map(({ eventJson }, index) => {
    const event: unknown = JSON.parse(eventJson);
    if (index === params.events.length - 1) {
      anchorHash = hashUsageCostCheckpointEvent(event);
    }
    const record: Record<string, unknown> & { usageEntry: ParsedTranscriptEntry | null } = {
      usageEntry: null,
    };
    if (isRecord(event)) {
      record.usageEntry = parseUsageCostTranscriptRecord(event);
      projectUsageScanFields(event, record);
    }
    return record;
  });
  const scan = createUsageRollupScan({ ...params, appendOnly: false });
  const { entries, timing, visibleLeafId } = selectBilledUsageEntries(records);
  await scan.addEntries(entries, timing);
  return scan.finish({
    kind: "sqlite",
    maxSeq: params.file.maxSeq ?? 0,
    eventCount: params.file.eventCount ?? 0,
    size: params.file.size,
    mtimeMs: params.file.mtimeMs,
    anchorHash,
    ...(visibleLeafId ? { visibleLeafId } : {}),
  });
}
