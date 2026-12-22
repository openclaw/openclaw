import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { freezeJsonSnapshot, freezeTrustedJsonSnapshot } from "../../shared/immutable-data.js";
import type {
  WorkerPlacementRecoveryCandidate,
  WorkerSessionPlacementReadResult,
} from "./placement-read-projection.types.js";
import type { WorkerSessionPlacementRecord } from "./placement-record.js";
import type { ClaimChange, PlacementAuthorityOwner } from "./placement-turn-authority.types.js";

export function hasPendingPublication(owner: PlacementAuthorityOwner, sessionId?: string): boolean {
  return [...owner.pending].some((change) => affectsPlacementObservation(change, sessionId));
}

export function affectsPlacementObservation(change: ClaimChange, sessionId?: string): boolean {
  if (change.kind === "tools") {
    return false;
  }
  if (sessionId !== undefined) {
    return change.sessionId === sessionId;
  }
  return change.kind === "claim"
    ? !change.localOnly && (!change.inventoryUnchanged || change.indeterminate === true)
    : change.indeterminate === true;
}

export function prunePublication(owner: PlacementAuthorityOwner, sessionId: string): void {
  if (
    !owner.claims.has(sessionId) &&
    !owner.workspaceResults.has(sessionId) &&
    !owner.observations.has(sessionId) &&
    ![...owner.pending].some((change) => change.sessionId === sessionId)
  ) {
    owner.published.delete(sessionId);
    if (!owner.tools.get(sessionId)?.authority) {
      owner.tools.delete(sessionId);
    }
  }
}

export function retainSessionPlacementRead(
  sessionId: string,
  captured: {
    owner: PlacementAuthorityOwner;
    authority: { release: () => void };
    assertUsable: () => void;
  },
) {
  const { owner, authority, assertUsable } = captured;
  return {
    prepareRead(this: void): Promise<void> | undefined {
      assertUsable();
      const pending = [...owner.pending].filter(
        (change): change is Extract<ClaimChange, { kind: "claim" }> =>
          change.kind === "claim" && change.sessionId === sessionId,
      );
      const settlements = pending.flatMap((change) =>
        change.nativeSettlement ? [change.nativeSettlement] : [],
      );
      if (pending.some((change) => change.indeterminate) || settlements.length !== pending.length) {
        throw new Error(`Session ${sessionId} placement changed. Retry.`);
      }
      if (settlements.length === 0) {
        return undefined;
      }
      return Promise.all(settlements).then((outcomes) => {
        assertUsable();
        for (const outcome of outcomes) {
          if (outcome.kind !== "completed") {
            throw outcome.error;
          }
        }
      });
    },
    current(this: void) {
      assertUsable();
      const published = owner.placements.get(sessionId);
      if (
        !published ||
        [...owner.pending].some(
          (change) => change.kind === "claim" && change.sessionId === sessionId,
        )
      ) {
        throw new Error(`Session ${sessionId} placement changed. Retry.`);
      }
      return freezeJsonSnapshot(published.placement);
    },
    release: authority.release,
  };
}

type PlacementReadObservation = {
  owner: PlacementAuthorityOwner;
  observation: { revoked: boolean; indeterminate: boolean };
  authority: { assertCurrent: () => void; release: () => void };
  assertUsable: () => void;
};

export function retainProjection(
  owner: PlacementAuthorityOwner,
  sessionId: string,
  projection: WorkerSessionPlacementReadResult,
) {
  const retained = owner.projections.get(sessionId);
  owner.projections.delete(sessionId);
  const placement = projection.projection.placements.get(sessionId);
  if (
    (placement && placement.state !== "local") ||
    projection.projection.environments.size ||
    projection.projection.moves.size ||
    projection.projection.pendingResults.size ||
    projection.projection.workspaceRecoveryPendingSessionIds.size
  ) {
    return;
  }
  if (retained !== projection) {
    freezeTrustedJsonSnapshot(placement);
    Object.freeze(projection.projection);
    Object.freeze(projection);
  }
  owner.projections.set(sessionId, projection);
  if (owner.projections.size > 256) {
    owner.projections.delete(owner.projections.keys().next().value!);
  }
}

export function projectCachedLocalPlacementTurnClaim(
  owner: PlacementAuthorityOwner | undefined,
  placement: WorkerSessionPlacementRecord,
): WorkerSessionPlacementReadResult["projection"] | undefined {
  if (
    !owner?.active ||
    placement.state !== "local" ||
    hasPendingPublication(owner, placement.sessionId)
  ) {
    return undefined;
  }
  const retained = owner.projections.get(placement.sessionId);
  if (!retained) {
    return undefined;
  }
  return {
    ...retained.projection,
    placements: new Map(retained.projection.placements).set(placement.sessionId, placement),
  };
}

export async function readCachedPlacementProjection(
  captured: PlacementReadObservation,
  sessionId: string,
  read: () => Promise<WorkerSessionPlacementReadResult>,
): Promise<WorkerSessionPlacementReadResult> {
  const { owner, observation, authority, assertUsable } = captured;
  try {
    const signal = getAsyncWorkSignal();
    signal?.throwIfAborted();
    assertUsable();
    const value = hasPendingPublication(owner, sessionId)
      ? await read()
      : (owner.projections.get(sessionId) ?? (await read()));
    signal?.throwIfAborted();
    assertUsable();
    if (!observation.revoked && !hasPendingPublication(owner, sessionId)) {
      retainProjection(owner, sessionId, value);
    }
    return value;
  } finally {
    authority.release();
  }
}

export async function prepareCachedPlacementPreservationRead(
  captured: PlacementReadObservation,
  read: () => Promise<WorkerSessionPlacementRecord[]>,
) {
  const { owner, observation, authority, assertUsable } = captured;
  const sequence = Math.min(
    owner.sequence + 1,
    ...Array.from(owner.pending, (change) => change.sequence ?? owner.sequence + 1),
  );
  const signal = getAsyncWorkSignal();
  try {
    signal?.throwIfAborted();
    assertUsable();
    const baseline =
      owner.preservation ??
      new Map(
        freezeJsonSnapshot(await read()).map((placement) => [placement.sessionId, placement]),
      );
    signal?.throwIfAborted();
    assertUsable();
    if (!observation.revoked && !hasPendingPublication(owner)) {
      owner.preservation = baseline;
    }
    function* placements() {
      assertUsable();
      for (const [sessionId, original] of baseline) {
        const published = owner.placements.get(sessionId);
        const placement =
          published && published.sequence >= sequence ? published.placement : original;
        if (placement && placement.state !== "local" && placement.state !== "reclaimed") {
          yield placement;
        }
      }
      if (observation.revoked) {
        for (const [sessionId, published] of owner.placements) {
          const placement = published.placement;
          if (
            published.sequence >= sequence &&
            !baseline.has(sessionId) &&
            placement &&
            placement.state !== "local" &&
            placement.state !== "reclaimed"
          ) {
            yield placement;
          }
        }
      }
      for (const change of owner.pending) {
        const placement =
          change.kind === "claim"
            ? change.workspacePlacement
            : change.kind === "workspace-result"
              ? change.facts?.placement
              : undefined;
        if (placement && placement.state !== "local" && placement.state !== "reclaimed") {
          yield placement;
        }
      }
    }
    return {
      get placements(): Iterable<WorkerSessionPlacementRecord> {
        assertUsable();
        return placements();
      },
      assertCurrent: assertUsable,
      release: authority.release,
    };
  } catch (error) {
    authority.release();
    throw error;
  }
}

export async function readCachedPlacementRecoveryCandidates(
  captured: PlacementReadObservation,
  read: () => Promise<WorkerPlacementRecoveryCandidate[]>,
): Promise<WorkerPlacementRecoveryCandidate[]> {
  const { owner, observation, authority, assertUsable } = captured;
  try {
    const signal = getAsyncWorkSignal();
    signal?.throwIfAborted();
    assertUsable();
    const candidates =
      owner.recoveryCandidatesEmpty && !hasPendingPublication(owner) ? [] : await read();
    signal?.throwIfAborted();
    assertUsable();
    if (candidates.length === 0 && !observation.revoked && !hasPendingPublication(owner)) {
      owner.recoveryCandidatesEmpty = true;
    }
    return candidates;
  } finally {
    authority.release();
  }
}

export async function preparePlacementRead<T, Result>(
  captured: PlacementReadObservation,
  read: (owner: PlacementAuthorityOwner) => Promise<T>,
  consume: (value: T, captured: PlacementReadObservation) => Result,
): Promise<Result> {
  const { authority, owner } = captured;
  const signal = getAsyncWorkSignal();
  try {
    signal?.throwIfAborted();
    const value = await read(owner);
    signal?.throwIfAborted();
    authority.assertCurrent();
    return consume(value, captured);
  } catch (error) {
    authority.release();
    throw error;
  }
}
