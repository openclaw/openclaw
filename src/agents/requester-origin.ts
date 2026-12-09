import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeChatType, type ChatType } from "../channels/chat-type.js";
import { normalizeAccountId, normalizeOptionalAccountId } from "../routing/account-id.js";
import { normalizeMessageChannel } from "../utils/message-channel-core.js";

/** Verified conversation selectors. These may only narrow current tool policy. */
export type ConversationRestrictionFacts = Readonly<{
  messageProvider: string;
  accountId?: string;
  groupId: string;
  groupChannel?: string;
  groupSpace?: string;
  groupIsThread?: boolean;
  parentGroupId?: string;
  parentGroupChannel?: string;
}>;

/** Strict private persistence/ingress shape; there are deliberately no principal fields. */
export function decodeConversationRestrictionFacts(
  value: unknown,
): readonly ConversationRestrictionFacts[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value) || value.length > 16) {
    throw new Error("Invalid conversation restrictions");
  }
  const allowed = new Set([
    "messageProvider",
    "accountId",
    "groupId",
    "groupChannel",
    "groupSpace",
    "groupIsThread",
    "parentGroupId",
    "parentGroupChannel",
  ]);
  return Object.freeze(
    value.map((entry) => {
      if (!isRecord(entry) || Object.keys(entry).some((key) => !allowed.has(key))) {
        throw new Error("Invalid conversation restriction fields");
      }
      for (const [key, field] of Object.entries(entry)) {
        if (key === "groupIsThread") {
          if (typeof field !== "boolean") {
            throw new Error("Invalid conversation thread restriction");
          }
        } else if (typeof field !== "string" || !field.trim() || field.length > 1024) {
          throw new Error("Invalid conversation restriction selector");
        }
      }
      if (typeof entry.messageProvider !== "string" || typeof entry.groupId !== "string") {
        throw new Error("Conversation restriction requires its channel and group");
      }
      const messageProvider = normalizeMessageChannel(entry.messageProvider);
      if (!messageProvider) {
        throw new Error("Conversation restriction channel is unavailable");
      }
      return Object.freeze({
        messageProvider,
        groupId: entry.groupId,
        ...(typeof entry.accountId === "string" ? { accountId: entry.accountId } : {}),
        ...(typeof entry.groupChannel === "string" ? { groupChannel: entry.groupChannel } : {}),
        ...(typeof entry.groupSpace === "string" ? { groupSpace: entry.groupSpace } : {}),
        ...(typeof entry.groupIsThread === "boolean" ? { groupIsThread: entry.groupIsThread } : {}),
        ...(typeof entry.parentGroupId === "string" ? { parentGroupId: entry.parentGroupId } : {}),
        ...(typeof entry.parentGroupChannel === "string"
          ? { parentGroupChannel: entry.parentGroupChannel }
          : {}),
      });
    }),
  );
}

export function mergeConversationRestrictionFacts(
  ...sources: Array<readonly ConversationRestrictionFacts[] | undefined>
): readonly ConversationRestrictionFacts[] | undefined {
  const entries = new Map(
    sources.flatMap((source) => source ?? []).map((entry) => [JSON.stringify(entry), entry]),
  );
  return entries.size ? decodeConversationRestrictionFacts([...entries.values()]) : undefined;
}

/** Host-captured requester facts, independent of execution authority and agent grants. */
export type RequesterOrigin = Readonly<{
  sessionKey: string;
  conversationRestrictions?: readonly ConversationRestrictionFacts[];
  operatorProfileId?: string;
  /** Causal human retained across a selected-user delegation; null means no human origin. */
  delegatedCreatorProfileId?: string | null;
  messageProvider?: string | null;
  accountId?: string | null;
  chatType?: ChatType;
  conversationId?: string | null;
  messageThreadId?: string | number | null;
  groupId?: string | null;
  groupChannel?: string | null;
  groupSpace?: string | null;
  senderId?: string | null;
  senderName?: string | null;
  senderUsername?: string | null;
  senderE164?: string | null;
}>;

type RequesterOriginCaptureInput = Omit<Partial<RequesterOrigin>, "accountId" | "chatType"> & {
  requesterOrigin?: RequesterOrigin;
  agentAccountId?: string | null;
  messageChannel?: string | null;
  chatType?: string;
};

type RequesterPrincipalFacts = {
  requesterOrigin?: RequesterOrigin;
  operatorAuthority?: { readonly profileId: string };
  operatorProfileId?: string;
  messageProvider?: string | null;
  messageChannel?: string | null;
  accountId?: string | null;
  agentAccountId?: string | null;
  senderId?: string | null;
  senderE164?: string | null;
};

/** Names the authenticated human, never a display label or execution session. */
export function resolveRequesterPrincipalKey(params: RequesterPrincipalFacts): string | undefined {
  const origin = params.requesterOrigin;
  const profileId = origin
    ? origin.operatorProfileId
    : (params.operatorAuthority?.profileId ?? params.operatorProfileId);
  if (profileId?.trim()) {
    return JSON.stringify(["operator", profileId.trim()]);
  }
  const channel = normalizeMessageChannel(
    origin ? origin.messageProvider : (params.messageProvider ?? params.messageChannel),
  );
  const facts = origin ?? params;
  const senderId =
    facts.senderId?.trim() ||
    (channel && ["whatsapp", "signal", "imessage"].includes(channel)
      ? facts.senderE164?.trim()
      : undefined);
  if (!channel || !senderId) {
    return undefined;
  }
  return JSON.stringify([
    channel,
    normalizeAccountId(origin ? origin.accountId : (params.accountId ?? params.agentAccountId)),
    senderId,
  ]);
}

/** Capture once at preparation; inherited facts never fall back to the receiver's route. */
export function captureRequesterOrigin(
  params: RequesterOriginCaptureInput,
): RequesterOrigin | undefined {
  const source = params.requesterOrigin;
  const sessionKey = source?.sessionKey ?? params.sessionKey?.trim();
  if (!sessionKey) {
    return undefined;
  }
  const facts = source ?? params;
  const origin: RequesterOrigin = {
    sessionKey,
    conversationRestrictions: facts.conversationRestrictions,
    operatorProfileId: facts.operatorProfileId,
    delegatedCreatorProfileId: facts.delegatedCreatorProfileId,
    messageProvider: normalizeMessageChannel(
      source ? source.messageProvider : (params.messageProvider ?? params.messageChannel),
    ),
    accountId: normalizeOptionalAccountId(source ? source.accountId : params.agentAccountId),
    chatType: normalizeChatType(facts.chatType),
    conversationId: facts.conversationId?.trim() || undefined,
    messageThreadId: facts.messageThreadId,
    groupId: facts.groupId,
    groupChannel: facts.groupChannel,
    groupSpace: facts.groupSpace,
    senderId: facts.senderId,
    senderName: facts.senderName,
    senderUsername: facts.senderUsername,
    senderE164: facts.senderE164,
  };
  // JSON persistence drops undefined keys; replay must capture the same envelope.
  for (const [key, value] of Object.entries(origin)) {
    if (value === undefined) {
      Reflect.deleteProperty(origin, key);
    }
  }
  return Object.freeze(origin);
}

/** Attribution only: selecting another participant does not make that person the initiator. */
export function requesterCreatorProfileId(origin: RequesterOrigin | undefined): string | undefined {
  return origin?.delegatedCreatorProfileId !== undefined
    ? (origin.delegatedCreatorProfileId ?? undefined)
    : origin?.operatorProfileId;
}

/** Compare authenticated requester identity; captured context and display facts are not identity. */
export function hasSameRequesterOrigin(left: RequesterOrigin, right: RequesterOrigin): boolean {
  const principal = resolveRequesterPrincipalKey({ requesterOrigin: left });
  return (
    principal !== undefined &&
    principal === resolveRequesterPrincipalKey({ requesterOrigin: right })
  );
}

/** Decode only protected host metadata; this validates shape, not authentication. */
export function decodeRequesterOrigin(value: unknown): RequesterOrigin | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const record = value;
  if (typeof record.sessionKey !== "string" || !record.sessionKey.trim()) {
    return undefined;
  }
  const facts: { -readonly [K in keyof RequesterOrigin]: RequesterOrigin[K] } = {
    sessionKey: record.sessionKey,
  };
  try {
    facts.conversationRestrictions = decodeConversationRestrictionFacts(
      record.conversationRestrictions,
    );
  } catch {
    return undefined;
  }
  if (record.operatorProfileId !== undefined && typeof record.operatorProfileId !== "string") {
    return undefined;
  }
  facts.operatorProfileId = record.operatorProfileId;
  if (
    record.delegatedCreatorProfileId !== undefined &&
    record.delegatedCreatorProfileId !== null &&
    typeof record.delegatedCreatorProfileId !== "string"
  ) {
    return undefined;
  }
  facts.delegatedCreatorProfileId = record.delegatedCreatorProfileId;
  if (record.chatType !== undefined) {
    if (typeof record.chatType !== "string") {
      return undefined;
    }
    const chatType = normalizeChatType(record.chatType);
    if (!chatType) {
      return undefined;
    }
    facts.chatType = chatType;
  }
  for (const key of [
    "messageProvider",
    "accountId",
    "conversationId",
    "groupId",
    "groupChannel",
    "groupSpace",
    "senderId",
    "senderName",
    "senderUsername",
    "senderE164",
  ] as const) {
    const entry = record[key];
    if (entry !== undefined && entry !== null && typeof entry !== "string") {
      return undefined;
    }
    facts[key] = entry;
  }
  const thread = record.messageThreadId;
  if (
    thread !== undefined &&
    thread !== null &&
    typeof thread !== "string" &&
    !(typeof thread === "number" && Number.isSafeInteger(thread))
  ) {
    return undefined;
  }
  facts.messageThreadId = thread;
  return captureRequesterOrigin({ requesterOrigin: facts });
}
