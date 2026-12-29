import {
  asDateTimestampMs,
  parseStrictNonNegativeInteger,
} from "@openclaw/normalization-core/number-coercion";

export function hasMultipleHardlinks(raw: string): boolean {
  const linkCount = parseStrictNonNegativeInteger(raw);
  return linkCount === undefined ? /^\d+$/.test(raw) : linkCount > 1;
}

export function parseSandboxStatSize(value: string | undefined): number {
  const raw = value ?? "0";
  const parsed = parseStrictNonNegativeInteger(raw);
  if (parsed !== undefined) {
    return parsed;
  }
  return /^\d+$/.test(raw) ? Number.MAX_SAFE_INTEGER : 0;
}

export function parseSandboxStatMtimeMs(value: string | undefined): number {
  const raw = value ?? "0";
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const mtimeMs = Number(raw) * 1000;
    return asDateTimestampMs(mtimeMs) ?? 0;
  }
  const parsed = Date.parse(raw);
  return asDateTimestampMs(parsed) ?? 0;
}
