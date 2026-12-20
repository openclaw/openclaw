import type { AnyMessageContent, GroupMetadata, WASocket } from "baileys";
import { pruneMapToMaxSize } from "openclaw/plugin-sdk/collection-runtime";
import {
  readWhatsAppBaileysCacheEntry,
  rememberWhatsAppBaileysCacheEntry,
  type WhatsAppBaileysGroupMetadataCache,
} from "./baileys-cache.js";
import { createGroupMembershipChanges, type ResolvedGroupRoster } from "./group-membership.js";
import {
  createGroupRosterChecks,
  isRoleOrSettingsUpdate,
  listenForGroupMetadata,
  type GroupUpdate,
} from "./group-metadata-events.js";
import type { WhatsAppSocketListen } from "./lifecycle.js";
import {
  addWhatsAppOutboundMentionsToContent,
  mayContainWhatsAppOutboundMention,
  resolveWhatsAppOutboundMentions,
} from "./outbound-mentions.js";
import { isJidGroup } from "./runtime-api.js";

const GROUP_META_TTL_MS = 5 * 60 * 1000;
const WHATSAPP_GROUP_METADATA_CACHE_MAX_ENTRIES = 500;

type WhatsAppGroupMetadataCacheEntry = { subject?: string; expires: number };

export type WhatsAppGroupMetadataCache = Map<string, WhatsAppGroupMetadataCacheEntry>;

type LocalEntry = WhatsAppGroupMetadataCacheEntry & Partial<ResolvedGroupRoster>;

type GroupLookup = {
  jid: string;
  forMention: boolean;
  update?: GroupMetadata | ResolvedGroupRoster;
};

type GroupMetadataCacheOwnerParams = {
  sock: WASocket;
  getCurrentSock: () => WASocket | null;
  resolveInboundJid: (jid: string | null | undefined) => Promise<string | null>;
  reconnectCache?: WhatsAppGroupMetadataCache;
  baileysCache?: WhatsAppBaileysGroupMetadataCache;
  listen: WhatsAppSocketListen;
  logVerbose: (message: string) => void;
  logHydrationWarning: (error: string) => void;
};

function rememberGroupMetadataCacheEntry<T extends WhatsAppGroupMetadataCacheEntry>(
  cache: Map<string, T>,
  jid: string,
  entry: T,
): void {
  cache.delete(jid);
  cache.set(jid, entry);
  pruneMapToMaxSize(cache, WHATSAPP_GROUP_METADATA_CACHE_MAX_ENTRIES);
}

function readGroupMetadataCacheEntry<T extends WhatsAppGroupMetadataCacheEntry>(
  cache: Map<string, T>,
  jid: string,
): T | null {
  const entry = cache.get(jid);
  if (!entry || entry.expires <= performance.now()) {
    cache.delete(jid);
    return null;
  }
  cache.delete(jid);
  cache.set(jid, entry);
  return entry;
}

export function createWhatsAppGroupMetadataCacheOwner(params: GroupMetadataCacheOwnerParams) {
  const reconnectCache = params.reconnectCache ?? new Map();
  const localCache = new Map<string, LocalEntry>();
  const lookups = new Set<GroupLookup>();
  const membership = createGroupMembershipChanges(GROUP_META_TTL_MS, params);
  const checks = createGroupRosterChecks(membership, params.logVerbose);
  let detachListeners: (() => void) | undefined;
  let cacheRevision = 0;
  let closed = false;

  const summary = (subject?: string, expires = performance.now() + GROUP_META_TTL_MS) => ({
    subject,
    expires,
  });

  const applyGroupUpdate = (id: string, update: GroupUpdate) => {
    if (closed) {
      return false;
    }
    const { participants } = update;
    const full =
      "subject" in update && typeof update.subject === "string" && Array.isArray(participants);
    const detailsOnly = isRoleOrSettingsUpdate(update);
    const pending = checks.pending(id);
    const status = full ? membership.check(id, participants) : "partial";
    if (status === "conflict") {
      return false;
    }
    if (pending && status !== "unresolved") {
      const mentions = detailsOnly
        ? [...lookups].filter((lookup) => lookup.jid === id && lookup.forMention)
        : [];
      if (mentions.length) {
        checks.redirect(id, (roster) => {
          for (const mention of mentions) {
            mention.update = roster;
          }
        });
      } else {
        checks.cancel(id);
      }
    }
    const local = localCache.get(id);
    const previous =
      local?.mentionParticipants && local.expires > performance.now()
        ? { value: { participants: local.mentionParticipants }, expiresAt: local.expires }
        : params.baileysCache?.get(id);
    membership.record(id, previous, "action" in update ? update : undefined);
    const invalidate = (roster?: GroupLookup["update"]) => {
      cacheRevision++;
      localCache.delete(id);
      for (const lookup of lookups) {
        if (lookup.jid === id && !(detailsOnly && lookup.forMention)) {
          lookup.update = roster;
        }
      }
    };
    if (!full) {
      invalidate();
      params.baileysCache?.delete(id);
      reconnectCache.delete(id);
      return true;
    }
    const meta = update as GroupMetadata;
    const publish = (roster?: ResolvedGroupRoster) => {
      const entry = summary(meta.subject);
      invalidate(meta.participants.length ? (roster ?? meta) : undefined);
      rememberWhatsAppBaileysCacheEntry(params.baileysCache, id, meta, GROUP_META_TTL_MS);
      rememberGroupMetadataCacheEntry(reconnectCache, id, entry);
      if (roster) {
        rememberGroupMetadataCacheEntry(localCache, id, { ...entry, ...roster });
      }
    };
    if (status === "unresolved") {
      checks.resolveUpdate(meta, publish);
    } else {
      publish();
    }
    return true;
  };

  const load = async (lookup: GroupLookup): Promise<LocalEntry> => {
    const { jid } = lookup;
    for (let check = checks.pending(jid); check; check = checks.pending(jid)) {
      await check;
    }
    if (closed) {
      return summary();
    }
    const cached = readGroupMetadataCacheEntry(localCache, jid);
    if (cached) {
      return cached;
    }
    const revision = cacheRevision;
    const update = lookup.update;
    if (update && "mentionParticipants" in update) {
      return { ...summary(), ...update };
    }
    const hydratedEntry = params.baileysCache?.get(jid);
    const provider = params.baileysCache && readWhatsAppBaileysCacheEntry(params.baileysCache, jid);
    const hydratedMetadata = provider?.participants?.length ? provider : undefined;
    let meta = hydratedMetadata ?? update;
    let candidate: Awaited<ReturnType<typeof membership.resolve>> | undefined;
    let failure: unknown;
    try {
      if (!meta) {
        meta = await (params.getCurrentSock() ?? params.sock).groupMetadata(jid);
        await checks.pending(jid);
      }
      if (lookup.update === update) {
        candidate = await membership.resolve(meta);
      }
    } catch (error) {
      failure = error;
    }
    for (let check = checks.pending(jid); check; check = checks.pending(jid)) {
      await check;
    }
    if (lookup.update !== update) {
      return lookup.update ? load(lookup) : summary();
    }
    if (!meta || !candidate) {
      const hydrated = !closed && readGroupMetadataCacheEntry(reconnectCache, jid);
      if (hydrated) {
        rememberGroupMetadataCacheEntry(localCache, jid, hydrated);
        params.logVerbose(
          `Using cached group metadata for ${jid} after fetch failure: ${String(failure)}`,
        );
        return hydrated;
      }
      params.logVerbose(`Failed to fetch group metadata for ${jid}: ${String(failure)}`);
      return summary();
    }
    if (closed) {
      return summary();
    }
    const { roster } = candidate;
    if (membership.check(jid, candidate) !== "valid") {
      return summary(roster.subject);
    }
    const entry = { ...roster, expires: performance.now() + GROUP_META_TTL_MS };
    if (revision !== cacheRevision || (update && !hydratedMetadata)) {
      return entry;
    }
    if (hydratedMetadata && hydratedEntry) {
      entry.expires = hydratedEntry.expiresAt;
    } else {
      rememberWhatsAppBaileysCacheEntry(params.baileysCache, jid, meta, GROUP_META_TTL_MS);
    }
    rememberGroupMetadataCacheEntry(reconnectCache, jid, summary(entry.subject, entry.expires));
    rememberGroupMetadataCacheEntry(localCache, jid, entry);
    return entry;
  };

  const read = (lookup: GroupLookup) => {
    lookups.add(lookup);
    return load(lookup).finally(() => lookups.delete(lookup));
  };

  const get = (jid: string) => read({ jid, forMention: false });
  const resolveOutboundMentions = async (jid: string, text: string) => {
    if (isJidGroup(jid) !== true || !mayContainWhatsAppOutboundMention(text)) {
      return { text, mentionedJids: [] };
    }
    const meta = await read({ jid, forMention: true });
    return resolveWhatsAppOutboundMentions({
      chatJid: jid,
      text,
      participants: meta.mentionParticipants,
    });
  };

  const applyOutboundMentions = async (jid: string, content: AnyMessageContent) => {
    const field = "text" in content && typeof content.text === "string" ? "text" : "caption";
    const text = (content as { text?: unknown; caption?: unknown })[field];
    if (typeof text !== "string") {
      return content;
    }
    const resolved = await resolveOutboundMentions(jid, text);
    return addWhatsAppOutboundMentionsToContent(
      { ...content, [field]: resolved.text } as AnyMessageContent,
      resolved.mentionedJids,
    );
  };

  const start = () => {
    if (closed || detachListeners) {
      return;
    }
    const revision = cacheRevision;
    detachListeners = listenForGroupMetadata(
      params.sock,
      params.listen,
      applyGroupUpdate,
      (groups) => {
        if (revision !== cacheRevision) {
          return;
        }
        for (const [jid, meta] of Object.entries(groups)) {
          if (meta) {
            rememberGroupMetadataCacheEntry(reconnectCache, jid, summary(meta.subject));
            rememberWhatsAppBaileysCacheEntry(params.baileysCache, jid, meta, GROUP_META_TTL_MS);
          }
        }
      },
      (error) => {
        const formatted = String(error);
        params.logHydrationWarning(formatted);
        params.logVerbose(`Failed to hydrate participating groups on connect: ${formatted}`);
      },
    );
  };

  const close = () => {
    closed = true;
    checks.clear();
    membership.clear();
    detachListeners?.();
    detachListeners = undefined;
  };

  return { start, close, get, resolveOutboundMentions, applyOutboundMentions } as const;
}

export type WhatsAppGroupMetadataCacheOwner = ReturnType<
  typeof createWhatsAppGroupMetadataCacheOwner
>;
