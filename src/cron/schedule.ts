import { asDateTimestampMs } from "@openclaw/normalization-core/number-coercion";
import { Cron, CronDate } from "croner";
import { parseOffsetlessIsoDateTimeInTimeZone } from "../infra/format-time/parse-offsetless-zoned-datetime.js";
import { pruneMapToMaxSize } from "../infra/map-size.js";
import { resolveCronTimezone } from "./expression.js";
import { parseAbsoluteTimeMs } from "./parse.js";
import { coerceFiniteScheduleNumber } from "./schedule-number.js";
import type { CronSchedule } from "./types.js";

const CRON_EVAL_CACHE_MAX = 512;
const DAY_MS = 86_400_000;
const CRON_MIN_TIMESTAMP_MS = -8_640_000_000_000_000;
const cronEvalCache = new Map<string, Cron>();
const cronTimezoneFormatters = new WeakMap<Cron, Intl.DateTimeFormat>();

function resolveCachedCron(expr: string, timezone: string): Cron {
  const key = `${timezone}\u0000${expr}`;
  const cached = cronEvalCache.get(key);
  if (cached) {
    cronEvalCache.delete(key);
    cronEvalCache.set(key, cached);
    return cached;
  }
  pruneMapToMaxSize(cronEvalCache, CRON_EVAL_CACHE_MAX - 1);
  const next = new Cron(expr, { timezone, catch: false });
  cronEvalCache.set(key, next);
  return next;
}

function resolveCronFromSchedule(schedule: { tz?: string; expr?: unknown }) {
  if (typeof schedule.expr !== "string") {
    throw new Error("invalid cron schedule: expr is required");
  }
  const expr = schedule.expr.trim();
  if (!expr) {
    return undefined;
  }
  const timezone = resolveCronTimezone(schedule.tz);
  return { cron: resolveCachedCron(expr, timezone), timezone };
}

function hasNearbyCronTimezoneTransition(
  cron: Cron,
  timezone: string,
  nowMs: number,
  candidateMs: number,
): boolean {
  let formatter = cronTimezoneFormatters.get(cron);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      timeZoneName: "longOffset",
    });
    cronTimezoneFormatters.set(cron, formatter);
  }
  const resolvedFormatter = formatter;
  const readOffset = (instantMs: number) =>
    resolvedFormatter
      .formatToParts(new Date(instantMs))
      .find((part) => part.type === "timeZoneName")?.value;
  const currentOffset = readOffset(nowMs);
  const candidateOffset = readOffset(candidateMs);
  return (
    currentOffset !== candidateOffset ||
    currentOffset !== readOffset(nowMs - DAY_MS) ||
    candidateOffset !== readOffset(candidateMs - DAY_MS)
  );
}

function resolveCronWallTimeMs(instantMs: number, timezone: string): number {
  const local = new CronDate(new Date(instantMs), timezone);
  return Date.UTC(
    local.year,
    local.month,
    local.day,
    local.hour,
    local.minute,
    local.second,
    local.ms,
  );
}

function resolveFirstCronOccurrenceMs(instantMs: number, timezone: string): number | undefined {
  const wallTime = new Date(resolveCronWallTimeMs(instantMs, timezone)).toISOString().slice(0, -1);
  const resolved = parseOffsetlessIsoDateTimeInTimeZone(wallTime, timezone);
  return resolved.ok ? Date.parse(resolved.iso) : undefined;
}

function matchesCronOccurrence(cron: Cron, instant: Date): boolean {
  const matchesOccurrence = cron.match.bind(cron);
  return matchesOccurrence(instant);
}

function findCronTimezoneTransitionMs(
  firstMs: number,
  lastMs: number,
  timezone: string,
): number | undefined {
  let beforeSeconds = Math.floor(Math.min(firstMs, lastMs) / 1_000);
  let afterSeconds = Math.floor(Math.max(firstMs, lastMs) / 1_000);
  const previousOffsetMs =
    resolveCronWallTimeMs(beforeSeconds * 1_000, timezone) - beforeSeconds * 1_000;
  const nextOffsetMs = resolveCronWallTimeMs(afterSeconds * 1_000, timezone) - afterSeconds * 1_000;
  if (previousOffsetMs === nextOffsetMs) {
    return undefined;
  }
  while (afterSeconds - beforeSeconds > 1) {
    const middleSeconds = Math.floor((beforeSeconds + afterSeconds) / 2);
    const middleOffsetMs =
      resolveCronWallTimeMs(middleSeconds * 1_000, timezone) - middleSeconds * 1_000;
    if (middleOffsetMs === previousOffsetMs) {
      beforeSeconds = middleSeconds;
    } else {
      afterSeconds = middleSeconds;
    }
  }
  return afterSeconds * 1_000;
}

function resolveCronRunAtTransitionMs(
  cron: Cron,
  transitionMs: number,
  timezone: string,
): number | undefined {
  let transition = new Date(transitionMs);
  for (;;) {
    const candidate = matchesCronOccurrence(cron, transition)
      ? transition
      : cron.nextRun(transition);
    if (!candidate) {
      return undefined;
    }
    if (matchesCronOccurrence(cron, candidate)) {
      return resolveFirstCronOccurrenceMs(candidate.getTime(), timezone);
    }
    const candidateMs = candidate.getTime();
    const nextTransitionMs = findCronTimezoneTransitionMs(
      candidateMs - DAY_MS,
      candidateMs,
      timezone,
    );
    if (nextTransitionMs === undefined || nextTransitionMs <= transition.getTime()) {
      return undefined;
    }
    transition = new Date(nextTransitionMs);
  }
}

function resolveNextCronOccurrenceMs(
  cron: Cron,
  nowMs: number,
  nextMs: number,
  timezone: string,
): number | undefined {
  if (!matchesCronOccurrence(cron, new Date(nextMs))) {
    const transitionMs = findCronTimezoneTransitionMs(nextMs - DAY_MS, nextMs, timezone);
    return transitionMs === undefined
      ? undefined
      : resolveCronRunAtTransitionMs(cron, transitionMs, timezone);
  }

  const gapMs =
    resolveCronWallTimeMs(nextMs, timezone) -
    resolveCronWallTimeMs(nextMs - DAY_MS, timezone) -
    DAY_MS;
  if (gapMs > 0 && nextMs > nowMs) {
    const searchStartMs = Math.max(nowMs, nextMs - gapMs);
    const transitionMs = findCronTimezoneTransitionMs(searchStartMs, nextMs, timezone);
    if (transitionMs !== undefined) {
      return resolveCronRunAtTransitionMs(cron, transitionMs, timezone);
    }
  }

  const firstOccurrenceMs = resolveFirstCronOccurrenceMs(nextMs, timezone);
  if (firstOccurrenceMs === undefined || firstOccurrenceMs > nowMs) {
    return firstOccurrenceMs;
  }

  const firstCurrentOccurrenceMs = resolveFirstCronOccurrenceMs(nowMs, timezone);
  const inRepeatedInterval =
    firstCurrentOccurrenceMs !== undefined && firstCurrentOccurrenceMs < nowMs;
  const transitionStartMs = inRepeatedInterval ? firstCurrentOccurrenceMs : nowMs;
  const transitionEndMs = inRepeatedInterval ? nowMs : nextMs;
  const overlapMs = inRepeatedInterval
    ? nowMs - firstCurrentOccurrenceMs
    : nextMs - firstOccurrenceMs;
  const transitionMs = findCronTimezoneTransitionMs(transitionStartMs, transitionEndMs, timezone);
  if (transitionMs === undefined) {
    return undefined;
  }

  return resolveCronRunAtTransitionMs(cron, transitionMs + overlapMs, timezone);
}

function resolveValidatedNextCronOccurrenceMs(
  cron: Cron,
  nowMs: number,
  candidateMs: number,
  timezone: string,
): number | undefined {
  if (candidateMs > nowMs && !hasNearbyCronTimezoneTransition(cron, timezone, nowMs, candidateMs)) {
    return candidateMs;
  }
  const normalizedMs = resolveNextCronOccurrenceMs(cron, nowMs, candidateMs, timezone);
  return normalizedMs !== undefined && normalizedMs > nowMs ? normalizedMs : undefined;
}

export function computeNextRunAtMs(schedule: CronSchedule, nowMs: number): number | undefined {
  if (asDateTimestampMs(nowMs) === undefined) {
    return undefined;
  }
  if (schedule.kind === "at") {
    const atMs = parseAbsoluteTimeMs(schedule.at);
    if (atMs === null) {
      return undefined;
    }
    return atMs > nowMs ? atMs : undefined;
  }

  if (schedule.kind === "every") {
    const everyMsRaw = coerceFiniteScheduleNumber(schedule.everyMs);
    if (everyMsRaw === undefined) {
      return undefined;
    }
    const everyMs = Math.floor(everyMsRaw);
    if (everyMs < 1) {
      return undefined;
    }
    const anchorRaw = coerceFiniteScheduleNumber(schedule.anchorMs);
    if (schedule.anchorMs !== undefined && (anchorRaw === undefined || anchorRaw < 0)) {
      return undefined;
    }
    const anchor = Math.max(0, Math.floor(anchorRaw ?? nowMs));
    if (nowMs < anchor) {
      return anchor;
    }
    const elapsed = nowMs - anchor;
    const steps = Math.floor(elapsed / everyMs) + 1;
    return asDateTimestampMs(anchor + steps * everyMs);
  }

  if (schedule.kind === "on-exit" || schedule.kind === "stream" || schedule.kind === "event") {
    return undefined;
  }

  const resolvedCron = resolveCronFromSchedule(schedule);
  if (!resolvedCron) {
    return undefined;
  }
  const { cron, timezone } = resolvedCron;
  const nextMs = cron.nextRun(new Date(nowMs))?.getTime();
  if (nextMs === undefined) {
    return undefined;
  }

  const normalizedNextMs = resolveValidatedNextCronOccurrenceMs(cron, nowMs, nextMs, timezone);
  if (normalizedNextMs !== undefined) {
    return normalizedNextMs;
  }
  if (nextMs > nowMs) {
    return undefined;
  }

  const nextSecondMs = Math.floor(nowMs / 1000) * 1000 + 1000;
  const retryMs = cron.nextRun(new Date(nextSecondMs))?.getTime();
  if (retryMs !== undefined) {
    const normalizedRetryMs = resolveValidatedNextCronOccurrenceMs(cron, nowMs, retryMs, timezone);
    if (normalizedRetryMs !== undefined) {
      return normalizedRetryMs;
    }
  }
  const tomorrowMs = new Date(nowMs).setUTCHours(24, 0, 0, 0);
  const retry2Ms = cron.nextRun(new Date(tomorrowMs))?.getTime();
  return retry2Ms !== undefined
    ? resolveValidatedNextCronOccurrenceMs(cron, nowMs, retry2Ms, timezone)
    : undefined;
}

function previousRunBeforeMsByNextRunProbe(cron: Cron, refMs: number): number | undefined {
  const nextAfter = (instantMs: number) => {
    try {
      return cron.nextRun(new Date(instantMs))?.getTime();
    } catch {
      return undefined;
    }
  };
  const upperMs = Math.floor(refMs);
  let spanMs = DAY_MS * 366;
  let floorMs = Math.max(CRON_MIN_TIMESTAMP_MS, upperMs - spanMs);
  let firstMs = nextAfter(floorMs);
  while ((firstMs === undefined || firstMs >= refMs) && floorMs > CRON_MIN_TIMESTAMP_MS) {
    spanMs *= 2;
    floorMs = Math.max(CRON_MIN_TIMESTAMP_MS, upperMs - spanMs);
    firstMs = nextAfter(floorMs);
  }
  if (firstMs === undefined || firstMs >= refMs) {
    return undefined;
  }
  let lowMs = floorMs;
  let highMs = upperMs;
  while (highMs - lowMs > 1) {
    const midMs = lowMs + Math.floor((highMs - lowMs) / 2);
    const nextMs = nextAfter(midMs);
    if (nextMs !== undefined && nextMs < refMs) {
      lowMs = midMs;
    } else {
      highMs = midMs;
    }
  }
  const candidateMs = nextAfter(lowMs);
  return candidateMs !== undefined && candidateMs < refMs ? candidateMs : undefined;
}

function previousRunBeforeMs(cron: Cron, refMs: number): number | undefined {
  try {
    return cron.previousRuns(1, new Date(refMs))[0]?.getTime();
  } catch {
    return previousRunBeforeMsByNextRunProbe(cron, refMs);
  }
}

export function computePreviousRunAtMs(schedule: CronSchedule, nowMs: number): number | undefined {
  if (schedule.kind !== "cron" || asDateTimestampMs(nowMs) === undefined) {
    return undefined;
  }
  const resolvedCron = resolveCronFromSchedule(schedule);
  if (!resolvedCron) {
    return undefined;
  }
  const { cron, timezone } = resolvedCron;
  let previousMs = previousRunBeforeMs(cron, nowMs);
  if (
    previousMs !== undefined &&
    previousMs < nowMs &&
    !hasNearbyCronTimezoneTransition(cron, timezone, nowMs, previousMs)
  ) {
    return previousMs;
  }

  const firstCurrentOccurrenceMs = resolveFirstCronOccurrenceMs(nowMs, timezone);
  if (firstCurrentOccurrenceMs !== undefined && firstCurrentOccurrenceMs < nowMs) {
    const transitionMs = findCronTimezoneTransitionMs(firstCurrentOccurrenceMs, nowMs, timezone);
    if (transitionMs !== undefined) {
      const overlapEndMs = transitionMs + nowMs - firstCurrentOccurrenceMs;
      const candidateMs = previousRunBeforeMs(cron, overlapEndMs);
      if (candidateMs !== undefined) {
        previousMs = candidateMs;
      }
    }
  }
  if (previousMs === undefined) {
    return undefined;
  }

  while (
    !matchesCronOccurrence(cron, new Date(previousMs)) ||
    (resolveFirstCronOccurrenceMs(previousMs, timezone) ?? previousMs) >= nowMs
  ) {
    const transitionMs = findCronTimezoneTransitionMs(previousMs - DAY_MS, previousMs, timezone);
    if (transitionMs === undefined) {
      return undefined;
    }
    const beforeTransition = new Date(transitionMs - 1_000);
    const candidateMs = matchesCronOccurrence(cron, beforeTransition)
      ? beforeTransition.getTime()
      : previousRunBeforeMs(cron, beforeTransition.getTime());
    if (candidateMs === undefined || candidateMs >= previousMs) {
      return undefined;
    }
    previousMs = candidateMs;
  }

  const normalizedPreviousMs = resolveFirstCronOccurrenceMs(previousMs, timezone);
  return normalizedPreviousMs !== undefined && normalizedPreviousMs < nowMs
    ? normalizedPreviousMs
    : undefined;
}
