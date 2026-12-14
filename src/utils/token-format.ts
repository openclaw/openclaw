import { formatCompactTokenCount } from "@openclaw/normalization-core";
import { asNonNegativeFiniteNumber } from "@openclaw/normalization-core/number-coercion";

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
}) {
  const reportedRead = asNonNegativeFiniteNumber(usage.cacheRead);
  const reportedWrite = asNonNegativeFiniteNumber(usage.cacheWrite);
  if (reportedRead === undefined && reportedWrite === undefined) {
    return null;
  }
  const cacheRead = reportedRead ?? 0;
  const cacheWrite = reportedWrite ?? 0;
  const inputTokens = asNonNegativeFiniteNumber(usage.inputTokens);
  const total =
    inputTokens === undefined
      ? Math.max(asNonNegativeFiniteNumber(usage.totalTokens) ?? 0, cacheRead + cacheWrite)
      : inputTokens + cacheRead + cacheWrite;
  return {
    cacheRead,
    cacheWrite,
    hitRate: total > 0 ? Math.round((cacheRead / total) * 100) : 0,
  };
}
