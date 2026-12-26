/// <reference lib="esnext.temporal" />
import { asDateTimestampMs } from "@openclaw/normalization-core/number-coercion";
import { CronPattern } from "croner";
import { resolveUserTimezone } from "../agents/date-time.js";
import { resolveCronTimezone } from "./expression.js";
import type { CronActiveHours } from "./types-shared.js";
import type { CronSchedule } from "./types.js";
import type { DeferredHookAction } from "./wake-contract.js";

const SEASONAL_WINDOW_COUNT = 366;
export const ACTIVE_WINDOW_LOOKAHEAD_MS = 48 * 3_600_000;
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
  if (typeof Temporal !== "undefined") {
    return new Temporal.ZonedDateTime(0n, left).equals(new Temporal.ZonedDateTime(0n, right));
  }
  const canonical = (timeZone: string) =>
    new Intl.DateTimeFormat("en-US", { timeZone }).resolvedOptions().timeZone;
  return canonical(left) === canonical(right);
}

function activeHoursFormatter(active: CronActiveHours, userTimezone?: string) {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: activeHoursTimezone(active, userTimezone),
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
}

function containsMinute({ start, end }: CronActiveHours, minute: string) {
  return start <= end ? minute >= start && minute < end : minute >= start || minute < end;
}

function clockMs(time: string) {
  return (Number(time.slice(0, 2)) * 60 + Number(time.slice(3))) * 60_000;
}

function intervalPhaseStepMs(everyMs: number) {
  let periodMs = 86_400_000;
  let intervalMs = Math.floor(everyMs);
  while (intervalMs > 0) {
    const remainder = periodMs % intervalMs;
    periodMs = intervalMs;
    intervalMs = remainder;
  }
  return periodMs;
}

export function firstActiveIntervalRunAtMs(
  active: CronActiveHours,
  firstRunMs: number,
  everyMs: number,
  userTimezone?: string,
) {
  const step = Math.floor(everyMs);
  const slots = Math.max(
    86_400_000 / intervalPhaseStepMs(step),
    Math.floor(ACTIVE_WINDOW_LOOKAHEAD_MS / step) + 1,
  );
  const formatter = activeHoursFormatter(active, userTimezone);
  const minuteBudget = ACTIVE_WINDOW_LOOKAHEAD_MS / 60_000;
  let slot = 0;
  for (let i = 0; i < minuteBudget && slot < slots; i++) {
    const at = asDateTimestampMs(firstRunMs + slot * step);
    if (at === undefined) {
      return undefined;
    }
    const minute = formatter.format(at);
    if (containsMinute(active, minute)) {
      return at;
    }
    if (i === 0 && step >= 60_000 && step % 60_000 === 0) {
      const opening = projectedOpening(active, formatter, at, minute);
      if (opening !== undefined && opening > at) {
        slot = Math.ceil((opening - at) / step);
        i = slot - 1;
        continue;
      }
    }
    const nextMinute = (Math.floor(at / 60_000) + 1) * 60_000;
    slot += Math.ceil((nextMinute - at) / step);
  }
  return undefined;
}

export function canCronScheduleReachActiveHours(
  schedule: CronSchedule,
  active: CronActiveHours,
  runAtMs: number,
  staggerOffsetMs: number,
  userTimezone?: string,
  hookAction?: DeferredHookAction,
): boolean | "unknown" {
  if (active.start === active.end) {
    return false;
  }
  if (schedule.kind !== "every" && schedule.kind !== "cron") {
    return true;
  }
  const startMs = clockMs(active.start);
  const endMs = clockMs(active.end);
  const windowMs = (endMs > startMs ? endMs : endMs + 86_400_000) - startMs;
  if (schedule.kind === "every") {
    const utc = sameTimeZone(activeHoursTimezone(active, userTimezone), "UTC");
    if (hookAction === "wake" && (!utc || schedule.anchorMs === undefined)) {
      return isCronWithinActiveHours(active, runAtMs, userTimezone) || "unknown";
    }
    const periodMs = intervalPhaseStepMs(schedule.everyMs);
    const cycleReachesWindow = (phaseMs: number) =>
      (((Math.floor(phaseMs) - startMs) % periodMs) + periodMs) % periodMs < windowMs;
    const anchor = schedule.anchorMs ?? runAtMs;
    if (utc) {
      return cycleReachesWindow(runAtMs) || cycleReachesWindow(anchor);
    }
    const formatter = activeHoursFormatter(active, userTimezone);
    const minute = Math.floor(runAtMs / 60_000) * 60_000;
    for (let day = 0; day < SEASONAL_WINDOW_COUNT; day++) {
      const at = asDateTimestampMs(minute + day * 86_400_000);
      if (at === undefined) {
        break;
      }
      const offset = clockMs(formatter.format(at)) - (minute % 86_400_000);
      if (cycleReachesWindow(runAtMs + offset) || cycleReachesWindow(anchor + offset)) {
        return true;
      }
    }
    return false;
  }
  const timezone = resolveCronTimezone(schedule.tz);
  if (isCronWithinActiveHours(active, runAtMs, userTimezone)) {
    return true;
  }
  if (
    !sameTimeZone(timezone, activeHoursTimezone(active, userTimezone)) ||
    (staggerOffsetMs > 0 && !sameTimeZone(timezone, "UTC"))
  ) {
    return "unknown";
  }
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
          pattern.second.some((secondSet, s) => {
            const shiftedMs = ((h * 3_600 + m * 60 + s) * 1_000 + staggerOffsetMs) % 86_400_000;
            return secondSet && (shiftedMs - startMs + 86_400_000) % 86_400_000 < windowMs;
          }),
      ),
  );
}

export function isCronWithinActiveHours(
  active: CronActiveHours | undefined,
  nowMs: number,
  userTimezone?: string,
): boolean {
  return firstCronActiveTimeInRange(active, nowMs, nowMs, userTimezone) !== undefined;
}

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
  return firstOpening(active, activeHoursFormatter(active, userTimezone), fromMs, throughMs);
}

export function firstActiveCronRunAtMs(
  active: CronActiveHours,
  pending: number,
  nextRun: (afterMs: number) => number | undefined,
  userTimezone?: string,
  hookAction?: DeferredHookAction,
) {
  const formatter = activeHoursFormatter(active, userTimezone);
  const webhook = hookAction === "wake";
  let through = pending + ACTIVE_WINDOW_LOOKAHEAD_MS;
  let cursor = pending;
  for (let i = 0; webhook ? cursor <= through : i < SEASONAL_WINDOW_COUNT; i++) {
    const opening = firstOpening(active, formatter, cursor, through);
    const later = opening === undefined ? undefined : nextRun(opening - 1);
    if (later === undefined || containsMinute(active, formatter.format(later))) {
      return later;
    }
    cursor = later + 1;
    if (!webhook) {
      through = cursor + ACTIVE_WINDOW_LOOKAHEAD_MS;
    } else if (i === 0) {
      through = Math.max(through, later + 86_400_000);
    }
  }
  return undefined;
}

function projectedOpening(
  active: CronActiveHours,
  formatter: Intl.DateTimeFormat,
  fromMs: number,
  minute: string,
) {
  const delay = (clockMs(active.start) - clockMs(minute) + 86_400_000) % 86_400_000;
  const opening = asDateTimestampMs(fromMs + delay);
  return opening !== undefined && formatter.format(opening) === active.start ? opening : undefined;
}

function firstOpening(
  active: CronActiveHours,
  formatter: Intl.DateTimeFormat,
  fromMs: number,
  throughMs: number,
): number | undefined {
  if (fromMs > throughMs) {
    return undefined;
  }
  const minute = formatter.format(fromMs);
  if (containsMinute(active, minute)) {
    return fromMs;
  }
  const minuteStart = Math.floor(fromMs / 60_000) * 60_000;
  if (minuteStart + 60_000 > throughMs) {
    return undefined;
  }
  const opening = projectedOpening(active, formatter, minuteStart, minute);
  if (opening !== undefined) {
    return opening <= throughMs ? opening : undefined;
  }
  for (let at = minuteStart + 60_000; at <= throughMs; at += 60_000) {
    if (containsMinute(active, formatter.format(at))) {
      return at;
    }
  }
  return undefined;
}
