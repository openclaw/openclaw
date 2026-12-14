import { asDateTimestampMs } from "@openclaw/normalization-core/number-coercion";
import {
  getUtcCalendarTimeMs,
  isOffsetlessIsoDateTime,
  parseIsoCalendarTimeMs,
} from "../../shared/iso-time.js";
import { pruneMapToMaxSize } from "../map-size.js";

const ZONED_PARSE_FORMATTER_CACHE_MAX = 64;
// Locale and options are fixed for this cache; only the explicit zone varies.
const zonedParseFormatters = new Map<string, Intl.DateTimeFormat>();

// Interpret local wall-clock ISO strings in an explicit IANA time zone.
export function parseOffsetlessIsoDateTimeInTimeZone(
  raw: string,
  timeZone: string,
  fold: "earlier" | "reject" = "earlier",
):
  | { ok: true; iso: string }
  | { ok: false; reason: "invalid-timezone" | "invalid-datetime" | "ambiguous-datetime" } {
  const naiveMs = isOffsetlessIsoDateTime(raw) ? parseIsoCalendarTimeMs(raw) : undefined;
  if (naiveMs === undefined) {
    return { ok: false, reason: "invalid-datetime" };
  }
  let formatter = zonedParseFormatters.get(timeZone);
  if (!formatter) {
    try {
      formatter = new Intl.DateTimeFormat("en-US", {
        timeZone,
        era: "short",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23",
      });
    } catch {
      return { ok: false, reason: "invalid-timezone" };
    }
    pruneMapToMaxSize(zonedParseFormatters, ZONED_PARSE_FORMATTER_CACHE_MAX - 1);
    zonedParseFormatters.set(timeZone, formatter);
  }
  try {
    // Probe both sides of the local day to find non-hour folds and reject skipped times.
    // At Date-range endpoints, one side of the probe window may be out of range.
    const matchingInstants = [-86_400_000, 0, 86_400_000]
      .map((shiftMs) => asDateTimestampMs(naiveMs + shiftMs))
      .filter((probeMs) => probeMs !== undefined)
      .map((probeMs) => naiveMs - (getZonedWallTimeMs(probeMs, formatter) - probeMs))
      .filter(
        (candidateMs) =>
          asDateTimestampMs(candidateMs) !== undefined &&
          getZonedWallTimeMs(candidateMs, formatter) === naiveMs,
      );
    if (fold === "reject" && matchingInstants.some((ms) => ms !== matchingInstants[0])) {
      return { ok: false, reason: "ambiguous-datetime" };
    }
    return matchingInstants.length > 0
      ? { ok: true, iso: new Date(Math.min(...matchingInstants)).toISOString() }
      : { ok: false, reason: "invalid-datetime" };
  } catch {
    return { ok: false, reason: "invalid-datetime" };
  }
}

function getZonedWallTimeMs(utcMs: number, formatter: Intl.DateTimeFormat): number {
  const utcDate = new Date(utcMs);
  const parts = formatter.formatToParts(utcDate);
  const getNumericPart = (type: string) => {
    const part = parts.find((candidate) => candidate.type === type);
    return Number.parseInt(part?.value ?? "0", 10);
  };
  // Intl's era years are positive; ISO uses astronomical years (1 BC = 0).
  const eraYear = getNumericPart("year");
  const year = parts.find((part) => part.type === "era")?.value === "BC" ? 1 - eraYear : eraYear;
  return getUtcCalendarTimeMs(
    year,
    getNumericPart("month") - 1,
    getNumericPart("day"),
    getNumericPart("hour"),
    getNumericPart("minute"),
    getNumericPart("second"),
    utcDate.getUTCMilliseconds(),
  );
}
