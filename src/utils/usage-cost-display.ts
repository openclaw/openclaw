import type { CostUsageTotals } from "../infra/session-cost-usage.types.js";
import { aggregateCostStatus, lowerBoundUsdFormat } from "../shared/usage-cost-display.js";
import { formatUsd } from "./usage-format.js";

const lowerBoundUsd = new Intl.NumberFormat("en-US", lowerBoundUsdFormat);

export function formatPartialUsd(value: number): string {
  return `at least ${lowerBoundUsd.format(value)}`;
}

export function formatAggregateCost(totals: CostUsageTotals): string {
  switch (aggregateCostStatus(totals)) {
    case "unavailable":
      return "unpriced";
    case "partial":
      return formatPartialUsd(totals.totalCost);
    default:
      return formatUsd(totals.totalCost)!;
  }
}
