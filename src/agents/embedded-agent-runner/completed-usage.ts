import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { captureModelCostPricing } from "../../model-catalog/usage-pricing.js";
import {
  estimateAggregateUsageCost,
  estimateAggregateUsageCostAsync,
} from "../../utils/usage-format.js";
import { resolveRunBillingUsage, type NormalizedUsage } from "../usage.js";
import type { EmbeddedAgentMeta } from "./types.js";
import {
  mergeAttemptRunStatsIntoAccumulator,
  mergeUsageIntoAccumulator,
  toNormalizedUsage,
  type UsageAccumulator,
} from "./usage-accumulator.js";

/** Resolve prices before combining work that may belong to different models. */
export async function mergeCompletedAgentUsage(params: {
  usage: UsageAccumulator;
  diagnosticUsage: UsageAccumulator;
  agentMetas: readonly (EmbeddedAgentMeta | undefined)[];
  config: OpenClawConfig;
  agentDir?: string;
}) {
  let pricing: ReturnType<typeof captureModelCostPricing> | undefined;
  for (const candidate of params.agentMetas) {
    const priceUsage = async (usage: NormalizedUsage | undefined): Promise<NormalizedUsage> => {
      if (usage?.costStatus) {
        return usage;
      }
      const costUsd = await estimateAggregateUsageCostAsync({
        usage,
        prepareCost: async () =>
          (await (pricing ??= captureModelCostPricing(params.config, params.agentDir))).resolve(
            candidate?.provider,
            candidate?.model,
          ),
      });
      return {
        ...usage,
        cost: costUsd === undefined ? undefined : { ...usage?.cost, total: costUsd },
        costStatus: costUsd === undefined ? "unavailable" : "complete",
      };
    };
    const billingUsage = resolveRunBillingUsage(candidate);
    const usage = await priceUsage(billingUsage);
    mergeUsageIntoAccumulator(params.usage, usage);
    mergeUsageIntoAccumulator(
      params.diagnosticUsage,
      candidate?.diagnosticUsage && candidate.diagnosticUsage !== billingUsage
        ? await priceUsage(candidate.diagnosticUsage)
        : usage,
    );
    mergeAttemptRunStatsIntoAccumulator(params.usage, candidate ?? {});
  }
}

/** Billing totals span requests; only the selected result owns live context. */
export function buildCompletedAgentUsageMeta(
  usage: UsageAccumulator,
  diagnosticUsage: UsageAccumulator,
): Pick<
  EmbeddedAgentMeta,
  "usage" | "diagnosticUsage" | "costUsd" | "assistantTurns" | "bridgeCalls"
> {
  const aggregate = toNormalizedUsage(usage);
  return {
    usage: aggregate ? { ...aggregate, contextUsage: { state: "unavailable" } } : undefined,
    diagnosticUsage: toNormalizedUsage(diagnosticUsage),
    costUsd: estimateAggregateUsageCost({ usage: aggregate }),
    assistantTurns: usage.assistantTurns,
    ...(usage.bridgeCalls ? { bridgeCalls: usage.bridgeCalls } : {}),
  };
}
