import type { ChannelRouteTargetInput } from "../plugin-sdk/channel-route.js";

/** Canonical channel delivery target shared by sessions, cron, tasks, and plugins. */
export type DeliveryContext = Pick<
  ChannelRouteTargetInput,
  "accountId" | "channel" | "threadId" | "to"
> & {
  /** Channel/plugin id that owns the delivery target. */
  channel?: string;
  /** Channel-local destination id, preserved with channel-specific casing. */
  to?: string;
  /** Optional channel account/workspace id. */
  accountId?: string;
  /** Optional thread/topic id nested under `to`. */
  threadId?: string | number;
  /** Optional queued-delivery intent associated with this context. */
  deliveryIntent?: {
    /** Stable queue/work item id. */
    id: string;
    /** Intent family; currently scoped to outbound queue delivery. */
    kind: "outbound_queue";
    /** Whether queueing is mandatory or best-effort for this delivery. */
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
    };
