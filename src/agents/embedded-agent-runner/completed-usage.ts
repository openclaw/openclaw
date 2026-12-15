import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { captureModelCostPricing } from "../../model-catalog/usage-pricing.js";
import { estimateAggregateUsageCostAsync } from "../../utils/usage-format.js";
import { resolveRecordedUsageCost, type NormalizedUsage } from "../usage.js";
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

function mergePricedUsage(target: UsageAccumulator, usage: NormalizedUsage) {
  if (usage.usageReport?.state === "unavailable") {
    target.usageReport = usage.usageReport;
    mergeUsageIntoAccumulator(target, { cost: usage.cost, costStatus: usage.costStatus });
  } else {
    mergeUsageIntoAccumulator(target, usage);
  }
}

function normalizeCompletedUsage(target: UsageAccumulator): NormalizedUsage | undefined {
  const usage = toNormalizedUsage(target);
  return usage?.usageReport?.state === "unavailable" && target.costStatus
    ? {
        ...usage,
        ...(target.cost && target.cost !== "unavailable" ? { cost: { ...target.cost } } : {}),
        costStatus: target.costStatus,
      }
    : usage;
}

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
      const partialCost =
        usage?.cost?.status === "partial" ||
        (usage?.costStatus === "unavailable" && usage.cost?.status !== "unavailable")
          ? usage.cost
          : undefined;
      return {
        ...usage,
        cost: costUsd === undefined ? partialCost : { ...usage?.cost, total: costUsd },
        costStatus: costUsd === undefined ? "unavailable" : "complete",
      };
    };
    const usage = await priceUsage(candidate?.usage);
    mergePricedUsage(params.usage, usage);
    mergePricedUsage(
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
  const aggregate = normalizeCompletedUsage(usage);
  return {
    usage: aggregate ? { ...aggregate, contextUsage: { state: "unavailable" } } : undefined,
    diagnosticUsage: normalizeCompletedUsage(diagnosticUsage),
    costUsd: resolveRecordedUsageCost(aggregate),
    assistantTurns: usage.assistantTurns,
    ...(usage.bridgeCalls ? { bridgeCalls: usage.bridgeCalls } : {}),
  };
}
