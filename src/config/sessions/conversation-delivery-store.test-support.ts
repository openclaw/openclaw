import { buildConversationRef } from "../../routing/conversation-ref.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import { buildConversationIdentity } from "./conversation-identity.js";
import {
  recordInboundSessionMeta,
  updateSessionLastRouteInScope,
} from "./session-accessor.sqlite-entry.js";
import type { SessionEntry } from "./types.js";

export function importedForumThread(threadOwnerId?: string | null) {
  const groupId = "-1007:topic:82";
  const sessionKey = `agent:main:telegram:group:${groupId}`;
  const to = `telegram:${groupId}`;
  const from = `telegram:group:${groupId}`;
  const identity = buildConversationIdentity({
    channel: "telegram",
    accountId: "work",
    kind: "group",
    peerId: from,
    deliveryTarget: to,
    threadId: 82,
    label: "Build history",
    metadata: { threadSource: "imported", ...(threadOwnerId ? { threadOwnerId } : {}) },
  })!;
  // Mirror the first outbound send. No inbound update supplied a topic title.
  const route = {
    channel: "telegram",
    accountId: "work",
    to,
    threadId: 82,
    threadOwnerId,
    ctx: {
      From: from,
      To: to,
      SessionKey: sessionKey,
      AccountId: "work",
      ChatType: "group",
      Provider: "telegram",
      Surface: "telegram",
      MessageThreadId: 82,
      OriginatingChannel: "telegram",
      OriginatingTo: to,
      NativeChannelId: groupId,
    },
  } as const;
  return { identity, sessionKey, route };
}

export async function recordForumMessage(
  session: { storePath: string; sessionKey: string },
  subject: string,
  topicName?: string,
) {
  const { route } = importedForumThread();
  const ctx = { ...route.ctx, IsForum: true, GroupSubject: subject, TopicName: topicName };
  await recordInboundSessionMeta({
    storePath: session.storePath,
    sessionKey: session.sessionKey,
    ctx,
  });
  return await updateSessionLastRouteInScope(session, { ...route, ctx });
}

export const conversationRef = buildConversationRef({
  channel: "reef",
  accountId: "default",
  kind: "direct",
  peerId: "peer-agent",
});
export function conversationEntry(sessionId: string, updatedAt: number): SessionEntry {
  return {
    sessionId,
    updatedAt,
    chatType: "direct",
    delivery: normalizeSessionDeliveryState({
      context: { channel: "reef", accountId: "default", to: "reef:peer-agent" },
      origin: { provider: "reef", accountId: "default", nativeDirectUserId: "peer-agent" },
    }),
  };
}
