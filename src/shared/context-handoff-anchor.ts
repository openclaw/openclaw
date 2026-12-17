import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";

const SESSION_HISTORY_PRELUDE = Symbol.for("openclaw.sessionHistoryPrelude");
export const MAX_POINTER_IDS = 8;
export type HandoffAnchor = {
  goalEntryIds: readonly string[];
  total: number;
  exchangeEntryId?: string;
  checkpoint?: { firstKeptEntryId: string; timestamp: number };
  referenceIds?: readonly string[];
  reservedBytes?: number;
};

export function handoffRecord(message: object) {
  return asOptionalRecord(asOptionalRecord(Reflect.get(message, "__openclaw"))?.contextHandoff);
}

export function readHandoffAnchor(message: object): HandoffAnchor | undefined {
  if (Reflect.get(message, SESSION_HISTORY_PRELUDE) === true) {
    return undefined;
  }
  const anchor = asOptionalRecord(handoffRecord(message)?.anchor);
  const ids = anchor?.goalEntryIds;
  const total = anchor?.total;
  if (
    Array.isArray(ids) &&
    ids.length > 0 &&
    ids.every((id) => typeof id === "string" && id.length > 0) &&
    new Set(ids).size === ids.length &&
    typeof total === "number" &&
    Number.isSafeInteger(total) &&
    total >= ids.length
  ) {
    const checkpoint = asOptionalRecord(anchor?.checkpoint);
    const referenceIds = anchor?.referenceIds;
    const reservedBytes = anchor?.reservedBytes;
    return {
      goalEntryIds: ids,
      ...(typeof checkpoint?.firstKeptEntryId === "string" &&
      typeof checkpoint.timestamp === "number" &&
      Number.isFinite(checkpoint.timestamp)
        ? {
            checkpoint: {
              firstKeptEntryId: checkpoint.firstKeptEntryId,
              timestamp: checkpoint.timestamp,
            },
          }
        : {}),
      ...(typeof anchor?.exchangeEntryId === "string"
        ? { exchangeEntryId: anchor.exchangeEntryId }
        : {}),
      total,
      ...(typeof reservedBytes === "number" &&
      Number.isSafeInteger(reservedBytes) &&
      reservedBytes > 0
        ? { reservedBytes }
        : {}),
      ...(Array.isArray(referenceIds) &&
      referenceIds.length <= total &&
      referenceIds.every((id) => typeof id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(id))
        ? { referenceIds }
        : {}),
    };
  }
  return undefined;
}

export function isLateMedia(message: object): boolean {
  return asOptionalRecord(Reflect.get(message, "__openclaw"))?.lateMedia === true;
}

export function startsHandoffGroup(message: { role: string }): boolean {
  return message.role === "assistant" || (message.role === "user" && !isLateMedia(message));
}
