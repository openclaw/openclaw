import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";

export type HandoffAnchor = { goalEntryIds: readonly string[]; total: number };

export function handoffRecord(message: object) {
  return asOptionalRecord(asOptionalRecord(Reflect.get(message, "__openclaw"))?.contextHandoff);
}

export function readHandoffAnchor(message: object): HandoffAnchor | undefined {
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
    return { goalEntryIds: ids, total };
  }
  return undefined;
}

export function isLateMedia(message: object): boolean {
  return asOptionalRecord(Reflect.get(message, "__openclaw"))?.lateMedia === true;
}

export function startsHandoffGroup(message: { role: string }): boolean {
  return message.role === "assistant" || (message.role === "user" && !isLateMedia(message));
}
