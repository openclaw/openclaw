import type {
  ChannelMessageDeferredDeliveryAdmissionContext,
  ChannelMessageDeferredDeliveryAdmissionResult,
} from "../../channels/message/types.js";
import { getLoadedChannelPluginForRead } from "../../channels/plugins/registry-loaded.js";
import { resolveOutboundChannelMessageAdapter } from "./channel-resolution.js";
import { outboundRouteBinding } from "./route-binding.js";

export async function prepareDeferredDeliveryAdmission(
  params: ChannelMessageDeferredDeliveryAdmissionContext,
  owner?: {
    agentId?: string;
    expectedRouteKey?: string;
    threadId?: string | number | null;
    replyToId?: string | null;
    assertCurrent?: () => void;
  },
): Promise<() => ChannelMessageDeferredDeliveryAdmissionResult> {
  const adapter = await resolveOutboundChannelMessageAdapter({
    channel: params.channel,
    cfg: params.cfg,
    agentId: owner?.agentId,
    allowBootstrap: true,
    assertCurrent: owner?.assertCurrent,
  });
  return () => {
    owner?.assertCurrent?.();
    let threadId = owner?.threadId ?? undefined;
    if (owner?.expectedRouteKey && threadId === undefined && owner.replyToId) {
      const thread = getLoadedChannelPluginForRead(
        params.channel,
      )?.threading?.resolveReplyTransport?.({
        cfg: params.cfg,
        accountId: params.accountId,
        to: params.to,
        threadId: owner.replyToId,
      });
      if (thread?.threadId === null && thread.replyToId === owner.replyToId) {
        threadId = owner.replyToId;
      }
    }
    if (
      owner?.expectedRouteKey !== undefined &&
      (!owner.expectedRouteKey ||
        outboundRouteBinding(params.cfg, {
          channel: params.channel,
          to: params.to,
          accountId: params.accountId ?? undefined,
          threadId,
        }) !== owner.expectedRouteKey)
    ) {
      return {
        status: "permanent_rejection",
        reason: "The sending account or destination no longer matches the original conversation.",
      };
    }
    return adapter?.durableFinal?.admitDeferredDelivery?.(params) ?? { status: "allowed" };
  };
}
