import { hasSqliteWorkerOutcomeUnknown } from "../../infra/sqlite-worker-contract.js";
import type {
  ChannelIngressQueue,
  ChannelIngressQueueClaim,
  ChannelIngressQueueRecord,
} from "./ingress-queue.types.js";

// Only a refusal by the dispatch owner or its retry timer cancels a batch.
// A delivery error can itself be the abort reason and must still count as a failure.
export class IngressDispatchStoppedError extends Error {}

export class IngressAdoptionLostError extends Error {
  readonly code: "guillotined" | "superseded" | "reclaimed";

  constructor(code: "guillotined" | "superseded" | "reclaimed") {
    super(`ingress adoption lost: ${code}`);
    this.name = "IngressAdoptionLostError";
    this.code = code;
  }
}

export function isIngressAdoptionLostError(error: unknown): error is IngressAdoptionLostError {
  return error instanceof IngressAdoptionLostError;
}

export type ChannelIngressDrainDispatchResult =
  | { kind: "completed" }
  | { kind: "transferred" }
  | { kind: "pending" }
  | { kind: "deferred" }
  | { kind: "failed-retryable"; error: unknown };

export type ActiveHandlerState<TPayload, TMetadata> = {
  eventId: string;
  laneKey: string;
  claim: ChannelIngressQueueClaim<TPayload, TMetadata>;
  abortController: AbortController;
  startedAt: number;
  phase: "dispatching" | "deferred" | "adopted" | "cancelled" | "failed" | "settled";
  occupiesLane: boolean;
  task: Promise<void>;
  settlement?: Promise<void>;
  settlementFailure?: { error: unknown };
  stallTimer?: ReturnType<typeof setTimeout>;
  claimRefreshTimer?: ReturnType<typeof setInterval>;
  guillotined: boolean;
  superseded: boolean;
  settleOnce: (fn: () => Promise<void>) => Promise<void>;
};

export function clearIngressClaimRefresh<TPayload, TMetadata>(
  state: ActiveHandlerState<TPayload, TMetadata>,
): void {
  clearInterval(state.claimRefreshTimer);
  state.claimRefreshTimer = undefined;
}

export function armIngressClaimRefresh<TPayload, TMetadata>(
  state: ActiveHandlerState<TPayload, TMetadata>,
  {
    queue,
    claimLeaseMs,
    now,
    onReclaimed,
    log,
    formatError,
  }: {
    queue: Pick<ChannelIngressQueue<TPayload, TMetadata>, "refreshClaim">;
    claimLeaseMs: number;
    now: () => number;
    onReclaimed: (state: ActiveHandlerState<TPayload, TMetadata>) => void;
    log: (message: string) => void;
    formatError: (error: unknown) => string;
  },
): void {
  clearIngressClaimRefresh(state);
  const intervalMs = Math.max(1, Math.floor(claimLeaseMs / 3));
  state.claimRefreshTimer = setInterval(() => {
    if (state.phase === "settled" || state.guillotined || state.superseded) {
      clearIngressClaimRefresh(state);
      return;
    }
    void (async () => {
      if (queue.refreshClaim) {
        const refreshed = await queue.refreshClaim(state.claim, { refreshedAt: now() });
        if (!refreshed) {
          onReclaimed(state);
        }
      }
    })().catch((err: unknown) => {
      try {
        log(
          `ingress drain: claim refresh failed for event ${state.claim.id}; holding claim: ${formatError(err)}`,
        );
      } catch {}
    });
  }, intervalMs);
  state.claimRefreshTimer.unref?.();
}

export function isPreAdoptionState<TPayload, TMetadata>(
  state: ActiveHandlerState<TPayload, TMetadata>,
): boolean {
  return (
    (state.phase === "dispatching" || state.phase === "deferred") &&
    !state.guillotined &&
    !state.superseded
  );
}

export function createIngressSettleOwner<TPayload, TMetadata>(
  state: ActiveHandlerState<TPayload, TMetadata>,
  removeActive: (state: ActiveHandlerState<TPayload, TMetadata>) => void,
): (fn: () => Promise<void>) => Promise<void> {
  let settlePromise: Promise<void> | undefined;
  return async (fn) => {
    if (state.phase === "settled") {
      return;
    }
    if (settlePromise) {
      return settlePromise;
    }
    settlePromise = Promise.resolve().then(async () => {
      try {
        await fn();
        state.settlementFailure = undefined;
        // An old callback must still reject after a successful release, even if
        // a recovery poll finished it and another owner already claimed the row.
        if (state.phase !== "cancelled") {
          state.phase = "settled";
        }
        removeActive(state);
      } catch (error) {
        state.settlementFailure = isIngressAdoptionLostError(error) ? undefined : { error };
        throw error;
      } finally {
        state.settlement = undefined;
      }
    });
    state.settlement = settlePromise;
    try {
      await settlePromise;
    } catch (err) {
      if (!hasSqliteWorkerOutcomeUnknown(err)) {
        settlePromise = undefined;
      }
      throw err;
    }
  };
}

export function activeClaimKey<TPayload, TMetadata>(
  claim: ChannelIngressQueueClaim<TPayload, TMetadata>,
): string {
  return `${claim.id}\0${claim.claim.token}`;
}

export function resolveLaneKey<TPayload, TMetadata>(
  record: ChannelIngressQueueRecord<TPayload, TMetadata>,
  deriveLaneKey?: (record: ChannelIngressQueueRecord<TPayload, TMetadata>) => string | undefined,
  reconcileStoredLaneKey?: (
    record: ChannelIngressQueueRecord<TPayload, TMetadata>,
    storedLaneKey: string,
    derivedLaneKey: string,
  ) => boolean,
): string {
  const derivedLaneKey = deriveLaneKey?.(record);
  const storedLaneKey = record.laneKey;
  if (
    !reconcileStoredLaneKey ||
    storedLaneKey === undefined ||
    derivedLaneKey === undefined ||
    storedLaneKey === derivedLaneKey
  ) {
    return derivedLaneKey ?? storedLaneKey ?? record.id;
  }
  return reconcileStoredLaneKey(record, storedLaneKey, derivedLaneKey)
    ? derivedLaneKey
    : storedLaneKey;
}
