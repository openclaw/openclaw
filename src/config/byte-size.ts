import { parseByteSize } from "../cli/parse-bytes.js";

export function parseNonNegativeByteSize(value: unknown): number | null {
  if (typeof value === "number") {
    const int = Math.floor(value);
    return Number.isSafeInteger(int) && int >= 0 ? int : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      return null;
    }
    try {
      const bytes = parseByteSize(trimmed);
      return bytes >= 0 ? bytes : null;
    } catch {
      return null;
    }
  }
  return null;
}

export function isValidNonNegativeByteSizeString(value: string): boolean {
  return parseNonNegativeByteSize(value) !== null;
}
