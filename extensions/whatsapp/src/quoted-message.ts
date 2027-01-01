import {
  isHostedLidUser,
  isHostedPnUser,
  isLidUser,
  isPnUser,
  type MiscMessageGenerationOptions,
} from "baileys";
import {
  formatMediaPlaceholderText,
  type MediaPlaceholderTextFact,
} from "openclaw/plugin-sdk/channel-inbound";
import { pruneMapToMaxSize } from "openclaw/plugin-sdk/collection-runtime";
import { createPluginRuntimeStore } from "openclaw/plugin-sdk/runtime-store";
import { jidToE164 } from "./targets-runtime.js";

type QuotedMeta = {
  participant?: string;
  participantE164?: string;
  body?: string;
  media?: MediaPlaceholderTextFact;
  fromMe?: boolean;
};
type CacheEntry = { meta: QuotedMeta; ts: number };
type QuotedMetaLookup = QuotedMeta & { remoteJid: string };
type ActiveQuote = {
  accountId: string;
  messageId: string;
  meta: QuotedMetaLookup;
  revoked: boolean;
};
type QuoteCache = {
  entries: Map<string, CacheEntry>;
  active: Set<ActiveQuote>;
};
const quoteLifetimes = new WeakMap<object, ActiveQuote>();

export type WhatsAppQuotedMessageKey = {
  id: string;
  remoteJid: string;
  fromMe: boolean;
  participant?: string;
  lookupTargetJid?: string;
  messageText?: string;
  media?: MediaPlaceholderTextFact;
};

const CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_ENTRIES = 500;
const cacheStore = createPluginRuntimeStore<QuoteCache>("WhatsApp quote cache not initialized");

function getQuoteCache(): QuoteCache {
  let cache = cacheStore.tryGetRuntime();
  if (!cache) {
    cache = { entries: new Map(), active: new Set() };
    cacheStore.setRuntime(cache);
  }
  return cache;
}

function getCache(): Map<string, CacheEntry> {
  return getQuoteCache().entries;
}

export async function withCachedQuotedMessage<T>(
  params: {
    accountId: string;
    targetJid: string;
    messageId?: string;
    cached?: QuotedMetaLookup;
  },
  send: (key: WhatsAppQuotedMessageKey | undefined) => Promise<T>,
): Promise<T> {
  const id = params.messageId?.trim();
  if (!id) {
    return await send(undefined);
  }
  const cached = params.cached;
  const key: WhatsAppQuotedMessageKey = {
    id,
    remoteJid: cached?.remoteJid ?? params.targetJid,
    fromMe: cached?.fromMe ?? false,
    participant: cached?.participant,
    ...(cached && cached.remoteJid !== params.targetJid
      ? { lookupTargetJid: params.targetJid }
      : {}),
    messageText: cached?.body,
    media: cached?.media,
  };
  if (!cached || (!key.messageText && !formatMediaPlaceholderText(key.media ? [key.media] : []))) {
    return await send(key);
  }
  const cache = getQuoteCache();
  const quote: ActiveQuote = {
    accountId: params.accountId,
    messageId: id,
    meta: cached,
    revoked: false,
  };
  cache.active.add(quote);
  quoteLifetimes.set(key, quote);
  try {
    return await send(key);
  } finally {
    cache.active.delete(quote);
    quoteLifetimes.delete(key);
  }
}

export function resolveQuotedMessageOptionsForSend(
  options: MiscMessageGenerationOptions | undefined,
): MiscMessageGenerationOptions | undefined {
  if (!options?.quoted || !quoteLifetimes.get(options.quoted)?.revoked) {
    return options;
  }
  const { quoted: _quoted, ...unquoted } = options;
  return Object.keys(unquoted).length ? unquoted : undefined;
}

function makeCacheKey(accountId: string, remoteJid: string, messageId: string): string {
  return `${accountId}:${remoteJid}:${messageId}`;
}

export function cacheInboundMessageMeta(
  accountId: string,
  remoteJid: string,
  messageId: string,
  meta: QuotedMeta,
): void {
  if (!accountId || !messageId || !remoteJid) {
    return;
  }
  const cache = getCache();
  pruneMapToMaxSize(cache, MAX_ENTRIES - 1);
  cache.set(makeCacheKey(accountId, remoteJid, messageId), { meta, ts: Date.now() });
}

export function lookupInboundMessageMeta(
  accountId: string,
  remoteJid: string,
  messageId: string,
): QuotedMeta | undefined {
  return readCachedMessageMeta(makeCacheKey(accountId, remoteJid, messageId));
}

export function cacheInboundMessageEdit(
  accountId: string,
  remoteJid: string,
  messageId: string,
  edit: { body: string; participant?: string } | null,
): void {
  if (!edit) {
    const state = getQuoteCache();
    for (const quote of state.active) {
      if (
        quote.accountId === accountId &&
        quote.messageId === messageId &&
        matchesQuotedConversationTarget(remoteJid, quote.meta)
      ) {
        quote.revoked = true;
      }
    }
    const cache = state.entries;
    const prefix = `${accountId}:`;
    const suffix = `:${messageId}`;
    for (const [cacheKey, { meta }] of cache) {
      if (!cacheKey.startsWith(prefix) || !cacheKey.endsWith(suffix)) {
        continue;
      }
      const candidateJid = cacheKey.slice(prefix.length, cacheKey.length - suffix.length);
      if (matchesQuotedConversationTarget(remoteJid, { remoteJid: candidateJid, ...meta })) {
        cache.delete(cacheKey);
      }
    }
    return;
  }
  const cached = lookupInboundMessageMeta(accountId, remoteJid, messageId);
  if (cached) {
    getCache().set(makeCacheKey(accountId, remoteJid, messageId), {
      meta: { ...cached, ...edit },
      ts: Date.now(),
    });
  } else {
    cacheInboundMessageMeta(accountId, remoteJid, messageId, edit);
  }
}

function readCachedMessageMeta(cacheKey: string): QuotedMeta | undefined {
  const cache = getCache();
  const entry = cache.get(cacheKey);
  if (!entry) {
    return undefined;
  }
  if (Date.now() - entry.ts > CACHE_TTL_MS) {
    cache.delete(cacheKey);
    return undefined;
  }
  return entry.meta;
}

function normalizeComparableJid(jid: string | undefined): string | undefined {
  const normalized = jid?.trim().replace(/:\d+/, "").toLowerCase();
  return normalized || undefined;
}

function isGroupJid(jid: string | undefined): boolean {
  return Boolean(jid && jid.endsWith("@g.us"));
}

function areComparableE164sEqual(left: string | undefined, right: string | undefined): boolean {
  const normalizedLeft = left?.trim();
  const normalizedRight = right?.trim();
  if (!normalizedLeft || !normalizedRight) {
    return false;
  }
  return normalizedLeft === normalizedRight;
}

function areComparableJidsEqual(left: string | undefined, right: string | undefined): boolean {
  const normalizedLeft = normalizeComparableJid(left);
  const normalizedRight = normalizeComparableJid(right);
  if (!normalizedLeft || !normalizedRight) {
    return false;
  }
  if (normalizedLeft === normalizedRight) {
    return true;
  }
  const leftE164 = jidToE164(normalizedLeft);
  const rightE164 = jidToE164(normalizedRight);
  return Boolean(leftE164 && rightE164 && leftE164 === rightE164);
}

function matchesQuotedConversationTarget(targetJid: string, candidate: QuotedMetaLookup): boolean {
  if (areComparableJidsEqual(targetJid, candidate.remoteJid)) {
    return true;
  }
  if (isGroupJid(targetJid) || isGroupJid(candidate.remoteJid)) {
    return false;
  }
  return (
    areComparableJidsEqual(targetJid, candidate.participant) ||
    areComparableE164sEqual(jidToE164(targetJid) ?? undefined, candidate.participantE164)
  );
}

export function lookupInboundMessageMetaForTarget(
  accountId: string,
  targetJid: string,
  messageId: string,
): QuotedMetaLookup | undefined {
  if (!accountId || !messageId || !targetJid) {
    return undefined;
  }
  const exact = lookupInboundMessageMeta(accountId, targetJid, messageId);
  if (exact) {
    return {
      remoteJid: targetJid,
      ...exact,
    };
  }
  const prefix = `${accountId}:`;
  const suffix = `:${messageId}`;
  let matched: QuotedMetaLookup | undefined;
  for (const cacheKey of getCache().keys()) {
    if (!cacheKey.startsWith(prefix) || !cacheKey.endsWith(suffix)) {
      continue;
    }
    const remoteJid = cacheKey.slice(prefix.length, cacheKey.length - suffix.length);
    const meta = readCachedMessageMeta(cacheKey);
    if (!meta) {
      continue;
    }
    const candidate = { remoteJid, ...meta };
    if (!matchesQuotedConversationTarget(targetJid, candidate)) {
      continue;
    }
    if (matched) {
      return undefined;
    }
    matched = candidate;
  }
  return matched;
}

export function buildQuotedMessageOptions(
  params: {
    messageId?: string | null;
    remoteJid?: string | null;
    fromMe?: boolean;
    participant?: string;
    destinationJid?: string;
    requestedJid?: string;
    lookupTargetJid?: string;
    messageText?: string;
    media?: MediaPlaceholderTextFact;
  },
  sourceKey?: WhatsAppQuotedMessageKey,
): MiscMessageGenerationOptions | undefined {
  const id = params.messageId?.trim();
  const quotedRemoteJid = params.remoteJid?.trim();
  const previewText = [
    params.messageText,
    formatMediaPlaceholderText(params.media ? [params.media] : []),
  ]
    .filter(Boolean)
    .join("\n");
  if (!id || !quotedRemoteJid || !previewText) {
    return undefined;
  }
  let remoteJid = quotedRemoteJid;
  const destinationJid = params.destinationJid?.trim();
  const requestedJid = params.requestedJid?.trim();
  const lookupTargetJid = params.lookupTargetJid?.trim();
  if (
    destinationJid &&
    requestedJid &&
    (quotedRemoteJid === requestedJid || lookupTargetJid === requestedJid)
  ) {
    const destinationIsPn = isPnUser(destinationJid) || isHostedPnUser(destinationJid);
    const destinationIsLid = isLidUser(destinationJid) || isHostedLidUser(destinationJid);
    const quotedIsPn = isPnUser(quotedRemoteJid) || isHostedPnUser(quotedRemoteJid);
    const quotedIsLid = isLidUser(quotedRemoteJid) || isHostedLidUser(quotedRemoteJid);
    if ((destinationIsPn && quotedIsLid) || (destinationIsLid && quotedIsPn)) {
      remoteJid = destinationJid;
    }
  }
  const options = {
    quoted: {
      key: {
        remoteJid,
        id,
        fromMe: params.fromMe ?? false,
        participant: params.participant,
      },
      message: { conversation: previewText },
    },
  } as MiscMessageGenerationOptions;
  const lifetime = sourceKey && quoteLifetimes.get(sourceKey);
  if (lifetime && options.quoted) {
    quoteLifetimes.set(options.quoted, lifetime);
  }
  return options;
}
