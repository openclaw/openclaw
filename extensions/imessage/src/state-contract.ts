import { createHash } from "node:crypto";
import type { MediaPlaceholderTextFact } from "openclaw/plugin-sdk/channel-inbound";

export const IMESSAGE_REPLY_CACHE_NAMESPACE = "imessage.reply-cache";
export const IMESSAGE_REPLY_CACHE_MAX_ENTRIES = 2000;
export const IMESSAGE_REPLY_CACHE_COUNTER_NAMESPACE = "imessage.reply-cache-counter";
export const IMESSAGE_REPLY_CACHE_COUNTER_MAX_ENTRIES = 1;
export const IMESSAGE_REPLY_CACHE_COUNTER_KEY = "short-id-counter";
export const IMESSAGE_REPLY_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

export function resolveIMessageReplyCacheEntryKey(messageId: string): string {
  return createHash("sha256").update(messageId, "utf8").digest("hex").slice(0, 32);
}

const MAX_FAILURE_RETRY_MAP_SIZE = 512;
const textEncoder = new TextEncoder();
export const IMESSAGE_CATCHUP_CURSOR_NAMESPACE = "imessage.catchup-cursors";
export const IMESSAGE_CATCHUP_CURSOR_MAX_ENTRIES = 256;

export type IMessageCatchupCursor = {
  lastSeenMs: number;
  lastSeenRowid: number;
  updatedAt: number;
  failureRetries?: Record<string, number>;
};

export function resolveIMessageCatchupCursorKey(accountId: string): string {
  return createHash("sha256").update(accountId, "utf8").digest("hex").slice(0, 32);
}

export function capFailureRetriesMap(
  map: Record<string, number>,
  maxSize: number = MAX_FAILURE_RETRY_MAP_SIZE,
): Record<string, number> {
  const maxBytes = 48_000;
  const entries = Object.entries(map);
  if (entries.length <= maxSize && textEncoder.encode(JSON.stringify(map)).byteLength <= maxBytes) {
    return map;
  }
  entries.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const capped: Record<string, number> = {};
  for (const [guid, count] of entries.slice(0, maxSize)) {
    capped[guid] = count;
    if (textEncoder.encode(JSON.stringify(capped)).byteLength > maxBytes) {
      delete capped[guid];
      break;
    }
  }
  return capped;
}

export type PersistedEchoEntry = {
  scope: string;
  text?: string;
  media?: MediaPlaceholderTextFact;
  messageId?: string;
  timestamp: number;
  expiresAt?: number;
  pending?: true;
};

export const IMESSAGE_SENT_ECHOES_TTL_MS = 12 * 60 * 60 * 1000;
export const IMESSAGE_SENT_ECHOES_NAMESPACE = "imessage.sent-echoes";
export const IMESSAGE_SENT_ECHOES_MAX_ENTRIES = 256;

export function resolveIMessageSentEchoEntryKey(entry: PersistedEchoEntry): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        entry.scope,
        entry.text ?? "",
        resolveIMessageEchoMediaKey(entry.media) ?? "",
        entry.messageId ?? "",
        entry.timestamp,
      ]),
    )
    .digest("hex")
    .slice(0, 32);
}

export function resolveIMessageEchoMediaKey(
  media: MediaPlaceholderTextFact | null | undefined,
): string | undefined {
  const contentType = media?.contentType?.trim().toLowerCase() || undefined;
  const kind = media?.kind && media.kind !== "unknown" ? media.kind : undefined;
  if (kind) {
    return `kind:${kind}`;
  }
  const normalizedContentType = contentType?.split(";", 1)[0]?.trim();
  return normalizedContentType ? `mime:${normalizedContentType}` : undefined;
}
