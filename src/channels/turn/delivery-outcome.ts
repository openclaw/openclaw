import type {
  OutboundDeliveryQueuePolicy,
  OutboundPayloadDeliverySuppressionReason,
} from "../../infra/outbound/deliver-types.js";
import type { MessageReceipt } from "../message/types.js";

export type ChannelDeliveryOutcome = {
  messageIds?: string[];
  failedAttachment?: string;
  deliveryCertainty?: "unknown";
  receipt?: MessageReceipt;
  threadId?: string;
  replyToId?: string;
  visibleReplySent?: boolean;
  content?: string;
};

export type ChannelDeliveryIntent = {
  id: string;
  kind: "outbound_queue";
  queuePolicy: OutboundDeliveryQueuePolicy;
};

export type ChannelDeliveryResult = ChannelDeliveryOutcome & {
  deliveryIntent?: ChannelDeliveryIntent;
  suppression?: {
    reason: OutboundPayloadDeliverySuppressionReason | "channel_transform" | "no_visible_result";
    cancelReason?: string;
    metadata?: Record<string, unknown>;
  };
  finalization?: Promise<ChannelDeliveryOutcome>;
};
