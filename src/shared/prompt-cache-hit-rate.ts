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

type ProviderCosts = Partial<Record<"input" | "output" | "cacheRead" | "cacheWrite", number>>;

export function latestRunUsage(messages: readonly unknown[] | undefined, includeCosts = false) {
  let readCosts = includeCosts;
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
    if (readCosts && !costs) {
      const direct = asNullableObjectRecord(message.cost);
      const nested = asNullableObjectRecord(usage?.cost);
      for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) {
        const cost =
          asNonNegativeFiniteNumber(direct?.[key]) ?? asNonNegativeFiniteNumber(nested?.[key]);
        if (cost !== undefined) {
          (costs ??= {})[key] = cost;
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
  return { costs, cacheHitRate: promptCacheHitRate({ input, cacheRead, cacheWrite: 0 }) };
}

export function latestRunCacheHitRate(messages: readonly unknown[] | undefined): number | null {
  return latestRunUsage(messages).cacheHitRate;
}

export const formatPromptCacheHitRate = (rate: number | null) =>
  rate === null ? "—" : `${(Math.floor(rate * 10_000) / 100).toFixed(2)}%`;
