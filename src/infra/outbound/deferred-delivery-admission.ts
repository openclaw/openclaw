import type {
  ChannelMessageDeferredDeliveryAdmissionContext,
  ChannelMessageDeferredDeliveryAdmissionResult,
} from "../../channels/message/types.js";
import { deliveryThreadIssue } from "../../channels/plugins/thread-actions.js";
import { resolveOutboundDeliveryChannel } from "./channel-resolution.js";

export async function prepareDeferredDeliveryAdmission(
  params: ChannelMessageDeferredDeliveryAdmissionContext,
  owner?: { agentId?: string; assertCurrent?: () => void },
): Promise<
  (options?: {
    reconcile: boolean;
  }) => ChannelMessageDeferredDeliveryAdmissionResult & { replayIssue?: string }
> {
  const { plugin, adapter } = await resolveOutboundDeliveryChannel({
    channel: params.channel,
    cfg: params.cfg,
    agentId: owner?.agentId,
    allowBootstrap: true,
    assertCurrent: owner?.assertCurrent,
  });
  return (options) => {
    owner?.assertCurrent?.();
    const reason = plugin && deliveryThreadIssue(plugin, params.threadId);
    if (reason && !options?.reconcile) {
      return { status: "permanent_rejection", reason };
    }
    const result = adapter?.durableFinal?.admitDeferredDelivery?.(params) ?? {
      status: "allowed" as const,
    };
    return reason && result.status === "allowed" ? { ...result, replayIssue: reason } : result;
  };
}
