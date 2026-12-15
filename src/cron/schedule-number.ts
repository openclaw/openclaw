import {
  asDateTimestampMs,
  parseStrictFiniteNumber,
} from "@openclaw/normalization-core/number-coercion";

export function coerceFiniteScheduleNumber(value: unknown): number | undefined {
  const parsed = parseStrictFiniteNumber(value);
  return asDateTimestampMs(parsed);
}
