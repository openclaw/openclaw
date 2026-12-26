import {
  calculateUsageCost,
  normalizeResolvedPricing,
  type ModelCostConfig,
} from "@openclaw/llm-core";
import { hasRecordedUsageCost, type NormalizedUsage } from "../agents/usage.js";
import type { UsageCacheStatus } from "../infra/session-cost-usage.types.js";

export type { ModelCostConfig } from "@openclaw/llm-core";

export function formatUsd(value?: number): string | undefined {
  if (value === undefined || !Number.isFinite(value)) {
    return undefined;
  }
  const rounded = value.toFixed(value >= 0.01 ? 2 : 4);
  if (value !== 0 && Number(rounded) === 0) {
    return `$${value.toLocaleString("en-US", { maximumSignificantDigits: 3, useGrouping: false })}`;
  }
  return `$${rounded}`;
}

/** Rounds down, so a known subtotal shown after `≥` never exceeds what was spent. */
export function formatUsdLowerBound(value: number): string | undefined {
  return formatUsd(floorUsd(value, value >= 0.01 ? 2 : 4));
}

export function floorUsd(value: number, digits: number): number {
  const scale = 10 ** digits;
  // The tolerance keeps float noise from dropping an exact amount by one step.
  return Math.floor(value * scale + 1e-6) / scale;
}

/** Missing prices make a positive subtotal a lower bound, never a measured zero. */
export function formatUsageCostTotal(
  totals: { totalCost: number; missingCostEntries: number } | null | undefined,
): string | undefined {
  if (!totals) {
    return undefined;
  }
  if (totals.missingCostEntries > 0) {
    const amount = formatUsdLowerBound(totals.totalCost);
    return totals.totalCost > 0 && amount ? `≥ ${amount} (partial)` : "Unpriced";
  }
  return formatUsd(totals.totalCost);
}

export function formatCostUsageCachePrefix(cacheStatus?: UsageCacheStatus): string {
  return cacheStatus && cacheStatus.status !== "fresh"
    ? `Usage totals may be incomplete (${cacheStatus.status}). Run this command again later.\n`
    : "";
}

type UsageCostParams = {
  usage?: NormalizedUsage | null;
  cost?: ModelCostConfig;
  declaredCost?: Partial<Pick<ModelCostConfig, "input" | "output" | "cacheRead" | "cacheWrite">>;
};

/** The whole cost, or undefined when some of the usage has no known price. */
export function estimateUsageCost(params: UsageCostParams): number | undefined {
  return completeCost(calculateKnownUsageCost(params));
}

function calculateKnownUsageCost(
  params: UsageCostParams,
): ReturnType<typeof calculateUsageCost> | undefined {
  const usage = params.usage;
  let cost = params.cost;
  if (params.declaredCost) {
    const buckets = ["input", "output", "cacheRead", "cacheWrite"] as const;
    if (!usage || !buckets.some((bucket) => usage[bucket] !== undefined)) {
      return undefined;
    }
    for (const bucket of buckets) {
      const count = usage[bucket];
      const rate = params.declaredCost[bucket];
      if (
        (count === undefined && rate !== 0) ||
        (count !== undefined && (!Number.isFinite(count) || count < 0)) ||
        (count !== 0 && (rate === undefined || !Number.isFinite(rate) || rate < 0))
      ) {
        return undefined;
      }
    }
    cost = normalizeResolvedPricing(params.declaredCost);
  }
  if (
    !usage ||
    !cost ||
    usage.usageReport?.state === "unavailable" ||
    usage.costStatus === "unavailable"
  ) {
    return undefined;
  }
  const estimated = calculateUsageCost(usage, cost);
  return Number.isFinite(estimated.total) ? estimated : undefined;
}

export function estimateAggregateUsageCost(params: {
  usage?: NormalizedUsage | null;
  cost?: ModelCostConfig;
}): number | undefined {
  return resolveAggregateUsageCost(params.usage, (usage) =>
    completeCost(calculateAggregateUsageCost(usage, params.cost)),
  );
}

export async function estimateAggregateUsageCostAsync(params: {
  usage?: NormalizedUsage | null;
  prepareCost: () => Promise<ModelCostConfig | undefined>;
}): Promise<number | undefined> {
  return resolveAggregateUsageCost(params.usage, async (usage) =>
    completeCost(calculateAggregateUsageCost(usage, await params.prepareCost())),
  );
}

/** Adds a cost to usage and records whether that cost is complete, partial or unavailable. */
export async function priceAggregateUsage(params: {
  usage: NormalizedUsage | undefined;
  prepareCost: () => Promise<ModelCostConfig | undefined>;
}): Promise<NormalizedUsage> {
  const { usage } = params;
  let costStatus = usage?.costStatus;
  const total =
    costStatus === "partial" && usage?.usageReport?.state !== "unavailable"
      ? usage?.cost?.total
      : await resolveAggregateUsageCost(usage, async (unpriced) => {
          const estimated = calculateAggregateUsageCost(unpriced, await params.prepareCost());
          costStatus = estimated?.status;
          return costStatus === "unavailable" ? undefined : estimated?.total;
        });
  return {
    ...usage,
    cost: total === undefined ? undefined : { ...usage?.cost, total },
    costStatus: total === undefined ? "unavailable" : (costStatus ?? "complete"),
  };
}

function completeCost(cost: ReturnType<typeof calculateKnownUsageCost>): number | undefined {
  return cost?.status ? undefined : cost?.total;
}

function resolveAggregateUsageCost<T>(
  usage: NormalizedUsage | null | undefined,
  estimate: (usage: NormalizedUsage) => T,
): number | undefined | T {
  if (usage?.usageReport?.state === "unavailable") {
    return undefined;
  }
  if (usage?.costStatus) {
    return usage.costStatus === "complete" ? usage.cost?.total : undefined;
  }
  if (usage?.cost && hasRecordedUsageCost(usage.cost)) {
    return usage.cost.total;
  }
  const hasBillableBuckets =
    usage &&
    [usage.input, usage.output, usage.cacheRead, usage.cacheWrite].some(
      (value) => value !== undefined,
    );
  if (!hasBillableBuckets) {
    return usage?.cost?.total;
  }
  return estimate(usage);
}

function calculateAggregateUsageCost(
  usage: NormalizedUsage,
  cost: ModelCostConfig | undefined,
): ReturnType<typeof calculateKnownUsageCost> {
  const secondTierStart = cost?.tieredPricing
    ?.map((tier) => tier.range[0])
    .toSorted((a, b) => a - b)[1];
  const promptTokens = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
  return secondTierStart !== undefined && promptTokens >= secondTierStart
    ? undefined
    : calculateKnownUsageCost({ usage, cost });
}
