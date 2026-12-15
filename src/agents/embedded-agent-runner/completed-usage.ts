import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { captureModelCostPricing } from "../../model-catalog/usage-pricing.js";
import { estimateAggregateUsageCostAsync } from "../../utils/usage-format.js";
import type { NormalizedUsage } from "../usage.js";
import type { EmbeddedAgentMeta } from "./types.js";
import {
  mergeAttemptRunStatsIntoAccumulator,
  mergeUsageIntoAccumulator,
  toNormalizedUsage,
  type UsageAccumulator,
} from "./usage-accumulator.js";

export type CompletedAgentUsageMeta = Pick<
  EmbeddedAgentMeta,
  "provider" | "model" | "usage" | "diagnosticUsage" | "assistantTurns" | "bridgeCalls"
>;

export async function mergeCompletedAgentUsage(params: {
  usage: UsageAccumulator;
  diagnosticUsage: UsageAccumulator;
  agentMetas: readonly (CompletedAgentUsageMeta | undefined)[];
  config: OpenClawConfig;
  agentDir?: string;
}) {
  let pricing: ReturnType<typeof captureModelCostPricing> | undefined;
  for (const candidate of params.agentMetas) {
    const priceUsage = async (usage: NormalizedUsage | undefined): Promise<NormalizedUsage> => {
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
    const usage = await priceUsage(candidate?.usage);
    mergeUsageIntoAccumulator(params.usage, usage);
    mergeUsageIntoAccumulator(
      params.diagnosticUsage,
      candidate?.diagnosticUsage && candidate.diagnosticUsage !== candidate.usage
        ? await priceUsage(candidate.diagnosticUsage)
        : usage,
    );
    mergeAttemptRunStatsIntoAccumulator(params.usage, candidate ?? {});
  }
}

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
    costUsd: usage.cost && usage.cost !== "unavailable" ? usage.cost.total : undefined,
    assistantTurns: usage.assistantTurns,
    ...(usage.bridgeCalls ? { bridgeCalls: usage.bridgeCalls } : {}),
  };
}
