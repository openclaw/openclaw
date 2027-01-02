import { z } from "zod";
import { isGatewayClientRequestError } from "../../gateway/call.js";
import type { CostUsageSummary, CostUsageTotals } from "../../infra/session-cost-usage.types.js";
import { safeParseWithSchema } from "../../utils/zod-parse.js";

const costUsageTotalsShape = {
  input: z.number(),
  output: z.number(),
  cacheRead: z.number(),
  cacheWrite: z.number(),
  totalTokens: z.number(),
  totalCost: z.number(),
  inputCost: z.number(),
  outputCost: z.number(),
  cacheReadCost: z.number(),
  cacheWriteCost: z.number(),
  missingCostEntries: z.number(),
  cacheUnmeasuredInput: z.number(),
  missingCostByModel: z.record(z.string(), z.number()).optional(),
} satisfies Record<keyof CostUsageTotals, z.ZodType>;

const costUsageCacheStatusSchema = z.looseObject({
  status: z.enum(["fresh", "partial", "stale", "refreshing"]),
  cachedFiles: z.number(),
  pendingFiles: z.number(),
  staleFiles: z.number(),
  refreshedAt: z.number().optional(),
  partial: z
    .looseObject({ reason: z.literal("aggregate-boundary"), message: z.string().min(1) })
    .optional(),
});

const costUsagePartialSchema = z.looseObject({
  reason: z.literal("time-budget"),
  message: z.string().min(1),
});

const costUsageSummarySchema: z.ZodType<CostUsageSummary> = z.looseObject({
  updatedAt: z.number(),
  days: z.number(),
  daily: z.array(z.looseObject({ ...costUsageTotalsShape, date: z.string().min(1) })),
  totals: z.looseObject(costUsageTotalsShape),
  cacheStatus: costUsageCacheStatusSchema.optional(),
  partial: costUsagePartialSchema.optional(),
});

const deadlineCostUsageDetailsSchema: z.ZodType<{ partialSummary: CostUsageSummary }> =
  z.looseObject({
    partialSummary: z.looseObject({
      updatedAt: z.number(),
      days: z.number(),
      daily: z.array(z.looseObject({ ...costUsageTotalsShape, date: z.string().min(1) })),
      totals: z.looseObject(costUsageTotalsShape),
      cacheStatus: z.looseObject({
        status: z.enum(["partial", "stale", "refreshing"]),
        cachedFiles: z.number(),
        pendingFiles: z.number(),
        staleFiles: z.number(),
      }),
      partial: costUsagePartialSchema,
    }),
  });

export function readCostUsageSummary(value: unknown): CostUsageSummary | undefined {
  return safeParseWithSchema(costUsageSummarySchema, value);
}

export function readDeadlineCostUsageSummary(error: unknown): CostUsageSummary | undefined {
  if (!isGatewayClientRequestError(error) || error.gatewayCode !== "UNAVAILABLE") {
    return undefined;
  }
  return safeParseWithSchema(deadlineCostUsageDetailsSchema, error.details)?.partialSummary;
}
