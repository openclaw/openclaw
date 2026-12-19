import type { NormalizedUsage } from "openclaw/plugin-sdk/agent-harness-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

export function tokenCount(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

export function usageCounters(session: Record<string, unknown>) {
  const usage = isRecord(session.tokenUsage) ? session.tokenUsage : {};
  return {
    prompt: tokenCount(usage.inputTokens),
    output: tokenCount(usage.outputTokens),
    cached: tokenCount(usage.cachedInputTokens),
  };
}

export function readTurnUsage(
  stats: Record<string, unknown>,
  previous: ReturnType<typeof usageCounters>,
  attemptUsage: NormalizedUsage | undefined,
) {
  const prompt = tokenCount(stats.sessionPromptTokens);
  const output = tokenCount(stats.sessionCompletionTokens);
  const cached = tokenCount(stats.sessionCachedTokens);

  if (prompt < previous.prompt || output < previous.output || cached < previous.cached) {
    return undefined;
  }
  const inputDelta = prompt - previous.prompt;
  const outputDelta = output - previous.output;
  if (!inputDelta && !outputDelta) {
    return undefined;
  }

  const cacheDelta = Math.min(inputDelta, cached - previous.cached);
  const totalTokens = tokenCount(stats.contextTokens);
  const usage: NormalizedUsage = {
    input: (attemptUsage?.input ?? 0) + inputDelta - cacheDelta,
    cacheRead: (attemptUsage?.cacheRead ?? 0) + cacheDelta,
    output: (attemptUsage?.output ?? 0) + outputDelta,
    total: (attemptUsage?.total ?? 0) + inputDelta + outputDelta,
    contextUsage: totalTokens
      ? {
          state: "available",
          promptTokens: tokenCount(stats.lastTurnPromptTokens),
          totalTokens,
        }
      : { state: "unavailable" },
  };

  return { usage, counters: { prompt, output, cached }, outputDelta };
}
