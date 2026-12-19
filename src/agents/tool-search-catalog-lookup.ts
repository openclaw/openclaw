import type { PluginHookBeforeToolCallEvent } from "../plugins/hook-tool-context.types.js";
import { isAgentToolExecutionAvailable } from "./agent-tool-availability.js";
import { markMissingCatalogTarget } from "./tool-effect-receipt.js";
import { isToolExecutionAllowed } from "./tool-policy-shared.js";
import { resolveCatalog, visibleCatalogEntries } from "./tool-search-catalog.js";
import type { CatalogVisibilityOptions } from "./tool-search-protocol.js";
import { formatUnknownToolIdError, type ToolLookupErrorOptions } from "./tool-search-recovery.js";
import { lookupToolSearchTarget } from "./tool-search-target.js";
import type {
  ToolSearchCatalogEntry,
  ToolSearchCatalogSession,
  ToolSearchToolContext,
} from "./tool-search-types.js";
import { ToolInputError } from "./tools/common.js";

export function lookupToolDescription(
  ctx: ToolSearchToolContext,
  id: string,
): PluginHookBeforeToolCallEvent["toolDescriptionLookup"] {
  if (!ctx.catalogRef?.current || id.length > 256 || !id.startsWith("mcp:")) {
    return undefined;
  }
  const server = /^mcp:([^:\s]+):[^:\s]+$/.exec(id)?.[1];
  if (!server || ctx.catalogRef.directOnlyToolNames?.has(id)) {
    return undefined;
  }
  const entries = visibleCatalogEntries(resolveCatalog(ctx));
  const target = lookupToolSearchTarget(entries, id);
  if (target.kind !== "unknown") {
    return { id, status: target.kind };
  }
  let candidateId: string | undefined;
  for (const entry of entries) {
    if (
      entry.source !== "mcp" ||
      entry.sourceName !== server ||
      id.length <= entry.id.length + 1 ||
      !id.startsWith(entry.id + "-") ||
      !isAgentToolExecutionAvailable(entry.tool) ||
      (ctx.toolExecutionAllow && !isToolExecutionAllowed(ctx.toolExecutionAllow, entry.name))
    ) {
      continue;
    }
    if (candidateId) {
      return { id, status: "ambiguous" };
    }
    candidateId = entry.id;
  }
  return { id, status: "unknown", ...(candidateId && { candidateId }) };
}

export function findToolSearchCatalogEntry(
  catalog: ToolSearchCatalogSession,
  id: string,
  options?: CatalogVisibilityOptions & ToolLookupErrorOptions,
  match: "id-or-name" | "exact-id" = "id-or-name",
): ToolSearchCatalogEntry {
  const needle = id.trim();
  const entries = match === "exact-id" ? catalog.entries : visibleCatalogEntries(catalog, options);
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
