import { getAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import { hasAgentRunContextExecutionOwner } from "../../infra/agent-run-registry.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { emitSessionLifecycleEvent } from "../../sessions/session-lifecycle-events.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { placementAuthorityOwnerFor } from "./placement-authority-owner.js";
import { preparePlacementProjectionPublication } from "./placement-read-publication.js";
import {
  isCurrentPlacementTurnClaim,
  normalizeIdentity,
  required,
  type WorkerSessionPlacementRecord,
  type WorkerSessionTurnClaim,
  type WorkerTurnClaimInput,
} from "./placement-record.js";
import {
  projectLocalPlacementTurnClaim,
  stagePlacementTurnClaimWorkerPublication,
} from "./placement-turn-authority.js";
import type { PlacementAuthorityOwner } from "./placement-turn-authority.types.js";
import { prepareWorkerTurnClaimClosed } from "./placement-turn-claim-events.js";
import { ActiveTurnClaimError } from "./placement-turn-claims.js";
import { SessionWorkspaceReservationBusyError } from "./placement-workspace-reservation.kernel.js";

const log = createSubsystemLogger("gateway/placement");

type LocalPlacementContext = ReturnType<typeof captureOpenClawStateWorkerContext>;

/**
 * Who took a plain-local claim. Plain-local claims live only in this process, so
 * their holder is either a run of the current Gateway lifecycle or nobody.
 */
type LocalClaimHolder = {
  claimId: string;
  runId: string;
  lifecycleGeneration: string;
  runTracked: boolean;
};

const localClaimHolders = new WeakMap<PlacementAuthorityOwner, Map<string, LocalClaimHolder>>();

function holdersFor(owner: PlacementAuthorityOwner) {
  let holders = localClaimHolders.get(owner);
  if (!holders) {
    holders = new Map();
    localClaimHolders.set(owner, holders);
  }
  return holders;
}

/**
 * A holder is gone when its Gateway lifecycle was retired, or when its run was
 * registered as executing and the run registry no longer has an owner for it.
 * A holder without a registered run can only be proven gone by its lifecycle.
 */
function isLocalClaimHolderGone(holder: LocalClaimHolder | undefined): boolean {
  if (!holder) {
    return false;
  }
  if (holder.lifecycleGeneration !== getAgentEventLifecycleGeneration()) {
    return true;
  }
  if (hasAgentRunContextExecutionOwner(holder.runId)) {
    holder.runTracked = true;
    return false;
  }
  return holder.runTracked;
}

function publishLocalPlacement(
  context: LocalPlacementContext,
  placement: WorkerSessionPlacementRecord,
) {
  const projection = projectLocalPlacementTurnClaim(context.admission.identity, placement);
  const notification = projection
    ? preparePlacementProjectionPublication(context.admission.identity, projection)
    : undefined;
  stagePlacementTurnClaimWorkerPublication(
    context.admission.identity,
    placement,
    undefined,
    placement.state,
    placement,
    projection ? { projection, conflictSessionIds: new Set() } : undefined,
    undefined,
    true,
  ).commit();
  const change = { agentId: placement.agentId, sessionKey: placement.sessionKey };
  try {
    notification?.publish(change);
    sessionChanges.emit(change);
  } finally {
    notification?.release();
  }
}

/** Releases the current plain-local claim of a session when its holder is gone. */
function releaseGoneLocalClaim(
  runtime: { path: string; now?: () => number },
  context: LocalPlacementContext,
  owner: PlacementAuthorityOwner,
  sessionId: string,
): WorkerSessionPlacementRecord | undefined {
  const current = owner.placements.get(sessionId)?.placement;
  const turnClaim = current?.turnClaim;
  if (
    !current ||
    !turnClaim ||
    turnClaim.owner !== "local" ||
    turnClaim.ownerEpoch !== null ||
    !owner.localClaimSessions.has(sessionId) ||
    owner.localAdmissionReservations.has(sessionId)
  ) {
    return undefined;
  }
  const holders = holdersFor(owner);
  const holder = holders.get(sessionId);
  if (
    !holder ||
    holder.claimId !== turnClaim.claimId ||
    holder.runId !== turnClaim.runId ||
    !isLocalClaimHolderGone(holder)
  ) {
    return undefined;
  }
  const claim: WorkerSessionTurnClaim = {
    sessionId,
    claimId: turnClaim.claimId,
    runId: turnClaim.runId,
    owner: { kind: "local" },
    placementGeneration: turnClaim.generation,
  };
  const close = prepareWorkerTurnClaimClosed(runtime.path, claim);
  const placement = { ...current, turnClaim: null, updatedAtMs: (runtime.now ?? Date.now)() };
  holders.delete(sessionId);
  publishLocalPlacement(context, placement);
  close();
  log.warn("Released a local turn claim whose run is gone", {
    sessionId,
    runId: turnClaim.runId,
    reason:
      holder.lifecycleGeneration === getAgentEventLifecycleGeneration()
        ? "run-ended"
        : "gateway-lifecycle-retired",
  });
  emitSessionLifecycleEvent({
    sessionKey: placement.sessionKey,
    agentId: placement.agentId,
    reason: "placement",
    scope: "runtime",
  });
  return placement;
}

/** Startup sweep: drops plain-local claims whose holders did not survive into this lifecycle. */
export function releaseGoneLocalPlacementTurnClaims(runtime: {
  path: string;
  now?: () => number;
}): number {
  const context = captureOpenClawStateWorkerContext({ path: runtime.path });
  const owner = placementAuthorityOwnerFor(context.admission.identity);
  let released = 0;
  for (const sessionId of owner.localClaimSessions) {
    if (releaseGoneLocalClaim(runtime, context, owner, sessionId)) {
      released += 1;
    }
  }
  return released;
}

export function createLocalPlacementTurnOps(
  runtime: { path: string; now?: () => number },
  read: (sessionId: string) => Promise<WorkerSessionPlacementRecord | undefined>,
) {
  const context = captureOpenClawStateWorkerContext({ path: runtime.path });
  const owner = placementAuthorityOwnerFor(context.admission.identity);
  const now = runtime.now ?? Date.now;
  const publish = (placement: WorkerSessionPlacementRecord) =>
    publishLocalPlacement(context, placement);
  return {
    async claimTurn(
      input: WorkerTurnClaimInput,
      assertCurrent?: () => void,
    ): Promise<WorkerSessionTurnClaim> {
      const identity = normalizeIdentity(input);
      const claimId = required(input.claimId, "turn claim id");
      const runId = required(input.runId, "turn claim run id");
      if (!owner.placements.has(identity.sessionId)) {
        await read(identity.sessionId);
      }
      context.admission.assertCurrent();
      assertCurrent?.();
      if (owner.localAdmissionReservations.has(identity.sessionId)) {
        throw new SessionWorkspaceReservationBusyError("The session workspace is busy.");
      }
      let current = owner.placements.get(identity.sessionId)?.placement;
      if (
        current &&
        (current.agentId !== identity.agentId || current.sessionKey !== identity.sessionKey)
      ) {
        throw new Error(`Worker session placement identity changed for ${identity.sessionId}`);
      }
      const reentrant = (placement: WorkerSessionPlacementRecord | undefined) =>
        placement?.state === "local" &&
        placement.turnClaim?.claimId === claimId &&
        placement.turnClaim.runId === runId &&
        placement.turnClaim.generation === placement.generation;
      if (current?.turnClaim && !reentrant(current)) {
        // A claim whose run died, or whose Gateway lifecycle was retired, must not
        // freeze the session: nothing else would ever release it.
        current = releaseGoneLocalClaim(runtime, context, owner, identity.sessionId) ?? current;
      }
      if (current?.turnClaim && !reentrant(current)) {
        throw new ActiveTurnClaimError(identity.sessionId);
      }
      if (current && current.state !== "local") {
        throw new Error(
          `Local turn rejected for session ${identity.sessionId} in placement ${current.state}`,
        );
      }
      const updatedAtMs = now();
      const placement: WorkerSessionPlacementRecord = {
        ...(current ?? {
          ...identity,
          state: "local",
          executionMode: "remote-exec",
          generation: 0,
          environmentId: null,
          activeOwnerEpoch: null,
          workspaceBaseManifestRef: null,
          remoteWorkspaceDir: null,
          workerBundleHash: null,
          lastTranscriptAckCursor: null,
          lastLiveEventAckCursor: null,
          recoveryError: null,
          terminalReason: null,
          terminalAtMs: null,
          createdAtMs: updatedAtMs,
          stateChangedAtMs: updatedAtMs,
        }),
        updatedAtMs,
        turnClaim: {
          owner: "local",
          ownerEpoch: null,
          claimId,
          runId,
          generation: current?.generation ?? 0,
        },
      };
      owner.localClaimSessions.add(identity.sessionId);
      holdersFor(owner).set(identity.sessionId, {
        claimId,
        runId,
        lifecycleGeneration: getAgentEventLifecycleGeneration(),
        runTracked: hasAgentRunContextExecutionOwner(runId),
      });
      publish(placement);
      return {
        sessionId: identity.sessionId,
        claimId,
        runId,
        owner: { kind: "local" as const },
        placementGeneration: placement.generation,
      };
    },
    async releaseTurn(claim: WorkerSessionTurnClaim, assertCurrent?: () => void) {
      const pending = owner.localMutationSettlements.get(claim.sessionId);
      if (pending?.size) {
        await Promise.all(pending);
      }
      context.admission.assertCurrent();
      assertCurrent?.();
      const current = owner.placements.get(claim.sessionId)?.placement;
      if (
        !owner.localClaimSessions.has(claim.sessionId) ||
        !current ||
        !isCurrentPlacementTurnClaim(current, claim)
      ) {
        return undefined;
      }
      const close = prepareWorkerTurnClaimClosed(runtime.path, claim);
      const placement = { ...current, turnClaim: null, updatedAtMs: now() };
      const holders = holdersFor(owner);
      if (holders.get(claim.sessionId)?.claimId === claim.claimId) {
        holders.delete(claim.sessionId);
      }
      publish(placement);
      close();
      emitSessionLifecycleEvent({
        sessionKey: placement.sessionKey,
        agentId: placement.agentId,
        reason: "placement",
        scope: "runtime",
      });
      return placement;
    },
  };
}
