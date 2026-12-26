import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import type { AnyMessageContent, BaileysEventMap, GroupMetadata, WASocket } from "baileys";
import { pruneMapToMaxSize } from "openclaw/plugin-sdk/collection-runtime";
import {
  readWhatsAppBaileysCacheEntry,
  rememberWhatsAppBaileysCacheEntry,
  type WhatsAppBaileysGroupMetadataCache,
} from "./baileys-cache.js";
import type { WhatsAppSocketListen } from "./lifecycle.js";
import {
  addWhatsAppOutboundMentionsToContent,
  mayContainWhatsAppOutboundMention,
  resolveWhatsAppOutboundMentions,
  type WhatsAppOutboundMentionParticipant,
} from "./outbound-mentions.js";
import { isJidGroup } from "./runtime-api.js";

const startupFetch = new AsyncLocalStorage<WASocket>();
const GROUP_META_TTL_MS = 5 * 60 * 1000;
const WHATSAPP_GROUP_METADATA_CACHE_MAX_ENTRIES = 500;

type WhatsAppGroupMetadataCacheEntry = {
  subject?: string;
  expires: number;
};

export type WhatsAppGroupMetadataCache = Map<string, WhatsAppGroupMetadataCacheEntry>;

type LocalEntry = WhatsAppGroupMetadataCacheEntry & {
  participants?: string[];
  mentionParticipants?: WhatsAppOutboundMentionParticipant[];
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
  if (!entry) {
    return null;
  }
  if (entry.expires <= performance.now()) {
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
  type Update = { meta?: GroupMetadata; invalidated?: boolean; verification?: Promise<LocalEntry> };
  type PendingRead = { jid: string; update?: Update; verifying?: Update; conflicted?: boolean };
  const pending = new Set<PendingRead>();
  const groupReads = (jid: string) => [...pending].filter((read) => read.jid === jid);
  const startupRosters = new WeakSet<GroupMetadata["participants"]>();
  const detachListeners: Array<() => void> = [];
  let cacheRevision = 0;
  let closed = false;
  let changedDuringStartup: Set<string> | undefined = new Set();

  type Participant = GroupMetadata["participants"][number];
  const mentionIds = ({ id, lid, phoneNumber }: Participant) => ({ id, lid, phoneNumber });
  const roster = (meta: GroupMetadata) =>
    meta.participants?.map(mentionIds).toSorted((a, b) => a.id.localeCompare(b.id));

  const summarize = async (meta: GroupMetadata): Promise<LocalEntry> => {
    const mentionParticipants = await Promise.all(
      meta.participants?.map(async (participant) => ({
        ...mentionIds(participant),
        e164: await params.resolveInboundJid(participant.id),
      })) ?? [],
    );
    return {
      subject: meta.subject,
      participants: mentionParticipants.map((p) => p.e164 ?? p.id).filter(Boolean),
      mentionParticipants,
      expires: performance.now() + GROUP_META_TTL_MS,
    };
  };

  const rememberRoster = (jid: string, meta: GroupMetadata, publish: boolean, until?: number) => {
    if (publish) {
      rememberWhatsAppBaileysCacheEntry(params.baileysCache, jid, meta, GROUP_META_TTL_MS);
    }
    const expires = until ?? performance.now() + GROUP_META_TTL_MS;
    rememberGroupMetadataCacheEntry(reconnectCache, jid, { subject: meta.subject, expires });
    return expires;
  };

  const agrees = (a: GroupMetadata | undefined, b: GroupMetadata | undefined) =>
    a && b && isDeepStrictEqual(roster(a), roster(b));

  const forgetRoster = (jid: string) => {
    localCache.delete(jid);
    params.baileysCache?.delete(jid);
  };

  type GroupChange = Partial<GroupMetadata> | BaileysEventMap["group-participants.update"];
  const updateGroup = (group: GroupChange) => {
    const { id: jid, participants } = group;
    const replay = jid && changedDuringStartup?.has(jid) && startupFetch.getStore() === params.sock;
    if (closed || !jid || replay || (participants && startupRosters.delete(participants))) {
      return;
    }
    cacheRevision++;
    changedDuringStartup?.add(jid);
    forgetRoster(jid);
    const action = "action" in group ? group.action : undefined;
    const metadataOnly = action === "promote" || action === "demote" || (!action && !participants);
    const full =
      "subject" in group && typeof group.subject === "string" && Array.isArray(participants);
    const meta = full ? (group as GroupMetadata) : undefined;
    const update: Update = { meta: meta?.participants?.length ? meta : undefined };
    const waiting = groupReads(jid);
    for (const read of waiting) {
      if (metadataOnly && read.update) {
        read.update.invalidated = true;
      } else if (!metadataOnly) {
        if (read.update && !agrees(update.meta, read.update.meta)) {
          read.conflicted = true;
        }
        read.update = update;
      }
    }
    if (meta) {
      rememberRoster(jid, meta, !waiting.length);
    } else {
      reconnectCache.delete(jid);
    }
  };

  const load = async (jid: string, verifying?: Update): Promise<LocalEntry> => {
    const empty = { expires: performance.now() + GROUP_META_TTL_MS };
    const cached = closed ? empty : readGroupMetadataCacheEntry(localCache, jid);
    if (cached) {
      return cached;
    }
    const revision = cacheRevision;
    const read: PendingRead = { jid, verifying };
    pending.add(read);
    const providerExpiry = params.baileysCache?.get(jid)?.expiresAt;
    const hydrated = params.baileysCache && readWhatsAppBaileysCacheEntry(params.baileysCache, jid);
    let meta = hydrated?.participants?.length ? hydrated : undefined;
    let entry: LocalEntry | undefined;
    try {
      meta ??= await (params.getCurrentSock() ?? params.sock).groupMetadata(jid);
      entry = await summarize(meta);
    } catch (error) {
      const fallback = !closed && !read.update && readGroupMetadataCacheEntry(reconnectCache, jid);
      if (fallback) {
        params.logVerbose(
          `Using cached group metadata for ${jid} after fetch failure: ${String(error)}`,
        );
        return fallback;
      }
      params.logVerbose(`Failed to fetch group metadata for ${jid}: ${String(error)}`);
    } finally {
      pending.delete(read);
    }
    const { update } = read;
    if (closed) {
      return empty;
    }
    if (update) {
      const { meta: full, verification } = update;
      const result = entry;
      const matches = result && full && !read.conflicted && agrees(meta, full);
      if (verifying && !matches) {
        return readGroupMetadataCacheEntry(reconnectCache, jid) ?? empty;
      }
      if (verification) {
        return verification;
      }
      if (!matches) {
        forgetRoster(jid);
        return verify(jid, update);
      }
      meta = full;
      result.subject = full.subject;
      if (verifying) {
        update.verification = Promise.resolve(result);
      }
    }
    if (entry && meta !== hydrated) {
      changedDuringStartup?.add(jid);
    }
    const canCache = update ? !update.invalidated : revision === cacheRevision;
    if (!entry || !meta || !canCache) {
      return entry ?? empty;
    }
    const expires = !update && meta === hydrated ? providerExpiry : undefined;
    entry.expires = rememberRoster(jid, meta, expires === undefined, expires);
    rememberGroupMetadataCacheEntry(localCache, jid, entry);
    return entry;
  };

  const verify = (jid: string, update: Update) => {
    update.verification = load(jid, update);
    return update.verification;
  };

  const get = (jid: string) => {
    const { update, verifying } = groupReads(jid).at(-1) ?? {};
    if (update) {
      return localCache.has(jid) ? load(jid) : verify(jid, update);
    }
    return verifying?.verification ?? load(jid);
  };

  const resolveOutboundMentions = async (jid: string, text: string) => {
    if (isJidGroup(jid) !== true || !mayContainWhatsAppOutboundMention(text)) {
      return { text, mentionedJids: [] };
    }
    const { mentionParticipants: participants } = await get(jid);
    return resolveWhatsAppOutboundMentions({ chatJid: jid, text, participants });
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
    if (detachListeners.length || closed) {
      return;
    }
    const onGroups = (groups: Partial<GroupMetadata>[]) => groups.forEach(updateGroup);
    detachListeners.push(params.listen("groups.upsert", onGroups));
    detachListeners.push(params.listen("groups.update", onGroups));
    detachListeners.push(params.listen("group-participants.update", updateGroup));

    void startupFetch.run(params.sock, async () => {
      try {
        const groups = await params.sock.groupFetchAllParticipating();
        for (const meta of Object.values(groups ?? {})) {
          updateGroup(meta);
          if (meta.participants) {
            startupRosters.add(meta.participants);
          }
        }
      } catch (error) {
        const formatted = String(error);
        params.logHydrationWarning(formatted);
        params.logVerbose(`Failed to hydrate participating groups on connect: ${formatted}`);
      } finally {
        changedDuringStartup = undefined;
      }
    });
  };

  const close = () => {
    closed = true;
    detachListeners.splice(0).forEach((detach) => detach());
  };

  return { start, close, get, resolveOutboundMentions, applyOutboundMentions } as const;
}

export type WhatsAppGroupMetadataCacheOwner = ReturnType<
  typeof createWhatsAppGroupMetadataCacheOwner
>;
