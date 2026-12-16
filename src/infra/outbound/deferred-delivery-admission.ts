import type {
  ChannelMessageDeferredDeliveryAdmissionContext,
  ChannelMessageDeferredDeliveryAdmissionResult,
} from "../../channels/message/types.js";
import { deliveryThreadIssue } from "../../channels/plugins/thread-actions.js";
import { resolveOutboundDeliveryChannel } from "./channel-resolution.js";

export async function prepareDeferredDeliveryAdmission(
  params: ChannelMessageDeferredDeliveryAdmissionContext,
  owner?: { agentId?: string; assertCurrent?: () => void },
): Promise<() => ChannelMessageDeferredDeliveryAdmissionResult> {
  const { plugin, adapter } = await resolveOutboundDeliveryChannel({
    channel: params.channel,
    cfg: params.cfg,
    agentId: owner?.agentId,
    allowBootstrap: true,
    assertCurrent: owner?.assertCurrent,
  });
  return () => {
    owner?.assertCurrent?.();
    const reason = plugin && deliveryThreadIssue(plugin, params.threadId);
    if (reason) {
      return { status: "permanent_rejection", reason };
    }
    return adapter?.durableFinal?.admitDeferredDelivery?.(params) ?? { status: "allowed" };
  };
}
