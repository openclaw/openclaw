import { WebAPIRateLimitedError, type WebClient } from "@slack/web-api";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { getOrCreateWeakOwnerMap } from "../lru-map-cache.js";

const SUBTEAM_MENTION_RE = /<!subteam\^([A-Z0-9]+)(?:\|[^>]*)?>/gi;
const SUBTEAM_MEMBER_CACHE_TTL_MS = 5 * 60 * 1000;

/** Explicit Slack user mention: `<@U123>` or `<@U123|display-name>`. */
export const SLACK_USER_MENTION_RE = /<@([^>|]+)(?:\|[^>]+)?>/g;

type CacheEntry = {
  expiresAt: number;
  users: ReadonlySet<string>;
};

const subteamMemberCache = new WeakMap<WebClient, Map<string, CacheEntry>>();
const subteamRateLimitedUntil = new WeakMap<WebClient, Map<string, number>>();

export function normalizeSlackId(value: unknown): string | undefined {
  return normalizeOptionalString(value)?.toUpperCase();
}

export function collectSlackMentionIds(text: string | null | undefined, regex: RegExp): string[] {
  const ids = new Set<string>();
  regex.lastIndex = 0;
  for (const match of (text ?? "").matchAll(regex)) {
    const id = normalizeSlackId(match[1]);
    if (id) {
      ids.add(id);
    }
  }
  return [...ids];
}

export async function isSlackSubteamMentionForBot(params: {
  client: WebClient;
  /** Stable listener identity; lookup clients are operation-local. */
  cacheOwner?: WebClient;
  text?: string | null;
  botUserId?: string | null;
  teamId?: string;
  signal?: AbortSignal;
  log?: (message: string) => void;
}): Promise<boolean> {
  const botUserId = normalizeSlackId(params.botUserId);
  if (!botUserId) {
    return false;
  }
  const subteamIds = collectSlackMentionIds(params.text, SUBTEAM_MENTION_RE);
  if (subteamIds.length === 0) {
    return false;
  }
  const { client, log, signal } = params;
  const teamId = normalizeOptionalString(params.teamId);
  const teamKey = normalizeSlackId(teamId) ?? "";
  const cacheOwner = params.cacheOwner ?? client;
  const bySubteam = getOrCreateWeakOwnerMap(subteamMemberCache, cacheOwner);
  const rateLimitedUntil = getOrCreateWeakOwnerMap(subteamRateLimitedUntil, cacheOwner);
  for (const subteamId of subteamIds) {
    signal?.throwIfAborted();
    const now = Date.now();
    const cacheKey = `${teamKey}:${subteamId}`;
    const cached = bySubteam.get(cacheKey);
    if (cached) {
      if (cached.expiresAt > now) {
        if (cached.users.has(botUserId)) {
          return true;
        }
        continue;
      }
      bySubteam.delete(cacheKey);
    }

    const retryAfterMs = (rateLimitedUntil.get(teamKey) ?? 0) - now;
    if (retryAfterMs > 0) {
      throw new WebAPIRateLimitedError(Math.ceil(retryAfterMs / 1000));
    }
    let users: ReadonlySet<string>;
    try {
      const response = await client.usergroups.users.list({
        usergroup: subteamId,
        ...(teamId ? { team_id: teamId } : {}),
      });
      signal?.throwIfAborted();
      if (!response.ok) {
        log?.(
          `slack: failed to resolve user-group mention ${subteamId}: ${response.error ?? "unknown_error"}`,
        );
        continue;
      }
      users = new Set(
        (response.users ?? []).map(normalizeSlackId).filter((userId) => userId !== undefined),
      );
      bySubteam.set(cacheKey, {
        expiresAt: Date.now() + SUBTEAM_MEMBER_CACHE_TTL_MS,
        users,
      });
    } catch (err) {
      signal?.throwIfAborted();
      if (err instanceof WebAPIRateLimitedError) {
        // Preserve the message for durable ingress retry without sleeping on
        // Bolt's authorization queue or probing again before Slack permits it.
        rateLimitedUntil.set(
          teamKey,
          Math.max(
            rateLimitedUntil.get(teamKey) ?? 0,
            Date.now() + Math.max(0, err.retryAfter) * 1000,
          ),
        );
        throw err;
      }
      log?.(`slack: failed to resolve user-group mention ${subteamId}: ${formatErrorMessage(err)}`);
      continue;
    }
    if (users.has(botUserId)) {
      return true;
    }
  }
  return false;
}
