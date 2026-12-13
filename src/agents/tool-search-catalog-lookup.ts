import { AmbiguousToolIdError, UnknownToolIdError } from "./tool-input-error.js";
import { visibleCatalogEntries } from "./tool-search-catalog.js";
import type { CatalogVisibilityOptions } from "./tool-search-protocol.js";
import { formatUnknownToolIdError, type ToolLookupErrorOptions } from "./tool-search-recovery.js";
import type { ToolSearchCatalogEntry, ToolSearchCatalogSession } from "./tool-search-types.js";

export function findToolSearchCatalogEntry(
  catalog: ToolSearchCatalogSession,
  id: string,
  options?: CatalogVisibilityOptions & ToolLookupErrorOptions,
  match: "id-or-name" | "exact-id" = "id-or-name",
): ToolSearchCatalogEntry {
  const needle = id.trim();
  const entries = match === "exact-id" ? catalog.entries : visibleCatalogEntries(catalog, options);
  const exactIdEntry = entries.find((candidate) => candidate.id === needle);
  if (exactIdEntry) {
    return exactIdEntry;
  }
  const namedEntries =
    match === "exact-id" ? [] : entries.filter((candidate) => candidate.name === needle);
  if (namedEntries.length > 1 || namedEntries[0]?.requiresExactId) {
    // AmbiguousToolIdError is a recoverable miss too: the lookup rejected before an entry
    // resolved, so nothing ran. The model is told to retry with an exact id; a later
    // successful exact-id dispatch clears the retained failure.
    throw new AmbiguousToolIdError(`Ambiguous tool name: ${needle}; use an exact tool id.`);
  }
  const namedEntry = namedEntries[0];
  if (!namedEntry) {
    // UnknownToolIdError is the positive "catalog miss" signal: the id named no tool, so
    // nothing ran. Callers use it to tell this apart from a resolved target that threw.
    throw new UnknownToolIdError(
      formatUnknownToolIdError(
        needle,
        entries,
        match === "exact-id" ? { ...options, exactIdOnly: true } : options,
      ),
    );
  }
  return namedEntry;
}
