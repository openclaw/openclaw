import type { ToolSearchCatalogEntry } from "./tool-search-types.js";

type TargetLookup =
  | { kind: "found"; entry: ToolSearchCatalogEntry }
  | { kind: "unknown" | "ambiguous" };

function requiresExactToolId(entry: ToolSearchCatalogEntry, duplicate: boolean): boolean {
  return duplicate || entry.requiresExactId === true;
}

export function exactIdOnlyToolNames(entries: readonly ToolSearchCatalogEntry[]): Set<string> {
  const seen = new Set<string>();
  const exact = new Set<string>();
  for (const entry of entries) {
    if (requiresExactToolId(entry, seen.has(entry.name))) {
      exact.add(entry.name);
    }
    seen.add(entry.name);
  }
  return exact;
}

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
  return requiresExactToolId(entry, named.length > 1)
    ? { kind: "ambiguous" }
    : { kind: "found", entry };
}
