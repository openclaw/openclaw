import { isPinnableSession } from "@openclaw/session-url-contract";
import { parseAgentSessionKey } from "../../routing/session-key.js";
import type { SessionEntry } from "./types.js";

export function isPinnableSessionEntry(
  storeKey: string,
  entry: Pick<SessionEntry, "spawnedBy" | "parentSessionKey" | "sidebarRoot"> | undefined,
  parsed = parseAgentSessionKey(storeKey),
): boolean {
  return isPinnableSession(storeKey, entry, parsed);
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
