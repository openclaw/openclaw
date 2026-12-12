import {
  activeClaimKey,
  isSupersedablePreAdoptionState,
  type ActiveHandlerState,
} from "./ingress-drain-state.js";
import type { ChannelIngressQueueClaim, ChannelIngressQueueRecord } from "./ingress-queue.types.js";

export type IngressSupersedeDecision = boolean | (() => boolean);

type SupersedeActiveStatesParams<TPayload, TMetadata> = {
  candidate: ChannelIngressQueueRecord<TPayload, TMetadata>;
  laneKey: string;
  orderBy?: "received" | "id";
  activeByClaim: Map<string, ActiveHandlerState<TPayload, TMetadata>>;
  laneOwnerByKey: Map<string, ActiveHandlerState<TPayload, TMetadata>>;
  shouldSupersedePending?: (
    candidate:
      | ChannelIngressQueueRecord<TPayload, TMetadata>
      | ChannelIngressQueueClaim<TPayload, TMetadata>,
    pending: ChannelIngressQueueClaim<TPayload, TMetadata>,
  ) => IngressSupersedeDecision | Promise<IngressSupersedeDecision>;
  clearStallTimer: (state: ActiveHandlerState<TPayload, TMetadata>) => void;
  completeClaim: (claim: ChannelIngressQueueClaim<TPayload, TMetadata>) => Promise<void>;
  formatError: (error: unknown) => string;
  log: (message: string) => void;
};

/** Supersede every accepted pre-adoption claim on one lane, including released deferrals. */
export async function supersedeActiveStatesIfNeeded<TPayload, TMetadata>(
  params: SupersedeActiveStatesParams<TPayload, TMetadata>,
): Promise<boolean> {
  const states = new Set(
    [...params.activeByClaim.values()].filter(
      (state) => state.laneKey === params.laneKey && isSupersedablePreAdoptionState(state),
    ),
  );
  const laneOwner = params.laneOwnerByKey.get(params.laneKey);
  if (laneOwner && isSupersedablePreAdoptionState(laneOwner)) {
    states.add(laneOwner);
  }

  let supersededAny = false;
  for (const pending of states) {
    if (
      params.orderBy === "id" &&
      Buffer.compare(Buffer.from(params.candidate.id), Buffer.from(pending.claim.id)) < 0
    ) {
      continue;
    }
    const decision = await params.shouldSupersedePending?.(params.candidate, pending.claim);
    // Async policy can expire before the drain resumes; check it at the effect boundary.
    if (!(typeof decision === "function" ? decision() : decision)) {
      continue;
    }
    // Revalidate after the async predicate so a late true cannot kill adopted or replaced work.
    if (
      params.activeByClaim.get(activeClaimKey(pending.claim)) !== pending ||
      !isSupersedablePreAdoptionState(pending) ||
      (pending.occupiesLane && params.laneOwnerByKey.get(params.laneKey) !== pending)
    ) {
      continue;
    }
    pending.superseded = true;
    params.clearStallTimer(pending);
    pending.abortController.abort(new Error("ingress-superseded"));
    try {
      await pending.settleOnce(() => params.completeClaim(pending.claim));
    } catch (error) {
      params.log(
        `ingress drain: failed to tombstone superseded event ${pending.eventId}: ${params.formatError(error)}`,
      );
    }
    supersededAny = true;
  }
  return supersededAny && !params.laneOwnerByKey.has(params.laneKey);
}
