import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { buildAgentMainSessionKey } from "@openclaw/session-url-contract";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import type { SessionEntry } from "./types.js";

export function isPinnableSessionEntry(
  storeKey: string,
  entry:
    | Pick<SessionEntry, "spawnedBy" | "parentSessionKey" | "sidebarRoot" | "$sidebarParentKey">
    | undefined,
  parsed = parseAgentSessionKey(storeKey),
): boolean {
  if (normalizeLowercaseStringOrEmpty(parsed?.rest ?? storeKey).startsWith("subagent:")) {
    return false;
  }
  if (entry?.sidebarRoot === true) {
    return true;
  }
  if (entry?.$sidebarParentKey || normalizeOptionalString(entry?.spawnedBy)) {
    return false;
  }
  const parentSessionKey = normalizeOptionalString(entry?.parentSessionKey);
  if (!parentSessionKey) {
    return true;
  }
  return (
    parsed !== null && parentSessionKey === buildAgentMainSessionKey({ agentId: parsed.agentId })
  );
}

export function personalSessionPinRank(
  ranks: ReadonlyMap<string, number>,
  key: string,
  entry: SessionEntry,
  now: number,
): number {
  const rank = ranks.get(key);
  return rank !== undefined &&
    entry.archivedAt === undefined &&
    (entry.snoozedUntil ?? 0) <= now &&
    isPinnableSessionEntry(key, entry)
    ? rank
    : 0;
}
