import type { ChannelRouteTargetInput } from "../plugin-sdk/channel-route.js";

export type DeliveryContext = Pick<
  ChannelRouteTargetInput,
  "accountId" | "channel" | "threadId" | "to"
> & {
  channel?: string;
  to?: string;
  accountId?: string;
  threadId?: string | number;
  deliveryIntent?: {
    id: string;
    kind: "outbound_queue";
    queuePolicy?: "required" | "best_effort";
  };
};

type PartRoute = DeliveryContext | "rejected" | undefined;

export type FinalDelivery =
  | { status: "rejected" }
  | {
      status: "confirmed" | "pending";
      route: PartRoute;
      mediaRoutes?: readonly PartRoute[];
      captionRemainder?: string;
      pendingCaptionData?: Record<string, unknown>;
      captionRanges?: readonly (readonly [start: number, end: number])[];
    };
