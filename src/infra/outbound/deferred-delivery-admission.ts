import type {
  ChannelMessageDeferredDeliveryAdmissionContext,
  ChannelMessageDeferredDeliveryAdmissionResult,
} from "../../channels/message/types.js";
import { resolveOutboundChannelMessageAdapter } from "./channel-resolution.js";
import type { DeliverOutboundPayloadsParams } from "./deliver-contracts.js";

export async function prepareDeferredDeliveryAdmission(
  params: ChannelMessageDeferredDeliveryAdmissionContext,
  owner?: { agentId?: string; assertCurrent?: () => void },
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
    return adapter?.durableFinal?.admitDeferredDelivery?.(params) ?? { status: "allowed" };
  };
}

export async function admitLiveOutboundDelivery(
  params: DeliverOutboundPayloadsParams,
  assertCurrent: () => void,
): Promise<ChannelMessageDeferredDeliveryAdmissionResult> {
  const admission = await prepareDeferredDeliveryAdmission(
    {
      cfg: params.cfg,
      channel: params.channel,
      to: params.to,
      accountId: params.accountId,
      threadId: params.threadId,
      phase: "live",
    },
    { agentId: params.session?.agentId, assertCurrent },
  );
  return admission();
}
