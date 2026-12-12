import type { OutboundPayloadDeliveryOutcome } from "./deliver-types.js";
import type { DeliveryPlacementEvidence } from "./delivery-placement-evidence.types.js";

export type MediaSendResult = DeliveryPlacementEvidence | "rejected" | undefined;

export type RoutedDeliveryEvidence = {
  placement: DeliveryPlacementEvidence;
  media?: readonly MediaSendResult[];
  files?: readonly string[];
  textOnly?: boolean;
  caption?: "missing" | "rejected";
};

export const mediaResultsByOutcome = new WeakMap<
  OutboundPayloadDeliveryOutcome,
  RoutedDeliveryEvidence
>();
