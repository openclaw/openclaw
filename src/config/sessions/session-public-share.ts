import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { InternalSessionEntry } from "./types.js";

export type SessionPublicShareGrant = NonNullable<InternalSessionEntry["publicShare"]>;

export function clearSessionPublicShare(entry: InternalSessionEntry): InternalSessionEntry {
  return { ...entry, publicShare: undefined };
}

export function resolveSessionPublicShare(
  entry: InternalSessionEntry | undefined,
): SessionPublicShareGrant | undefined {
  const share = entry?.publicShare;
  if (
    !entry ||
    entry.incognito === true ||
    (entry.access !== undefined && entry.access.mode !== "unrestricted") ||
    !isRecord(share) ||
    share.sessionId !== entry.sessionId ||
    typeof share.id !== "string" ||
    !/^[a-f0-9]{48}$/.test(share.id) ||
    !Number.isSafeInteger(share.createdAt) ||
    share.createdAt < 0
  ) {
    return undefined;
  }
  return { id: share.id, sessionId: share.sessionId, createdAt: share.createdAt };
}
