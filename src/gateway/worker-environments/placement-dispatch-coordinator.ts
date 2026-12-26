import { isDeepStrictEqual } from "node:util";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { createDeferredCore } from "../../shared/deferred.js";
import {
  composePlacementAuthorization,
  type WorkerPlacementAuthorization,
} from "./placement-authorization.js";
import type { WorkerDispatchPlacement } from "./placement-dispatch-failure.js";
import type { WorkerPlacementDispatchService } from "./placement-dispatch.js";
import type { WorkerPlacementRecoveryAdmission } from "./placement-recovery-contract.js";
import type {
  WorkerPlacementDispatchAdmission,
  WorkerPlacementReclaimSource,
} from "./service-contract.js";
import { ensureWorkerSessionPlacement } from "./session-placement-lifecycle.js";

function trackPlacementOperation<T extends WorkerDispatchPlacement | void>(
  run: (
    report: (placement: WorkerDispatchPlacement) => void,
    setupSignal: AbortSignal,
  ) => Promise<T>,
  onTransition?: (placement: WorkerDispatchPlacement) => void,
) {
  let current: WorkerPlacementReclaimSource | undefined;
  let completed: WorkerPlacementReclaimSource | undefined;
  const setup = new AbortController();
  const queuedRemovals: { environmentId: string; reason: Error; authorize?: () => void }[] = [];
  const cancelQueuedSetup = () => {
    if (current?.state !== "syncing") {
      return;
    }
    for (const { environmentId, reason, authorize } of queuedRemovals) {
      if (environmentId !== current.environmentId) {
        continue;
      }
      try {
        authorize?.();
      } catch {
        continue;
      }
      setup.abort(reason);
      return;
    }
  };
  const record = (placement: WorkerDispatchPlacement) => {
    current = {
      state: placement.state,
      generation: placement.generation,
      environmentId: placement.environmentId,
      activeOwnerEpoch: placement.activeOwnerEpoch,
      executionMode: placement.executionMode,
    };
  };
  return {
    currentPlacement: () => current,
    completedPlacement: () => completed,
    cancelSetup: (environmentId: string, reason: Error, authorize?: () => void) => {
      if (current?.state === "syncing") {
        authorize?.();
        setup.abort(reason);
      } else {
        queuedRemovals.push({ environmentId, reason, authorize });
      }
    },
    operation: run((placement) => {
      record(placement);
      cancelQueuedSetup();
      onTransition?.({ ...placement });
    }, setup.signal).then((placement) => {
      if (placement) {
        record(placement);
        completed = current;
      }
      return placement;
    }),
  };
}

export function coordinateWorkerPlacementDispatch(
  service: WorkerPlacementDispatchService,
  admitDispatch: WorkerPlacementDispatchAdmission,
  reportReconciliation?: (operation: () => Promise<void>) => Promise<void>,
  sessionPreparation?: Pick<
    Parameters<typeof ensureWorkerSessionPlacement>[0],
    "placements" | "environments" | "redispatchPlacement"
  > & { warn: (message: string) => void },
): WorkerPlacementDispatchService & {
  ensurePlacement(
    params: Omit<
      Parameters<typeof ensureWorkerSessionPlacement>[0],
      | "placements"
      | "environments"
      | "redispatchPlacement"
      | "dispatch"
      | "startDispatch"
      | "waitForInitialPlacement"
    >,
  ): ReturnType<typeof ensureWorkerSessionPlacement>;
  isPlacementOperationInFlight(sessionId: string): boolean;
  cancelEnvironmentSetup(environmentId: string, authorize?: () => void): void;
  getPendingDeviceDispatchCount(deviceId: string, excludeSessionId?: string): number;
  waitForInitialPlacement(
    this: void,
    placement: WorkerDispatchPlacement,
    signal?: AbortSignal,
  ): Promise<WorkerDispatchPlacement>;
} {
  const sessionTails = new Map<string, Promise<void>>();
  const reserveSessions = (sessionIds: readonly string[]) => {
    const keys = [...new Set(sessionIds)];
    const ready = Promise.all(keys.map((key) => sessionTails.get(key) ?? Promise.resolve())).then(
      () => undefined,
    );
    const settled = createDeferredCore();
    const tail = ready.then(() => settled.promise);
    for (const key of keys) {
      sessionTails.set(key, tail);
    }
    void tail.then(() => {
      for (const key of keys) {
        if (sessionTails.get(key) === tail) {
          sessionTails.delete(key);
        }
      }
    });
    return {
      ready,
      hold<T>(operation: Promise<T>): Promise<T> {
        void operation.then(
          () => settled.resolve(),
          () => settled.resolve(),
        );
        return operation;
      },
    };
  };
  const recoveryAdmission =
    (wait: boolean): WorkerPlacementRecoveryAdmission =>
    async (sessionIds, run) => {
      if (sessionIds.some((key) => sessionTails.has(key) || operationsInFlight.has(key))) {
        if (!wait || sessionIds.length !== 1) {
          return false;
        }
        if (operationsInFlight.has(sessionIds[0]!)) {
          await run("results-only");
          return true;
        }
      }
      const admission = reserveSessions(sessionIds);
      await admission.hold(
        (async () => {
          await admission.ready;
          await run();
        })(),
      );
      return true;
    };
  const tryRecovery = recoveryAdmission(false);
  const waitRecovery = recoveryAdmission(true);
  let fullSweep: Promise<void> | undefined;
  const runReconciliation = (operation: () => Promise<void>, full = true): Promise<void> => {
    if (full && fullSweep) {
      return fullSweep;
    }
    const current = reportReconciliation ? reportReconciliation(operation) : operation();
    if (full) {
      fullSweep = current;
      const release = () => {
        if (fullSweep === current) {
          fullSweep = undefined;
        }
      };
      void current.then(release, release);
    }
    return current;
  };
  type OperationServices = Pick<WorkerPlacementDispatchService, "dispatch" | "move" | "reclaim">;
  type PlacementOperation = {
    [Kind in keyof OperationServices]: {
      kind: Kind;
      request: Parameters<OperationServices[Kind]>[0];
    } & ReturnType<typeof trackPlacementOperation<Awaited<ReturnType<OperationServices[Kind]>>>>;
  }[keyof OperationServices];
  const operationsInFlight = new Map<string, Set<PlacementOperation>>();
  const pendingOperations = (sessionId: string) => [...(operationsInFlight.get(sessionId) ?? [])];
  const registerOperation = (record: PlacementOperation) => {
    const pending = operationsInFlight.get(record.request.sessionId) ?? new Set();
    pending.add(record);
    operationsInFlight.set(record.request.sessionId, pending);
    const release = () => {
      pending.delete(record);
      if (pending.size === 0) {
        operationsInFlight.delete(record.request.sessionId);
      }
    };
    void record.operation.then(release, release);
  };
  const joinOperation = async <T>(operation: Promise<T>, assertCaller?: () => void): Promise<T> => {
    assertCaller?.();
    const result = await operation;
    assertCaller?.();
    return result;
  };
  const runSessionOperation = <T>(
    sessionId: string,
    signal: AbortSignal | undefined,
    run: () => Promise<T>,
  ): Promise<T> => {
    signal?.throwIfAborted();
    const admission = reserveSessions([sessionId]);
    return admission.hold(
      (async () => {
        await racePromiseWithAbortSignal(admission.ready, signal);
        signal?.throwIfAborted();
        return await run();
      })(),
    );
  };
  const runAfterStops = async <T>(
    request: Parameters<WorkerPlacementDispatchAdmission>[0],
    run: (authorize: WorkerPlacementAuthorization, signal?: AbortSignal) => Promise<T>,
    authorize?: WorkerPlacementAuthorization,
    callerSignal?: AbortSignal,
  ): Promise<T> => {
    const predecessors = pendingOperations(request.sessionId).filter(
      (pending) => pending.kind === "reclaim",
    );
    await racePromiseWithAbortSignal(
      Promise.allSettled(predecessors.map((pending) => pending.operation)),
      callerSignal,
    );
    return await admitDispatch(
      request,
      (signal, assertSessionCurrent) =>
        runSessionOperation(request.sessionId, signal, () =>
          run(
            composePlacementAuthorization(authorize, () => assertSessionCurrent?.()),
            signal,
          ),
        ),
      authorize,
      callerSignal,
    );
  };
  const coordinator: ReturnType<typeof coordinateWorkerPlacementDispatch> = {
    async ensurePlacement(params) {
      if (!sessionPreparation) {
        throw new Error("Session placement preparation is unavailable");
      }
      return await ensureWorkerSessionPlacement({
        ...sessionPreparation,
        ...params,
        dispatch: coordinator.dispatch,
        waitForInitialPlacement: coordinator.waitForInitialPlacement,
        startDispatch: async (request, onTransition, authorize, signal) => {
          const started = createDeferredCore<WorkerDispatchPlacement>();
          const requestedHandoff = createDeferredCore();
          const releaseAuthority = params.retainDispatch?.();
          const operation = coordinator.dispatch(
            request,
            (placement) => {
              started.resolve(placement);
              onTransition?.(placement);
            },
            authorize,
            signal,
            (dispatchSignal) =>
              racePromiseWithAbortSignal(requestedHandoff.promise, dispatchSignal),
          );
          if (releaseAuthority) {
            void operation.then(releaseAuthority, releaseAuthority);
          }
          void operation.catch((error: unknown) => {
            try {
              sessionPreparation.warn("Worker setup failed: " + String(error));
            } catch {}
          });
          try {
            await Promise.race([started.promise, operation]);
            return { release: () => requestedHandoff.resolve() };
          } catch (error) {
            requestedHandoff.resolve();
            throw error;
          }
        },
      });
    },
    isPlacementOperationInFlight: (sessionId) => operationsInFlight.has(sessionId),
    cancelEnvironmentSetup(environmentId, authorize) {
      for (const operations of operationsInFlight.values()) {
        for (const operation of operations) {
          if (operation.currentPlacement()?.environmentId === environmentId) {
            operation.cancelSetup(
              environmentId,
              new Error("Worker setup ended because its environment was removed. Start it again."),
              authorize,
            );
          }
        }
      }
    },
    getPendingDeviceDispatchCount(deviceId, excludeSessionId) {
      let count = 0;
      for (const [sessionId, operations] of operationsInFlight) {
        if (sessionId === excludeSessionId) {
          continue;
        }
        for (const operation of operations) {
          if (
            operation.kind === "dispatch" &&
            operation.request.devicePlacement?.consumesWorkerSlot === true &&
            operation.request.deviceId === deviceId
          ) {
            count += 1;
          }
        }
      }
      return count;
    },
    async waitForInitialPlacement(placement, signal) {
      signal?.throwIfAborted();
      const owner = pendingOperations(placement.sessionId).find(
        (operation): operation is Extract<PlacementOperation, { kind: "dispatch" }> =>
          operation.kind === "dispatch" &&
          operation.request.sessionKey === placement.sessionKey &&
          operation.request.agentId === placement.agentId &&
          operation.request.executionMode === placement.executionMode,
      );
      if (!owner) {
        throw new Error("Worker setup has no matching live dispatch owner. Retry setup.");
      }
      const completed = await racePromiseWithAbortSignal(owner.operation, signal);
      if (!completed) {
        throw new Error("Worker setup did not publish a ready placement. Retry setup.");
      }
      return completed;
    },
    dispatch: async (request, onTransition, authorize, callerSignal, awaitRequestedHandoff) => {
      callerSignal?.throwIfAborted();
      const inFlight = pendingOperations(request.sessionId).find(
        (pending) => pending.kind === "dispatch",
      );
      if (inFlight) {
        if (!isDeepStrictEqual(inFlight.request, request)) {
          throw new Error(`Session ${request.sessionKey} is already dispatching another request`);
        }
        return await racePromiseWithAbortSignal(
          joinOperation(inFlight.operation, authorize),
          callerSignal,
        );
      }
      const tracked = trackPlacementOperation(
        (report, setupSignal) =>
          runAfterStops(
            request,
            (current, signal) =>
              service.dispatch(request, report, current, signal, awaitRequestedHandoff),
            authorize,
            callerSignal ? AbortSignal.any([callerSignal, setupSignal]) : setupSignal,
          ),
        onTransition,
      );
      registerOperation({ kind: "dispatch", request, ...tracked });
      return await tracked.operation;
    },
    forceDestroyEnvironment: async (environmentId, onCleanupError, authorize) => {
      const sessionIds = new Set(await service.readEnvironmentSessionIds(environmentId));
      for (const sessionId of service.getEnvironmentAttachedSessionIds(environmentId)) {
        sessionIds.add(sessionId);
      }
      for (const [sessionId, operations] of operationsInFlight) {
        if (
          [...operations].some((entry) => entry.currentPlacement()?.environmentId === environmentId)
        ) {
          sessionIds.add(sessionId);
        }
      }
      const refused = createDeferredCore<never>();
      void refused.promise.catch(() => undefined);
      coordinator.cancelEnvironmentSetup(environmentId, () => {
        try {
          authorize?.();
        } catch (error) {
          refused.reject(error);
          throw error;
        }
      });
      const admission = reserveSessions([...sessionIds]);
      return await admission.hold(
        (async () => {
          await Promise.race([admission.ready, refused.promise]);
          return await service.forceDestroyEnvironment(environmentId, onCleanupError, authorize);
        })(),
      );
    },
    move: async (request, onTransition, authorize) => {
      const inFlight = pendingOperations(request.sessionId).find(
        (pending) => pending.kind === "move",
      );
      if (inFlight) {
        if (!isDeepStrictEqual(inFlight.request, request)) {
          throw new Error(`Session ${request.sessionKey} is already moving to another target`);
        }
        return await joinOperation(inFlight.operation, authorize);
      }
      const tracked = trackPlacementOperation(
        (report, setupSignal) =>
          runAfterStops(
            request,
            (current, signal) => service.move(request, report, current, signal),
            authorize,
            setupSignal,
          ),
        onTransition,
      );
      registerOperation({ kind: "move", request, ...tracked });
      return await tracked.operation;
    },
    reclaim: async (request, authorize, beforeDrain) => {
      const operations = pendingOperations(request.sessionId).filter(
        (operation) =>
          operation.request.sessionKey === request.sessionKey &&
          operation.request.agentId === request.agentId,
      );
      const hasPendingDispatch = () =>
        operations.some(
          (operation) =>
            operation.kind !== "reclaim" &&
            operationsInFlight.get(request.sessionId)?.has(operation),
        );
      const isPending = () =>
        operations.some((operation) => operationsInFlight.get(request.sessionId)?.has(operation));
      const latestPlacement = (read: "currentPlacement" | "completedPlacement") =>
        operations.reduce<WorkerPlacementReclaimSource | undefined>((latest, pending) => {
          const current = pending[read]();
          return current && (!latest || current.generation > latest.generation) ? current : latest;
        }, undefined);
      const tracked = trackPlacementOperation((report) =>
        service.reclaim(
          request,
          authorize,
          beforeDrain,
          (run) => runSessionOperation(request.sessionId, undefined, run),
          operations.length
            ? {
                isCurrent: isPending,
                hasPendingDispatch,
                currentPlacement: () => latestPlacement("currentPlacement"),
                completedPlacement: () => latestPlacement("completedPlacement"),
                settled: Promise.allSettled(operations.map((pending) => pending.operation)),
              }
            : undefined,
          report,
        ),
      );
      registerOperation({ kind: "reclaim", request, ...tracked });
      return await tracked.operation;
    },
    getEnvironmentAttachedSessionIds: (environmentId) =>
      service.getEnvironmentAttachedSessionIds(environmentId),
    readEnvironmentSessionIds: (environmentId) => service.readEnvironmentSessionIds(environmentId),
    subscribeOrphanWorkspaceChanges: service.subscribeOrphanWorkspaceChanges,
    reconcile: (mode) => runReconciliation(() => service.reconcile(mode, tryRecovery)),
    reconcileActive: (environmentId) =>
      environmentId === undefined
        ? runReconciliation(() => service.reconcileActive(undefined, tryRecovery))
        : runReconciliation(() => service.reconcileActive(environmentId, waitRecovery), false),
  };
  return coordinator;
}
