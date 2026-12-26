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

const MAX_DESCRIPTION_CANDIDATE_LENGTH = 256;
const MAX_DESCRIPTION_ALIAS_LENGTH = 512;
const MAX_DESCRIPTION_REQUEST_LENGTH = 65_536;
const MCP_DESCRIPTION_ID = /^mcp:([A-Za-z][A-Za-z0-9_-]{0,29}):\1__[A-Za-z0-9_-]+$/;
const MCP_NAME_PREFIX = /^[A-Za-z][A-Za-z0-9_-]{0,29}__/;
type DescriptionLookup = NonNullable<PluginHookBeforeToolCallEvent["toolDescriptionLookup"]>;

export function isAvailableMcpCatalogEntry(
  ctx: ToolSearchToolContext,
  entry: ToolSearchCatalogEntry,
): boolean {
  const directOnly = ctx.catalogRef?.directOnlyToolNames;
  return (
    entry.source === "mcp" &&
    entry.sourceName !== undefined &&
    entry.id === `mcp:${entry.sourceName}:${entry.name}` &&
    MCP_DESCRIPTION_ID.exec(entry.id)?.[1] === entry.sourceName &&
    !directOnly?.has(entry.name) &&
    !directOnly?.has(entry.id) &&
    isAgentToolExecutionAvailable(entry.tool) &&
    (!ctx.toolExecutionAllow || isToolExecutionAllowed(ctx.toolExecutionAllow, entry.name))
  );
}

function descriptionReferences(id: string, comma: number): readonly [string, string] | undefined {
  if (comma !== id.lastIndexOf(",")) {
    return undefined;
  }
  const first = id.slice(0, comma).trimEnd();
  const right = id.slice(comma + 1).trimStart();
  const dot = right.indexOf(".");
  const second = dot < 0 ? right : right.slice(0, dot);
  if (dot >= 0 && dot !== right.length - 1) {
    const extra = right.slice(dot);
    if (!/^\.\s+\S/.test(extra) || /:|__|[A-Za-z0-9_][./][A-Za-z0-9_]/.test(extra)) {
      return undefined;
    }
  }
  if (
    [first, second].some(
      (ref) => ref.length > MAX_DESCRIPTION_CANDIDATE_LENGTH || !MCP_DESCRIPTION_ID.test(ref),
    )
  ) {
    return undefined;
  }
  return [first, second];
}

export function findQualifiedMcpAlias(
  ctx: ToolSearchToolContext,
  entries: readonly ToolSearchCatalogEntry[],
  id: string,
): ToolSearchCatalogEntry | undefined {
  if (
    id.length > MAX_DESCRIPTION_CANDIDATE_LENGTH ||
    ctx.abortSignal?.aborted ||
    ctx.catalogRef?.directOnlyToolNames?.has(id) ||
    lookupToolSearchTarget(entries, id).kind !== "unknown"
  ) {
    return undefined;
  }
  const match = /^mcp:([A-Za-z][A-Za-z0-9_-]{0,29}?)(?::|__)([A-Za-z0-9_-]+)$/.exec(id);
  if (!match?.[1] || !match[2] || match[1].includes("__") || match[2].includes("__")) {
    return undefined;
  }
  const canonical = `mcp:${match[1]}:${match[1]}__${match[2]}`;
  if (canonical.length > MAX_DESCRIPTION_CANDIDATE_LENGTH) {
    return undefined;
  }
  const matches = entries.filter(
    (entry) =>
      entry.id === canonical ||
      (entry.mcp?.operation === "tool" &&
        entry.mcp.serverName === match[1] &&
        entry.mcp.toolName === match[2]),
  );
  const entry = matches[0];
  return entry &&
    matches.length === 1 &&
    entry.id === canonical &&
    entry.mcp?.operation === "tool" &&
    entry.mcp.serverName === match[1] &&
    entry.mcp.toolName === match[2] &&
    !entry.mcp?.deniedBySession &&
    !entry.mcp?.excludedFromOpenClawCatalog &&
    isAvailableMcpCatalogEntry(ctx, entry)
    ? entry
    : undefined;
}

export function lookupToolDescription(
  ctx: ToolSearchToolContext,
  id: string,
): PluginHookBeforeToolCallEvent["toolDescriptionLookup"] {
  if (
    !ctx.catalogRef?.current ||
    (!id.startsWith("mcp:") &&
      (id.length > MAX_DESCRIPTION_ALIAS_LENGTH || !MCP_NAME_PREFIX.test(id)))
  ) {
    return undefined;
  }
  const needle = id.trimEnd();
  if (ctx.catalogRef.directOnlyToolNames?.has(needle)) {
    return undefined;
  }
  const entries = visibleCatalogEntries(resolveCatalog(ctx));
  const target = lookupToolSearchTarget(entries, needle);
  if (target.kind !== "unknown") {
    return { id, status: target.kind };
  }
  if (id.length > MAX_DESCRIPTION_REQUEST_LENGTH) {
    return { id, status: "unknown" };
  }
  const comma = id.indexOf(",");
  if (comma < 0) {
    const alias = findQualifiedMcpAlias(ctx, entries, id);
    if (alias) {
      return { id, status: "unknown", candidateId: alias.id };
    }
    return suggestDescription(ctx, entries, id, "single");
  }
  const references = descriptionReferences(id, comma);
  if (!references || references.some((ref) => ctx.catalogRef?.directOnlyToolNames?.has(ref))) {
    return { id, status: "unknown" };
  }
  const [first, second] = references;
  const [anchor, other] = first.length <= second.length ? [first, second] : [second, first];
  const exact = lookupToolSearchTarget(entries, anchor);
  if (
    exact.kind !== "found" ||
    exact.entry.id !== anchor ||
    !isAvailableMcpCatalogEntry(ctx, exact.entry)
  ) {
    return { id, status: "unknown" };
  }
  if (other !== anchor) {
    if (lookupToolSearchTarget(entries, other).kind !== "unknown") {
      return { id, status: "unknown" };
    }
    const match = suggestDescription(ctx, entries, other, "paired");
    if (match.status !== "unknown" || match.candidateId !== anchor) {
      return { id, status: "unknown" };
    }
  }
  return { id, status: "unknown", candidateId: anchor, references };
}

function suggestDescription(
  ctx: ToolSearchToolContext,
  entries: readonly ToolSearchCatalogEntry[],
  id: string,
  mode: "single" | "paired",
): DescriptionLookup {
  const full = id.startsWith("mcp:");
  const allowAlias = mode === "single" && id.length <= MAX_DESCRIPTION_ALIAS_LENGTH;
  const prefix = id.slice(0, MAX_DESCRIPTION_CANDIDATE_LENGTH + 1);
  let candidate: ToolSearchCatalogEntry | undefined;
  for (const entry of entries) {
    const ref = full ? entry.id : entry.name;
    if (!ref || id.length <= ref.length || !prefix.startsWith(ref.slice(0, prefix.length))) {
      continue;
    }
    if (entry.id.length > MAX_DESCRIPTION_CANDIDATE_LENGTH) {
      return { id, status: "unknown" };
    }
    const separator = prefix.charAt(ref.length);
    const fullSuffix = full && id.length > ref.length + 1 && /[-\s]/.test(separator);
    if (!fullSuffix && !(allowAlias && /[\s_.]/.test(separator))) {
      continue;
    }
    if (candidate) {
      return { id, status: "ambiguous" };
    }
    candidate = entry;
  }
  if (!candidate || !isAvailableMcpCatalogEntry(ctx, candidate)) {
    return { id, status: "unknown" };
  }
  if (!full) {
    const exact = lookupToolSearchTarget(entries, candidate.name);
    if (exact.kind !== "found" || exact.entry !== candidate) {
      return { id, status: "ambiguous" };
    }
  }
  return { id, status: "unknown", candidateId: candidate.id };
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
