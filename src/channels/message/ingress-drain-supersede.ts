import {
  activeClaimKey,
  IngressAdoptionLostError,
  isPreAdoptionState,
  type ActiveHandlerState,
} from "./ingress-drain-state.js";
import type { ChannelIngressQueueClaim, ChannelIngressQueueRecord } from "./ingress-queue.types.js";

export type IngressSupersedeDecision = boolean | (() => boolean);

type SupersedeActiveStatesParams<TPayload, TMetadata> = {
  candidate: ChannelIngressQueueRecord<TPayload, TMetadata>;
  laneKey: string;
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

export async function supersedeActiveStatesIfNeeded<TPayload, TMetadata>(
  params: SupersedeActiveStatesParams<TPayload, TMetadata>,
): Promise<boolean> {
  const states = new Set(
    [...params.activeByClaim.values()].filter(
      (state) => state.laneKey === params.laneKey && isPreAdoptionState(state),
    ),
  );
  const laneOwner = params.laneOwnerByKey.get(params.laneKey);
  if (laneOwner && isPreAdoptionState(laneOwner)) {
    states.add(laneOwner);
  }

  let supersededAny = false;
  for (const pending of states) {
    const decision = await params.shouldSupersedePending?.(params.candidate, pending.claim);
    if (!(typeof decision === "function" ? decision() : decision)) {
      continue;
    }
    if (
      params.activeByClaim.get(activeClaimKey(pending.claim)) !== pending ||
      !isPreAdoptionState(pending) ||
      (pending.occupiesLane && params.laneOwnerByKey.get(params.laneKey) !== pending)
    ) {
      continue;
    }
    pending.superseded = true;
    params.clearStallTimer(pending);
    pending.abortController.abort(new IngressAdoptionLostError("superseded"));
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
