import {
  asSafeIntegerInRange,
  MAX_DATE_TIMESTAMP_MS,
  parseStrictNonNegativeInteger,
} from "@openclaw/normalization-core/number-coercion";
import { resolveDefaultCronStaggerMs } from "../../scripts/lib/cron-stagger.mjs";
import type { CronSchedule } from "./types.js";

export { resolveDefaultCronStaggerMs };

/** Normalizes explicit stagger values from config, preserving zero as "run exactly on schedule". */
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

/** Resolves the effective stagger for a cron schedule, preferring explicit values over defaults. */
export function resolveCronStaggerMs(schedule: Extract<CronSchedule, { kind: "cron" }>): number {
  const explicit = normalizeCronStaggerMs(schedule.staggerMs);
  if (explicit !== undefined) {
    return explicit;
  }
  const expr = (schedule as { expr?: unknown }).expr;
  const cronExpr = typeof expr === "string" ? expr : "";
  return resolveDefaultCronStaggerMs(cronExpr) ?? 0;
}
