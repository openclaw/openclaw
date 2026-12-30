import { enqueueSystemEventRaw as enqueueSystemEvent } from "../../infra/system-events.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { runWithGatewayDetachedWorkAdmission } from "../../process/gateway-work-admission.js";
import { resolveContinuationRuntimeConfig } from "./config.js";
import type {
  DelegateDispatchParams,
  DelegateDispatchResult,
} from "./delegate-dispatch-contract.js";
// Continuation (karmaterminal): detached re-entries re-admit on the current plugin generation.
import { runOnCurrentPluginGeneration } from "./detached-generation.js";
import {
  registerContinuationTimerHandle,
  retainContinuationTimerRef,
  unregisterContinuationTimerHandle,
} from "./state.js";

const log = createSubsystemLogger("continuation/delegate-dispatch");
export const DELEGATE_DISPATCH_RETRY_MS = 30_000;

type DispatchToolDelegates = (params: DelegateDispatchParams) => Promise<DelegateDispatchResult>;

type DelegateDispatchHedgeParams = Pick<
  DelegateDispatchParams,
  | "chainState"
  | "ctx"
  | "maxChainLength"
  | "config"
  | "loadFreshChainState"
  | "applyDelegateChainTokensFold"
  | "chainTokensFoldScope"
  | "chainTokensFoldCountedCohortIds"
  | "persistChainState"
  | "persistBeforeTerminalCommit"
  | "freshSpawnRequesterOccurrence"
  | "recoverRunningDelegates"
  | "queuedCreatedAtOrBefore"
  | "queuedOriginRunIds"
  | "includeRunningUpdatedAtOrBefore"
>;

// Per-session hedge timer for re-checking unmatured pending delegates in fully
// quiet channels. Re-arming preserves the earliest pending deadline.
type DelegateDispatchHedge = {
  handle: NodeJS.Timeout;
  fireAt: number;
  params: DelegateDispatchHedgeParams;
  dispatchToolDelegates: DispatchToolDelegates;
};

const hedgeTimers = new Map<string, DelegateDispatchHedge>();

/** Whether a hedge timer will still dispatch this session's queued delegates. */
export function hasDelegateDispatchHedge(sessionKey: string): boolean {
  return hedgeTimers.has(sessionKey);
}

export function clearDelegateDispatchHedge(sessionKey: string): void {
  const existing = hedgeTimers.get(sessionKey);
  if (existing) {
    clearTimeout(existing.handle);
    hedgeTimers.delete(sessionKey);
    unregisterContinuationTimerHandle(sessionKey, existing.handle);
  }
}

function formatErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// An unset incoming field must not erase what an earlier arm supplied: a merged
// hedge that still claims "applyDelegateChainTokensFold" without its
// persist/load callbacks reads as "foldWithoutPersist" in dispatch, which
// force-claims not-yet-due delegates and loses the folded chain cost. The two
// cutoffs below are merged explicitly and stay unaffected.
function definedEntriesOnly(params: DelegateDispatchHedgeParams): DelegateDispatchHedgeParams {
  const entries = Object.entries(params).filter(([, value]) => value !== undefined);
  // SAFETY: filtering out undefined values keeps every remaining key's value type intact.
  return Object.fromEntries(entries) as DelegateDispatchHedgeParams;
}

function surfaceHedgeDispatchFailure(sessionKey: string, errorMessage: string): void {
  try {
    enqueueSystemEvent(
      `[system:continuation-warning] Hedge-timer dispatch failed; queued delegates may be orphaned. Error: ${errorMessage}. Re-issue continue_delegate if the work is still needed.`,
      { sessionKey, trusted: true },
    );
  } catch (err) {
    log.error(
      `[continuation:delegate-hedge-event-error] error=${formatErrorMessage(err)} session=${sessionKey}`,
    );
  }
}

function mergeOptionalUpperBound(
  existing: number | undefined,
  incoming: number | undefined,
): number | undefined {
  return existing === undefined || incoming === undefined
    ? undefined
    : Math.max(existing, incoming);
}

function mergeHedgeParams(
  existing: DelegateDispatchHedgeParams,
  incoming: DelegateDispatchHedgeParams,
): DelegateDispatchHedgeParams {
  // Boot recovery's timer runs outside any request scope; a later arm keeps its Gateway.
  const resolveGatewayContext =
    incoming.ctx.resolveGatewayContext ?? existing.ctx.resolveGatewayContext;
  const merged: DelegateDispatchHedgeParams = {
    ...existing,
    ...definedEntriesOnly(incoming),
    ctx: { ...incoming.ctx, ...(resolveGatewayContext ? { resolveGatewayContext } : {}) },
    ...(existing.applyDelegateChainTokensFold || incoming.applyDelegateChainTokensFold
      ? { applyDelegateChainTokensFold: true }
      : {}),
    ...(existing.persistBeforeTerminalCommit || incoming.persistBeforeTerminalCommit
      ? { persistBeforeTerminalCommit: true }
      : {}),
    ...(existing.chainTokensFoldCountedCohortIds || incoming.chainTokensFoldCountedCohortIds
      ? {
          chainTokensFoldCountedCohortIds: [
            ...new Set([
              ...(existing.chainTokensFoldCountedCohortIds ?? []),
              ...(incoming.chainTokensFoldCountedCohortIds ?? []),
            ]),
          ],
        }
      : {}),
    ...(existing.recoverRunningDelegates || incoming.recoverRunningDelegates
      ? { recoverRunningDelegates: true }
      : {}),
  };
  const queuedCreatedAtOrBefore = mergeOptionalUpperBound(
    existing.queuedCreatedAtOrBefore,
    incoming.queuedCreatedAtOrBefore,
  );
  const queuedOriginRunIds = [
    ...new Set([...(existing.queuedOriginRunIds ?? []), ...(incoming.queuedOriginRunIds ?? [])]),
  ];
  if (queuedCreatedAtOrBefore === undefined) {
    delete merged.queuedCreatedAtOrBefore;
    delete merged.queuedOriginRunIds;
  } else {
    merged.queuedCreatedAtOrBefore = queuedCreatedAtOrBefore;
    if (queuedOriginRunIds.length > 0) {
      merged.queuedOriginRunIds = queuedOriginRunIds;
    } else {
      delete merged.queuedOriginRunIds;
    }
  }
  if (incoming.recoverRunningDelegates) {
    const includeRunningUpdatedAtOrBefore = existing.recoverRunningDelegates
      ? mergeOptionalUpperBound(
          existing.includeRunningUpdatedAtOrBefore,
          incoming.includeRunningUpdatedAtOrBefore,
        )
      : incoming.includeRunningUpdatedAtOrBefore;
    if (includeRunningUpdatedAtOrBefore === undefined) {
      delete merged.includeRunningUpdatedAtOrBefore;
    } else {
      merged.includeRunningUpdatedAtOrBefore = includeRunningUpdatedAtOrBefore;
    }
  }
  return merged;
}

export function armDelegateDispatchHedge(
  sessionKey: string,
  fireAt: number,
  params: DelegateDispatchHedgeParams,
  dispatchToolDelegates: DispatchToolDelegates,
): void {
  const existing = hedgeTimers.get(sessionKey);
  if (existing && existing.fireAt <= fireAt) {
    existing.params = mergeHedgeParams(existing.params, params);
    existing.dispatchToolDelegates = dispatchToolDelegates;
    return;
  }
  const mergedParams = existing ? mergeHedgeParams(existing.params, params) : params;
  clearDelegateDispatchHedge(sessionKey);
  const fireIn = Math.max(0, fireAt - Date.now());
  log.info(
    `[continuation:delegate-hedge-armed] fireIn=${fireIn}ms fireAt=${fireAt} session=${sessionKey}`,
  );
  retainContinuationTimerRef(sessionKey);
  const handle = setTimeout(() => {
    const hedge = hedgeTimers.get(sessionKey);
    if (hedge?.handle !== handle) {
      return;
    }
    hedgeTimers.delete(sessionKey);
    // Natural fire must release the same timer ref and handle as cancellation,
    // or continuation state remains alive after the hedge has done its work.
    unregisterContinuationTimerHandle(sessionKey, handle);
    log.info(`[continuation:delegate-hedge-fired] session=${sessionKey}`);
    const { params: activeParams, dispatchToolDelegates: activeDispatchToolDelegates } = hedge;
    // The timer inherits the arming caller's async work scope, which has usually
    // closed by now. The delayed dispatch owns a fresh detached scope.
    void runWithGatewayDetachedWorkAdmission(() =>
      // Continuation (karmaterminal): admit on the plugin generation current at fire time.
      runOnCurrentPluginGeneration(async () => {
        // Enforce the budget against the latest persisted chain state rather than
        // the snapshot captured when the hedge was armed.
        const refreshedChainState = activeParams.loadFreshChainState
          ? activeParams.loadFreshChainState()
          : activeParams.chainState;
        const result = await activeDispatchToolDelegates({
          sessionKey,
          chainState: refreshedChainState,
          ctx: activeParams.ctx,
          maxChainLength: activeParams.maxChainLength,
          // Caps stay those of the queuing turn. The cross-session gate is read now, so
          // turning it off also stops a delegate that was already waiting on this timer.
          ...(activeParams.config
            ? {
                config: {
                  ...activeParams.config,
                  crossSessionTargeting: resolveContinuationRuntimeConfig().crossSessionTargeting,
                },
              }
            : {}),
          loadFreshChainState: activeParams.loadFreshChainState,
          ...(activeParams.applyDelegateChainTokensFold
            ? { applyDelegateChainTokensFold: true }
            : {}),
          ...(activeParams.chainTokensFoldScope
            ? { chainTokensFoldScope: activeParams.chainTokensFoldScope }
            : {}),
          ...(activeParams.chainTokensFoldCountedCohortIds
            ? { chainTokensFoldCountedCohortIds: activeParams.chainTokensFoldCountedCohortIds }
            : {}),
          persistChainState: activeParams.persistChainState,
          ...(activeParams.persistBeforeTerminalCommit || activeParams.persistChainState
            ? { persistBeforeTerminalCommit: true }
            : {}),
          ...(activeParams.freshSpawnRequesterOccurrence
            ? { freshSpawnRequesterOccurrence: activeParams.freshSpawnRequesterOccurrence }
            : {}),
          ...(activeParams.recoverRunningDelegates ? { recoverRunningDelegates: true } : {}),
          ...(activeParams.queuedCreatedAtOrBefore !== undefined
            ? { queuedCreatedAtOrBefore: activeParams.queuedCreatedAtOrBefore }
            : {}),
          ...(activeParams.queuedOriginRunIds
            ? { queuedOriginRunIds: activeParams.queuedOriginRunIds }
            : {}),
          ...(activeParams.includeRunningUpdatedAtOrBefore !== undefined
            ? { includeRunningUpdatedAtOrBefore: activeParams.includeRunningUpdatedAtOrBefore }
            : {}),
        });
        if (
          activeParams.persistChainState &&
          (result.dispatched > 0 || result.rejected > 0) &&
          !result.chainStatePersistedBeforeTerminalCommit
        ) {
          await activeParams.persistChainState(result.chainState);
        }
      }),
    ).catch((err: unknown) => {
      const errorMessage = formatErrorMessage(err);
      log.error(`[continuation:delegate-hedge-error] error=${errorMessage} session=${sessionKey}`);
      surfaceHedgeDispatchFailure(sessionKey, errorMessage);
      try {
        armDelegateDispatchHedge(
          sessionKey,
          Date.now() + DELEGATE_DISPATCH_RETRY_MS,
          {
            ...activeParams,
            ...(activeParams.persistChainState ? { persistBeforeTerminalCommit: true } : {}),
            recoverRunningDelegates: true,
            includeRunningUpdatedAtOrBefore: Date.now(),
          },
          activeDispatchToolDelegates,
        );
      } catch (rearmErr) {
        log.error(
          `[continuation:delegate-hedge-rearm-error] error=${formatErrorMessage(rearmErr)} session=${sessionKey}`,
        );
      }
    });
  }, fireIn);
  registerContinuationTimerHandle(sessionKey, handle);
  handle.unref();
  hedgeTimers.set(sessionKey, {
    handle,
    fireAt,
    params: mergedParams,
    dispatchToolDelegates,
  });
}

/** Test-only: cancel pending hedge timers and clear the registry. */
export function resetDelegateDispatchHedgesForTests(): void {
  for (const [sessionKey, timer] of hedgeTimers) {
    clearTimeout(timer.handle);
    unregisterContinuationTimerHandle(sessionKey, timer.handle);
  }
  hedgeTimers.clear();
}
