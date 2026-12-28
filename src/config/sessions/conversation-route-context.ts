import { randomUUID } from "node:crypto";
import { safeParseJson } from "@openclaw/normalization-core/json-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import type { MsgContext } from "../../auto-reply/templating.js";

const MAX_ROUTE_CONTEXT_ID_LENGTH = 512;
const MAX_ROUTE_CONTEXT_ROLE_IDS = 256;
const MAX_STORED_ROUTE_CONTEXT_LENGTH = 140_000;

export type ConversationRouteContext = {
  peerId?: string;
  guildId?: string;
  teamId?: string;
  parentPeerId?: string;
  memberRoleIds?: string[];
};

const TEAM_CHANNELS = new Set(["slack", "mattermost", "msteams"]);

/** Whether this channel's chats belong to a server or team that their tool rules may name. */
export function channelHasSpaces(channel: string | undefined): boolean {
  return channel === "discord" || TEAM_CHANNELS.has(channel ?? "");
}

type ConversationRouteContextObservation = {
  context?: ConversationRouteContext;
};

function normalizeBoundedId(value: unknown): string | undefined {
  const normalized = normalizeOptionalString(value);
  return normalized && normalized.length <= MAX_ROUTE_CONTEXT_ID_LENGTH ? normalized : undefined;
}

function normalizeRoleIds(value: unknown): { valid: boolean; value?: string[] } {
  if (value === undefined) {
    return { valid: true };
  }
  if (!Array.isArray(value) || value.length > MAX_ROUTE_CONTEXT_ROLE_IDS) {
    return { valid: false };
  }
  const roleIds: string[] = [];
  for (const item of value) {
    const roleId = normalizeBoundedId(item);
    if (!roleId) {
      return { valid: false };
    }
    roleIds.push(roleId);
  }
  const unique = [...new Set(roleIds)].toSorted();
  return unique.length > 0 ? { valid: true, value: unique } : { valid: true };
}

export function parseConversationRouteContext(
  value: unknown,
): ConversationRouteContext | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const context: ConversationRouteContext = {};
  for (const key of ["peerId", "guildId", "teamId", "parentPeerId"] as const) {
    const id = normalizeBoundedId(value[key]);
    if (value[key] !== undefined && !id) {
      return undefined;
    }
    if (id) {
      context[key] = id;
    }
  }
  const memberRoleIds = normalizeRoleIds(value.memberRoleIds);
  if (!memberRoleIds.valid) {
    return undefined;
  }
  if (memberRoleIds.value) {
    context.memberRoleIds = memberRoleIds.value;
  }
  return Object.keys(context).length > 0 ? context : undefined;
}

export function conversationRouteContextFromMsgContext(
  ctx: MsgContext,
): ConversationRouteContext | undefined {
  const channel = normalizeOptionalLowercaseString(ctx.OriginatingChannel ?? ctx.Provider);
  const spaceId = normalizeBoundedId(ctx.GroupSpace);
  const parentPeerId = normalizeBoundedId(ctx.ThreadParentId);
  return parseConversationRouteContext({
    ...(ctx.ConversationRoutePeerId !== undefined ? { peerId: ctx.ConversationRoutePeerId } : {}),
    ...(channel === "discord" && spaceId ? { guildId: spaceId } : {}),
    ...(channel && TEAM_CHANNELS.has(channel) && spaceId ? { teamId: spaceId } : {}),
    ...(parentPeerId ? { parentPeerId } : {}),
    ...(ctx.MemberRoleIds !== undefined ? { memberRoleIds: ctx.MemberRoleIds } : {}),
  });
}

type StoredConversationRouteContext = {
  version: 1;
  writeId: string;
  observedAt: number;
  context: ConversationRouteContext | null;
};

export function serializeStoredConversationRouteContext(
  context: ConversationRouteContext | null,
  observedAt: number,
): string {
  const canonical = context === null ? null : parseConversationRouteContext(context);
  if (context !== null && !canonical) {
    throw new Error("Invalid conversation route context");
  }
  return JSON.stringify({
    version: 1,
    writeId: randomUUID(),
    observedAt,
    context: canonical ?? null,
  } satisfies StoredConversationRouteContext);
}

export function parseStoredConversationRouteContext(
  value: string | null,
  expectedObservedAt: number | null,
): ConversationRouteContextObservation | undefined {
  if (!value || value.length > MAX_STORED_ROUTE_CONTEXT_LENGTH) {
    return undefined;
  }
  const parsed = safeParseJson(value);
  if (
    !isRecord(parsed) ||
    parsed.version !== 1 ||
    typeof parsed.writeId !== "string" ||
    parsed.writeId.length === 0 ||
    typeof parsed.observedAt !== "number" ||
    parsed.observedAt !== expectedObservedAt
  ) {
    return undefined;
  }
  const context = parseConversationRouteContext(parsed.context);
  if (parsed.context !== null && !context) {
    return undefined;
  }
  return context ? { context } : {};
}

export function refreshStoredConversationRouteContext(
  value: string | null,
  previousObservedAt: number,
  observedAt: number,
): string | null {
  const stored = parseStoredConversationRouteContext(value, previousObservedAt);
  return stored
    ? serializeStoredConversationRouteContext(stored.context ?? null, observedAt)
    : null;
}
