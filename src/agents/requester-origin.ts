import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeChatType, type ChatType } from "../channels/chat-type.js";
import { normalizeAccountId, normalizeOptionalAccountId } from "../routing/account-id.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../utils/message-channel-constants.js";
import { normalizeMessageChannel } from "../utils/message-channel-core.js";

export type RequesterOrigin = Readonly<{
  sessionKey: string;
  operatorProfileId?: string;
  delegatedCreatorProfileId?: string | null;
  messageProvider?: string | null;
  accountId?: string | null;
  chatType?: ChatType;
  conversationId?: string | null;
  asker?: RequesterOrigin;
  messageThreadId?: string | number | null;
  groupId?: string | null;
  groupParentId?: string | null;
  groupChannel?: string | null;
  groupSpace?: string | null;
  senderId?: string | null;
  senderAliases?: readonly string[];
  senderName?: string | null;
  senderUsername?: string | null;
  senderE164?: string | null;
}>;

type RequesterSenderKey = Extract<keyof RequesterOrigin, `sender${string}`>;

/**
 * Spread to remove a requester's sender identity. It lists every sender fact, aliases included,
 * so a sender-free requester cannot still match a sender-keyed tool policy.
 */
export const NO_REQUESTER_SENDER = {
  senderId: undefined,
  senderAliases: undefined,
  senderName: undefined,
  senderUsername: undefined,
  senderE164: undefined,
} as const satisfies { readonly [K in RequesterSenderKey]-?: undefined };

export function hasRequesterSender(origin: RequesterOrigin | undefined): boolean {
  return (
    origin !== undefined &&
    Object.keys(NO_REQUESTER_SENDER).some((key) => Reflect.get(origin, key) !== undefined)
  );
}

type RequesterOriginCaptureInput = Omit<Partial<RequesterOrigin>, "accountId" | "chatType"> & {
  requesterOrigin?: RequesterOrigin;
  agentAccountId?: string | null;
  messageChannel?: string | null;
  chatType?: string;
};

export const appMessageSender = (sender?: { id: string; name?: string | null }) => ({
  messageProvider: INTERNAL_MESSAGE_CHANNEL,
  chatType: "direct" as const,
  senderId: sender?.id,
  senderName: sender?.name ?? undefined,
});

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
    operatorProfileId: facts.operatorProfileId,
    delegatedCreatorProfileId: facts.delegatedCreatorProfileId,
    messageProvider: normalizeMessageChannel(
      source ? source.messageProvider : (params.messageProvider ?? params.messageChannel),
    ),
    accountId: normalizeOptionalAccountId(source ? source.accountId : params.agentAccountId),
    chatType: normalizeChatType(facts.chatType),
    conversationId: facts.conversationId?.trim() || undefined,
    asker: source?.asker,
    messageThreadId: facts.messageThreadId,
    groupId: facts.groupId,
    groupParentId: facts.groupParentId,
    groupChannel: facts.groupChannel,
    groupSpace: facts.groupSpace,
    senderId: facts.senderId,
    senderAliases: facts.senderAliases?.length ? facts.senderAliases : undefined,
    senderName: facts.senderName,
    senderUsername: facts.senderUsername,
    senderE164: facts.senderE164,
  };
  for (const [key, value] of Object.entries(origin)) {
    if (value === undefined) {
      Reflect.deleteProperty(origin, key);
    }
  }
  return Object.freeze(origin);
}

export function requesterCreatorProfileId(origin: RequesterOrigin | undefined): string | undefined {
  return origin?.delegatedCreatorProfileId !== undefined
    ? (origin.delegatedCreatorProfileId ?? undefined)
    : origin?.operatorProfileId;
}

export function hasSameRequesterOrigin(left: RequesterOrigin, right: RequesterOrigin): boolean {
  const principal = resolveRequesterPrincipalKey({ requesterOrigin: left });
  return (
    principal !== undefined &&
    principal === resolveRequesterPrincipalKey({ requesterOrigin: right })
  );
}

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
  if (record.operatorProfileId !== undefined && typeof record.operatorProfileId !== "string") {
    return undefined;
  }
  facts.operatorProfileId = record.operatorProfileId;
  if (record.asker !== undefined && !(facts.asker = decodeRequesterOrigin(record.asker))) {
    return undefined;
  }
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
    "groupParentId",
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
  const aliases = record.senderAliases;
  if (
    aliases !== undefined &&
    !(Array.isArray(aliases) && aliases.every((alias) => typeof alias === "string"))
  ) {
    return undefined;
  }
  facts.senderAliases = aliases;
  return captureRequesterOrigin({ requesterOrigin: facts });
}
