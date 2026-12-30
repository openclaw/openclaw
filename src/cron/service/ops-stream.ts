import { assertCronJobStateTimestamps } from "../persisted-shape.js";
import { createCronSourceIdentity, ownsCronSource } from "../source-schedule.js";
import { noteCronJobsStoreCommit } from "../store.js";
import { loadCronJobsStoreWithConfigJobsReadOnlyByKey } from "../store/read-only.js";
import type {
  CronRuntimeMutationContracts,
  CronExternalStateChange,
} from "../store/runtime-worker.types.js";
import { CronStreamSourceRetirementError } from "../stream-schedule.js";
import type { CronFailureNotificationDetail, CronJob } from "../types.js";
import { failureNotificationDeliveryFromJobState } from "./failure-alerts.js";
import { findJobOrThrow } from "./jobs-scheduling.js";
import { locked } from "./locked.js";
import { runCronRuntimeMutation } from "./runtime-mutation.js";
import { applyCronRuntimeRowsToState } from "./runtime-publication.js";
import { refreshCronScheduler } from "./scheduler-actor.js";
import { emit, prepareCronServiceStore, type CronServiceState } from "./state.js";
import {
  captureCronJobMutationSource,
  ensureLoaded,
  runPostPersistCronNotifications,
} from "./store.js";
import { emitCronRunFinished } from "./timer-outcome-events.js";

type ExternalOutcome = CronRuntimeMutationContracts["cron.mutateExternalState"]["outcome"];

async function mutateExternalState(
  state: CronServiceState,
  jobId: string,
  requested: CronExternalStateChange,
): Promise<CronJob | undefined> {
  const preparation = prepareCronServiceStore(state);
  if (preparation) {
    await preparation;
  }
  const source = captureCronJobMutationSource(state);
  const change = structuredClone(requested);
  return await locked(state, async () => {
    source.assertCurrent();
    await ensureLoaded(state);
    source.assertCurrent();
    if (change.kind === "failure") {
      const job = findJobOrThrow(state, jobId);
      if (
        change.source &&
        !ownsCronSource(job, change.source.scheduleKey, change.source.identity)
      ) {
        return undefined;
      }
    }
    if (change.kind === "state" || change.kind === "failure") {
      assertCronJobStateTimestamps(change.statePatch);
    }
    let committed: ExternalOutcome | undefined;
    let retiredIdentity: string | undefined;
    let failure: { error: unknown } | undefined;
    try {
      await runCronRuntimeMutation({
        context: source.context,
        type: "cron.mutateExternalState",
        input: { storeKey: source.storeKey, jobId, change },
        assertCurrent: () => source.assertCurrent(),
        snapshot: {
          nowMs: state.deps.nowMs(),
          cronConfig: change.kind === "failure" ? state.deps.cronConfig : undefined,
          defaultAgentId: state.deps.resolveDefaultAgentId?.() ?? state.deps.defaultAgentId,
        },
        publish(outcome) {
          committed = outcome;
          if (outcome.job) {
            noteCronJobsStoreCommit(source.storeKey);
          }
        },
      });
    } catch (error) {
      noteCronJobsStoreCommit(source.storeKey);
      failure = { error };
    }
    try {
      if (committed) {
        source.assertCurrent();
        for (const log of committed.logs) {
          state.deps.log[log.level](log.fields, log.message);
        }
        if (committed.job) {
          if (change.kind === "failure") {
            await emitCronRunFinished(
              state,
              {
                jobId,
                action: "finished",
                job: committed.job,
                status: "error",
                error: change.error,
                runAtMs: committed.nowMs,
                durationMs: 0,
                failureNotificationDelivery: failureNotificationDeliveryFromJobState(committed.job),
              },
              undefined,
              undefined,
              { historySource: source },
            );
            source.assertCurrent();
          }
          applyCronRuntimeRowsToState(state, [committed.job]);
          if (change.kind === "review") {
            emit(state, {
              jobId,
              action: "updated",
              job: committed.job,
              nextRunAtMs: committed.job.state.nextRunAtMs,
            });
          }
          if (change.kind === "retire") {
            retiredIdentity = committed.job.state.streamSourceIdentity;
          }
        }
        if (change.kind === "failure") {
          for (const notification of committed.notifications) {
            source.assertCurrent();
            await runPostPersistCronNotifications(state, [notification]);
          }
          source.assertCurrent();
          refreshCronScheduler(state);
        }
      }
    } catch (error) {
      if (!failure) {
        throw error;
      }
      state.deps.log.warn({ jobId, error }, "cron: committed external state publication failed");
    }
    if (failure) {
      if (change.kind === "retire" && retiredIdentity === undefined) {
        try {
          const loaded = await loadCronJobsStoreWithConfigJobsReadOnlyByKey(
            state.deps.storeKey,
            source.context.environment,
          );
          source.assertStorageCurrent();
          const current = loaded.store.jobs.find((job) => job.id === jobId);
          if (current && ownsCronSource(current, change.source.scheduleKey, change.nextIdentity)) {
            retiredIdentity = change.nextIdentity;
            applyCronRuntimeRowsToState(state, [current]);
          }
        } catch (error) {
          state.deps.log.warn({ jobId, error }, "cron: stream retirement readback failed");
        }
      }
      if (change.kind === "retire" && retiredIdentity !== undefined) {
        throw new CronStreamSourceRetirementError(
          {
            jobId,
            scheduleKey: change.source.scheduleKey,
            previousIdentity: change.source.identity,
            identity: retiredIdentity,
          },
          failure.error,
        );
      }
      throw failure.error;
    }
    return committed?.job;
  });
}

export async function recordExternalFailure(
  state: CronServiceState,
  id: string,
  error: string,
  statePatch: Partial<CronJob["state"]>,
  source?: { scheduleKey: string; identity: string },
  detail?: CronFailureNotificationDetail,
): Promise<void> {
  await mutateExternalState(state, id, { kind: "failure", error, detail, statePatch, source });
}

export async function updateExternalState(
  state: CronServiceState,
  id: string,
  scheduleKey: string,
  identity: string,
  statePatch: Partial<CronJob["state"]>,
): Promise<boolean> {
  return (
    (await mutateExternalState(state, id, {
      kind: "state",
      source: { scheduleKey, identity },
      statePatch,
    })) !== undefined
  );
}

export async function retireExternalStreamSource(
  state: CronServiceState,
  id: string,
  scheduleKey: string,
  identity: string,
): Promise<string | undefined> {
  const job = await mutateExternalState(state, id, {
    kind: "retire",
    source: { scheduleKey, identity },
    nextIdentity: createCronSourceIdentity(),
  });
  return job?.state.streamSourceIdentity;
}

export async function recordReview(
  state: CronServiceState,
  id: string,
  review: NonNullable<CronJob["state"]["review"]>,
): Promise<void> {
  await mutateExternalState(state, id, { kind: "review", review });
}

export async function updateExternalCounters(
  state: CronServiceState,
  id: string,
  counters: Pick<CronJob["state"], "streamDroppedBatches" | "streamCoalescedBatches">,
): Promise<void> {
  await mutateExternalState(state, id, { kind: "counters", counters });
}
