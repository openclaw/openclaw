import { scot } from "@urbit/aura";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime";
import { asNullableRecord as asRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { normalizeTlonPostId } from "../targets.js";
import { extractMessageText, readTlonShip, matchesTlonReplyParent } from "./utils.js";

function threadTarget(channelNest: string, parentId: string) {
  const root = normalizeTlonPostId(parentId);
  return root && /^chat\/~?[a-z-]+\/[a-z0-9-]+$/i.test(channelNest)
    ? { root, path: `/channels/v4/${channelNest}/posts/post/id/${scot("ud", BigInt(root))}` }
    : undefined;
}

type TlonHistoryEntry = {
  author: string;
  content: string;
  timestamp: number;
};

function createHistoryEntryFromMemo(params: {
  memo?: Record<string, unknown> | null;
}): TlonHistoryEntry {
  const { memo } = params;
  return {
    author: readTlonShip(memo?.author) || "unknown",
    content: extractMessageText(memo?.content || []),
    timestamp: typeof memo?.sent === "number" ? memo.sent : Date.now(),
  };
}

const MAX_CACHED_MESSAGES = 100;

async function fetchChannelHistory(
  api: { scry: (path: string) => Promise<unknown> },
  channelNest: string,
  runtime?: RuntimeEnv,
): Promise<TlonHistoryEntry[]> {
  try {
    const scryPath = `/channels/v4/${channelNest}/posts/newest/50/outline.json`;
    runtime?.log?.(`[tlon] Fetching history: ${scryPath}`);

    const data: unknown = await api.scry(scryPath);
    if (!data) {
      return [];
    }

    const dataRecord = asRecord(data);
    const posts = Array.isArray(data)
      ? data
      : Object.values(asRecord(dataRecord?.posts) ?? dataRecord ?? {});

    const messages = posts
      .map((item) => {
        const itemRecord = asRecord(item);
        const replyPost = asRecord(itemRecord?.["r-post"]);
        const replyPostSet = asRecord(replyPost?.set);
        const essay = asRecord(itemRecord?.essay) ?? asRecord(replyPostSet?.essay);

        return createHistoryEntryFromMemo({ memo: essay });
      })
      .filter((msg) => msg.content);

    runtime?.log?.(`[tlon] Extracted ${messages.length} messages from history`);
    return messages;
  } catch (error: unknown) {
    runtime?.log?.(`[tlon] Error fetching channel history: ${formatErrorMessage(error)}`);
    return [];
  }
}

export function createChannelHistoryCache() {
  const messageCache = new Map<string, TlonHistoryEntry[]>();

  return {
    cacheMessage(channelNest: string, message: TlonHistoryEntry) {
      const cache = messageCache.get(channelNest) ?? [];
      cache.unshift(message);
      if (cache.length > MAX_CACHED_MESSAGES) {
        cache.pop();
      }
      messageCache.set(channelNest, cache);
    },
    async getChannelHistory(
      api: { scry: (path: string) => Promise<unknown> },
      channelNest: string,
      runtime?: RuntimeEnv,
    ): Promise<TlonHistoryEntry[]> {
      const cache = messageCache.get(channelNest) ?? [];
      if (cache.length >= 50) {
        runtime?.log?.(`[tlon] Using cached messages (${cache.length} available)`);
        return cache.slice(0, 50);
      }

      runtime?.log?.(`[tlon] Cache has ${cache.length} messages, need 50, fetching from scry...`);
      return await fetchChannelHistory(api, channelNest, runtime);
    },
  };
}

function readThreadPost(data: unknown, root: string) {
  const post = asRecord(data);
  const seal = asRecord(post?.seal);
  return { post, seal, verified: normalizeTlonPostId(seal?.id) === root };
}

function readReplyRows(rows: unknown): unknown[] {
  return Array.isArray(rows) ? rows : Object.values(asRecord(rows) ?? {});
}

function readFullPostReplies(data: unknown, root: string): unknown[] {
  const { post, seal, verified } = readThreadPost(data, root);
  if (!verified) {
    return [];
  }
  // An empty seal can accompany a populated full post. Never replace
  // a populated collection after filtering out replies for other parents.
  const sealed = readReplyRows(seal?.replies);
  const count = asRecord(seal?.meta)?.replyCount;
  return !sealed.length && typeof count === "number" && count > 0
    ? readReplyRows(post?.replies)
    : sealed;
}

export async function fetchThreadRootAuthor(
  api: { scry: (path: string) => Promise<unknown> },
  channelNest: string,
  parentId: string,
  runtime?: RuntimeEnv,
): Promise<{ ship: string; verified: boolean } | null> {
  const target = threadTarget(channelNest, parentId);
  if (!target) {
    return null;
  }
  try {
    const { post, verified } = readThreadPost(await api.scry(`${target.path}.json`), target.root);
    const ship = readTlonShip(asRecord(post?.essay)?.author);
    return ship ? { ship, verified } : null;
  } catch (error: unknown) {
    runtime?.log?.(`[tlon] Could not identify thread root author: ${formatErrorMessage(error)}`);
    return null;
  }
}

export async function fetchThreadHistory(
  api: { scry: (path: string) => Promise<unknown> },
  channelNest: string,
  parentId: string,
  runtime?: RuntimeEnv,
): Promise<TlonHistoryEntry[]> {
  const target = threadTarget(channelNest, parentId);
  if (!target) {
    return [];
  }
  const { root, path } = target;
  let replies: unknown[];
  try {
    const data = await api.scry(`${path}/replies/newest/20.json`);
    replies = readReplyRows(asRecord(data)?.replies ?? data);
  } catch (error: unknown) {
    runtime?.log?.(`[tlon] Error fetching thread history: ${formatErrorMessage(error)}`);
    try {
      replies = readFullPostReplies(await api.scry(`${path}.json`), root);
    } catch (altError: unknown) {
      runtime?.log?.(`[tlon] Alternate path also failed: ${formatErrorMessage(altError)}`);
      return [];
    }
  }
  return replies.flatMap((item) => {
    const record = asRecord(item);
    const reply = asRecord(asRecord(record?.["r-reply"])?.set) ?? record;
    if (!matchesTlonReplyParent(asRecord(reply?.seal), root)) {
      return [];
    }
    const entry = createHistoryEntryFromMemo({ memo: asRecord(reply?.memo) ?? reply });
    return entry.content ? [entry] : [];
  });
}
