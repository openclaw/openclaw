import { asNonNegativeFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { asNullableObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { isTranscriptOnlyOpenClawAssistantMessage } from "./transcript-only-openclaw-assistant.js";

export type PromptCacheUsage = {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  cacheUnmeasuredInput?: number;
};

export const measuredPromptTokens = (usage: PromptCacheUsage) =>
  usage.input - (usage.cacheUnmeasuredInput ?? 0) + usage.cacheRead + usage.cacheWrite;

export function promptCacheHitRate(usage: PromptCacheUsage): number | null {
  const prompt = measuredPromptTokens(usage);
  return prompt > 0 ? usage.cacheRead / prompt : null;
}

const costBuckets = ["input", "output", "cacheRead", "cacheWrite"] as const;
type ProviderCosts = Record<(typeof costBuckets)[number], number>;

function readProviderCosts(value: unknown): ProviderCosts | undefined {
  const cost = asNullableObjectRecord(value);
  const input = asNonNegativeFiniteNumber(cost?.input);
  const output = asNonNegativeFiniteNumber(cost?.output);
  const cacheRead = asNonNegativeFiniteNumber(cost?.cacheRead);
  const cacheWrite = asNonNegativeFiniteNumber(cost?.cacheWrite);
  if (
    input !== undefined &&
    output !== undefined &&
    cacheRead !== undefined &&
    cacheWrite !== undefined
  ) {
    return { input, output, cacheRead, cacheWrite };
  }
  return undefined;
}

export function latestRunUsage(messages: readonly unknown[] | undefined, turnCost?: number) {
  let readCosts = turnCost !== undefined;
  let costs: ProviderCosts | undefined;
  let input = 0;
  let cacheRead = 0;
  for (let index = (messages?.length ?? 0) - 1; index >= 0; index -= 1) {
    const message = asNullableObjectRecord(messages?.[index]);
    if (message?.role === "user") {
      break;
    }
    if (message?.role !== "assistant" || isTranscriptOnlyOpenClawAssistantMessage(message)) {
      continue;
    }
    const usage = asNullableObjectRecord(message.usage);
    if (asNullableObjectRecord(usage?.usageReport)?.state === "unavailable") {
      readCosts = false;
      continue;
    }
    if (readCosts) {
      const call =
        usage?.costStatus === "unavailable"
          ? undefined
          : (readProviderCosts(message.cost) ?? readProviderCosts(usage?.cost));
      if (!call) {
        readCosts = false;
      } else if (!costs) {
        costs = call;
      } else {
        for (const key of costBuckets) {
          costs[key] += call[key];
        }
      }
    }
    const read = asNonNegativeFiniteNumber(usage?.cacheRead);
    if (!usage || read === undefined) {
      continue;
    }
    let uncached =
      (asNonNegativeFiniteNumber(usage.input) ?? 0) +
      (asNonNegativeFiniteNumber(usage.cacheWrite) ?? 0);
    if (asNullableObjectRecord(usage.cacheTelemetry)?.state === "unavailable") {
      const gap = asNonNegativeFiniteNumber(usage.cacheUnmeasuredInput);
      if (!gap || !Number.isSafeInteger(gap) || gap > uncached) {
        continue;
      }
      uncached -= gap;
    }
    input += uncached;
    cacheRead += read;
  }
  const componentTotal = costs && Object.values(costs).reduce((sum, cost) => sum + cost, 0);
  const matchesTurn =
    readCosts &&
    turnCost !== undefined &&
    componentTotal !== undefined &&
    Number.isFinite(componentTotal) &&
    Math.abs(componentTotal - turnCost) <= 1e-12 * Math.max(1, turnCost);
  return {
    costs: matchesTurn ? costs : undefined,
    cacheHitRate: promptCacheHitRate({ input, cacheRead, cacheWrite: 0 }),
  };
}

export function latestRunCacheHitRate(messages: readonly unknown[] | undefined): number | null {
  return latestRunUsage(messages).cacheHitRate;
}

export const formatPromptCacheHitRate = (rate: number | null) =>
  rate === null ? "—" : `${(Math.floor(rate * 10_000) / 100).toFixed(2)}%`;
