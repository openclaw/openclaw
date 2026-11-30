/**
 * Claude CLI subscription limits name their reset as wall-clock time in an IANA zone
 * instead of a duration, e.g. "You've hit your weekly limit · resets Dec 4 at 2am
 * (Europe/Warsaw)" or "5-hour limit reached ∙ resets 8:30pm (UTC)". Without this
 * reading the profile gets no cooldown and the next turn reuses the exhausted account.
 */
const CLAUDE_CLI_RESET_RE =
  /\bresets\s+(?:(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+(\d{1,2})(?:,?\s+(\d{4}))?\s+at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*\(([A-Za-z_]+(?:\/[A-Za-z0-9_+-]+){0,2}|UTC)\)/i;

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MS_PER_DAY = 24 * 60 * 60 * 1000;
/** Longer than any subscription window (weekly) with slack; anything beyond is not a reset. */
const MAX_RESET_SECONDS = 40 * 24 * 60 * 60;

type ZoneParts = {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
};

function zoneParts(timestampMs: number, timeZone: string): ZoneParts {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(timestampMs));
  const read = (type: keyof ZoneParts) =>
    Number(parts.find((part) => part.type === type)?.value ?? Number.NaN);
  return {
    year: read("year"),
    month: read("month"),
    day: read("day"),
    hour: read("hour"),
    minute: read("minute"),
    second: read("second"),
  };
}

function zoneOffsetMs(timestampMs: number, timeZone: string): number {
  const p = zoneParts(timestampMs, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second);
  return asUtc - Math.floor(timestampMs / 1000) * 1000;
}

/** Wall-clock time in a zone to a UTC instant; two passes settle DST boundaries. */
function wallTimeToUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): number {
  const wall = Date.UTC(year, month, day, hour, minute);
  const first = wall - zoneOffsetMs(wall, timeZone);
  return wall - zoneOffsetMs(first, timeZone);
}

/** Seconds until the reset named in Claude CLI limit text, or undefined when absent or implausible. */
export function claudeCliResetSeconds(
  message: string | undefined,
  nowMs = Date.now(),
): number | undefined {
  if (!message) {
    return undefined;
  }
  const match = CLAUDE_CLI_RESET_RE.exec(message);
  if (!match) {
    return undefined;
  }
  const [, monthName, dayText, yearText, hourText, minuteText, meridiem, timeZone] = match;
  if (!hourText || !meridiem || !timeZone) {
    return undefined;
  }
  const hour12 = Number(hourText);
  const minute = minuteText ? Number(minuteText) : 0;
  if (hour12 < 1 || hour12 > 12 || minute > 59) {
    return undefined;
  }
  const hour = (hour12 % 12) + (meridiem.toLowerCase() === "pm" ? 12 : 0);
  try {
    const today = zoneParts(nowMs, timeZone);
    let resetMs: number;
    if (monthName) {
      const month = MONTHS.indexOf(monthName.slice(0, 3).toLowerCase());
      const day = Number(dayText);
      const year = yearText ? Number(yearText) : today.year;
      resetMs = wallTimeToUtcMs(year, month, day, hour, minute, timeZone);
      // "resets Jan 2" seen in late December belongs to next year.
      if (!yearText && resetMs < nowMs - MS_PER_DAY) {
        resetMs = wallTimeToUtcMs(year + 1, month, day, hour, minute, timeZone);
      }
    } else {
      // A bare time is the next occurrence of that wall-clock time.
      resetMs = wallTimeToUtcMs(today.year, today.month - 1, today.day, hour, minute, timeZone);
      for (let extraDays = 1; resetMs <= nowMs && extraDays <= 2; extraDays += 1) {
        resetMs = wallTimeToUtcMs(
          today.year,
          today.month - 1,
          today.day + extraDays,
          hour,
          minute,
          timeZone,
        );
      }
    }
    if (!Number.isFinite(resetMs)) {
      return undefined;
    }
    const seconds = (resetMs - nowMs) / 1000;
    return seconds > 0 && seconds <= MAX_RESET_SECONDS ? seconds : undefined;
  } catch {
    // Unknown time zone names throw a RangeError in Intl.
    return undefined;
  }
}
