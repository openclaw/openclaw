import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type { SessionsUsageAggregates } from "../../../../src/shared/usage-types.js";
import { t } from "../../i18n/index.ts";
import { registerUsageEnglish } from "../../i18n/locales/en-usage.ts";
import {
  createMsFormatter,
  formatCompactTokenCount,
  formatUsd,
  formatTimeMs,
} from "../../lib/format.ts";
import type { UsageTotals } from "./types.ts";

registerUsageEnglish();

const CHARS_PER_TOKEN = 4;
const dayLabelFormatter = createMsFormatter({ month: "short", day: "numeric", timeZone: "UTC" });
const fullDateFormatter = createMsFormatter({
  month: "long",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

function charsToTokens(chars: number): number {
  return Math.round(chars / CHARS_PER_TOKEN);
}

function formatUsageTokens(n: number): string {
  return formatCompactTokenCount(n, { thousandsSuffix: "K", trimTrailingZero: false });
}

// Usage charts choose fixed precision from the surrounding scale; the shared
// adaptive cost formatter would change labels as values cross its thresholds.
function formatUsageCost(n: number, decimals: 2 | 4 | 6 = 2): string {
  return formatUsd(n, decimals);
}

// Usage with no known price is unpriced, never free; a genuine zero stays $0.00.
export function unpricedCostLabel(cost: number, missingCostEntries: number): string | undefined {
  return cost === 0 && missingCostEntries > 0 ? t("usage.overview.unpriced") : undefined;
}

function formatHeadlineCost(totals: UsageTotals): string {
  if (totals.missingCostEntries > 0 && totals.totalCost > 0) {
    // A lower bound must not round up to more than was measured.
    const cost = new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: "USD",
      maximumFractionDigits: 6,
      roundingMode: "floor",
    }).format(totals.totalCost);
    return t("usage.overview.atLeastCost", { cost });
  }
  return (
    unpricedCostLabel(totals.totalCost, totals.missingCostEntries) ??
    formatUsageCost(totals.totalCost)
  );
}

export function formatAnalysisCost(value: number): string {
  const magnitude = Math.abs(value);
  const decimals = magnitude === 0 || magnitude >= 0.01 ? 2 : magnitude >= 0.0001 ? 4 : 6;
  return formatUsageCost(value, decimals);
}

function formatHourLabel(hour: number): string {
  // The bucket hour is already zoned; a fixed UTC date avoids local DST normalization.
  const date = new Date(Date.UTC(1970, 0, 1, hour));
  return formatTimeMs(date.getTime(), { hour: "numeric", timeZone: "UTC" });
}

function buildPeakErrorHours(hourMsgs: number[], hourErrors: number[]) {
  return hourMsgs
    .map((msgs, hour) => ({
      hour,
      msgs,
      errors: hourErrors[hour] ?? 0,
      rate: msgs > 0 ? (hourErrors[hour] ?? 0) / msgs : 0,
    }))
    .filter((entry) => entry.msgs > 0 && entry.errors > 0)
    .toSorted((a, b) => b.rate - a.rate)
    .slice(0, 5)
    .map((entry) => ({
      label: formatHourLabel(entry.hour),
      value: `${(entry.rate * 100).toFixed(2)}%`,
      weight: entry.rate,
      sub: `${Math.round(entry.errors).toLocaleString()} ${normalizeLowercaseStringOrEmpty(t("usage.overview.errors"))} · ${Math.round(entry.msgs).toLocaleString()} ${t("usage.overview.messagesAbbrev")}`,
    }));
}

function parseYmdDate(dateStr: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month && date.getUTCDate() === day
    ? date
    : null;
}

function formatDayLabel(dateStr: string): string {
  const date = parseYmdDate(dateStr);
  if (!date) {
    return dateStr;
  }
  return dayLabelFormatter(date.getTime());
}

function formatFullDate(dateStr: string): string {
  const date = parseYmdDate(dateStr);
  if (!date) {
    return dateStr;
  }
  return fullDateFormatter(date.getTime());
}

type UsageInsightStats = {
  durationCount: number;
  avgDurationMs: number;
  throughputTokensPerMin?: number;
  throughputCostPerMin?: number;
  errorRate: number;
};

export function usageThroughputStats(
  { latency, dailyLatency }: Pick<SessionsUsageAggregates, "latency" | "dailyLatency">,
  selectedDays: readonly string[],
): Pick<UsageInsightStats, "throughputTokensPerMin" | "throughputCostPerMin"> {
  const samples = selectedDays.length
    ? (dailyLatency ?? []).filter((day) => selectedDays.includes(day.date))
    : latency
      ? [latency]
      : [];
  let activeMs = 0;
  let tokens = 0;
  let cost = 0;
  for (const sample of samples) {
    activeMs += sample.timedMs ?? 0;
    tokens += sample.timedTokens ?? 0;
    cost += sample.timedCost ?? 0;
  }
  if (activeMs <= 0) {
    return {};
  }
  const minutes = activeMs / 60_000;
  return { throughputTokensPerMin: tokens / minutes, throughputCostPerMin: cost / minutes };
}

export type { UsageInsightStats };
export {
  buildPeakErrorHours,
  charsToTokens,
  formatUsageCost,
  formatDayLabel,
  formatFullDate,
  formatHeadlineCost,
  formatUsageTokens,
};
