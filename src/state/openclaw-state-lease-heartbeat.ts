import { MessageChannel, receiveMessageOnPort } from "node:worker_threads";
import {
  collectNestedErrorCandidates,
  extractErrorCode,
  toErrorObject,
} from "@openclaw/normalization-core/error-coercion";
import { getDatabaseEngineSelection } from "../infra/database-engine/context.js";
import { captureStateDatabaseAccess } from "../infra/gateway-state-owner.js";
import {
  createPostgresPoolEndpoints,
  postgresPoolTransferList,
} from "../infra/postgres-sync/pool.js";
import { runtimeProcessEntrypoints } from "../infra/runtime-process-entrypoints.js";
import {
  resolveRuntimeWorkerThreadExecArgv,
  resolveRuntimeWorkerUrl,
} from "../infra/runtime-worker-url.js";
import { trackSqliteDatabaseAdmissionWorker } from "../infra/sqlite-database-admission.js";
import { formatSqliteErrorCodeSuffix } from "../infra/sqlite-error-diagnostics.js";
import { retainSqliteWriteAdmissionService } from "../infra/sqlite-transaction.js";
import { readDatabasePathIdentitySync } from "../infra/sqlite-worker-identity.js";
import { createSqliteDatabaseAdmissionRelay } from "../infra/sqlite-worker-operation-admission.js";
import { createCpuTrackedWorker } from "../infra/worker-cpu.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { createDeferredCore } from "../shared/deferred.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { scheduleAbsoluteDeadline } from "../utils/absolute-deadline.js";
import {
  createOpenClawStateLeaseLostError,
  formatLeaseRenewalError,
  isRetryableLeaseRenewalError,
  OpenClawStateLeaseError,
} from "./openclaw-state-lease-error.js";
import {
  acquireLeaseHeartbeatCarrier,
  type LeaseHeartbeatCarrier,
} from "./openclaw-state-lease-heartbeat-carrier.js";
import {
  createLeaseHeartbeatCleanup,
  type LeaseHeartbeatCleanup,
} from "./openclaw-state-lease-heartbeat-cleanup.js";
import {
  createLeaseHeartbeatState,
  leaseHeartbeatState as state,
  leaseHeartbeatStartupPhase,
  LEASE_HEARTBEAT_START_TIMEOUT_MS,
  LEASE_CONTENTION_RETRY_MS,
  type LeaseHeartbeatLoss,
  type LeaseHeartbeatRenewalFailure,
  type LeaseHeartbeatRequest,
  type LeaseHeartbeatWorkerData,
} from "./openclaw-state-lease-heartbeat-shared.js";
import type { OpenClawStateWorkerContext } from "./openclaw-state-worker-context.types.js";
import {
  hydrateOpenClawStateWorkerError,
  retainOpenClawStateWorkerErrorPayload,
} from "./openclaw-state-worker-error.js";

export type { LeaseHeartbeatCleanup } from "./openclaw-state-lease-heartbeat-cleanup.js";

const MIN_WORKER_OPERATION_TIMEOUT_MS = 1_000;
const leaseLog = createSubsystemLogger("state/lease");

/** Parent-scheduled renewal; the lease owner retains each actor operation and its settlement. */
export function startOpenClawStateLeaseTimer(params: {
  identity: { scope: string; key: string };
  observation: BigInt64Array<SharedArrayBuffer>;
  leaseMs: number;
  heartbeatMs: number;
  renew(): Promise<unknown>;
  onRenewError(error: unknown): void;
  onLost(error: Error): void;
}) {
  let stopped = false;
  let expiryClosed = false;
  let renewal: Promise<unknown> | undefined;
  let cancelExpiry: (() => void) | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const clearTimers = () => {
    clearInterval(heartbeat);
    clearTimeout(retry);
    retry = undefined;
    heartbeat = undefined;
  };
  let attempts = 0;
  let failures = 0;
  let attemptStartedAt = 0;
  let attemptExpiry = 0;
  let lastFailure: string | undefined;
  const label = `scope=${JSON.stringify(params.identity.scope)}, key=${JSON.stringify(params.identity.key)}`;
  const renew = () => {
    if (stopped || renewal) {
      return;
    }
    clearTimeout(retry);
    retry = undefined;
    attempts++;
    attemptStartedAt = Date.now();
    attemptExpiry = Number(Atomics.load(params.observation, state.expiresAt));
    lastFailure = undefined;
    const pending = (async () => params.renew())();
    renewal = pending;
    void pending.then(
      () => {
        renewal = undefined;
      },
      (error: unknown) => {
        renewal = undefined;
        lastFailure = formatLeaseRenewalError(error);
        if (extractErrorCode(error) !== "OPENCLAW_STATE_LEASE_LOST") {
          failures++;
          if (failures === 1) {
            leaseLog.warn(
              `state lease renewal failed (${label}, attempt=${attempts}, ${lastFailure})`,
            );
          }
        }
        params.onRenewError(error);
        if (!stopped && isRetryableLeaseRenewalError(error)) {
          // Waiting for the next normal tick can leave no retry before durable expiry.
          retry = setTimeout(renew, LEASE_CONTENTION_RETRY_MS);
          retry.unref?.();
        }
      },
    );
  };
  heartbeat = setInterval(renew, params.heartbeatMs);
  heartbeat.unref?.();
  const checkExpiry = () => {
    cancelExpiry = undefined;
    if (expiryClosed) {
      return;
    }
    // Commit publication can precede the actor reply in the parent's event queue.
    const expiresAt = Number(Atomics.load(params.observation, state.expiresAt));
    if (expiresAt <= Date.now()) {
      stopped = true;
      expiryClosed = true;
      clearTimers();
      // Durable publication can outlive its reply or supersede an earlier failure.
      const detail = renewal
        ? `renewal pending, attempt=${attempts}, pendingSince=${new Date(attemptStartedAt).toISOString()}, pendingMs=${Date.now() - attemptStartedAt}`
        : lastFailure && attemptExpiry === expiresAt
          ? `last renewal failed, attempt=${attempts}, ${lastFailure}`
          : `no renewal attempted since last commit, lastSuccessAgeMs=${Date.now() - (expiresAt - params.leaseMs)}`;
      const message = `state lease expired (${label}, ${detail}, renewalFailures=${failures})`;
      leaseLog.warn(message);
      params.onLost(new Error(message));
      return;
    }
    cancelExpiry = scheduleAbsoluteDeadline(expiresAt, checkExpiry, undefined, { unref: true });
  };
  try {
    checkExpiry();
  } catch (error) {
    clearTimers();
    cancelExpiry?.();
    throw error;
  }
  const stopRenewal = async () => {
    stopped = true;
    clearTimers();
    if (renewal) {
      // The lease owner handles the error; stopping must still join native settlement.
      await Promise.allSettled([renewal]);
    }
  };
  return {
    isExpired: () => Number(Atomics.load(params.observation, state.expiresAt)) <= Date.now(),
    stopRenewal,
    async close() {
      await stopRenewal();
      if (!expiryClosed && failures > 0) {
        leaseLog.warn(
          `state lease released (${label}, attempts=${attempts}, renewalFailures=${failures})`,
        );
      }
      expiryClosed = true;
      cancelExpiry?.();
      cancelExpiry = undefined;
    },
  };
}

type PendingHeartbeatRequest = {
  deferred: ReturnType<typeof createDeferredCore<number>>;
  assertCurrent?: () => void;
  operation: LeaseHeartbeatRequest["operation"];
  budget: {
    remainingMs(): number;
    unresponsive(
      trigger: "reply" | "deadline",
      phase: LeaseHeartbeatRequest["operation"],
      requestId: number,
      returnedExpiresAt?: number,
    ): Error;
  };
  timer?: ReturnType<typeof setTimeout>;
};

export function startOpenClawStateLeaseHeartbeat(
  params: Omit<
    LeaseHeartbeatWorkerData,
    | "shared"
    | "renewalProgress"
    | "expectedIdentity"
    | "deferActivation"
    | "databaseAdmissionPort"
    | "lossPort"
    | "databaseEngineSelection"
  > & {
    identity: Parameters<typeof createOpenClawStateLeaseLostError>[0];
    /** The caller retains its shared-state actor through startup and failure teardown. */
    startupContext?: OpenClawStateWorkerContext;
    retainCleanup?: (cleanup: LeaseHeartbeatCleanup) => void;
    expiresAt: number;
    onLost: (error: Error) => void;
    /** Actor renewals publish their committed expiry before replying to the parent. */
    expiryObservation?: BigInt64Array<SharedArrayBuffer>;
    renewDuringStartup?: () => number | Promise<number | "retry">;
  },
) {
  const { startupContext } = params;
  startupContext?.admission.assertCurrent();
  if (startupContext && params.path !== startupContext.admission.databasePath) {
    throw new Error("state lease heartbeat path differs from its captured admission");
  }
  const databasePath = startupContext?.admission.databasePath ?? params.path;
  const expectedIdentity =
    startupContext?.admission.identity.key ?? readDatabasePathIdentitySync(databasePath).key;
  if (!expectedIdentity.startsWith("file:")) {
    throw new Error("state lease heartbeat requires an established database identity");
  }
  const startedAt = performance.now();
  let onlineObserved = false;
  const shared = params.expiryObservation ?? createLeaseHeartbeatState();
  Atomics.store(shared, state.expiresAt, BigInt(params.expiresAt));
  const ready = createDeferredCore();
  // Synchronous startup failures can occur before the caller receives ready.
  void ready.promise.catch(() => {});
  const pending = new Map<number, PendingHeartbeatRequest>();
  let nextRequestId = 0;
  let cancelExpiry: (() => void) | undefined;
  const rejectPending = (error: Error) => {
    for (const reply of pending.values()) {
      clearTimeout(reply.timer);
      reply.deferred.reject(error);
    }
    pending.clear();
  };
  let startupRenewal: ReturnType<typeof setTimeout> | undefined;
  let startupHandoff = false;
  let activationSent = false;
  const clearStartupTimers = () => {
    clearTimeout(startTimer);
    clearTimeout(startupRenewal);
    startupRenewal = undefined;
  };
  const close = () => {
    Atomics.store(shared, state.status, state.closed);
    clearStartupTimers();
    cancelExpiry?.();
    const error = new Error("state lease heartbeat closed");
    ready.reject(error);
    rejectPending(error);
  };
  const lifecycle = createLeaseHeartbeatCleanup({
    cancel: close,
    finish: () => databaseAdmission.finish(),
    release: () => {
      releaseAdmissionService();
      lossPort.close();
      workerLossPort.close();
    },
  });
  let lossReported = false;
  let workerLoss: LeaseHeartbeatLoss | undefined;
  const { port1: lossPort, port2: workerLossPort } = new MessageChannel();
  lossPort
    .on("message", (loss: LeaseHeartbeatLoss) => {
      workerLoss ??= loss;
    })
    .unref();
  const readWorkerLoss = () => {
    // This private port can be drained without yielding to queued parent callbacks.
    workerLoss ??= receiveMessageOnPort(lossPort)?.message;
    return workerLoss;
  };
  const lossDetail = () => {
    const loss = readWorkerLoss();
    return loss ? ` (lossPath=${loss.path}, lossOutcome=${loss.outcome})` : "";
  };
  const lost = (cause: Error, loss = readWorkerLoss()?.leaseLoss) => {
    // Bounded reports need identity first; keep the original heartbeat diagnostics too.
    const error = createOpenClawStateLeaseLostError(params.identity, cause, loss);
    error.message += `: ${cause.message}`;
    return error;
  };
  const fail = (cause: Error) => {
    if (lossReported || Atomics.load(shared, state.status) === state.closed) {
      return;
    }
    lossReported = true;
    const loss = readWorkerLoss()?.leaseLoss;
    const error =
      loss && !(cause instanceof OpenClawStateLeaseError && cause.loss) ? lost(cause, loss) : cause;
    // Shared-state checks can win before worker events; decorate the first loss here.
    error.message += lossDetail();
    Atomics.store(shared, state.status, state.lost);
    clearStartupTimers();
    cancelExpiry?.();
    ready.reject(error);
    rejectPending(error);
    params.onLost(error);
  };
  const assertRunning = () => {
    // Shared loss can precede carrier notification; publish it before returning to the owner.
    if (Atomics.load(shared, state.status) !== state.ready) {
      const error = lost(new Error("state lease heartbeat is not running"));
      fail(error);
      throw error;
    }
  };
  const remainingLeaseMs = () => Number(Atomics.load(shared, state.expiresAt)) - Date.now();
  const operationBudget = () => {
    const requestedAt = performance.now();
    const operationDeadline =
      requestedAt + Math.max(MIN_WORKER_OPERATION_TIMEOUT_MS, params.leaseMs);
    // Slow native storage and delayed delivery share one finite operation bound.
    const remainingMs = () => Math.min(remainingLeaseMs(), operationDeadline - performance.now());
    return {
      remainingMs,
      unresponsive(
        trigger: "reply" | "deadline",
        phase: LeaseHeartbeatRequest["operation"],
        id: number,
        returnedExpiresAt?: number,
      ) {
        // Sample before fail() overwrites status. Diagnostics never refresh the budget.
        const now = performance.now();
        const details = [
          `phase=${phase}`,
          `trigger=${trigger}`,
          `requestId=${id}`,
          `elapsedMs=${Math.round(now - requestedAt)}`,
          `operationRemainingMs=${Math.round(operationDeadline - now)}`,
          `leaseRemainingMs=${Math.round(remainingLeaseMs())}`,
          `status=${Atomics.load(shared, state.status)}`,
          ...(returnedExpiresAt === undefined
            ? []
            : [`returnedLeaseRemainingMs=${Math.round(returnedExpiresAt - Date.now())}`]),
        ];
        return new Error(`state lease heartbeat is not responsive (${details.join(", ")})`);
      },
    };
  };
  const watchExpiry = () => {
    cancelExpiry?.();
    const observedStatus = Atomics.load(shared, state.status);
    if (observedStatus === state.closed) {
      return;
    }
    if (observedStatus !== state.ready) {
      fail(new Error("state lease heartbeat is not running"));
      return;
    }
    const expiresAt = Number(Atomics.load(shared, state.expiresAt));
    if (expiresAt <= Date.now()) {
      fail(new Error("state lease heartbeat lease expired"));
      return;
    }
    cancelExpiry = scheduleAbsoluteDeadline(expiresAt, watchExpiry);
  };
  const settleStartup = (trigger: "timeout" | "message") => {
    clearTimeout(startTimer);
    if (trigger === "timeout" && Atomics.load(shared, state.status) === state.starting) {
      const elapsedMs = performance.now() - startedAt;
      const remainingMs = Math.min(
        LEASE_HEARTBEAT_START_TIMEOUT_MS - elapsedMs,
        Number(Atomics.load(shared, state.expiresAt)) - Date.now(),
      );
      if (remainingMs > 0) {
        // A committed host renewal changes the lease bound, never the startup cap.
        startupTimeoutMs = Math.round(elapsedMs + remainingMs);
        startTimer = setTimeout(() => settleStartup("timeout"), remainingMs);
        return;
      }
    }
    clearStartupTimers();
    // Readiness precedes notification delivery. A delayed parent must not
    // overwrite ready; callback entry still checks durable ownership.
    const observedStatus = Atomics.compareExchange(
      shared,
      state.status,
      state.starting,
      state.lost,
    );
    if (observedStatus === state.ready) {
      if (startupContext && !activationSent) {
        fail(new Error("state lease heartbeat became ready before startup handoff"));
        return;
      }
      if (startupContext) {
        watchExpiry();
      }
      ready.resolve();
    } else {
      // Report the status before our transition, not the lost state it writes.
      const status =
        observedStatus === state.starting
          ? "starting"
          : observedStatus === state.lost
            ? "lost"
            : "closed";
      // Sampled diagnostics do not grant readiness or lease authority.
      const observedPhase = Atomics.load(shared, state.startupPhase);
      const startupPhase = Object.entries(leaseHeartbeatStartupPhase).find(
        ([, value]) => value === observedPhase,
      )?.[0];
      fail(
        new Error(
          `state lease heartbeat did not become ready (phase=startup, trigger=${trigger}, status=${status}, elapsedMs=${Math.round(performance.now() - startedAt)}, timeoutMs=${startupTimeoutMs}, onlineObserved=${onlineObserved}, startupPhase=${startupPhase})`,
        ),
      );
    }
  };
  let startupTimeoutMs = Math.max(
    1,
    Math.min(LEASE_HEARTBEAT_START_TIMEOUT_MS, params.expiresAt - Date.now()),
  );
  let startTimer = setTimeout(() => settleStartup("timeout"), startupTimeoutMs);
  const renewDuringStartup = params.renewDuringStartup;
  const renewed = (expiresAt: number | "retry") => {
    if (startupHandoff || Atomics.load(shared, state.status) !== state.starting) {
      return;
    }
    if (expiresAt === "retry") {
      startupRenewal = setTimeout(renewStartup, LEASE_CONTENTION_RETRY_MS);
      return;
    }
    if (!params.expiryObservation) {
      Atomics.store(shared, state.expiresAt, BigInt(expiresAt));
    }
    startupRenewal = setTimeout(renewStartup, params.heartbeatMs);
  };
  const renewalFailed = (error: unknown) => {
    if (
      (startupHandoff || Atomics.load(shared, state.status) !== state.starting) &&
      !collectNestedErrorCandidates(error).some(
        (cause) => extractErrorCode(cause) === "outcome-unknown",
      )
    ) {
      return;
    }
    fail(
      error instanceof Error
        ? error
        : new Error("state lease startup renewal failed", { cause: error }),
    );
  };
  const renewStartup = () => {
    startupRenewal = undefined;
    if (
      startupHandoff ||
      Atomics.load(shared, state.status) !== state.starting ||
      !renewDuringStartup
    ) {
      return;
    }
    try {
      const result = renewDuringStartup();
      if (typeof result === "number") {
        renewed(result);
      } else {
        lifecycle.retainStartupRenewal(result);
        void result.then(renewed, renewalFailed);
      }
    } catch (error) {
      renewalFailed(error);
    }
  };
  if (renewDuringStartup) {
    startupRenewal = setTimeout(renewStartup, params.heartbeatMs);
  }
  let worker: LeaseHeartbeatCarrier;
  const activateStartup = async () => {
    if (!startupContext || startupHandoff) {
      return;
    }
    startupHandoff = true;
    clearTimeout(startupRenewal);
    startupRenewal = undefined;
    // The child has opened its handle but cannot renew or publish expiry yet.
    await lifecycle.joinStartupRenewals();
    if (Atomics.load(shared, state.status) !== state.starting) {
      return;
    }
    startupContext.admission.assertCurrent();
    activationSent = true;
    worker.postMessage({ startup: "activate" }, []);
  };
  const databaseAdmission = createSqliteDatabaseAdmissionRelay(() => {
    if (Atomics.load(shared, state.status) >= state.closed) {
      throw new Error("State lease heartbeat database admission is closed");
    }
  });
  const releaseAdmissionService = retainSqliteWriteAdmissionService([databasePath], () =>
    databaseAdmission.service(),
  );
  const stateAccess = captureStateDatabaseAccess(databasePath);
  void stateAccess.catch((error: unknown) =>
    fail(toErrorObject(error, "State lease heartbeat ownership capture failed")),
  );
  try {
    params.retainCleanup?.(lifecycle.cleanup);
    const url = resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.stateLeaseHeartbeat);
    const execArgv = resolveRuntimeWorkerThreadExecArgv(url);
    // Source aliases belong to the parent-selected tsconfig, not an unrelated cwd.
    // Keep the lease worker isolated from every other ambient environment setting.
    const sourceTsconfig = execArgv.length > 0 ? process.env.TSX_TSCONFIG_PATH : undefined;
    startupContext?.admission.assertCurrent();
    const databaseEngineSelection =
      startupContext?.databaseEngineSelection ?? getDatabaseEngineSelection();
    const data = {
      databaseEngineSelection,
      databaseAdmissionPort: databaseAdmission.port,
      lossPort: workerLossPort,
      postgresPool: createPostgresPoolEndpoints(databaseEngineSelection),
      path: databasePath,
      expectedIdentity,
      ...(startupContext ? { deferActivation: true as const } : {}),
      identity: {
        scope: params.identity.scope,
        key: params.identity.key,
        owner: params.identity.owner,
      },
      leaseMs: params.leaseMs,
      acquiredAt: params.acquiredAt,
      heartbeatMs: params.heartbeatMs,
      processOwner: params.processOwner,
      shared: shared.buffer,
      renewalProgress: new SharedArrayBuffer(BigInt64Array.BYTES_PER_ELEMENT),
    } satisfies LeaseHeartbeatWorkerData;
    worker = lifecycle.start(
      () =>
        acquireLeaseHeartbeatCarrier({
          key: JSON.stringify([databasePath, expectedIdentity, url.href, execArgv, sourceTsconfig]),
          data,
          createWorker: () =>
            runInDetachedAsyncContext(() => {
              const native = createCpuTrackedWorker(url, {
                workerData: data,
                transferList: [
                  databaseAdmission.port,
                  workerLossPort,
                  ...postgresPoolTransferList(data.postgresPool),
                ],
                env: sourceTsconfig ? { TSX_TSCONFIG_PATH: sourceTsconfig } : {},
                execArgv,
                stdout: true,
                stderr: true,
              });
              trackSqliteDatabaseAdmissionWorker(native);
              return native;
            }),
        }),
      fail,
    );
  } catch (error) {
    return lifecycle.failStartup(error, () => databaseAdmission.abortConstruction());
  }
  void worker.online.then(() => {
    onlineObserved = true;
  }, fail);
  let renewalFailure: LeaseHeartbeatRenewalFailure | undefined;
  const exitError = (exitCode?: number) => {
    const lastRenewedAt = Atomics.load(shared, state.lastRenewedAt);
    const detail = renewalFailure
      ? `: ${renewalFailure.name}: ${renewalFailure.message}${formatSqliteErrorCodeSuffix(renewalFailure)} (attempt=${renewalFailure.attempt}, elapsedMs=${renewalFailure.elapsedMs})`
      : Atomics.load(shared, state.status) === state.lost
        ? ": lease expired or ownership lost"
        : "";
    return new Error(
      `state lease heartbeat exited${detail} (exitCode=${exitCode ?? "unknown"}, acquiredAt=${params.acquiredAt}, lastRenewedAt=${lastRenewedAt || "never"})`,
      renewalFailure
        ? { cause: Object.assign(new Error(renewalFailure.message), renewalFailure) }
        : undefined,
    );
  };
  worker.onFailure((error, exitCode, registrationClosed) => {
    if (renewalFailure || exitCode !== undefined || registrationClosed) {
      fail(exitError(exitCode));
      return;
    }
    fail(toErrorObject(error, "state lease heartbeat worker failed"));
  });
  worker.onMessage((reply) => {
    if (reply === null) {
      settleStartup("message");
      return;
    }
    if ("startupError" in reply) {
      fail(new Error(reply.startupError));
      return;
    }
    if ("closed" in reply) {
      return;
    }
    if ("attempt" in reply) {
      renewalFailure ??= reply;
      return;
    }
    if ("startup" in reply) {
      void activateStartup().catch((error: unknown) =>
        fail(
          error instanceof Error
            ? error
            : new Error("state lease startup handoff failed", { cause: error }),
        ),
      );
      return;
    }
    const request = pending.get(reply.id);
    if (!request) {
      return;
    }
    if (reply.ok && (request.budget.remainingMs() <= 0 || reply.expiresAt <= Date.now())) {
      fail(request.budget.unresponsive("reply", request.operation, reply.id, reply.expiresAt));
      return;
    }
    pending.delete(reply.id);
    clearTimeout(request.timer);
    const { deferred } = request;
    if (!reply.ok) {
      const error = new Error(reply.message);
      if (reply.payload) {
        retainOpenClawStateWorkerErrorPayload(error, reply.payload);
      }
      const hydrated = hydrateOpenClawStateWorkerError(error);
      hydrated.message += lossDetail();
      deferred.reject(hydrated);
      return;
    }
    try {
      assertRunning();
      request.assertCurrent?.();
      deferred.resolve(reply.expiresAt);
    } catch (error) {
      deferred.reject(error);
    }
  });
  const request = async (operation: LeaseHeartbeatRequest["operation"]): Promise<number> => {
    await ready.promise;
    assertRunning();
    const id = ++nextRequestId;
    const deferred = createDeferredCore<number>();
    const awaiting: PendingHeartbeatRequest = {
      deferred,
      operation,
      budget: operationBudget(),
    };
    pending.set(id, awaiting);
    const checkDeadline = () => {
      const remainingMs = awaiting.budget.remainingMs();
      if (remainingMs <= 0) {
        fail(awaiting.budget.unresponsive("deadline", operation, id));
      } else {
        awaiting.timer = setTimeout(checkDeadline, remainingMs);
      }
    };
    checkDeadline();
    const dispatch = async () => {
      const access = await stateAccess;
      if (pending.get(id) !== awaiting) {
        return;
      }
      const owner = access.processOwner;
      owner?.assertCurrent();
      // A retained heartbeat cannot adopt a successor process owner between requests.
      const assertAccess = owner ? await access.prepareAccess(startupContext) : undefined;
      if (pending.get(id) !== awaiting) {
        return;
      }
      awaiting.assertCurrent = () => {
        owner?.assertCurrent();
        assertAccess?.();
      };
      awaiting.assertCurrent();
      assertRunning();
      worker.postMessage({ id, operation } satisfies LeaseHeartbeatRequest, []);
    };
    void dispatch().catch((error: unknown) => {
      if (pending.get(id) !== awaiting) {
        return;
      }
      pending.delete(id);
      clearTimeout(awaiting.timer);
      deferred.reject(error);
    });
    return deferred.promise;
  };
  return {
    ready: ready.promise,
    expiryObservation: shared,
    assertRunning,
    verify: () => request("verify"),
    renew: () => request("renew"),
    close,
    stop: lifecycle.stop,
    holdOwnerFence() {
      const lastRenewedAt = Atomics.load(shared, state.lastRenewedAt);
      Atomics.store(shared, state.ownerFence, 1n);
      return {
        renewed(expiresAt: number) {
          Atomics.store(shared, state.lastRenewedAt, BigInt(expiresAt - params.leaseMs));
        },
        release(expiresAt?: number) {
          if (expiresAt === undefined) {
            Atomics.store(shared, state.lastRenewedAt, lastRenewedAt);
          } else {
            Atomics.store(shared, state.expiresAt, BigInt(expiresAt));
          }
          Atomics.store(shared, state.ownerFence, 0n);
          Atomics.notify(shared, state.ownerFence);
        },
      };
    },
  };
}
