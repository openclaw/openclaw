import { channelRouteCompactKey } from "../../plugin-sdk/channel-route.js";
import {
  deliveryContextFromSession,
  sessionDeliveryOrigin,
} from "../../utils/delivery-context.read.js";
import type { SessionEntry } from "./types.js";

export function sessionThreadTitleRoute(entry?: Pick<SessionEntry, "topicNameRoute" | "delivery">) {
  if (entry?.topicNameRoute) {
    return entry.topicNameRoute;
  }
  const origin = sessionDeliveryOrigin(entry);
  return channelRouteCompactKey(
    origin?.threadId != null
      ? {
          channel: origin.provider,
          to: origin.to,
          accountId: origin.accountId,
          threadId: origin.threadId,
        }
      : deliveryContextFromSession(entry),
  );
}
