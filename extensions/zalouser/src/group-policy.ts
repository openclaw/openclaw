import type { ScopeTree } from "openclaw/plugin-sdk/channel-policy";
import { normalizeChannelSlug } from "openclaw/plugin-sdk/channel-targets";
import { uniqueStrings } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { ZalouserGroupConfig } from "./types.js";

type ZalouserGroups = Record<string, ZalouserGroupConfig>;

const toGroupCandidate = (value?: string | null) => value?.trim() ?? "";

export function buildZalouserGroupCandidates(params: {
  groupId?: string | null;
  groupChannel?: string | null;
  groupName?: string | null;
  allowNameMatching?: boolean;
}): string[] {
  const groupId = toGroupCandidate(params.groupId);
  const groupChannel = toGroupCandidate(params.groupChannel);
  const groupName = toGroupCandidate(params.groupName);

  // Admission and tool policy must use the same stable group identifiers.
  const candidates = [groupId];
  if (groupId) {
    candidates.push(`group:${groupId}`);
  }
  if (params.allowNameMatching !== false) {
    candidates.push(groupChannel, groupName, normalizeChannelSlug(groupName));
  }
  candidates.push("*");
  return uniqueStrings(candidates.filter(Boolean));
}

export function findZalouserGroupEntry(
  groups: ZalouserGroups | undefined,
  candidates: string[],
): ZalouserGroupConfig | undefined {
  const { tree, path } = resolveZalouserGroupScope(groups, candidates);
  const key = path[0];
  return key ? (tree.scopes[key] as ZalouserGroupConfig | undefined) : undefined;
}

export function resolveZalouserGroupScope(
  groups: ZalouserGroups | undefined,
  candidates: string[],
) {
  // Whole-entry selection: an exact candidate hides every wildcard field.
  // Candidate construction owns aliases, names, and wildcard fallback.
  const tree: ScopeTree = { scopes: groups ?? {} };
  const key =
    candidates.find((candidate) => candidate !== "*" && Object.hasOwn(tree.scopes, candidate)) ??
    (candidates.includes("*") && Object.hasOwn(tree.scopes, "*") ? "*" : undefined);
  return { tree, path: key ? [key] : [] };
}

export function isZalouserGroupEntryAllowed(entry: ZalouserGroupConfig | undefined): boolean {
  if (!entry) {
    return false;
  }
  const legacyAllow = (entry as ZalouserGroupConfig & { allow?: unknown }).allow;
  return legacyAllow !== false && entry.enabled !== false;
}
