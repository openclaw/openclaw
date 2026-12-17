import { formatCompactTokenCount } from "@openclaw/normalization-core";
import { asNonNegativeFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { promptCacheHitRate } from "../shared/prompt-cache-hit-rate.js";

export function formatTokenCount(value?: number): string {
  if (value === undefined || !Number.isFinite(value)) {
    return "0";
  }
  const safe = Math.max(0, value);
  return formatCompactTokenCount(safe, { thousandsPrecision: safe >= 10_000 ? 0 : 1 });
}

export function resolvePromptCacheStats(usage: {
  inputTokens?: number | null;
  totalTokens?: number | null;
  cacheRead?: number | null;
  cacheWrite?: number | null;
  cacheUnmeasuredInput?: number;
}) {
  const reportedRead = asNonNegativeFiniteNumber(usage.cacheRead);
  const reportedWrite = asNonNegativeFiniteNumber(usage.cacheWrite);
  if (reportedRead === undefined && reportedWrite === undefined) {
    return null;
  }
  const cacheRead = reportedRead ?? 0;
  const cacheWrite = reportedWrite ?? 0;
  const inputTokens = asNonNegativeFiniteNumber(usage.inputTokens);
  const input =
    inputTokens ??
    Math.max((asNonNegativeFiniteNumber(usage.totalTokens) ?? 0) - cacheRead - cacheWrite, 0);
  const gap = asNonNegativeFiniteNumber(usage.cacheUnmeasuredInput);
  if (gap !== undefined && gap > input + cacheWrite) {
    return null;
  }
  const rate = promptCacheHitRate({ input, cacheRead, cacheWrite, cacheUnmeasuredInput: gap });
  if (rate === null && gap) {
    return null;
  }
  return { cacheRead, cacheWrite, hitRate: Math.round((rate ?? 0) * 100) };
}
