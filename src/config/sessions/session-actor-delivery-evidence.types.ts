import type { DeliveryContext } from "../../utils/delivery-context.types.js";

export type SessionActorDeliveryEvidence = {
  result?: {
    channel: string;
    target?: { id: string };
    platformMessageId?: string;
    resultCount?: number;
    verifiedContext?: DeliveryContext;
  };
};
