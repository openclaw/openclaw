import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { InternalSessionEntry, PublicWorkOrder } from "./types.js";

export type SessionPublicShareGrant = NonNullable<InternalSessionEntry["publicShare"]>;

export function resolvePublicWorkOrder(value: unknown): PublicWorkOrder | undefined {
  if (
    !isRecord(value) ||
    typeof value.postId !== "string" ||
    !/^[1-9][0-9]{0,19}$/.test(value.postId) ||
    typeof value.authorHandle !== "string" ||
    !/^[A-Za-z0-9_]{1,15}$/.test(value.authorHandle)
  ) {
    return undefined;
  }
  const requestTitle =
    typeof value.requestTitle === "string" &&
    value.requestTitle.length <= 200 &&
    Array.from(value.requestTitle).length <= 100
      ? value.requestTitle.trim()
      : undefined;
  return {
    postId: value.postId,
    authorHandle: value.authorHandle,
    ...(requestTitle ? { requestTitle } : {}),
  };
}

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
    !isRecord(share) ||
    share.sessionId !== entry.sessionId ||
    typeof share.id !== "string" ||
    !/^[a-f0-9]{48}$/.test(share.id) ||
    !Number.isSafeInteger(share.createdAt) ||
    share.createdAt < 0
  ) {
    return undefined;
  }
  const workOrder = resolvePublicWorkOrder(share.workOrder);
  return {
    id: share.id,
    sessionId: share.sessionId,
    createdAt: share.createdAt,
    ...(workOrder ? { workOrder } : {}),
  };
}
