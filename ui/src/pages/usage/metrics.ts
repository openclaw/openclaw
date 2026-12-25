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
import { getLocale } from "../../lib/reactive/i18n.ts";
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

export function unpricedCostLabel(cost: number, missingCostEntries: number): string | undefined {
  return cost === 0 && missingCostEntries > 0 ? t("usage.overview.unpriced") : undefined;
}

function formatHeadlineCost(totals: UsageTotals): string {
  return (
    unpricedCostLabel(totals.totalCost, totals.missingCostEntries) ?? formatUsd(totals.totalCost)
  );
}

/** Labels a cost whose total can leave out usage that has no price. */
export function formatPartialCost(cost: number, partial: boolean): string {
  if (!partial) {
    return formatUsd(cost);
  }
  return cost > 0
    ? `${formatAnalysisCost(cost)} (${t("usage.partialShort")})`
    : t("usage.overview.unpriced");
}

/** Formats a recorded total, marking usage whose price is missing. */
export function formatTotalCost(
  totals: Pick<UsageTotals, "totalCost" | "missingCostEntries">,
): string {
  return totals.missingCostEntries > 0
    ? formatPartialCost(totals.totalCost, true)
    : formatAnalysisCost(totals.totalCost);
}

export function formatAnalysisCost(value: number): string {
  const magnitude = Math.abs(value);
  const decimals = magnitude === 0 || magnitude >= 0.01 ? 2 : magnitude >= 0.0001 ? 4 : 6;
  return formatUsd(value, decimals);
}

function formatHourLabel(hour: number): string {
  const date = new Date(Date.UTC(1970, 0, 1, hour));
  return formatTimeMs(date.getTime(), { hour: "numeric", timeZone: "UTC" });
}

export function formatRate(ratio: number, digits: number) {
  return ratio.toLocaleString(getLocale(), {
    style: "percent",
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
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
      value: formatRate(entry.rate, 2),
      weight: entry.rate,
      sub: `${Math.round(entry.errors).toLocaleString(getLocale())} ${normalizeLowercaseStringOrEmpty(t("usage.overview.errors"))} · ${Math.round(entry.msgs).toLocaleString(getLocale())} ${t("usage.overview.messagesAbbrev")}`,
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
  formatDayLabel,
  formatFullDate,
  formatHeadlineCost,
  formatUsageTokens,
};
