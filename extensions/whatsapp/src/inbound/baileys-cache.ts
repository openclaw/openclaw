import type { GroupMetadata, proto } from "baileys";
import { pruneMapToMaxSize } from "openclaw/plugin-sdk/collection-runtime";

const WHATSAPP_BAILEYS_CACHE_MAX_ENTRIES = 500;

export type WhatsAppBaileysCacheSource = "upsert" | "retry-fallback" | "replace";

type WhatsAppBaileysCacheEntry<T> = {
  expiresAt: number;
  value: T;
  retryFallback?: boolean;
};

export type WhatsAppBaileysMessageCache = Map<string, WhatsAppBaileysCacheEntry<proto.IMessage>>;

export type WhatsAppBaileysGroupMetadataCache = Map<
  string,
  WhatsAppBaileysCacheEntry<GroupMetadata>
>;

export function rememberWhatsAppBaileysCacheEntry<T>(
  cache: Map<string, WhatsAppBaileysCacheEntry<T>> | undefined,
  key: string,
  value: T,
  ttlMs: number,
  source: WhatsAppBaileysCacheSource = "replace",
): void {
  if (!cache) {
    return;
  }
  const now = performance.now();
  if (source === "upsert") {
    const existing = cache.get(key);
    if (existing?.retryFallback && existing.expiresAt > now) {
      return;
    }
  }
  const entry: WhatsAppBaileysCacheEntry<T> = { expiresAt: now + ttlMs, value };
  if (source === "retry-fallback") {
    entry.retryFallback = true;
  }
  cache.delete(key);
  cache.set(key, entry);
  pruneMapToMaxSize(cache, WHATSAPP_BAILEYS_CACHE_MAX_ENTRIES);
}

export function readWhatsAppBaileysCacheEntry<T>(
  cache: Map<string, WhatsAppBaileysCacheEntry<T>>,
  key: string,
): T | undefined {
  const entry = cache.get(key);
  if (!entry) {
    return undefined;
  }
  if (entry.expiresAt <= performance.now()) {
    cache.delete(key);
    return undefined;
  }
  cache.delete(key);
  cache.set(key, entry);
  return entry.value;
}
