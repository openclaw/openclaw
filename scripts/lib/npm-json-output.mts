export function resolveNpmJsonEntries(value: unknown): unknown[] {
  if (Array.isArray(value)) {
    return value;
  }
  if (value && typeof value === "object") {
    const looksLikeEntry =
      ("id" in value && typeof value.id === "string") ||
      ("name" in value && typeof value.name === "string") ||
      ("version" in value && typeof value.version === "string") ||
      ("filename" in value && typeof value.filename === "string");
    if (!looksLikeEntry) {
      const entries = Object.values(value).filter(
        (entry) => Boolean(entry) && typeof entry === "object" && !Array.isArray(entry),
      );
      if (entries.length > 0) {
        return entries;
      }
    }
  }
  return [value];
}

export function resolveNpmJsonString(value: unknown): string {
  const entries = resolveNpmJsonEntries(value);
  const entry = entries.length === 1 ? entries[0] : undefined;
  return typeof entry === "string" ? entry.trim() : "";
}
