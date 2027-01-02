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

export function createGatewayReloadWaiters() {
  const waits = new WeakMap<GatewayRootWorkAdmission, Set<Promise<unknown>>>();
  return {
    track(result: Promise<unknown>) {
      const root = currentRootWork.getStore();
      if (!root) {
        return;
      }
      const pending = waits.get(root) ?? new Set<Promise<unknown>>();
      waits.set(root, pending);
      pending.add(result);
      const release = () => {
        pending.delete(result);
      };
      void result.then(release, release);
    },
    run<T>(run: () => T): T {
      const outer = reloadWaitingRoots.getStore();
      return runWithAsyncStore(
        reloadWaitingRoots,
        (root) => Boolean(waits.get(root)?.size || outer?.(root)),
        run,
      );
    },
  };
}

export function runWithGatewayReloadWaitingRoot<T>(run: () => T): T {
  const current = currentRootWork.getStore();
  const outer = reloadWaitingRoots.getStore();
  return current
    ? runWithAsyncStore(
        reloadWaitingRoots,
        (root) => root === current || Boolean(outer?.(root)),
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
  runSync: <T>(run: () => T) => T;
};

export type GatewayRestartSignalAdmissionLease = {
  rollback: () => boolean;
};

const GATEWAY_ROOT_WORK_ORIGIN_MAX_CHARS = 80;
const GATEWAY_SHUTDOWN_CLEANUP_ORIGIN = "shutdown-cleanup";

function allocateGatewayRootWork(origin: string): GatewayRootWorkAdmission {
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
  return admission;
}

function createGatewayRootWorkAdmission(
  origin: string,
  detachedWork = false,
): GatewayRootWorkAdmissionLease {
  const admission = allocateGatewayRootWork(origin);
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

export function isGatewayWorkAdmissionClosed(): boolean {
  return isGatewayRestartDraining() || GATEWAY_WORK_ADMISSION_STATE.suspendPhase !== "accepting";
}

export function isGatewaySubordinateWorkAdmissionClosed(): boolean {
  if (isGatewayRestartDraining()) {
    return true;
  }
  const current = currentRootWork.getStore();
  if (current) {
    return current.released;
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
  const phase = getGatewaySuspendAdmissionPhase();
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

export function markGatewayRestartDraining(reason: GatewayDrainReason = "restart"): void {
  if (GATEWAY_WORK_ADMISSION_STATE.restartDrainReason !== undefined) {
    if (reason.startsWith("stop (")) {
      GATEWAY_WORK_ADMISSION_STATE.restartDrainReason = reason;
    }
    return;
  }
  GATEWAY_WORK_ADMISSION_STATE.restartSignalPending = false;
  GATEWAY_WORK_ADMISSION_STATE.restartSignalGeneration += 1;
  GATEWAY_WORK_ADMISSION_STATE.restartDrainReason = reason;
  GATEWAY_WORK_ADMISSION_STATE.restartDrainController.abort(new GatewayDrainingError());
  resolveSuspendOpenWaiters();
  admissionLog.info(`admission closed: ${reason}`);
  if (GATEWAY_WORK_ADMISSION_STATE.suspendPhase !== "accepting") {
    invalidateSuspendAdmission();
  }
}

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
  return tryBeginGatewayIndependentRootWorkAdmission(origin);
}

export function tryBeginGatewayRestartStartupRootWorkAdmission(): GatewayRootWorkAdmissionLease | null {
  if (!isGatewayRestartDraining() || GATEWAY_WORK_ADMISSION_STATE.suspendPhase !== "accepting") {
    return null;
  }
  return createGatewayRootWorkAdmission("restart-startup");
}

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

export function tryBeginGatewayIndependentRootWorkAdmission(
  origin = "independent",
  options: { detachedWork?: boolean } = {},
): GatewayRootWorkAdmissionLease | null {
  if (isGatewayWorkAdmissionClosed()) {
    return null;
  }
  return createGatewayRootWorkAdmission(origin, options.detachedWork === true);
}

export async function waitForGatewayWorkAdmissionChange(
  signal?: AbortSignal,
  settled?: AbortSignal,
): Promise<void> {
  const wake = createDeferredCore();
  const notify = () => wake.resolve();
  const waiters = GATEWAY_WORK_ADMISSION_STATE.suspendOpenWaiters;
  if (
    settled?.aborted ||
    !isGatewayWorkAdmissionClosed() ||
    GATEWAY_WORK_ADMISSION_STATE.restartDrainReason !== undefined
  ) {
    notify();
  } else {
    waiters.add(notify);
    settled?.addEventListener("abort", notify, { once: true });
  }
  try {
    await racePromiseWithAbortSignal(wake.promise, signal);
  } finally {
    waiters.delete(notify);
    settled?.removeEventListener("abort", notify);
  }
}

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

export function runWithGatewayIndependentRootWorkAdmission<T>(
  run: () => Promise<T>,
  origin?: string,
  signal?: AbortSignal,
): Promise<T> {
  return runWithGatewayNewRootWorkAdmission(run, origin, signal, false);
}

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

export const runWithGatewayRootWorkReadmission = <T>(run: () => Promise<T>): Promise<T> =>
  currentRootWork.getStore()?.retiredByReset
    ? runWithGatewayIndependentRootWorkAdmission(run, "runtime:readmission")
    : run();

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

export function runWithGatewayIndependentRootWorkContinuation<T>(
  run: () => Promise<T>,
  origin = "independent",
): Promise<T> {
  return runWithGatewayRootWorkContinuation(run, origin, false);
}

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
  return wrapGatewayRootWork(
    current,
    retainRoot ? createGatewayRootWorkRelease(current) : undefined,
  );
}

export function tryBeginGatewayIndependentRootWorkContinuationScope(
  origin: string,
): GatewayRootWorkAdmissionContinuationScope | null {
  if (isGatewayWorkAdmissionClosed()) {
    return null;
  }
  const root = allocateGatewayRootWork(origin);
  return wrapGatewayRootWork(root, createGatewayRootWorkRelease(root));
}

function wrapGatewayRootWork(
  current: GatewayRootWorkAdmission,
  releaseAdmission?: () => void,
): GatewayRootWorkAdmissionContinuationScope {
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

export function captureGatewayRootWorkAdmissionContinuationScope(): GatewayRootWorkAdmissionContinuationScope | null {
  return createGatewayRootWorkAdmissionContinuationScope(false);
}

export function retainGatewayRootWorkAdmissionContinuationScope(): GatewayRootWorkAdmissionContinuationScope | null {
  return createGatewayRootWorkAdmissionContinuationScope(true);
}

export function retainGatewayRootWorkAdmissionContinuation(): (() => void) | null {
  return retainGatewayRootWorkAdmissionContinuationScope()?.release ?? null;
}

export async function runWithRetainedGatewayRootWork<T>(run: () => T | Promise<T>): Promise<T> {
  const release = retainGatewayRootWorkAdmissionContinuation();
  try {
    return await run();
  } finally {
    release?.();
  }
}

export function runAsGatewaySubscription<T>(run: () => T): T {
  return subscriptionRootWork.run(true, run);
}

export function runOutsideGatewayRootWorkAdmission<T>(run: () => T): T {
  return currentRootWork.getStore() === undefined ? run() : currentRootWork.exit(run);
}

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

export function resetGatewayWorkAdmission(): void {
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
