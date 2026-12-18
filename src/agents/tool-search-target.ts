import type { ToolSearchCatalogEntry } from "./tool-search-types.js";

type TargetLookup =
  | { kind: "found"; entry: ToolSearchCatalogEntry }
  | { kind: "unknown" | "ambiguous" };

/** Callers choose the visible inventory and how to report a miss. */
export function lookupToolSearchTarget(
  entries: readonly ToolSearchCatalogEntry[],
  needle: string,
  match: "id-or-name" | "exact-id" = "id-or-name",
): TargetLookup {
  const exact = entries.find((entry) => entry.id === needle);
  if (exact) {
    return { kind: "found", entry: exact };
  }
  if (match === "exact-id") {
    return { kind: "unknown" };
  }
  const named = entries.filter((entry) => entry.name === needle);
  const entry = named[0];
  if (!entry) {
    return { kind: "unknown" };
  }
  return named.length > 1 || entry.requiresExactId
    ? { kind: "ambiguous" }
    : { kind: "found", entry };
}
