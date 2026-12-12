import type { OutboundDeliveryResult, OutboundPayloadDeliveryOutcome } from "./deliver-types.js";

export type MediaSendResult = readonly OutboundDeliveryResult[] | "rejected" | undefined;

export const mediaResultsByOutcome = new WeakMap<
  OutboundPayloadDeliveryOutcome,
  readonly MediaSendResult[]
>();
