import { AsyncLocalStorage } from "node:async_hooks";
import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
import {
  createRetainedOperation,
  flatMapRetainedOperation,
  type RetainedOperation,
} from "./retained-operation.js";
import type { WorkerLifecycle } from "./worker-lifecycle.js";
import {
  serviceNativeWorkerPass,
  type WorkerTaskHost,
  type WorkerRetirementReason,
} from "./worker-task-host.js";
import {
  areWorkerNativeSectionsSettled,
  cancelWorkerNativeSections,
  waitForWorkerNativeSections,
} from "./worker-task-native-sections.js";
import type { Slot, WorkerTaskPoolOptions } from "./worker-task-pool.types.js";

const WORKER_WARM_WINDOW_MS = 5 * 60_000;

export function isWorkerIdleForPressure(idleSince: number | undefined, critical = false): boolean {
  return idleSince !== undefined && (critical || performance.now() - idleSince >= 1_000);
}

export function createWorkerIdleTimers(runInContext: <T>(operation: () => T) => T) {
  const schedule = setTimeout;
  const cancel = clearTimeout;
  return {
    clear(this: void, target: { idleTimer?: NodeJS.Timeout }): void {
      cancel(target.idleTimer);
      target.idleTimer = undefined;
    },
    arm(target: { idleTimer?: NodeJS.Timeout }, timeoutMs: number, retire: () => void): void {
      if (target.idleTimer) {
        return;
      }
      target.idleTimer = runInContext(() =>
        schedule(() => {
          target.idleTimer = undefined;
          retire();
        }, timeoutMs),
      );
      target.idleTimer.unref();
    },
  };
}

export function createWorkerTaskPoolRetirement<Input, Output>({
  slots,
  options,
  retainOneIdleWorker,
  runInContext,
  dispatch,
  onRotationComplete,
  serviceDeadlines,
  markWorkerRetirement,
  serviceHost,
}: {
  slots: Set<Slot<Input, Output>>;
  options: WorkerTaskPoolOptions<Output>;
  retainOneIdleWorker?: true;
  runInContext: <T>(operation: () => T) => T;
  dispatch: () => void;
  onRotationComplete: () => void;
  serviceDeadlines: () => void;
  markWorkerRetirement: WorkerTaskHost["workerRetiring"];
  serviceHost: Pick<
    WorkerTaskHost,
    "serviceNativeWorkers" | "flushWorkerDiagnostics" | "workerStopped"
  >;
}) {
  const artifactCleanups = new Map<Promise<void>, RetainedOperation<void>>();
  let lastIdleRetirementAt = -Infinity;
  let warmSlot: Slot<Input, Output> | undefined;
  let lastBurstRetirementAt = -Infinity;
  let warmBurstSlot: Slot<Input, Output> | undefined;
  let rotation: RetainedOperation<void> | undefined;
  let rotationFailed = false;
  const idleTimers = createWorkerIdleTimers(runInContext);
  const now = performance.now.bind(performance);
  const idleSlots = retainOneIdleWorker ? new Set<Slot<Input, Output>>() : undefined;
  let shared: Slot<Input, Output> | undefined;
  function newestIdle() {
    if (!idleSlots) {
      return undefined;
    }
    let newest: Slot<Input, Output> | undefined;
    for (const slot of idleSlots) {
      newest = slot;
    }
    return newest;
  }
  function clearIdle(slot: Slot<Input, Output>): void {
    slot.idleSince = undefined;
    idleSlots?.delete(slot);
    idleTimers.clear(slot);
  }
  function primarySlot() {
    if (shared) {
      return shared;
    }
    for (const slot of slots) {
      if (!slot.retiring && !slot.retirementFailed) {
        return slot;
      }
    }
    return undefined;
  }
  const isBurstSlot = (slot: Slot<Input, Output>) => {
    const primary = options.burstIdleTimeoutMs === undefined ? undefined : primarySlot();
    return primary !== undefined && primary !== slot;
  };

  function startRotate(): RetainedOperation<void> {
    if (rotation) {
      return rotation;
    }
    const runRotation = AsyncLocalStorage.snapshot();
    let retirements: RetainedOperation<void>[] | undefined;
    let artifacts: RetainedOperation<void> | undefined;
    let advancing = false;
    const completion = createRetainedOperation<void>(() => {
      serviceNativeWorkerPass(serviceHost, rotationSlots);
      serviceDeadlines();
      for (const retiring of retirements ?? []) {
        retiring.service();
      }
      artifacts?.service();
      advance();
    });
    rotation = completion.operation;
    rotationFailed = false;
    const rotationSlots = [...slots];
    const tasks = rotationSlots.flatMap((slot) => (slot.task ? [slot.task] : []));
    const advance = () =>
      runRotation(() => {
        if (advancing || completion.operation.read().status !== "pending") {
          return;
        }
        advancing = true;
        try {
          if (tasks.some((task) => task.read().status === "pending")) {
            return;
          }
          if (!retirements) {
            retirements = rotationSlots.map((slot) => startRetire(slot, "rotation"));
            for (const retiring of retirements) {
              void retiring.result.then(advance, advance);
            }
          }
          for (const retiring of retirements) {
            const stopped = retiring.read();
            if (stopped.status === "rejected") {
              throw stopped.error;
            }
            if (stopped.status === "pending") {
              return;
            }
          }
          if (!artifacts) {
            artifacts = startJoinArtifacts();
            void artifacts.result.then(advance, advance);
          }
          const cleaned = artifacts.read();
          if (cleaned.status === "pending") {
            return;
          }
          if (cleaned.status === "rejected") {
            throw cleaned.error;
          }
          lastIdleRetirementAt = -Infinity;
          lastBurstRetirementAt = -Infinity;
          rotation = undefined;
          onRotationComplete();
          completion.resolve();
          dispatch();
        } catch (error) {
          rotation = undefined;
          rotationFailed = true;
          completion.reject(error);
        } finally {
          advancing = false;
        }
      });
    for (const task of tasks) {
      void task.promise.then(advance, advance);
    }
    advance();
    return completion.operation;
  }

  function startRetire(
    slot: Slot<Input, Output>,
    reason: WorkerRetirementReason = "closed",
  ): RetainedOperation<void> {
    if (reason === "idle_timeout") {
      if (isBurstSlot(slot)) {
        lastBurstRetirementAt = now();
      } else {
        lastIdleRetirementAt = now();
      }
    }
    if (warmSlot === slot) {
      warmSlot = undefined;
    }
    if (warmBurstSlot === slot) {
      warmBurstSlot = undefined;
    }
    if (shared === slot) {
      shared = undefined;
    }
    if (slot.worker) {
      markWorkerRetirement(slot.worker, reason);
    }
    clearIdle(slot);
    cancelWorkerNativeSections(slot.nativeSections);
    if (slot.retiring) {
      return slot.retiring;
    }
    const runRetirement = AsyncLocalStorage.snapshot();
    let nativeStop: RetainedOperation<void> | undefined;
    let diagnosticFlush: RetainedOperation<void> | null | undefined;
    let observingSection = false;
    let advancing = false;
    const completion = createRetainedOperation<void>(() => {
      nativeStop?.service();
      advance();
    });
    const advance = () =>
      runRetirement(() => {
        if (advancing || completion.operation.read().status !== "pending") {
          return;
        }
        advancing = true;
        try {
          if (slot.creating) {
            return;
          }
          if (!areWorkerNativeSectionsSettled(slot.nativeSections)) {
            if (!observingSection) {
              observingSection = true;
              void Promise.resolve(waitForWorkerNativeSections(slot.nativeSections)).then(
                advance,
                completion.reject,
              );
            }
            return;
          }
          if (slot.worker && !nativeStop) {
            markWorkerRetirement(slot.worker, reason);
            try {
              if (diagnosticFlush === undefined) {
                diagnosticFlush = serviceHost.flushWorkerDiagnostics?.(slot.worker, reason) ?? null;
                void diagnosticFlush?.result.then(advance, advance);
              }
              diagnosticFlush?.service();
              if (diagnosticFlush?.read().status === "pending") {
                return;
              }
            } catch {
              diagnosticFlush = null;
            }
            if (slot.native) {
              nativeStop = slot.native.stop();
            } else {
              const stopped = createRetainedOperation<void>(() => {});
              nativeStop = stopped.operation;
              void Promise.resolve()
                .then(() => slot.worker!.terminate())
                .then(() => stopped.resolve(), stopped.reject);
            }
            if (serviceHost.workerStopped) {
              const worker = slot.worker;
              nativeStop = flatMapRetainedOperation(nativeStop, () => {
                const settled = createRetainedOperation<void>(() => {});
                const finishing = serviceHost.workerStopped?.(worker);
                if (finishing) {
                  void finishing.then(() => settled.resolve(), settled.reject);
                } else {
                  settled.resolve();
                }
                return settled.operation;
              });
            }
            void nativeStop.result.then(advance, advance);
          }
          const stopped = nativeStop?.read();
          if (stopped?.status === "pending") {
            return;
          }
          if (stopped?.status === "rejected") {
            throw stopped.error;
          }
          slot.retired = true;
          const releaseResources = slot.releaseResources;
          if (releaseResources) {
            runInContext(() => {
              const cleanup = (async () => {
                try {
                  await releaseResources();
                } catch (error) {
                  try {
                    process.emitWarning(`Worker task resource release failed: ${String(error)}`);
                  } catch {}
                }
              })();
              const settled = createRetainedOperation<void>(() => {});
              artifactCleanups.set(cleanup, settled.operation);
              void cleanup.then(() => {
                artifactCleanups.delete(cleanup);
                settled.resolve();
              }, settled.reject);
            });
          }
          slot.worker?.removeAllListeners();
          slots.delete(slot);
          for (const complete of slot.completions ?? []) {
            complete();
          }
          slot.completions = undefined;
          dispatch();
          completion.resolve();
        } catch (error) {
          try {
            void Promise.resolve(options.onRetirementFailure?.(error)).catch(() => undefined);
          } catch {}
          slot.retirementFailed = true;
          slot.retiring = undefined;
          completion.reject(error);
        } finally {
          advancing = false;
        }
      });
    slot.retiring = completion.operation;
    if (slot.worker && options.onWorkerRetiring) {
      try {
        options.onWorkerRetiring(slot.worker.threadId, reason);
      } catch {}
    }
    void Promise.resolve().then(advance);
    return completion.operation;
  }

  function retire(slot: Slot<Input, Output>, reason?: WorkerRetirementReason): Promise<void> {
    return startRetire(slot, reason).result;
  }

  function startJoinArtifacts(): RetainedOperation<void> {
    const pending = [...artifactCleanups.values()];
    const joined = createRetainedOperation<void>(() => {
      for (const operation of pending) {
        operation.service();
      }
      advance();
    });
    const advance = () => {
      const outcomes = pending.map((operation) => operation.read());
      const failure = outcomes.find((outcome) => outcome.status === "rejected");
      if (failure?.status === "rejected") {
        joined.reject(failure.error);
      } else if (outcomes.every((outcome) => outcome.status === "fulfilled")) {
        joined.resolve();
      }
    };
    for (const operation of pending) {
      void operation.result.then(advance, advance);
    }
    advance();
    return joined.operation;
  }

  async function retryFailedRetirements(): Promise<void> {
    const outcomes = await Promise.allSettled(
      [...slots].filter((slot) => slot.retirementFailed).map((slot) => retire(slot)),
    );
    outcomes.push(...(await Promise.allSettled(artifactCleanups.keys())));
    const errors = outcomes.flatMap((outcome) =>
      outcome.status === "rejected"
        ? [toErrorObject(outcome.reason, "worker retirement retry failed")]
        : [],
    );
    const firstError = errors[0];
    if (firstError) {
      throw errors.length === 1
        ? firstError
        : new AggregateError(errors, "Worker retirement retries failed", { cause: firstError });
    }
  }

  function retireAfterIdle(slot: Slot<Input, Output>): void {
    const idleSince = slot.idleSince;
    const settled = waitForWorkerNativeSections(slot.nativeSections);
    if (!settled) {
      void retire(slot, "idle_timeout").catch(() => undefined);
      return;
    }
    void settled.then(() => {
      if (slot.idleSince === idleSince && !slot.retiring && newestIdle() !== slot) {
        retireAfterIdle(slot);
      }
    });
  }

  function idle(slot: Slot<Input, Output>): void {
    const burst = isBurstSlot(slot);
    const idleMs = (burst ? options.burstIdleTimeoutMs : options.idleTimeoutMs) ?? 60_000;
    const scheduledAt = now();
    const idleSince = (slot.idleSince ??= scheduledAt);
    if (idleMs <= 0) {
      return;
    }
    if (idleSlots && !idleSlots.has(slot)) {
      const previous = newestIdle();
      idleSlots.add(slot);
      if (previous && !previous.idleTimer) {
        retireAfterIdle(previous);
      }
    }
    if (!burst && !warmSlot && now() - lastIdleRetirementAt < WORKER_WARM_WINDOW_MS) {
      warmSlot = slot;
    }
    if (
      burst &&
      (!warmBurstSlot || !isBurstSlot(warmBurstSlot)) &&
      now() - lastBurstRetirementAt < WORKER_WARM_WINDOW_MS
    ) {
      warmBurstSlot = slot;
    }
    const timeoutMs = burst
      ? warmBurstSlot === slot
        ? idleMs * 3
        : idleMs
      : warmSlot === slot
        ? Math.max(idleMs, WORKER_WARM_WINDOW_MS)
        : idleMs;
    idleTimers.arm(slot, Math.max(0, timeoutMs - (scheduledAt - idleSince)), () => {
      if (newestIdle() === slot) {
        return;
      }
      if (burst && !isBurstSlot(slot)) {
        idle(slot);
        return;
      }
      retireAfterIdle(slot);
    });
  }

  return {
    preferShared(this: void, slot: Slot<Input, Output>) {
      if (
        options.burstIdleTimeoutMs === undefined ||
        idleSlots ||
        slot.retiring ||
        slot.retirementFailed
      ) {
        return;
      }
      const previous = primarySlot();
      shared = slot;
      if (previous && previous !== slot) {
        if (warmSlot === previous) {
          warmSlot = undefined;
        }
        if (previous.idleSince !== undefined) {
          idleTimers.clear(previous);
          idle(previous);
        }
      }
    },
    get preferredIdle() {
      return newestIdle() ?? (shared?.task ? undefined : shared);
    },
    get dispatchAllowed() {
      return rotation === undefined && !rotationFailed;
    },
    startRotate,
    retire,
    startRetire,
    service() {
      const current = [...slots];
      for (const slot of current) {
        slot.retiring?.service();
      }
      rotation?.service();
    },
    clearIdle,
    idle,
    retireIdle(resourceClosures: WeakMap<WorkerLifecycle, { pending: number }>, critical = false) {
      for (const slot of slots) {
        if (
          !slot.task &&
          !slot.retiring &&
          !slot.retirementFailed &&
          slot.worker &&
          isWorkerIdleForPressure(slot.idleSince, critical) &&
          areWorkerNativeSectionsSettled(slot.nativeSections) &&
          !resourceClosures.get(slot.worker)?.pending
        ) {
          void retire(slot, "memory_pressure").catch(() => undefined);
        }
      }
    },
    retryFailedRetirements,
    joinArtifacts: () => startJoinArtifacts().result,
  };
}
