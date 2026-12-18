import type { GroupMetadata, proto } from "baileys";
import { pruneMapToMaxSize } from "openclaw/plugin-sdk/collection-runtime";

const WHATSAPP_BAILEYS_CACHE_MAX_ENTRIES = 500;

type WhatsAppBaileysCacheEntry<T> = {
  expiresAt: number;
  value: T;
};

export type WhatsAppBaileysMessageCache = Map<string, WhatsAppBaileysCacheEntry<proto.IMessage>>;

export type WhatsAppBaileysGroupMetadataCache = Map<
  string,
  WhatsAppBaileysCacheEntry<GroupMetadata>
>;

export function rememberExpiringCacheEntry<T extends { expiresAt: number } | { expires: number }>(
  cache: Map<string, T> | undefined,
  key: string,
  entry: T,
): void {
  if (!cache) {
    return;
  }
  cache.delete(key);
  cache.set(key, entry);
  pruneMapToMaxSize(cache, WHATSAPP_BAILEYS_CACHE_MAX_ENTRIES);
}

export function readExpiringCacheEntry<T extends { expiresAt: number } | { expires: number }>(
  cache: Map<string, T>,
  key: string,
): T | undefined {
  const entry = cache.get(key);
  if (!entry) {
    return undefined;
  }
  const expiresAt = "expiresAt" in entry ? entry.expiresAt : entry.expires;
  if (expiresAt <= performance.now()) {
    cache.delete(key);
    return undefined;
  }
  cache.delete(key);
  cache.set(key, entry);
  return entry;
}

export function rememberWhatsAppBaileysCacheEntry<T>(
  cache: Map<string, WhatsAppBaileysCacheEntry<T>> | undefined,
  key: string,
  value: T,
  ttlMs: number,
): void {
  rememberExpiringCacheEntry(cache, key, { expiresAt: performance.now() + ttlMs, value });
}

export function readWhatsAppBaileysCacheEntry<T>(
  cache: Map<string, WhatsAppBaileysCacheEntry<T>>,
  key: string,
): T | undefined {
  return readExpiringCacheEntry(cache, key)?.value;
}
