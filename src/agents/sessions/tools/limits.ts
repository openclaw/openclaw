import { resolveIntegerOption } from "@openclaw/normalization-core/number-coercion";

export const WRITE_DIFF_MAX_BYTES = 1024 * 1024;
export const WRITE_APPEND_MAX_BYTES = 16 * 1024 * 1024;

export function normalizePositiveLimit(value: number | undefined, fallback: number): number {
  return resolveIntegerOption(value, fallback, { min: 1 });
}
