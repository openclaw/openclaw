import {
  normalizeStringEntries,
  uniqueStrings,
} from "@openclaw/normalization-core/string-normalization";
import type { AccessGroupConfig } from "../config/types.access-groups.js";

/**
 * Prefix that marks an allowFrom entry as an access-group reference instead of a sender id.
 */
export const ACCESS_GROUP_ALLOW_FROM_PREFIX = "accessGroup:";

export function isAccessGroupAllowFromPrefix(entry: string): boolean {
  return entry.trim().startsWith(ACCESS_GROUP_ALLOW_FROM_PREFIX);
}

export function parseAccessGroupAllowFromEntry(entry: string): string | null {
  const trimmed = entry.trim();
  if (!trimmed.startsWith(ACCESS_GROUP_ALLOW_FROM_PREFIX)) {
    return null;
  }
  const name = trimmed.slice(ACCESS_GROUP_ALLOW_FROM_PREFIX.length).trim();
  return name.length > 0 ? name : null;
}

export type StaticAccessGroupMembers = {
  sharedMembers: string[];
  channelMembers: string[];
};

export type StaticAccessGroupProjectionEntry = StaticAccessGroupMembers & {
  name: string;
  members: string[];
};

export type DynamicAccessGroupProjectionEntry = { name: string; type: string };

export type StaticAccessGroupProjection = {
  directEntries: string[];
  staticGroups: StaticAccessGroupProjectionEntry[];
  missingGroups: string[];
  dynamicGroups: DynamicAccessGroupProjectionEntry[];
  expandedMembers: string[];
};

export function isDynamicAccessGroupSupportedForChannel(
  groupType: string,
  channel: string,
): boolean {
  return groupType === "discord.channelAudience" && channel === "discord";
}

export function isTelegramStaticAccessGroupMemberValid(rawTrimmed: string): boolean {
  if (rawTrimmed === "*") {
    return true;
  }
  const stripped = rawTrimmed.replace(/^(telegram|tg):/i, "");
  return isStaticAccessGroupMemberEligibleForChannel(stripped, "telegram");
}

export function isStaticAccessGroupMemberEligibleForChannel(
  strippedMember: string,
  channel: string,
): boolean {
  return channel.trim().toLowerCase() === "telegram"
    ? /^\d+$/.test(strippedMember)
    : strippedMember.trim().length > 0;
}

export function readRawStaticAccessGroupMembers(
  group: unknown,
  channel: string,
): StaticAccessGroupMembers | null {
  if (!group || typeof group !== "object" || Array.isArray(group)) {
    return null;
  }
  const record = group as { type?: unknown; members?: unknown };
  if (record.type !== "message.senders") {
    return null;
  }
  const members = record.members;
  if (!members || typeof members !== "object" || Array.isArray(members)) {
    return null;
  }
  const readBucket = (key: string): string[] => {
    if (!Object.hasOwn(members, key)) {
      return [];
    }
    const raw = (members as Record<string, unknown>)[key];
    return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === "string") : [];
  };
  return { sharedMembers: readBucket("*"), channelMembers: readBucket(channel) };
}

export function projectStaticAccessGroupAllowFrom(params: {
  allowFrom?: Array<string | number> | null;
  accessGroups?: Record<string, AccessGroupConfig>;
  channel: string;
}): StaticAccessGroupProjection {
  const projection: StaticAccessGroupProjection = {
    directEntries: [],
    staticGroups: [],
    missingGroups: [],
    dynamicGroups: [],
    expandedMembers: [],
  };
  if (!Array.isArray(params.allowFrom)) {
    return projection;
  }
  const groups = params.accessGroups;
  const seenGroups = new Set<string>();
  for (const entry of params.allowFrom) {
    if (typeof entry !== "string" && typeof entry !== "number") {
      continue;
    }
    const raw = String(entry);
    const name = parseAccessGroupAllowFromEntry(raw);
    if (name === null) {
      const trimmed = raw.trim();
      if (trimmed) {
        projection.directEntries.push(trimmed);
      }
      continue;
    }
    if (seenGroups.has(name)) {
      continue;
    }
    seenGroups.add(name);
    const group =
      groups && typeof groups === "object" && !Array.isArray(groups) && Object.hasOwn(groups, name)
        ? groups[name]
        : undefined;
    if (!group || typeof group !== "object" || Array.isArray(group)) {
      projection.missingGroups.push(name);
      continue;
    }
    const type: unknown = group.type;
    if (type !== "message.senders") {
      projection.dynamicGroups.push({ name, type: typeof type === "string" ? type : "unknown" });
      continue;
    }
    const rawMembers = readRawStaticAccessGroupMembers(group, params.channel);
    const sharedMembers = uniqueStrings(
      (rawMembers?.sharedMembers ?? []).map((item) => item.trim()).filter(Boolean),
    );
    const channelMembers = uniqueStrings(
      (rawMembers?.channelMembers ?? []).map((item) => item.trim()).filter(Boolean),
    );
    const members = uniqueStrings([...sharedMembers, ...channelMembers]);
    projection.staticGroups.push({ name, sharedMembers, channelMembers, members });
  }
  projection.expandedMembers = uniqueStrings(
    projection.staticGroups.flatMap(({ members }) => members),
  );
  return projection;
}

/**
 * Merges configured DM allowFrom entries with pairing-store sender ids when policy allows it.
 */
export function mergeDmAllowFromSources(params: {
  allowFrom?: Array<string | number>;
  storeAllowFrom?: Array<string | number>;
  dmPolicy?: string;
}): string[] {
  const storeEntries =
    params.dmPolicy === "allowlist" || params.dmPolicy === "open"
      ? []
      : (params.storeAllowFrom ?? []);
  return normalizeStringEntries([...(params.allowFrom ?? []), ...storeEntries]);
}

/**
 * Resolves the allowFrom entries used for group chats, optionally falling back to DM policy.
 */
export function resolveGroupAllowFromSources(params: {
  allowFrom?: Array<string | number>;
  groupAllowFrom?: Array<string | number>;
  fallbackToAllowFrom?: boolean;
}): string[] {
  const explicitGroupAllowFrom =
    Array.isArray(params.groupAllowFrom) && params.groupAllowFrom.length > 0
      ? params.groupAllowFrom
      : undefined;
  const scoped = explicitGroupAllowFrom
    ? explicitGroupAllowFrom
    : params.fallbackToAllowFrom === false
      ? []
      : (params.allowFrom ?? []);
  return normalizeStringEntries(scoped);
}

/**
 * Returns the first value that is present, preserving falsy values such as false, 0, and "".
 */
export function firstDefined<T>(...values: Array<T | undefined>): T | undefined {
  return values.find((value) => value !== undefined);
}

export function isSenderIdAllowed(
  allow: { entries: string[]; hasWildcard: boolean; hasEntries: boolean },
  senderId: string | undefined,
  allowWhenEmpty: boolean,
): boolean {
  if (!allow.hasEntries) {
    return allowWhenEmpty;
  }
  if (allow.hasWildcard) {
    return true;
  }
  // A non-empty allowlist without wildcard needs a concrete sender id match.
  if (!senderId) {
    return false;
  }
  return allow.entries.includes(senderId);
}
