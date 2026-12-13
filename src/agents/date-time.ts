/**
 * Normalizes timestamps and formats user-facing dates/times for agent prompts.
 */
import { execFileSync } from "node:child_process";
import { resolveDateTimestampMs } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveReportedTimeZone } from "../infra/format-time/format-datetime.js";
import type { PersistedUserTurnMessage } from "../sessions/user-turn-input.types.js";

type ResolvedTimeFormat = "12" | "24";

let cachedTimeFormat: ResolvedTimeFormat | undefined;
// Retain only the latest timezone formatter for each prompt format.
let dateStampFormatter: { timeZone: string; formatter: Intl.DateTimeFormat } | undefined;
let userTimeFormatter:
  | { timeZone: string; format: ResolvedTimeFormat; formatter: Intl.DateTimeFormat }
  | undefined;

/** Resolve a valid IANA timezone from config, host preferences, or UTC. */
export function resolveUserTimezone(configured?: string): string {
  const trimmed = configured?.trim();
  if (trimmed) {
    try {
      getDateStampFormatter(trimmed);
      return trimmed;
    } catch {}
  }
  const host = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return host?.trim() || "UTC";
}

/** Resolve 12/24-hour display preference, detecting the host for `auto`. */
export function resolveUserTimeFormat(preference?: "auto" | "12" | "24"): ResolvedTimeFormat {
  if (preference === "12" || preference === "24") {
    return preference;
  }
  if (cachedTimeFormat) {
    return cachedTimeFormat;
  }
  cachedTimeFormat = detectSystemTimeFormat() ? "24" : "12";
  return cachedTimeFormat;
}

function getDateStampFormatter(timeZone: string): Intl.DateTimeFormat {
  if (dateStampFormatter?.timeZone === timeZone) {
    return dateStampFormatter.formatter;
  }
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  dateStampFormatter = { timeZone, formatter };
  return formatter;
}

/** Format a stable YYYY-MM-DD stamp in the requested timezone. */
export function formatDateStamp(nowMs: number, timeZone: string): string {
  const timestampMs = resolveDateTimestampMs(nowMs);
  const date = new Date(timestampMs);
  const parts = getDateStampFormatter(timeZone).formatToParts(date);
  const year = parts.find((part) => part.type === "year")?.value;
  const month = parts.find((part) => part.type === "month")?.value;
  const day = parts.find((part) => part.type === "day")?.value;
  return `${year}-${month}-${day}`;
}

export const TEMPORAL_CONTEXT_HEADING = "## Temporal Context";

/** The sender's clock is fixed to the admitted message, including when replayed later. */
export function readSenderArrival(message?: PersistedUserTurnMessage) {
  const timezone = resolveReportedTimeZone(
    asOptionalRecord(message?.["__openclaw"]?.transport)?.senderTimeZone,
  );
  return timezone && message ? { timezone, timestamp: message.timestamp } : undefined;
}

/** Build the current turn's calendar without changing the configured session clock. */
export function buildTemporalContextText(params: {
  configuredTimezone?: string;
  sessionStatusAvailable: boolean;
  userMessage?: PersistedUserTurnMessage;
}): string {
  const arrival = readSenderArrival(params.userMessage);
  const userTimezone = arrival?.timezone ?? resolveUserTimezone(params.configuredTimezone);
  const clock = arrival ? "live session clock" : "exact current time";
  return [
    TEMPORAL_CONTEXT_HEADING,
    `Current date: ${formatDateStamp(arrival?.timestamp ?? Date.now(), userTimezone)}`,
    `Time zone: ${userTimezone}`,
    ...(arrival
      ? ["This is the sender's date at message arrival. Interpret relative dates from this day."]
      : []),
    ...(params.sessionStatusAvailable ? [`For the ${clock}, use \`session_status\`.`] : []),
  ].join("\n");
}

/** Normalize Date, second, millisecond, or parseable string timestamps. */
function normalizeTimestamp(
  raw: unknown,
): { timestampMs: number; timestampUtc: string } | undefined {
  if (raw == null) {
    return undefined;
  }
  let timestampMs: number | undefined;

  if (raw instanceof Date) {
    timestampMs = raw.getTime();
  } else if (typeof raw === "number" && Number.isFinite(raw)) {
    timestampMs = raw < 1_000_000_000_000 ? Math.round(raw * 1000) : Math.round(raw);
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) {
      return undefined;
    }
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num)) {
        timestampMs = Math.round(num * (trimmed.includes(".") || trimmed.length < 13 ? 1000 : 1));
      }
    } else {
      const parsed = Date.parse(trimmed);
      if (!Number.isNaN(parsed)) {
        timestampMs = parsed;
      }
    }
  }

  if (timestampMs === undefined || !Number.isSafeInteger(timestampMs)) {
    return undefined;
  }
  try {
    return { timestampMs, timestampUtc: new Date(timestampMs).toISOString() };
  } catch {
    return undefined;
  }
}

/** Add normalized timestamp fields without overwriting valid existing values. */
export function withNormalizedTimestamp<T extends Record<string, unknown>>(
  value: T,
  rawTimestamp: unknown,
): T & { timestampMs?: number; timestampUtc?: string } {
  const normalized = normalizeTimestamp(rawTimestamp);
  if (!normalized) {
    return value;
  }
  return {
    ...value,
    timestampMs:
      typeof value.timestampMs === "number" && Number.isFinite(value.timestampMs)
        ? value.timestampMs
        : normalized.timestampMs,
    timestampUtc:
      typeof value.timestampUtc === "string" && value.timestampUtc.trim()
        ? value.timestampUtc
        : normalized.timestampUtc,
  };
}

function detectSystemTimeFormat(): boolean {
  try {
    if (process.platform === "darwin") {
      const result = execFileSync("defaults", ["read", "-g", "AppleICUForce24HourTime"], {
        encoding: "utf8",
        timeout: 500,
        stdio: ["pipe", "pipe", "pipe"],
      }).trim();
      if (result === "1" || result === "0") {
        return result === "1";
      }
    } else if (process.platform === "win32") {
      const result = execFileSync(
        "powershell",
        ["-Command", "(Get-Culture).DateTimeFormat.ShortTimePattern"],
        { encoding: "utf8", timeout: 1000 },
      ).trim();
      if (result.startsWith("H") || result.startsWith("h")) {
        return result.startsWith("H");
      }
    }
  } catch {
    // Missing OS preferences and failed probes use the portable Intl fallback.
  }

  // Read the declared cycle; localized hour digits need not contain ASCII "13".
  const formatter = new Intl.DateTimeFormat(undefined, { hour: "numeric" });
  return formatter.resolvedOptions().hour12 === false;
}

function ordinalSuffix(day: number): string {
  if (day >= 11 && day <= 13) {
    return "th";
  }
  return ["th", "st", "nd", "rd"][day % 10] ?? "th";
}

/** Format the prompt-facing localized time string with weekday and date. */
export function formatUserTime(
  date: Date,
  timeZone: string,
  format: ResolvedTimeFormat,
): string | undefined {
  const use24Hour = format === "24";
  try {
    let formatter =
      userTimeFormatter?.timeZone === timeZone && userTimeFormatter.format === format
        ? userTimeFormatter.formatter
        : undefined;
    if (!formatter) {
      formatter = new Intl.DateTimeFormat("en-US", {
        timeZone,
        weekday: "long",
        year: "numeric",
        month: "long",
        day: "numeric",
        hour: use24Hour ? "2-digit" : "numeric",
        minute: "2-digit",
        hourCycle: use24Hour ? "h23" : "h12",
      });
      userTimeFormatter = { timeZone, format, formatter };
    }
    const parts = formatter.formatToParts(date);
    const map: Record<string, string> = {};
    for (const part of parts) {
      if (part.type !== "literal") {
        map[part.type] = part.value;
      }
    }
    if (!map.weekday || !map.year || !map.month || !map.day || !map.hour || !map.minute) {
      return undefined;
    }
    const dayNum = Number.parseInt(map.day, 10);
    const suffix = ordinalSuffix(dayNum);
    const timePart = use24Hour
      ? `${map.hour}:${map.minute}`
      : `${map.hour}:${map.minute} ${map.dayPeriod}`;
    return `${map.weekday}, ${map.month} ${dayNum}${suffix}, ${map.year} - ${timePart}`;
  } catch {
    return undefined;
  }
}
