type AgentRunUsage = {
  outputTokens: number;
  totalTokens?: number;
  usageReport?: { state: "available" | "unavailable" };
};

const usageByRun = new Map<string, Map<string, AgentRunUsage>>();

function normalizeTokenCount(value: number | undefined): number | undefined {
  const count = value === undefined ? undefined : Math.floor(value);
  return count !== undefined && Number.isFinite(count) && count >= 0 ? count : undefined;
}

export function recordAgentRunOutputTokens(params: {
  runId: string;
  lifecycleGeneration: string;
  outputTokens: number;
  totalTokens?: number;
  usageReport?: AgentRunUsage["usageReport"];
  emit: (usage: AgentRunUsage) => boolean;
}): AgentRunUsage | undefined {
  const outputTokens = normalizeTokenCount(params.outputTokens);
  const unavailable = params.usageReport?.state === "unavailable";
  const totalTokens = unavailable ? undefined : normalizeTokenCount(params.totalTokens);
  if (outputTokens === undefined || (outputTokens === 0 && !params.usageReport && !totalTokens)) {
    return undefined;
  }
  const usageByGeneration = usageByRun.get(params.runId) ?? new Map<string, AgentRunUsage>();
  const previous = usageByGeneration.get(params.lifecycleGeneration);
  const accumulatedTotal =
    totalTokens === undefined
      ? previous?.totalTokens
      : (previous?.totalTokens ?? 0) + Math.max(totalTokens, outputTokens);
  const usage: AgentRunUsage = {
    outputTokens: (previous?.outputTokens ?? 0) + (unavailable ? 0 : outputTokens),
    ...(accumulatedTotal === undefined ? {} : { totalTokens: accumulatedTotal }),
    ...(previous?.usageReport?.state === "unavailable" || unavailable
      ? { usageReport: { state: "unavailable" } as const }
      : {}),
  };
  if (!params.emit(usage)) {
    return undefined;
  }
  usageByGeneration.set(params.lifecycleGeneration, usage);
  usageByRun.set(params.runId, usageByGeneration);
  return usage;
}

export function clearAgentRunUsage(runId: string, lifecycleGeneration?: string): void {
  if (lifecycleGeneration === undefined) {
    usageByRun.delete(runId);
    return;
  }
  const usageByGeneration = usageByRun.get(runId);
  usageByGeneration?.delete(lifecycleGeneration);
  if (usageByGeneration?.size === 0) {
    usageByRun.delete(runId);
  }
}

export function resetAgentRunUsageForTest(): void {
  usageByRun.clear();
}
