import { normalizeUniqueTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import { hasBillableUsage, hasRecordedUsageCost, USAGE_COST_COMPONENTS } from "../usage.js";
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
  /** Undefined until observed; unavailable when no usable price is recorded. */
  cost: NormalizedUsage["cost"] | "unavailable";
  costStatus?: NormalizedUsage["costStatus"];
  /** Counts every attempt, including retries. */
  assistantTurns: number;
  /** Omitted until an attempt reports a tool-search/code-mode catalog. */
  bridgeCalls?: EmbeddedAgentMeta["bridgeCalls"];
  /** Tool terminals observed across retries within the selected model attempt. */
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

/** Settled prices keep a measured subtotal; unmarked same-model counters can still be repriced. */
function mergeUsageCost(target: UsageAccumulator, usage: NormalizedUsage) {
  const settled = target.costStatus ?? usage.costStatus;
  let previous = target.cost === "unavailable" ? undefined : target.cost;
  let next =
    usage.usageReport?.state === "unavailable" && !usage.costStatus ? undefined : usage.cost;
  if (settled) {
    if (!target.costStatus && !hasRecordedUsageCost(previous)) {
      previous = undefined;
    }
    if (usage.costStatus === "unavailable" || (!usage.costStatus && !hasRecordedUsageCost(next))) {
      next = undefined;
    }
    const missing =
      target.costStatus === "partial" ||
      usage.costStatus === "partial" ||
      (!previous && target.cost !== undefined) ||
      !next;
    target.costStatus = missing ? (previous || next ? "partial" : "unavailable") : "complete";
  }
  if (!next || (!settled && target.cost === "unavailable")) {
    target.cost = settled && previous ? previous : "unavailable";
    return;
  }
  const cost: NonNullable<NormalizedUsage["cost"]> = {
    total: (previous?.total ?? 0) + next.total,
  };
  if (
    next.totalOrigin === "provider-billed" &&
    (!previous || previous.totalOrigin === "provider-billed")
  ) {
    cost.totalOrigin = "provider-billed";
  }
  if (
    cost.total === 0 &&
    hasRecordedUsageCost(next) &&
    (!previous || hasRecordedUsageCost(previous))
  ) {
    for (const key of USAGE_COST_COMPONENTS) {
      const component = (previous?.[key] ?? 0) + (next[key] ?? 0);
      if (component !== 0) {
        cost[key] = component;
      }
    }
  }
  target.cost = cost;
}

export const mergeUsageIntoAccumulator = (
  target: UsageAccumulator,
  usage: NormalizedUsage | undefined,
) => {
  if (!usage || !(usage.usageReport || usage.costStatus || hasBillableUsage(usage))) {
    return;
  }
  mergeUsageCost(target, usage);
  if (usage.usageReport?.state === "unavailable") {
    target.usageReport = usage.usageReport;
    return;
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
};

/** Retains bridge counts before attempt cleanup clears its tool-search catalog. */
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

/** Run totals retain only the terminal attempt's unresolved error. */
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
  const cost = usage.cost === "unavailable" ? undefined : usage.cost;
  const price = {
    ...(cost ? { cost: { ...cost } } : {}),
    ...(usage.costStatus ? { costStatus: usage.costStatus } : {}),
  };
  if (usage.usageReport?.state === "unavailable") {
    return {
      usageReport: { state: "unavailable" },
      contextUsage: { state: "unavailable" },
      ...price,
    };
  }
  const hasUsage =
    USAGE_COST_COMPONENTS.some((key) => usage[key] > 0) ||
    usage.reasoningTokens > 0 ||
    usage.total > 0;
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
    ...price,
  };
};
