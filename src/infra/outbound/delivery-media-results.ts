import type { OutboundPayloadDeliveryOutcome } from "./deliver-types.js";
import type { DeliveryPlacementEvidence } from "./delivery-placement-evidence.types.js";

export type MediaSendResult = DeliveryPlacementEvidence | "rejected" | undefined;

export const mediaResultsByOutcome = new WeakMap<
  OutboundPayloadDeliveryOutcome,
  readonly MediaSendResult[]
>();
