import type { SessionEntry } from "../../config/sessions/types.js";
import {
  deliveryContextFromSession,
  sessionDeliveryOrigin,
  sessionDeliveryRoute,
} from "../../utils/delivery-context.read.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import { resolveSessionDefaultAccountId } from "./session-conversation-binding.js";
import { resolveSessionDeliveryRoute } from "./session-delivery.js";
import type { InitSessionStateParams } from "./session-initialization-admission.js";
import { withoutThreadDelivery } from "./session-route-reset.js";

export function resolveInitialSessionDelivery({
  cfg,
  ctx,
  sessionKey,
  isSystemEvent,
  isThread,
  isInterSession,
  pinnedMainDmRoute,
  baseEntry,
  entry,
}: Pick<InitSessionStateParams, "ctx" | "cfg"> & {
  sessionKey: string;
  isSystemEvent: boolean;
  isThread: boolean;
  isInterSession: boolean;
  pinnedMainDmRoute: boolean;
  baseEntry: SessionEntry | undefined;
  entry: SessionEntry | undefined;
}) {
  const originatingChannelRaw = ctx.OriginatingChannel as string | undefined;

  // Automated turns must not replace the conversation's external delivery route.
  const keepDeliveryRoute = isSystemEvent || pinnedMainDmRoute;
  const deliverySource = pinnedMainDmRoute ? (baseEntry ?? entry) : baseEntry;
  let deliveryContext = deliveryContextFromSession(deliverySource);
  const baseDeliveryOrigin = sessionDeliveryOrigin(deliverySource);
  if (!keepDeliveryRoute) {
    const { channel, to } = resolveSessionDeliveryRoute({
      originatingChannelRaw,
      originatingToRaw: ctx.OriginatingTo,
      toRaw: ctx.To,
      persistedLastTo: deliveryContext?.to,
      persistedLastChannel: deliveryContext?.channel,
      sessionKey,
      isInterSession,
    });
    // Internal turns retain the external thread; external non-thread turns clear stale routing.
    const preservePersistedThread = isThread || isInternalMessageChannel(originatingChannelRaw);
    deliveryContext = {
      channel,
      to,
      accountId: resolveSessionDefaultAccountId({
        cfg,
        channelRaw: channel,
        accountIdRaw: ctx.AccountId,
        persistedLastAccountId: deliveryContext?.accountId,
      }),
      threadId:
        ctx.MessageThreadId ??
        ctx.TransportThreadId ??
        (preservePersistedThread ? deliveryContext?.threadId : undefined),
    };
  }
  return isSystemEvent && !isThread
    ? withoutThreadDelivery(baseEntry)
    : normalizeSessionDeliveryState({
        route: keepDeliveryRoute ? sessionDeliveryRoute(deliverySource) : undefined,
        context: deliveryContext,
        origin: baseDeliveryOrigin,
      });
}
