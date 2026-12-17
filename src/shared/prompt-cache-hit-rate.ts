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
  const totals = { input: 0, cacheRead: 0, cacheWrite: 0, cacheUnmeasuredInput: 0 };
  for (let index = (messages?.length ?? 0) - 1; index >= 0; index -= 1) {
    const message = asNullableObjectRecord(messages?.[index]);
    if (message?.role === "user") {
      break;
    }
    if (message?.role !== "assistant" || isTranscriptOnlyOpenClawAssistantMessage(message)) {
      continue;
    }
    const usage = asNullableObjectRecord(message.usage);
    if (!usage || asNullableObjectRecord(usage.usageReport)?.state === "unavailable") {
      continue;
    }
    const input = asNonNegativeFiniteNumber(usage.input) ?? 0;
    const write = asNonNegativeFiniteNumber(usage.cacheWrite) ?? 0;
    const read = asNonNegativeFiniteNumber(usage.cacheRead);
    if (asNullableObjectRecord(usage.cacheTelemetry)?.state === "unavailable") {
      const gap = asNonNegativeFiniteNumber(usage.cacheUnmeasuredInput);
      if (!gap || !Number.isSafeInteger(gap) || gap > input + write || read === undefined) {
        continue;
      }
      totals.cacheUnmeasuredInput += gap;
    }
    totals.input += input;
    totals.cacheRead += read ?? 0;
    totals.cacheWrite += write;
  }
  return promptCacheHitRate(totals);
}

export const formatPromptCacheHitRate = (rate: number | null) =>
  rate === null ? "—" : `${(Math.floor(rate * 10_000) / 100).toFixed(2)}%`;
