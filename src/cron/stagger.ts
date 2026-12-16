import { expectDefined } from "@openclaw/normalization-core";
import {
  asSafeIntegerInRange,
  MAX_DATE_TIMESTAMP_MS,
  parseStrictNonNegativeInteger,
} from "@openclaw/normalization-core/number-coercion";
import type { CronSchedule } from "./types.js";

const DEFAULT_TOP_OF_HOUR_STAGGER_MS = 5 * 60 * 1000;

function parseCronFields(expr: string) {
  return expr.trim().split(/\s+/).filter(Boolean);
}

const HOUR_LIST_PART = /^(?:\d+|\d+-\d+)(?:\/\d+)?$|^[*?](?:\/\d+)?$/;

function hasRecurringWildcardHour(field: string): boolean {
  const parts = field.split(",");
  return (
    parts.every((part) => HOUR_LIST_PART.test(part)) &&
    parts.some((part) => part.startsWith("*") || part.startsWith("?"))
  );
}

function isRecurringTopOfHourCronExpr(expr: string, source: "new" | "stored") {
  // New jobs persist their window. A missing window on older padded jobs meant exact timing.
  const isZeroCronField = (field: string | undefined) =>
    field === "0" || (source === "new" && field === "00");
  const fields = parseCronFields(expr);
  if (fields.length === 5) {
    const [minuteField, hourField] = fields;
    return (
      isZeroCronField(minuteField) &&
      hasRecurringWildcardHour(expectDefined(hourField, "stagger hour field"))
    );
  }
  if (fields.length === 6) {
    const [secondField, minuteField, hourField] = fields;
    return (
      isZeroCronField(secondField) &&
      isZeroCronField(minuteField) &&
      hasRecurringWildcardHour(expectDefined(hourField, "stagger hour field"))
    );
  }
  return false;
}

export function normalizeCronStaggerMs(raw: unknown): number | undefined {
  const numeric =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && raw.trim()
        ? (parseStrictNonNegativeInteger(raw) ?? Number.NaN)
        : Number.NaN;
  if (!Number.isFinite(numeric)) {
    return undefined;
  }
  const normalized = Math.max(0, Math.floor(numeric));
  return asSafeIntegerInRange(normalized, { max: MAX_DATE_TIMESTAMP_MS });
}

export function resolveDefaultCronStaggerMs(
  expr: string,
  source: "new" | "stored" = "new",
): number | undefined {
  return isRecurringTopOfHourCronExpr(expr, source) ? DEFAULT_TOP_OF_HOUR_STAGGER_MS : undefined;
}

export function resolveCronStaggerMs(schedule: Extract<CronSchedule, { kind: "cron" }>): number {
  const explicit = normalizeCronStaggerMs(schedule.staggerMs);
  if (explicit !== undefined) {
    return explicit;
  }
  const expr = (schedule as { expr?: unknown }).expr;
  const cronExpr = typeof expr === "string" ? expr : "";
  return resolveDefaultCronStaggerMs(cronExpr, "stored") ?? 0;
}
