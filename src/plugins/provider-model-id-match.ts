import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";

export function matchesExactOrPrefix(id: string, values: readonly string[]): boolean {
  const normalizedId = normalizeLowercaseStringOrEmpty(id);
  return values.some((value) => {
    const normalizedValue = normalizeLowercaseStringOrEmpty(value);
    return normalizedId.startsWith(normalizedValue);
  });
}
