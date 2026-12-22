import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";

const EXPLICIT_ELEVATED_ALLOW_FIELDS = ["id", "from", "e164", "name", "username", "tag"] as const;

export type ExplicitElevatedAllowField = (typeof EXPLICIT_ELEVATED_ALLOW_FIELDS)[number];

export function parseExplicitElevatedAllowEntry(entry: string) {
  const separatorIndex = entry.indexOf(":");
  if (separatorIndex <= 0) {
    return null;
  }
  const fieldRaw = normalizeLowercaseStringOrEmpty(entry.slice(0, separatorIndex));
  const field = EXPLICIT_ELEVATED_ALLOW_FIELDS.find((candidate) => candidate === fieldRaw);
  if (!field) {
    return null;
  }
  const value = entry.slice(separatorIndex + 1).trim();
  if (!value) {
    return null;
  }
  return { field, value, mutable: field === "name" || field === "username" || field === "tag" };
}
