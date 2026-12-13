import type { DeliveryContext } from "../../utils/delivery-context.types.js";

export type PendingFinalDeliveryState = {
  createdAt: number;
  context?: DeliveryContext;
  intentId?: string;
  /** Original admitted source; survives claim cleanup before the queued final settles. */
  sourceRunId?: string;
  deliveries?: Array<{
    id: string;
    state: "prepared" | "queued" | "delivered" | "suppressed" | "unknown";
    /** Same-route identified evidence for the complete logical member, not just its last send. */
    receipt?: { platformMessageId: string; resultCount: number };
  }>;
} & ({ kind: "replayable"; text: string } | { kind: "transport-only" });

/**
 * @deprecated Older versions stored a pending unconfirmed-delivery notice here.
 * It is no longer created, read or sent; stored values are dropped on write.
 * Kept only so plugin code that names the field still type-checks.
 */
export type PendingDeliveryNoticeState = {
  createdAt: number;
  context: DeliveryContext;
  intentId: string;
  state: "owed" | "unresolved" | "acknowledged";
};
