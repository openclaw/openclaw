import { normalizeUniqueTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import {
  hasBillableUsage,
  hasRecordedUsageCost,
  resolveRecordedUsageCost,
  USAGE_COST_COMPONENTS,
} from "../usage.js";
import type { NormalizedUsage } from "../usage.js";
import type { EmbeddedAgentMeta, ToolSummaryTrace } from "./types.js";

export type UsageAccumulator = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheReadReported?: true;
  cacheWriteReported?: true;
  cacheWrite1h?: number;
  cacheWrite5m?: number;
  reasoningTokens: number;
  total: number;
  usageReport?: NormalizedUsage["usageReport"];
  cost: NormalizedUsage["cost"] | "unavailable";
  costStatus?: NormalizedUsage["costStatus"];
  assistantTurns: number;
  bridgeCalls?: EmbeddedAgentMeta["bridgeCalls"];
  toolSummary?: { calls: number; tools: string[]; failures: number };
};

export const createUsageAccumulator = (): UsageAccumulator => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  reasoningTokens: 0,
  total: 0,
  cost: undefined,
  assistantTurns: 0,
});

export const mergeUsageIntoAccumulator = (
  target: UsageAccumulator,
  usage: NormalizedUsage | undefined,
) => {
  const priorCost = target.cost;
  const priorCostKnown =
    priorCost !== undefined &&
    priorCost !== "unavailable" &&
    (target.costStatus === "complete" || hasRecordedUsageCost(priorCost));
  if (usage?.costStatus) {
    target.costStatus =
      usage.costStatus === "complete" &&
      (priorCost === undefined || priorCostKnown) &&
      target.costStatus !== "unavailable"
        ? "complete"
        : "unavailable";
    if (target.costStatus === "unavailable" && !usage.cost) {
      target.cost = "unavailable";
    }
  }
  if (usage?.usageReport?.state === "unavailable") {
    target.usageReport = usage.usageReport;
    target.cost = "unavailable";
    return;
  }
  if (!hasBillableUsage(usage)) {
    return;
  }
  const incomingCostKnown = resolveRecordedUsageCost(usage) !== undefined;
  if (
    ((target.costStatus === "complete" || priorCostKnown) && !incomingCostKnown) ||
    (incomingCostKnown && priorCost !== undefined && !priorCostKnown)
  ) {
    target.costStatus = "unavailable";
  }
  target.usageReport ??= usage.usageReport;
  const callTotal =
    usage.total ??
    (usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
  for (const key of ["cacheRead", "cacheWrite"] as const) {
    if (usage[key] !== undefined) {
      target[`${key}Reported`] = true;
    }
  }
  for (const key of USAGE_COST_COMPONENTS) {
    target[key] += usage[key] ?? 0;
  }
  for (const key of ["cacheWrite1h", "cacheWrite5m"] as const) {
    if (usage[key] !== undefined) {
      target[key] = (target[key] ?? 0) + usage[key];
    }
  }
  target.reasoningTokens += usage.reasoningTokens ?? 0;
  target.total += callTotal;
  if (target.cost === "unavailable" || !usage.cost) {
    target.cost = "unavailable";
    return;
  }
  const cost: NonNullable<NormalizedUsage["cost"]> = {
    total: (target.cost?.total ?? 0) + usage.cost.total,
  };
  if (
    usage.cost.totalOrigin === "provider-billed" &&
    (!target.cost || target.cost.totalOrigin === "provider-billed")
  ) {
    cost.totalOrigin = "provider-billed";
  }
  if (
    cost.total === 0 &&
    hasRecordedUsageCost(usage.cost) &&
    (!target.cost || hasRecordedUsageCost(target.cost))
  ) {
    for (const key of USAGE_COST_COMPONENTS) {
      const component = (target.cost?.[key] ?? 0) + (usage.cost[key] ?? 0);
      if (component !== 0) {
        cost[key] = component;
      }
    }
  }
  if (
    usage.cost.status === "unavailable" ||
    usage.cost.status === "partial" ||
    target.cost?.status === "unavailable" ||
    target.cost?.status === "partial"
  ) {
    cost.status =
      priorCostKnown ||
      incomingCostKnown ||
      usage.cost.status === "partial" ||
      target.cost?.status === "partial"
        ? "partial"
        : "unavailable";
  }
  target.cost = cost;
};

export const mergeAttemptRunStatsIntoAccumulator = (
  target: UsageAccumulator,
  attempt: Pick<EmbeddedAgentMeta, "assistantTurns" | "bridgeCalls">,
) => {
  target.assistantTurns += attempt.assistantTurns ?? 0;
  if (!attempt.bridgeCalls) {
    return;
  }
  const bridgeCalls = target.bridgeCalls ?? { search: 0, describe: 0, call: 0 };
  bridgeCalls.search += attempt.bridgeCalls.search;
  bridgeCalls.describe += attempt.bridgeCalls.describe;
  bridgeCalls.call += attempt.bridgeCalls.call;
  target.bridgeCalls = bridgeCalls;
};

export const mergeAttemptToolSummaryIntoAccumulator = (
  target: UsageAccumulator,
  summary: ToolSummaryTrace | undefined,
) => {
  if (!summary) {
    return;
  }
  const previous = target.toolSummary;
  target.toolSummary = {
    calls: (previous?.calls ?? 0) + summary.calls,
    tools: normalizeUniqueTrimmedStringList([...(previous?.tools ?? []), ...summary.tools]),
    failures: (previous?.failures ?? 0) + (summary.failures ?? 0),
  };
};

export const buildRunToolSummary = (
  target: UsageAccumulator,
  terminal: ToolSummaryTrace | undefined,
): ToolSummaryTrace | undefined => {
  const run = target.toolSummary;
  if (!run) {
    return terminal;
  }
  return {
    calls: run.calls,
    tools: [...run.tools],
    failures: run.failures,
    ...(terminal?.unresolvedError ? { unresolvedError: { ...terminal.unresolvedError } } : {}),
  };
};

export const toNormalizedUsage = (usage: UsageAccumulator): NormalizedUsage | undefined => {
  if (usage.usageReport?.state === "unavailable") {
    return { usageReport: { state: "unavailable" }, contextUsage: { state: "unavailable" } };
  }
  const hasUsage =
    USAGE_COST_COMPONENTS.some((key) => usage[key] > 0) ||
    usage.reasoningTokens > 0 ||
    usage.total > 0;
  const cost = usage.cost === "unavailable" ? undefined : usage.cost;
  if (!usage.usageReport && !hasUsage && !cost && !usage.costStatus) {
    return undefined;
  }
  const derivedTotal = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
  return {
    ...(usage.usageReport ? { usageReport: usage.usageReport } : {}),
    input: usage.usageReport ? usage.input : usage.input || undefined,
    output: usage.usageReport ? usage.output : usage.output || undefined,
    cacheRead: usage.cacheReadReported ? usage.cacheRead : usage.cacheRead || undefined,
    cacheWrite: usage.cacheWriteReported ? usage.cacheWrite : usage.cacheWrite || undefined,
    ...(usage.cacheWrite1h !== undefined ? { cacheWrite1h: usage.cacheWrite1h } : {}),
    ...(usage.cacheWrite5m !== undefined ? { cacheWrite5m: usage.cacheWrite5m } : {}),
    ...(usage.reasoningTokens > 0 ? { reasoningTokens: usage.reasoningTokens } : {}),
    total: usage.usageReport ? usage.total : usage.total || derivedTotal || undefined,
    ...(cost ? { cost: { ...cost } } : {}),
    ...(usage.costStatus
      ? {
          costStatus:
            usage.cost === "unavailable" || usage.costStatus === "unavailable"
              ? "unavailable"
              : "complete",
        }
      : {}),
  };
};
