import { markMissingCatalogTarget } from "./tool-effect-receipt.js";
import { accessibleCatalogEntries } from "./tool-search-catalog.js";
import type { CatalogVisibilityOptions } from "./tool-search-protocol.js";
import { formatUnknownToolIdError, type ToolLookupErrorOptions } from "./tool-search-recovery.js";
import { lookupToolSearchTarget } from "./tool-search-target.js";
import type { ToolSearchCatalogEntry, ToolSearchCatalogSession } from "./tool-search-types.js";
import { ToolInputError } from "./tools/common.js";

export function findToolSearchCatalogEntry(
  catalog: ToolSearchCatalogSession,
  id: string,
  options?: CatalogVisibilityOptions & ToolLookupErrorOptions,
  match: "id-or-name" | "exact-id" = "id-or-name",
): ToolSearchCatalogEntry {
  const needle = id.trim();
  const entries =
    match === "exact-id" ? catalog.entries : accessibleCatalogEntries(catalog, options);
  const target = lookupToolSearchTarget(entries, needle, match);
  if (target.kind === "found") {
    return target.entry;
  }
  if (target.kind === "ambiguous") {
    throw new ToolInputError(`Ambiguous tool name: ${needle}; use an exact tool id.`);
  }
  const message = formatUnknownToolIdError(
    needle,
    entries,
    match === "exact-id" ? { ...options, exactIdOnly: true } : options,
  );
  throw markMissingCatalogTarget(new ToolInputError(message));
}
