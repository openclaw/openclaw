import { randomUUID } from "node:crypto";
import { runWithoutOwnedSessionTranscriptWrites } from "../../config/sessions/transcript-write-context-store.js";
import { retainGatewayDeviceRevocation } from "../../gateway/device-revocation.js";
import {
  createAbortError,
  isAbortError,
  racePromiseWithAbortSignal,
} from "../../infra/abort-signal.js";
import type { GatewayScheduledJob } from "../../infra/gateway-scheduler.js";
import { classifyGatewayStorageFailure } from "../../infra/sqlite-error-diagnostics.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../infra/sqlite-worker-error.js";
import { runWithGatewayIndependentRootWorkContinuation } from "../../process/gateway-work-admission.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { setSafeTimeout } from "../../utils/timer-delay.js";
import { captureCronRunAdmissionTracker } from "../mutation-completion.js";
import { normalizeCronRunErrorText } from "./execution-errors.js";
import { locked } from "./locked.js";
import { inspectManualRunPreflight } from "./ops-run-preparation.js";
import type { ManualRunOptions, OnExitRunOptions } from "./run-options.js";
import {
  commitCronRunRequests,
  drainCronRunQueue,
  waitForCronJobRun,
  type RequestedCronRun,
} from "./run-queue.js";
import type { CronRunMode, CronRunResult, CronServiceState } from "./state.js";
import { captureCronServiceMutationSource } from "./store.js";
import { wake } from "./wake.js";

const drainRetries = new WeakMap<
  CronServiceState["schedulerScope"],
  {
    pending: Set<(error: unknown) => void>;
    timer: GatewayScheduledJob;
  }
>();

function isDrainContention(error: unknown): boolean {
  if (hasSqliteWorkerOutcomeUnknown(error)) {
    return false;
  }
  const failure = classifyGatewayStorageFailure(error);
  return failure === "SQLITE_BUSY" || failure === "SQLITE_LOCKED";
}

function retryCommittedRunDrain(
  state: CronServiceState,
  rejectWait: (error: unknown) => void,
): () => void {
  const scope = state.schedulerScope;
  let retry = drainRetries.get(scope);
  if (!retry) {
    const pending = new Set<(error: unknown) => void>();
    const id = `cron:drain:${randomUUID()}`;
    const schedule = (delayMs: number): GatewayScheduledJob =>
      scope.schedule({
        id,
        delayMs,
        run: async () => {
          try {
            await drainCronRunQueue(state);
          } catch (error) {
            if (!isDrainContention(error)) {
              for (const reject of pending) {
                reject(error);
              }
              return;
            }
            state.deps.log.warn({ err: String(error) }, "cron: queue drain delayed");
          }
          if (pending.size && !scope.signal.aborted) {
            group.timer = schedule(Math.min(delayMs * 2, 60_000));
          }
        },
      });
    const group = { pending, timer: schedule(5_000) };
    drainRetries.set(scope, group);
    retry = group;
  }
  retry.pending.add(rejectWait);
  return () => {
    retry.pending.delete(rejectWait);
    if (!retry.pending.size) {
      retry.timer.cancel();
      drainRetries.delete(scope);
    }
  };
}

async function requestManualCronRun(
  state: CronServiceState,
  id: string,
  mode?: CronRunMode,
  options: ManualRunOptions = {},
): Promise<{ requested: RequestedCronRun } | CronRunResult> {
  if (!state.schedulerStarted && state.deps.resumeOpenClawIdSuspension) {
    await state.deps.resumeOpenClawIdSuspension();
  }
  const scope = state.schedulerScope;
  const tracking = { ...options, terminalTracker: options.terminalTracker ?? { emitted: false } };
  const result = await locked(state, async () => {
    const source = captureCronServiceMutationSource(state);
    const preflight = await inspectManualRunPreflight(state, id, source, mode, tracking);
    if (!preflight.ok || "reason" in preflight) {
      return preflight;
    }
    const [requested] = await commitCronRunRequests(state, [preflight.job], {
      ...tracking,
      mode,
      source: "manual",
    });
    return requested
      ? { requested }
      : ({
          ok: true,
          ran: false,
          reason: tracking.terminalTracker.emitted ? "ownerless" : "already-running",
        } as const);
  });
  const requested = "requested" in result ? result.requested : undefined;
  if (!requested || options.event) {
    await drainCronRunQueue(state);
    return result;
  }
  const waiting = createDeferredCore();
  let completion = requested.completion;
  const stop = () => {
    completion = Promise.resolve({ ok: true, ran: false, reason: "stopped" });
    waiting.resolve();
  };
  const activate = () => {
    scope.signal.removeEventListener("abort", stop);
    waiting.resolve();
  };
  if (scope.signal.aborted) {
    stop();
  } else {
    scope.signal.addEventListener("abort", stop, { once: true });
  }
  void requested.activation.then(activate);
  void requested.completion.then(activate, activate);
  let cancelRetry: (() => void) | undefined;
  try {
    await drainCronRunQueue(state);
  } catch (error) {
    if (!isDrainContention(error)) {
      scope.signal.removeEventListener("abort", stop);
      throw error;
    }
    if (!scope.signal.aborted && scope === state.schedulerScope) {
      state.deps.log.warn({ jobId: id, err: String(error) }, "cron: queue drain delayed");
      cancelRetry = retryCommittedRunDrain(state, waiting.reject);
    }
  }
  const activation = waiting.promise.finally(() => {
    scope.signal.removeEventListener("abort", stop);
    cancelRetry?.();
  });
  return { requested: { ...requested, activation, completion: activation.then(() => completion) } };
}

export async function run(
  state: CronServiceState,
  id: string,
  mode?: CronRunMode,
  opts?: ManualRunOptions,
) {
  const execute = async () => {
    const result = await requestManualCronRun(state, id, mode, opts);
    return "requested" in result ? result.requested.completion : result;
  };
  return state.deps.runSchedulerOwned ? state.deps.runSchedulerOwned(execute) : execute();
}

export async function runOnExit(state: CronServiceState, id: string, opts: OnExitRunOptions) {
  const generation = state.lifecycleGeneration;
  const execute = async () => {
    const commitGuard = () => {
      if (opts.signal.aborted || state.stopped || generation !== state.lifecycleGeneration) {
        throw createAbortError("cron on-exit admission cancelled");
      }
      opts.commitGuard();
    };
    try {
      let retriedWithoutWait = false;
      while (!opts.signal.aborted && !state.stopped && generation === state.lifecycleGeneration) {
        const result = await requestManualCronRun(state, id, "force", {
          onExit: { ...opts, commitGuard },
          commitGuard,
        });
        if ("requested" in result) {
          return await result.requested.completion;
        }
        if (!(result.ok && "reason" in result && result.reason === "already-running")) {
          return result;
        }
        const waited = await racePromiseWithAbortSignal(waitForCronJobRun(state, id), opts.signal);
        if (waited) {
          retriedWithoutWait = false;
          continue;
        }
        if (retriedWithoutWait) {
          return result;
        }
        retriedWithoutWait = true;
      }
    } catch (error) {
      if (!isAbortError(error)) {
        throw error;
      }
    }
    return { ok: true, ran: false, reason: "stopped" } as const;
  };
  return state.deps.runSchedulerOwned ? state.deps.runSchedulerOwned(execute) : execute();
}

export async function enqueueRun(
  state: CronServiceState,
  id: string,
  mode?: CronRunMode,
  opts?: Pick<ManualRunOptions, "commitGuard" | "event" | "onEventTransferred" | "runId">,
) {
  const runId = opts?.runId ?? `cron-request.${randomUUID()}`;
  const releaseCaller = opts?.event ? retainGatewayDeviceRevocation(opts.commitGuard) : undefined;
  const trackAdmission = captureCronRunAdmissionTracker();
  return runWithoutOwnedSessionTranscriptWrites(() =>
    runWithGatewayIndependentRootWorkContinuation(async () => {
      let eventTransferred = false;
      const result = await requestManualCronRun(state, id, mode, {
        ...opts,
        manualRun: !opts?.event,
        onEventTransferred: (receipt) => {
          eventTransferred = true;
          opts?.onEventTransferred?.(receipt);
        },
        runId,
        scheduleOwnershipAtMs: state.deps.nowMs(),
        terminalTracker: { emitted: false },
      });
      if (!("requested" in result)) {
        releaseCaller?.();
        return result;
      }
      if (trackAdmission) {
        void trackAdmission(() => result.requested.activation).catch((error: unknown) => {
          state.deps.log.error(
            { jobId: id, runId, err: String(error) },
            "cron: queued manual admission tracking failed",
          );
        });
      }
      const completion = result.requested.completion
        .catch((error: unknown) => {
          state.deps.log.error(
            { jobId: id, runId, err: normalizeCronRunErrorText(error) },
            "cron: queued run failed",
          );
        })
        .finally(() => {
          releaseCaller?.();
          state.queuedManualRuns.delete(runId);
        });
      state.queuedManualRuns.set(runId, completion);
      if (opts?.event) {
        await result.requested.activation;
        if (!eventTransferred) {
          return result.requested.completion;
        }
      }
      return { ok: true, enqueued: true, runId } as const;
    }, "cron:manual-run"),
  ).catch((error: unknown) => {
    releaseCaller?.();
    throw error;
  });
}

export async function waitForManualRun(
  state: CronServiceState,
  runId: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const settled = state.queuedManualRuns.get(runId);
  if (!settled) {
    return true;
  }
  if (signal?.aborted) {
    return false;
  }
  const { promise, resolve } = createDeferredCore<boolean>();
  const timer = setSafeTimeout(() => resolve(false), timeoutMs);
  const onAbort = () => resolve(false);
  signal?.addEventListener("abort", onAbort, { once: true });
  settled.then(
    () => resolve(true),
    () => resolve(true),
  );
  try {
    return await promise;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

export function wakeNow(state: CronServiceState, opts: Parameters<typeof wake>[1]) {
  return wake(state, opts);
}
