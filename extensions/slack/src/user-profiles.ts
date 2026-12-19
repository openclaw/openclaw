import type { WebClient } from "@slack/web-api";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { isRecord, normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { createSlackTokenCacheKey } from "./client.js";
import { readLruMapEntry, writeLruMapEntry } from "./monitor/lru-map-cache.js";

export type SlackUserProfile = {
  inactive?: true;
  displayName?: string;
  realName?: string;
  handle?: string;
  imageUrl?: string;
};

export type SlackMessageUserProfile = {
  display_name?: string;
  real_name?: string;
  name?: string;
};

const SLACK_USER_PROFILE_CACHE_MAX_ENTRIES = 2048;
const profileCaches = new Map<string, Map<string, SlackUserProfile>>();

function accountCache(accountId: string): Map<string, SlackUserProfile> {
  let cache = profileCaches.get(accountId);
  if (!cache) {
    cache = new Map();
    profileCaches.set(accountId, cache);
  }
  return cache;
}

type SlackUserProfileScope = { accountId: string; teamId?: string; token?: string };

const cacheKey = (scope: SlackUserProfileScope, userId: string) =>
  `${scope.token ? createSlackTokenCacheKey(scope.token) : "client"}\0${scope.teamId ?? ""}\0${userId}`;

export function resetSlackUserProfileCache(accountId: string): void {
  profileCaches.set(accountId, new Map());
}

export function readCachedSlackUserProfile(
  scope: SlackUserProfileScope,
  userId: string,
): SlackUserProfile | undefined {
  return readLruMapEntry(accountCache(scope.accountId), cacheKey(scope, userId));
}

export async function resolveSlackUserProfile(
  params: SlackUserProfileScope & { userId: string; client: WebClient; refresh?: boolean },
): Promise<SlackUserProfile> {
  const cached = params.refresh ? undefined : readCachedSlackUserProfile(params, params.userId);
  if (cached) {
    return cached;
  }
  const { ok, user } = await params.client.users.info({
    ...(params.token ? { token: params.token } : {}),
    user: params.userId,
  });
  if (params.refresh && (!ok || user?.id !== params.userId || user.deleted === true)) {
    return { inactive: true };
  }
  const profile = user?.profile;
  const entry: SlackUserProfile = {
    displayName: normalizeOptionalString(profile?.display_name),
    realName: normalizeOptionalString(profile?.real_name),
    handle: normalizeOptionalString(user?.name),
    imageUrl:
      normalizeOptionalString(profile?.image_192) ??
      normalizeOptionalString(profile?.image_512) ??
      normalizeOptionalString(profile?.image_72),
  };
  writeLruMapEntry(
    accountCache(params.accountId),
    cacheKey(params, params.userId),
    entry,
    SLACK_USER_PROFILE_CACHE_MAX_ENTRIES,
  );
  return entry;
}

const MENTION_PATTERN = /<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g;

function blockMentions(node: unknown, ids: Set<string>) {
  if (Array.isArray(node)) {
    node.forEach((child) => blockMentions(child, ids));
  } else if (isRecord(node)) {
    if (node.type === "user" && typeof node.user_id === "string") {
      ids.add(node.user_id);
    }
    Object.values(node).forEach((child) => blockMentions(child, ids));
  }
}

function mentionedUsers(message: { text?: string; blocks?: unknown[] }) {
  const ids = new Set<string>();
  for (const match of message.text?.matchAll(MENTION_PATTERN) ?? []) {
    ids.add(match[1]!);
  }
  blockMentions(message.blocks, ids);
  return ids;
}

export async function addSlackUserProfiles<
  T extends {
    user?: string;
    user_profile?: SlackMessageUserProfile;
    text?: string;
    blocks?: unknown[];
  },
>(
  params: SlackUserProfileScope & { client: WebClient; messages: T[] },
): Promise<{ messages: T[]; mentioned: Record<string, SlackMessageUserProfile> }> {
  const authors = params.messages.flatMap((message) =>
    message.user && !message.user_profile ? [message.user] : [],
  );
  const mentions = new Set(params.messages.flatMap((message) => [...mentionedUsers(message)]));
  const profiles = new Map(
    await Promise.all(
      [...new Set([...authors, ...mentions])].map(async (userId) => {
        try {
          const { displayName, realName, handle } = await resolveSlackUserProfile({
            ...params,
            userId,
          });
          const named = displayName || realName || handle;
          const profile = { display_name: displayName, real_name: realName, name: handle };
          return [userId, named ? profile : undefined] as const;
        } catch (error) {
          logVerbose(`slack read: users.info failed for ${userId}: ${String(error)}`);
          return [userId, undefined] as const;
        }
      }),
    ),
  );
  const mentioned: Record<string, SlackMessageUserProfile> = {};
  for (const userId of mentions) {
    const profile = profiles.get(userId);
    if (profile) {
      mentioned[userId] = profile;
    }
  }
  return {
    messages: params.messages.map((message) => {
      const profile =
        message.user && !message.user_profile ? profiles.get(message.user) : undefined;
      return profile ? { ...message, user_profile: profile } : message;
    }),
    mentioned,
  };
}
