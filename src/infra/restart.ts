import { abortPendingChannelReloads } from "../gateway/server-reload-generation.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  beginGatewayRestartSignalAdmission,
  getActiveGatewayRootWorkCount,
  isGatewayRestartDraining,
  rollbackGatewayRestartSignalFence,
  runWithGatewayIndependentRootWorkAdmission,
} from "../process/gateway-work-admission.js";
import { formatErrorMessage } from "./errors.js";
import { resolveGatewayRestartDeferralTimeoutMs } from "./restart-budget.js";
import { type GatewayRestartIntent, normalizeRestartIntentReason } from "./restart-intent.js";
import { pendingGatewayRestart } from "./restart-pending.js";
import {
  GatewayRestartRequest,
  PendingGatewayRestart,
  formatRestartAudit,
  normalizeGatewayRestartDelayMs,
  type RestartAuditInfo,
  type RestartDeferralHandle,
  type RestartDeferralHooks,
  type RestartEmitHooks,
  type GatewayRestartEmitResult,
  type ScheduledRestart,
} from "./restart-request.js";
import { restartGatewayViaSupervisor } from "./restart-supervisor.js";
import type { RestartAttempt } from "./restart.types.js";

export { normalizeSystemdUnit } from "./restart-supervisor.js";
export {
  normalizeGatewayRestartDelayMs,
  type GatewayRestartEmitter,
  type RestartDeferralHandle,
  type ScheduledRestart,
} from "./restart-request.js";

const RESTART_AUTH_GRACE_MS = 5000;
const DEFAULT_DEFERRAL_POLL_MS = 500;
const DEFAULT_DEFERRAL_STILL_PENDING_WARN_MS = 30_000;
const RESTART_COOLDOWN_MS = 30_000;

const restartLog = createSubsystemLogger("restart");

// Control-flow deadlines (SIGUSR2 grace, deferral caps, restart cooldown) run on
// the monotonic clock: a wall-clock step (NTP correction, VM suspend/resume)
// would otherwise extend authorization grace or fire/skip deferral timeouts.
const monotonicNow = () => performance.now();

let restartAuthorizedCount = 0;
let restartAuthorizedUntil = 0;
let externalRestartAllowed = false;
let preRestartCheck: (() => number) | null = null;
let unhandledRestartSignal = false;
let emittedRestartReason: string | undefined;
let emittedRestartIntent: GatewayRestartIntent | undefined;
// null marks "never emitted": a 0 sentinel would collide with the monotonic
// clock origin and impose a phantom cooldown during the first RESTART_COOLDOWN_MS
// of process life.
let lastRestartEmittedAt: number | null = null;
let pendingRestartDueAt = 0;
let pendingRestartReason: string | undefined;
let pendingRestartSuccessorOwner: GatewayRestartIntent["successorOwner"];
let pendingRestartUpdateRunId: GatewayRestartIntent["updateRunId"];
let pendingRestartRequest: PendingGatewayRestart | undefined;
let pendingRestartSkipDeferral = false;
let pendingRestartPreparing = false;
let restartTransientGeneration = 0;

function shouldPreferRestartReason(next?: string, current?: string): boolean {
  const isUpdateRestart = (reason?: string) => reason === "update.run" || reason === "update.auto";
  return isUpdateRestart(next) && !isUpdateRestart(current);
}

function coalesceUpdateRunId(
  current: GatewayRestartIntent["updateRunId"],
  incoming: GatewayRestartIntent["updateRunId"],
): GatewayRestartIntent["updateRunId"] {
  if (current === undefined) {
    return incoming;
  }
  return incoming === undefined || incoming === current ? current : null;
}

function clearPendingScheduledRestart(): void {
  clearTimeout(pendingGatewayRestart.timer ?? undefined);
  pendingGatewayRestart.timer = null;
  pendingRestartDueAt = 0;
  pendingRestartReason = undefined;
  pendingRestartSuccessorOwner = undefined;
  pendingRestartUpdateRunId = undefined;
  pendingRestartRequest = undefined;
  pendingRestartSkipDeferral = false;
  pendingRestartPreparing = false;
}

/** Releases a signal fence when the run loop rejects or fails to handle the signal. */
export function rollbackGatewayRestartSignalAdmission(): boolean {
  const lease = pendingGatewayRestart.signalAdmission;
  pendingGatewayRestart.signalAdmission = null;
  if (lease?.rollback()) {
    return true;
  }
  // A concurrent emission must never replace a live lease with a dead handle.
  // If that still happens, reopen the reversible fence directly so refused or
  // abandoned signals cannot wedge process admission forever.
  return rollbackGatewayRestartSignalFence();
}

function armPendingRestartTimer(requestedDueAt: number, nowMs: number): void {
  pendingGatewayRestart.timer = setTimeout(
    () => {
      const scheduledReason = pendingRestartReason;
      const scheduledSkipDeferral = pendingRestartSkipDeferral;
      const request = pendingRestartRequest;
      pendingGatewayRestart.timer = null;
      pendingRestartDueAt = 0;
      pendingRestartReason = undefined;
      pendingRestartSkipDeferral = false;
      pendingRestartPreparing = true;
      const pendingCheck = preRestartCheck;
      if (scheduledSkipDeferral || !pendingCheck) {
        void emitPreparedGatewayRestart(undefined, scheduledReason, undefined, {
          scheduledRequest: request,
        });
        return;
      }
      const deferralTimeoutMs = resolveGatewayRestartDeferralTimeoutMs();
      deferGatewayRestartUntilIdle(
        {
          getPendingCount: pendingCheck,
          maxWaitMs: deferralTimeoutMs,
          reason: scheduledReason,
          timeoutIntent: { force: true, ...(scheduledReason ? { reason: scheduledReason } : {}) },
        },
        request,
      );
    },
    Math.max(0, requestedDueAt - nowMs),
  );
}

function clearActiveDeferralPolls(): void {
  for (const poll of pendingGatewayRestart.deferralPolls) {
    clearInterval(poll);
  }
  pendingGatewayRestart.deferralPolls.clear();
}

export function resetGatewayRestartStateForInProcessRestart(): void {
  restartTransientGeneration += 1;
  restartAuthorizedCount = 0;
  restartAuthorizedUntil = 0;
  unhandledRestartSignal = false;
  emittedRestartReason = undefined;
  emittedRestartIntent = undefined;
  lastRestartEmittedAt = null;
  clearActiveDeferralPolls();
  clearPendingScheduledRestart();
  rollbackGatewayRestartSignalAdmission();
  // Fence the retiring lifecycle before a successor can create its reload generation.
  abortPendingChannelReloads();
}

/**
 * Register a callback that scheduleGatewayRestart checks before emitting SIGUSR2.
 * The callback should return the number of pending items (0 = safe to restart).
 */
export function setPreRestartDeferralCheck(fn: () => number): void {
  preRestartCheck = fn;
}

/** Emit one authorized restart per cycle; refuse unavailable or duplicate delivery. */
function emitGatewayRestart(reasonOverride?: string, intent?: GatewayRestartIntent): boolean {
  if (unhandledRestartSignal) {
    clearActiveDeferralPolls();
    clearPendingScheduledRestart();
    return false;
  }
  clearActiveDeferralPolls();
  clearPendingScheduledRestart();
  unhandledRestartSignal = true;
  emittedRestartReason = reasonOverride ?? intent?.reason ?? pendingRestartReason;
  emittedRestartIntent = intent;
  authorizeGatewayRestart();
  try {
    if (process.listenerCount("SIGUSR2") > 0) {
      // Signal path: let the run-loop's SIGUSR2 handler drive restart.
      // Works on all platforms including Windows when a listener is registered.
      process.emit("SIGUSR2");
    } else if (process.platform === "win32") {
      // On Windows with no SIGUSR2 listener, fall back to task-scheduler handoff.
      // triggerOpenClawRestart() uses schtasks to restart the gateway.
      const result = triggerOpenClawRestart();
      if (!result.ok) {
        // Roll back the cycle marker so future restart requests can still proceed.
        restartLog.warn("Windows scheduled task restart failed, token rolled back");
        return rollBackGatewayRestartEmission();
      }
      consumeGatewayRestartAuthorization();
      markGatewayRestartHandled();
    } else {
      // Embedded Gateways have no run loop; an unhandled SIGUSR2 would kill their host.
      restartLog.warn("Gateway restart unavailable: no restart handler; restart through the host.");
      return rollBackGatewayRestartEmission();
    }
  } catch {
    // Roll back the cycle marker so future restart requests can still proceed.
    return rollBackGatewayRestartEmission();
  }
  lastRestartEmittedAt = monotonicNow();
  return true;
}

/**
 * Emits while holding the signal-to-drain admission fence.
 *
 * The caller must already own root-work admission. Scheduled restarts use the
 * independent-root wrapper below; config reloads run inside their reload root.
 */
function emitGatewayRestartWithSignalAdmission(
  reasonOverride?: string,
  intent?: GatewayRestartIntent,
): boolean {
  let signalAdmission = pendingGatewayRestart.signalAdmission;
  if (!signalAdmission) {
    // Orphan fence: pending without a lease and without a delivered signal.
    // Reopen before acquiring so a lost lease cannot block all future emissions.
    if (!unhandledRestartSignal) {
      rollbackGatewayRestartSignalFence();
    }
    signalAdmission = beginGatewayRestartSignalAdmission();
    if (!signalAdmission) {
      // Another emission owns the fence, or one-way drain already closed admission.
      return false;
    }
    pendingGatewayRestart.signalAdmission = signalAdmission;
  }
  const hadUnconsumedRestartSignal = unhandledRestartSignal;
  const emitted = emitGatewayRestart(reasonOverride, intent);
  if (!emitted && !hadUnconsumedRestartSignal) {
    rollbackGatewayRestartSignalAdmission();
  }
  return emitted;
}

/** Closed restart result for owners that must distinguish coalescing from delivery failure. */
export function requestGatewayRestartWithSignalAdmission(
  reasonOverride?: string,
  intent?: GatewayRestartIntent,
): GatewayRestartEmitResult {
  const hadUnconsumedRestartSignal = unhandledRestartSignal;
  if (emitGatewayRestartWithSignalAdmission(reasonOverride, intent)) {
    return { status: "emitted" };
  }
  return { status: hadUnconsumedRestartSignal ? "coalesced" : "failed" };
}

function resetRestartAuthorizationIfExpired(now = monotonicNow()) {
  if (restartAuthorizedCount <= 0 || now <= restartAuthorizedUntil) {
    return;
  }
  restartAuthorizedCount = 0;
  restartAuthorizedUntil = 0;
}

export function setGatewayRestartPolicy(opts?: { allowExternal?: boolean }) {
  externalRestartAllowed = opts?.allowExternal === true;
}

export function isGatewayRestartExternallyAllowed() {
  return externalRestartAllowed;
}

function authorizeGatewayRestart() {
  const expiresAt = monotonicNow() + RESTART_AUTH_GRACE_MS;
  restartAuthorizedCount += 1;
  if (expiresAt > restartAuthorizedUntil) {
    restartAuthorizedUntil = expiresAt;
  }
}

export function consumeGatewayRestartAuthorization(): boolean {
  resetRestartAuthorizationIfExpired();
  if (restartAuthorizedCount <= 0) {
    return false;
  }
  restartAuthorizedCount -= 1;
  if (restartAuthorizedCount <= 0) {
    restartAuthorizedUntil = 0;
  }
  return true;
}

export function peekGatewayRestartReason(): string | undefined {
  return unhandledRestartSignal ? emittedRestartReason : undefined;
}

/**
 * Reads and clears only the in-memory intent for the current emitted SIGUSR2 cycle.
 * The restart reason and pending signal are cleared by markGatewayRestartHandled().
 */
export function consumeGatewayRestartIntent(): GatewayRestartIntent | null {
  if (!unhandledRestartSignal) {
    return null;
  }
  const intent = emittedRestartIntent ?? null;
  emittedRestartIntent = undefined;
  return intent;
}

/**
 * Mark the currently emitted SIGUSR2 restart cycle as consumed by the run loop.
 * This explicitly advances the cycle state instead of resetting emit guards inside
 * consumeGatewayRestartAuthorization().
 */
export function markGatewayRestartHandled(): void {
  if (unhandledRestartSignal) {
    unhandledRestartSignal = false;
    emittedRestartReason = undefined;
    emittedRestartIntent = undefined;
  }
  // Accepted handlers first promote the fence to one-way restart drain, so
  // this rollback becomes a no-op there. Rejected or test-only handlers must
  // reopen admission or the next restart/root would wait forever.
  rollbackGatewayRestartSignalAdmission();
}

function rollBackGatewayRestartEmission(): false {
  unhandledRestartSignal = false;
  emittedRestartReason = undefined;
  emittedRestartIntent = undefined;
  consumeGatewayRestartAuthorization();
  return false;
}

function canReplacePendingRestartEmitHooks(
  hooks: RestartEmitHooks | undefined,
  sessionKey: string | undefined,
): boolean {
  return (
    !hooks ||
    pendingRestartRequest?.sessionKey === undefined ||
    pendingRestartRequest.sessionKey === sessionKey
  );
}

async function rejectPreparedRestartHook(hooks: RestartEmitHooks | undefined): Promise<void> {
  try {
    await hooks?.afterEmitRejected?.();
  } catch (err) {
    warnRestartEmitHookFailure("afterEmitRejected", err);
  }
}

async function rejectPreparedRestartHooks(hooksList: readonly RestartEmitHooks[]): Promise<void> {
  for (const hooks of hooksList) {
    await rejectPreparedRestartHook(hooks);
  }
}

function warnRestartEmitHookFailure(
  hook: "afterEmitRejected" | "afterEmitFailed",
  err: unknown,
): void {
  // Hook diagnostics are best-effort; formatting or logging must never skip later cleanup.
  let error = "Unknown error";
  try {
    error = formatErrorMessage(err);
  } catch {}
  try {
    restartLog.warn("restart hook callback failed; restart will continue", {
      hook,
      error,
    });
  } catch {}
}

// Single-flight: only emitPreparedGatewayRestart calls this, after synchronously
// taking the restart-signal admission fence. A concurrent emission attempt blocks
// in tryBeginGatewayIndependentRootWorkAdmission (restartSignalPending), so two
// bodies never interleave and a detached parked hook cannot be bypassed mid-await.
async function emitPreparedGatewayRestartUnderAdmission(
  caller: GatewayRestartRequest | undefined,
  reasonOverride?: string,
  intent?: GatewayRestartIntent,
  transientGeneration = restartTransientGeneration,
  canEmit: () => boolean = () => true,
  scheduledRequest?: PendingGatewayRestart,
): Promise<GatewayRestartEmitResult | null> {
  const hooks = caller?.hooks;
  const isCurrent = () => transientGeneration === restartTransientGeneration && canEmit();
  if (!isCurrent()) {
    return null;
  }

  // Caller preflight runs before the parked drain: the drain loop's tail
  // re-read then also captures hooks accepted (emitHooksQueued: true) while
  // this await was in flight, leaving no async window before emission where
  // parked continuations could be silently dropped.
  let callerPrepared = false;
  if (hooks && caller?.isCurrent()) {
    try {
      await hooks.beforeEmit?.();
      callerPrepared = true;
    } catch (err) {
      restartLog.warn(`restart preparation failed: ${String(err)}`);
    }
    if (!isCurrent()) {
      if (callerPrepared) {
        await rejectPreparedRestartHook(hooks);
      }
      return null;
    }
    if (callerPrepared && !caller.isCurrent()) {
      await rejectPreparedRestartHook(hooks);
      callerPrepared = false;
    }
  }

  // Drain parked emit hooks even when the caller supplies its own. Reload
  // deferral can win the emission race; without this drain the gateway-tool
  // sentinel/continuation is never written and session ownership goes stale.
  // Keep the pending session key until the slot is consumed. A request from another
  // session can coalesce during preparation, but must not replace the owner's continuation.
  // Timing note: with an empty slot this stays await-free; mid-flight intent
  // and deferral consumers observe hookless emission at original latency.
  let nextParked = pendingRestartRequest?.takeEmitHooks();
  let preparedParked: GatewayRestartRequest | undefined;
  const rejectCallerOnBail = async () => {
    if (hooks && callerPrepared) {
      await rejectPreparedRestartHook(hooks);
    }
  };
  for (;;) {
    if (!isCurrent()) {
      await rejectPreparedRestartHook(preparedParked?.hooks);
      await rejectCallerOnBail();
      return null;
    }
    if (nextParked) {
      if (preparedParked) {
        await rejectPreparedRestartHook(preparedParked.hooks);
        preparedParked = undefined;
        if (!isCurrent()) {
          await rejectCallerOnBail();
          return null;
        }
      }
      if (nextParked.isCurrent()) {
        try {
          await nextParked.hooks?.beforeEmit?.();
          preparedParked = nextParked;
        } catch (err) {
          restartLog.warn(`restart preparation failed: ${String(err)}`);
        }
      }
      nextParked = pendingRestartRequest?.takeEmitHooks();
      continue;
    }
    if (preparedParked && !preparedParked.isCurrent()) {
      await rejectPreparedRestartHook(preparedParked.hooks);
      preparedParked = undefined;
    } else if (caller && callerPrepared && !caller.isCurrent()) {
      await rejectPreparedRestartHook(hooks);
      callerPrepared = false;
    } else {
      break;
    }
    // Cleanup can admit another coalesced requester; drain that slot before emission too.
    nextParked = pendingRestartRequest?.takeEmitHooks();
  }

  // Non-emitted outcomes roll back every successfully prepared acknowledgement.
  const preparedHooksList = [preparedParked?.hooks, callerPrepared ? hooks : undefined].filter(
    (prepared): prepared is RestartEmitHooks => prepared !== undefined,
  );
  // With caller hooks, emission stays the caller's (or falls back to the core
  // signal path if its preparation failed); parked hooks never own emission
  // when a caller is present.
  const emitOwner =
    hooks && callerPrepared
      ? hooks
      : (hooks && caller?.isCurrent()) ||
          (pendingRestartSuccessorOwner && pendingRestartRequest?.sessionKey === undefined)
        ? undefined
        : preparedParked?.hooks;

  // Slot settled and no awaits remain before emission — release ownership for
  // every emission attempt, not only hookless ones, so a later session can
  // claim continuation hooks for the next restart cycle.
  if (pendingRestartRequest) {
    pendingRestartRequest.sessionKey = undefined;
  }

  if (!isCurrent()) {
    await rejectPreparedRestartHooks(preparedHooksList);
    return null;
  }
  if (
    !caller?.isCurrent() &&
    !scheduledRequest?.isCurrent() &&
    !pendingRestartRequest?.isCurrent()
  ) {
    restartLog.warn("scheduled restart cancelled: the requester may no longer restart the Gateway");
    clearPendingScheduledRestart();
    await rejectPreparedRestartHooks(preparedHooksList);
    return { status: "failed" };
  }

  // A managed update can coalesce while beforeEmit awaits. Promote that reason
  // at the last possible moment so the run loop performs a process exit.
  const preferredReason = shouldPreferRestartReason(pendingRestartReason, reasonOverride)
    ? pendingRestartReason
    : undefined;
  const resolvedReason = preferredReason ?? reasonOverride;
  const successorOwner = pendingRestartSuccessorOwner ?? intent?.successorOwner;
  const updateRunId = coalesceUpdateRunId(pendingRestartUpdateRunId, intent?.updateRunId);
  const resolvedIntent =
    preferredReason || successorOwner || updateRunId !== undefined
      ? {
          ...intent,
          ...(resolvedReason ? { reason: resolvedReason } : {}),
          ...(successorOwner ? { successorOwner } : {}),
          ...(updateRunId !== undefined ? { updateRunId } : {}),
        }
      : intent;
  const emitResult = emitOwner?.emitRestart
    ? emitOwner.emitRestart(resolvedReason, resolvedIntent)
    : requestGatewayRestartWithSignalAdmission(resolvedReason, resolvedIntent);
  if (emitResult.status !== "emitted") {
    await rejectPreparedRestartHooks(preparedHooksList);
  }
  if (emitResult.status === "failed") {
    // Isolate each failure callback: one throwing hook set must not skip the
    // other's cleanup or reject this fire-and-forget emission promise.
    for (const prepared of preparedHooksList) {
      try {
        await prepared.afterEmitFailed?.();
      } catch (err) {
        warnRestartEmitHookFailure("afterEmitFailed", err);
      }
    }
  }
  return emitResult;
}

async function emitPreparedGatewayRestart(
  hooks?: RestartEmitHooks,
  reasonOverride?: string,
  intent?: GatewayRestartIntent,
  options: {
    finalIdleCheck?: () => boolean;
    setFenceRollback?: (rollback: (() => void) | null) => void;
    signal?: AbortSignal;
    scheduledRequest?: PendingGatewayRestart;
  } = {},
): Promise<boolean> {
  const { finalIdleCheck, setFenceRollback, signal, scheduledRequest } = options;
  const transientGeneration = restartTransientGeneration;
  const caller = scheduledRequest ? undefined : new GatewayRestartRequest(hooks);
  try {
    // A delayed restart can become due after host suspension prepared. Independent
    // root admission makes the transition atomic: due restarts block preparation,
    // while a prepared suspension defers emission until it resumes.
    return await runWithGatewayIndependentRootWorkAdmission(
      async () => {
        if (signal?.aborted || transientGeneration !== restartTransientGeneration) {
          return false;
        }
        // SIGUSR2 already queued: coalesce. Run loop owns reopen-or-drain.
        if (unhandledRestartSignal) {
          return false;
        }
        // Single live lease, multiple attempts may share it (deferred prepare →
        // concurrent emit / retry). Never invent a dead stand-in lease.
        let signalAdmission = pendingGatewayRestart.signalAdmission;
        let ownsFenceLease = false;
        if (!signalAdmission) {
          // Orphan fence: pending without a lease and without a delivered signal.
          rollbackGatewayRestartSignalFence();
          signalAdmission = beginGatewayRestartSignalAdmission();
          if (!signalAdmission) {
            return false;
          }
          pendingGatewayRestart.signalAdmission = signalAdmission;
          ownsFenceLease = true;
        }
        let fenceActive = true;
        let keepFenceForRunLoop = false;
        const rollbackFence = () => {
          // A concurrent emitter may queue SIGUSR2 on this shared lease while we
          // await beforeEmit. Cancel/finally must not reopen over an in-flight
          // signal — the run loop owns reopen-or-drain from here.
          if (keepFenceForRunLoop || unhandledRestartSignal) {
            return;
          }
          // Adopters share the lease with a still-active prepare/deferral owner.
          // Only the creator may reopen on abandon; stop this attempt's canEmit.
          if (!ownsFenceLease) {
            fenceActive = false;
            return;
          }
          fenceActive = false;
          signalAdmission.rollback();
          if (pendingGatewayRestart.signalAdmission === signalAdmission) {
            pendingGatewayRestart.signalAdmission = null;
          }
        };
        setFenceRollback?.(rollbackFence);
        try {
          const isIdle = finalIdleCheck
            ? finalIdleCheck() && getActiveGatewayRootWorkCount({ excludeCurrent: true }) === 0
            : true;
          if (!isIdle) {
            return false;
          }
          const emitResult = await emitPreparedGatewayRestartUnderAdmission(
            caller,
            reasonOverride,
            intent,
            transientGeneration,
            () => fenceActive && !signal?.aborted,
            scheduledRequest,
          );
          if (
            emitResult &&
            (emitResult.status === "emitted" ||
              (emitResult.status === "coalesced" && unhandledRestartSignal))
          ) {
            // Delivered or already-in-flight signal: run loop owns reopen-or-drain.
            keepFenceForRunLoop = true;
            return true;
          }
          return emitResult !== null;
        } finally {
          // Creator non-delivery reopens; adopters leave the live prepare lease.
          if (!keepFenceForRunLoop) {
            rollbackFence();
          }
          setFenceRollback?.(null);
        }
      },
      "restart:delayed",
      signal,
    );
  } catch (err) {
    if (signal?.aborted) {
      return false;
    }
    if (!isGatewayRestartDraining()) {
      throw err;
    }
    return true;
  }
}

/**
 * Poll pending work until it drains, then emit one restart signal.
 * A positive maxWaitMs keeps the old capped behavior for explicit configs.
 * Shared by both the direct RPC restart path and the config watcher path.
 */
export function deferGatewayRestartUntilIdle(
  opts: {
    getPendingCount: () => number;
    hooks?: RestartDeferralHooks;
    emitHooks?: RestartEmitHooks;
    maxWaitMs?: number;
    reason?: string;
    timeoutIntent?: GatewayRestartIntent;
    /**
     * Caller preparation for each attempt. It can wait on locks whose holders
     * need root admission, so it runs as its own root before the attempt takes
     * the restart-signal fence, never under it.
     */
    prepareEmission?: () => Promise<void>;
  },
  scheduledRequest?: PendingGatewayRestart,
): RestartDeferralHandle {
  const maxWaitMs =
    typeof opts.maxWaitMs === "number" && Number.isFinite(opts.maxWaitMs) && opts.maxWaitMs > 0
      ? Math.max(DEFAULT_DEFERRAL_POLL_MS, Math.floor(opts.maxWaitMs))
      : undefined;
  // Idle deferral leaves admission open; only the run loop spends the drain budget.
  const timeoutIntent = { waitMs: resolveGatewayRestartDeferralTimeoutMs(), ...opts.timeoutIntent };

  type EmissionAttempt = {
    controller: AbortController;
    startedAt: number;
    rollbackFence: (() => void) | null;
  };
  let cancelled = false;
  let activeAttempt: EmissionAttempt | null = null;
  let preparation: { controller: AbortController; startedAt: number } | null = null;
  let prepared = false;
  let poll: ReturnType<typeof setInterval> | null = null;
  const stopPoll = () => {
    if (poll) {
      clearInterval(poll);
      pendingGatewayRestart.deferralPolls.delete(poll);
      poll = null;
    }
  };
  const cancelAttempt = () => {
    preparation?.controller.abort();
    preparation = null;
    prepared = false;
    const attempt = activeAttempt;
    activeAttempt = null;
    // Retire admission waiters as well as a fence already acquired by preparation.
    attempt?.controller.abort();
    attempt?.rollbackFence?.();
  };
  const startedAt = monotonicNow();
  let nextStillPendingAt = startedAt + DEFAULT_DEFERRAL_STILL_PENDING_WARN_MS;
  let timeoutNotified = false;
  let lastKnownPending: number | undefined;
  const readPendingCount = (): number | undefined => {
    try {
      lastKnownPending = opts.getPendingCount();
      return lastKnownPending;
    } catch (err) {
      // Failed inspection is unknown, not evidence that live work has drained.
      opts.hooks?.onCheckError?.(err);
      return undefined;
    }
  };
  const isIdleOutsideCaller = () => {
    const current = readPendingCount();
    return (
      current !== undefined &&
      current <= 0 &&
      getActiveGatewayRootWorkCount({ excludeCurrent: true }) === 0
    );
  };
  const attemptEmission = (timedOut: boolean) => {
    if (cancelled || activeAttempt || preparation) {
      return;
    }
    if (opts.prepareEmission && !prepared) {
      const prepareEmission = opts.prepareEmission;
      const controller = new AbortController();
      const current = { controller, startedAt: monotonicNow() };
      preparation = current;
      // Same idle rule as the fenced attempt below, checked from this root.
      void runWithGatewayIndependentRootWorkAdmission(
        async () => {
          if (!timedOut && !isIdleOutsideCaller()) {
            return false;
          }
          await prepareEmission();
          return true;
        },
        "restart:prepare",
        controller.signal,
      ).then(
        (ready) => {
          if (preparation !== current) {
            return;
          }
          preparation = null;
          prepared = ready;
          if (ready) {
            inspectPending();
          }
        },
        (err: unknown) => {
          if (preparation !== current) {
            return;
          }
          preparation = null;
          opts.hooks?.onCheckError?.(err);
        },
      );
      return;
    }
    // Each prepared result serves one fenced attempt; retries prepare again.
    prepared = false;
    const attempt: EmissionAttempt = {
      controller: new AbortController(),
      startedAt: monotonicNow(),
      rollbackFence: null,
    };
    activeAttempt = attempt;
    void emitPreparedGatewayRestart(
      opts.emitHooks,
      opts.reason,
      timedOut ? timeoutIntent : undefined,
      {
        finalIdleCheck: timedOut
          ? undefined
          : () => {
              const current = readPendingCount();
              return current !== undefined && current <= 0;
            },
        setFenceRollback: (rollback) => {
          if (activeAttempt === attempt) {
            attempt.rollbackFence = rollback;
          } else {
            // Cancellation can precede admission; never abandon a late-owned fence.
            rollback?.();
          }
        },
        signal: attempt.controller.signal,
        scheduledRequest,
      },
    )
      .then((attempted) => {
        if (activeAttempt !== attempt) {
          return;
        }
        activeAttempt = null;
        if (!attempted) {
          return;
        }
        stopPoll();
        if (!timedOut) {
          opts.hooks?.onReady?.();
        }
      })
      .catch((err: unknown) => {
        if (activeAttempt !== attempt) {
          return;
        }
        cancelAttempt();
        // Retry through the same checks and deadline, never an unchecked emission.
        opts.hooks?.onCheckError?.(err);
      });
  };
  const inspectPending = () => {
    if (cancelled) {
      return;
    }
    const current = readPendingCount();
    const now = monotonicNow();
    const elapsedMs = now - startedAt;
    const timedOut = maxWaitMs !== undefined && elapsedMs >= maxWaitMs;
    if (timedOut) {
      if (!timeoutNotified) {
        timeoutNotified = true;
        opts.hooks?.onTimeout?.(lastKnownPending, elapsedMs);
      }
      // Preparation gets a full configured budget, not merely one poll interval.
      // A stuck forced retry is subject to the same bound as the initial attempt.
      const startedWork = activeAttempt ?? preparation;
      if (startedWork && now - startedWork.startedAt >= maxWaitMs) {
        cancelAttempt();
      }
      attemptEmission(true);
    } else if (current !== undefined && current <= 0 && !preparation) {
      attemptEmission(false);
      return;
    } else if (current !== undefined && current > 0) {
      // New work can outlive a prepared result; prepare again once idle.
      prepared = false;
    }
    // Preparation can hold the deferral after idle or the deadline; keep reporting it.
    const waiting = preparation !== null || (!timedOut && current !== undefined && current > 0);
    if (waiting && current !== undefined && now >= nextStillPendingAt) {
      opts.hooks?.onStillPending?.(current, elapsedMs);
      nextStillPendingAt = now + DEFAULT_DEFERRAL_STILL_PENDING_WARN_MS;
    }
  };
  const pending = readPendingCount();
  poll = setInterval(inspectPending, DEFAULT_DEFERRAL_POLL_MS);
  pendingGatewayRestart.deferralPolls.add(poll);
  if (pending !== undefined && pending <= 0) {
    attemptEmission(false);
  }
  return {
    cancel: () => {
      cancelled = true;
      cancelAttempt();
      stopPoll();
    },
  };
}

export function triggerOpenClawRestart(): RestartAttempt {
  if (process.env.VITEST || process.env.NODE_ENV === "test") {
    return { ok: true, method: "supervisor", detail: "test mode" };
  }
  return restartGatewayViaSupervisor();
}

export function scheduleGatewayRestart(opts?: {
  delayMs?: number;
  reason?: string;
  audit?: RestartAuditInfo;
  emitHooks?: RestartEmitHooks;
  preservePendingEmitHooksOnDeferralBypass?: boolean;
  sessionKey?: string;
  skipDeferral?: boolean;
  successorOwner?: GatewayRestartIntent["successorOwner"];
  updateRunId?: string;
}): ScheduledRestart {
  const requestedDelayMs = normalizeGatewayRestartDelayMs(opts?.delayMs);
  const reason = normalizeRestartIntentReason(opts?.reason);
  const mode: ScheduledRestart["mode"] =
    process.listenerCount("SIGUSR2") > 0
      ? "emit"
      : process.platform === "win32"
        ? "supervisor"
        : "signal";
  const nowMs = monotonicNow();
  const cooldownMsApplied =
    lastRestartEmittedAt === null
      ? 0
      : Math.max(0, lastRestartEmittedAt + RESTART_COOLDOWN_MS - nowMs);
  const restartResultBase = {
    ok: true,
    pid: process.pid,
    signal: "SIGUSR2" as const,
    reason,
    mode,
    cooldownMsApplied,
  };
  const result = (
    delayMs: number,
    coalesced: boolean,
    emitHooksQueued: boolean,
  ): ScheduledRestart => ({ ...restartResultBase, delayMs, coalesced, emitHooksQueued });
  const requestedDueAt = nowMs + requestedDelayMs + cooldownMsApplied;
  const skipDeferral = opts?.skipDeferral === true;
  let nextPendingSessionKey = opts?.sessionKey;
  let nextPendingReason = reason;
  let nextPendingSuccessorOwner = opts?.successorOwner;
  const nextPendingUpdateRunId = coalesceUpdateRunId(pendingRestartUpdateRunId, opts?.updateRunId);

  if (unhandledRestartSignal) {
    if (shouldPreferRestartReason(reason, emittedRestartReason)) {
      emittedRestartReason = reason;
      if (emittedRestartIntent) {
        // Preserve the already-authorized force bit; only the display/recovery reason is upgraded.
        emittedRestartIntent = { ...emittedRestartIntent, reason };
      }
    }
    if (opts?.successorOwner || opts?.updateRunId !== undefined) {
      emittedRestartIntent = {
        ...emittedRestartIntent,
        ...(emittedRestartReason ? { reason: emittedRestartReason } : {}),
        ...(opts.successorOwner ? { successorOwner: opts.successorOwner } : {}),
        ...(opts.updateRunId !== undefined
          ? {
              updateRunId: coalesceUpdateRunId(emittedRestartIntent?.updateRunId, opts.updateRunId),
            }
          : {}),
      };
    }
    restartLog.warn(
      `restart request coalesced (already in-flight) reason=${reason ?? "unspecified"} ${formatRestartAudit(opts?.audit)}`,
    );
    // SIGUSR2 already emitted; the new caller's hooks cannot run for this cycle.
    return result(0, true, false);
  }

  const requestOwner = (pendingRestartRequest ??= new PendingGatewayRestart());
  const requester = requestOwner.admit(opts?.emitHooks);
  let nextPendingEmitHooks = opts?.emitHooks ? requester : undefined;

  if (pendingGatewayRestart.timer || pendingRestartPreparing) {
    const remainingMs = pendingRestartPreparing ? 0 : Math.max(0, pendingRestartDueAt - nowMs);
    // Hookless forced restarts that own no sentinel may preserve an accepted
    // pending hook; update/handoff callers rely on the default clear path.
    const preservePendingHooks =
      opts?.preservePendingEmitHooksOnDeferralBypass === true &&
      opts?.emitHooks === undefined &&
      requestOwner.sessionKey !== undefined;
    if (pendingRestartPreparing && skipDeferral && pendingGatewayRestart.deferralPolls.size > 0) {
      restartLog.warn(
        `restart request bypassed active deferral reason=${reason ?? "unspecified"} pendingReason=${pendingRestartReason ?? "unspecified"} ${formatRestartAudit(opts?.audit)}`,
      );
      clearActiveDeferralPolls();
      pendingRestartReason = reason;
      pendingRestartSuccessorOwner = opts?.successorOwner ?? pendingRestartSuccessorOwner;
      pendingRestartUpdateRunId = nextPendingUpdateRunId;
      if (!preservePendingHooks) {
        requestOwner.emitHooks = nextPendingEmitHooks;
        requestOwner.sessionKey = opts?.sessionKey;
      }
      void emitPreparedGatewayRestart(undefined, reason, undefined, {
        scheduledRequest: requestOwner,
      });
      return result(0, false, opts?.emitHooks !== undefined);
    }
    const shouldPullEarlier =
      !pendingRestartPreparing &&
      (requestedDueAt < pendingRestartDueAt || (skipDeferral && !pendingRestartSkipDeferral));
    if (shouldPullEarlier) {
      if (shouldPreferRestartReason(pendingRestartReason, reason)) {
        nextPendingReason = pendingRestartReason;
      }
      nextPendingSuccessorOwner ??= pendingRestartSuccessorOwner;
      if (
        !preservePendingHooks &&
        !canReplacePendingRestartEmitHooks(opts?.emitHooks, opts?.sessionKey)
      ) {
        restartLog.warn(
          `restart continuation dropped: another session owns the pending restart (callerSessionKey=${opts?.sessionKey ?? "unspecified"} pendingSessionKey=${requestOwner.sessionKey ?? "unspecified"})`,
        );
        clearTimeout(pendingGatewayRestart.timer ?? undefined);
        pendingGatewayRestart.timer = null;
        pendingRestartDueAt = requestedDueAt;
        pendingRestartReason = nextPendingReason;
        pendingRestartSuccessorOwner = nextPendingSuccessorOwner;
        pendingRestartUpdateRunId = nextPendingUpdateRunId;
        pendingRestartSkipDeferral = pendingRestartSkipDeferral || skipDeferral;
        armPendingRestartTimer(requestedDueAt, nowMs);
        return result(Math.max(0, requestedDueAt - nowMs), true, false);
      }
      if (preservePendingHooks) {
        nextPendingEmitHooks = requestOwner.emitHooks;
        nextPendingSessionKey = requestOwner.sessionKey;
      }
      restartLog.warn(
        `restart request rescheduled earlier reason=${reason ?? "unspecified"} pendingReason=${pendingRestartReason ?? "unspecified"} oldDelayMs=${remainingMs} newDelayMs=${Math.max(0, requestedDueAt - nowMs)} ${formatRestartAudit(opts?.audit)}`,
      );
      clearPendingScheduledRestart();
    } else {
      const restartReasonPromoted = shouldPreferRestartReason(reason, pendingRestartReason);
      if (restartReasonPromoted) {
        pendingRestartReason = reason;
      }
      pendingRestartSuccessorOwner = opts?.successorOwner ?? pendingRestartSuccessorOwner;
      pendingRestartUpdateRunId = nextPendingUpdateRunId;
      pendingRestartSkipDeferral = pendingRestartSkipDeferral || skipDeferral;
      restartLog.warn(
        `restart request coalesced (already scheduled) reason=${reason ?? "unspecified"} pendingReason=${pendingRestartReason ?? "unspecified"} delayMs=${remainingMs} ${formatRestartAudit(opts?.audit)}`,
      );
      const emitHooksQueued =
        opts?.emitHooks !== undefined &&
        canReplacePendingRestartEmitHooks(opts.emitHooks, opts.sessionKey);
      if (
        emitHooksQueued ||
        (!preservePendingHooks &&
          opts?.emitHooks === undefined &&
          (restartReasonPromoted || opts?.successorOwner !== undefined))
      ) {
        requestOwner.emitHooks = nextPendingEmitHooks;
        requestOwner.sessionKey = opts?.emitHooks ? opts.sessionKey : undefined;
      }
      if (opts?.emitHooks && !emitHooksQueued) {
        restartLog.warn(
          `restart continuation dropped: another session owns the pending restart (callerSessionKey=${opts.sessionKey ?? "unspecified"} pendingSessionKey=${requestOwner.sessionKey ?? "unspecified"})`,
        );
      }
      return result(remainingMs, true, emitHooksQueued);
    }
  }

  pendingRestartDueAt = requestedDueAt;
  pendingRestartReason = nextPendingReason;
  pendingRestartSuccessorOwner = nextPendingSuccessorOwner;
  pendingRestartUpdateRunId = nextPendingUpdateRunId;
  pendingRestartRequest = requestOwner;
  requestOwner.emitHooks = nextPendingEmitHooks;
  requestOwner.sessionKey = nextPendingSessionKey;
  pendingRestartSkipDeferral = skipDeferral;
  armPendingRestartTimer(requestedDueAt, nowMs);
  return result(Math.max(0, requestedDueAt - nowMs), false, opts?.emitHooks !== undefined);
}
