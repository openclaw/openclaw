import { type APIChannel, ChannelType } from "discord-api-types/v10";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { isDiscordThreadChannelType } from "../channel-type.js";
import { normalizeDiscordSlug } from "../monitor/allow-list.js";

export type DiscordReadTargetContext = {
  channel?: APIChannel;
  channelId: string;
  metadataKnown: boolean;
  ancestryComplete: boolean;
  channelType?: number;
  guildId?: string;
  channelName?: string;
  channelSlug: string;
  ancestors: DiscordReadAncestor[];
  parentId?: string;
  parentName?: string;
  parentSlug?: string;
  scope?: "channel" | "thread";
};

export type DiscordReadAncestor = {
  channelId: string;
  channelName?: string;
  channelSlug: string;
};

export function readDiscordChannelStringField(
  value: unknown,
  ...keys: string[]
): string | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  // SAFETY: the object guard above excludes primitives and null.
  const record = value as Record<string, unknown>;
  for (const key of keys) {
    const candidate = record[key];
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }
  return undefined;
}

export function readDiscordChannelType(value: unknown): number | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  // SAFETY: the object guard above excludes primitives and null.
  const type = (value as Record<string, unknown>).type;
  return typeof type === "number" ? type : undefined;
}

const INCOMPLETE_THREAD_PAGE = "Discord returned an incomplete thread page. Retry this listing.";

export function isDiscordActiveThreadCursor(value: string): boolean {
  return /^\d{1,20}$/.test(value) && BigInt(value) <= 18_446_744_073_709_551_615n;
}

export async function projectDiscordThreadPage(params: {
  value: unknown;
  guildId: string;
  archived: boolean;
  before?: string;
  limit?: number;
  parent?: DiscordReadTargetContext;
  isAllowed: (target: DiscordReadTargetContext) => boolean;
  canViewPrivate: (threadId: string, parentId: string) => Promise<boolean>;
}) {
  const response = asOptionalRecord(params.value);
  if (
    !Array.isArray(response?.threads) ||
    !Array.isArray(response.members) ||
    (params.archived && typeof response.has_more !== "boolean")
  ) {
    throw new Error(INCOMPLETE_THREAD_PAGE);
  }
  const { guildId, parent, archived } = params;
  const threads: unknown[] = [];
  const threadIds = new Set<string>();
  const before = !archived && params.before ? BigInt(params.before) : undefined;
  let more = archived && response.has_more === true;
  let lastId: string | undefined;
  for (const thread of response.threads) {
    const id = readDiscordChannelStringField(thread, "id");
    const parentId = readDiscordChannelStringField(thread, "parent_id");
    const threadGuildId = readDiscordChannelStringField(thread, "guild_id");
    const channelType = readDiscordChannelType(thread);
    if (
      (threadGuildId && threadGuildId !== guildId) ||
      (parent && parentId && parentId !== parent.channelId)
    ) {
      continue;
    }
    if (
      !id ||
      !parentId ||
      !isDiscordThreadChannelType(channelType) ||
      (!archived && (!threadGuildId || !isDiscordActiveThreadCursor(id)))
    ) {
      if (archived) {
        continue;
      }
      throw new Error(INCOMPLETE_THREAD_PAGE);
    }
    if (
      (!archived && more) ||
      threadIds.has(id) ||
      (before !== undefined && BigInt(id) >= before)
    ) {
      continue;
    }
    const channelName = readDiscordChannelStringField(thread, "name");
    if (
      parent &&
      !params.isAllowed({
        channelId: id,
        channelSlug: channelName ? normalizeDiscordSlug(channelName) : id,
        guildId,
        metadataKnown: true,
        ancestryComplete: parent.ancestryComplete,
        ancestors: [parent, ...parent.ancestors],
        channelType,
        scope: "thread",
        parentId,
        parentSlug: parent.channelSlug,
        channelName,
        parentName: parent.channelName,
      })
    ) {
      continue;
    }
    if (
      channelType === ChannelType.PrivateThread &&
      (archived || !(await params.canViewPrivate(id, parentId)))
    ) {
      continue;
    }
    if (!archived && threads.length === params.limit) {
      more = true;
      continue;
    }
    threads.push(thread);
    threadIds.add(id);
    lastId = id;
  }
  const members = response.members.filter((member) => {
    const id = readDiscordChannelStringField(member, "id");
    return id !== undefined && threadIds.has(id);
  });
  const cursor = archived
    ? readDiscordChannelStringField(
        asOptionalRecord(response.threads.at(-1))?.thread_metadata,
        "archive_timestamp",
      )
    : lastId;
  return {
    threads: { threads, members, ...(archived ? { has_more: more } : {}) },
    hasMore: more,
    complete: !more,
    returnedCount: threads.length,
    ...(more && cursor ? { nextBefore: cursor } : {}),
  };
}
