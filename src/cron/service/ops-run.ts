import { randomUUID } from "node:crypto";
import { runWithoutOwnedSessionTranscriptWrites } from "../../config/sessions/transcript-write-context-store.js";
import { retainGatewayDeviceRevocation } from "../../gateway/device-revocation.js";
import {
  createAbortError,
  isAbortError,
  racePromiseWithAbortSignal,
} from "../../infra/abort-signal.js";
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
import { canReceiveDeferredSessionEvents } from "./timer-session-route.js";
import { wake } from "./wake.js";

async function requestManualCronRun(
  state: CronServiceState,
  id: string,
  mode?: CronRunMode,
  options: ManualRunOptions = {},
): Promise<{ requested: RequestedCronRun } | CronRunResult> {
  const tracking = { ...options, terminalTracker: options.terminalTracker ?? { emitted: false } };
  const result = await locked(state, async () => {
    const source = captureCronServiceMutationSource(state);
    const preflight = await inspectManualRunPreflight(state, id, source, mode, tracking);
    if (!preflight.ok || "reason" in preflight) {
      return preflight;
    }
    const pending =
      !preflight.job.enabled && canReceiveDeferredSessionEvents(preflight.job)
        ? await state.deps.discardDeferredSessionEvents?.(id, preflight.job)
        : undefined;
    const retainedNoticeIds = pending?.overflow;
    if (retainedNoticeIds?.size) {
      await state.deps.rescheduleDeferredSessionEvents?.(
        id,
        retainedNoticeIds,
        Number.MAX_SAFE_INTEGER,
        preflight.job.createdAtMs,
      );
    }
    const [requested] = await commitCronRunRequests(state, [preflight.job], {
      ...tracking,
      hasNoticeOverflow: retainedNoticeIds?.size ? true : undefined,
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
  await drainCronRunQueue(state);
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
