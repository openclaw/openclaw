import { asNonNegativeFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { CostUsageTotals } from "../infra/session-cost-usage.types.js";

export function readDisplayCost(usage: Record<string, unknown> | null, legacyCost?: unknown) {
  const status = usage?.costStatus;
  const tokensUnavailable = asOptionalRecord(usage?.usageReport)?.state === "unavailable";
  const value = asNonNegativeFiniteNumber(asOptionalRecord(usage?.cost ?? legacyCost)?.total);
  const measured =
    status !== "unavailable" &&
    (status === "complete" || status === "partial" || (!tokensUnavailable && (value ?? 0) > 0))
      ? value
      : undefined;
  return { measured, tokensUnavailable, status };
}

export function aggregateCostStatus(
  totals: Pick<CostUsageTotals, "totalCost" | "missingCostEntries">,
) {
  if (totals.missingCostEntries > 0) {
    // Rollups retain the sum, not whether any cost was measured. A zero here
    // cannot distinguish a measured zero plus missing cost from no price at all.
    return totals.totalCost > 0 ? "partial" : "unavailable";
  }
  return "complete";
}

// Rounding a lower bound to the nearest cent can claim more than was observed.
export const lowerBoundUsdFormat = {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 6,
  roundingMode: "floor",
} as const;
