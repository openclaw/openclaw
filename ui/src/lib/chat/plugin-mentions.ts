import type { PluginCatalogEntry } from "@openclaw/gateway-protocol";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";

export type ChatMentionablePlugin = Pick<
  PluginCatalogEntry,
  | "id"
  | "name"
  | "installed"
  | "enabled"
  | "state"
  | "runtime"
  | "recommendedPrompts"
  | "category"
  | "capabilityCategories"
  | "hasNativeUi"
  | "hasIcon"
>;

export const DEFAULT_PLUGIN_MENTION_LIMIT = 6;

const CHAT_MENTIONABLE_CATEGORIES = new Set(["tool", "channel"]);

export function isChatMentionablePlugin(entry: ChatMentionablePlugin): boolean {
  if (
    !entry.installed ||
    !entry.enabled ||
    entry.state !== "enabled" ||
    (entry.runtime?.state ?? "active") !== "active"
  ) {
    return false;
  }
  return Boolean(
    entry.recommendedPrompts?.length ||
    (entry.category && CHAT_MENTIONABLE_CATEGORIES.has(entry.category)) ||
    entry.capabilityCategories?.includes("media") ||
    entry.hasNativeUi,
  );
}

export function rankPluginMentions<T extends ChatMentionablePlugin>(
  entries: readonly T[],
  query: string,
  limit = DEFAULT_PLUGIN_MENTION_LIMIT,
): T[] {
  if (limit <= 0) {
    return [];
  }
  const normalizedQuery = normalizeLowercaseStringOrEmpty(query.trim());
  const matches: Array<{ entry: T; rank: number; nameKey: string; idKey: string }> = [];
  for (const entry of entries) {
    if (!isChatMentionablePlugin(entry)) {
      continue;
    }
    const idKey = normalizeLowercaseStringOrEmpty(entry.id);
    const nameKey = normalizeLowercaseStringOrEmpty(entry.name);
    let rank: number;
    if (!normalizedQuery) {
      rank = 0;
    } else if (idKey.startsWith(normalizedQuery)) {
      rank = 0;
    } else if (nameKey.startsWith(normalizedQuery)) {
      rank = 1;
    } else if (idKey.includes(normalizedQuery) || nameKey.includes(normalizedQuery)) {
      rank = 2;
    } else {
      continue;
    }
    matches.push({ entry, rank, nameKey, idKey });
  }
  matches.sort(
    (a, b) =>
      a.rank - b.rank ||
      a.nameKey.localeCompare(b.nameKey) ||
      a.idKey.localeCompare(b.idKey) ||
      a.entry.id.localeCompare(b.entry.id),
  );
  return matches.slice(0, limit).map((item) => item.entry);
}
