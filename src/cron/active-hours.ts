/// <reference lib="esnext.temporal" />
import { CronPattern } from "croner";
import { resolveUserTimezone } from "../agents/date-time.js";
import { resolveCronTimezone } from "./expression.js";
import { resolveCronStaggerMs } from "./stagger.js";
import type { CronActiveHours } from "./types-shared.js";
import type { CronSchedule } from "./types.js";

export const OUTSIDE_CRON_ACTIVE_HOURS = "Outside this automation's active hours";

export function assertCronActiveHours(active: CronActiveHours): void {
  if (
    !/^([01]\d|2[0-3]):[0-5]\d$/.test(active.start) ||
    !/^(([01]\d|2[0-3]):[0-5]\d|24:00)$/.test(active.end)
  ) {
    throw new Error("cron activeHours requires HH:MM start/end (24:00 is allowed only for end)");
  }
  if (active.timezone !== undefined && active.timezone !== "user" && active.timezone !== "local") {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: active.timezone }).format(0);
    } catch {
      throw new Error("cron activeHours.timezone must be user, local, or an IANA timezone");
    }
  }
}

function activeHoursTimezone(active: CronActiveHours, userTimezone?: string) {
  const zone = active.timezone;
  return !zone || zone === "user"
    ? resolveUserTimezone(userTimezone)
    : zone === "local"
      ? resolveCronTimezone()
      : zone;
}

function sameTimeZone(left: string, right: string): boolean {
  if (left === right) {
    return true;
  }
  // Temporal compares IANA aliases by identity. Older Node uses ICU's canonical names.
  if (typeof Temporal !== "undefined") {
    return new Temporal.ZonedDateTime(0n, left).equals(new Temporal.ZonedDateTime(0n, right));
  }
  const canonical = (timeZone: string) =>
    new Intl.DateTimeFormat("en-US", { timeZone }).resolvedOptions().timeZone;
  return canonical(left) === canonical(right);
}

function containsMinute({ start, end }: CronActiveHours, minute: string) {
  return start <= end ? minute >= start && minute < end : minute >= start || minute < end;
}

/** Reject only proven mismatches: dates can remove clock slots, never add them. */
export function canCronScheduleReachActiveHours(
  schedule: CronSchedule,
  active: CronActiveHours,
  runAtMs: number,
  userTimezone?: string,
): boolean {
  if (active.start === active.end) {
    return false;
  }
  if (schedule.kind === "every" && schedule.everyMs % 86_400_000 === 0) {
    // Whole days preserve the UTC clock slot. A delayed run can differ from its anchor.
    return (
      !sameTimeZone(activeHoursTimezone(active, userTimezone), "UTC") ||
      isCronWithinActiveHours(active, runAtMs, userTimezone) ||
      schedule.anchorMs === undefined ||
      isCronWithinActiveHours(active, schedule.anchorMs, userTimezone)
    );
  }
  if (schedule.kind !== "cron" || resolveCronStaggerMs(schedule) !== 0) {
    return true;
  }
  const timezone = resolveCronTimezone(schedule.tz);
  // Catch-up and paced runs need not land on the authored cron expression.
  if (isCronWithinActiveHours(active, runAtMs, userTimezone)) {
    return true;
  }
  if (!sameTimeZone(timezone, activeHoursTimezone(active, userTimezone))) {
    return true;
  }
  // Cron also accepts one-time ISO dates, which have no repeating clock pattern.
  let pattern: CronPattern;
  try {
    pattern = new CronPattern(schedule.expr, timezone);
  } catch {
    return false;
  }
  return pattern.hour.some(
    (hourSet, h) =>
      hourSet &&
      pattern.minute.some(
        (minuteSet, m) =>
          minuteSet &&
          containsMinute(active, `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`),
      ),
  );
}

/** Wall-clock comparison preserves overnight windows and both DST occurrences. */
export function isCronWithinActiveHours(
  active: CronActiveHours | undefined,
  nowMs: number,
  userTimezone?: string,
): boolean {
  return firstCronActiveTimeInRange(active, nowMs, nowMs, userTimezone) !== undefined;
}

/** Check real minute boundaries so DST gaps and repeated hours match admission. */
export function firstCronActiveTimeInRange(
  active: CronActiveHours | undefined,
  fromMs: number,
  throughMs: number,
  userTimezone?: string,
): number | undefined {
  if (!active) {
    return fromMs;
  }
  if (active.start === active.end) {
    return undefined;
  }
  const timeZone = activeHoursTimezone(active, userTimezone);
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  for (let at = fromMs; at <= throughMs; at = (Math.floor(at / 60_000) + 1) * 60_000) {
    const minute = formatter.format(at);
    if (containsMinute(active, minute)) {
      return at;
    }
  }
  return undefined;
}

const MAX_ACTIVE_HOURS_QUIET_SPAN_MS = 48 * 60 * 60_000;

/**
 * Effective earliest start timestamp for stale-delivery checks.
 * A one-shot (`at`) job held by `activeHours` cannot run during quiet hours, so
 * intentional quiet time before the window first opens does not count as late-start delay.
 */
export function resolveCronDeliveryStartBaselineMs(params: {
  scheduleKind?: string;
  activeHours?: CronActiveHours;
  scheduledAtMs: number;
  runStartedAt: number;
  userTimezone?: string;
}): number {
  if (
    params.scheduleKind !== "at" ||
    !params.activeHours ||
    params.runStartedAt <= params.scheduledAtMs
  ) {
    return params.scheduledAtMs;
  }
  const searchThroughMs = Math.min(
    params.runStartedAt,
    params.scheduledAtMs + MAX_ACTIVE_HOURS_QUIET_SPAN_MS,
  );
  const firstActiveAtMs = firstCronActiveTimeInRange(
    params.activeHours,
    params.scheduledAtMs,
    searchThroughMs,
    params.userTimezone,
  );
  return firstActiveAtMs ?? params.scheduledAtMs;
}
