import { isDeepStrictEqual } from "node:util";
import pLimit from "p-limit";
import type { ProgressContinuationState } from "../../../channels/progress-continuation.js";
import {
  getCanonicalGatewayContextResolver,
  getGatewayContextResolver,
} from "../../../plugins/runtime/gateway-request-scope.js";
import {
  isGatewayRestartDrainError,
  runWithGatewayDetachedWorkContinuation,
  runWithGatewayIndependentRootWorkContinuation,
} from "../../../process/gateway-work-admission.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.types.js";
import type { AcceptedSessionSpawn } from "../../accepted-session-spawn.js";
import { withoutGatewayToolCallerIdentity } from "../../tools/gateway-caller-context.js";
import { loadRequesterSessionEntry } from "../announce/subagent-announce-delivery.runtime.js";
import {
  prepareRequesterCronAuthority,
  type PreparedRequesterCronAuthority,
} from "../requester-cron-authority.js";
import { isDeliverySuspended } from "./subagent-delivery-state.js";
import {
  resumeAncestorCleanup,
  startSubagentAnnounceCleanupFlow,
} from "./subagent-registry-lifecycle-announce-cleanup.js";
import { completeCleanupBookkeeping } from "./subagent-registry-lifecycle-bookkeeping.js";
import { scheduleResumeSubagentRun } from "./subagent-registry-lifecycle-cleanup.js";
import { completeSubagentRunAttempt } from "./subagent-registry-lifecycle-completion.js";
import type {
  CleanupBookkeepingParams,
  RequesterSettleWakeEvaluation,
  RequesterSettleWakeWait,
  SubagentCleanupResume,
  SubagentLifecycleOptions,
} from "./subagent-registry-lifecycle-context.js";
import {
  finalizeResumedAnnounceGiveUp,
  resumeSubagentAfterDrain,
} from "./subagent-registry-lifecycle-finalize-cleanup.js";
import {
  retireSubagentObligationsInContext,
  scheduleRequesterSettleWake,
} from "./subagent-registry-lifecycle-wake.js";
import {
  getCurrentSubagentRunOwner,
  immutableSubagentRun,
  subagentRuns,
} from "./subagent-registry-memory.js";
import {
  assertSubagentRegistryWriteSourceCurrent,
  mutateSubagentRuns,
  SubagentRegistryMutationRejectedError,
} from "./subagent-registry-persistence.js";
import { subscribeSubagentRunChanges } from "./subagent-registry-publication.js";
import { hasPendingRequesterSettlement } from "./subagent-registry-requester-wake-mutation.js";
import {
  adoptSubagentRunForRequesterTurnInRuns,
  commitRequesterTransfer,
  hasSingleRunWakeBatch,
  markRequesterTurnYieldedInRuns,
  readAbandonedRequesterYield,
  settleRequesterTurnAfterSessionSpawns,
  type RequesterInitialTransfer,
} from "./subagent-registry-requester-yield.js";
import { startRequesterWaitTypingSafely } from "./subagent-registry-typing.js";
import type {
  SubagentCompletionRequest,
  SubagentRunRecord,
  SubagentSessionEffects,
} from "./subagent-registry.types.js";
import { isSubagentPausedByYield } from "./subagent-requester-turn-custody.js";
import {
  compareSubagentRunGeneration,
  copySubagentRunRuntimeOwner,
  getSubagentRunRuntimeKey,
  isSameSubagentRunOwner,
} from "./subagent-run-generation.js";
import {
  captureSubagentChildCleanupSource,
  type SubagentChildSessionCleanupSource,
} from "./subagent-session-cleanup.js";
import { shouldSuppressSubagentSessionEffects } from "./subagent-session-effects-policy.js";

export type { SubagentLifecycleOptions } from "./subagent-registry-lifecycle-context.js";

export class SubagentSessionCleanupRevocationChangedError extends SubagentRegistryMutationRejectedError {
  override name = "SubagentSessionCleanupRevocationChangedError";
}

const BACKGROUND_LIFECYCLE_CONCURRENCY = 2;

const COMPLETION_SETTLING_ERROR = "Subagent completion is still settling; retry the session reset.";

const ownsSessionEffects = (entry: SubagentRunRecord): boolean =>
  entry.execution.status === "terminal" &&
  !isSubagentPausedByYield(entry) &&
  entry.execution.suppressSessionEffects !== true;

type TrackedRuntimeRun = {
  identity: object;
  entry: SubagentRunRecord;
  order: number;
  keys: readonly string[];
};

export class SubagentLifecycleController {
  readonly childSessionCleanupSources = new Map<object, SubagentChildSessionCleanupSource>();
  readonly scheduledResumeTimers = new Map<object, SubagentCleanupResume>();
  readonly cleanupFailureCounts = new WeakMap<object, number>();
  readonly activeRequesterSettleWakes = new Map<string, RequesterSettleWakeEvaluation>();
  readonly waitingRequesterSettleWakes = new Map<string, RequesterSettleWakeWait>();
  private readonly restoredRequesterSettleWakeRuns = new Set<object>();
  private readonly backgroundWorkLimits = new WeakMap<object, ReturnType<typeof pLimit>>();
  private readonly terminalCompletionLocks = new Map<object, Promise<void>>();
  private readonly pendingRequesterTransfers = new WeakSet<object>();
  private readonly terminalSessionEffects = new WeakMap<object, SubagentSessionEffects>();
  private readonly cleanupGenerations = new WeakMap<object, number>();
  readonly progressEndedEntries = new WeakSet<object>();
  readonly cleanupReservations = new Set<object>();
  readonly activeCleanupAttempts = new Map<object, number>();

  private readonly runtimeRuns = new Map<object, TrackedRuntimeRun>();
  private readonly runtimeRunsById = new Map<string, Set<TrackedRuntimeRun>>();
  private nextRuntimeRunOrder = 0;
  private readonly terminalEffectUsers = new Map<object, number>();
  private stopRuntimePruning?: () => void;

  constructor(readonly options: SubagentLifecycleOptions) {}

  readonly captureChildCleanupSource = (
    entry: SubagentRunRecord,
    currentSession: Parameters<typeof captureSubagentChildCleanupSource>[2],
  ): ReturnType<typeof captureSubagentChildCleanupSource> => {
    // Archive-only cleanup has no live attempt to enroll this receipt for pruning.
    this.trackRun(entry);
    return captureSubagentChildCleanupSource(
      this.childSessionCleanupSources,
      entry,
      currentSession,
    );
  };

  private trackRun(entry: SubagentRunRecord): object {
    this.stopRuntimePruning ??= subscribeSubagentRunChanges("projection", ({ runIds }) =>
      this.pruneRetiredRuns(runIds),
    );
    const identity = getSubagentRunRuntimeKey(entry);
    let tracked = this.runtimeRuns.get(identity);
    if (!tracked) {
      tracked = { identity, entry, order: this.nextRuntimeRunOrder++, keys: [] };
      this.runtimeRuns.set(identity, tracked);
    }
    this.updateRuntimeRun(tracked, entry);
    return identity;
  }

  private updateRuntimeRun(tracked: TrackedRuntimeRun, entry: SubagentRunRecord | undefined): void {
    if (tracked.keys.length && tracked.entry === entry && Object.isFrozen(entry)) {
      return;
    }
    const keys = entry ? [entry.runId] : [];
    if (entry?.collect && entry.swarmRunId && !keys.includes(entry.swarmRunId)) {
      keys.push(entry.swarmRunId);
    }
    for (const id of tracked.keys) {
      if (keys.includes(id)) {
        continue;
      }
      const bucket = this.runtimeRunsById.get(id);
      bucket?.delete(tracked);
      if (bucket?.size === 0) {
        this.runtimeRunsById.delete(id);
      }
    }
    for (const id of keys) {
      if (tracked.keys.includes(id)) {
        continue;
      }
      let bucket = this.runtimeRunsById.get(id);
      if (!bucket) {
        bucket = new Set();
        this.runtimeRunsById.set(id, bucket);
      }
      bucket.add(tracked);
    }
    tracked.keys = keys;
    if (entry) {
      tracked.entry = entry;
    }
  }

  private changedRuntimeRuns(runIds: readonly string[]): Iterable<TrackedRuntimeRun> {
    const candidates = new Set<TrackedRuntimeRun>();
    for (const id of runIds) {
      for (const tracked of this.runtimeRunsById.get(id) ?? []) {
        candidates.add(tracked);
      }
      const entry = this.options.runs.get(id);
      const tracked = entry && this.runtimeRuns.get(getSubagentRunRuntimeKey(entry));
      if (tracked) {
        candidates.add(tracked);
      }
    }
    return candidates.size < 2
      ? candidates
      : [...candidates].toSorted((left, right) => left.order - right.order);
  }

  pruneRetiredRuns = (changedRunIds?: readonly string[]): void => {
    const candidates = changedRunIds
      ? this.changedRuntimeRuns(changedRunIds)
      : this.runtimeRuns.values();
    for (const tracked of candidates) {
      const { identity, entry: observed } = tracked;
      const current = getCurrentSubagentRunOwner(this.options.runs, observed);
      if (current) {
        this.updateRuntimeRun(tracked, current);
      }
      if (
        (current && getSubagentRunRuntimeKey(current) === identity) ||
        this.terminalEffectUsers.has(identity) ||
        this.cleanupReservations.has(identity) ||
        this.activeCleanupAttempts.has(identity) ||
        hasPendingRequesterSettlement(this, observed)
      ) {
        continue;
      }
      this.runtimeRuns.delete(identity);
      this.updateRuntimeRun(tracked, undefined);
      this.childSessionCleanupSources.delete(identity);
      this.options.resumedRuns.delete(identity);
      this.restoredRequesterSettleWakeRuns.delete(identity);
      for (const [scope, waiting] of this.waitingRequesterSettleWakes) {
        if (getSubagentRunRuntimeKey(waiting.entry) === identity) {
          if (waiting.timer) {
            clearTimeout(waiting.timer);
          }
          this.waitingRequesterSettleWakes.delete(scope);
        }
      }
    }
  };

  newerGenerationOwnsSession(entry: SubagentRunRecord): boolean {
    const current = getCurrentSubagentRunOwner(this.options.runs, entry) ?? entry;
    if (current.killReconciliation?.supersededAt !== undefined) {
      return true;
    }
    const latest = this.options.getLatestRunForChildSession(
      current.childSessionKey,
      (candidate) => candidate.runId !== current.runId,
      current.childAgentId,
    );
    return latest !== null && compareSubagentRunGeneration(latest, current) > 0;
  }

  bindTerminalSessionEffects(entry: SubagentRunRecord, effects?: SubagentSessionEffects): void {
    if (effects) {
      this.terminalSessionEffects.set(this.trackRun(entry), effects);
    }
  }

  private liveRow(entry: SubagentRunRecord): SubagentRunRecord | undefined {
    return (
      this.options.runs.get(entry.runId) ?? getCurrentSubagentRunOwner(this.options.runs, entry)
    );
  }

  private sessionEffectsSuppressed(entry: SubagentRunRecord): boolean {
    const current = this.liveRow(entry);
    return (
      (current !== undefined && !isSameSubagentRunOwner(current, entry)) ||
      this.newerGenerationOwnsSession(entry) ||
      shouldSuppressSubagentSessionEffects(current ?? entry)
    );
  }

  async shouldSuppressSessionEffects(
    entry: SubagentRunRecord,
    prospectiveEffects?: SubagentSessionEffects,
  ): Promise<boolean> {
    const boundEffects = this.terminalSessionEffects.get(getSubagentRunRuntimeKey(entry));
    const effects = prospectiveEffects ?? boundEffects;
    return (
      this.sessionEffectsSuppressed(entry) ||
      (await effects?.isCurrent()) === false ||
      this.terminalSessionEffects.get(getSubagentRunRuntimeKey(entry)) !== boundEffects ||
      this.sessionEffectsSuppressed(entry)
    );
  }

  sessionEffectsHostCurrent(entry: SubagentRunRecord): boolean {
    if (this.sessionEffectsSuppressed(entry)) {
      return false;
    }
    try {
      this.terminalSessionEffects.get(getSubagentRunRuntimeKey(entry))?.assertHostCurrent();
      return true;
    } catch {
      return false;
    }
  }

  getSessionEffects(entry: SubagentRunRecord): SubagentSessionEffects | undefined {
    return this.terminalSessionEffects.get(getSubagentRunRuntimeKey(entry));
  }

  async acquireTerminalCompletionLock(runId: string): Promise<() => void> {
    const entry = this.options.runs.get(runId);
    if (!entry) {
      return () => {};
    }
    const owner = getSubagentRunRuntimeKey(entry);
    const previous = this.terminalCompletionLocks.get(owner) ?? Promise.resolve();
    const { promise: current, resolve: releaseLock } = createDeferredCore();
    this.terminalCompletionLocks.set(owner, current);
    await previous;
    return () => {
      releaseLock();
      if (this.terminalCompletionLocks.get(owner) === current) {
        this.terminalCompletionLocks.delete(owner);
      }
    };
  }

  async revokeTerminalSessionEffects(
    entries: Iterable<SubagentRunRecord>,
    assertCurrent?: () => void,
  ): Promise<void> {
    const selected = new Map([...entries].map((entry) => [entry.runId, entry]));
    await mutateSubagentRuns(
      [...selected.keys()],
      (rows) => {
        const postimages = new Map<string, SubagentRunRecord>();
        for (const [runId, expected] of selected) {
          const entry = rows.get(runId);
          if (!entry) {
            continue;
          }
          if (!isSameSubagentRunOwner(entry, expected)) {
            throw new SubagentRegistryMutationRejectedError(
              "Subagent cleanup owner changed before reset",
            );
          }
          this.assertCompletionSettled(entry);
          if (ownsSessionEffects(entry)) {
            postimages.set(runId, {
              ...entry,
              execution: { ...entry.execution, suppressSessionEffects: true },
            });
          }
        }
        return { value: undefined, postimages };
      },
      { runs: this.options.runs, assertCurrent },
    );
  }

  private assertCompletionSettled(entry: SubagentRunRecord): void {
    if (this.terminalCompletionLocks.has(getSubagentRunRuntimeKey(entry))) {
      throw new Error(COMPLETION_SETTLING_ERROR);
    }
  }

  assertTerminalSessionEffectsRevoked(currentEntries: Iterable<SubagentRunRecord>): void {
    for (const entry of currentEntries) {
      this.assertCompletionSettled(entry);
      if (ownsSessionEffects(entry)) {
        throw new SubagentSessionCleanupRevocationChangedError(
          "Subagent cleanup revocation changed before reset",
        );
      }
    }
  }

  scheduleResume = (
    entry: SubagentRunRecord,
    delayMs: number,
    stateContext?: OpenClawStateWorkerContext,
    resumeOptions?: { waitForRegistryOutcome?: boolean },
  ) => scheduleResumeSubagentRun(this, entry, delayMs, undefined, stateContext, resumeOptions);

  clearRuntimeState = () => {
    for (const { timer } of this.scheduledResumeTimers.values()) {
      clearTimeout(timer);
    }
    this.scheduledResumeTimers.clear();
    this.activeRequesterSettleWakes.clear();
    for (const waiting of this.waitingRequesterSettleWakes.values()) {
      if (waiting.timer) {
        clearTimeout(waiting.timer);
      }
    }
    this.waitingRequesterSettleWakes.clear();
    this.restoredRequesterSettleWakeRuns.clear();
    this.cleanupReservations.clear();
    this.runtimeRuns.clear();
    this.runtimeRunsById.clear();
    this.nextRuntimeRunOrder = 0;
    this.childSessionCleanupSources.clear();
    this.stopRuntimePruning?.();
    this.stopRuntimePruning = undefined;
  };

  bumpCleanupGeneration(entry: SubagentRunRecord): number {
    const identity = this.trackRun(entry);
    const generation = (this.cleanupGenerations.get(identity) ?? 0) + 1;
    this.cleanupGenerations.set(identity, generation);
    return generation;
  }

  incrementCleanupFailureCount(entry: SubagentRunRecord): number {
    const identity = this.trackRun(entry);
    const count = (this.cleanupFailureCounts.get(identity) ?? 0) + 1;
    this.cleanupFailureCounts.set(identity, count);
    return count;
  }

  isCleanupGeneration = (entry: SubagentRunRecord, generation: number): boolean =>
    this.cleanupGenerations.get(getSubagentRunRuntimeKey(entry)) === generation;
  private currentCleanupOwner(
    entry: SubagentRunRecord,
    generation: number,
  ): SubagentRunRecord | undefined {
    const current = getCurrentSubagentRunOwner(this.options.runs, entry);
    return current &&
      !isSubagentPausedByYield(current) &&
      this.isCleanupGeneration(entry, generation)
      ? current
      : undefined;
  }
  isCleanupGenerationCurrent = (entry: SubagentRunRecord, generation: number): boolean =>
    this.currentCleanupOwner(entry, generation) !== undefined;
  isCleanupAttemptCurrent = (entry: SubagentRunRecord, generation: number): boolean =>
    this.currentCleanupOwner(entry, generation)?.cleanupHandled === true;
  captureActiveCleanupForReadback = (entry: SubagentRunRecord): (() => void) => {
    const identity = getSubagentRunRuntimeKey(entry);
    const generation = this.cleanupGenerations.get(identity);
    if (generation === undefined) {
      return () => {};
    }
    const readbackOwner = () => {
      if (!this.activeCleanupAttempts.has(identity)) {
        const retry = this.scheduledResumeTimers.get(identity);
        if (
          retry?.historyGeneration === undefined ||
          !this.isCleanupGeneration(entry, retry.historyGeneration)
        ) {
          return undefined;
        }
      }
      return this.currentCleanupOwner(entry, generation);
    };
    if (readbackOwner()?.cleanupHandled !== true) {
      return () => {};
    }
    return () => {
      const current = readbackOwner();
      if (
        !current ||
        current.cleanupHandled ||
        current.cleanupCompletedAt ||
        isDeliverySuspended(current)
      ) {
        return;
      }
      // Disk normalization resets this flag for startup; a live attempt still owns it.
      this.options.runs.set(
        current.runId,
        immutableSubagentRun(
          copySubagentRunRuntimeOwner(current, { ...current, cleanupHandled: true }),
        ),
      );
    };
  };
  isTerminalTailActive = (entry: SubagentRunRecord): boolean => {
    const identity = getSubagentRunRuntimeKey(entry);
    return (
      this.terminalEffectUsers.has(identity) ||
      this.cleanupReservations.has(identity) ||
      this.activeCleanupAttempts.has(identity) ||
      this.scheduledResumeTimers.has(identity)
    );
  };
  isCleanupOwnerCurrent = (entry: SubagentRunRecord): boolean => {
    const current = this.liveRow(entry);
    return (
      (current === undefined || isSameSubagentRunOwner(current, entry)) &&
      !isSubagentPausedByYield(current ?? entry)
    );
  };
  isEndedHookOwnerCurrent = (entry: SubagentRunRecord): boolean =>
    this.isCleanupOwnerCurrent(entry) && !this.newerGenerationOwnsSession(entry);

  isTerminalExecutionCurrent = (entry: SubagentRunRecord): boolean => {
    const current = getCurrentSubagentRunOwner(this.options.runs, entry);
    return (
      current !== undefined &&
      current.execution.status === "terminal" &&
      !isSubagentPausedByYield(current) &&
      !current.killIntent &&
      current.endedReason === entry.endedReason &&
      current.execution.outcome?.status === entry.execution.outcome?.status &&
      current.execution.outcome?.error === entry.execution.outcome?.error
    );
  };
  runRequesterSettleWake = (
    entry: SubagentRunRecord,
    run: (releasePreparation: () => void) => Promise<unknown>,
    isCurrent: () => boolean,
  ): Promise<unknown> => {
    this.trackRun(entry);
    // A frozen single-run dispatch has its own wake scope. An unbatched wake can
    // share a scope with a live completion. A pending receipt can finish even
    // after the committed write has removed the child.
    const wake = entry.requesterSettleWake;
    const replay =
      wake?.status === "dispatching" &&
      wake.pauseNotice === undefined &&
      hasSingleRunWakeBatch(entry) &&
      !hasPendingRequesterSettlement(this, entry);
    const runCurrent = async (releasePreparation: () => void) => {
      try {
        if (!isCurrent()) {
          return undefined;
        }
        if (replay) {
          const current = getCurrentSubagentRunOwner(this.options.runs, entry);
          if (!isDeepStrictEqual(current?.requesterSettleWake, wake)) {
            return undefined;
          }
        }
        return await run(releasePreparation);
      } finally {
        this.pruneRetiredRuns([entry.runId]);
      }
    };
    return withoutGatewayToolCallerIdentity(() =>
      runWithGatewayDetachedWorkContinuation(() => {
        if (!replay && !this.restoredRequesterSettleWakeRuns.has(getSubagentRunRuntimeKey(entry))) {
          return runCurrent(() => {});
        }
        return this.runBackgroundWork(entry, runCurrent);
      }, "subagents:lifecycle-wake"),
    );
  };

  runBackgroundWork = <T>(
    entry: SubagentRunRecord,
    run: (releasePreparation: () => void) => Promise<T>,
  ): Promise<T> => {
    const resolve = getGatewayContextResolver(entry);
    const owner = (resolve && getCanonicalGatewayContextResolver(resolve)) ?? resolve ?? this;
    let limit = this.backgroundWorkLimits.get(owner);
    if (!limit) {
      limit = pLimit(BACKGROUND_LIFECYCLE_CONCURRENCY);
      this.backgroundWorkLimits.set(owner, limit);
    }
    const result = createDeferredCore<T>();
    const released = createDeferredCore();
    void limit(async () => {
      const work = run(() => released.resolve());
      void work.then(result.resolve, result.reject);
      await Promise.race([work.catch(() => {}), released.promise]);
    }).catch(result.reject);
    return result.promise;
  };

  completeSubagentRun = async (completeParams: SubagentCompletionRequest) => {
    await runWithGatewayIndependentRootWorkContinuation(async () => {
      const entry = completeParams.expectedEntry
        ? getCurrentSubagentRunOwner(this.options.runs, completeParams.expectedEntry)
        : this.options.runs.get(completeParams.runId);
      const identity = entry && this.trackRun(entry);
      if (identity) {
        this.terminalEffectUsers.set(identity, (this.terminalEffectUsers.get(identity) ?? 0) + 1);
      }
      try {
        await completeSubagentRunAttempt(this, completeParams);
      } finally {
        if (identity) {
          const count = (this.terminalEffectUsers.get(identity) ?? 1) - 1;
          if (count) {
            this.terminalEffectUsers.set(identity, count);
          } else {
            this.terminalEffectUsers.delete(identity);
          }
        }
        this.pruneRetiredRuns([completeParams.runId]);
      }
    }, "subagents:lifecycle-complete");
  };

  completeCleanupBookkeeping = (params: CleanupBookkeepingParams) =>
    completeCleanupBookkeeping(this, params);

  resumeAncestorCleanup = (settledEntry: SubagentRunRecord): void =>
    resumeAncestorCleanup(this, settledEntry);

  finalizeResumedAnnounceGiveUp = (params: Parameters<typeof finalizeResumedAnnounceGiveUp>[1]) =>
    finalizeResumedAnnounceGiveUp(this, params);

  resumeAfterDrain = (
    runId: string,
    entry: SubagentRunRecord,
    stateContext: OpenClawStateWorkerContext,
  ) => resumeSubagentAfterDrain(this, runId, entry, stateContext);

  markRequesterSettleWakeRestored = (entry: SubagentRunRecord): void => {
    const current = getCurrentSubagentRunOwner(this.options.runs, entry);
    if (current) {
      this.restoredRequesterSettleWakeRuns.add(this.trackRun(current));
    }
  };

  recoverAbandonedRequesterYield = (entry: SubagentRunRecord): boolean => {
    const abandoned = readAbandonedRequesterYield(this.options.runs, entry);
    if (!abandoned) {
      return false;
    }
    void this.runRequesterSettleWake(
      entry,
      async () => {
        const { requesterSessionKey, requesterAgentId } = abandoned;
        const requester = await loadRequesterSessionEntry(requesterSessionKey, requesterAgentId);
        const state = await import("../announce/subagent-announce.requester-settle-state.js");
        if (
          !state.isRequesterStopped(requester) &&
          !this.pendingRequesterTransfers.has(getSubagentRunRuntimeKey(entry))
        ) {
          await this.settleRequesterTurnAfterSessionSpawns(abandoned, "restore");
        }
      },
      () => true,
    ).catch((error: unknown) => {
      if (!isGatewayRestartDrainError(error)) {
        this.options.warn("failed to settle an abandoned requester yield", {
          runId: entry.runId,
          error,
        });
      }
    });
    return true;
  };

  resumeRequesterSettleWake = (runId: string, entry: SubagentRunRecord) => {
    this.trackRun(entry);
    if (!this.recoverAbandonedRequesterYield(entry)) {
      scheduleRequesterSettleWake(this, runId, entry, undefined, true);
    }
  };

  resumePendingRequesterSettlements = (): boolean => {
    this.pruneRetiredRuns();
    let pending = false;
    for (const { entry } of this.runtimeRuns.values()) {
      if (hasPendingRequesterSettlement(this, entry)) {
        pending = true;
        this.resumeRequesterSettleWake(entry.runId, entry);
      }
    }
    return pending;
  };

  retireSubagentObligations = (
    entry: SubagentRunRecord,
    assertCurrent: () => void,
    options?: Parameters<typeof retireSubagentObligationsInContext>[3],
  ) => retireSubagentObligationsInContext(this, entry, assertCurrent, options);

  adoptSubagentRunForRequesterTurn = (
    params: Omit<Parameters<typeof adoptSubagentRunForRequesterTurnInRuns>[0], "runs">,
  ) => {
    if (this.newerGenerationOwnsSession(params.expected)) {
      return Promise.resolve(undefined);
    }
    return adoptSubagentRunForRequesterTurnInRuns({
      ...params,
      runs: this.options.runs,
      assertCurrent: () =>
        subagentRuns.runWithCompletionAuthority(params.expected, () => {
          params.assertCurrent();
          if (this.newerGenerationOwnsSession(params.expected)) {
            throw new Error("Steered completion no longer owns its execution");
          }
        }),
    }).then((accepted) => {
      if (accepted) {
        startRequesterWaitTypingSafely({
          requesterSessionKey: params.requesterSessionKey,
          requesterAgentId: params.requesterAgentId,
        });
      }
      return accepted;
    });
  };

  private prepareRequesterInitialTransfer(
    assertCurrent?: () => void,
    stateContext = captureOpenClawStateWorkerContext(),
  ): RequesterInitialTransfer {
    return async (params) => {
      const identities = params.entries.map(getSubagentRunRuntimeKey);
      if (identities.some((identity) => this.pendingRequesterTransfers.has(identity))) {
        throw new Error("Another requester transfer is already pending");
      }
      for (const identity of identities) {
        this.pendingRequesterTransfers.add(identity);
      }
      try {
        await commitRequesterTransfer(params, {
          runs: this.options.runs,
          stateContext,
          assertCurrent: () => {
            assertSubagentRegistryWriteSourceCurrent(stateContext);
            assertCurrent?.();
          },
        });
      } finally {
        for (const identity of identities) {
          this.pendingRequesterTransfers.delete(identity);
        }
      }
    };
  }

  markRequesterTurnYielded = async (args: {
    requesterSessionKey: string;
    requesterAgentId?: string;
    requesterTurnRunId: string;
    assertCurrent?: () => void;
    stateContext?: OpenClawStateWorkerContext;
    preparedAuthority?: PreparedRequesterCronAuthority | null;
  }) => {
    const ownsPreparation = args.preparedAuthority === undefined;
    const preparedAuthority =
      args.preparedAuthority === undefined
        ? prepareRequesterCronAuthority(args)
        : args.preparedAuthority;
    try {
      return await markRequesterTurnYieldedInRuns({
        ...args,
        preparedAuthority: preparedAuthority ?? null,
        runs: this.options.runs,
        transfer: this.prepareRequesterInitialTransfer(() => {
          args.assertCurrent?.();
          preparedAuthority?.assertCurrent();
        }, args.stateContext),
      });
    } finally {
      const release = ownsPreparation ? preparedAuthority?.release() : undefined;
      if (release) {
        await release;
      }
    }
  };

  settleRequesterTurnAfterSessionSpawns = (
    args: {
      requesterSessionKey: string;
      requesterAgentId?: string;
      requesterTurnRunId: string;
      requesterYielded: boolean;
      acceptedSessionSpawns: readonly AcceptedSessionSpawn[];
      progressPresentation?: ProgressContinuationState;
      assertCurrent?: () => void;
      stateContext?: OpenClawStateWorkerContext;
    },
    source: "live" | "restore" = "live",
  ) =>
    settleRequesterTurnAfterSessionSpawns({
      ...args,
      abandoned: source === "restore",
      runs: this.options.runs,
      transfer: this.prepareRequesterInitialTransfer(args.assertCurrent, args.stateContext),
      schedule: (runId, entry, kind) => {
        this.trackRun(entry);
        if (kind === "completion") {
          if (!this.cleanupFailureCounts.has(getSubagentRunRuntimeKey(entry))) {
            this.options.resumedRuns.delete(getSubagentRunRuntimeKey(entry));
            this.options.resumeSubagentRun(runId);
          }
          return;
        }
        if (source === "restore") {
          this.markRequesterSettleWakeRestored(entry);
        }
        scheduleRequesterSettleWake(this, runId, entry, undefined, source === "restore");
      },
    });

  startSubagentAnnounceCleanupFlow = (entry: SubagentRunRecord): boolean =>
    startSubagentAnnounceCleanupFlow(this, entry);
}
