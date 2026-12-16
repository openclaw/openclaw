import {
  deliveryContextFromSession,
  sessionDeliveryOrigin,
} from "../../utils/delivery-context.read.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import { buildConversationIdentity } from "./conversation-identity.js";
import type { SessionEntry } from "./types.js";

export function directThreadTitleRef(
  route: DeliveryContext | undefined,
  nativeDirectUserId?: string,
) {
  if (route?.threadId == null) {
    return undefined;
  }
  const identity = buildConversationIdentity({
    channel: route.channel,
    accountId: route.accountId,
    kind: "direct",
    peerId: nativeDirectUserId ?? route.to,
    deliveryTarget: route.to,
    threadId: route.threadId,
  });
  return identity?.threadId ? identity.conversationRef : undefined;
}

export function sessionThreadTitleRoute(entry?: Pick<SessionEntry, "topicNameRoute" | "delivery">) {
  if (entry?.topicNameRoute) {
    return entry.topicNameRoute;
  }
  const origin = sessionDeliveryOrigin(entry);
  if (origin?.threadId == null) {
    return directThreadTitleRef(deliveryContextFromSession(entry));
  }
  return directThreadTitleRef(
    {
      channel: origin.provider,
      to: origin.to,
      accountId: origin.accountId,
      threadId: origin.threadId,
    },
    origin.nativeDirectUserId,
  );
}
