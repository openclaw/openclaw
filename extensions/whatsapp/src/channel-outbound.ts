import { createChannelMessageAdapterFromOutbound } from "openclaw/plugin-sdk/channel-outbound";
import type { ChannelOutboundAdapter } from "openclaw/plugin-sdk/channel-send-result";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import { whatsappOutboundBase } from "./outbound-base.js";
import { normalizeWhatsAppPayloadTextPreservingIndentation } from "./outbound-media-contract.js";

const loadWhatsAppApprovalReactionsModule = createLazyRuntimeModule(
  () => import("./approval-reactions.js"),
);

export const whatsappChannelOutbound = {
  ...whatsappOutboundBase,
  sendTextOnlyErrorPayloads: true,
  renderPresentation: async (
    params: Parameters<NonNullable<ChannelOutboundAdapter["renderPresentation"]>>[0],
  ) => {
    return (await loadWhatsAppApprovalReactionsModule()).prepareWhatsAppApprovalPayloadForDelivery({
      payload: params.payload,
      presentation: params.presentation,
    });
  },
  afterDeliverPayload: async (
    params: Parameters<NonNullable<ChannelOutboundAdapter["afterDeliverPayload"]>>[0],
  ): Promise<void> => {
    await (
      await loadWhatsAppApprovalReactionsModule()
    ).registerWhatsAppApprovalReactionTargetForDeliveredPayload(params);
  },
  normalizePayload: ({ payload }: { payload: { text?: string } }) => ({
    ...payload,
    text: normalizeWhatsAppPayloadTextPreservingIndentation(payload.text),
  }),
};

export const whatsappMessageAdapter = createChannelMessageAdapterFromOutbound({
  id: "whatsapp",
  outbound: {
    deliveryCapabilities: whatsappChannelOutbound.deliveryCapabilities,
    sendText: whatsappChannelOutbound.sendText,
  },
});
