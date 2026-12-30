import { formatErrorMessage, toErrorObject } from "../../infra/errors.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../infra/sqlite-worker-contract.js";
import {
  GatewayDrainingError,
  retainGatewayRootWorkAdmissionContinuation,
  runOutsideGatewayRootWorkAdmission,
} from "../../process/gateway-work-admission.js";
import { runOutsideAsyncWorkScope } from "../../shared/async-work-scope.js";
import {
  createIngressDrainOwnerId,
  deregisterLiveIngressDrainInstance,
  INGRESS_CLAIM_LEASE_MS,
  isIngressClaimOwnedByOtherLiveProcess,
  isIngressCorruptClaimOwnedByOtherLiveProcess,
  isLiveLocalIngressClaim,
  registerLiveIngressDrainInstance,
  retainRetiredIngressClaim,
} from "./ingress-claim-owner.js";
import { canRetryIngressClaimWrite, createIngressWriter } from "./ingress-claim-writes.js";
import type { ChannelIngressDispatchLifecycle } from "./ingress-drain-lifecycle.js";
import {
  activeClaimKey,
  armIngressClaimRefresh,
  clearIngressClaimRefresh,
  createIngressSettleOwner,
  IngressAdoptionLostError,
  IngressDispatchStoppedError,
  isPreAdoptionState,
  resolveLaneKey,
  type ActiveHandlerState,
  type ChannelIngressDrainDispatchResult,
} from "./ingress-drain-state.js";
import {
  supersedeActiveStatesIfNeeded,
  type IngressSupersedeDecision,
} from "./ingress-drain-supersede.js";
import {
  createIngressFailureReporter,
  type IngressDeadLetterNotice,
} from "./ingress-failure-report.js";
import { IngressQueueCapDropError, resolveQueueCapDropFailure } from "./ingress-queue-cap-drop.js";
import type {
  ChannelIngressQueue,
  ChannelIngressQueueClaim,
  ChannelIngressQueueRecord,
} from "./ingress-queue.types.js";
import {
  createIngressRetryPolicy,
  type IngressNonRetryableFailure,
  type IngressRetryPolicyConfig,
} from "./ingress-retry-policy.js";
export { bindIngressLifecycleToReplyOptions } from "./ingress-drain-lifecycle.js";
export { isIngressAdoptionLostError } from "./ingress-drain-state.js";

export const DEFAULT_INGRESS_ADOPTION_STALL_MS = 5 * 60 * 1000;
export const DEFAULT_INGRESS_START_LIMIT = 32;

type DeferredLaneOccupancy = "hold" | "release";

export type CreateChannelIngressDrainOptions<
  TPayload,
  TMetadata = unknown,
  TCompletedMetadata = unknown,
> = {
  queue: ChannelIngressQueue<TPayload, TMetadata, TCompletedMetadata>;
  dispatchClaimedEvent: (
    event: ChannelIngressQueueClaim<TPayload, TMetadata>,
    lifecycle: ChannelIngressDispatchLifecycle,
  ) => Promise<ChannelIngressDrainDispatchResult | void> | ChannelIngressDrainDispatchResult | void;
  resolveNonRetryableFailure?: (err: unknown) => IngressNonRetryableFailure | null;
  onDeadLetter?: IngressDeadLetterNotice<TPayload, TMetadata>;
  omitMetadataKeysOnFailure?: readonly string[];
  shouldSupersedePending?: (
    newEvent:
      | ChannelIngressQueueRecord<TPayload, TMetadata>
      | ChannelIngressQueueClaim<TPayload, TMetadata>,
    pendingEvent: ChannelIngressQueueClaim<TPayload, TMetadata>,
  ) => IngressSupersedeDecision | Promise<IngressSupersedeDecision>;
  deriveLaneKey?: (record: ChannelIngressQueueRecord<TPayload, TMetadata>) => string | undefined;
  reconcileStoredLaneKey?: (
    record: ChannelIngressQueueRecord<TPayload, TMetadata>,
    storedLaneKey: string,
    derivedLaneKey: string,
  ) => boolean;
  getReconciliationLaneReadFilter?: (laneKey: string) => {
    laneKeyAliases?: readonly string[];
    laneKeyPrefixes?: readonly string[];
  };
  ownerId?: string;
  adoptionStallTimeoutMs?: number;
  claimLeaseMs?: number;
  deferredLaneOccupancy?: DeferredLaneOccupancy;
  retryPolicy?: IngressRetryPolicyConfig;
  now?: () => number;
  formatError?: (err: unknown) => string;
  onLog?: (message: string) => void;
  abortSignal?: AbortSignal;
  orderBy?: "received" | "id";
  receiveOrder?: (payload: TPayload) => number;
  scanLimit?: number;
  startLimit?: number;
  prioritizePending?: (record: ChannelIngressQueueRecord<TPayload, TMetadata>) => boolean;
};

export type ChannelIngressDrain = {
  recoverStaleClaims: () => Promise<number>;
  drainOnce: (options?: { shouldStop?: () => boolean }) => Promise<{ started: number }>;
  activeLaneKeys: () => ReadonlySet<string>;
  waitForIdle: () => Promise<void>;
  dispose: () => void;
};

type OwnedChannelIngressDrain = ChannelIngressDrain & {
  dispose(this: void, options: { waitForSettlements: true }): Promise<void>;
};

export function createChannelIngressDrain<
  TPayload,
  TMetadata = unknown,
  TCompletedMetadata = unknown,
>(
  options: CreateChannelIngressDrainOptions<TPayload, TMetadata, TCompletedMetadata>,
  retainOwnerUntilDispose = false,
): OwnedChannelIngressDrain {
  const { recoverStaleClaims, drainOnce, activeLaneKeys, waitForIdle, dispose } =
    createChannelIngressDrainOwner(options, retainOwnerUntilDispose);
  return { recoverStaleClaims, drainOnce, activeLaneKeys, waitForIdle, dispose };
}

type ChannelIngressDrainOwnerOptions<TPayload, TMetadata, TCompletedMetadata> = Omit<
  CreateChannelIngressDrainOptions<TPayload, TMetadata, TCompletedMetadata>,
  "dispatchClaimedEvent"
> & {
  onRetryAt?: (retryAt: number | undefined) => void;
  onClaimSettled?: () => void;
  joinAdoptionWrites?: boolean;
  dispatchClaimedEvent: (
    claim: ChannelIngressQueueClaim<TPayload, TMetadata>,
    lifecycle: ChannelIngressDispatchLifecycle,
    admittedLaneKey?: string,
  ) => Promise<ChannelIngressDrainDispatchResult | void> | ChannelIngressDrainDispatchResult | void;
};

export function createChannelIngressDrainOwner<
  TPayload,
  TMetadata = unknown,
  TCompletedMetadata = unknown,
>(
  options: ChannelIngressDrainOwnerOptions<TPayload, TMetadata, TCompletedMetadata>,
  retainOwnerUntilDispose = false,
) {
  const { queue, prioritizePending } = options;
  const ownerId = options.ownerId ?? createIngressDrainOwnerId();
  registerLiveIngressDrainInstance(ownerId);
  const adoptionStallTimeoutMs =
    options.adoptionStallTimeoutMs ?? DEFAULT_INGRESS_ADOPTION_STALL_MS;
  const claimLeaseMs = options.claimLeaseMs ?? INGRESS_CLAIM_LEASE_MS;
  const now = options.now ?? Date.now;
  const formatError = options.formatError ?? formatErrorMessage;
  const orderBy = options.orderBy ?? "received";
  const startLimit = options.startLimit ?? DEFAULT_INGRESS_START_LIMIT;
  const deferredLaneOccupancy = options.deferredLaneOccupancy ?? "hold";
  const activeByClaim = new Map<string, ActiveHandlerState<TPayload, TMetadata>>();
  const laneOwnerByKey = new Map<string, ActiveHandlerState<TPayload, TMetadata>>();
  const laneKeyFor = (record: ChannelIngressQueueRecord<TPayload, TMetadata>) =>
    resolveLaneKey(record, options.deriveLaneKey, options.reconcileStoredLaneKey);
  let disposed = false;

  const log = (message: string) => options.onLog?.(message);
  const reportFailure = createIngressFailureReporter(options.onDeadLetter, log, formatError);

  const clearStallTimer = (state: ActiveHandlerState<TPayload, TMetadata>) => {
    clearTimeout(state.stallTimer);
    state.stallTimer = undefined;
  };

  const abortActiveClaims = () => {
    if (!retainOwnerUntilDispose || disposed) {
      deregisterLiveIngressDrainInstance(ownerId);
    }
    const reason = disposed
      ? new Error("ingress-drain-disposed")
      : toErrorObject(options.abortSignal?.reason, "ingress-drain-aborted");
    for (const state of activeByClaim.values()) {
      if (state.phase === "dispatching" || state.phase === "deferred") {
        clearStallTimer(state);
        state.abortController.abort(reason);
      }
    }
  };
  if (options.abortSignal?.aborted) {
    abortActiveClaims();
  } else {
    options.abortSignal?.addEventListener("abort", abortActiveClaims, { once: true });
  }

  const removeActive = (state: ActiveHandlerState<TPayload, TMetadata>) => {
    clearStallTimer(state);
    clearIngressClaimRefresh(state);
    activeByClaim.delete(activeClaimKey(state.claim));
    options.onClaimSettled?.();
    if (laneOwnerByKey.get(state.laneKey) === state) {
      laneOwnerByKey.delete(state.laneKey);
    }
    state.occupiesLane = false;
  };

  const markLeaseReclaimed = (state: ActiveHandlerState<TPayload, TMetadata>) => {
    // A cancellation release can clear the token before the writer acknowledges it.
    // A delayed refresh cannot change that outcome or revive a retired claim.
    if (
      state.phase === "cancelled" ||
      activeByClaim.get(activeClaimKey(state.claim)) !== state ||
      state.guillotined ||
      state.superseded
    ) {
      return;
    }
    state.guillotined = true;
    clearStallTimer(state);
    clearIngressClaimRefresh(state);
    state.abortController.abort(new Error("ingress claim lease reclaimed"));
  };

  const isStopped = () => disposed || options.abortSignal?.aborted === true;

  // Once a batch starts committing, its remaining claims must finish together.
  // Joining writes on stop alone must not prolong an ordinary claim's retry sleep.
  const batchLifetime = options.joinAdoptionWrites
    ? { abortSignal: undefined, isStopped: () => disposed }
    : undefined;
  const retry = createIngressRetryPolicy(queue);
  const { completeClaimWithRetry, releaseClaim, failClaim } = createIngressWriter(options, {
    queue,
    now,
    formatError,
    log,
    isStopped,
    onTerminal: retry.clear,
  });

  const releaseWithoutAttempt = (state: ActiveHandlerState<TPayload, TMetadata>) => {
    // Reserve cancellation before the write's first microtask. A duplicate
    // callback can join an earlier write, but cannot change its outcome.
    if (state.settlement || !isPreAdoptionState(state)) {
      return state.settlement ?? Promise.resolve();
    }
    clearStallTimer(state);
    state.phase = "cancelled";
    return state.settleOnce(async () => {
      await releaseClaim(state.claim, { recordAttempt: false });
    });
  };

  const settleFailure = (state: ActiveHandlerState<TPayload, TMetadata>, err: unknown) => {
    if (err instanceof GatewayDrainingError || err instanceof IngressDispatchStoppedError) {
      return releaseWithoutAttempt(state);
    }
    return state.settleOnce(async () => {
      const { claim } = state;
      const disposition = retry.failure({
        err,
        event: claim,
        formatError,
        resolveNonRetryableFailure: (failure) =>
          resolveQueueCapDropFailure(failure, options.resolveNonRetryableFailure),
        config: options.retryPolicy,
        now: now(),
      });
      if (disposition.kind === "fail") {
        state.phase = "failed";
      }
      const committed =
        disposition.kind === "fail"
          ? await failClaim(claim, disposition.reason, disposition.message)
          : await releaseClaim(claim, { ...disposition, lastError: disposition.message });
      const displayId = claim.id.replace(/^0+(?=\d)/, "") || claim.id;
      if (!committed) {
        log(`spooled update ${displayId} settlement skipped: claim no longer owns the event`);
        return;
      }
      if (disposition.kind === "fail") {
        await reportFailure(claim, disposition);
        return;
      }
      log(`spooled update ${displayId} failed; keeping for retry: ${disposition.message}`);
    });
  };

  const armStallWatchdog = (state: ActiveHandlerState<TPayload, TMetadata>) => {
    clearStallTimer(state);
    state.stallTimer = setTimeout(() => {
      if (state.phase !== "dispatching" && state.phase !== "deferred") {
        return;
      }
      const ageMs = now() - state.startedAt;
      const displayId = state.eventId.replace(/^0+(?=\d)/, "") || state.eventId;
      const message = `Channel ingress claim→adoption stalled for event ${displayId} on lane ${state.laneKey} after ${ageMs}ms; applying retry policy (handler-timeout).`;
      const timeoutError = new Error(message);
      state.guillotined = true;
      clearStallTimer(state);
      log(message);
      state.abortController.abort(timeoutError);
      void settleFailure(state, timeoutError).catch((err: unknown) => {
        log(
          `ingress drain: failed to settle stalled event ${displayId}; holding claim: ${formatError(err)}`,
        );
      });
    }, adoptionStallTimeoutMs);
    state.stallTimer.unref?.();
  };

  const joinCancellation = (state: ActiveHandlerState<TPayload, TMetadata>) =>
    state.phase === "cancelled" ? state.settlement?.catch(() => undefined) : undefined;

  const releaseUnadopted = async (
    state: ActiveHandlerState<TPayload, TMetadata>,
    releaseOptions: { lastError?: string; recordAttempt?: boolean },
  ) => {
    if (!isPreAdoptionState(state)) {
      return joinCancellation(state);
    }
    const pending =
      releaseOptions.recordAttempt === false
        ? releaseWithoutAttempt(state)
        : state.settleOnce(async () => {
            clearStallTimer(state);
            await releaseClaim(state.claim, releaseOptions);
          });
    await pending.catch(() => undefined);
  };

  const readUnsettled = async (laneKey?: string) => {
    const reconciliationFilter =
      laneKey === undefined ? undefined : options.getReconciliationLaneReadFilter?.(laneKey);
    return queue.listUnsettled
      ? await queue.listUnsettled({
          orderBy,
          ...(laneKey === undefined ? {} : { laneKey }),
          ...reconciliationFilter,
        })
      : {
          pending: await queue.listPending({ limit: "all", orderBy }),
          claims: await queue.listClaims(),
        };
  };

  const createLifecycle = (
    state: ActiveHandlerState<TPayload, TMetadata>,
  ): ChannelIngressDispatchLifecycle => {
    let dispatchRefused = false;
    let adoption: Promise<void> | undefined;
    const onFailed = (error: unknown) =>
      isPreAdoptionState(state) ? settleFailure(state, error) : joinCancellation(state);
    return {
      abortSignal: state.abortController.signal,
      assertDispatchable: () => {
        // Only shutdown cancels a still-owned claim. Reclaimed or superseded
        // claims report their specific adoption errors in onAdopted.
        if (
          state.phase === "cancelled" ||
          (isPreAdoptionState(state) && state.abortController.signal.aborted)
        ) {
          dispatchRefused = true;
          throw new IngressDispatchStoppedError("ingress dispatch stopped", {
            cause: state.abortController.signal.reason,
          });
        }
      },
      readLaneBacklog: async (readOptions) => {
        const { pending, claims } = await readUnsettled(state.laneKey);
        const waiting = [
          ...pending.filter(
            (row) =>
              readOptions?.includeRetryBackoff || retry.delay(row, options.retryPolicy, now()) <= 0,
          ),
          ...claims.filter((claim) => {
            const active = activeByClaim.get(activeClaimKey(claim));
            return (
              !active ||
              (isPreAdoptionState(active) && (active.phase !== "deferred" || active.occupiesLane))
            );
          }),
        ];
        return waiting
          .filter((row) => row.id !== state.claim.id && laneKeyFor(row) === state.laneKey)
          .toSorted(
            (left, right) =>
              (orderBy === "received" ? left.receivedAt - right.receivedAt : 0) ||
              Buffer.compare(Buffer.from(left.id), Buffer.from(right.id)),
          );
      },
      onAdopted: async (batch) => {
        if (state.guillotined) {
          throw new IngressAdoptionLostError("guillotined");
        }
        if (state.superseded) {
          throw new IngressAdoptionLostError("superseded");
        }
        if (adoption) {
          return adoption;
        }
        if (state.phase === "cancelled") {
          throw new IngressDispatchStoppedError("ingress dispatch stopped");
        }
        if (state.phase === "failed" || state.phase === "settled") {
          return;
        }
        state.phase = "adopted";
        clearStallTimer(state);
        const lifetime = batch && "priorClaimAdopted" in batch ? batchLifetime : undefined;
        let stopped: IngressDispatchStoppedError | undefined;
        adoption = state
          .settleOnce(async () => {
            try {
              await completeClaimWithRetry(state.claim, lifetime);
            } catch (error) {
              if (
                !batch ||
                !("beforeDispatch" in batch) ||
                state.guillotined ||
                state.superseded ||
                !isStopped() ||
                !canRetryIngressClaimWrite(error)
              ) {
                throw error;
              }
              stopped =
                error instanceof IngressDispatchStoppedError
                  ? error
                  : new IngressDispatchStoppedError("ingress drain stopped during claim write", {
                      cause: error,
                    });
              state.phase = "cancelled";
              await releaseClaim(state.claim, { recordAttempt: false });
            }
          })
          .finally(() => {
            // Disposal owns release errors. Every adopter and untouched peer
            // still needs the original shutdown refusal, even on release failure.
            if (stopped) {
              throw stopped;
            }
          });
        return adoption;
      },
      onDeferred: () => {
        if (state.phase !== "dispatching") {
          return;
        }
        state.phase = "deferred";
        if (deferredLaneOccupancy === "release") {
          if (laneOwnerByKey.get(state.laneKey) === state) {
            laneOwnerByKey.delete(state.laneKey);
          }
          state.occupiesLane = false;
        }
      },
      onDeferredHeartbeat: () => {
        if ((state.phase === "dispatching" || state.phase === "deferred") && state.stallTimer) {
          armStallWatchdog(state);
        }
      },
      deferredHeartbeatIntervalMs: Math.max(1, Math.floor(adoptionStallTimeoutMs / 3)),
      onAdoptionFinalizing: () => {
        if (!isPreAdoptionState(state)) {
          return;
        }
        clearStallTimer(state);
      },
      onFailed,
      onCancelled: async () => {
        await releaseUnadopted(state, { recordAttempt: false });
      },
      // The mailbox can retire input before it publishes deferral. Owner
      // shutdown must leave the same retry budget in either phase.
      onAbandoned: () =>
        releaseUnadopted(
          state,
          options.abortSignal?.aborted || dispatchRefused
            ? { recordAttempt: false }
            : { lastError: "turn-abandoned" },
        ),
      onDropped: (reason) => onFailed(new IngressQueueCapDropError(reason)),
    };
  };

  const supersedeActiveIfNeeded = async (
    candidate: ChannelIngressQueueRecord<TPayload, TMetadata>,
    laneKey: string,
  ): Promise<boolean> =>
    await supersedeActiveStatesIfNeeded({
      candidate,
      laneKey,
      activeByClaim,
      laneOwnerByKey,
      shouldSupersedePending: options.shouldSupersedePending,
      clearStallTimer,
      completeClaim: completeClaimWithRetry,
      formatError,
      log,
    });

  const runClaimed = (
    claim: ChannelIngressQueueClaim<TPayload, TMetadata>,
    laneKey: string,
    ready?: Promise<void>,
    admittedLaneKey?: string,
  ): ActiveHandlerState<TPayload, TMetadata> => {
    const abortController = new AbortController();
    const state = {
      eventId: claim.id,
      laneKey,
      claim,
      abortController,
      startedAt: now(),
      phase: "dispatching" as const,
      occupiesLane: true,
      guillotined: false,
      superseded: false,
      task: Promise.resolve(),
      settleOnce: async () => {},
    } as ActiveHandlerState<TPayload, TMetadata>;
    state.settleOnce = createIngressSettleOwner(state, removeActive);
    activeByClaim.set(activeClaimKey(claim), state);
    laneOwnerByKey.set(laneKey, state);
    const lifecycle = createLifecycle(state);
    if (!ready) {
      armStallWatchdog(state);
    }
    armIngressClaimRefresh(state, {
      queue,
      claimLeaseMs,
      now,
      onReclaimed: markLeaseReclaimed,
      log,
      formatError,
    });

    const releaseRootWork = retainGatewayRootWorkAdmissionContinuation();
    state.task = runOutsideAsyncWorkScope(async () => {
      try {
        if (ready) {
          await ready;
          state.startedAt = now();
          armStallWatchdog(state);
        }
        const result = await (releaseRootWork
          ? options.dispatchClaimedEvent(claim, lifecycle, admittedLaneKey)
          : runOutsideGatewayRootWorkAdmission(() =>
              options.dispatchClaimedEvent(claim, lifecycle, admittedLaneKey),
            ));
        if (result?.kind === "transferred") {
          clearStallTimer(state);
          retry.clear(claim.id);
          await state.settleOnce(async () => {});
          return;
        }
        if (result?.kind === "pending") {
          await releaseWithoutAttempt(state);
          return;
        }
        if (
          disposed &&
          !(
            result?.kind === "failed-retryable" &&
            result.error instanceof IngressDispatchStoppedError
          )
        ) {
          return;
        }
        if (
          options.abortSignal?.aborted &&
          result?.kind !== "completed" &&
          result?.kind !== "failed-retryable"
        ) {
          return;
        }
        if (!isPreAdoptionState(state)) {
          return;
        }
        if (result?.kind === "deferred") {
          lifecycle.onDeferred();
          return;
        }
        if (result?.kind === "failed-retryable") {
          clearStallTimer(state);
          await settleFailure(state, result.error);
          return;
        }
        if (state.phase === "dispatching") {
          await lifecycle.onAdopted();
        }
      } catch (err) {
        if (
          (isStopped() && !(err instanceof IngressDispatchStoppedError)) ||
          state.phase === "settled"
        ) {
          return;
        }
        if (state.guillotined || state.superseded) {
          return;
        }
        if (state.phase === "adopted" || state.phase === "failed" || state.phase === "cancelled") {
          log(
            `ingress drain: terminal settlement error for event ${claim.id} while claim held: ${formatError(err)}`,
          );
          return;
        }
        clearStallTimer(state);
        await settleFailure(state, err);
      } finally {
        releaseRootWork?.();
      }
    });

    return state;
  };

  const recoverStaleClaims = async (): Promise<number> => {
    for (const state of activeByClaim.values()) {
      if (
        state.phase === "cancelled" &&
        !state.settlement &&
        state.settlementFailure &&
        !hasSqliteWorkerOutcomeUnknown(state.settlementFailure.error) &&
        !isStopped()
      ) {
        try {
          await state.settleOnce(async () => {
            await queue.release(state.claim, { recordAttempt: false, releasedAt: now() });
          });
        } catch (error) {
          log(`ingress drain: holding cancelled claim ${state.eventId}: ${formatError(error)}`);
        }
      }
    }
    const activeLanes = new Set(laneOwnerByKey.keys());
    return await queue.recoverStaleClaims({
      staleMs: 0,
      now: now(),
      omitMetadataKeysOnFailure: options.omitMetadataKeysOnFailure,
      shouldRecover: (claim) => {
        if (activeByClaim.has(activeClaimKey(claim))) {
          return false;
        }
        if (isLiveLocalIngressClaim(claim)) {
          return false;
        }
        return !isIngressClaimOwnedByOtherLiveProcess(claim, {
          maxAgeMs: claimLeaseMs,
          now: now(),
        });
      },
      shouldRecoverCorrupt: (claim) => {
        if (claim.laneKey && activeLanes.has(claim.laneKey)) {
          return false;
        }
        if (isLiveLocalIngressClaim(claim)) {
          return false;
        }
        return !isIngressCorruptClaimOwnedByOtherLiveProcess(claim, {
          maxAgeMs: claimLeaseMs,
          now: now(),
        });
      },
    });
  };

  const drainOnce = async (drainOptions?: {
    shouldStop?: () => boolean;
    recoverStaleClaims?: boolean;
  }): Promise<{ started: number }> => {
    if (disposed) {
      return { started: 0 };
    }
    const shouldStop = () =>
      disposed || drainOptions?.shouldStop?.() === true || options.abortSignal?.aborted === true;

    if (drainOptions?.recoverStaleClaims !== false) {
      await recoverStaleClaims();
    }

    const { pending: listed, claims } = await readUnsettled();
    const receiveOrder = options.receiveOrder;
    const pending =
      receiveOrder && orderBy === "received" && listed.length > 1
        ? listed.toSorted(
            (a, b) =>
              a.receivedAt - b.receivedAt || receiveOrder(a.payload) - receiveOrder(b.payload),
          )
        : listed;
    const activeLaneKeys = new Set(laneOwnerByKey.keys());
    const claimedLaneKeys = new Set(
      claims
        .filter((claim) => {
          const state = activeByClaim.get(activeClaimKey(claim));
          return !(
            state?.phase === "deferred" &&
            !state.occupiesLane &&
            !state.settlement &&
            !state.settlementFailure &&
            !state.guillotined &&
            !state.superseded
          );
        })
        .map(laneKeyFor),
    );
    const retryDelayedLaneKeys = new Set<string>();
    const pendingLaneKeys = new Set<string>();
    const retryDelayed = new Uint8Array(pending.length);
    const currentTime = now();
    let retryAt: number | undefined;
    for (const [index, event] of pending.entries()) {
      const laneKey = laneKeyFor(event);
      if (retry.delay(event, options.retryPolicy, now()) > 0) {
        retryDelayed[index] = 1;
        if (!pendingLaneKeys.has(laneKey)) {
          retryDelayedLaneKeys.add(laneKey);
          const delay = retry.delay(event, options.retryPolicy, currentTime);
          retryAt = Math.min(retryAt ?? Infinity, currentTime + delay);
        }
      }
      pendingLaneKeys.add(laneKey);
    }
    options.onRetryAt?.(retryAt);

    const blockedLaneKeys = new Set<string>([
      ...activeLaneKeys,
      ...claimedLaneKeys,
      ...retryDelayedLaneKeys,
    ]);

    for (const event of pending) {
      if (shouldStop()) {
        break;
      }
      const laneKey = laneKeyFor(event);
      if (await supersedeActiveIfNeeded(event, laneKey)) {
        blockedLaneKeys.delete(laneKey);
      }
    }

    const candidates = prioritizePending
      ? pending
          .map((event, index) => [index, event, Number(prioritizePending(event))] as const)
          .toSorted((left, right) => right[2] - left[2])
      : pending.entries();
    let started = 0;
    for (const [index, event] of candidates) {
      if (shouldStop() || started >= startLimit) {
        break;
      }
      const selectedLaneKey = laneKeyFor(event);
      if (retryDelayed[index] === 1 || blockedLaneKeys.has(selectedLaneKey)) {
        continue;
      }
      const claimLaneKey =
        event.laneKey === undefined
          ? options.deriveLaneKey?.(event)
          : options.reconcileStoredLaneKey
            ? selectedLaneKey
            : event.laneKey;
      const claimed = await queue.claim(event.id, {
        ownerId,
        laneKey: claimLaneKey,
      });
      if (!claimed) {
        blockedLaneKeys.add(selectedLaneKey);
        continue;
      }
      if (shouldStop()) {
        await queue.release(claimed, { recordAttempt: false });
        break;
      }
      const laneKey = laneKeyFor(claimed);
      const existing = laneOwnerByKey.get(laneKey);
      if (existing && existing.phase !== "settled") {
        if (await supersedeActiveIfNeeded(claimed, laneKey)) {
          blockedLaneKeys.delete(laneKey);
        }
        if (laneOwnerByKey.has(laneKey)) {
          await queue.release(claimed, { recordAttempt: false });
          blockedLaneKeys.add(laneKey);
          continue;
        }
      }
      runClaimed(claimed, laneKey);
      blockedLaneKeys.add(laneKey);
      started += 1;
    }
    return { started };
  };

  function dispose(): void;
  function dispose(disposeOptions: { waitForSettlements: true }): Promise<void>;
  function dispose(disposeOptions?: { waitForSettlements: true }): void | Promise<void> {
    if (disposeOptions?.waitForSettlements) {
      if (!retainOwnerUntilDispose || !options.abortSignal?.aborted) {
        return Promise.reject(
          new Error("Joined ingress disposal requires an already-aborted retained owner"),
        );
      }
      return (async () => {
        for (;;) {
          const states = [...activeByClaim.values()];
          const settlements = states.flatMap((state) =>
            state.settlement ? [state.settlement] : [],
          );
          if (settlements.length === 0) {
            const failure = states.find((state) => state.settlementFailure)?.settlementFailure;
            dispose();
            if (failure) {
              throw failure.error;
            }
            return;
          }
          await Promise.allSettled(settlements);
        }
      })();
    }
    disposed = true;
    for (const state of activeByClaim.values()) {
      if (
        state.phase === "adopted" ||
        state.phase === "failed" ||
        state.superseded ||
        hasSqliteWorkerOutcomeUnknown(state.settlementFailure?.error)
      ) {
        retainRetiredIngressClaim(state.claim);
      }
    }
    options.abortSignal?.removeEventListener("abort", abortActiveClaims);
    abortActiveClaims();
    const activeStates = Array.from(activeByClaim.values());
    for (const state of activeStates) {
      removeActive(state);
    }
  }

  return {
    idleOwnerId: () => (!disposed && activeByClaim.size === 0 ? ownerId : undefined),
    dispatchClaimed: (
      claim: ChannelIngressQueueClaim<TPayload, TMetadata>,
      ready: Promise<void>,
      admittedLaneKey?: string,
    ) => {
      runClaimed(claim, admittedLaneKey ?? laneKeyFor(claim), ready, admittedLaneKey);
    },
    recoverStaleClaims,
    drainOnce,
    activeLaneKeys: () => new Set(laneOwnerByKey.keys()),
    waitForIdle: async () => {
      const tasks = [...activeByClaim.values()].map((state) => state.task);
      await Promise.allSettled(tasks);
    },
    dispose,
  };
}
