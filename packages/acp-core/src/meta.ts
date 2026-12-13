import { asFiniteNumber, asSafeIntegerInRange } from "@openclaw/normalization-core/number-coercion";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";

function readMetaValue<T>(
  meta: Record<string, unknown> | null | undefined,
  keys: string[],
  normalize: (value: unknown) => T | undefined,
): T | undefined {
  if (!meta) {
    return undefined;
  }
  for (const key of keys) {
    const normalized = normalize(meta[key]);
    if (normalized !== undefined) {
      return normalized;
    }
  }
  return undefined;
}

export function readMetadataString(
  meta: Record<string, unknown> | null | undefined,
  keys: string[],
): string | undefined {
  return readMetaValue(meta, keys, normalizeOptionalString);
}

export function readBool(
  meta: Record<string, unknown> | null | undefined,
  keys: string[],
): boolean | undefined {
  return readMetaValue(meta, keys, (value) => (typeof value === "boolean" ? value : undefined));
}

export function readMetadataNumber(
  meta: Record<string, unknown> | null | undefined,
  keys: string[],
): number | undefined {
  return readMetaValue(meta, keys, asFiniteNumber);
}

export function readNonNegativeInteger(
  meta: Record<string, unknown> | null | undefined,
  keys: string[],
): number | undefined {
  return readMetaValue(meta, keys, (value) => asSafeIntegerInRange(value, { min: 0 }));
}
