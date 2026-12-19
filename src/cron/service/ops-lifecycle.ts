import { sessionChanges } from "../../sessions/session-row-changes.js";
import { runInDetachedAsyncContext } from "../../shared/detached-async-context.js";
import { resolveCronJobConfigRevision } from "../config-revision.js";
import { subscribeCronJobsStoreMutations } from "../store.js";
import { locked } from "./locked.js";
import { isExpiredEventWatch } from "./ops-event.js";
import { remove } from "./ops-mutations.js";
import { notifyCronRunQueueTurn } from "./run-queue-wake.js";
import { stopCronRunQueue, drainCronRunQueue, waitForCronRunQueue } from "./run-queue.js";
import { recoverCronRuns } from "./run-recovery.js";
import { refreshCronScheduler, startCronScheduler, stopCronScheduler } from "./scheduler-actor.js";
import { emit, type CronServiceState } from "./state.js";
import { ensureLoaded } from "./store.js";

const mutationSubscriptions = new WeakMap<CronServiceState, () => void>();

async function reloadProvisionedCronJobs(
  state: CronServiceState,
  generation: number,
  previousIds = new Set(state.store?.jobs.map((job) => job.id)),
): Promise<void> {
  if (state.stopped || state.lifecycleGeneration !== generation || !state.schedulerStarted) {
    return;
  }
  await ensureLoaded(state);
  if (state.stopped || state.lifecycleGeneration !== generation) {
    return;
  }
  refreshCronScheduler(state);
  for (const job of state.store?.jobs ?? []) {
    if (!previousIds.has(job.id)) {
      emit(state, { jobId: job.id, action: "added", job, nextRunAtMs: job.state.nextRunAtMs });
    }
  }
}

function subscribeStoreMutations(state: CronServiceState): void {
  mutationSubscriptions.get(state)?.();
  const generation = state.lifecycleGeneration;
  const schedule = (operation: () => Promise<unknown>, message: string) => {
    const work = runInDetachedAsyncContext(() =>
      state.deps.runSchedulerOwned ? state.deps.runSchedulerOwned(operation) : operation(),
    ).catch((error: unknown) => {
      state.deps.log.warn({ err: String(error) }, message);
    });
    state.schedulerDrain = Promise.all([state.schedulerDrain, work]).then(() => undefined);
  };
  const stopSessions = sessionChanges.subscribeFacts((change) => {
    if ("all" in change) {
      return;
    }
    const { facts, sessionKey } = change;
    if (
      facts?.kind !== "removed" &&
      !((facts?.kind === "entry" || facts?.kind === "replacement") && facts.lifecycleChanged)
    ) {
      return;
    }
    for (const job of state.store?.jobs ?? []) {
      const source = job.sourceConversation;
      if (source?.watchSchedulerId && source.sessionKey === sessionKey) {
        const expectedConfigRevision = resolveCronJobConfigRevision(job);
        schedule(
          () => remove(state, job.id, { expectedConfigRevision }),
          "cron: watch cleanup failed",
        );
      }
    }
  });
  const stopStore = subscribeCronJobsStoreMutations(state.deps.storeKey, () => {
    schedule(async () => {
      await locked(state, () => reloadProvisionedCronJobs(state, generation));
      if (!state.stopped && state.lifecycleGeneration === generation && state.schedulerStarted) {
        await state.deps.onProvisionedJobsReloaded?.();
      }
    }, "cron: failed to adopt provisioned jobs");
  });
  mutationSubscriptions.set(state, () => {
    stopSessions();
    stopStore();
  });
}

export async function start(state: CronServiceState): Promise<void> {
  if (state.schedulerStarted) {
    return;
  }
  const generation = state.lifecycleGeneration;
  await state.schedulerDrain;
  if (state.lifecycleGeneration !== generation) {
    return;
  }
  if (state.schedulerScope.signal.aborted) {
    state.schedulerScope = state.deps.scheduler.scope();
  }
  state.stopped = false;
  await state.deps.resumeOpenClawIdSuspension?.();
  const startupJobIds = new Set<string>();
  const skipJobIds = await locked(state, async () => {
    await ensureLoaded(state);
    const recovered = await recoverCronRuns(state);
    for (const job of state.store?.jobs ?? []) {
      startupJobIds.add(job.id);
    }
    return recovered;
  });
  if (state.stopped || state.lifecycleGeneration !== generation) {
    return;
  }
  for (const job of state.store?.jobs ?? []) {
    if (isExpiredEventWatch(state, job)) {
      await remove(state, job.id, { expectedConfigRevision: resolveCronJobConfigRevision(job) });
    }
  }
  await startCronScheduler(state, skipJobIds, false);
  if (state.stopped || state.lifecycleGeneration !== generation) {
    await stopCronScheduler(state);
    return;
  }
  subscribeStoreMutations(state);
  await locked(state, () => reloadProvisionedCronJobs(state, generation, startupJobIds));
  if (state.stopped || state.lifecycleGeneration !== generation) {
    return;
  }
  await state.deps.onProvisionedJobsReloaded?.();
  if (state.stopped || state.lifecycleGeneration !== generation) {
    return;
  }
  state.deps.log.info(
    { enabled: state.deps.cronEnabled, jobs: state.store?.jobs.length ?? 0 },
    "cron: started",
  );
}

export function stop(state: CronServiceState) {
  state.lifecycleGeneration += 1;
  state.stopped = true;
  state.handedOver = false;
  mutationSubscriptions.get(state)?.();
  mutationSubscriptions.delete(state);
  state.schedulerStarted = false;
  state.liveSinceMs = undefined;
  state.schedulerDrain = Promise.allSettled([
    state.schedulerDrain,
    stopCronScheduler(state),
    stopCronRunQueue(state),
    waitForCronRunQueue(state),
    state.schedulerScope.stop(),
    state.deps.releaseDeferredSessionEvents?.(),
  ]).then((outcomes) => {
    const errors = outcomes
      .filter((outcome) => outcome.status === "rejected")
      .map((outcome) => String(outcome.reason));
    if (errors.length > 0) {
      state.deps.log.warn({ errors }, "cron: shutdown left work for recovery");
    }
  });
  notifyCronRunQueueTurn(state);
}

export function handOver(state: CronServiceState) {
  stop(state);
  state.handedOver = true;
}

export function pauseScheduling(state: CronServiceState) {
  state.schedulingPaused = true;
  refreshCronScheduler(state);
}

export function resumeScheduling(state: CronServiceState) {
  if (!state.schedulingPaused) {
    return;
  }
  state.schedulingPaused = false;
  if (state.schedulerStarted) {
    refreshCronScheduler(state);
    void drainCronRunQueue(state).catch((error: unknown) =>
      state.deps.log.warn({ err: String(error) }, "cron: queue drain delayed"),
    );
  }
}
