import type {
  ChannelMessageDeferredDeliveryAdmissionContext,
  ChannelMessageDeferredDeliveryAdmissionResult,
} from "../../channels/message/types.js";
import { resolveOutboundChannelMessageAdapter } from "./channel-resolution.js";
import { outboundRouteBinding } from "./route-binding.js";

export async function prepareDeferredDeliveryAdmission(
  params: ChannelMessageDeferredDeliveryAdmissionContext,
  owner?: {
    agentId?: string;
    expectedRouteKey?: string;
    threadId?: string | number | null;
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
    if (
      owner?.expectedRouteKey !== undefined &&
      (!owner.expectedRouteKey ||
        outboundRouteBinding(params.cfg, {
          channel: params.channel,
          to: params.to,
          accountId: params.accountId ?? undefined,
          threadId: owner.threadId ?? undefined,
        }) !== owner.expectedRouteKey)
    ) {
      return {
        status: "permanent_rejection",
        reason: "The original sending account or destination changed before delivery.",
      };
    }
    return adapter?.durableFinal?.admitDeferredDelivery?.(params) ?? { status: "allowed" };
  };
}
