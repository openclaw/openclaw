import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { runWithAsyncStore } from "../shared/async-store.js";
import { AsyncWorkScope, getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import { notifyListeners, registerListener } from "../shared/listeners.js";
import {
  createShutdownCleanupController,
  currentRootWork,
  GATEWAY_WORK_ADMISSION_STATE,
  getActiveGatewayRootWorkCount,
  reloadWaitingRoots,
  subscriptionRootWork,
  type GatewayDrainReason,
  type GatewayRootWorkAdmission,
  type GatewaySuspendAdmissionPhase,
} from "./gateway-work-admission-state.js";

export {
  getActiveGatewayRootWorkCount,
  getActiveGatewayRootWorkHolders,
  type GatewayDrainReason,
  type GatewayShutdownTrigger,
} from "./gateway-work-admission-state.js";

export class GatewayDrainingError extends Error {
  constructor(message = gatewayWorkAdmissionMessage()) {
    super(message);
    this.name = "GatewayDrainingError";
  }
}

const admissionLog = createSubsystemLogger("gateway/admission");

/** This root awaits the same reload transaction; retain admission while excluding its wait. */
export function runWithGatewayReloadWaitingRoot<T>(run: () => T): T {
  const current = currentRootWork.getStore();
  return current
    ? runWithAsyncStore(
        reloadWaitingRoots,
        new Set([...(reloadWaitingRoots.getStore() ?? []), current]),
        run,
      )
    : run();
}

function gatewayWorkAdmissionMessage(): string {
  if (GATEWAY_WORK_ADMISSION_STATE.restartDrainReason?.startsWith("stop (")) {
    return "Gateway is shutting down. Please try again once it is back online.";
  }
  if (isGatewayRestartDraining()) {
    return "Gateway is restarting. Please try again shortly.";
  }
  if (GATEWAY_WORK_ADMISSION_STATE.suspendPhase !== "accepting") {
    return "Gateway is temporarily paused. Please try again shortly.";
  }
  return "Gateway is temporarily unavailable. Please try again shortly.";
}

type GatewayRootWorkAdmissionLease = {
  ownsRoot: boolean;
  release: () => void;
  run: <T>(run: () => Promise<T>) => Promise<T>;
};

export type GatewayRootWorkAdmissionContinuationScope = {
  release: () => void;
  run: <T>(run: () => Promise<T>) => Promise<T>;
  /** Synchronous producers transfer accepted work to its own drain before returning. */
  runSync: <T>(run: () => T) => T;
};

export type GatewayRestartSignalAdmissionLease = {
  rollback: () => boolean;
};

const GATEWAY_ROOT_WORK_ORIGIN_MAX_CHARS = 80;
const GATEWAY_SHUTDOWN_CLEANUP_ORIGIN = "shutdown-cleanup";

function createGatewayRootWorkAdmission(
  origin: string,
  detachedWork = false,
): GatewayRootWorkAdmissionLease {
  const normalizedOrigin = origin
    .trim()
    .replaceAll(/\s+/g, " ")
    .slice(0, GATEWAY_ROOT_WORK_ORIGIN_MAX_CHARS);
  const admission: GatewayRootWorkAdmission = {
    origin: normalizedOrigin || "gateway",
    references: 1,
    released: false,
    ...(subscriptionRootWork.getStore() ? { subscription: true as const } : {}),
  };
  GATEWAY_WORK_ADMISSION_STATE.activeRootWork.add(admission);
  const release = createGatewayRootWorkRelease(admission);
  return {
    ownsRoot: true,
    release,
    run: async <T>(run: () => Promise<T>) =>
      await runWithAsyncStore(currentRootWork, admission, () =>
        detachedWork ? runWithDetachedAsyncWork(admission, run) : run(),
      ),
  };
}

function createGatewayRootWorkRelease(admission: GatewayRootWorkAdmission): () => void {
  let leaseReleased = false;
  return () => {
    if (leaseReleased || admission.released) {
      return;
    }
    leaseReleased = true;
    admission.references -= 1;
    if (admission.references > 0) {
      return;
    }
    admission.released = true;
    GATEWAY_WORK_ADMISSION_STATE.activeRootWork.delete(admission);
    notifyGatewayRootWorkRelease(admission, "settled");
  };
}

function notifyGatewayRootWorkRelease(
  admission: GatewayRootWorkAdmission,
  reason: "settled" | "reset",
): void {
  const observers = admission.releaseObservers;
  delete admission.releaseObservers;
  if (observers) {
    notifyListeners([...observers], reason, (error) => {
      admissionLog.warn(`root work release observer failed: ${String(error)}`);
    });
  }
  notifyListeners(
    [...GATEWAY_WORK_ADMISSION_STATE.rootWorkReleaseListeners],
    undefined,
    (error) => {
      admissionLog.warn(`root work release listener failed: ${String(error)}`);
    },
  );
}

/**
 * Resolves when no root work outside the caller remains active. Subscriptions never count
 * (`isActiveRootWork`), so a process that hosts no Gateway cannot wait on listeners or loops.
 * `onWaiting` reports the count before the first wait; an aborted signal stops waiting.
 */
export async function waitForGatewayRootWorkIdle(params: {
  signal?: AbortSignal;
  onWaiting?: (count: number) => void;
}): Promise<void> {
  let count = getActiveGatewayRootWorkCount({ excludeCurrent: true });
  if (count === 0 || params.signal?.aborted) {
    return;
  }
  params.onWaiting?.(count);
  while (count > 0 && !params.signal?.aborted) {
    const released = createDeferredCore();
    const unregister = registerListener(
      GATEWAY_WORK_ADMISSION_STATE.rootWorkReleaseListeners,
      released.resolve,
    );
    try {
      await racePromiseWithAbortSignal(released.promise, params.signal).catch(() => undefined);
    } finally {
      unregister();
    }
    count = getActiveGatewayRootWorkCount({ excludeCurrent: true });
  }
}

/** Observes the exact root's final release without extending its lifetime. */
export function captureGatewayRootWorkReleaseObserver():
  | ((listener: (reason: "settled" | "reset") => void) => () => void)
  | null {
  const current = currentRootWork.getStore();
  if (!current || current.released || !GATEWAY_WORK_ADMISSION_STATE.activeRootWork.has(current)) {
    return null;
  }
  return (listener) => {
    if (current.released) {
      listener(current.retiredByReset ? "reset" : "settled");
      return () => {};
    }
    return registerListener((current.releaseObservers ??= new Set()), listener);
  };
}

async function runWithDetachedAsyncWork<T>(
  admission: GatewayRootWorkAdmission,
  run: () => Promise<T>,
): Promise<T> {
  // Timers can inherit a completed request's scope. Retain cleanup under this
  // detached root without delaying its caller's existing result boundary.
  admission.references += 1;
  const releaseWork = createGatewayRootWorkRelease(admission);
  const result = createDeferredCore<T>();
  const work = new AsyncWorkScope();
  void work
    .run(async () => {
      try {
        result.resolve(await work.track(run));
      } catch (error) {
        result.reject(error);
      } finally {
        try {
          await AsyncWorkScope.runWhenAllIdle(
            () => [work],
            () => work.drain(),
          );
        } finally {
          releaseWork();
        }
      }
    })
    .catch(result.reject);
  return await result.promise;
}

function invalidateSuspendAdmission(): void {
  const callback = GATEWAY_WORK_ADMISSION_STATE.suspendInvalidated;
  GATEWAY_WORK_ADMISSION_STATE.suspendInvalidated = undefined;
  GATEWAY_WORK_ADMISSION_STATE.suspendPhase = "accepting";
  GATEWAY_WORK_ADMISSION_STATE.suspendGeneration += 1;
  resolveSuspendOpenWaiters();
  // Restart drain supersedes suspension without reopening process admission.
  if (GATEWAY_WORK_ADMISSION_STATE.restartDrainReason === undefined) {
    admissionLog.info(
      `admission reopened: suspend phase ${GATEWAY_WORK_ADMISSION_STATE.suspendAttribution} exit=invalidated`,
    );
  } else {
    admissionLog.info(
      `suspension superseded: ${GATEWAY_WORK_ADMISSION_STATE.suspendAttribution} exit=restart`,
    );
  }
  GATEWAY_WORK_ADMISSION_STATE.suspendAttribution = undefined;
  callback?.();
  notifyGatewaySuspendAdmission();
}

/** Reopens a reversible restart-signal fence; one-way restart drain retains admission. */
export function rollbackGatewayRestartSignalFence(): boolean {
  if (
    GATEWAY_WORK_ADMISSION_STATE.restartDrainReason !== undefined ||
    !GATEWAY_WORK_ADMISSION_STATE.restartSignalPending
  ) {
    return false;
  }
  GATEWAY_WORK_ADMISSION_STATE.restartSignalPending = false;
  GATEWAY_WORK_ADMISSION_STATE.restartSignalGeneration += 1;
  resolveSuspendOpenWaiters();
  if (GATEWAY_WORK_ADMISSION_STATE.suspendPhase === "accepting") {
    admissionLog.info("admission reopened: restart-signal fence");
  } else {
    admissionLog.info("restart-signal fence cleared; suspension remains closed");
  }
  return true;
}

function resolveSuspendOpenWaiters(): void {
  const waiters = Array.from(GATEWAY_WORK_ADMISSION_STATE.suspendOpenWaiters);
  GATEWAY_WORK_ADMISSION_STATE.suspendOpenWaiters.clear();
  for (const resolve of waiters) {
    resolve();
  }
}

/** True while restart signal/drain or host suspension rejects new process work. */
export function isGatewayWorkAdmissionClosed(): boolean {
  return isGatewayRestartDraining() || GATEWAY_WORK_ADMISSION_STATE.suspendPhase !== "accepting";
}

/** Existing admitted roots may finish spawning subordinate command/session work.
 * New async chains still see the global fence, preserving refuse-only suspension. */
export function isGatewaySubordinateWorkAdmissionClosed(): boolean {
  if (isGatewayRestartDraining()) {
    return true;
  }
  const current = currentRootWork.getStore();
  if (current) {
    if (current.retiredByReset) {
      // Reset retires inherited ALS descendants. They must explicitly re-enter
      // admission instead of spawning untracked subordinate work.
      return true;
    }
    if (!current.released) {
      return false;
    }
    // A settled lease is not a fence: long-lived handlers keep async work chained
    // off an already-released lease (channel ingress, keyed run queues, inbound
    // debouncers). Descendants re-enter through normal admission, so only the
    // suspend phase below still refuses.
  }
  return GATEWAY_WORK_ADMISSION_STATE.suspendPhase !== "accepting";
}

export function getGatewaySuspendAdmissionPhase(): GatewaySuspendAdmissionPhase {
  return GATEWAY_WORK_ADMISSION_STATE.suspendPhase;
}

export function onGatewaySuspendAdmissionChange(
  listener: (phase: GatewaySuspendAdmissionPhase) => void,
): () => void {
  return registerListener(GATEWAY_WORK_ADMISSION_STATE.suspendListeners, listener);
}

function notifyGatewaySuspendAdmission(): void {
  // Presentation observers must never interrupt admission, rollback, or reopening.
  const phase = getGatewaySuspendAdmissionPhase();
  // Snapshot the listeners because observers can subscribe or unsubscribe while notified.
  const listeners = Array.from(GATEWAY_WORK_ADMISSION_STATE.suspendListeners);
  notifyListeners(listeners, phase, (error) => {
    admissionLog.warn(`suspension observer failed: ${String(error)}`);
  });
}

export function isGatewayRestartDraining(): boolean {
  return (
    GATEWAY_WORK_ADMISSION_STATE.restartDrainReason !== undefined ||
    GATEWAY_WORK_ADMISSION_STATE.restartSignalPending
  );
}

/** Resolves when one-way drain commits or the reversible signal fence clears. */
export async function waitForGatewayRestartFenceSettlement(): Promise<void> {
  if (!GATEWAY_WORK_ADMISSION_STATE.restartSignalPending) {
    return;
  }
  await new Promise<void>((resolve) => {
    GATEWAY_WORK_ADMISSION_STATE.suspendOpenWaiters.add(resolve);
  });
  await waitForGatewayRestartFenceSettlement();
}

export function getGatewayRestartDrainSignal(): AbortSignal {
  return GATEWAY_WORK_ADMISSION_STATE.restartDrainController.signal;
}

/** Grace has settled; release idle retention without revoking accepted cleanup work. */
export function getGatewayShutdownCleanupSignal(): AbortSignal {
  return GATEWAY_WORK_ADMISSION_STATE.shutdownCleanupController.signal;
}

export function beginGatewayShutdownCleanup(): void {
  if (GATEWAY_WORK_ADMISSION_STATE.restartDrainReason !== undefined) {
    GATEWAY_WORK_ADMISSION_STATE.shutdownCleanupController.abort();
  }
}

export function isGatewayRestartDrainError(error: unknown): error is GatewayDrainingError {
  if (!isGatewayRestartDraining()) {
    return false;
  }
  try {
    return error instanceof GatewayDrainingError;
  } catch {
    return false;
  }
}

/** Restart drain is one-way until the in-process restart resets runtime state. */
export function markGatewayRestartDraining(reason: GatewayDrainReason = "restart"): void {
  if (GATEWAY_WORK_ADMISSION_STATE.restartDrainReason !== undefined) {
    // An accepted stop can supersede a queued restart. Keep admission closed
    // and the original abort receipt intact; only new refusals use the stop reason.
    if (reason.startsWith("stop (")) {
      GATEWAY_WORK_ADMISSION_STATE.restartDrainReason = reason;
    }
    return;
  }
  // Drain supersedes the reversible signal fence; do not reopen before the
  // one-way close, or waiters could briefly admit work into a dying process.
  GATEWAY_WORK_ADMISSION_STATE.restartSignalPending = false;
  GATEWAY_WORK_ADMISSION_STATE.restartSignalGeneration += 1;
  GATEWAY_WORK_ADMISSION_STATE.restartDrainReason = reason;
  GATEWAY_WORK_ADMISSION_STATE.restartDrainController.abort(new GatewayDrainingError());
  resolveSuspendOpenWaiters();
  admissionLog.info(`admission closed: ${reason}`);
  if (GATEWAY_WORK_ADMISSION_STATE.suspendPhase !== "accepting") {
    // A restart supersedes a reversible suspension. The coordinator callback
    // drops its timer/token without reopening the scheduler being shut down.
    invalidateSuspendAdmission();
  }
}

/**
 * Blocks suspension across signal emission until the run loop starts restart drain.
 * Returns null when another owner already holds the fence or one-way drain is active.
 * Callers must not invent a stand-in lease: a dead rollback handle is how the fence
 * can stay closed after the real owner is lost.
 */
export function beginGatewayRestartSignalAdmission(): GatewayRestartSignalAdmissionLease | null {
  if (isGatewayRestartDraining()) {
    return null;
  }
  GATEWAY_WORK_ADMISSION_STATE.restartSignalPending = true;
  const generation = ++GATEWAY_WORK_ADMISSION_STATE.restartSignalGeneration;
  admissionLog.info("admission closed: restart-signal fence");
  return {
    rollback: () => {
      if (
        !GATEWAY_WORK_ADMISSION_STATE.restartSignalPending ||
        GATEWAY_WORK_ADMISSION_STATE.restartSignalGeneration !== generation
      ) {
        return false;
      }
      return rollbackGatewayRestartSignalFence();
    },
  };
}

/** Root RPC/timer admission. Nested work in the same async chain counts once. */
export function tryBeginGatewayRootWorkAdmission(
  origin = "gateway",
): GatewayRootWorkAdmissionLease | null {
  const current = currentRootWork.getStore();
  if (current && !current.released) {
    return {
      ownsRoot: false,
      release: () => {},
      run: async <T>(run: () => Promise<T>) => await run(),
    };
  }
  // Existing request chains use the ALS path above; new roots stop for either
  // restart drain or host suspension.
  return tryBeginGatewayIndependentRootWorkAdmission(origin);
}

/**
 * Tracks a host-selected restart-startup recovery handshake without reopening admission.
 * The caller still owns frame/auth validation; this lease grants no method authority.
 */
export function tryBeginGatewayRestartStartupRootWorkAdmission(): GatewayRootWorkAdmissionLease | null {
  if (!isGatewayRestartDraining() || GATEWAY_WORK_ADMISSION_STATE.suspendPhase !== "accepting") {
    return null;
  }
  return createGatewayRootWorkAdmission("restart-startup");
}

/**
 * Admits only the exact predecessor-bound restart selected by the RPC router.
 * The held root preserves signal-to-drain ordering without reopening suspension.
 */
export function tryBeginGatewayPreparedRestartRootWorkAdmission(): GatewayRootWorkAdmissionLease | null {
  if (
    isGatewayRestartDraining() ||
    GATEWAY_WORK_ADMISSION_STATE.suspendPhase !== "prepared" ||
    getActiveGatewayRootWorkCount() > 0
  ) {
    return null;
  }
  return createGatewayRootWorkAdmission("restart-prepared");
}

/** Independent roots count separately even when launched by an admitted parent. */
export function tryBeginGatewayIndependentRootWorkAdmission(
  origin = "independent",
  options: { detachedWork?: boolean } = {},
): GatewayRootWorkAdmissionLease | null {
  if (isGatewayWorkAdmissionClosed()) {
    return null;
  }
  return createGatewayRootWorkAdmission(origin, options.detachedWork === true);
}

async function waitForGatewayWorkAdmissionChange(signal?: AbortSignal): Promise<void> {
  const wake = createDeferredCore();
  GATEWAY_WORK_ADMISSION_STATE.suspendOpenWaiters.add(wake.resolve);
  try {
    await racePromiseWithAbortSignal(wake.promise, signal);
  } finally {
    GATEWAY_WORK_ADMISSION_STATE.suspendOpenWaiters.delete(wake.resolve);
  }
}

/** Waits through a prepared lease, then joins the root-work set atomically. */
export async function beginGatewayRootWorkAdmissionWhenOpen(
  origin = "gateway",
  signal?: AbortSignal,
): Promise<GatewayRootWorkAdmissionLease> {
  while (true) {
    signal?.throwIfAborted();
    if (GATEWAY_WORK_ADMISSION_STATE.restartDrainReason !== undefined) {
      throw new GatewayDrainingError();
    }
    const admission = tryBeginGatewayRootWorkAdmission(origin);
    if (admission) {
      return admission;
    }
    await waitForGatewayWorkAdmissionChange(signal);
  }
}

/** Keeps the caller's async-resource owner, including server shutdown cancellation. */
export function runWithGatewayIndependentRootWorkAdmission<T>(
  run: () => Promise<T>,
  origin?: string,
  signal?: AbortSignal,
): Promise<T> {
  return runWithGatewayNewRootWorkAdmission(run, origin, signal, false);
}

/** Delayed producers outlive their triggering request and own their async cleanup. */
export function runWithGatewayDetachedWorkAdmission<T>(
  run: () => Promise<T>,
  origin?: string,
  signal?: AbortSignal,
): Promise<T> {
  return runWithGatewayNewRootWorkAdmission(run, origin, signal, true);
}

async function runWithGatewayNewRootWorkAdmission<T>(
  run: () => Promise<T>,
  origin: string | undefined,
  signal: AbortSignal | undefined,
  detachedWork: boolean,
): Promise<T> {
  while (true) {
    // Cancellation retires admission only; an admitted operation still owns its full completion.
    signal?.throwIfAborted();
    if (GATEWAY_WORK_ADMISSION_STATE.restartDrainReason !== undefined) {
      throw new GatewayDrainingError();
    }
    const admission = isGatewayWorkAdmissionClosed()
      ? null
      : createGatewayRootWorkAdmission(origin ?? "independent", detachedWork);
    if (admission) {
      try {
        return await admission.run(run);
      } finally {
        admission.release();
      }
    }
    await waitForGatewayWorkAdmissionChange(signal);
  }
}

/** Re-admits preserved work whose inherited root was retired or settled before it could run. */
export const runWithGatewayRootWorkReadmission = <T>(run: () => Promise<T>): Promise<T> => {
  const current = currentRootWork.getStore();
  if (!current || !current.released) {
    return run();
  }
  if (current.retiredByReset) {
    return runWithGatewayIndependentRootWorkAdmission(run, "runtime:readmission");
  }
  if (isGatewayWorkAdmissionClosed()) {
    // A fence that closed after enqueue keeps the accepted task on its original
    // path: reservation would only park or refuse it, and the fence itself keeps
    // refusing subordinate entry.
    return run();
  }
  // A settled lease is not a fence, but descendants must not run untracked.
  // Re-enter through normal admission so the span owns a fresh tracked root.
  return runWithGatewayIndependentRootWorkAdmission(run, "runtime:readmission");
};

export function runWithGatewayShutdownCleanupAdmission<T>(
  run: () => Promise<T>,
  origin = GATEWAY_SHUTDOWN_CLEANUP_ORIGIN,
): Promise<T> {
  const admission = createGatewayRootWorkAdmission(origin);
  return admission.run(run).finally(admission.release);
}

export function isInsideGatewayShutdownCleanupChain(): boolean {
  const current = currentRootWork.getStore();
  return (
    current !== undefined && !current.released && current.origin === GATEWAY_SHUTDOWN_CLEANUP_ORIGIN
  );
}

/**
 * Detaches required follow-up from the current admitted transaction.
 * A live parent synchronously reserves a tracked root even after restart or
 * suspension closes admission. The detached root keeps its caller origin
 * because it can outlive the parent; otherwise the normal fence applies.
 */
export function runWithGatewayIndependentRootWorkContinuation<T>(
  run: () => Promise<T>,
  origin = "independent",
): Promise<T> {
  return runWithGatewayRootWorkContinuation(run, origin, false);
}

/**
 * Detached continuations own their async lifetime: like the independent
 * continuation, a live parent synchronously reserves a tracked root even
 * across closed admission fences, but the callback runs inside a fresh
 * detached async work scope so deferred work survives the caller's scope
 * closing instead of inheriting it.
 */
export function runWithGatewayDetachedWorkContinuation<T>(
  run: () => Promise<T>,
  origin = "independent",
  signal?: AbortSignal,
): Promise<T> {
  return runWithGatewayRootWorkContinuation(run, origin, true, signal);
}

function runWithGatewayRootWorkContinuation<T>(
  run: () => Promise<T>,
  origin: string,
  detachedWork: boolean,
  signal?: AbortSignal,
): Promise<T> {
  const parent = currentRootWork.getStore();
  if (!parent || parent.released) {
    return detachedWork
      ? runWithGatewayDetachedWorkAdmission(run, origin, signal)
      : runWithGatewayIndependentRootWorkAdmission(run, origin, getAsyncWorkSignal());
  }
  const admission = createGatewayRootWorkAdmission(origin, detachedWork);
  return admission.run(run).finally(admission.release);
}

function createGatewayRootWorkAdmissionContinuationScope(
  retainRoot: boolean,
): GatewayRootWorkAdmissionContinuationScope | null {
  const current = currentRootWork.getStore();
  if (!current || current.released || !GATEWAY_WORK_ADMISSION_STATE.activeRootWork.has(current)) {
    return null;
  }
  if (retainRoot) {
    current.references += 1;
  }
  const releaseAdmission = retainRoot ? createGatewayRootWorkRelease(current) : undefined;
  let released = false;
  const enter = () => {
    if (released || current.released || !GATEWAY_WORK_ADMISSION_STATE.activeRootWork.has(current)) {
      throw new GatewayDrainingError("gateway root work continuation is no longer active");
    }
    current.references += 1;
    return createGatewayRootWorkRelease(current);
  };
  return {
    release: () => {
      released = true;
      releaseAdmission?.();
    },
    run: async <T>(run: () => Promise<T>) => {
      // Completion owners can settle and release their retained handle inside
      // this callback; keep the root live until that entire callback finishes.
      const releaseRun = enter();
      try {
        return await runWithAsyncStore(currentRootWork, current, run);
      } finally {
        releaseRun();
      }
    },
    runSync: <T>(run: () => T) => {
      const releaseRun = enter();
      try {
        return runWithAsyncStore(currentRootWork, current, run);
      } finally {
        releaseRun();
      }
    },
  };
}

/** Borrows exact root ownership without extending the creating request's lifetime. */
export function captureGatewayRootWorkAdmissionContinuationScope(): GatewayRootWorkAdmissionContinuationScope | null {
  return createGatewayRootWorkAdmissionContinuationScope(false);
}

/** Retains exact root ownership for work that intentionally outlives its handler. */
export function retainGatewayRootWorkAdmissionContinuationScope(): GatewayRootWorkAdmissionContinuationScope | null {
  return createGatewayRootWorkAdmissionContinuationScope(true);
}

/** Transfers an admitted request root to work that intentionally outlives its handler. */
export function retainGatewayRootWorkAdmissionContinuation(): (() => void) | null {
  return retainGatewayRootWorkAdmissionContinuationScope()?.release ?? null;
}

/** Retains an existing root for started effects without admitting or parking unrooted work. */
export async function runWithRetainedGatewayRootWork<T>(run: () => T | Promise<T>): Promise<T> {
  const release = retainGatewayRootWorkAdmissionContinuation();
  try {
    return await run();
  } finally {
    release?.();
  }
}

/**
 * Opens a long-lived subscription whose roots do not defer restart or suspension.
 * The caller must retire it on the restart drain signal; drain then waits for its close.
 */
export function runAsGatewaySubscription<T>(run: () => T): T {
  return subscriptionRootWork.run(true, run);
}

/** Starts process-lifetime work without inheriting the request root that created it. */
export function runOutsideGatewayRootWorkAdmission<T>(run: () => T): T {
  return currentRootWork.getStore() === undefined ? run() : currentRootWork.exit(run);
}

/** Atomically closes new suspension admission before synchronous inspection. */
export function tryBeginGatewaySuspendAdmission(
  onInvalidated: () => void,
  attribution?: { owner: string; leaseId: string; caller: string; reason: string },
): {
  drain: () => boolean;
  commit: () => boolean;
  rollback: (reason?: string) => boolean;
  release: (reason?: string) => boolean;
} | null {
  if (isGatewayWorkAdmissionClosed()) {
    return null;
  }
  GATEWAY_WORK_ADMISSION_STATE.suspendPhase = "preparing";
  const generation = ++GATEWAY_WORK_ADMISSION_STATE.suspendGeneration;
  GATEWAY_WORK_ADMISSION_STATE.suspendInvalidated = onInvalidated;
  const description = JSON.stringify(
    attribution ?? {
      owner: "internal",
      leaseId: String(generation),
      caller: "in-process",
      reason: "suspend",
    },
  );
  GATEWAY_WORK_ADMISSION_STATE.suspendAttribution = description;
  admissionLog.info(`admission closed: suspend phase ${description}`);
  notifyGatewaySuspendAdmission();

  const transition = (
    expected: GatewaySuspendAdmissionPhase,
    next: GatewaySuspendAdmissionPhase,
    reason?: string,
  ): boolean => {
    if (
      GATEWAY_WORK_ADMISSION_STATE.suspendGeneration !== generation ||
      GATEWAY_WORK_ADMISSION_STATE.suspendPhase !== expected
    ) {
      return false;
    }
    GATEWAY_WORK_ADMISSION_STATE.suspendPhase = next;
    if (next === "accepting") {
      GATEWAY_WORK_ADMISSION_STATE.suspendInvalidated = undefined;
      resolveSuspendOpenWaiters();
      GATEWAY_WORK_ADMISSION_STATE.suspendAttribution = undefined;
      admissionLog.info(`admission reopened: suspend phase ${description} exit=${reason}`);
    }
    notifyGatewaySuspendAdmission();
    return true;
  };

  return {
    drain: () => transition("preparing", "draining"),
    commit: () => transition("preparing", "prepared") || transition("draining", "prepared"),
    rollback: (reason = "rollback") => transition("preparing", "accepting", reason),
    release: (reason = "released") =>
      transition("draining", "accepting", reason) || transition("prepared", "accepting", reason),
  };
}

/** Clears restart/suspend admission during SIGUSR2 and isolated tests. */
export function resetGatewayWorkAdmission(): void {
  // SIGUSR2 can abandon old async chains before their finally blocks run.
  // Retire their ALS records so surviving chains must re-enter admission.
  GATEWAY_WORK_ADMISSION_STATE.restartDrainController.abort(
    new GatewayDrainingError("gateway runtime reset"),
  );
  for (const admission of GATEWAY_WORK_ADMISSION_STATE.activeRootWork) {
    admission.references = 0;
    admission.retiredByReset = true;
    admission.released = true;
    notifyGatewayRootWorkRelease(admission, "reset");
  }
  GATEWAY_WORK_ADMISSION_STATE.activeRootWork.clear();
  GATEWAY_WORK_ADMISSION_STATE.restartDrainReason = undefined;
  GATEWAY_WORK_ADMISSION_STATE.restartDrainController = new AbortController();
  GATEWAY_WORK_ADMISSION_STATE.shutdownCleanupController.abort();
  GATEWAY_WORK_ADMISSION_STATE.shutdownCleanupController = createShutdownCleanupController();
  GATEWAY_WORK_ADMISSION_STATE.restartSignalPending = false;
  GATEWAY_WORK_ADMISSION_STATE.restartSignalGeneration += 1;
  if (GATEWAY_WORK_ADMISSION_STATE.suspendPhase !== "accepting") {
    invalidateSuspendAdmission();
  } else {
    GATEWAY_WORK_ADMISSION_STATE.suspendGeneration += 1;
    GATEWAY_WORK_ADMISSION_STATE.suspendInvalidated = undefined;
  }
  resolveSuspendOpenWaiters();
}
