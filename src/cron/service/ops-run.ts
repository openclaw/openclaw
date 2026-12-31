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
  requested: RequestedCronRun,
): RequestedCronRun {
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
  const waiting = createDeferredCore<void>();
  retry.pending.add(waiting.reject);
  void requested.activation.then(waiting.resolve);
  void requested.completion.then(() => waiting.resolve(), waiting.reject);
  const activation = waiting.promise.finally(() => {
    retry.pending.delete(waiting.reject);
    if (!retry.pending.size) {
      retry.timer.cancel();
      drainRetries.delete(scope);
    }
  });
  return { ...requested, activation, completion: activation.then(() => requested.completion) };
}

async function requestManualCronRun(
  state: CronServiceState,
  id: string,
  mode?: CronRunMode,
  options: ManualRunOptions = {},
): Promise<{ requested: RequestedCronRun } | CronRunResult> {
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
  try {
    await drainCronRunQueue(state);
  } catch (error) {
    const requested = "requested" in result ? result.requested : undefined;
    if (!requested || options.event || !isDrainContention(error)) {
      throw error;
    }
    if (!scope.signal.aborted && scope === state.schedulerScope) {
      state.deps.log.warn({ jobId: id, err: String(error) }, "cron: queue drain delayed");
      return { requested: retryCommittedRunDrain(state, requested) };
    }
  }
  return result;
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

/** Consuming an exit and queuing its payload share the receipt commit. */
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
      while (!opts.signal.aborted && !state.stopped && generation === state.lifecycleGeneration) {
        const waited = await racePromiseWithAbortSignal(waitForCronJobRun(state, id), opts.signal);
        const result = await requestManualCronRun(state, id, "force", {
          onExit: { ...opts, commitGuard },
          commitGuard,
        });
        if ("requested" in result) {
          return await result.requested.completion;
        }
        if (!waited || !(result.ok && "reason" in result && result.reason === "already-running")) {
          return result;
        }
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

/** Acknowledgement follows the durable request; the execution belongs to cron. */
export async function enqueueRun(
  state: CronServiceState,
  id: string,
  mode?: CronRunMode,
  opts?: Pick<ManualRunOptions, "commitGuard" | "event" | "onEventTransferred" | "runId">,
) {
  const runId = opts?.runId ?? `cron-request.${randomUUID()}`;
  const releaseCaller = retainGatewayDeviceRevocation(opts?.commitGuard);
  const trackAdmission = captureCronRunAdmissionTracker();
  return runWithoutOwnedSessionTranscriptWrites(() =>
    runWithGatewayIndependentRootWorkContinuation(async () => {
      let eventTransferred = false;
      const result = await requestManualCronRun(state, id, mode, {
        ...opts,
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
        // Ingress owns the immutable event until activation and tombstone commit together.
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

/**
 * Resolves true once an accepted manual run has written its terminal history row,
 * or false when the timeout or caller signal ends the wait first.
 */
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
  // Background failures are logged by the run owner; the waiter only needs settlement.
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

/** Enqueues manual wake text through the cron wake API. */
export function wakeNow(state: CronServiceState, opts: Parameters<typeof wake>[1]) {
  return wake(state, opts);
}
