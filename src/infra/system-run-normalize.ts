export { normalizeNullableString as normalizeNonEmptyString } from "@openclaw/normalization-core/string-coerce";
export { readNonBlankString } from "@openclaw/normalization-core/string-coerce";

export function normalizeStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String) : [];
}
