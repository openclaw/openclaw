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
  threadOwnerId?: string | null;
  guildId?: string;
  teamId?: string;
  parentPeerId?: string;
  memberRoleIds?: string[];
};

type StoredRouteFacts = {
  // An outbound route can confirm the default namespace without observing an
  // inbound context. In particular, an absent context is different from null.
  context?: ConversationRouteContext | null;
  defaultThreadOwner?: true;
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
  for (const key of ["peerId", "threadOwnerId", "guildId", "teamId", "parentPeerId"] as const) {
    if (key === "threadOwnerId" && value[key] === null) {
      context.threadOwnerId = null;
      continue;
    }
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
    ...(ctx.ConversationRouteThreadOwnerId !== undefined
      ? { threadOwnerId: ctx.ConversationRouteThreadOwnerId }
      : {}),
    ...(channel === "discord" && spaceId ? { guildId: spaceId } : {}),
    ...((channel === "slack" || channel === "mattermost" || channel === "msteams") && spaceId
      ? { teamId: spaceId }
      : {}),
    ...(parentPeerId ? { parentPeerId } : {}),
    ...(ctx.MemberRoleIds !== undefined ? { memberRoleIds: ctx.MemberRoleIds } : {}),
  });
}

type StoredConversationRouteContext = {
  context?: ConversationRouteContext | null;
  defaultThreadOwner?: "observed" | "confirmed";
  version: 1;
  writeId: string;
  observedAt: number;
};

export function serializeStoredConversationRouteContext(
  context: ConversationRouteContext | null | undefined,
  observedAt: number,
  defaultThreadOwner?: true,
): string {
  const canonical = context == null ? context : parseConversationRouteContext(context);
  if ((context != null && !canonical) || (context === undefined && !defaultThreadOwner)) {
    throw new Error("Invalid conversation route context");
  }
  // Older v1 readers discard every peer fact if a nested ID is null.
  // Preserve whether the default came from inbound context or only a send.
  const observedDefault = canonical?.threadOwnerId === null;
  if (observedDefault) {
    delete canonical.threadOwnerId;
  }
  return JSON.stringify({
    version: 1,
    writeId: randomUUID(),
    observedAt,
    context: canonical && !Object.keys(canonical).length ? null : canonical,
    defaultThreadOwner: observedDefault ? "observed" : defaultThreadOwner ? "confirmed" : undefined,
  } satisfies StoredConversationRouteContext);
}

export function parseStoredConversationRouteContext(
  value: string | null,
  expectedObservedAt: number | null,
): StoredRouteFacts | undefined {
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
  const defaultThreadOwner = parsed.defaultThreadOwner === "confirmed" ? true : undefined;
  if (parsed.context === undefined) {
    return defaultThreadOwner ? { defaultThreadOwner } : undefined;
  }
  const context = parsed.context === null ? null : parseConversationRouteContext(parsed.context);
  if (context === undefined || context?.threadOwnerId === null) {
    return undefined;
  }
  if (parsed.defaultThreadOwner === "observed") {
    return context?.threadOwnerId
      ? undefined
      : { context: { ...context, threadOwnerId: null }, defaultThreadOwner: true };
  }
  return { context, defaultThreadOwner };
}

export function refreshStoredConversationRouteContext(
  value: string | null,
  previousObservedAt: number,
  observedAt: number,
  defaultThreadOwner?: true,
): string | null {
  const stored = parseStoredConversationRouteContext(value, previousObservedAt);
  return stored || defaultThreadOwner
    ? serializeStoredConversationRouteContext(
        stored?.context,
        observedAt,
        defaultThreadOwner ?? stored?.defaultThreadOwner,
      )
    : null;
}
