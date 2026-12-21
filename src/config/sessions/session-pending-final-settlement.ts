import { isDeepStrictEqual } from "node:util";
import { normalizeDeliveryContext } from "../../utils/delivery-context.shared.js";
import { findPendingFinalDelivery } from "./pending-final-delivery.js";
import type { SessionActorDeliveryEvidence } from "./session-actor-delivery-evidence.types.js";
import { projectSessionEntryPatch } from "./session-entry-patch-operation.js";
import type { InternalSessionEntry } from "./types.js";

type PendingFinalDelivery = NonNullable<InternalSessionEntry["pendingFinalDelivery"]>;
type PendingFinalDeliveryState = NonNullable<PendingFinalDelivery["deliveries"]>[number]["state"];

export type PendingFinalDeliverySettlementInput = {
  sessionId: string;
  intentId: string;
  deliveryId: string;
  state: PendingFinalDeliveryState;
  expectedStates?: readonly ("prepared" | "queued" | "unknown")[];
  cleanup?: {
    sessionKey: string;
    now: number;
    preserveActivity?: boolean;
  };
};

export function projectPendingFinalDeliverySettlement(
  entry: InternalSessionEntry,
  input: PendingFinalDeliverySettlementInput,
  evidence?: SessionActorDeliveryEvidence,
): {
  patch: Partial<InternalSessionEntry> | null;
  state: PendingFinalDeliveryState | "stale";
} {
  const settlement = projectPendingFinalDeliveryState(entry, input, evidence);
  if (!input.cleanup) {
    return settlement;
  }
  const settledEntry = settlement.patch ? { ...entry, ...settlement.patch } : entry;
  const cleaned = projectSessionEntryPatch({
    existing: settledEntry,
    writeBase: settledEntry,
    sessionKey: input.cleanup.sessionKey,
    preserveActivity: input.cleanup.preserveActivity,
    operation: {
      kind: "pending-final-clear",
      sessionId: input.sessionId,
      intentId: input.intentId,
      now: input.cleanup.now,
    },
  });
  return { ...settlement, patch: cleaned ?? settlement.patch };
}

function projectPendingFinalDeliveryState(
  entry: InternalSessionEntry,
  input: PendingFinalDeliverySettlementInput,
  evidence: Parameters<typeof projectPendingFinalDeliverySettlement>[2],
): ReturnType<typeof projectPendingFinalDeliverySettlement> {
  const match = findPendingFinalDelivery(entry, input);
  if (!match) {
    return { patch: null, state: "stale" };
  }
  const { pending, deliveries, index } = match;
  const current = deliveries[index]!.state;
  if (input.expectedStates && !input.expectedStates.some((expected) => expected === current)) {
    return { patch: null, state: "stale" };
  }
  const terminal =
    current === "delivered" ||
    current === "suppressed" ||
    (current === "unknown" && input.state === "unknown");
  const settled = terminal ? current : input.state;
  const result = evidence?.result;
  const platformMessageId = result?.platformMessageId?.trim();
  const context = pending.context;
  const validResult =
    result &&
    platformMessageId &&
    (result.resultCount === undefined ||
      (Number.isSafeInteger(result.resultCount) && result.resultCount > 0)) &&
    result.channel === context?.channel &&
    context?.to &&
    (!result.target || result.target.id === context.to) &&
    (!result.verifiedContext ||
      isDeepStrictEqual(
        normalizeDeliveryContext(result.verifiedContext),
        normalizeDeliveryContext(context),
      ));
  const receipt = terminal
    ? deliveries[index]!.receipt
    : settled === "delivered" && validResult
      ? { platformMessageId, resultCount: result.resultCount ?? 1 }
      : undefined;
  const updatedDeliveries = deliveries.with(index, {
    id: input.deliveryId,
    state: settled,
    ...(receipt ? { receipt } : {}),
  });
  if (settled === current) {
    return { patch: null, state: settled };
  }
  return {
    state: settled,
    patch: { pendingFinalDelivery: { ...pending, deliveries: updatedDeliveries } },
  };
}
