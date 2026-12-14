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

export function latestRunCacheHitRate(messages: readonly unknown[] | undefined): number | null {
  const totals = { input: 0, cacheRead: 0, cacheWrite: 0 };
  for (let index = (messages?.length ?? 0) - 1; index >= 0; index -= 1) {
    const message = asNullableObjectRecord(messages?.[index]);
    if (message?.role === "user") {
      break;
    }
    if (message?.role !== "assistant" || isTranscriptOnlyOpenClawAssistantMessage(message)) {
      continue;
    }
    const usage = asNullableObjectRecord(message.usage);
    if (
      asNullableObjectRecord(usage?.usageReport)?.state === "unavailable" ||
      asNullableObjectRecord(usage?.cacheTelemetry)?.state === "unavailable"
    ) {
      continue;
    }
    for (const key of ["input", "cacheRead", "cacheWrite"] as const) {
      totals[key] += asNonNegativeFiniteNumber(usage?.[key]) ?? 0;
    }
  }
  return promptCacheHitRate(totals);
}

export const formatPromptCacheHitRate = (rate: number | null) =>
  rate === null ? "—" : `${(Math.floor(rate * 10_000) / 100).toFixed(2)}%`;
