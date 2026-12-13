import type { IMessagePayload } from "./types.js";

export const IMESSAGE_STALE_INBOUND_THRESHOLD_MS = 15 * 60 * 1000;

export const IMESSAGE_RECOVERY_MAX_AGE_MS = 2 * 60 * 60 * 1000;
export const IMESSAGE_RECOVERY_MAX_ROWS = 500;

export function isStaleIMessageBacklog(
  message: IMessagePayload,
  nowMs: number,
  thresholdMs: number = IMESSAGE_STALE_INBOUND_THRESHOLD_MS,
): boolean {
  const createdAt = message.created_at?.trim();
  if (!createdAt) {
    return false;
  }
  const sentMs = Date.parse(createdAt);
  if (!Number.isFinite(sentMs)) {
    return false;
  }
  return nowMs - sentMs > thresholdMs;
}
